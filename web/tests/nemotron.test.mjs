import assert from 'node:assert/strict';
import test from 'node:test';
import { NemotronMel, cleanNemotronText, nemotronPromptId } from '../src/asr/nemotron-mel.ts';

test('nemotron prompt mapping covers Korean, English, Japanese, Russian and auto fallback', () => {
  assert.equal(nemotronPromptId('korean'), 14);
  assert.equal(nemotronPromptId('english'), 0);
  assert.equal(nemotronPromptId('japanese'), 10);
  assert.equal(nemotronPromptId('chinese'), 4);
  assert.equal(nemotronPromptId('russian'), 11);
  assert.equal(nemotronPromptId(''), 101);
  assert.equal(nemotronPromptId('unknown-lang'), 101);
});

test('cleanNemotronText strips SentencePiece spaces and locale/special tags', () => {
  assert.equal(cleanNemotronText('▁주민등록증을▁보여주시겠어요?▁<ko-KR>'), '주민등록증을 보여주시겠어요?');
  assert.equal(cleanNemotronText('▁Hello▁world.<en-US><blk><pad>'), 'Hello world.');
  assert.equal(cleanNemotronText('  <ko-KR>  '), '');
});

test('NemotronMel emits 128x65 streaming chunks every 576ms and flushes cleanly without NaNs', () => {
  const mel = new NemotronMel();
  const frame = new Float32Array(512);
  for (let i = 0; i < frame.length; i++) frame[i] = Math.sin((2 * Math.PI * 440 * i) / 16000) * 0.1;

  // 17 frames = 8,704 samples -> not yet 56 mel frames
  for (let i = 0; i < 17; i++) mel.push(frame);
  assert.equal(mel.takeChunk(), null);

  // 18th frame = 9,216 samples -> first [128 * 65] chunk ready immediately
  mel.push(frame);
  const c1 = mel.takeChunk();
  assert.ok(c1 instanceof Float32Array);
  assert.equal(c1.length, 128 * 65);
  assert.equal(c1.every(Number.isFinite), true);
  assert.equal(mel.takeChunk(), null);

  // Next 18 frames -> second chunk
  for (let i = 0; i < 18; i++) mel.push(frame);
  const c2 = mel.takeChunk();
  assert.ok(c2 instanceof Float32Array);
  assert.equal(c2.length, 128 * 65);
  assert.equal(c2.every(Number.isFinite), true);

  // Flush drains trailing lookahead silence cleanly
  const rest = mel.flush();
  assert.ok(rest.length >= 1);
  for (const c of rest) {
    assert.equal(c.length, 128 * 65);
    assert.equal(c.every(Number.isFinite), true);
  }
});
