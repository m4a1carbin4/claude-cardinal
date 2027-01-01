// 파일: 드라이브 패널의 올리기·새 폴더, 스테이지 채널로 파일 주고받기. 진짜 서버(임시 홈·임의 포트, 가짜 세션)를 씀
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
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
