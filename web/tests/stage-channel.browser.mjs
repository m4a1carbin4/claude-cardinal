// 진짜 카디널 서버(임시 홈·임의 포트, 가짜 세션)에 /stage 를 붙여 채널 왕복·드라이브 패널·반응형을 검사한다.
// PYTHON: cardinal_server 의존성이 있는 파이썬 (기본 ../server/.venv/bin/python). SHOTS: 스크린샷 폴더
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { chromium } from 'playwright-core';

const serverDir = resolve('../server');
const shots = process.env.SHOTS;

test('Stage works as a routed channel with a drive panel', { timeout: 120_000 }, async (t) => {
  const proc = spawn(process.env.PYTHON || resolve(serverDir, '.venv/bin/python'), ['tests/stage_server.py'], {
    cwd: serverDir,
    env: { ...process.env, PYTHONPATH: serverDir, CARDINAL_WEB_DIST: resolve(process.env.STAGE_DIST || 'dist') },
    stdio: ['ignore', 'pipe', process.env.STAGE_DEBUG ? 'inherit' : 'ignore'],
  });
  t.after(() => proc.kill('SIGTERM'));
  const { url, home } = JSON.parse(await new Promise((ok, no) => {
    createInterface({ input: proc.stdout }).once('line', ok);
    proc.once('exit', (c) => no(new Error(`server exited ${c}`)));
  }));
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(url + '/api/e2e/ready', { method: 'POST' })).ok) break;
    } catch {
      if (i > 100) throw new Error('server not ready');
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  mkdirSync(home + '/drive/sessions/other-session', { recursive: true });
  mkdirSync(home + '/drive/shared', { recursive: true });
  writeFileSync(home + '/drive/shared/메모.md', '# 공용 메모\n\n스테이지에서 보는 글');
  copyFileSync('public/banner.png', home + '/drive/sessions/other-session/banner.png');

  // 세션 안 모델이 부르는 것과 같은 MCP 요청
  const tool = async (session, name, args = {}) => {
    const id = 'id-' + session;
    const key = createHmac('sha256', readFileSync(home + '/mcp.key', 'utf8').trim()).update(id).digest('hex');
    const res = await fetch(url + '/mcp/worker', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-cardinal-instance': id, 'x-cardinal-key': key },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await res.text();
    const { result } = JSON.parse(body.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? body);
    assert.ok(!result.isError, result.content[0].text);
    return result.content[0].text;
  };
  const lastEvent = async () => (await (await fetch(url + '/api/events?limit=1')).json())[0];

  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--autoplay-policy=no-user-gesture-required', '--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'ko-KR', viewport: { width: 1440, height: 810 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(15_000);
  const errors = [];
  const spoken = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.addInitScript(() => localStorage.setItem('cardinal.stage.tts', 'host'));
  await page.route('**/api/stage/tts/**', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.endsWith('/status')) return route.fulfill({ json: { host: { url: 'test', ok: true }, device: {} } });
    if (path.endsWith('/speakers')) {
      return route.fulfill({ json: { speakers: [{ id: 'test', label: 'Seoyeon ko F 1', is_default: true, speaker_modes: ['reference'] }] } });
    }
    if (path.endsWith('/generate')) {
      spoken.push(route.request().postDataJSON().text);
      return route.fulfill({ body: Buffer.from(new Float32Array(8820).buffer), contentType: 'application/octet-stream' });
    }
    return route.fulfill({ status: 404 });
  });
  // 캐릭터를 불러오는 동안엔 대사가 기다리니 음성 요청이 올 때까지 봄
  const heard = async (n) => {
    for (let i = 0; spoken.length < n && i < 160; i++) await page.waitForTimeout(50);
    await page.locator('#replay-last:not([hidden])').waitFor();
    assert.equal(spoken.length, n);
  };
  const shot = (name) => shots && page.screenshot({ path: `${shots}/${name}.png` });
  const box = (sel) => page.locator(sel).evaluate((el) => {
    const { left, right, width, height } = el.getBoundingClientRect();
    return { left, right, width, height };
  });
  const chat = page.locator('#panel');
  const drive = page.locator('#drive-panel');
  const chatBtn = page.locator('.panel-toggle:not(.drive-toggle)');
  const driveBtn = page.locator('.drive-toggle');
  const log = page.locator('.st-log:not([hidden])');

  await page.goto(url + '/stage');
  await page.waitForFunction(() => window.tts?.enabled && window.stage?.agent);
  await page.getByText('연결됨', { exact: true }).waitFor();
  assert.match(await page.locator('#chat-link').textContent(), /e2e-claude/);

  // ---- 채널 왕복 ----
  await page.locator('#say-text').fill('오늘 일정 알려 줘');
  await page.keyboard.press('Enter');
  await log.locator('.msg.me .state').getByText('전달됨').waitFor();
  assert.equal(await log.locator('.msg.me').count(), 1);
  const ev = await lastEvent();
  assert.deepEqual([ev.platform, ev.channel_name, ev.content], ['stage', 'claude', '오늘 일정 알려 줘']);
  await tool('e2e-claude', 'reply', { event_id: ev.id, text: '[emo:03] 오후 세 시에 회의가 있어요.' });
  await log.locator('.msg.admin').getByText('오후 세 시에 회의가 있어요.', { exact: true }).waitFor();
  await heard(1);
  // 세션이 먼저 말하기: 화면과 음성 둘 다
  assert.deepEqual(JSON.parse(await tool('e2e-claude', 'router_send_targets')).map((x) => [x.platform, x.channel]), [['stage', 'claude']]);
  await tool('e2e-claude', 'router_send', { channel: 'claude', text: '빌드가 끝났어요.' });
  await log.locator('.msg.admin').getByText('빌드가 끝났어요.').waitFor();
  await heard(2);
  assert.deepEqual(spoken, ['오후 세 시에 회의가 있어요.', '빌드가 끝났어요.']);
  await shot('1-wide-both-panels');

  // ---- 일반 세션을 라우트로 agy 채널에 ----
  const agy = page.locator('.st-agent[data-agent="agy"]');
  assert.ok(await agy.locator('.dot.off').count());
  const r = await fetch(url + '/api/sessions/e2e-worker/routes', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ platform: 'stage', channel: 'agy', history: 20, history_source: 'db', allow_send: true }),
  });
  assert.equal(r.status, 201);
  await agy.locator('.dot.ok').waitFor();
  await tool('e2e-worker', 'router_send', { channel: 'agy', text: '프라나 채널 알림' });
  await page.locator('.st-agent.unread[data-agent="agy"]').waitFor();
  assert.equal(spoken.length, 2); // 안 고른 채널은 소리 없이 표시만
  await agy.click();
  await log.getByText('프라나 채널 알림').waitFor();
  assert.equal(await log.getByText('오후 세 시').count(), 0);
  await page.locator('#say-text').fill('프라나 안녕');
  await page.keyboard.press('Enter');
  await log.locator('.msg.me .state').getByText('전달됨').waitFor();
  const history = JSON.parse(await tool('e2e-worker', 'event_history', { event_id: (await lastEvent()).id }));
  assert.deepEqual(history.events.map((e) => e.text), ['프라나 채널 알림']);
  await page.locator('.st-agent[data-agent="codex"]').click();
  await page.getByText('연결된 세션 없음', { exact: true }).waitFor();
  await page.locator('#say-text').fill('누구 없어요');
  await page.keyboard.press('Enter');
  await log.getByText('전달 실패: 연결된 세션 없음').waitFor();

  // 다시 열어도 채널별 기록이 그대로, 소리는 다시 안 냄
  await page.locator('.st-agent[data-agent="claude"]').click();
  await page.waitForFunction(() => !stage.agent.busy);
  const before = spoken.length;
  await page.reload();
  await log.locator('.msg.admin').getByText('빌드가 끝났어요.').waitFor();
  assert.equal(await log.locator('.msg').count(), 3);
  assert.equal(spoken.length, before);

  // ---- 드라이브 패널: 폭·토글 ----
  const both = [await box('#panel'), await box('#drive-panel'), await box('#stage')];
  assert.equal(both[0].width, both[1].width);
  assert.equal(both[0].height, both[1].height);
  assert.deepEqual([both[1].left, both[0].right], [0, 1440]);
  assert.deepEqual([both[2].left, both[2].right], [both[1].right, both[0].left]); // 캐릭터 무대는 둘 사이
  await drive.getByText('shared', { exact: true }).click();
  await drive.getByText('메모.md').click();
  await drive.getByText('스테이지에서 보는 글').waitFor();
  await shot('2-drive-text-preview');
  await drive.getByText('← 목록').click();
  // 세션이 파일을 올리면 바로 보임
  await tool('e2e-claude', 'drive_write', { path: '/shared/새파일.txt', content: 'x' });
  await drive.getByText('새파일.txt').waitFor();
  await drive.getByRole('button', { name: '드라이브', exact: true }).click();
  await drive.getByText('sessions', { exact: true }).click();
  for (const name of ['other-session', 'e2e-claude', 'e2e-worker']) await drive.getByText(name, { exact: true }).waitFor();
  await drive.getByText('other-session', { exact: true }).click();
  await drive.getByText('banner.png').click();
  await page.waitForFunction(() => document.querySelector('.dr-view img')?.naturalWidth > 1);
  await driveBtn.click();
  assert.ok(await drive.isHidden());
  assert.equal((await box('#stage')).left, 0);
  await page.locator('#stage').click({ position: { x: 5, y: 400 } });
  await page.keyboard.press('d');
  assert.ok(await drive.isVisible());
  await page.keyboard.press('h');
  assert.ok(await chat.isHidden() && await drive.isVisible());
  await page.keyboard.press('h');

  // ---- 중간 폭: 대화만 열린 채, 하나를 열면 다른 하나를 접음 ----
  await page.setViewportSize({ width: 900, height: 700 });
  await driveBtn.getByText('📁 드라이브').waitFor();
  assert.ok(await chat.isVisible() && await drive.isHidden());
  await driveBtn.click();
  assert.ok(await drive.isVisible() && await chat.isHidden());
  await shot('3-medium-drive');
  await chatBtn.click();
  assert.ok(await chat.isVisible() && await drive.isHidden());

  // ---- 좁은 화면: 둘 다 접힘, 열면 덮되 입력창은 그대로 ----
  await page.setViewportSize({ width: 390, height: 780 });
  await chatBtn.getByText('☰ 대화').waitFor();
  assert.ok(await chat.isHidden() && await drive.isHidden());
  await shot('4-narrow-closed');
  await driveBtn.click();
  assert.equal((await box('#drive-panel')).width, 390);
  assert.ok(await page.locator('#say-text').isVisible());
  await shot('5-narrow-drive');
  await chatBtn.click();
  assert.ok(await chat.isVisible() && await drive.isHidden());
  assert.equal((await box('#panel')).width, 390);
  await shot('6-narrow-chat');
  await page.reload();
  await page.waitForFunction(() => window.stage);
  assert.ok(await chat.isHidden() && await drive.isHidden());
  await page.setViewportSize({ width: 1440, height: 810 });
  await driveBtn.getByText('✕ 드라이브 닫기').waitFor();
  assert.ok(await chat.isVisible() && await drive.isVisible());

  // 턴·도구 상태 표시는 없음
  assert.equal(await page.locator('.st-activity, .typing, #stop').count(), 0);
  assert.deepEqual(errors, []);
});
