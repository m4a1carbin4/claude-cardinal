// 빌드한 /stage 를 격리해 재생·수음 경계를 검사한다. 실서버·캐릭터 리소스·마이크 없이 실행.
// STAGE_ASR_E2E=1 일 때만 공개 음성과 실제 모델을 받는다. 엔진은 STAGE_ASR_MODEL (nemotron 기본, tinyasr).
import assert from 'node:assert/strict';
import { extname, resolve } from 'node:path';
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';

const real = process.env.STAGE_ASR_E2E === '1';
const model = process.env.STAGE_ASR_MODEL || 'nemotron';
const dist = resolve(process.env.STAGE_DIST || 'dist');
const types = { '.js': 'text/javascript', '.wasm': 'application/wasm', '.css': 'text/css', '.html': 'text/html' };
const sample = 'https://huggingface.co/k2-fsa/sherpa-onnx-streaming-zipformer-korean-2024-06-16/resolve/84fd200583460a3adb7f68b8dd6a740359a775ff/test_wavs/';

async function openStage(t, { real, model, output, asr, fakeVad }) {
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
    if (fakeVad && /^\/assets\/vad\.worker-.*\.js$/.test(path)) {
      // 소리가 있으면 모두 말로 본다. 확인음이 마이크로 새면 반드시 걸리게.
      return route.fulfill({ contentType: 'text/javascript', body:
        "onmessage=({data:{mic,epoch}})=>{let s=0;for(const v of mic)s+=v*v;postMessage({type:'frame',mic,epoch,probability:s/mic.length>1e-4?1:0,canStart:true})};postMessage({type:'ready'})" });
    }
    if (!real && /^\/assets\/worker-.*\.js$/.test(path)) {
      // 기본 테스트는 실제 Silero와 마이크를 쓰되 음성 모델 수백 MB는 받지 않는다.
      return route.fulfill({ contentType: 'text/javascript', body:
        // 'hold' 채널로 인식 결과를 붙잡아 두거나 바꿀 수 있다
        "let hold=false,text='unexpected',held=[];const post=(m)=>hold?held.push(m):postMessage({...m,text});new BroadcastChannel('hold').onmessage=({data})=>{({hold,text}=data);if(!hold)held.splice(0).forEach(post)};" +
        "onmessage=({data})=>{if(data.type==='load')postMessage({type:'ready',model:data.model,cpu:data.cpu,device:'wasm',pack:data.model==='tinyasr'?({korean:'ko',japanese:'ja'})[data.language]||'auto':''});else if(data.type==='stream-chunk')postMessage({type:'partial',streamId:data.streamId,text:'실시간 표시'});else if(data.type==='transcribe'||data.type==='stream-finish')post({type:'result',id:data.id,ms:0});}" });
    }
    if (path.startsWith('/assets/')) return route.continue();
    return route.fulfill({ status: 404 });
  });

  await page.addInitScript(({ real, sample, model, output, asr }) => {
    const getContext = HTMLCanvasElement.prototype.getContext;
    HTMLCanvasElement.prototype.getContext = function (name, ...args) {
      if (name.includes('webgl')) throw new Error('Test without character assets');
      return getContext.call(this, name, ...args);
    };
    localStorage.setItem('cardinal.stage.voice', JSON.stringify({ mode: 'vad', smart: real, partial: real }));
    localStorage.setItem('cardinal.asr', JSON.stringify({ model, language: 'korean', ...asr }));
    localStorage.setItem('cardinal.stage.tts', 'host');
    if (output) localStorage.setItem('cardinal.stage.output', JSON.stringify(output));
    window.sent = [];
    window.WebSocket = class {
      static OPEN = 1;
      readyState = 1;
      constructor() { window.sock = this; window.emit = (data) => this.onmessage({ data: JSON.stringify(data) }); }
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
    window.asked = []; // 음성 인식 워커로 간 요청
    window.Worker = class extends WorkerClass {
      postMessage(m, ...rest) {
        if (m?.model) window.asked.push([m.type, m.model, m.language]);
        super.postMessage(m, ...rest);
      }
      constructor(...args) {
        super(...args);
        this.addEventListener('message', ({ data }) => {
          if (data.type === 'ready' || (data.type === 'status' && data.progress === 100)) window.ready.push(data.model);
        });
      }
    };
  }, { real, sample, model, output, asr });

  await page.goto(origin + '/stage');
  await page.waitForFunction(() => window.emit && window.tts?.enabled && window.stage?.agent);
  return { page, errors, external, generated };
}

