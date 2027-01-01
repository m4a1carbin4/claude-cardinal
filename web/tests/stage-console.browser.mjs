// 스테이지 위 콘솔 오버레이와 파일 미리보기 창: 여닫는 동안 스테이지 연결·음성·마이크·인식 워커가 이어지는지, 뒤로 가기, 모바일 키보드.
// 진짜 서버(임시 홈·임의 포트, 가짜 세션)를 쓰고 음성 모델·합성·터미널만 모의한다. 환경 변수는 stage-channel.browser.mjs 와 같음
import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { startServer } from './stage-server.mjs';

const shots = process.env.SHOTS;

async function open(t, options) {
  const { url, home, tool } = await startServer(t);
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--autoplay-policy=no-user-gesture-required', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader',
      '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({ locale: 'ko-KR', serviceWorkers: 'block', permissions: ['microphone'], ...options });
  const page = await context.newPage();
  page.setDefaultTimeout(15_000);
  const errors = [];
  const docs = []; // 받은 문서: 페이지나 iframe 이 다시 불려 오면 늘어남
  const sockets = [];
  const spoken = [];
  const typed = []; // 터미널로 간 입력
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => r.resourceType() === 'document' && docs.push(new URL(r.url()).pathname));
  page.on('websocket', (s) => sockets.push(new URL(s.url()).pathname));

  await context.addInitScript(() => {
    if (window !== parent) return;
    localStorage.setItem('cardinal.stage.tts', 'host');
    localStorage.setItem('cardinal.stage.voice', JSON.stringify({ mode: 'vad', smart: false, partial: false }));
    localStorage.setItem('cardinal.asr', JSON.stringify({ model: 'tinyasr', language: 'korean' }));
    const WorkerClass = window.Worker;
    window.workers = [];
    window.Worker = class extends WorkerClass {
      constructor(src, ...rest) {
        super(src, ...rest);
        this.src = String(src);
        this.dead = false;
        window.workers.push(this);
      }
      terminate() {
        this.dead = true;
        super.terminate();
      }
    };
    const { mediaDevices } = navigator;
    if (!mediaDevices) return;
    const getUserMedia = mediaDevices.getUserMedia.bind(mediaDevices);
    window.tracks = [];
    mediaDevices.getUserMedia = async (c) => {
      const stream = await getUserMedia(c);
      window.tracks.push(...stream.getAudioTracks());
      return stream;
    };
  });
  await context.route('**/api/stage/tts/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/status')) return route.fulfill({ json: { host: { url: 'test', ok: true }, device: {} } });
    if (path.endsWith('/speakers')) {
      return route.fulfill({ json: { speakers: [{ id: 'test', label: 'Seoyeon ko F 1', is_default: true, speaker_modes: ['reference'] }] } });
    }
    if (path.endsWith('/generate')) {
      spoken.push(route.request().postDataJSON().text);
      return route.fulfill({ body: Buffer.from(new Float32Array(route.request().postDataJSON().text === '긴 답변' ? 44100 * 8 : 8820).buffer), contentType: 'application/octet-stream' });
    }
    return route.fulfill({ status: 404 });
  });
  // 인식 모델은 받지 않는다. 같은 워커인지는 워커가 만들어질 때 정한 번호로 본다
  await context.route(/\/assets\/worker-[^/]*\.js$/, (route) => route.fulfill({
    contentType: 'text/javascript',
    body: "const born=Math.random();new BroadcastChannel('born').onmessage=({data})=>{if(data==='?')new BroadcastChannel('born').postMessage(born)};" +
      "onmessage=({data})=>{if(data.type==='load')postMessage({type:'ready',model:data.model,cpu:data.cpu,device:'wasm',pack:'ko'})}",
  }));
  // 테스트 서버엔 관리자 세션이 없어서 상태 메뉴의 "스테이지" 링크가 안 나옴
  await context.route('**/api/health', async (route) => {
    const res = await route.fetch();
    return route.fulfill({ response: res, json: { ...(await res.json()), admin: { name: 'e2e-claude', active: 'claude', alive: true } } });
  });
  // 가짜 세션은 SDK 라 터미널이 없다. 화면에만 tmux 세션으로 보이게 하고 터미널 소켓은 여기서 받는다 (진짜 tmux 는 안 건드림)
  const asTmux = (text) => text.replaceAll(/"backend":\s*"sdk"/g, '"backend":"tmux"');
  await context.route(/\/api\/sessions(\?.*)?$/, async (route) => {
    const res = await route.fetch();
    return route.fulfill({ response: res, body: asTmux(await res.text()) });
  });
  await context.routeWebSocket('**/ws/events*', (ws) => {
    const server = ws.connectToServer();
    server.onMessage((m) => ws.send(asTmux(String(m))));
  });
  const terminals = [];
  await context.routeWebSocket('**/ws/term/**', (ws) => {
    terminals.push(new URL(ws.url()).pathname.split('/').pop());
    ws.onMessage((m) => typed.push(JSON.parse(String(m))));
    ws.send(Buffer.from('fake terminal\r\n$ '));
  });

  await page.goto(url + '/');
  await page.waitForFunction(() => window.tts?.enabled && window.stage?.agent);
  await page.getByText('연결됨', { exact: true }).waitFor({ state: 'attached' });
  const overlay = page.locator('#console');
  const frame = page.frameLocator('#console iframe');
  return {
    url, home, tool, context, page, overlay, frame, errors, docs, sockets, spoken, typed, terminals,
    stageSockets: () => sockets.filter((p) => p === '/ws/stage').length,
    until: async (what, check) => {
      for (let i = 0; !check(); i++) {
        assert.ok(i < 200, `timeout: ${what}`);
        await page.waitForTimeout(50);
      }
    },
    closed: () => page.waitForFunction(() => getComputedStyle(document.getElementById('console')).visibility === 'hidden' && !history.state?.console),
    shot: (name) => shots && page.screenshot({ path: `${shots}/console-${name}.png` }),
  };
}

