import assert from 'node:assert/strict';
import test from 'node:test';

// 브라우저 대신 필요한 것만 흉내 낸다. 가져올 때마다 상태가 새로운 모듈.
let copy = 0;
async function load({ userAgent = 'X11; Linux', maxTouchPoints = 0, saved } = {}) {
  const calls = [];
  const session = { set type(v) { calls.push(v); } };
  const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define('localStorage', { getItem: () => (saved ? JSON.stringify(saved) : null), setItem: () => {} });
  define('navigator', {
    userAgent, maxTouchPoints, audioSession: session,
    mediaDevices: { getUserMedia: async () => {
      calls.push('open');
      return { getTracks: () => [{ stop: () => calls.push('stop') }] };
    } },
  });
  define('AudioContext', class {
    currentTime = 5;
    constructor(options) { calls.push(`context ${options.latencyHint}`); }
    async resume() { calls.push('resume'); }
    async suspend() { calls.push('suspend'); }
  });
  return { calls, route: await import(`../src/asr/route.ts?${copy++}`) };
}

test('automatic output prefers media on phones and tablets only', async () => {
  const cases = [
    [{ userAgent: 'Mozilla/5.0 (Linux; Android 15) Chrome/140 Mobile' }, true],
    [{ userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X)' }, true],
    [{ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)', maxTouchPoints: 5 }, true], // iPadOS
    [{ userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X)' }, false],
    [{}, false],
    [{ saved: { mode: 'media' } }, true],
    [{ userAgent: 'Android', saved: { mode: 'call' } }, false],
  ];
  for (const [env, expected] of cases) assert.equal((await load(env)).route.mediaFirst(), expected, JSON.stringify(env));
  const { route } = await load({ saved: { mode: 'x', boost: 99 } });
  assert.deepEqual(route.outputSettings(), { mode: 'auto', boost: 1, cue: true });
});

test('media playback waits for the microphone, leads with silence and keeps its route for the whole reply', async () => {
  const { calls, route } = await load({ saved: { mode: 'media' } });
  const mic = await route.openMic({});
  assert.deepEqual(calls.splice(0), ['play-and-record', 'open']);
  assert.equal(route.beginPlayback(), true);
  const t0 = performance.now();
  const ready = route.startMedia();
  route.closeMic(mic);
  route.closeMic(mic); // 두 번 놓아도 한 번만 셈
  assert.equal(await ready, 5 + route.LEAD_S);
  assert.ok(performance.now() - t0 >= route.SETTLE_MS - 5);
  assert.deepEqual(calls.splice(0), ['stop', 'stop', 'playback', 'context playback', 'resume']);
  route.setOutputSettings({ mode: 'call' });
  assert.equal(route.beginPlayback(), true);
  route.endPlayback();
  assert.deepEqual(calls.splice(0), ['suspend', 'auto']);
  assert.equal(route.beginPlayback(), false);
});

test('playback stopped while waiting never switches to media, and call mode never touches the session', async () => {
  const { calls, route } = await load({ saved: { mode: 'media' } });
  const mic = await route.openMic({});
  route.beginPlayback();
  const ready = route.startMedia();
  route.closeMic(mic);
  route.endPlayback();
  assert.equal(await ready, 0);
  assert.ok(!calls.includes('playback') && !calls.includes('resume'));

  const legacy = await load({ saved: { mode: 'call' } });
  legacy.route.closeMic(await legacy.route.openMic({}));
  legacy.route.beginPlayback();
  legacy.route.endPlayback();
  assert.deepEqual(legacy.calls, ['open', 'stop']);
});

test('the android app connects bluetooth before the microphone opens and releases it after the last one closes', async () => {
  const { calls, route } = await load({ saved: { mode: 'media' } });
  const port = { onmessage: null, postMessage: (m) => calls.push(`app ${m}`) };
  globalThis.CardinalAudio = port;
  try {
    const first = route.openMic({});
    const second = route.openMic({});
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.equal(route.callConnecting(), false);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(route.callConnecting(), true); // 화면에 '연결 중'
    assert.deepEqual(calls.splice(0), ['play-and-record', 'app open']);
    port.onmessage({ data: 'ready' });
    assert.equal(route.callConnecting(), false);
    const mics = await Promise.all([first, second]);
    assert.deepEqual(calls.splice(0), ['open', 'open']);
    route.closeMic(mics[0]);
    assert.deepEqual(calls.splice(0), ['stop']);
    route.closeMic(mics[1]);
    assert.deepEqual(calls.splice(0), ['stop', 'app close', 'auto']);

    // 실패해도 놓는다
    navigator.mediaDevices.getUserMedia = async () => { throw new Error('no'); };
    const failed = route.openMic({});
    await new Promise((resolve) => setTimeout(resolve, 0));
    port.onmessage({ data: 'ready' });
    await assert.rejects(failed);
    assert.deepEqual(calls.splice(0), ['play-and-record', 'app open', 'app close', 'auto']);
  } finally {
    delete globalThis.CardinalAudio;
  }
});