test('Stage playback, microphone pause, local stop and whole-answer replay', { timeout: real ? 420_000 : 45_000 }, async (t) => {
  const { page, errors, external, generated } = await openStage(t, { real, model });
  const mic = page.locator('.mic-btn');
  const stop = page.locator('#stop-playback');
  const replay = page.locator('#replay-last');
  const preload = async () => {
    const settings = page.getByTitle('음성 입력 설정');
    await settings.click();
    await page.getByText('미리 받기', { exact: true }).click();
    await page.waitForFunction(({ real, model }) => document.querySelector('.mic .badge.ok') && ready.includes(model)
      && (!real || ready.includes('turn')), { real, model }, { timeout: real ? 300_000 : 12_000 });
    assert.equal(await page.evaluate(() => !!window.track), false);
    await settings.click();
  };
  assert.ok(await replay.isDisabled());
  await page.evaluate(() => {
    window.played = [];
    stage.agent.on('start', ({ event }) => window.played.push([event.text, event.emotion, !!event.audio]));
    let n = 0;
    window.reply = (text, channel = 'codex') => emit({ type: 'message', channel,
      message: { id: 'stg_' + n++, from: 'session', text, event_id: null, files: [] } });
    emit({ type: 'hello', admins: {}, channels: [{ channel: 'codex', sessions: ['test'], connected: true }],
      history: { codex: [{ id: 'old', from: 'session', text: '[emo:4] **지난 답변**', event_id: null, files: [] }] } });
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
    reply('[emo:2]첫 줄\n\n둘째 줄');
  });
  await stop.waitFor();
  await page.waitForFunction(() => !track.enabled && stage.agent.busy && tts.state.queue === 0);
  await page.evaluate(() => feed());
  if (real) await page.evaluate(() => feed(0));
  assert.deepEqual(await page.evaluate(() => [sent.length, played.length, stage.agent.busy, track.enabled]), [0, 2, true, false]);
  await stop.click();
  await page.waitForFunction(() => track.enabled && !stage.agent.busy);
  assert.deepEqual(await page.evaluate(() => [sent.length, played.length]), [0, 2]);
  const log = await page.locator('#log').textContent();
  await replay.click();
  await page.waitForFunction(() => !track.enabled);
  await page.waitForFunction(() => track.enabled && !stage.agent.busy);
  assert.deepEqual(await page.evaluate(() => played.slice(2)), [['첫 줄', 2, true], ['둘째 줄', 2, true]]);
  assert.deepEqual(generated, ['지난 답변', '첫 줄', '둘째 줄']);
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
  await page.evaluate(() => reply('다음 응답'));
  await page.waitForFunction(() => played.at(-1)?.[0] === '다음 응답' && !stage.agent.busy);
  await replay.click();
  await stop.click();
  await replay.waitFor();
  // 다른 채널에 온 말은 소리 없이 표시만
  const before = await page.evaluate(() => played.length);
  await page.evaluate(() => reply('다른 채널', 'agy'));
  await page.locator('.st-agent.unread[data-agent="agy"]').waitFor({ state: 'attached' });
  assert.equal(await page.evaluate(() => played.length), before);
  if (real) {
    // 새 페이지에서 모든 모델을 네트워크 없이 다시 준비할 수 있어야 한다.
    const fetched = external.length;
    if (process.env.STAGE_DEBUG) console.log(await page.evaluate(async () => ({
      cache: (await (await caches.open('cardinal-speech-v1')).keys()).map((r) => new URL(r.url).pathname),
      storage: await navigator.storage.estimate(),
    })));
    await page.reload();
    await preload();
    assert.deepEqual(external.slice(fetched), []);
  }
  assert.deepEqual(errors, []);
  assert.ok(real ? external.every(({ method }) => method === 'GET') : !external.length);
});

