// 채널별 목소리: 진짜 서버의 목소리 저장소에 둘을 넣고, 답이 온 채널의 화자 id 로 합성을 요청하는지 본다 (엔진은 가짜).
// PYTHON, CHROMIUM_PATH, SHOTS: stage-channel.browser.mjs 와 같음
import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { startServer } from './stage-server.mjs';

test('Each channel speaks in its own voice', { timeout: 120_000 }, async (t) => {
  const { url, tool } = await startServer(t);
  const api = async (method, path, body) => {
    const r = await fetch(url + path, { method, headers: { 'content-type': 'application/json' }, body: body && JSON.stringify(body) });
    assert.ok(r.ok, `${method} ${path}: ${r.status}`);
    return r.json();
  };
  const ids = {};
  for (const name of ['arona_t', 'prana_t']) {
    const recipe = { name, language: 'ko', source: { type: 'blend', a: 'x', b: 'y', t: 0.5 }, embedding: Array(192).fill(0.1) };
    ids[name] = (await api('POST', '/api/stage/voices', { recipe })).id;
  }
  await api('PUT', '/api/stage/voices/active', { id: ids.arona_t });
  await api('POST', '/api/sessions/e2e-worker/routes', { platform: 'stage', channel: 'agy', history: 20, history_source: 'db', allow_send: true });

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--autoplay-policy=no-user-gesture-required', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  t.after(() => browser.close());
  const open = async (init) => {
    const page = await browser.newPage({ locale: 'ko-KR', viewport: { width: 1440, height: 1000 }, serviceWorkers: 'block' });
    page.setDefaultTimeout(15_000);
    const spoken = [];
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.addInitScript(() => localStorage.setItem('cardinal.stage.tts', 'host'));
    await page.route('**/api/stage/tts/**', (route) => {
      const path = new URL(route.request().url()).pathname;
      if (path.endsWith('/status')) return route.fulfill({ json: { host: { url: 'test', ok: true }, device: {} } });
      if (path.endsWith('/speakers')) {
        if (route.request().method() === 'GET') return route.fulfill({ json: { speakers: [] } });
        const { label } = route.request().postDataJSON();
        return route.fulfill({ json: { id: `spk-${label}`, label, speaker_modes: ['embedding'] } });
      }
      if (path.endsWith('/generate')) {
        const b = route.request().postDataJSON();
        spoken.push([b.text, b.speaker_embedding_id]);
        return route.fulfill({ body: Buffer.from(new Float32Array(4410).buffer), contentType: 'application/octet-stream' });
      }
      return route.fulfill({ status: 404 });
    });
    await init?.(page);
    await page.goto(url + '/');
    await page.waitForFunction(() => window.tts?.enabled && window.stage?.agent && window.tts.state.voices.length === 2);
    await page.getByText('연결됨', { exact: true }).waitFor();
    return { page, spoken, errors };
  };
  const wait = async (spoken, n) => {
    for (let i = 0; spoken.length < n && i < 200; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(spoken.length, n);
    return spoken[n - 1];
  };
  const say = (session, channel, text) => tool(session, 'router_send', { channel, text });
  const ARONA = 'spk-stage:arona_t';
  const PRANA = 'spk-stage:prana_t';

  const { page, spoken, errors } = await open();
  // 따로 안 정하면 agy 도 기본 목소리 (예전과 같음)
  await page.locator('.st-agent[data-agent="agy"]').click();
  await say('e2e-worker', 'agy', '정하기 전');
  assert.deepEqual(await wait(spoken, 1), ['정하기 전', ARONA]);

  // 설정에서 agy 만 바꿈
  await page.locator('.tts-head').evaluate((el) => { for (let d = el.closest('details'); d; d = d.parentElement.closest('details')) d.open = true; });
  await page.locator('.tts-head').click();
  await page.locator('[data-voice-channel="agy"]').selectOption({ label: 'prana_t' });
  await page.waitForFunction(() => window.tts.state.byChannel?.agy);
  const saved = await api('GET', '/api/stage/voices');
  assert.deepEqual([saved.active, saved.by_channel], [ids.arona_t, { agy: ids.prana_t }]);
  assert.match(await page.locator('.tts-voice').textContent(), /prana_t/);
  if (process.env.SHOTS) {
    await page.locator('.tts').scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${process.env.SHOTS}/voices.png` });
  }
  await say('e2e-worker', 'agy', '프라나 말');
  assert.deepEqual(await wait(spoken, 2), ['프라나 말', PRANA]);

  await page.locator('.st-agent[data-agent="claude"]').click();
  assert.match(await page.locator('.tts-voice').textContent(), /arona_t/);
  await say('e2e-claude', 'claude', '아로나 말');
  assert.deepEqual(await wait(spoken, 3), ['아로나 말', ARONA]);

  // 다른 채널도 읽기: 보는 채널(claude)이 아니라 답이 온 채널의 목소리
  await page.locator('#read-all').evaluate((el) => !el.checked && el.click());
  await say('e2e-worker', 'agy', '안 보는 채널');
  assert.deepEqual(await wait(spoken, 4), ['안 보는 채널', PRANA]);
  await say('e2e-claude', 'claude', '보는 채널');
  assert.deepEqual(await wait(spoken, 5), ['보는 채널', ARONA]);
  assert.deepEqual(errors, []);
  await page.close();

  // 채널별 목소리를 모르는 옛 서버: 칸 하나만 보이고 모두 기본 목소리
  const old = await open((p) => p.route('**/api/stage/voices', async (route) => {
    const r = await route.fetch();
    const { by_channel: _, ...rest } = await r.json();
    await route.fulfill({ json: rest });
  }));
  await old.page.locator('.tts-head').evaluate((el) => { for (let d = el.closest('details'); d; d = d.parentElement.closest('details')) d.open = true; });
  await old.page.locator('.tts-head').click();
  assert.equal(await old.page.locator('[data-voice-channel]').count(), 1);
  await old.page.locator('.st-agent[data-agent="agy"]').click();
  await say('e2e-worker', 'agy', '옛 서버');
  assert.deepEqual(await wait(old.spoken, 1), ['옛 서버', ARONA]);
  assert.deepEqual(old.errors, []);
});
