// 최종 전사 모델은 워커에서만 불러온다.
import { type AutomaticSpeechRecognitionPipeline, env, pipeline } from '@huggingface/transformers';
import { type AsrDevice, type AsrModelKey, type FromWorker, type ToWorker, modelOf } from './models';
import { loadNano } from './nano';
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

// 미리 받기도 인식과 같은 큐에서 실행한다. 사용 중인 모델을 다른 요청이 해제하면 안 된다.
let current: { key: AsrModelKey; cpu: boolean; engine: Engine } | null = null;
async function load(key: AsrModelKey, cpu: boolean) {
  if (current?.key === key && current.cpu === cpu) return current.engine;
  const device = await detectDevice(cpu || !modelOf(key).dtype);
  post({ type: 'device', device });
  await current?.engine.dispose();
  current = null;
  let temporary = false;
  const progress: Progress = (loaded, total, transient) => {
    temporary ||= !!transient;
    post({ type: 'progress', model: key, progress: Math.min(99, 100 * loaded / total), loaded, total });
  };
  const engine = key === 'nano' ? await loadNano(progress) : key === 'tdt' ? await loadTdt(progress) : await loadWhisper(key, device);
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
      const engine = await load(msg.model, msg.cpu);
      if (msg.type === 'transcribe') {
        const text = await engine.transcribe(msg.audio, msg.language);
        post({ type: 'result', id: msg.id, text, ms: Math.round(performance.now() - t0) });
      }
    } catch (err) {
      post({ type: 'error', id: msg.type === 'transcribe' ? msg.id : undefined, message: String((err as Error)?.message ?? err) });
    }
  });
};
