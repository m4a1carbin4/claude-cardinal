// 음성 인식 모델은 워커에서만 불러온다. Nemotron 은 단일 패스 실시간 스트리밍과 확정을 함께 처리한다.
import { type AutomaticSpeechRecognitionPipeline, env, pipeline } from '@huggingface/transformers';
import { type AsrDevice, type AsrModelKey, type FromWorker, type ToWorker, modelOf, packOf } from './models';
import { loadNano } from './nano';
import { loadNemotron, type StreamingSession } from './nemotron';
import { loadTdt } from './tdt';
import { loadTinyAsr } from './tinyasr';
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
  prepare?(language: string): Promise<void>; // 언어마다 파일이 다른 모델: 그 언어 준비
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
let current: { key: AsrModelKey; cpu: boolean; pack: string; device: AsrDevice; engine: Engine } | null = null;
let activeStream: { id: number; session: StreamingSession } | null = null;

let temporary = false;
let downloading = false; // 진행률을 보냈고 아직 '준비됨' 을 안 보냄

function dropStream() {
  activeStream?.session.dispose?.();
  activeStream = null;
}

function announce() {
  if (!current) return;
  downloading = false;
  post({ type: 'ready', model: current.key, device: current.device, cpu: current.cpu, pack: current.pack, temporary });
}

async function load(key: AsrModelKey, cpu: boolean, language: string) {
  const pack = packOf(key, language);
  if (current?.key === key && current.cpu === cpu) {
    if (current.pack !== pack) {
      dropStream();
      await current.engine.prepare?.(language);
      current.pack = pack;
      announce();
    }
    return current.engine;
  }
  dropStream();
  const device = await detectDevice(cpu || !modelOf(key).dtype);
  post({ type: 'device', device });
  await current?.engine.dispose();
  current = null;
  temporary = false;
  const progress: Progress = (loaded, total, transient) => {
    temporary ||= !!transient;
    downloading = true;
    post({ type: 'progress', model: key, progress: Math.min(99, (100 * loaded) / total), loaded, total });
  };
  const engine: Engine =
    key === 'nemotron'
      ? await loadNemotron(progress)
      : key === 'nano'
        ? await loadNano(progress)
        : key === 'tdt'
          ? await loadTdt(progress)
          : key === 'tinyasr'
            ? await loadTinyAsr(language, progress)
            : await loadWhisper(key, device);
  current = { key, cpu, pack, device, engine };
  announce();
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
          await load(msg.model, msg.cpu, msg.language);
          break;
        case 'transcribe': {
          const engine = await load(msg.model, msg.cpu, msg.language);
          const text = await engine.transcribe(msg.audio, msg.language);
          post({ type: 'result', id: msg.id, text, ms: Math.round(performance.now() - t0) });
          break;
        }
        case 'stream-start': {
          const engine = await load(msg.model, msg.cpu, msg.language);
          dropStream();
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
            const engine = await load(msg.model, msg.cpu, msg.language);
            const text = msg.audio?.length ? await engine.transcribe(msg.audio, msg.language) : '';
            post({ type: 'result', id: msg.id, text, ms: Math.round(performance.now() - t0) });
          }
          break;
        }
        case 'stream-reset': {
          if (activeStream?.id === msg.streamId) dropStream();
          break;
        }
      }
      if (downloading) announce(); // 자동 감지로 언어팩을 도중에 받은 경우
    } catch (err) {
      downloading = false;
      // WASM 이 중간에 멈추면 메모리 상태를 믿을 수 없으니 다음 요청에서 새로 연다
      if (err instanceof WebAssembly.RuntimeError && current?.key === 'tinyasr') current = activeStream = null;
      const id = msg.type === 'transcribe' || msg.type === 'stream-finish' ? msg.id : undefined;
      post({ type: 'error', id, message: String((err as Error)?.message ?? err) });
    }
  });
};
