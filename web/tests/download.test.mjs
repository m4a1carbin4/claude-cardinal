import assert from 'node:assert/strict';
import test from 'node:test';
import { download } from '../src/asr/download.ts';

const url = 'https://example.test/voice/model';
const noop = () => {};

function fakeCache(t, cache) {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async () => cache } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, 'caches', original);
    else delete globalThis.caches;
  });
}

test('a truncated transfer resumes once, then an offline cache hit needs no fetch', async (t) => {
  const chunks = [];
  const size = 1024 * 1024 * 2 + 7;
  fakeCache(t, {
    async put(key, res) {
      assert.equal(key, url);
      for await (const part of res.body) chunks.push(part);
    },
    async match() { return chunks.length ? new Response(Buffer.concat(chunks)) : undefined; },
  });
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (key, options) => {
    assert.equal(key, url);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.referrerPolicy, 'no-referrer');
    requests++;
    if (requests === 1) return new Response(Uint8Array.of(1, 2, 3));
    assert.equal(options.headers.Range, 'bytes=3-');
    return new Response(new Uint8Array(size - 3).fill(4), { status: 206 });
  });
  const data = await download(url, size, noop);
  assert.equal(requests, 2);
  assert.deepEqual(data.slice(0, 4), Uint8Array.of(1, 2, 3, 4));
  assert.deepEqual(chunks.map((c) => c.length), [1048576, 1048576, 7]);
  assert.deepEqual(await download(url, size, noop), data);
  assert.equal(requests, 2);
});

test('discard a broken cache entry, handle ignored Range, tolerate quota errors', async (t) => {
  let deleted = false;
  fakeCache(t, {
    async match() { return new Response(Uint8Array.of(7)); },
    async delete() { deleted = true; },
    async put() { throw new DOMException('full', 'QuotaExceededError'); },
  });
  t.mock.method(globalThis, 'fetch', async (_, options) =>
    new Response(options.headers?.Range ? Uint8Array.of(1, 2, 3) : Uint8Array.of(5)));
  let temporary = false;
  assert.deepEqual(await download(url, 3, noop, () => { temporary = true; }), Uint8Array.of(1, 2, 3));
  assert.equal(temporary, true);
  assert.equal(deleted, true);
});

test('invalid weights and permanent HTTP failures are never cached or retried forever', async (t) => {
  let writes = 0;
  fakeCache(t, { async match() {}, async put() { writes++; } });
  for (const [status, count, error] of [[404, 1, /404/], [503, 2, /503/], [200, 1, /크기/]]) {
    const mock = t.mock.method(globalThis, 'fetch', async () => new Response('oversize', { status }));
    await assert.rejects(download(url, 2, noop), error);
    assert.equal(mock.mock.callCount(), count);
    mock.mock.restore();
  }
  assert.equal(writes, 0);
});

test('large weights use bounded cache entries and resume after a partially saved file', async (t) => {
  const part = 32 * 1024 * 1024;
  const entries = new Map();
  const size = part + 5;
  let quota = part;
  let writes = 0;
  fakeCache(t, {
    async match(key) { if (entries.has(key)) return new Response(entries.get(key)); },
    async put(key, res) {
      const data = await res.arrayBuffer();
      assert.ok(data.byteLength <= part);
      if (data.byteLength > quota) throw new Error('full');
      quota -= data.byteLength;
      writes++;
      entries.set(key, data);
    },
  });
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_, options) => {
    const range = options.headers?.Range;
    requests.push(range);
    return range ? new Response(new Uint8Array(5).fill(9), { status: 206 }) : new Response(new Uint8Array(size).fill(9));
  });
  let temporary = false;
  await download(url, size, noop, () => { temporary = true; });
  assert.equal(temporary, true);
  assert.equal(writes, 1);
  quota = 5;
  await download(url, size, noop, () => assert.fail('unnecessary extra cache writes'));
  assert.equal(writes, 2);
  const data = await download(url, size, noop);
  assert.equal(data.length, size);
  assert.equal(data[part - 1], 9);
  assert.equal(data[part + 4], 9);
  assert.deepEqual(requests, [undefined, 'bytes=' + part + '-']);
});
