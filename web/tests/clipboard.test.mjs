import assert from 'node:assert/strict';
import test from 'node:test';
import { copyText, encodePaste, parseOsc52, readClipboard, screenText, splitByBytes } from '../src/clipboard.ts';

const b64 = (s) => Buffer.from(s, 'utf8').toString('base64');
const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });

// execCommand 폴백에 필요한 만큼만 흉내 낸 문서
function fakeDocument({ focused = true, result = true } = {}) {
  const log = { copied: [], refocused: 0, removed: 0 };
  let current;
  define('document', {
    activeElement: { focus: () => log.refocused++ },
    hasFocus: () => focused,
    createElement: () => (current = { style: {}, focus() {}, setSelectionRange() {}, remove: () => log.removed++ }),
    body: { appendChild() {} },
    execCommand: (cmd) => { log.copied.push([cmd, current.value]); return result; },
  });
  return log;
}

test('OSC 52 payloads decode as UTF-8 for any selection name', () => {
  for (const sel of ['', 'c', 'p', 's0']) {
    assert.deepEqual(parseOsc52(`${sel};${b64('안녕 🙂\nok')}`), { kind: 'copy', text: '안녕 🙂\nok' });
  }
});

test('OSC 52 read requests, clears and garbage are ignored', () => {
  for (const data of ['c;?', ';?', 'c;', 'c', '', 'c;@@@']) assert.deepEqual(parseOsc52(data), { kind: 'ignore' }, data);
});

test('OSC 52 size limit counts decoded bytes', () => {
  assert.equal(parseOsc52(`c;${b64('12345678')}`, 8).kind, 'copy');
  assert.equal(parseOsc52(`c;${b64('123456789')}`, 8).kind, 'too-big');
});

test('copy prefers the clipboard API', async () => {
  const log = fakeDocument();
  const written = [];
  define('navigator', { clipboard: { writeText: async (t) => { written.push(t); } } });
  assert.equal(await copyText('a'), true);
  assert.deepEqual(written, ['a']);
  assert.deepEqual(log.copied, []);
});

test('copy falls back to execCommand and restores focus', async () => {
  const denied = { clipboard: { writeText: async () => { throw new Error('denied'); } } };
  for (const nav of [{}, denied]) {
    const log = fakeDocument();
    define('navigator', nav);
    assert.equal(await copyText('b'), true);
    assert.deepEqual(log, { copied: [['copy', 'b']], refocused: 1, removed: 1 });
  }
});

test('copy reports failure when blocked or unfocused', async () => {
  define('navigator', {});
  fakeDocument({ result: false });
  assert.equal(await copyText('c'), false);
  const log = fakeDocument({ focused: false });
  assert.equal(await copyText('c'), false);
  assert.deepEqual(log.copied, []);
});

test('clipboard read distinguishes unavailable from empty', async () => {
  define('navigator', {});
  assert.equal(await readClipboard(), null);
  define('navigator', { clipboard: { readText: async () => { throw new Error('denied'); } } });
  assert.equal(await readClipboard(), null);
  define('navigator', { clipboard: { readText: async () => '' } });
  assert.equal(await readClipboard(), '');
});

test('paste uses CR and cannot break out of bracketed paste', () => {
  assert.equal(encodePaste('a\r\nb\nc', false), 'a\rb\rc');
  assert.equal(encodePaste('x\x1b[201~\nrm', true), '\x1b[200~x[201~\rrm\x1b[201~');
});

test('large input splits on character boundaries', () => {
  const text = 'a가🙂'.repeat(50);
  const parts = splitByBytes(text, 10);
  assert.equal(parts.join(''), text);
  for (const p of parts) {
    assert.ok(Buffer.byteLength(p) <= 10);
    assert.ok(p.isWellFormed());
  }
  assert.deepEqual(splitByBytes('', 10), []);
  assert.deepEqual(splitByBytes('abc', 10), ['abc']);
});

test('screen text joins wrapped lines and honours the viewport', () => {
  const rows = [['old', false], ['abc  ', false], ['def  ', true], ['x  ', false], ['   ', false]];
  const buffer = {
    viewportY: 1,
    getLine: (y) => rows[y] && { isWrapped: rows[y][1], translateToString: (trim) => (trim ? rows[y][0].trimEnd() : rows[y][0]) },
  };
  assert.equal(screenText(buffer, 4), 'abc  def\nx');
});