test('media output closes the microphone before speaking and reopens it afterwards', { timeout: 45_000 }, async (t) => {
  const { page, errors } = await openStage(t, { real: false, model: 'nemotron', output: { mode: 'media', boost: 2 } });
  await page.evaluate(() => {
    // 순서 기록: 마이크 열기·닫기, audioSession 값, AudioContext 켜기·끄기, 소리 시작
    window.log = [];
    const at = (what) => log.push({ what, t: performance.now() });
    let type = 'auto';
    Object.defineProperty(navigator, 'audioSession', { value: { get type() { return type; }, set type(v) { type = v; at('session ' + v); } } });
    const sink = new AudioContext().createMediaStreamDestination();
    window.fail = [];
    window.tracks = [];
    navigator.mediaDevices.getUserMedia = async () => {
      if (type === 'playback') throw new DOMException('session', 'InvalidStateError');
      const name = fail.shift();
      if (name) {
        at('mic ' + name);
        throw new DOMException(name, name);
      }
      at('mic open');
      const stream = sink.stream.clone();
      const track = stream.getAudioTracks()[0];
      const stop = track.stop.bind(track);
      track.stop = () => { if (track.readyState === 'live') at('mic stop'); stop(); };
      tracks.push(track);
      return stream;
    };
    // 재생 전용 컨텍스트는 latencyHint 'playback' 이라 버퍼가 더 큼
    const name = (ctx) => (ctx.baseLatency > 0.015 ? 'media' : 'shared');
    for (const method of ['resume', 'suspend']) {
      const original = AudioContext.prototype[method];
      AudioContext.prototype[method] = function () { at(method + ' ' + name(this)); return original.call(this); };
    }
    const start = AudioBufferSourceNode.prototype.start;
    AudioBufferSourceNode.prototype.start = function (when) {
      at('sound ' + name(this.context));
      log.at(-1).lead = when - this.context.currentTime;
      log.at(-1).live = tracks.filter((x) => x.readyState === 'live').length;
      return start.call(this, when);
    };
    let n = 0;
    window.reply = (text) => emit({ type: 'message', channel: 'codex', message: { id: 'm' + n++, from: 'session', text, event_id: null, files: [] } });
    emit({ type: 'hello', admins: {}, channels: [{ channel: 'codex', sessions: ['test'], connected: true }], history: {} });
  });
  const mic = page.locator('.mic-btn');
  if (process.env.SHOTS) {
    await page.locator('.tts-head').evaluate((el) => el.click());
    await page.locator('.tts').evaluate((el) => { document.body.append(el); el.style.cssText = 'position:fixed;inset:0;z-index:99;background:#fff'; });
    await page.screenshot({ path: resolve(process.env.SHOTS, 'output-settings.png') });
    return;
  }
  const live = () => page.evaluate(() => tracks.filter((x) => x.readyState === 'live').length);
  const reopened = () => page.waitForFunction(() => !stage.agent.busy && tracks.at(-1)?.readyState === 'live');
  const flow = async () => {
    const log = await page.evaluate(() => window.log.splice(0));
    if (process.env.STAGE_DEBUG) console.log(log);
    return log;
  };
  const order = (log, ...steps) => {
    let from = -1;
    for (const step of steps) {
      const next = log.findIndex((x, i) => i > from && x.what === step);
      assert.ok(next > from, `${step} 순서: ${log.map((x) => x.what).join(' → ')}`);
      from = next;
    }
  };

  await mic.click();
  await page.locator('.mic-btn.listening').waitFor();
  order(await flow(), 'session play-and-record', 'mic open');

  // 두 줄 답변: 마이크를 닫고 → 미디어 → 소리. 줄 사이에는 다시 열지 않음
  await page.evaluate(() => reply('첫 줄\n\n둘째 줄'));
  await page.waitForFunction(() => log.some((x) => x.what.startsWith('sound')));
  assert.equal(await live(), 0);
  await reopened();
  let log = await flow();
  order(log, 'mic stop', 'session playback', 'resume media', 'sound media', 'suspend media', 'session play-and-record', 'mic open');
  const sounds = log.filter((x) => x.what.startsWith('sound'));
  assert.ok(sounds.length >= 2 && sounds.every((x) => x.what === 'sound media' && x.live === 0));
  assert.equal(log.filter((x) => x.what === 'mic open').length, 1);
  const time = (what) => log.find((x) => x.what === what).t;
  assert.ok(time('session playback') - time('mic stop') >= 490);
  assert.ok(sounds[0].t + sounds[0].lead * 1000 - time('resume media') >= 280);
  await page.locator('.mic-btn.listening').waitFor();

  // 다시 여는 데 한 번 실패해도 이어짐, 재생 중단으로도 돌아옴
  await page.evaluate(() => { fail.push('NotReadableError'); reply('첫 줄'); });
  await page.waitForFunction(() => log.some((x) => x.what.startsWith('sound')));
  await page.locator('#stop-playback').click();
  await reopened();
  order(await flow(), 'mic stop', 'sound media', 'mic NotReadableError', 'mic open');

  // 재생 중에 듣기를 켜면 끝날 때까지 마이크를 열지 않음
  await page.locator('.mic-btn.listening').waitFor();
  await mic.click();
  assert.equal(await live(), 0);
  await flow();
  await page.evaluate(() => reply('첫 줄'));
  await page.waitForFunction(() => log.some((x) => x.what.startsWith('sound')));
  await mic.click();
  await reopened();
  order(await flow(), 'session playback', 'sound media', 'session play-and-record', 'mic open');

  // 권한이 거부되면 되풀이해서 묻지 않고 끝냄
  await page.locator('.mic-btn.listening').waitFor();
  await page.evaluate(() => { fail.push('NotAllowedError'); reply('둘째 줄'); });
  await page.getByText('음성 입력 중단', { exact: false }).waitFor();
  log = await flow();
  assert.equal(log.filter((x) => x.what.startsWith('mic Not')).length, 1);
  assert.equal(await live(), 0);
  assert.equal(await page.evaluate(() => navigator.audioSession.type), 'auto');

  // 누르는 동안: 떼도 열려 있던 마이크를 재생 때 닫고, 다음에 누를 때까지 열지 않음
  const settings = page.getByTitle('음성 입력 설정');
  await settings.click();
  await page.getByRole('radio', { name: '누르는 동안', exact: true }).click();
  await mic.dispatchEvent('pointerdown');
  await page.locator('.mic-btn.recording').waitFor();
  await mic.dispatchEvent('pointerup');
  assert.equal(await live(), 1);
  await flow();
  await page.evaluate(() => reply('첫 줄'));
  await page.waitForFunction(() => log.some((x) => x.what.startsWith('sound')));
  await page.waitForFunction(() => !stage.agent.busy);
  await page.waitForTimeout(500);
  log = await flow();
  order(log, 'mic stop', 'session playback', 'sound media', 'session auto');
  assert.ok(!log.some((x) => x.what === 'mic open'));
  await page.getByRole('radio', { name: '계속 듣기', exact: true }).click();
  await settings.click();

  // 기존 방식으로 바꾸면 마이크를 닫지 않고 쉬기만 함
  await page.locator('.tts-head').evaluate((el) => el.click());
  await page.locator('[aria-label="소리 출력"] button', { hasText: '기존' }).evaluate((el) => el.click());
  await mic.click();
  await page.locator('.mic-btn.listening').waitFor();
  await flow();
  await page.evaluate(() => reply('첫 줄'));
  await page.waitForFunction(() => log.some((x) => x.what.startsWith('sound')));
  assert.deepEqual(await page.evaluate(() => [tracks.at(-1).readyState, tracks.at(-1).enabled]), ['live', false]);
  await page.waitForFunction(() => !stage.agent.busy && tracks.at(-1).enabled);
  log = await flow();
  assert.ok(log.some((x) => x.what === 'sound shared'));
  assert.ok(!log.some((x) => /^(session|mic)/.test(x.what)));
  assert.deepEqual(errors, []);
});

