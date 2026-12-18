// 빌드한 /stage 를 격리해 재생·수음 경계를 검사한다. 실서버·캐릭터 리소스·마이크 없이 실행.
// STAGE_ASR_E2E=1 일 때만 공개 음성과 실제 모델을 받는다.
import assert from 'node:assert/strict';
import { extname, resolve } from 'node:path';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';

const real = process.env.STAGE_ASR_E2E === '1';
const dist = resolve(process.env.STAGE_DIST || 'dist');
const types = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.html': 'text/html' };
const sample = 'https://huggingface.co/k2-fsa/sherpa-onnx-streaming-zipformer-korean-2024-06-16/resolve/84fd200583460a3adb7f68b8dd6a740359a775ff/test_wavs/';

test('Stage playback, microphone pause, local stop and whole-answer replay', { timeout: real ? 420_000 : 45_000 }, async (t) => {
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--autoplay-policy=no-user-gesture-required', '--disable-webgl', '--use-fake-device-for-media-stream'],
  });
  t.after(() => browser.close());
  // AudioWorklet 모듈은 Playwright의 page.route를 거치지 않아 빌드 자산을 루프백에서 제공한다.
  const server = createServer((req, res) => {
    const path = req.url;
    if (!/^\/assets\/[\w.-]+$/.test(path)) return res.writeHead(404).end();
    res.setHeader('Content-Type', types[extname(path)] || 'application/octet-stream');
    createReadStream(resolve(dist, path.slice(1))).on('error', () => res.writeHead(404).end()).pipe(res);
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  t.after(() => server.close());
  const origin = 'http://127.0.0.1:' + server.address().port;
  const page = await browser.newPage({ locale: 'ko-KR', viewport: { width: 360, height: 720 }, serviceWorkers: 'block' });
  const errors = [];
  if (process.env.STAGE_DEBUG) {
    page.on('console', (m) => console.log(m.text().slice(0, 200)));
    page.on('request', (r) => console.log(r.method(), r.url().split('?')[0]));
    page.on('pageerror', (e) => console.log(e.message));
  }
  const generated = [];
  const external = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.setDefaultTimeout(15_000);
  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const path = url.pathname;
    if (url.origin !== origin) {
      external.push({ method: req.method(), path: url.pathname });
      return real && req.method() === 'GET' ? route.continue() : route.abort();
    }
    if (path === '/stage') return route.fulfill({ path: resolve(dist, 'stage.html') });
    if (path === '/api/health') return route.fulfill({ json: { admin: { name: 'test', active: 'codex' } } });
    if (path === '/api/stage/voices') return route.fulfill({ json: { voices: [], active: null } });
    if (path === '/api/stage/tts/status') return route.fulfill({ json: { host: { url: 'test', ok: true }, device: {} } });
    if (path === '/api/stage/tts/v2/speakers') {
      return route.fulfill({ json: { speakers: [{ id: 'test', label: 'Seoyeon ko F 1', is_default: true, speaker_modes: ['reference'] }] } });
    }
    if (path === '/api/stage/tts/v2/generate') {
      const { text } = req.postDataJSON();
      generated.push(text);
      const seconds = text === '첫 줄' ? (real ? 5 : 1.5) : 0.2;
      const samples = Float32Array.from({ length: seconds * 44100 }, (_, i) => Math.sin(i * 0.06) * 0.08);
      return route.fulfill({ body: Buffer.from(samples.buffer), contentType: 'application/octet-stream' });
    }
    if (!real && /^\/assets\/worker-.*\.js$/.test(path)) {
      // 기본 테스트는 실제 Silero와 마이크를 쓰되 음성 모델 수백 MB는 받지 않는다.
      return route.fulfill({ contentType: 'text/javascript', body:
        "onmessage=({data})=>{if(data.type==='load')postMessage({type:'ready',model:data.model,cpu:data.cpu,device:'wasm'});else if(data.type==='transcribe'||data.type==='stream-finish')postMessage({type:'result',id:data.id,text:'unexpected',ms:0});}" });
    }
    if (path.startsWith('/assets/')) return route.continue();
    return route.fulfill({ status: 404 });
  });

  await page.addInitScript(({ real, sample }) => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (name, ...args) {
      if (name.includes('webgl')) throw new Error('Test without character assets');
      return getContext.call(this, name, ...args);
    };
    localStorage.setItem('cardinal.stage.voice', JSON.stringify({ mode: 'vad', smart: real, partial: real }));
    localStorage.setItem('cardinal.stage.tts', 'host');
    window.sent = [];
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      constructor() { window.emit = (data) => this.onmessage({ data: JSON.stringify(data) }); }
      send(body) { window.sent.push(JSON.parse(body)); }
    };
    const audio = new AudioContext();
    const sink = audio.createMediaStreamDestination();
    navigator.mediaDevices.getUserMedia = async () => {
      await audio.resume();
      window.track = sink.stream.getAudioTracks()[0];
      return sink.stream;
    };
    const samples = new Map();
    window.sample = async (id) => {
      if (!samples.has(id)) {
        const res = await fetch(sample + id + '.wav');
        samples.set(id, await audio.decodeAudioData(await res.arrayBuffer()));
      }
      return samples.get(id);
    };
    window.feed = async (id, pause = false) => {
      const source = audio.createBufferSource();
      if (id == null) {
        source.buffer = audio.createBuffer(1, audio.sampleRate / 2, audio.sampleRate);
        let seed = 7;
        const noise = source.buffer.getChannelData(0);
        for (let i = 0; i < noise.length; i++) noise[i] = (seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5;
      } else {
        const clip = await window.sample(id);
        if (pause) {
          // 2.wav has a natural pause near 2.9s. Extend it beyond the fixed 800ms fallback.
          const cut = Math.round(audio.sampleRate * 2.9);
          const gap = Math.round(audio.sampleRate * 0.45);
          source.buffer = audio.createBuffer(1, clip.length + gap, audio.sampleRate);
          const x = source.buffer.getChannelData(0);
          x.set(clip.getChannelData(0).subarray(0, cut));
          x.set(clip.getChannelData(0).subarray(cut), cut + gap);
        } else source.buffer = clip;
      }
      source.connect(sink);
      source.start();
      await new Promise((resolve) => { source.onended = resolve; });
    };
    const WorkerClass = window.Worker;
    window.ready = [];
    window.Worker = class extends WorkerClass {
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          if (data.type === 'ready' || (data.type === 'status' && data.progress === 100)) window.ready.push(data.model);
        });
      }
    };
  }, { real, sample });

  await page.goto(origin + '/stage');
  await page.waitForFunction(() => window.emit && window.tts?.enabled && window.stage?.agent);
  const mic = page.locator('.mic-btn');
  const stop = page.locator('#stop-playback');
  const replay = page.locator('#replay-last');
  const preload = async () => {
    const settings = page.getByTitle('음성 입력 설정');
    await settings.click();
    await page.getByText('미리 받기', { exact: true }).click();
    await page.waitForFunction((real) => document.querySelector('.mic .badge.ok') && ready.includes('nemotron')
      && (!real || ready.includes('turn')), real, { timeout: real ? 300_000 : 12_000 });
    assert.equal(await page.evaluate(() => !!window.track), false);
    await settings.click();
  };
  assert.ok(await replay.isDisabled());
  await page.evaluate(() => {
    window.played = [];
    stage.agent.on('start', ({ event }) => window.played.push([event.text, event.emotion, !!event.audio]));
    emit({ type: 'hello', mode: 'tmux', active: 'codex', status: { alive: true, state: 'idle' },
      history: [{ kind: 'turn', agent: 'codex', reply: '[emo:4] **지난 답변**' }] });
  });
  await replay.click();
  await page.waitForFunction(() => played.length === 1 && !stage.agent.busy);
  assert.deepEqual(await page.evaluate(() => played), [['지난 답변', 4, true]]);
  await preload();
  if (real) await page.evaluate(async () => { await sample(0); });
  await mic.click();
  await page.locator('.mic-btn.listening').waitFor();
  await page.evaluate(() => feed());
  assert.equal(await page.locator('.mic-btn.recording').count(), 0);
  await page.evaluate(() => {
    emit({ type: 'turn_start', origin: 'stage' });
    emit({ type: 'message', text: '[emo:2]첫 줄\n\n둘째 줄' });
  });
  await stop.waitFor();
  await page.waitForFunction(() => !track.enabled && stage.agent.busy && tts.state.queue === 0);
  await page.evaluate(() => feed());
  if (real) await page.evaluate(() => feed(0));
  assert.deepEqual(await page.evaluate(() => [sent.length, played.length, stage.agent.busy, track.enabled]), [0, 2, true, false]);
  await stop.click();
  await page.evaluate(() => {
    emit({ type: 'message', text: '나중에 온 줄' });
    emit({ type: 'turn' });
  });
  await page.waitForFunction(() => track.enabled && !stage.agent.busy);
  assert.deepEqual(await page.evaluate(() => [sent.length, played.length]), [0, 2]);
  const log = await page.locator('#log').textContent();
  await replay.click();
  await page.waitForFunction(() => !track.enabled);
  await page.waitForFunction(() => track.enabled && !stage.agent.busy);
  assert.deepEqual(await page.evaluate(() => played.slice(2)), [['첫 줄', 2, true], ['둘째 줄', 2, true], ['나중에 온 줄', 2, true]]);
  assert.deepEqual(generated, ['지난 답변', '첫 줄', '둘째 줄', '나중에 온 줄']);
  assert.equal(await page.locator('#log').textContent(), log);
  assert.deepEqual(await page.evaluate(() => sent), []);
  if (real) {
    const feeding = page.evaluate(() => feed(0));
    await page.locator('.mic-partial').waitFor();
    await feeding;
    await page.waitForFunction(() => sent.length > 0);
    assert.match(await page.evaluate(() => sent[0].text.replace(/\s/g, '')), /^그는괜찮은척하려고애쓰는것같았다\.?$/);
    await page.evaluate(() => feed(2, true));
    await page.waitForFunction(() => sent.length === 2);
    assert.match(await page.evaluate(() => sent[1].text.replace(/\s/g, '')), /^부모가.*자기아이를.*비교하는것이다/);
  }
  await mic.click();
  assert.equal(await page.evaluate(() => track.readyState), 'ended');
  await page.evaluate(() => {
    emit({ type: 'state', mode: 'sdk', status: { alive: true, state: 'busy' } });
    emit({ type: 'turn_start', origin: 'stage' });
    emit({ type: 'message', message: { type: 'AssistantMessage', content: [{ type: 'TextBlock', text: '다음 응답' }] } });
    emit({ type: 'turn' });
  });
  await page.waitForFunction(() => played.at(-1)?.[0] === '다음 응답' && !stage.agent.busy);
  await replay.click();
  await stop.click();
  await replay.waitFor();
  assert.deepEqual(await page.evaluate(() => sent.filter((m) => m.type === 'interrupt')), []);
  await page.locator('.panel-toggle').click();
  await page.locator('#stop').click();
  assert.equal(await page.evaluate(() => sent.at(-1).type), 'interrupt');
  if (real) {
    // 새 페이지에서 모든 모델을 네트워크 없이 다시 준비할 수 있어야 한다.
    const before = external.length;
    if (process.env.STAGE_DEBUG) console.log(await page.evaluate(async () => ({
      cache: (await (await caches.open('cardinal-speech-v1')).keys()).map((r) => new URL(r.url).pathname),
      storage: await navigator.storage.estimate(),
    })));
    await page.reload();
    await preload();
    assert.deepEqual(external.slice(before), []);
  }
  assert.deepEqual(errors, []);
  assert.ok(real ? external.every(({ method }) => method === 'GET') : !external.length);
});
