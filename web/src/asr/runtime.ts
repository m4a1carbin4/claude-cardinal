// 모델 파일은 고정된 리비전에서만 받는다. 마이크 입력이나 전사 결과는 이 경로에 들어가지 않는다.
import { env, InferenceSession, Tensor } from 'onnxruntime-web/webgpu';
import wasm from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url';
import { download } from './download';

export { InferenceSession, Tensor };

// transformers.js 와 동일한 런타임. Vite 가 배포한 WASM 을 워커들이 공유한다.
env.wasm.wasmPaths = { wasm: new URL(wasm, self.location.href).href };
env.wasm.numThreads = 1;

export type Progress = (loaded: number, total: number, temporary?: boolean) => void;

export function modelFiles(repo: string, revision: string, files: Record<string, number>, progress: Progress) {
  const total = Object.values(files).reduce((a, b) => a + b, 0);
  let loaded = 0;
  let temporary = false;
  progress(loaded, total);
  async function read(file: string) {
    const url = 'https://huggingface.co/' + repo + '/resolve/' + revision + '/' + file;
    const bytes = await download(url, files[file], (n) => progress(loaded + n, total, temporary), () => { temporary = true; });
    loaded += bytes.length;
    progress(loaded, total, temporary);
    return bytes;
  }
  return {
    async text(file: string) {
      return new TextDecoder().decode(await read(file));
    },
    async session(file: string, data?: string) {
      const graph = await read(file);
      return InferenceSession.create(graph, {
        executionProviders: ['wasm'],
        externalData: data ? [{ path: data, data: await read(data) }] : undefined,
        // 긴 녹음 하나 때문에 이후에도 큰 버퍼가 남지 않게 한다.
        enableCpuMemArena: false,
      });
    },
  };
}

export function argmax(logits: Float32Array) {
  let best = 0;
  for (let i = 1; i < logits.length; i++) if (logits[i] > logits[best]) best = i;
  return best;
}