test('switching between Nemotron and TinyASR, live and final-only, and language packs', { timeout: 45_000 }, async (t) => {
  const { page, errors, external } = await openStage(t, { real: false, model: 'nemotron' });
  const asked = () => page.evaluate(() => asked.splice(0));
  const settings = page.getByTitle('음성 입력 설정');
  const model = page.locator('.mic-settings select').first();
  const language = page.locator('.mic-settings select').nth(1);
  const live = page.getByRole('radio', { name: '실시간', exact: true });
  const final = page.getByRole('radio', { name: '일반', exact: true });
  const get = page.getByText('미리 받기', { exact: true });
  const ok = page.locator('.mic .badge.ok');
  const mic = page.locator('.mic-btn');
  // 버튼 녹음 한 번: 가짜 마이크로 0.8초
  const record = async (check) => {
    await mic.click();
    await page.locator('.mic-btn.recording').waitFor();
    await check?.();
    await page.waitForTimeout(800);
    await mic.click();
    await page.waitForFunction(() => asked.some(([type]) => type === 'transcribe' || type === 'stream-finish'));
    return (await asked()).map((m) => m.join(' ')).filter((m) => !m.startsWith('load'));
  };

  await settings.click();
  await page.getByRole('radio', { name: '버튼', exact: true }).click();
  assert.equal(await live.count(), 0);
  await get.click();
  await ok.waitFor();
  assert.deepEqual(await asked(), [['load', 'nemotron', 'korean']]);

  await model.selectOption('tinyasr');
  assert.equal(await ok.count(), 0);
  assert.match(await page.locator('.mic-settings').textContent(), /GPL-3\.0.*공식 배포처.*약 41MB/s);
  assert.equal(await live.getAttribute('aria-checked'), 'true');
  await get.click();
  await ok.waitFor();
  await language.selectOption('japanese'); // 다른 언어팩은 아직 준비 안 됨
  assert.equal(await ok.count(), 0);
  await language.selectOption('korean');
  await ok.waitFor();
  assert.deepEqual(await asked(), [['load', 'tinyasr', 'korean']]);

  const partial = page.locator('.mic-partial');
  assert.deepEqual(await record(() => partial.waitFor()), ['stream-start tinyasr korean', 'stream-finish tinyasr korean']);
  await final.click();
  assert.deepEqual(await record(), ['transcribe tinyasr korean']);
  assert.equal(await partial.count(), 0);
  if (process.env.SHOTS) await page.screenshot({ path: resolve(process.env.SHOTS, 'tinyasr-settings.png') });

  await model.selectOption('nemotron');
  assert.equal(await live.count(), 0);
  await get.click();
  await ok.waitFor();
  assert.deepEqual(await record(), ['stream-start nemotron korean', 'stream-finish nemotron korean']);
  await model.selectOption('tinyasr');
  assert.equal(await final.getAttribute('aria-checked'), 'true'); // 고른 방식을 기억
  assert.deepEqual(errors, []);
  assert.deepEqual(external, []);
});

