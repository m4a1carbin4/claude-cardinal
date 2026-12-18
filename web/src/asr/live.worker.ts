// 최종 STT 와 별도 워커. 단어·어절이 생기는 대로 부분 결과를 돌려주고, 쉼마다 말끝을 판정한다.
import { WhisperFeatureExtractor } from '@huggingface/transformers';
import { modelFiles, Tensor, type Progress } from './runtime';
import { loadEnglish, loadKorean, type StreamDecoder } from './streaming';

export type LiveModel = 'ko' | 'en' | 'turn';
export type LiveRequest =
  | { type: 'init'; stream?: 'ko' | 'en'; turn: boolean }
  | { type: 'reset' }
  | { type: 'chunk'; id: number; seq: number; audio: Float32Array }
  | { type: 'pause'; id: number; seq: number; audio: Float32Array };
export type LiveResponse =
  | { type: 'status'; model: LiveModel; progress: number; error?: string; temporary?: boolean }
  | { type: 'partial'; id: number; seq: number; text: string; eou: boolean }
  | { type: 'turn'; id: number; seq: number; probability: number };

const post = (m: LiveResponse) => (self as unknown as Worker).postMessage(m);

async function loadTurn(progress: Progress) {
  const file = 'smart-turn-v3.2-cpu.onnx';
  const files = modelFiles('pipecat-ai/smart-turn-v3', 'f766f81d3cfdf7737ac64aad813d91bbfd56bf93', { [file]: 8679182 }, progress);
  const session = await files.session(file);
  const features = new WhisperFeatureExtractor({
    sampling_rate: 16000, n_samples: 128000, n_fft: 400, hop_length: 160, feature_size: 80, nb_max_frames: 800,
  });
  return async (audio: Float32Array) => {
    // Smart Turn 은 끝을 맞춘 8초 입력을 기대한다. 왼쪽에 0을 채운 뒤 전체를 정규화.
    const pcm = new Float32Array(128000);
    const tail = audio.subarray(-pcm.length);
    pcm.set(tail, pcm.length - tail.length);
    let sum = 0;
    let squares = 0;
    for (const v of pcm) {
      sum += v;
      squares += v * v;
    }
    const mean = sum / pcm.length;
    const std = Math.sqrt(squares / pcm.length - mean * mean + 1e-7);
    for (let i = 0; i < pcm.length; i++) pcm[i] = (pcm[i] - mean) / std;
    const { input_features } = await features(pcm);
    const out = await session.run({ input_features: new Tensor('float32', input_features.data, [1, 80, 800]) });
    return Number(out.logits.data[0]);
  };
}

let turn: Awaited<ReturnType<typeof loadTurn>> | undefined;
let newStream: (() => StreamDecoder) | undefined;
let streamModel: 'ko' | 'en' | undefined;
let decode: StreamDecoder | undefined;
let current = -1;

function fail(model: LiveModel, e: unknown) {
  if (model === 'turn') turn = undefined;
  else newStream = decode = undefined;
  post({ type: 'status', model, progress: 0, error: String((e as Error).message ?? e) });
}

async function load(model: LiveModel) {
  let temporary = false;
  const report: Progress = (n, total, transient) => {
    temporary ||= !!transient;
    post({ type: 'status', model, progress: Math.min(99, Math.floor(100 * n / total)) });
  };
  try {
    if (model === 'turn') turn = await loadTurn(report);
    else newStream = await (model === 'ko' ? loadKorean : loadEnglish)(report);
    post({ type: 'status', model, progress: 100, temporary });
  } catch (e) {
    fail(model, e);
  }
}

async function handle(msg: LiveRequest) {
  if (msg.type === 'reset') {
    decode = undefined;
    current = -1;
    return;
  }
  if (msg.type === 'init') {
    streamModel = msg.stream;
    if (msg.turn) await load('turn');
    if (msg.stream) await load(msg.stream);
    return;
  }
  const { id, seq, audio } = msg;
  if (msg.type === 'pause' && turn) {
    post({ type: 'turn', id, seq, probability: await turn(audio) });
  } else if (msg.type === 'chunk' && newStream) {
    if (id !== current) {
      current = id;
      decode = newStream();
    }
    const result = await decode!(audio);
    post({ type: 'partial', id, seq, text: result?.text ?? '', eou: result?.eou ?? false });
  }
}

let queue = Promise.resolve();
self.onmessage = (e: MessageEvent<LiveRequest>) => {
  const msg = e.data;
  // 모델 다운로드 중에도 먼저 준비된 Smart Turn 은 쓸 수 있게 한다.
  if (msg.type === 'init') void handle(msg);
  else queue = queue.then(() => handle(msg)).catch((err) => fail(msg.type === 'pause' ? 'turn' : streamModel!, err));
};
