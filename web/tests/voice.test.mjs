import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { clips } from '../src/asr/clips.ts';
import { Endpoint, FRAME, FRAME_MS, PRE_ROLL } from '../src/asr/endpoint.ts';
import { OnlineFbank } from '../src/asr/fbank.ts';
import { DetectorLevel } from '../src/asr/level.ts';
import { ReplyHistory } from '../src/stage-page/lines.ts';
import { stripWake } from '../src/stage-page/wake.ts';

const options = { endMs: 800, sensitivity: 0.5 };
const voice = (ep) => ep.push(0.98, 0.06, options);
const silence = (ep) => ep.push(0.02, 0.0001, options);

function start(count = 35) {
  const ep = new Endpoint();
  for (let i = 1; i <= count; i++) {
    assert.equal(voice(ep), i < 3 ? 'idle' : i === 3 ? 'start' : 'continue');
  }
  return ep;
}

function pause(ep, onProbe) {
  for (let i = 1; i < 100; i++) {
    const decision = silence(ep);
    if (decision === 'finish' || decision === 'discard') return [decision, i * FRAME_MS];
    if (decision === 'probe') onProbe?.(i);
  }
  assert.fail('unbounded silence');
}

test('loud non-speech, silence and short impulses never commit a turn', () => {
  const ep = new Endpoint();
  for (let i = 0; i < 200; i++) {
    assert.equal(ep.push(0.25, 0.9, options), 'idle');
    assert.equal(ep.push(0.99, 0, options), 'idle');
  }
  assert.equal(voice(ep), 'idle');
  assert.equal(voice(ep), 'idle');
  assert.equal(silence(ep), 'idle');
  assert.deepEqual(pause(start(5)), ['discard', 288]);
});

test('low-level periodic gain is bounded, skips noise and never changes the transcript PCM', () => {
  const detector = new DetectorLevel();
  let seed = 42;
  const noise = Float32Array.from({ length: FRAME }, () => ((seed = (seed * 16807) % 2147483647) / 2147483647 - 0.5) * 0.01);
  assert.equal(detector.prepare(noise), noise);
  assert.equal(detector.canStart, false);
  const ep = new Endpoint();
  for (let i = 0; i < 8; i++) assert.equal(ep.push(0.89, 0.003, options, PRE_ROLL, detector.canStart), 'idle');
  const quiet = Float32Array.from({ length: FRAME }, (_, i) => 0.003 * Math.sin(i * Math.PI / 40));
  const original = quiet.slice();
  assert.deepEqual(detector.prepare(quiet), quiet.map((v) => v * 8));
  assert.equal(detector.canStart, true);
  assert.deepEqual(quiet, original);
  for (let i = 0; i < 8; i++) detector.prepare(new Float32Array(FRAME));
  assert.equal(detector.prepare(noise), noise);
  const loud = quiet.map((v) => v * 100);
  assert.equal(detector.prepare(loud), loud);
});

test('silence fallback, short replies, Smart Turn and EOU have different deadlines', () => {
  assert.deepEqual(pause(start()), ['finish', 800]);
  assert.deepEqual(pause(start(8)), ['finish', 1056]);
  for (const [probability, ms] of [[0.08, 1408], [0.5, 800], [0.98, 576]]) {
    const ep = start();
    assert.deepEqual(pause(ep, (n) => ep.turn(PRE_ROLL + 32 + n, probability)), ['finish', ms]);
  }
  const en = start();
  assert.deepEqual(pause(en, (n) => en.endToken(PRE_ROLL + 32 + n)), ['finish', 448]);
});

test('a resumed phrase invalidates the previous prediction and late EOU', () => {
  const ep = start();
  const old = PRE_ROLL + 32 + 9;
  for (let i = 0; i < 9; i++) silence(ep);
  ep.turn(old, 0.99);
  ep.endToken(old);
  for (let i = 0; i < 12; i++) voice(ep);
  assert.deepEqual(pause(ep, () => {
    ep.turn(old, 0.01);
    ep.endToken(old);
  }), ['finish', 800]);
});

