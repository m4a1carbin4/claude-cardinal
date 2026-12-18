// 음성 인식 모델은 워커에서만 불러온다. Nemotron 은 단일 패스 실시간 스트리밍과 확정을 함께 처리한다.
import { type AutomaticSpeechRecognitionPipeline, env, pipeline } from '@huggingface/transformers';
import { type AsrDevice, type AsrModelKey, type FromWorker, type ToWorker, modelOf } from './models';
import { loadNano } from './nano';
import { loadNemotron, type StreamingSession } from './nemotron';
import { loadTdt } from './tdt';
import type { Progress } from './runtime';

// 모델은 Hugging Face 에서 받고 브라우저 캐시(Cache API)에 둠. 두 번째부터는 다시 안 받음
env.allowLocalModels = false;

const post = (m: FromWorker, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(m, transfer);

let devicePromise: Promise<AsrDevice> | null = null;
// cpu: GPU 를 안 씀 (GPU 가 다른 일로 꽉 차 있을 때). WASM 으로만
function detectDevice(cpu: boolean): Promise<AsrDevice> {
  if (cpu) return Promise.resolve('wasm');
  devicePromise ??= (async () => {
    const gpu = (navigator as Navigator & { gpu?: { requestAdapter(): Promise<{ features: Set<string> } | null> } }).gpu;
    if (!gpu) return 'wasm';
    try {
      const adapter = await gpu.requestAdapter();
      if (!adapter) return 'wasm';
      return adapter.features.has('shader-f16') ? 'webgpu-f16' : 'webgpu';
    } catch {
      return 'wasm';
    }
  })();
  return devicePromise;
}

interface Engine {
  transcribe(audio: Float32Array, language: string): Promise<string>;
  createStream?: (language: string) => StreamingSession;
  dispose(): Promise<void>;
}

async function loadWhisper(key: AsrModelKey, device: AsrDevice): Promise<Engine> {
  const m = modelOf(key);
  const pipe = (await pipeline('automatic-speech-recognition', m.id, {
    device: device === 'wasm' ? 'wasm' : 'webgpu',
    dtype: m.dtype?.[device],
    progress_callback: (info) => {
      if (info.status === 'progress_total')
        post({ type: 'progress', model: key, progress: info.progress, loaded: info.loaded, total: info.total });
    },
  })) as AutomaticSpeechRecognitionPipeline;
  return {
    async transcribe(audio, language) {
      const out = await pipe(audio, {
        ...(language ? { language } : {}),
        task: 'transcribe',
        ...(audio.length > 16_000 * 30 ? { chunk_length_s: 30, stride_length_s: 5 } : {}),
      });
      return (Array.isArray(out) ? out.map((o) => o.text).join(' ') : out.text).trim();
    },
    async dispose() {
      await pipe.dispose();
    },
  };
}

// 미리 받기·스트리밍·전사를 같은 큐에서 실행한다. 사용 중인 모델을 다른 요청이 해제하면 안 된다.
let current: { key: AsrModelKey; cpu: boolean; engine: Engine } | null = null;
let activeStream: { id: number; session: StreamingSession } | null = null;

async function load(key: AsrModelKey, cpu: boolean) {
  if (current?.key === key && current.cpu === cpu) return current.engine;
  activeStream = null;
  const device = await detectDevice(cpu || !modelOf(key).dtype);
  post({ type: 'device', device });
  await current?.engine.dispose();
  current = null;
  let temporary = false;
  const progress: Progress = (loaded, total, transient) => {
    temporary ||= !!transient;
    post({ type: 'progress', model: key, progress: Math.min(99, (100 * loaded) / total), loaded, total });
  };
  const engine: Engine =
    key === 'nemotron'
      ? await loadNemotron(progress)
      : key === 'nano'
        ? await loadNano(progress)
        : key === 'tdt'
          ? await loadTdt(progress)
          : await loadWhisper(key, device);
  current = { key, cpu, engine };
  post({ type: 'ready', model: key, device, cpu, temporary });
  return engine;
}

let queue = Promise.resolve();
self.onmessage = (e: MessageEvent<ToWorker>) => {
  const msg = e.data;
  queue = queue.then(async () => {
    const t0 = performance.now();
    try {
      switch (msg.type) {
        case 'load':
          await load(msg.model, msg.cpu);
          break;
        case 'transcribe': {
          const engine = await load(msg.model, msg.cpu);
          const text = await engine.transcribe(msg.audio, msg.language);
          post({ type: 'result', id: msg.id, text, ms: Math.round(performance.now() - t0) });
          break;
        }
        case 'stream-start': {
          const engine = await load(msg.model, msg.cpu);
          activeStream = engine.createStream ? { id: msg.streamId, session: engine.createStream(msg.language) } : null;
          break;
        }
        case 'stream-chunk': {
          if (activeStream?.id !== msg.streamId) break;
          const text = await activeStream.session.push(msg.audio);
          if (text !== null && activeStream?.id === msg.streamId) {
            post({ type: 'partial', streamId: msg.streamId, text });
          }
          break;
        }
        case 'stream-finish': {
          if (activeStream?.id === msg.streamId) {
            const { session } = activeStream;
            activeStream = null;
            const text = await session.finish(msg.audio);
            post({ type: 'result', id: msg.id, text, ms: Math.round(performance.now() - t0) });
          } else {
            const engine = await load(msg.model, msg.cpu);
            const text = msg.audio?.length ? await engine.transcribe(msg.audio, msg.language) : '';
            post({ type: 'result', id: msg.id, text, ms: Math.round(performance.now() - t0) });
          }
          break;
        }
        case 'stream-reset': {
          if (activeStream?.id === msg.streamId) activeStream = null;
          break;
        }
      }
    } catch (err) {
      const id = msg.type === 'transcribe' || msg.type === 'stream-finish' ? msg.id : undefined;
      post({ type: 'error', id, message: String((err as Error)?.message ?? err) });
    }
  });
};
