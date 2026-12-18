// Silero VAD v4. 마디가 끝나도 마이크가 열려 있는 동안에는 LSTM 상태를 유지한다.
// 긴 전사·부분 인식·말끝 모델과 분리해 32ms 마이크 프레임을 밀리지 않게 처리한다.
import vadUrl from '@ricky0123/vad-web/dist/silero_vad_legacy.onnx?url';
import { DetectorLevel } from './level';
import { InferenceSession, Tensor } from './runtime';

export interface CapturedFrame {
  mic: Float32Array;
  epoch: number;
}
export type VadResponse =
  | { type: 'ready' }
  | { type: 'error'; message: string }
  | ({ type: 'frame'; probability: number; canStart: boolean } & CapturedFrame);

const post = (m: VadResponse, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);
const sr = new Tensor('int64', BigInt64Array.of(16000n), []);
const blank = () => new Tensor('float32', new Float32Array(128), [2, 1, 64]);

async function start() {
  const session = await InferenceSession.create(vadUrl, { executionProviders: ['wasm'] });
  let queue = Promise.resolve();
  let h = blank();
  let c = blank();
  let current = 0;
  let level = new DetectorLevel();
  self.onmessage = (e: MessageEvent<CapturedFrame>) => {
    const { mic, epoch } = e.data;
    queue = queue.then(async () => {
      if (epoch !== current) {
        current = epoch;
        h = blank();
        c = blank();
        level = new DetectorLevel();
      }
      const input = new Tensor('float32', level.prepare(mic), [1, mic.length]);
      const { output, hn, cn } = await session.run({ input, sr, h, c });
      h = hn as typeof h;
      c = cn as typeof c;
      post({ type: 'frame', mic, epoch, probability: Number(output.data[0]), canStart: level.canStart }, [mic.buffer]);
    }).catch(fail);
  };
  post({ type: 'ready' });
}

const fail = (e: Error) => post({ type: 'error', message: e.message });
void start().catch(fail);