test('one noisy frame does not reset a pause and a long speech has a hard limit', () => {
  const ep = start();
  for (let i = 0; i < 18; i++) silence(ep);
  voice(ep);
  assert.deepEqual(pause(ep), ['finish', 192]);
  const continuous = start();
  let frames = PRE_ROLL + 32;
  while (voice(continuous) === 'continue') assert.ok(++frames < 1000);
  assert.equal((frames + 1) * FRAME_MS, 28000);
});

test('manual recordings cut at a quiet boundary with no loss, overlap or tiny tail', () => {
  const hz = 16000;
  const input = new Float32Array(hz * 70 + 1).fill(0.5);
  input.fill(0, hz * 32, hz * 32.2);
  const parts = [...clips(input)];
  assert.ok(parts[0].length > 32 * hz && parts[0].length < 32.2 * hz);
  let offset = 0;
  for (const part of parts) {
    assert.equal(part.byteOffset, offset);
    assert.ok(part.length >= hz * 0.5 && part.length <= hz * 35);
    offset += part.byteLength;
  }
  assert.equal(offset, input.byteLength);
});

test('capture resamples to 16 kHz and discards partial frames over a playback boundary', () => {
  const source = readFileSync(new URL('../src/asr/capture.worklet.js', import.meta.url), 'utf8');
  for (const sampleRate of [16000, 44100, 48000, 96000]) {
    const frames = [];
    let capture;
    runInNewContext(source, {
      sampleRate,
      AudioWorkletProcessor: class { port = { postMessage: (frame) => frames.push(frame) }; },
      registerProcessor: (_, Processor) => { capture = new Processor(); },
    });
    const input = (seconds, value) => {
      const pcm = new Float32Array(Math.round(seconds * sampleRate)).fill(value);
      for (let i = 0; i < pcm.length; i += 128) capture.process([[pcm.subarray(i, i + 128)]]);
    };
    input(0.02, 1);
    capture.port.onmessage({ data: { paused: true, epoch: 1 } });
    input(1, 1);
    assert.equal(frames.length, 0);
    capture.port.onmessage({ data: { paused: false, epoch: 2 } });
    input(1, 0.25);
    assert.equal(frames.length, 31);
    for (const frame of frames) {
      assert.equal(frame.epoch, 2);
      assert.equal(frame.mic.length, FRAME);
      assert.ok(frame.mic.every((sample) => sample === 0.25));
    }
    capture.port.onmessage({ data: { close: true } });
    assert.equal(capture.process([]), false);
  }
});

test('Korean filter bank yields 45 mel frames then advances 320 ms without NaNs', () => {
  const bank = new OnlineFbank();
  for (let i = 1; i <= 9; i++) {
    const x = bank.push(new Float32Array(2560));
    if (i === 1 || i % 2 === 0) assert.equal(x, null);
    else {
      assert.equal(x.length, 45 * 80);
      assert.ok(x.every((v) => Math.abs(v - Math.log(2 ** -23)) < 1e-5));
    }
  }
});

test('force stop silences later messages but keeps the whole reply for replay', () => {
  const replies = new ReplyHistory();
  replies.begin();
  assert.equal(replies.append('[emo:2] **첫 문장.**\n\n두 번째.').length, 2);
  replies.stop();
  assert.deepEqual(replies.append('나중에.\n\n[emo:4] 끝.'), []);
  replies.finish();
  assert.deepEqual(replies.last, [
    { text: '첫 문장.', emotion: 2 }, { text: '두 번째.', emotion: 2 },
    { text: '나중에.', emotion: 2 }, { text: '끝.', emotion: 4 },
  ]);
  replies.begin();
  assert.deepEqual(replies.append('새 답변'), [{ text: '새 답변', emotion: null }]);
  assert.equal(replies.last.length, 1);
});

test('empty replies and stopping a previous replay do not suppress the next answer', () => {
  const replies = new ReplyHistory();
  replies.append('기록에 남은 답');
  replies.begin();
  replies.append('| 표 |');
  assert.deepEqual(replies.append('[emo:7]'), []);
  assert.equal(replies.last[0].text, '기록에 남은 답');
  replies.stop();
  assert.deepEqual(replies.append('새 답변'), [{ text: '새 답변', emotion: 7 }]);
  replies.finish();
  assert.equal(stripWake('아로나, 날씨 어때?', '아로나'), '날씨 어때?');
  assert.equal(stripWake('날씨 어때?', '아로나'), null);
});
