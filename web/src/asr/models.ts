// 브라우저 안 음성 인식 모델 목록. 워커와 화면이 같이 씀
import type { DataType } from '@huggingface/transformers';
import { tinyDownloadMB, tinyPackOf } from './tinyasr-packs.ts';

export type AsrModelKey = 'nemotron' | 'tinyasr' | 'base' | 'small' | 'turbo' | 'nano' | 'tdt';
export type AsrDevice = 'webgpu-f16' | 'webgpu' | 'wasm';

type Dtype = DataType | Record<string, DataType>;

export interface AsrModel {
  key: AsrModelKey;
  id: string;
  label: string;
  // Whisper 용 transformers.js 파일. Nemotron · Nano · TDT 는 전용 INT8 ONNX 그래프를 사용한다.
  dtype?: Record<AsrDevice, Dtype>;
  size: Record<AsrDevice, number>;
  // true 면 단일 모델이 실시간 스트리밍과 최종 확정을 한 번에 처리한다.
  streaming?: boolean;
  // 실시간 표시를 끄고 말끝에 한 번만 인식할 수도 있다.
  liveOptional?: boolean;
}

export const ASR_MODELS: AsrModel[] = [
  {
    key: 'nemotron',
    id: 'csukuangfj2/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11',
    label: 'Nemotron 3.5 Streaming 0.6B · 실시간 단일 패스',
    size: { 'webgpu-f16': 651, webgpu: 651, wasm: 651 },
    streaming: true,
  },
  {
    key: 'tinyasr',
    id: 'TelegramMessenger/TinyASR',
    label: 'TinyASR · 언어팩 약 40MB · 실시간/일반',
    size: { 'webgpu-f16': 41, webgpu: 41, wasm: 41 },
    streaming: true,
    liveOptional: true,
  },
  {
    key: 'base',
    id: 'onnx-community/whisper-base',
    label: 'Whisper base — 빠름',
    dtype: {
      'webgpu-f16': { encoder_model: 'fp16', decoder_model_merged: 'q4' },
      webgpu: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
      wasm: 'q8',
    },
    size: { 'webgpu-f16': 165, webgpu: 206, wasm: 77 },
  },
  {
    key: 'small',
    id: 'onnx-community/whisper-small',
    label: 'Whisper small — 중간',
    dtype: {
      'webgpu-f16': { encoder_model: 'fp16', decoder_model_merged: 'q4' },
      webgpu: { encoder_model: 'fp32', decoder_model_merged: 'q4' },
      wasm: 'q8',
    },
    size: { 'webgpu-f16': 410, webgpu: 586, wasm: 249 },
  },
  {
    key: 'turbo',
    id: 'onnx-community/whisper-large-v3-turbo',
    label: 'Whisper large-v3-turbo — 정확 (WebGPU 권장)',
    dtype: {
      'webgpu-f16': { encoder_model: 'q4f16', decoder_model_merged: 'q4f16' },
      webgpu: { encoder_model: 'q4', decoder_model_merged: 'q4' },
      wasm: 'q8',
    },
    size: { 'webgpu-f16': 564, webgpu: 759, wasm: 1085 },
  },
  {
    key: 'nano',
    id: 'investguy/cohere-transcribe-2.0-nano-int8-onnx',
    label: 'Cohere Transcribe 2.0 Nano · INT8',
    size: { 'webgpu-f16': 520, webgpu: 520, wasm: 520 },
  },
  {
    key: 'tdt',
    id: 'istupakov/parakeet-tdt-0.6b-v3-onnx',
    label: 'Parakeet TDT 0.6B v3 · 유럽어 전용',
    size: { 'webgpu-f16': 667, webgpu: 667, wasm: 667 },
  },
];

export const NANO_LANGUAGE: Record<string, string> = {
  korean: 'ko', english: 'en', japanese: 'ja', chinese: 'zh', spanish: 'es',
  french: 'fr', german: 'de', vietnamese: 'vi', arabic: 'ar', greek: 'el',
  italian: 'it', dutch: 'nl', polish: 'pl', portuguese: 'pt',
};

// 브라우저 언어(navigator.language) → 기존 설정에 쓰는 영어 이름
export function defaultAsrLanguage(): string {
  const code = (navigator.language || 'en').slice(0, 2).toLowerCase();
  if (code === 'ru') return 'russian';
  return Object.keys(NANO_LANGUAGE).find((key) => NANO_LANGUAGE[key] === code) ?? 'english';
}

// 모델 하나가 언어마다 다른 파일을 쓰면 그 이름, 아니면 빈 값. 언어를 바꿨을 때 다시 준비해야 하는지 가린다
export const packOf = (key: AsrModelKey, language: string): string => (key === 'tinyasr' ? tinyPackOf(language) : '');

export const downloadMB = (key: AsrModelKey, device: AsrDevice, language: string): number =>
  key === 'tinyasr' ? tinyDownloadMB(language, navigator.language || 'ko') : modelOf(key).size[device];

export const modelOf = (key: AsrModelKey) => ASR_MODELS.find((m) => m.key === key) ?? ASR_MODELS[0];

// Whisper 언어. transformers.js 는 영어 이름으로 받음.
// 비우면 자동이지만 실측으로 한국어 음성을 영어 문장으로 내놓음 (영어로 치우침) → 기본은 브라우저 언어
export const ASR_LANGUAGES: { id: string; label: string }[] = [
  { id: '', label: '자동 (불안정, 영어로 치우침)' },
  { id: 'korean', label: '한국어' },
  { id: 'english', label: 'English' },
  { id: 'japanese', label: '日本語' },
  { id: 'chinese', label: '中文' },
  { id: 'spanish', label: 'Español' },
  { id: 'french', label: 'Français' },
  { id: 'german', label: 'Deutsch' },
  { id: 'russian', label: 'Русский' },
  { id: 'vietnamese', label: 'Tiếng Việt' },
  { id: 'arabic', label: 'العربية' },
  { id: 'greek', label: 'Ελληνικά' },
  { id: 'italian', label: 'Italiano' },
  { id: 'dutch', label: 'Nederlands' },
  { id: 'polish', label: 'Polski' },
  { id: 'portuguese', label: 'Português' },
];

// 워커 ↔ 화면 메시지
export type ToWorker =
  | { type: 'load'; model: AsrModelKey; cpu: boolean; language: string }
  | { type: 'transcribe'; id: number; model: AsrModelKey; audio: Float32Array; language: string; cpu: boolean }
  | { type: 'stream-start'; streamId: number; model: AsrModelKey; language: string; cpu: boolean }
  | { type: 'stream-chunk'; streamId: number; audio: Float32Array }
  | { type: 'stream-finish'; id: number; streamId: number; model: AsrModelKey; language: string; cpu: boolean; audio?: Float32Array }
  | { type: 'stream-reset'; streamId: number };

export type FromWorker =
  | { type: 'device'; device: AsrDevice }
  | { type: 'progress'; model: AsrModelKey; progress: number; loaded: number; total: number }
  | { type: 'ready'; model: AsrModelKey; device: AsrDevice; cpu: boolean; pack: string; temporary?: boolean }
  | { type: 'partial'; streamId: number; text: string }
  | { type: 'result'; id: number; text: string; ms: number }
  | { type: 'error'; id?: number; message: string };
