import assert from 'node:assert/strict';
import test from 'node:test';

// 오디오 노드와 시간만 흉내 낸다. cue.ts 와 route.ts 는 실제 코드.
const calls = [];
const param = () => ({ setValueAtTime() {}, linearRampToValueAtTime() {}, setTargetAtTime() {} });
const node = (extra) => ({ connect: (to) => to, disconnect() {}, ...extra });
class FakeContext {
  state = 'suspended';
  currentTime = 5;
  outputLatency = 0;
  destination = node();
  constructor(options) { this.name = options?.latencyHint === 'playback' ? 'media' : 'shared'; }
  async resume() { if (!FakeContext.locked) this.state = 'running'; else await new Promise(() => {}); }
  async suspend() { this.state = 'suspended'; }
  createGain() { return node({ gain: { ...param(), set value(v) { if (v !== 1) calls.push(`boost ${v}`); } } }); }
  createDynamicsCompressor() { return node({ threshold: {}, knee: {}, ratio: {}, attack: {}, release: {} }); }
  createOscillator() {
    const { name, currentTime } = this;
    return node({
      frequency: { set value(v) { this.hz = v; } },
      start(at) { calls.push(`${this.frequency.hz} ${name} +${(at - currentTime).toFixed(2)}`); },
      stop() {},
      disconnect() { calls.push('cut'); },
    });
  }
}
const define = (name, value) => Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
define('AudioContext', FakeContext);
define('localStorage', { getItem: () => null, setItem: () => {} });
define('navigator', { userAgent: 'X11; Linux', maxTouchPoints: 0,
  mediaDevices: { getUserMedia: async () => ({ getTracks: () => [{ stop() {} }] }) } });

const route = await import('../src/asr/route.ts');
const { Cues, ECHO_MS } = await import('../src/stage-page/cue.ts');
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SENT = ['784 shared +0.03', '1175 shared +0.12'];
const DONE_MS = 30 + 240 + 100 + ECHO_MS + 60;

function setup() {
  calls.length = 0;
  FakeContext.locked = false;
  route.setOutputSettings({ mode: 'call', boost: 1, cue: true });
  const mic = { talking: false, busy: () => mic.talking, gate: (on) => calls.push(on ? 'gate' : 'ungate') };
  const shared = new FakeContext();
  return { mic, cues: new Cues(mic, () => shared) };
}

test('sent is two rising notes, failed is one low note, and both sit inside the microphone gate', async () => {
  const { cues } = setup();
  cues.play('sent');
  await wait(20);
  assert.deepEqual(calls, ['gate', ...SENT]);
  await wait(DONE_MS - 150);
  assert.ok(!calls.includes('ungate'), '울림이 가시기 전에 열림');
  await wait(150);
  assert.deepEqual(calls, ['gate', ...SENT, 'cut', 'cut', 'ungate']);
  calls.length = 0;
  cues.play('failed');
  await wait(DONE_MS);
  assert.deepEqual(calls, ['gate', '330 shared +0.03', 'cut', 'ungate']);
});

test('a cue waits for the current utterance and only the latest one is kept', async () => {
  const { cues, mic } = setup();
  mic.talking = true;
  cues.play('failed');
  cues.play('sent');
  cues.flush();
  await wait(20);
  assert.deepEqual(calls, []);
  mic.talking = false;
  cues.flush();
  await wait(20);
  assert.deepEqual(calls, ['gate', ...SENT]);
  // 말이 출력을 켜는 사이 시작돼도 미룬다
  cues.cancel();
  calls.length = 0;
  cues.play('sent');
  mic.talking = true;
  await wait(20);
  assert.deepEqual(calls, []);
  mic.talking = false;
  cues.flush();
  await wait(20);
  assert.deepEqual(calls, ['gate', ...SENT]);
  cues.cancel();
});

test('pressing to talk cuts the cue and opens the gate at once', async () => {
  const { cues } = setup();
  cues.play('sent');
  await wait(20);
  calls.length = 0;
  cues.cancel();
  cues.cancel();
  assert.deepEqual(calls, ['cut', 'cut', 'ungate']);
  await wait(DONE_MS);
  assert.equal(calls.length, 3);
});

test('switched off, or before the page may make sound, nothing plays and the microphone is never gated', async () => {
  const { cues } = setup();
  route.setOutputSettings({ cue: false });
  cues.play('sent');
  route.setOutputSettings({ cue: true });
  cues.flush();
  await wait(20);
  assert.deepEqual(calls, []);
  FakeContext.locked = true;
  cues.play('sent');
  await wait(450);
  assert.deepEqual(calls, []);
});

test('the cue follows the loudness setting', async () => {
  const { cues } = setup();
  route.setOutputSettings({ boost: 2 });
  cues.play('sent');
  await wait(20);
  assert.deepEqual(calls, ['gate', 'boost 2', ...SENT]);
  cues.cancel();
});

test('media first: shared output while the microphone is open, media output with lead-in once it is closed', async () => {
  const { cues } = setup();
  route.setOutputSettings({ mode: 'media' });
  const stream = await route.openMic({});
  cues.play('sent');
  await wait(20);
  assert.deepEqual(calls, ['gate', ...SENT]);
  cues.cancel();
  calls.length = 0;

  route.closeMic(stream);
  cues.play('sent');
  await wait(route.SETTLE_MS - 60);
  assert.deepEqual(calls, []); // 통화 → 미디어로 바뀔 시간
  await wait(100);
  assert.deepEqual(calls, ['gate', '784 media +0.30', '1175 media +0.39']);
  assert.equal(route.mediaContext().state, 'running');
  cues.cancel();
  await wait(0);
  assert.equal(route.mediaContext().state, 'suspended');

  // 답변 재생 중이면 그 출력을 같이 쓰고 끝나도 재우지 않는다
  calls.length = 0;
  route.beginPlayback();
  cues.play('sent');
  await wait(20);
  assert.deepEqual(calls, ['gate', '784 media +0.30', '1175 media +0.39']);
  cues.cancel();
  await wait(0);
  assert.equal(route.mediaContext().state, 'running');
  route.endPlayback();
});
