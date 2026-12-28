import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import { downloadVerified } from '../src/asr/download.ts';
import { ASR_LANGUAGES, ASR_MODELS, downloadMB, packOf } from '../src/asr/models.ts';
import { LiveTranscript, loadTinyAsr, wordsToText } from '../src/asr/tinyasr.ts';
import { TINYASR_LANGUAGES, TINYASR_PACKS, TINYASR_VAD, TINYASR_WASM, TINYASR_WASM_RELAXED, TINYLID, fallbackLanguage } from '../src/asr/tinyasr-packs.ts';

const SR = 16000;
const noop = () => {};
const nameOf = (f) => f.url.split('/').pop();

// WASM 없이 불러오기·해제 순서와 언어 선택만 본다. 인식 결과는 "<언어>:<샘플 수>"
function fake({ detect = () => undefined, mute = () => false, locale = 'ko-KR', fail } = {}) {
  const fetched = [];
  const calls = [];
  const sessions = new Map();
  let next = 1;
  let out = '';
  const native = {
    x: {
      tinyasr_free: (m) => {
        assert.equal(sessions.size, 0, 'models freed under a running session');
        calls.push('free ' + m);
      },
      tinyasr_session_free: (s) => assert.ok(sessions.delete(s), 'double free'),
      tinyasr_session_push: (s, audio) => {
        const it = sessions.get(s);
        it.n += audio.length;
        out = JSON.stringify([{ type: 'partial', open: [{ text: it.code }], tail: [{ text: String(it.n) }] }]);
        return 1;
      },
      tinyasr_session_finish: (s) => {
        const it = sessions.get(s);
        out = JSON.stringify([{ type: 'commit', words: [{ text: 'session' }, { text: String(it.n) }] }, { type: 'partial', open: [], tail: [] }]);
        return 1;
      },
    },
    string: () => out,
    pcm: (audio, use) => use(audio, audio.length),
    load: (asr) => { calls.push('load ' + new TextDecoder().decode(asr)); return next++; },
    loadLid: () => next++,
    session: (_, code) => { sessions.set(next, { code, n: 0 }); return next++; },
    file: (_, code, audio) => (mute(code) ? '' : `${code}:${audio.length}`),
    detect: (_, audio) => detect(audio.length),
  };
  const deps = {
    locale,
    fetchFile: async (f) => {
      if (fail?.(nameOf(f))) throw new Error('offline');
      fetched.push(nameOf(f));
      return new TextEncoder().encode(nameOf(f));
    },
    open: async () => native,
    unpack: async (b) => b,
  };
  return { deps, fetched, calls, sessions };
}
const audio = (seconds) => new Float32Array(seconds * SR);
const lang = (name, p) => ({ language: TINYASR_LANGUAGES[name], p });

