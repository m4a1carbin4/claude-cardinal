// 실시간 받아쓰기는 160ms씩 공급한다. 부분 결과는 확정 전사를 대체하지 않는다.
import { OnlineFbank } from './fbank';
import { argmax, type InferenceSession, modelFiles, type Progress, Tensor } from './runtime';

type State = Record<string, Tensor>;

function initialState(model: InferenceSession): State {
  const state: State = {};
  // 첫 번째 입력은 음향 데이터, 나머지는 청크 사이에 이어 가는 캐시. 배치 크기는 항상 1.
  for (const meta of model.inputMetadata.slice(1)) {
    if (!meta.isTensor) throw new Error('지원하지 않는 스트리밍 모델 입력');
    const dims = meta.shape.map((v) => typeof v === 'number' ? v : 1);
    const n = dims.reduce((a, b) => a * b, 1);
    if (meta.type === 'int64') {
      state[meta.name] = new Tensor('int64', new BigInt64Array(n).fill(meta.name === 'last_token' ? 1026n : 0n), dims);
    } else {
      const data = new Float32Array(n);
      if (meta.name === 'mel_cache') data.fill(Math.log(2 ** -24));
      state[meta.name] = new Tensor('float32', data, dims);
    }
  }
  return state;
}

export interface PartialResult {
  text: string;
  eou: boolean;
}
export type StreamDecoder = (audio: Float32Array) => Promise<PartialResult | null>;

// 한국어: Zipformer 72M (chunk-16) 인코더 + stateless RNNT greedy search.
export async function loadKorean(progress: Progress): Promise<() => StreamDecoder> {
  const suffix = '-epoch-99-avg-1-chunk-16-left-128.int8.onnx';
  const files = modelFiles('kangkyu/icefall-asr-ko-streaming-zipformer-72m', 'db24b58d22736349eaeb34cc181ad0f3debf9903', {
    ['encoder' + suffix]: 70133869, ['decoder' + suffix]: 1544210, ['joiner' + suffix]: 1270777, 'tokens.txt': 20844,
  }, progress);
  const pieces = (await files.text('tokens.txt')).trimEnd().split(/\r?\n/).map((line) => line.replace(/ \d+$/, ''));
  const encoder = await files.session('encoder' + suffix);
  const decoder = await files.session('decoder' + suffix);
  const joiner = await files.session('joiner' + suffix);
  return () => {
    const fbank = new OnlineFbank();
    const cache = initialState(encoder);
    const history = [-1, 0];
    let text = '';
    let prediction: Tensor | undefined;
    return async (audio) => {
      const x = fbank.push(audio);
      if (!x) return null;
      const out = await encoder.run({ x: new Tensor('float32', x, [1, 45, 80]), ...cache });
      for (const name in cache) cache[name] = out['new_' + name];
      const frames = out.encoder_out.data as Float32Array;
      for (let offset = 0; offset < frames.length; offset += 512) {
        if (!prediction) {
          const y = new Tensor('int64', BigInt64Array.from(history, BigInt), [1, 2]);
          prediction = (await decoder.run({ y })).decoder_out;
        }
        const frame = new Tensor('float32', frames.subarray(offset, offset + 512), [1, 512]);
        const { logit } = await joiner.run({ encoder_out: frame, decoder_out: prediction });
        const id = argmax(logit.data as Float32Array);
        if (id <= 2) continue;
        history[0] = history[1];
        history[1] = id;
        prediction = undefined;
        text += pieces[id].replaceAll('▁', ' ');
      }
      return { text: text.trim(), eou: false };
    };
  };
}

// 영어: Parakeet Realtime EOU 120M. 한 그래프에 mel, FastConformer, RNNT 가 들어 있다.
// EOU/EOB 를 내면 그래프가 캐시를 초기화한다. 실제 말끝이 확정되기 전에는 앞의 글도 유지한다.
export async function loadEnglish(progress: Progress): Promise<() => StreamDecoder> {
  const model = 'parakeet_realtime_eou_120m.int8.onnx';
  const files = modelFiles('imbcmdth/parakeet-realtime-eou-120m-onnx', '974110555ac70906cbb1fe9f758cecde790d8645', {
    [model]: 194020988, 'vocab.txt': 5207,
  }, progress);
  const pieces = (await files.text('vocab.txt')).trimEnd().split(/\r?\n/);
  const session = await files.session(model);
  return () => {
    const cache = initialState(session);
    let text = '';
    return async (audio) => {
      const out = await session.run({ audio: new Tensor('float32', audio, [2560]), ...cache });
      for (const name in cache) cache[name] = out[name + '_out'];
      for (let i = 0; i < Number(out.num_tokens.data[0]); i++) {
        const id = Number(out.tokens.data[i]);
        if (id > 0 && id < 1024) text += pieces[id].replaceAll('▁', ' ');
      }
      return { text: text.trim(), eou: Number(out.reset.data[0]) === 1 };
    };
  };
}