// 확인음 검사 준비: 스피커로 나가는 소리를 모두 가짜 마이크로 되먹이고, 소리·수음 멈춤·마이크 여닫기를 순서대로 기록
async function watchCues(page) {
  await page.evaluate(() => {
    window.log = [];
    const at = (what, more) => log.push({ what, t: performance.now(), ...more });
    const air = new AudioContext();
    void air.resume();
    const room = air.createMediaStreamDestination();
    const meter = air.createAnalyser();
    window.heard = () => {
      const x = new Float32Array(meter.fftSize);
      meter.getFloatTimeDomainData(x);
      return Math.max(...x);
    };
    window.tracks = [];
    navigator.mediaDevices.getUserMedia = async () => {
      at('mic open');
      const stream = room.stream.clone();
      const [track] = stream.getAudioTracks();
      const stop = track.stop.bind(track);
      track.stop = () => { if (track.readyState === 'live') at('mic stop'); stop(); };
      tracks.push(track);
      return stream;
    };
    const { connect } = AudioNode.prototype;
    const echoes = new Map();
    AudioNode.prototype.connect = function (to, ...rest) {
      if (to === this.context.destination && this.context !== air) {
        let echo = echoes.get(this.context);
        if (!echo) {
          echo = this.context.createMediaStreamDestination();
          const back = air.createMediaStreamSource(echo.stream);
          connect.call(back, room);
          connect.call(back, meter);
          echoes.set(this.context, echo);
        }
        connect.call(this, echo);
      }
      return connect.call(this, to, ...rest);
    };
    window.speak = async (seconds) => {
      const osc = air.createOscillator();
      const gain = air.createGain();
      gain.gain.value = 0.2;
      osc.frequency.value = 200;
      osc.connect(gain);
      connect.call(gain, room);
      osc.start();
      osc.stop(air.currentTime + seconds);
      at('speak');
      await new Promise((resolve) => { osc.onended = resolve; });
      at('spoken');
    };
    const name = (ctx) => (ctx.baseLatency > 0.015 ? 'media' : 'shared');
    const { start } = OscillatorNode.prototype;
    OscillatorNode.prototype.start = function (when) {
      if (this.context !== air) at(`tone ${this.frequency.value} ${name(this.context)}`, { lead: when - this.context.currentTime });
      return start.call(this, when);
    };
    const { postMessage } = MessagePort.prototype;
    MessagePort.prototype.postMessage = function (m, ...rest) {
      if (typeof m?.paused === 'boolean') at(m.paused ? 'deaf' : 'hear');
      return postMessage.call(this, m, ...rest);
    };
    const hold = new BroadcastChannel('hold');
    window.asr = (state) => hold.postMessage({ hold: false, text: 'unexpected', ...state });
    let n = 0;
    window.reply = (text) => emit({ type: 'message', channel: 'codex', message: { id: 'c' + n++, from: 'session', text, event_id: null, files: [] } });
    emit({ type: 'hello', admins: {}, channels: [{ channel: 'codex', sessions: ['test'], connected: true }], history: {} });
  });
  return {
    count: () => page.evaluate(() => sent.length),
    sent: (n) => page.waitForFunction((n) => sent.length === n, n),
    until: (what) => page.waitForFunction((what) => log.some((x) => x.what.startsWith(what)), what),
    take: () => page.evaluate(() => log.splice(0)),
  };
}
const steps = (log) => log.map((x) => x.what);

