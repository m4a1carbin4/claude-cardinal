// 음성 입력: 마이크 녹음 + 단일/최종 전사. 워커는 페이지에 하나만 두고 세션 화면들이 같이 씀
import { type AsrDevice, type AsrModelKey, type FromWorker, defaultAsrLanguage, modelOf, packOf } from './models';

export interface AsrStatus {
  device?: AsrDevice;
  cpu?: boolean; // 준비된 모델이 CPU 로만 불러온 것인지
  loading?: { model: AsrModelKey; progress: number; loaded: number; total: number };
  ready?: AsrModelKey;
  pack?: string; // 준비된 언어팩 (언어마다 파일이 다른 모델만)
  temporary?: boolean;
  error?: string;
}

let worker: Worker | null = null;
let status: AsrStatus = {};
const listeners = new Set<(s: AsrStatus) => void>();
const waiting = new Map<number, { resolve: (r: { text: string; ms: number }) => void; reject: (e: Error) => void }>();
const partialHandlers = new Map<number, (text: string) => void>();
let nextId = 1;
let nextStreamId = 1;

function setStatus(patch: Partial<AsrStatus>) {
  status = { ...status, ...patch };
  for (const l of listeners) l(status);
}

function getWorker(): Worker {
  if (worker) return worker;
  worker = new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' });
  worker.onerror = (e) => {
    const error = new Error(e.message || '음성 워커가 종료됨');
    worker?.terminate();
    worker = null;
    for (const pending of waiting.values()) pending.reject(error);
    waiting.clear();
    partialHandlers.clear();
    setStatus({ ready: undefined, loading: undefined, error: error.message });
  };
  worker.onmessage = (e: MessageEvent<FromWorker>) => {
    const m = e.data;
    switch (m.type) {
      case 'device':
        setStatus({ device: m.device, ready: undefined, error: undefined });
        break;
      case 'progress':
        setStatus({ loading: { model: m.model, progress: m.progress, loaded: m.loaded, total: m.total }, error: undefined });
        break;
      case 'ready':
        setStatus({ ready: m.model, device: m.device, cpu: m.cpu, pack: m.pack, loading: undefined, temporary: m.temporary, error: undefined });
        break;
      case 'partial':
        partialHandlers.get(m.streamId)?.(m.text);
        break;
      case 'result':
        waiting.get(m.id)?.resolve({ text: m.text, ms: m.ms });
        waiting.delete(m.id);
        break;
      case 'error':
        if (m.id !== undefined) {
          waiting.get(m.id)?.reject(new Error(m.message));
          waiting.delete(m.id);
        }
        setStatus({ error: m.message, loading: undefined });
        break;
    }
  };
  return worker;
}

export function subscribeAsr(fn: (s: AsrStatus) => void): () => void {
  listeners.add(fn);
  fn(status);
  return () => listeners.delete(fn);
}

// cpu 를 안 주면 저장된 설정("CPU 로만")을 따름
export function isAsrReady(model: AsrModelKey, language: string, cpu = loadAsrSettings().cpuOnly, s = status): boolean {
  return s.ready === model && (!modelOf(model).dtype || s.cpu === cpu) && (s.pack ?? '') === packOf(model, language);
}

export function preloadAsr(model: AsrModelKey, language: string, cpu = loadAsrSettings().cpuOnly) {
  if (isAsrReady(model, language, cpu)) return;
  getWorker().postMessage({ type: 'load', model, language, cpu });
}

export interface AsrStream {
  push: (audio: Float32Array) => void;
  finish: (tail?: Float32Array) => Promise<{ text: string; ms: number }>;
  reset: () => void;
}

// 단일 패스 실시간 스트리밍 모델(Nemotron 등)용 스트림 세션
export function openAsrStream(
  model: AsrModelKey,
  language: string,
  cpu: boolean,
  onPartial: (text: string) => void,
): AsrStream {
  const streamId = nextStreamId++;
  let closed = false;
  partialHandlers.set(streamId, onPartial);
  getWorker().postMessage({ type: 'stream-start', streamId, model, language, cpu });
  return {
    push(audio: Float32Array) {
      if (closed || !audio.length) return;
      getWorker().postMessage({ type: 'stream-chunk', streamId, audio }, [audio.buffer]);
    },
    finish(tail?: Float32Array) {
      if (closed) return Promise.resolve({ text: '', ms: 0 });
      closed = true;
      partialHandlers.delete(streamId);
      const id = nextId++;
      return new Promise((resolve, reject) => {
        waiting.set(id, { resolve, reject });
        const transfer: Transferable[] = tail?.length ? [tail.buffer] : [];
        getWorker().postMessage({ type: 'stream-finish', id, streamId, model, language, cpu, audio: tail }, transfer);
      });
    },
    reset() {
      if (closed) return;
      closed = true;
      partialHandlers.delete(streamId);
      if (worker) worker.postMessage({ type: 'stream-reset', streamId });
    },
  };
}

export function transcribe(
  audio: Float32Array,
  model: AsrModelKey,
  language: string,
  cpu = loadAsrSettings().cpuOnly,
): Promise<{ text: string; ms: number }> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    waiting.set(id, { resolve, reject });
    getWorker().postMessage({ type: 'transcribe', id, model, audio, language, cpu }, [audio.buffer]);
  });
}

// 마이크는 보안 컨텍스트(https, localhost/127.0.0.1)에서만 열림
export const micSupported = () => !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';

export interface Recording {
  stop: () => Promise<Float32Array>; // 16kHz 모노
  cancel: () => void;
}

export async function startRecording(): Promise<Recording> {
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  const release = () => stream.getTracks().forEach((t) => t.stop());
  const chunks: Blob[] = [];
  let rec: MediaRecorder;
  let stopped: Promise<void>;
  try {
    rec = new MediaRecorder(stream);
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    stopped = new Promise<void>((r) => (rec.onstop = () => r()));
    rec.start();
  } catch (e) {
    release();
    throw e;
  }
  return {
    async stop() {
      if (rec.state !== 'inactive') rec.stop();
      await stopped;
      release();
      const buf = await new Blob(chunks, { type: rec.mimeType }).arrayBuffer();
      // 16kHz 로 디코딩하면 브라우저가 알아서 리샘플링함 (Whisper 입력 형식)
      const ctx = new AudioContext({ sampleRate: 16_000 });
      try {
        const audio = await ctx.decodeAudioData(buf);
        return new Float32Array(audio.getChannelData(0));
      } finally {
        void ctx.close();
      }
    },
    cancel() {
      if (rec.state !== 'inactive') rec.stop();
      release();
    },
  };
}

// 이 브라우저에만 기억하는 설정 (세션과 상관없음)
export interface AsrSettings {
  model: AsrModelKey;
  language: string;
  autoSend: boolean;
  cpuOnly: boolean; // GPU(WebGPU) 를 안 쓰고 CPU(WASM) 로만. GPU 가 다른 일로 꽉 찼을 때
}

const KEY = 'cardinal.asr';
export function loadAsrSettings(model: AsrModelKey = 'turbo'): AsrSettings {
  const language = defaultAsrLanguage();
  const defaults: AsrSettings = { model: language === 'russian' && model === 'nano' ? 'turbo' : model, language, autoSend: false, cpuOnly: false };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
  } catch {
    return defaults;
  }
}

export function saveAsrSettings(s: AsrSettings) {
  try {
    localStorage.setItem(KEY, JSON.stringify(s));
  } catch {
    // 저장 안 돼도 이번엔 씀
  }
}