test('opening and closing the console keeps the stage, microphone and recogniser running', { timeout: 60_000 }, async (t) => {
  const { url, tool, context, page, overlay, frame, errors, docs, sockets, spoken, terminals, typed, stageSockets, until, closed, shot } =
    await open(t, { viewport: { width: 1440, height: 810 } });
  const link = page.locator('#chat-link');
  const close = overlay.getByRole('button', { name: '콘솔 닫기' });

  // 계속 듣기를 켜 둔 채로 시작
  await page.locator('.mic-btn').click();
  await page.locator('.mic-btn.listening').waitFor();
  await page.waitForFunction(() => workers.some((w) => /\/worker-/.test(w.src)));
  const probe = () => page.evaluate(async () => {
    const channel = new BroadcastChannel('born');
    const born = await new Promise((ok, no) => {
      channel.onmessage = (e) => ok(e.data);
      setTimeout(() => no(new Error('recogniser worker is gone')), 5000);
      channel.postMessage('?');
    });
    channel.close();
    window.mark ??= Math.random();
    return {
      born, mark: window.mark,
      workers: workers.map((w) => [w.src, w.dead]),
      tracks: tracks.map((x) => [x.id, x.readyState]),
      listening: !!document.querySelector('.mic-btn.listening'),
    };
  });
  const before = await probe();
  assert.ok(before.listening && before.tracks.some(([, s]) => s === 'live'));
  assert.ok(before.workers.every(([, dead]) => !dead));
  assert.equal(await overlay.locator('iframe').count(), 0); // 열기 전에는 콘솔을 받지 않음
  assert.equal(stageSockets(), 1);
  const length = await page.evaluate(() => history.length);

  // 여닫기: ✕, 뒤로 가기, 콘솔 안 "스테이지"
  await link.click();
  await frame.locator('.app .topbar.embedded').waitFor();
  await frame.locator('.sv-title').getByText('e2e-claude').waitFor();
  await shot('1-wide');
  const top = await overlay.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const hit = (x, y) => document.elementFromPoint(x, y).closest('#console') === el;
    return { box: [r.x, r.y, r.width, r.height], over: hit(20, 20) && hit(innerWidth - 20, 400) && hit(300, innerHeight - 20) };
  });
  assert.deepEqual(top, { box: [0, 0, 1440, 810], over: true }); // 두 패널과 버튼보다 위
  assert.equal(await page.evaluate(() => document.activeElement.tagName), 'IFRAME');
  await close.click();
  await closed();
  assert.notEqual(await page.evaluate(() => document.activeElement.tagName), 'IFRAME');
  for (let i = 0; i < 4; i++) {
    await link.click();
    await page.waitForFunction(() => history.state?.console);
    if (i % 2) await page.goBack();
    else await close.click();
    await closed();
  }
  await link.click();
  await frame.locator('.edge-tab.right').click();
  await frame.locator('a.chip', { hasText: '스테이지' }).click();
  await closed();
  await page.goForward(); // 앞으로 가기는 다시 열기
  await page.locator('#console.open').waitFor();

  // 열려 있는 동안에도 답변은 소리로
  const n = spoken.length;
  await tool('e2e-claude', 'router_send', { channel: 'claude', text: '콘솔을 보는 중에 온 말' });
  await until('speech under the overlay', () => spoken.length > n);
  assert.equal(spoken.at(-1), '콘솔을 보는 중에 온 말');
  await page.waitForFunction(() => !stage.agent.busy);

  // 콘솔 안에서 스테이지를 또 열 길이 없음
  await frame.getByRole('button', { name: '⊞ 타일' }).click();
  assert.equal(await frame.getByText('🎭 스테이지 칸').count(), 0);
  assert.equal(await frame.locator('option[value="@stage"]').first().isDisabled(), true);
  await frame.getByRole('button', { name: '⊞ 타일' }).click();

  // 콘솔 안 #링크도 방문 기록을 안 쌓음 (쌓이면 뒤로 가기가 오버레이를 못 닫음)
  await frame.locator('body').evaluate((el) => {
    el.insertAdjacentHTML('beforeend', '<a id="hash-link" href="#bus" style="position:fixed;top:60px;left:50%;z-index:99">x</a>');
  });
  await frame.locator('#hash-link').click();
  await frame.locator('.views button.on', { hasText: '세션 채널' }).waitFor();
  await page.goBack();
  await closed();
  await link.click();
  await frame.locator('.sv-title').getByText('e2e-claude').waitFor();
  await frame.locator('#hash-link').evaluate((el) => el.remove());

  // 다른 곳에서 온 메시지로는 안 닫힘
  await page.evaluate(() => postMessage({ type: 'cardinal-overlay-close' }, location.origin));
  await page.waitForTimeout(100);
  assert.ok(await page.locator('#console.open').count());
  await close.click();
  await closed();

  // 채널을 바꾸면 콘솔은 다시 불러오지 않고 그 세션으로
  const r = await fetch(url + '/api/sessions/e2e-worker/routes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platform: 'stage', channel: 'agy', history: 20, history_source: 'db', allow_send: true }),
  });
  assert.equal(r.status, 201);
  await page.locator('.st-agent[data-agent="agy"] .dot.ok').waitFor();
  await page.locator('.st-agent[data-agent="agy"]').click();
  await link.getByText('e2e-worker 열기').click();
  await frame.locator('.sv-title').getByText('e2e-worker').waitFor();
  await until('worker terminal', () => terminals.at(-1) === 'e2e-worker');
  assert.equal(await page.evaluate(() => document.querySelector('#console iframe').contentWindow.location.href), `${url}/console?embed=1#s=e2e-worker`);

  // 닫은 뒤 친 글자는 숨은 터미널로 가지 않고, 스테이지 단축키는 그대로
  await frame.locator('.term').click();
  await page.keyboard.type('a');
  await until('typing in the terminal', () => typed.some((m) => m.t === 'i' && m.d === 'a'));
  await close.click();
  await closed();
  typed.length = 0;
  await page.keyboard.press('h');
  await page.locator('#panel').waitFor({ state: 'hidden' });
  await page.keyboard.press('h');
  await page.keyboard.press('d');
  await page.locator('#drive-panel').waitFor({ state: 'hidden' });
  await page.keyboard.press('d');
  assert.deepEqual(typed.filter((m) => m.t === 'i'), []);

  // Ctrl·Shift·가운데 클릭은 새 탭·새 창 (헤드리스 셸은 이렇게 연 탭의 주소를 알려 주지 않아 열렸는지만 봄)
  assert.equal(await link.getAttribute('href'), '/console#s=e2e-worker');
  for (const how of [{ modifiers: ['Control'] }, { modifiers: ['Shift'] }, { button: 'middle' }]) {
    const [tab] = await Promise.all([context.waitForEvent('page'), link.click(how)]);
    await tab.close();
    assert.equal(await page.locator('#console.open').count(), 0);
  }

  const after = await probe();
  assert.deepEqual(after, before); // 같은 페이지·같은 워커·같은 마이크
  assert.deepEqual(docs, ['/', '/console']); // 스테이지도 콘솔도 한 번씩만 받음
  assert.equal(stageSockets(), 1);
  assert.equal(sockets.filter((p) => p === '/ws/events').length, 1);
  assert.equal(await page.evaluate(() => history.length), length + 1); // 여닫아도 기록이 쌓이지 않음
  assert.deepEqual(errors, []);

  // 연 채로 새로고침하면 콘솔이 다시 열리고, 뒤로 가기로 닫힘
  await link.click();
  await page.reload();
  await frame.locator('.sv-title').getByText('e2e-worker').waitFor();
  await page.goBack();
  await closed();
  assert.equal(new URL(page.url()).pathname, '/');

  // 콘솔에서 토큰을 바꿨을 때만, 닫으면 스테이지도 새 토큰으로 다시 시작
  await link.click();
  await frame.locator('.sv-title').waitFor();
  await frame.locator('body').evaluate(() => localStorage.setItem('cardinal.token', 'e2e'));
  await Promise.all([page.waitForEvent('load'), close.click()]);
  await page.waitForFunction(() => window.stage?.agent);
  assert.equal(await page.locator('#console iframe').count(), 0);
});