test('hands-free: the sent cue plays with the microphone gated and is never recognised', { timeout: 60_000 }, async (t) => {
  const { page, errors } = await openStage(t, { real: false, model: 'nemotron', output: { mode: 'media' }, fakeVad: true });
  const cue = await watchCues(page);
  const mic = page.locator('.mic-btn');
  const CHIME = ['deaf', 'tone 784 shared', 'tone 1175 shared'];
  await mic.click();
  await page.locator('.mic-btn.listening').waitFor();
  await cue.take();

  await page.evaluate(() => speak(0.8));
  await cue.until('tone');
  assert.equal(await cue.count(), 1); // 이미 전송된 뒤에 울림
  await page.waitForFunction(() => heard() > 0.05); // 확인음이 정말 마이크까지 옴
  await cue.until('hear');
  await page.waitForTimeout(2200); // 새어 들어갔다면 말끝 판정까지 끝날 시간
  assert.equal(await cue.count(), 1);
  assert.equal(await page.locator('.mic-btn.recording').count(), 0);
  let log = await cue.take();
  // 마이크를 여닫지 않으므로 블루투스 길도 그대로
  assert.deepEqual(steps(log), ['speak', 'spoken', ...CHIME, 'hear']);
  const gate = log.at(-1).t - log[2].t;
  assert.ok(gate > 500 && gate < 1100, `막은 시간 ${gate}`);

  // 앞 말의 결과가 다음 말 도중에 오면, 그 말을 자르지 않고 끝난 뒤에 낸다
  await page.evaluate(async () => {
    asr({ hold: true });
    await speak(0.8);
  });
  await page.getByText('문장 마무리 중', { exact: false }).waitFor();
  await page.evaluate(() => {
    void speak(1.5);
    setTimeout(() => asr({}), 500);
  });
  await cue.sent(2);
  assert.ok(!steps(await page.evaluate(() => window.log)).includes('deaf'));
  await cue.sent(3);
  await cue.until('hear');
  log = steps(await cue.take());
  assert.deepEqual(log.slice(0, 7), ['speak', 'spoken', 'speak', 'spoken', ...CHIME]);

  // 소음으로 끝난 마디(빈 결과)는 소리 없음
  await page.waitForTimeout(1200);
  await cue.take();
  await page.evaluate(() => { asr({ text: '' }); return speak(0.6); });
  await page.getByText('인식된 말 없음').waitFor();
  await page.waitForTimeout(200);
  assert.deepEqual(steps(await cue.take()), ['speak', 'spoken']);

  // 확인음 도중에 답변이 시작돼도 마이크는 답변이 끝날 때까지 닫혀 있고, 끝나면 돌아옴
  await page.evaluate(() => { asr({}); void speak(0.8); });
  await cue.until('tone');
  await page.evaluate(() => reply('첫 줄'));
  await cue.until('mic stop');
  await page.waitForTimeout(900);
  assert.equal(await page.evaluate(() => tracks.at(-1).readyState), 'ended');
  await page.waitForFunction(() => !stage.agent.busy && tracks.at(-1).readyState === 'live');
  await page.locator('.mic-btn.listening').waitFor();
  assert.equal(await cue.count(), 4);

  // 끄면 전송만
  await page.locator('.tts-head').evaluate((el) => el.click());
  const toggle = page.getByLabel('말이 전송되면 확인음', { exact: true });
  assert.ok(await toggle.isChecked());
  await toggle.evaluate((el) => el.click());
  await page.waitForTimeout(300);
  await cue.take();
  await page.evaluate(() => speak(0.8));
  await cue.sent(5);
  await page.waitForTimeout(300);
  assert.deepEqual(steps(await cue.take()), ['speak', 'spoken']);
  assert.equal(await page.evaluate(() => JSON.parse(localStorage.getItem('cardinal.stage.output')).cue), false);
  assert.deepEqual(errors, []);
});

