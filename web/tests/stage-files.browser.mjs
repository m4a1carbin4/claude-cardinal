// 파일: 드라이브 패널의 올리기·새 폴더, 스테이지 채널로 파일 주고받기. 진짜 서버(임시 홈·임의 포트, 가짜 세션)를 씀
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { startServer } from './stage-server.mjs';

const shots = process.env.SHOTS;

async function open(t, options = {}) {
  const server = await startServer(t);
  const browser = await chromium.launch({
    executablePath: process.env.CHROMIUM_PATH,
    args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: 'ko-KR', viewport: { width: 1440, height: 810 }, serviceWorkers: 'block', ...options });
  page.setDefaultTimeout(15_000);
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await page.goto(server.url + '/');
  await page.getByText('연결됨', { exact: true }).waitFor({ state: 'attached' });
  // 진짜 DataTransfer 로 끌어다 놓기·붙여 넣기
  const transfer = (files) => page.evaluateHandle((list) => {
    const dt = new DataTransfer();
    for (const [name, type, text] of list) dt.items.add(new File([text], name, { type }));
    return dt;
  }, files);
  return {
    ...server, page, errors, transfer,
    shot: (name) => shots && page.screenshot({ path: `${shots}/files-${name}.png` }),
  };
}

test('drive panel: upload by picking and dropping, new folders', { timeout: 60_000 }, async (t) => {
  const { page, home, errors, transfer, shot } = await open(t);
  const drive = page.locator('#drive-panel');
  const entry = (name) => drive.locator('.dr-list').getByText(name, { exact: true });
  await entry('shared').click();

  // 새 폴더: 이름 검사, 만들고 들어가기
  await drive.getByRole('button', { name: '+ 폴더' }).click();
  const name = drive.getByLabel('새 폴더 이름');
  await name.fill('a/b');
  await name.press('Enter');
  await drive.getByText('은 못 씀').waitFor();
  await name.fill('새 자료 #1');
  await name.press('Enter');
  await entry('새 자료 #1').waitFor();
  assert.ok(existsSync(home + '/drive/shared/새 자료 #1'));
  await drive.getByRole('button', { name: '+ 폴더' }).click();
  await name.fill('새 자료 #1');
  await name.press('Enter');
  await drive.getByText('이미 있음: 새 자료 #1').waitFor();
  await name.press('Escape');
  await entry('새 자료 #1').click();

  // 여러 개 고르기. 이름에 경로가 섞여도 지금 폴더 안에
  await drive.getByLabel('올릴 파일').setInputFiles([
    { name: '보고서.txt', mimeType: 'text/plain', buffer: Buffer.from('하나') },
    { name: 'b.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(300_000, 7) },
  ]);
  await entry('보고서.txt').waitFor();
  await entry('b.bin').waitFor();
  assert.equal(readFileSync(home + '/drive/shared/새 자료 #1/b.bin').length, 300_000);

  // 끌어다 놓기: 같은 이름은 번호를 붙이고, 채팅 첨부로는 안 감
  const dt = await transfer([['보고서.txt', 'text/plain', '둘']]);
  await drive.locator('.dr-list').dispatchEvent('dragover', { dataTransfer: dt });
  await drive.locator('.dr-browse.drag').waitFor();
  await shot('1-drive-drop');
  await drive.locator('.dr-list').dispatchEvent('drop', { dataTransfer: dt });
  await entry('보고서 (1).txt').waitFor();
  assert.equal(await drive.locator('.dr-browse.drag').count(), 0);
  assert.equal(readFileSync(home + '/drive/shared/새 자료 #1/보고서.txt', 'utf8'), '하나');
  assert.equal(readFileSync(home + '/drive/shared/새 자료 #1/보고서 (1).txt', 'utf8'), '둘');

  // 진행 막대, 그리고 하나가 실패해도 나머지는 올라감
  let release;
  const held = new Promise((ok) => (release = ok));
  await page.route('**/api/drive/upload', async (route) => {
    if (route.request().postDataBuffer().includes('bad.txt')) return route.fulfill({ status: 413, json: { detail: '파일이 너무 큼' } });
    await held;
    return route.continue();
  });
  await drive.getByLabel('올릴 파일').setInputFiles([
    { name: 'slow.txt', mimeType: 'text/plain', buffer: Buffer.from('s') },
    { name: 'bad.txt', mimeType: 'text/plain', buffer: Buffer.from('b') },
    { name: 'last.txt', mimeType: 'text/plain', buffer: Buffer.from('l') },
  ]);
  await drive.getByRole('progressbar', { name: 'slow.txt 올리는 중' }).waitFor();
  await shot('2-drive-uploading');
  release();
  await entry('last.txt').waitFor();
  await drive.locator('.dr-uploads .err', { hasText: 'bad.txt' }).getByText('파일이 너무 큼').waitFor();
  assert.equal(await entry('bad.txt').count(), 0);
  await drive.getByRole('button', { name: '실패 알림 지우기' }).click();
  assert.equal(await drive.locator('.dr-uploads').count(), 0);
  assert.deepEqual(errors, []);
});

test('channel: files go to the session and come back, kept in the drive', { timeout: 60_000 }, async (t) => {
  const { page, url, home, tool, errors, transfer, shot } = await open(t);
  const chips = page.locator('#say-files li:not(.wide)');
  const log = page.locator('.st-log:not([hidden])');
  const input = page.locator('#say-text');
  const png = readFileSync('public/banner.png');
  const lastEvent = async () => (await (await fetch(url + '/api/events?limit=1')).json())[0];

  // 고르기 · 끌어다 놓기 · 붙여 넣기
  await page.getByLabel('붙일 파일').setInputFiles([{ name: '그림 #1.png', mimeType: 'image/png', buffer: png }]);
  const dt = await transfer([['메모.txt', 'text/plain', '끌어다 놓은 글']]);
  await page.locator('#stage').dispatchEvent('dragover', { dataTransfer: dt });
  await page.locator('body.dropping').waitFor();
  await page.locator('#stage').dispatchEvent('drop', { dataTransfer: dt });
  const paste = async (items) => input.evaluate((el, list) => {
    const clipboardData = new DataTransfer();
    for (const [type, text, name] of list) name ? clipboardData.items.add(new File([text], name, { type })) : clipboardData.items.add(text, type);
    return el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  }, items);
  assert.equal(await paste([['text/plain', '붙인 파일', 'paste.txt']]), false);
  // 표·문서에서 복사하면 그림도 같이 오지만 글로 붙임
  assert.equal(await paste([['text/plain', '1\t2'], ['text/html', '<table></table>'], ['image/png', 'x', 'image.png']]), true);
  assert.deepEqual(await chips.locator('.name').allTextContents(), ['그림 #1.png', '메모.txt', 'paste.txt']);
  await chips.getByRole('button', { name: 'paste.txt 빼기' }).click();
  // 큰 파일은 이유를 보여 주고 안 붙임
  await page.getByLabel('붙일 파일').setInputFiles([{ name: 'big.bin', mimeType: 'application/octet-stream', buffer: Buffer.alloc(10 * 1024 * 1024 + 1) }]);
  await page.locator('#say-files .err').getByText('big.bin').waitFor();
  assert.equal(await chips.count(), 2);
  await shot('3-attached');

  // 올리기가 실패하면 파일도 글도 남음
  await page.route('**/api/stage/uploads', (r) => r.fulfill({ status: 400, json: { detail: '저장 실패: 디스크' } }), { times: 1 });
  await input.fill('이 둘 봐 줘');
  await input.press('Enter');
  await page.locator('#say-files .err').getByText('저장 실패: 디스크').waitFor();
  assert.equal(await input.inputValue(), '이 둘 봐 줘');
  assert.equal(await chips.count(), 2);

  await input.press('Enter');
  const mine = log.locator('.msg.me');
  await mine.locator('.state').getByText('전달됨').waitFor();
  assert.equal(await page.locator('#say-files').isVisible(), false);
  assert.equal(await input.inputValue(), '');
  const ev = await lastEvent();
  assert.equal(ev.content, '이 둘 봐 줘');
  assert.deepEqual(ev.attachments.map((a) => a.filename), ['그림 #1.png', '메모.txt']);
  for (const a of ev.attachments) {
    assert.match(a.drive_path, /^\/stage-uploads\/in\/claude\/\d{4}-\d\d-\d\d\//);
    assert.equal(a.local_path, home + '/drive' + a.drive_path);
  }
  assert.equal(readFileSync(ev.attachments[1].local_path, 'utf8'), '끌어다 놓은 글');
  const loaded = (row) => row.locator('.files img').first().evaluate((el) => el.decode().then(() => el.naturalWidth > 1));
  assert.ok(await loaded(mine));

  // 세션 → 사람: 그림과 파일
  await tool('e2e-claude', 'reply', { event_id: ev.id, text: '여기 있어요.', files: [ev.attachments[0].local_path, ev.attachments[1].local_path] });
  const reply = log.locator('.msg.admin', { hasText: '여기 있어요.' });
  await reply.getByText('📎 메모.txt').waitFor();
  assert.ok(await loaded(reply));
  const href = await reply.locator('a').last().getAttribute('href');
  assert.match(href, /^\/api\/stage\/drive\/stage-uploads\/out\/claude\//);
  assert.equal(await (await fetch(url + href)).text(), '끌어다 놓은 글');
  await shot('4-chat-files');

  // 파일만 보내기
  await page.getByLabel('붙일 파일').setInputFiles([{ name: 'only.txt', mimeType: 'text/plain', buffer: Buffer.from('x') }]);
  await page.getByRole('button', { name: '보내기' }).click();
  await mine.nth(1).getByText('📎 only.txt').waitFor();

  // 드라이브 패널에서도 같은 파일이 보임
  const drive = page.locator('#drive-panel');
  for (const name of ['stage-uploads', 'in', 'claude']) await drive.locator('.dr-list').getByText(name, { exact: true }).click();
  await drive.locator('.dr-list button').first().click();
  await drive.getByText('only.txt').waitFor();

  // 다시 열어도 그대로. 드라이브에서 지운 그림은 이름만
  rmSync(ev.attachments[0].local_path);
  await page.reload();
  await mine.nth(1).getByText('📎 only.txt').waitFor();
  await mine.first().getByText('📎 그림 #1.png').waitFor();
  assert.ok(await loaded(reply));
  assert.deepEqual(errors, []);
});

test('phone: attach button and chips fit above the keyboard row', { timeout: 60_000 }, async (t) => {
  const { page, errors, shot } = await open(t, { viewport: { width: 390, height: 780 }, hasTouch: true, isMobile: true });
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.getByRole('button', { name: '파일 붙이기' }).tap()]);
  assert.ok(chooser.isMultiple());
  await chooser.setFiles(Array.from({ length: 12 }, (_, i) => ({ name: `사진 이름이 아주 아주 긴 파일 ${i}.png`, mimeType: 'image/png', buffer: readFileSync('public/icon-192.png') })));
  await page.locator('#say-files .err').getByText('10개까지').waitFor();
  assert.equal(await page.locator('#say-files li:not(.wide)').count(), 10);
  await shot('5-phone-attached');
  assert.ok(await page.locator('#say-files .err').evaluate((el) => {
    const r = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(r.x + 5, r.y + 5)); // 칩이 많아도 이유가 가려지지 않음
  }));
  const fits = await page.evaluate(() => {
    const say = document.getElementById('say').getBoundingClientRect();
    const send = document.querySelector('.st-send').getBoundingClientRect();
    return say.left >= 0 && say.right <= innerWidth && send.right <= say.right && send.bottom <= innerHeight && document.documentElement.scrollWidth <= innerWidth;
  });
  assert.ok(fits);
  assert.deepEqual(errors, []);
});