test('phone: the console key bar and the stage input stay above the keyboard', { timeout: 60_000 }, async (t) => {
  const { page, overlay, frame, errors, docs, typed, stageSockets, until, closed, shot } =
    await open(t, { viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
  // 안드로이드 interactive-widget=resizes-content: 키보드만큼 창이 줄어듦
  const keyboard = (on) => page.setViewportSize({ width: 390, height: on ? 440 : 780 });
  const chat = page.locator('.panel-toggle:not(.drive-toggle)');
  const drive = page.locator('.drive-toggle');
  assert.match(await page.locator('meta[name=viewport]').getAttribute('content'), /interactive-widget=resizes-content/);

  // 스테이지 입력창: 키보드 위에 다 보이고, 열린 패널이 저절로 접히지 않음
  const sayBottom = () => page.locator('#say').evaluate((el) => innerHeight - el.getBoundingClientRect().bottom);
  const gap = await sayBottom();
  await chat.tap();
  await page.locator('#say-text').tap();
  await keyboard(true);
  await page.waitForFunction(() => innerHeight === 440);
  assert.equal(await sayBottom(), gap);
  assert.ok(await page.locator('#panel').isVisible());
  assert.ok(await page.locator('#say').evaluate((el) => el.getBoundingClientRect().top > 0));
  await shot('2-phone-stage-keyboard');
  await keyboard(false);

  await page.locator('#chat-link').tap();
  const keybar = frame.locator('.term-keybar');
  await keybar.waitFor();
  await shot('3-phone-console');
  const bottom = () => keybar.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const host = window.frameElement.getBoundingClientRect();
    return { left: parent.innerHeight - (host.top + r.bottom), top: host.top + r.top };
  });
  assert.ok(Math.abs((await bottom()).left) < 1);
  // ✕ 가 콘솔 메뉴를 가리지 않음
  const x = await overlay.locator('.st-console-close').boundingBox();
  const nav = await frame.locator('.views').boundingBox();
  assert.ok(nav.x + nav.width <= x.x, `${nav.x + nav.width} > ${x.x}`);
  await frame.locator('.term').tap();
  await keyboard(true);
  await frame.locator('html.kb-open').waitFor();
  await page.waitForFunction(() => {
    const el = document.querySelector('#console iframe');
    const bar = el.contentDocument.querySelector('.term-keybar').getBoundingClientRect();
    return Math.abs(innerHeight - bar.bottom) < 1 && bar.top > 0 && innerHeight === 440;
  });
  await keybar.getByRole('button', { name: 'Tab', exact: true }).tap();
  await until('key bar input', () => typed.some((m) => m.t === 'i' && m.d === '\t'));
  await shot('4-phone-console-keyboard');

  // 숨은 동안에는 스테이지에서 키보드를 여닫아도 터미널 크기가 안 바뀜
  await keyboard(false);
  await frame.locator('html:not(.kb-open)').waitFor();
  await page.waitForTimeout(300);
  await page.goBack();
  await closed();
  typed.length = 0;
  await keyboard(true);
  await page.waitForTimeout(300);
  await keyboard(false);
  await page.waitForTimeout(300);
  assert.deepEqual(typed, []);

  // iOS: 창은 그대로고 보이는 영역만 줄어듦 → 오버레이가 따라 줄어듦
  await page.locator('#chat-link').tap();
  await page.evaluate(() => {
    const vv = window.visualViewport;
    Object.defineProperty(vv, 'height', { configurable: true, get: () => 430 });
    Object.defineProperty(vv, 'offsetTop', { configurable: true, get: () => 20 });
    vv.dispatchEvent(new Event('resize'));
  });
  const ios = await overlay.boundingBox();
  assert.deepEqual([ios.y, ios.height], [20, 430]);
  await page.waitForFunction(() => {
    const el = document.querySelector('#console iframe');
    return Math.abs(el.contentDocument.querySelector('.term-keybar').getBoundingClientRect().bottom - 430) < 1;
  });
  await page.evaluate(() => {
    delete window.visualViewport.height;
    delete window.visualViewport.offsetTop;
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await overlay.locator('.st-console-close').tap();
  await closed();

  // 좌 드라이브·우 채팅 패널은 전과 같이 하나씩만 열림
  await drive.tap();
  assert.ok(await page.locator('#drive-panel').isVisible() && await page.locator('#panel').isHidden());
  await chat.tap();
  assert.ok(await page.locator('#panel').isVisible() && await page.locator('#drive-panel').isHidden());
  assert.deepEqual(docs, ['/', '/console']);
  assert.equal(stageSockets(), 1);
  assert.deepEqual(errors, []);
});

// 미리보기 시험 준비: 대화에 그림 2장·영상·음성·글·모르는 파일을 보낸다
async function withFiles(t, options, init) {
  const s = await open(t, options);
  const { home, tool, page } = s;
  if (init) {
    await s.context.addInitScript(init);
    await page.reload();
    await page.waitForFunction(() => window.tts?.enabled && window.stage?.agent);
    await page.getByText('연결됨', { exact: true }).waitFor({ state: 'attached' });
  }
  const dir = home + '/drive/shared/';
  copyFileSync('public/banner.png', dir + 'one.png');
  copyFileSync('public/icon-512.png', dir + 'two.png');
  copyFileSync('tests/clip.webm', dir + 'clip.webm');
  const wav = Buffer.alloc(44 + 16000, 128); // 2초 8bit 8kHz
  wav.write('RIFF', 0); wav.writeUInt32LE(36 + 16000, 4); wav.write('WAVEfmt ', 8); wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22); wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(8000, 28);
  wav.writeUInt16LE(1, 32); wav.writeUInt16LE(8, 34); wav.write('data', 36); wav.writeUInt32LE(16000, 40);
  writeFileSync(dir + 'short.wav', wav);
  writeFileSync(dir + 'note.html', '<b>그대로 보이는 글</b>');
  writeFileSync(dir + 'raw.bin', Buffer.from([0, 255, 254, 1]));
  // 글이 없어서 소리로 읽지는 않음
  const names = ['one.png', 'clip.webm', 'two.png', 'short.wav', 'note.html', 'raw.bin'];
  await tool('e2e-claude', 'router_send', { channel: 'claude', text: '', files: names.map((n) => dir + n) });
  const viewer = page.locator('#viewer');
  const file = (name) => page.locator(`.st-log:not([hidden]) .msg .files a[title="${name}"]`);
  await file('raw.bin').waitFor({ state: 'attached' });
  return {
    ...s, dir, viewer, file,
    quit: viewer.getByRole('button', { name: '미리보기 닫기' }),
    gone: () => page.waitForFunction(() => !document.querySelector('#viewer').classList.contains('open') && !history.state?.viewer && !document.getElementById('panel').inert),
    shot: (name) => shots && page.screenshot({ path: `${shots}/viewer-${name}.png` }),
  };
}

test('file previews open in the page: no reload, reconnect or new tab, and listening goes on', { timeout: 60_000 }, async (t) => {
  const { page, context, overlay, viewer, file, quit, gone, dir, errors, docs, stageSockets, spoken, tool, until, shot } =
    await withFiles(t, { viewport: { width: 1440, height: 810 } });
  await page.locator('.mic-btn').click();
  await page.locator('.mic-btn.listening').waitFor();
  const probe = () => page.evaluate(() => ({
    mark: (window.mark ??= Math.random()),
    workers: workers.map((w) => [w.src, w.dead]),
    tracks: tracks.map((x) => [x.id, x.readyState, x.enabled]),
    listening: !!document.querySelector('.mic-btn.listening'),
  }));
  const before = await probe();
  assert.ok(before.listening);
  const length = await page.evaluate(() => history.length);
  const documents = docs.length;

  // 그림: 이 글의 그림끼리 넘기기, 원본 크기
  await file('one.png').click();
  const img = viewer.locator('img');
  await viewer.getByText('1 / 2').waitFor();
  await page.waitForFunction(() => document.querySelector('#viewer img').naturalWidth > 1);
  await shot('1-image');
  const width = () => img.evaluate((el) => Math.round(el.getBoundingClientRect().width));
  const fitted = await width();
  await viewer.getByRole('button', { name: '원본 크기로 보기' }).click();
  assert.notEqual(await width(), fitted);
  await img.click();
  assert.equal(await width(), fitted);
  await page.keyboard.press('ArrowRight');
  await viewer.getByText('two.png').waitFor();
  await viewer.getByRole('button', { name: '다음 그림' }).click();
  await viewer.getByText('one.png').waitFor();
  // 스테이지 단축키는 안 먹고, Esc 로 닫힘
  await page.keyboard.press('m');
  await page.keyboard.press('h');
  await page.keyboard.press('Escape');
  await gone();
  assert.ok(await page.locator('#panel').isVisible());

  // 글(HTML 도 글로), 모르는 파일. 바깥 누르기로 닫기
  await file('note.html').click();
  await viewer.locator('pre', { hasText: '<b>그대로 보이는 글</b>' }).waitFor();
  await viewer.locator('.vw-body').click({ position: { x: 5, y: 300 } });
  await gone();
  await file('raw.bin').click();
  await viewer.getByText('미리보기 없음').waitFor();
  const [got] = await Promise.all([page.waitForEvent('download'), viewer.locator('.vw-save').click()]);
  assert.equal(got.suggestedFilename(), 'raw.bin');
  await quit.click();
  await gone();

  // 내가 보낸 파일도 같음
  await page.getByLabel('붙일 파일').setInputFiles([{ name: 'mine.txt', mimeType: 'text/plain', buffer: Buffer.from('내가 보낸 글') }]);
  await page.getByRole('button', { name: '보내기' }).click();
  await file('mine.txt').click();
  await viewer.locator('pre', { hasText: '내가 보낸 글' }).waitFor();
  // 뒤로 가기, 앞으로 가기
  await page.goBack();
  await gone();
  await page.goForward();
  await viewer.locator('pre', { hasText: '내가 보낸 글' }).waitFor();
  // 콘솔이 위에 겹치면 콘솔 → 미리보기 순서로 닫힘
  await page.locator('#chat-link').evaluate((el) => el.click());
  await page.locator('#console.open').waitFor();
  assert.ok(await viewer.evaluate((el) => el.inert));
  await page.goBack();
  await page.waitForFunction(() => !document.querySelector('#console.open'));
  assert.deepEqual(await page.evaluate(() => ['viewer', 'panel', 'console'].map((id) => document.getElementById(id).inert)), [false, true, true]);
  await page.goBack();
  await gone();
  // 콘솔 iframe 하나 말고는 불러온 문서가 없음 (받기는 문서 요청으로 시작해 내려받기로 바뀜)
  assert.deepEqual(docs.slice(documents).filter((p) => !p.endsWith('/raw.bin')), ['/console']);

  // 드라이브 패널: 보는 사이 세션이 고치면 새 내용
  const drive = page.locator('#drive-panel .dr-list');
  await drive.getByText('shared', { exact: true }).click();
  await drive.getByText('note.html').click();
  await viewer.locator('pre', { hasText: '그대로' }).waitFor();
  await tool('e2e-claude', 'drive_write', { path: '/shared/note.html', content: '고친 글' });
  await viewer.locator('pre', { hasText: '고친 글' }).waitFor();
  await quit.click();
  await gone();
  assert.ok(await drive.getByText('note.html').isVisible());

  assert.deepEqual(await probe(), before);
  assert.equal(stageSockets(), 1);
  assert.equal(context.pages().length, 1);
  assert.ok((await page.evaluate(() => history.length)) <= length + 2); // 닫을 때마다 지워서 쌓이지 않음

  // Ctrl·가운데 클릭은 새 탭 그대로
  for (const [target, click] of [[file('one.png'), { modifiers: ['ControlOrMeta'] }], [drive.getByText('one.png'), { button: 'middle' }]]) {
    const [tab] = await Promise.all([context.waitForEvent('page'), target.click(click)]);
    await tab.close();
  }
  assert.ok(await viewer.isHidden());

  // 그림을 여닫아도 읽던 답변은 이어짐
  await page.evaluate(() => { window.cut = []; stage.agent.on('end', (e) => cut.push(e.interrupted)); });
  await tool('e2e-claude', 'router_send', { channel: 'claude', text: '긴 답변' });
  await page.waitForFunction(() => stage.agent.busy);
  await file('two.png').click();
  await viewer.getByText('2 / 2').waitFor();
  await quit.click();
  await gone();
  assert.deepEqual(await page.evaluate(() => [stage.agent.busy, cut.length]), [true, 0]);

  // 영상: 소리가 나는 동안 읽던 답변은 멈추고, 마이크를 쉬고, 새 답변은 기다림
  await file('clip.webm').click();
  const video = viewer.locator('video');
  await page.waitForFunction(() => document.querySelector('#viewer video').readyState >= 2);
  assert.ok(await video.evaluate((v) => v.paused));
  const paused = (on) => page.waitForFunction((x) => tracks.at(-1).readyState === 'live' && tracks.at(-1).enabled !== x && !!document.querySelector('.mic-btn.listening') !== x, on);
  await video.evaluate((v) => v.play());
  await paused(true);
  await page.waitForFunction(() => cut.length === 1 && cut[0] && !stage.agent.busy);
  await shot('2-video');
  const said = spoken.length;
  await tool('e2e-claude', 'router_send', { channel: 'claude', text: '영상 중에 온 답변' });
  await page.getByText('영상 중에 온 답변').first().waitFor({ state: 'attached' });
  await page.waitForTimeout(700);
  assert.equal(spoken.length, said);
  assert.ok(await video.evaluate((v) => !v.paused));
  // 음소거하면 소리가 없으니 다시 듣고 읽음
  await video.evaluate((v) => (v.muted = true));
  await until('reply read after mute', () => spoken.length > said);
  await paused(false);
  await video.evaluate((v) => (v.muted = false));
  await paused(true);
  const clip = await video.elementHandle();
  await page.goBack();
  await gone();
  await paused(false);
  assert.ok(await clip.evaluate((v) => v.paused && !v.isConnected));

  // 음성: 끝까지 재생되면 창이 열려 있어도 다시 들음
  await file('short.wav').click();
  await viewer.locator('audio').evaluate((a) => a.play());
  await paused(true);
  await paused(false);
  await quit.click();
  await gone();

  assert.deepEqual((await probe()).tracks, before.tracks);
  assert.equal(stageSockets(), 1);
  assert.equal(await overlay.evaluate((el) => el.classList.contains('open')), false);
  assert.ok(readFileSync(dir + 'one.png').length);
  assert.deepEqual(errors, []);
});

test('phone: previews with media output close the microphone first, and the app channel link closes them', { timeout: 60_000 }, async (t) => {
  const { page, viewer, file, gone, errors, docs, stageSockets, shot } = await withFiles(t,
    { viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true }, () => {
      if (window !== parent) return;
      localStorage.setItem('cardinal.stage.output', JSON.stringify({ mode: 'media' }));
      window.CardinalChannel = { postMessage() {} };
      window.heard = []; // 실제로 소리가 나기 시작했을 때 열려 있던 마이크 수
      document.addEventListener('playing', () => heard.push(tracks.filter((x) => x.readyState === 'live').length), true);
    });
  const sockets = stageSockets();
  const documents = docs.length;
  await page.locator('.mic-btn').tap();
  await page.locator('.mic-btn.listening').waitFor();
  const live = () => page.evaluate(() => tracks.filter((x) => x.readyState === 'live').length);
  await page.getByText('☰ 대화').tap();

  // 밀어서 넘기기
  await file('one.png').tap();
  await viewer.getByText('1 / 2').waitFor();
  await shot('3-phone');
  await viewer.locator('.vw-body').evaluate((el) => {
    const fire = (type, x) => {
      const touch = new Touch({ identifier: 1, target: el, clientX: x, clientY: 300 });
      el.dispatchEvent(new TouchEvent(type, { touches: type === 'touchend' ? [] : [touch], changedTouches: [touch], bubbles: true }));
    };
    fire('touchstart', 300);
    fire('touchend', 120);
  });
  await viewer.getByText('2 / 2').waitFor();
  assert.ok(await page.evaluate(() => [...document.querySelectorAll('.vw-bar > :not([hidden])')].every((el) => el.getBoundingClientRect().right <= innerWidth)));
  await page.goBack();
  await gone();

  await file('clip.webm').tap();
  await viewer.locator('video').evaluate((v) => v.play().catch(() => {}));
  await page.waitForFunction(() => !document.querySelector('#viewer video').paused && document.querySelector('#viewer video').currentTime > 0.3);
  assert.equal(await live(), 0);
  // 바로 잡아 세운 첫 재생 말고, 이어서 난 소리는 마이크가 닫힌 뒤
  assert.equal(await page.evaluate(() => heard.at(-1)), 0);

  // 미리보기와 콘솔이 겹친 채 앱 알림을 누르면 둘 다 닫고 그 채널로
  await page.locator('#chat-link').evaluate((el) => el.click());
  await page.locator('#console.open').waitFor();
  await page.evaluate(() => CardinalChannel.onmessage({ data: 'agy' }));
  await gone();
  await page.waitForFunction(() => !document.querySelector('#console.open') && !history.state?.console);
  await page.locator('.st-agent.on[data-agent="agy"]').waitFor({ state: 'attached' });
  await page.locator('.mic-btn.listening').waitFor();
  assert.equal(await live(), 1);
  assert.equal(stageSockets(), sockets);
  assert.deepEqual(docs.slice(documents), ['/console']);
  assert.deepEqual(errors, []);
});