test('button modes: sent and failed cues, and media output once the microphone is closed', { timeout: 60_000 }, async (t) => {
  const { page, errors } = await openStage(t, { real: false, model: 'nemotron', output: { mode: 'media' }, asr: { autoSend: true } });
  const cue = await watchCues(page);
  const mic = page.locator('.mic-btn');
  const settings = page.getByTitle('음성 입력 설정');
  const choose = async (name) => {
    await settings.click();
    await page.getByRole('radio', { name, exact: true }).click();
    await settings.click();
  };
  const hold = async (ms) => {
    await mic.dispatchEvent('pointerdown');
    await page.locator('.mic-btn.recording').waitFor();
    await page.waitForTimeout(ms);
    await mic.dispatchEvent('pointerup');
  };
  const quiet = async () => {
    await cue.until('hear');
    return cue.take();
  };

  await choose('누르는 동안');
  await hold(700);
  assert.deepEqual(steps(await quiet()), ['mic open', 'deaf', 'tone 784 shared', 'tone 1175 shared', 'hear']);
  await hold(20); // 너무 짧음
  assert.deepEqual(steps(await quiet()), ['deaf', 'tone 330 shared', 'hear']);
  await page.evaluate(() => asr({ text: '' }));
  await hold(700);
  assert.deepEqual(steps(await quiet()), ['deaf', 'tone 330 shared', 'hear']);
  assert.equal(await cue.count(), 1);
  // 서버와 끊겨 못 보냄
  await page.evaluate(() => { asr({}); sock.readyState = 3; });
  await hold(700);
  assert.deepEqual(steps(await quiet()), ['deaf', 'tone 330 shared', 'hear']);
  await page.evaluate(() => { sock.readyState = 1; });
  // 확인음 도중에 다시 누르면 바로 듣는다
  await hold(700);
  await cue.until('tone');
  await mic.dispatchEvent('pointerdown');
  await page.waitForFunction(() => log.at(-1).what === 'hear');
  let log = await cue.take();
  assert.ok(log.at(-1).t - log[0].t < 400);
  await mic.dispatchEvent('pointerup');
  await quiet();

  // 버튼: 전사하는 동안 마이크가 이미 닫혀 있으므로 미디어로, 블루투스가 깨어날 무음을 앞에 둔다
  await choose('버튼');
  await cue.take();
  const before = await cue.count();
  await mic.click();
  await page.locator('.mic-btn.recording').waitFor();
  await page.waitForTimeout(700);
  await mic.click();
  await cue.until('tone 1175');
  log = await cue.take();
  assert.deepEqual(steps(log), ['mic open', 'mic stop', 'tone 784 media', 'tone 1175 media']);
  assert.ok(log[2].t - log[1].t >= 490 && log[2].lead > 0.27);
  assert.equal(await cue.count(), before + 1);
  assert.deepEqual(errors, []);
});
