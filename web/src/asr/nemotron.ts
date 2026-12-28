// NVIDIA Nemotron 3.5 ASR Streaming 0.6B (560ms INT8 ONNX, sherpa-onnx export).
// 단일 캐시 인식 FastConformer-RNNT 모델로 560ms 단위 실시간 스트리밍과 최종 확정을 한 번에 처리한다.
import { modelOf } from './models';
import {
  NEMOTRON_MEL_BINS,
  NEMOTRON_WINDOW_FRAMES,
  NemotronMel,
  cleanNemotronText,
  nemotronPromptId,
} from './nemotron-mel';
import { argmax, type InferenceSession, modelFiles, type Progress, Tensor } from './runtime';

const REVISION = 'ab43d895f5985b1bbab8b6eac8607fcdc05343f3';
const FILES: Record<string, number> = {
  'tokens.txt': 131440,
  'decoder.int8.onnx': 14978075,
  'joiner.int8.onnx': 9504438,
  'encoder.int8.onnx': 657601403,
};

const BLANK = 13087;
const MAX_SYM_PER_STEP = 10;

export interface StreamingSession {
  push(audio: Float32Array): Promise<string | null>;
  finish(tail?: Float32Array): Promise<string>;
  dispose?(): void; // 끝내지 않고 버릴 때
}

export async function loadNemotron(progress: Progress) {
  const files = modelFiles(modelOf('nemotron').id, REVISION, FILES, progress);
  const tokenLines = (await files.text('tokens.txt')).trimEnd().split(/\r?\n/);
  const pieces: string[] = [];
  for (const line of tokenLines) {
    if (!line) continue;
    const idx = line.lastIndexOf(' ');
    if (idx < 0) continue;
    const id = Number(line.slice(idx + 1));
    pieces[id] = line.slice(0, idx);
  }

  const sessions: InferenceSession[] = [];
  const dispose = async () => {
    await Promise.all(sessions.map((s) => s.release()));
    sessions.length = 0;
  };
  const open = async (name: string) => {
    const s = await files.session(name).catch(async (err) => {
      await dispose();
      throw err;
    });
    sessions.push(s);
    return s;
  };

  const decoder = await open('decoder.int8.onnx');
  const joiner = await open('joiner.int8.onnx');
  const encoder = await open('encoder.int8.onnx');

  const encLenTensor = new Tensor('int64', BigInt64Array.of(BigInt(NEMOTRON_WINDOW_FRAMES)), [1]);
  const targetLenTensor = new Tensor('int32', Int32Array.of(1), [1]);

  function createStream(language: string): StreamingSession {
    const mel = new NemotronMel();
    const promptTensor = new Tensor('int64', BigInt64Array.of(BigInt(nemotronPromptId(language))), [1]);
    let cacheCh: Tensor = new Tensor('float32', new Float32Array(24 * 56 * 1024), [1, 24, 56, 1024]);
    let cacheTm: Tensor = new Tensor('float32', new Float32Array(24 * 1024 * 8), [1, 24, 1024, 8]);
    let cacheLen: Tensor = new Tensor('int64', BigInt64Array.of(0n), [1]);
    let decH: Tensor = new Tensor('float32', new Float32Array(2 * 640), [2, 1, 640]);
    let decC: Tensor = new Tensor('float32', new Float32Array(2 * 640), [2, 1, 640]);
    let decOut: Tensor | undefined;
    let raw = '';
    const frameBuf = new Float32Array(1024);

    async function stepDecoder(tokenId: number) {
      const out = await decoder.run({
        targets: new Tensor('int32', Int32Array.of(tokenId), [1, 1]),
        target_length: targetLenTensor,
        'states.1': decH,
        'onnx::Slice_3': decC,
      });
      decOut = out.outputs;
      decH = out.states;
      decC = out['162'];
    }

    async function runChunk(sig: Float32Array) {
      if (!decOut) await stepDecoder(BLANK);
      const out = await encoder.run({
        audio_signal: new Tensor('float32', sig, [1, NEMOTRON_MEL_BINS, NEMOTRON_WINDOW_FRAMES]),
        length: encLenTensor,
        cache_last_channel: cacheCh,
        cache_last_time: cacheTm,
        cache_last_channel_len: cacheLen,
        prompt_index: promptTensor,
      });
      cacheCh = out.cache_last_channel_next;
      cacheTm = out.cache_last_time_next;
      cacheLen = out.cache_last_channel_next_len;

      const encFrames = out.outputs.data as Float32Array;
      const stride = out.outputs.dims[2];
      const steps = Number(out.encoded_lengths.data[0]);
      for (let t = 0; t < steps; t++) {
        for (let d = 0; d < 1024; d++) frameBuf[d] = encFrames[d * stride + t];
        const ef = new Tensor('float32', frameBuf, [1, 1024, 1]);
        for (let sym = 0; sym < MAX_SYM_PER_STEP; sym++) {
          const jOut = await joiner.run({ encoder_outputs: ef, decoder_outputs: decOut! });
          const tok = argmax(jOut.outputs.data as Float32Array);
          if (tok === BLANK) break;
          raw += pieces[tok] ?? '';
          await stepDecoder(tok);
        }
      }
    }

    return {
      async push(audio: Float32Array) {
        mel.push(audio);
        let ran = false;
        for (;;) {
          const chunk = mel.takeChunk();
          if (!chunk) break;
          await runChunk(chunk);
          ran = true;
        }
        return ran ? cleanNemotronText(raw) : null;
      },
      async finish(tail?: Float32Array) {
        if (tail?.length) mel.push(tail);
        for (const chunk of mel.flush()) {
          await runChunk(chunk);
        }
        return cleanNemotronText(raw);
      },
    };
  }

  return {
    createStream,
    async transcribe(audio: Float32Array, language: string) {
      const stream = createStream(language);
      return stream.finish(audio);
    },
    dispose,
  };
}