test('every offered language maps to a pinned pack; defaults and other engines are unchanged', () => {
  for (const { id } of ASR_LANGUAGES) if (id) assert.ok(TINYASR_PACKS[TINYASR_LANGUAGES[id].pack], id);
  for (const f of [TINYASR_WASM, TINYASR_WASM_RELAXED, TINYASR_VAD, TINYLID, ...Object.values(TINYASR_PACKS)]) {
    assert.match(f.url, /^https:\/\/(huggingface\.co|raw\.githubusercontent\.com)\/.*\/[0-9a-f]{40}\//);
    assert.match(f.sha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(ASR_MODELS[0].key, 'nemotron');
  assert.equal(packOf('nemotron', 'korean'), '');
  assert.equal(packOf('tinyasr', 'korean'), 'ko');
  assert.equal(packOf('tinyasr', 'russian'), packOf('tinyasr', 'english'));
  assert.equal(packOf('tinyasr', ''), 'auto');
  assert.equal(downloadMB('tinyasr', 'wasm', 'korean'), 41);
  assert.equal(downloadMB('nemotron', 'wasm', 'korean'), 651);
  assert.equal(fallbackLanguage('xx').code, 'ko');
  assert.equal(fallbackLanguage('zh-CN').code, 'zh-Hans');
});

test('word joining and live events: commits accumulate, partials replace', () => {
  assert.equal(wordsToText([{ text: '그' }, { text: '는', join: true }, { text: '괜' }, { text: '찮은', join: true }]), '그는 괜찮은');
  const t = new LiveTranscript();
  t.apply([{ type: 'partial', open: [{ text: '안' }], tail: [{ text: '녕', join: true }] }]);
  assert.equal(t.text, '안녕');
  t.apply([{ type: 'commit', words: [{ text: '안녕하세요.' }] }, { type: 'eou' }, { type: 'partial', open: [{ text: '오늘' }], tail: [] }]);
  assert.equal(t.text, '안녕하세요. 오늘');
  t.apply([{ type: 'partial', open: [], tail: [] }]);
  assert.equal(t.text, '안녕하세요.');
});

test('streaming shows partials and confirms the whole utterance with the full-context pass', async () => {
  const { deps, fetched, sessions } = fake();
  const engine = await loadTinyAsr('korean', noop, deps);
  assert.deepEqual(fetched, [nameOf(TINYASR_WASM_RELAXED), 'silero_vad.onnx.gz', 'ko.tzf.gz']);
  const s = engine.createStream('korean');
  assert.equal(await s.push(audio(1)), 'ko 16000');
  assert.equal(await s.push(audio(1)), 'ko 32000');
  assert.equal(await s.finish(audio(0.5)), 'ko:40000');
  assert.equal(sessions.size, 0);
  const long = engine.createStream('korean');
  await long.push(audio(29));
  assert.equal(await long.finish(audio(2)), 'session 496000');
  assert.equal(sessions.size, 0);
  const dropped = engine.createStream('korean');
  await dropped.push(audio(1));
  dropped.dispose();
  dropped.dispose();
  assert.equal(sessions.size, 0);
  assert.equal(await engine.transcribe(audio(3), 'korean'), 'ko:48000');
  assert.equal(fetched.length, 3);
});

test('switching packs downloads only the new one, frees the old one, and survives a failed download', async () => {
  let offline = false;
  const { deps, fetched, calls, sessions } = fake({ fail: () => offline });
  const engine = await loadTinyAsr('korean', noop, deps);
  const s = engine.createStream('korean');
  await s.push(audio(1));
  offline = true;
  await assert.rejects(engine.prepare('japanese'), /offline/);
  assert.equal(await s.push(audio(1)), 'ko 32000');
  offline = false;
  await engine.prepare('japanese');
  assert.deepEqual(fetched.slice(3), ['ja.tzf.gz']);
  assert.deepEqual(calls, ['load ko.tzf.gz', 'load ja.tzf.gz', 'free 1']);
  assert.equal(sessions.size, 0);
  assert.equal(await s.push(audio(1)), null);
  assert.equal(await s.finish(), 'ko:48000');
  await engine.prepare('english');
  const before = fetched.length;
  await engine.prepare('russian');
  assert.equal(fetched.length, before);
});

test('auto waits for a confident language, then replays the buffered start', async () => {
  const heard = [];
  const { deps, fetched } = fake({ detect: (n) => { heard.push(n / SR); return lang('english', n < 2.5 * SR ? 0.5 : 0.9); } });
  const engine = await loadTinyAsr('', noop, deps);
  assert.deepEqual(fetched.slice(2), ['tinylid.bin.gz', 'ko.tzf.gz']);
  const s = engine.createStream('');
  assert.equal(await s.push(audio(1)), null);
  assert.equal(await s.push(audio(1)), null);
  assert.equal(await s.push(audio(1)), 'en 48000');
  assert.deepEqual(heard, [2, 3]);
  assert.equal(await s.finish(), 'en:48000');
  assert.deepEqual(heard, [2, 3]);
  assert.equal(fetched.at(-1), 'en-ru-uk.tzf.gz');
});

test('auto on a finished clip keeps the previous language when unsure', async () => {
  let hit = lang('japanese', 0.9);
  const { deps } = fake({ detect: () => hit });
  const engine = await loadTinyAsr('', noop, deps);
  assert.equal(await engine.transcribe(audio(1), ''), 'ja:16000');
  hit = lang('french', 0.2);
  assert.equal(await engine.transcribe(audio(1), ''), 'ja:16000');
  hit = undefined;
  assert.equal(await engine.transcribe(audio(1), ''), 'ja:16000');
});

test('auto rereads in the unsure language only when the previous one hears nothing', async () => {
  let hit = lang('spanish', 0.32);
  const { deps, fetched } = fake({ detect: () => hit, mute: (code) => code === 'ko' });
  const engine = await loadTinyAsr('', noop, deps);
  assert.equal(await engine.transcribe(audio(1), ''), 'es:16000');
  hit = lang('greek', 0.1);
  assert.equal(await engine.transcribe(audio(1), ''), '');
  assert.ok(!fetched.includes('el.tzf.gz'));
});

test('a failed pack download during auto detection is not retried on every chunk', async () => {
  let tries = 0;
  const { deps } = fake({ detect: () => lang('english', 0.9), fail: (n) => n.startsWith('en-') && ++tries });
  const engine = await loadTinyAsr('', noop, deps);
  const s = engine.createStream('');
  await assert.rejects(s.push(audio(2)), /offline/);
  assert.equal(await s.push(audio(1)), null);
  assert.equal(tries, 1);
  await assert.rejects(s.finish(), /offline/);
  assert.equal(tries, 2);
});

test('a slow device stops live text but still confirms everything', async (t) => {
  const { deps, sessions } = fake();
  const engine = await loadTinyAsr('korean', noop, deps);
  let now = 0;
  t.mock.method(performance, 'now', () => now);
  const s = engine.createStream('korean');
  assert.equal(await s.push(audio(1)), 'ko 16000');
  now = 5000;
  assert.equal(await s.push(audio(1)), null);
  assert.equal(sessions.size, 0);
  assert.equal(await s.finish(audio(1)), 'ko:48000');
});

test('a file that does not match its pinned hash is evicted and never returned', async (t) => {
  const store = new Map();
  const original = Object.getOwnPropertyDescriptor(globalThis, 'caches');
  Object.defineProperty(globalThis, 'caches', { configurable: true, value: { open: async () => ({
    async match(k) { if (store.has(k)) return new Response(store.get(k)); },
    async put(k, r) { store.set(k, await r.arrayBuffer()); },
    async delete(k) { return store.delete(k); },
  }) } });
  t.after(() => (original ? Object.defineProperty(globalThis, 'caches', original) : delete globalThis.caches));
  let body = Uint8Array.of(9, 9, 9);
  t.mock.method(globalThis, 'fetch', async () => new Response(body));
  const good = Uint8Array.of(1, 2, 3);
  const file = { url: 'https://example.test/x', size: 3, sha256: createHash('sha256').update(good).digest('hex') };
  await assert.rejects(downloadVerified(file, noop), /SHA-256/);
  assert.equal(store.size, 0);
  body = good;
  assert.deepEqual(await downloadVerified(file, noop), good);
  assert.equal(store.size, 1);
});
