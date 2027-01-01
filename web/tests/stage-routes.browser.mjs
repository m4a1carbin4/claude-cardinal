// 주소: / = 스테이지, /console = 콘솔. 옛 주소(/stage, /#s=…)가 카디널 서버와 launch.sh 의 vite preview 양쪽에서 이어지는지.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:net';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { startServer } from './stage-server.mjs';

async function startPreview(t, target) {
  const port = await new Promise((ok) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => ok(port));
    });
  });
  const proc = spawn(process.execPath, ['node_modules/vite/bin/vite.js', 'preview', '--host', '127.0.0.1', '--port', String(port), '--strictPort'],
    { env: { ...process.env, CARDINAL_URL: target }, stdio: 'ignore' });
  t.after(() => proc.kill('SIGTERM'));
  const url = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 100; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) return url;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('vite preview not ready');
}

test('the stage is the main page and old addresses still work', { timeout: 60_000 }, async (t) => {
  const { url } = await startServer(t);
  const preview = await startPreview(t, url);
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  t.after(() => browser.close());

  for (const base of [url, preview]) {
    for (const [from, to] of [['/stage', '/'], ['/stage?token=a%26b&channel=agy', '/?token=a%26b&channel=agy']]) {
      const r = await fetch(base + from, { redirect: 'manual' });
      assert.deepEqual([r.status, r.headers.get('location')], [307, to], base + from);
    }
    // 스테이지 리소스·API 주소는 안 넘김
    for (const p of ['/stage.webmanifest', '/api/stage', '/stage-assets/none']) {
      assert.notEqual((await fetch(base + p, { redirect: 'manual' })).status, 307, p);
    }

    const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, serviceWorkers: 'block' });
    const page = await context.newPage();
    page.setDefaultTimeout(15_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    const at = () => page.evaluate(() => location.pathname + location.search + location.hash);

    // 앱이 알림으로 여는 주소: 토큰은 기억하고 그 채널로
    await page.goto(base + '/stage?token=t1&channel=agy');
    await page.locator('.st-agent.on[data-agent="agy"]').waitFor();
    assert.equal(await at(), '/');
    assert.equal(await page.evaluate(() => localStorage.getItem('cardinal.token')), 't1');
    assert.equal(await page.locator('#chat-link').getAttribute('href'), '/console');

    // 콘솔이 / 에 있던 때의 북마크
    await page.goto('about:blank');
    await page.goto(base + '/#s=e2e-worker');
    await page.locator('.sv-title').getByText('e2e-worker').waitFor();
    assert.equal(await at(), '/console#s=e2e-worker');
    for (const view of ['channel', 'bus', 'drive']) {
      await page.goto('about:blank');
      await page.goto(`${base}/#${view}`);
      await page.locator('.topbar').waitFor();
      assert.equal(await at(), `/console#${view}`);
    }
    assert.deepEqual(errors, []);
    await context.close();
  }

  // 설치한 앱: id 는 그대로라 같은 앱으로 이어지고, 여는 주소는 scope 안
  for (const [file, id, start] of [['stage', '/stage', '/'], ['cardinal', '/', '/console']]) {
    const m = await (await fetch(`${url}/${file}.webmanifest`)).json();
    assert.deepEqual([m.id, m.start_url, m.scope], [id, start, start]);
  }

  // 토큰이 없으면 좁은 화면에서도 입력하러 갈 길이 보임
  const phone = await browser.newPage({ viewport: { width: 390, height: 780 }, serviceWorkers: 'block' });
  await phone.route('**/api/health', (r) => r.fulfill({ status: 401, json: { detail: 'unauthorized' } }));
  await phone.goto(url + '/');
  await phone.locator('#chat-link').getByText('콘솔에서 토큰 입력').click();
  await phone.frameLocator('#console iframe').locator('input[type=password], .modal input').first().waitFor();
});
