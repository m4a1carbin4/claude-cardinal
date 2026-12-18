// NVIDIA Nemotron 3.5 ASR Streaming 0.6B 용 순수 음향 전처리(NeMo 128-bin Slaney Log-Mel) 및 프롬프트·텍스트 유틸.
import FFT from 'fft.js';

export const NEMOTRON_SAMPLE_RATE = 16000;
export const NEMOTRON_MEL_BINS = 128;
export const NEMOTRON_WINDOW_FRAMES = 65; // pre_encode_cache(9) + chunk_shift(56)
export const NEMOTRON_CHUNK_SHIFT = 56;   // 56 × 10ms = 560ms
export const NEMOTRON_PRE_CACHE = 9;

const FFT_SIZE = 512;
const WIN_LENGTH = 400;
const HOP_LENGTH = 160;
const HALF_FFT = FFT_SIZE / 2; // 256 (PyTorch/NeMo stft center=True 패딩)
const PREEMPH = 0.97;
const LOG_GUARD = 2 ** -24;
const FLUSH_SILENCE = Math.round(0.6 * NEMOTRON_SAMPLE_RATE) + HALF_FFT;

// languages.json (128 슬롯 프롬프트 사전) → Cardinal 언어 ID 매핑
export const NEMOTRON_PROMPT: Record<string, number> = {
  '': 101,        // auto
  korean: 14,     // ko-KR
  english: 0,     // en-US
  japanese: 10,   // ja-JP
  chinese: 4,     // zh-CN
  spanish: 3,     // es-US
  french: 8,      // fr-FR
  german: 9,      // de-DE
  russian: 11,    // ru-RU
  vietnamese: 33, // vi-VN
  arabic: 7,      // ar-AR
  greek: 21,      // el-GR
  italian: 15,    // it-IT
  dutch: 16,      // nl-NL
  polish: 17,     // pl-PL
  portuguese: 12, // pt-BR
};

export function nemotronPromptId(language: string): number {
  return NEMOTRON_PROMPT[language] ?? NEMOTRON_PROMPT[''];
}

// 모델이 문장 끝에 출력하는 언어 태그(<ko-KR>, <en-US> 등) 및 특수 토큰 정리
export function cleanNemotronText(raw: string): string {
  return raw
    .replaceAll('▁', ' ')
    .replace(/<[a-z]{2,3}(?:-[A-Z]{2})?>|<\|[^|]+\|>|<(?:blk|pad|unk)>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const F_SP = 200 / 3;
const MIN_LOG_HZ = 1000;
const MIN_LOG_MEL = MIN_LOG_HZ / F_SP;
const LOG_STEP = Math.log(6.4) / 27;

function hzToMelSlaney(f: number): number {
  return f >= MIN_LOG_HZ ? MIN_LOG_MEL + Math.log(f / MIN_LOG_HZ) / LOG_STEP : f / F_SP;
}

function melToHzSlaney(m: number): number {
  return m >= MIN_LOG_MEL ? MIN_LOG_HZ * Math.exp(LOG_STEP * (m - MIN_LOG_MEL)) : m * F_SP;
}

const MEL_FILTERS: Array<Array<[number, number]>> = (() => {
  const nBins = HALF_FFT + 1;
  const lo = hzToMelSlaney(0);
  const hi = hzToMelSlaney(NEMOTRON_SAMPLE_RATE / 2);
  const hzPts = Float64Array.from({ length: NEMOTRON_MEL_BINS + 2 }, (_, i) =>
    melToHzSlaney(lo + ((hi - lo) * i) / (NEMOTRON_MEL_BINS + 1)),
  );
  const out: Array<Array<[number, number]>> = [];
  for (let m = 0; m < NEMOTRON_MEL_BINS; m++) {
    const f0 = hzPts[m];
    const f1 = hzPts[m + 1];
    const f2 = hzPts[m + 2];
    const enorm = 2 / (f2 - f0);
    const weights: Array<[number, number]> = [];
    for (let k = 0; k < nBins; k++) {
      const freq = (k * NEMOTRON_SAMPLE_RATE) / FFT_SIZE;
      const lower = (freq - f0) / (f1 - f0);
      const upper = (f2 - freq) / (f2 - f1);
      const w = Math.min(lower, upper);
      if (w > 0) weights.push([k, w * enorm]);
    }
    out.push(weights);
  }
  return out;
})();

const HANN_WIN = (() => {
  const w = new Float32Array(FFT_SIZE);
  const pad = (FFT_SIZE - WIN_LENGTH) / 2;
  for (let i = 0; i < WIN_LENGTH; i++) {
    w[pad + i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / WIN_LENGTH);
  }
  return w;
})();

export class NemotronMel {
  private fft = new FFT(FFT_SIZE);
  private windowed = new Float32Array(FFT_SIZE);
  private spectrum = new Float32Array(FFT_SIZE * 2);
  private power = new Float32Array(HALF_FFT + 1);
  private pcm: Float32Array = new Float32Array(HALF_FFT);
  private lastRaw = 0;
  private started = false;
  private frames: Float32Array[] = Array.from({ length: NEMOTRON_PRE_CACHE }, () => new Float32Array(NEMOTRON_MEL_BINS));

  push(samples: Float32Array): void {
    if (!samples.length) return;
    const pre = new Float32Array(samples.length);
    if (!this.started) {
      pre[0] = samples[0];
      this.started = true;
    } else {
      pre[0] = samples[0] - PREEMPH * this.lastRaw;
    }
    for (let i = 1; i < samples.length; i++) {
      pre[i] = samples[i] - PREEMPH * samples[i - 1];
    }
    this.lastRaw = samples[samples.length - 1];

    const merged = new Float32Array(this.pcm.length + pre.length);
    merged.set(this.pcm);
    merged.set(pre, this.pcm.length);

    let pos = 0;
    while (pos + FFT_SIZE <= merged.length) {
      for (let i = 0; i < FFT_SIZE; i++) {
        this.windowed[i] = merged[pos + i] * HANN_WIN[i];
      }
      this.fft.realTransform(this.spectrum, this.windowed);
      for (let k = 0; k <= HALF_FFT; k++) {
        const re = this.spectrum[2 * k];
        const im = this.spectrum[2 * k + 1];
        this.power[k] = re * re + im * im;
      }
      const mel = new Float32Array(NEMOTRON_MEL_BINS);
      for (let m = 0; m < NEMOTRON_MEL_BINS; m++) {
        let e = 0;
        for (const [k, w] of MEL_FILTERS[m]) e += this.power[k] * w;
        mel[m] = Math.log(e + LOG_GUARD);
      }
      this.frames.push(mel);
      pos += HOP_LENGTH;
    }
    this.pcm = pos ? merged.slice(pos) : merged;
  }

  takeChunk(): Float32Array | null {
    if (this.frames.length < NEMOTRON_WINDOW_FRAMES) return null;
    const sig = new Float32Array(NEMOTRON_MEL_BINS * NEMOTRON_WINDOW_FRAMES);
    for (let t = 0; t < NEMOTRON_WINDOW_FRAMES; t++) {
      const f = this.frames[t];
      for (let m = 0; m < NEMOTRON_MEL_BINS; m++) {
        sig[m * NEMOTRON_WINDOW_FRAMES + t] = f[m];
      }
    }
    this.frames.splice(0, NEMOTRON_CHUNK_SHIFT);
    return sig;
  }

  flush(): Float32Array[] {
    this.push(new Float32Array(FLUSH_SILENCE));
    const chunks: Float32Array[] = [];
    for (;;) {
      const c = this.takeChunk();
      if (!c) break;
      chunks.push(c);
    }
    if (this.frames.length > NEMOTRON_PRE_CACHE) {
      const sig = new Float32Array(NEMOTRON_MEL_BINS * NEMOTRON_WINDOW_FRAMES);
      const count = Math.min(this.frames.length, NEMOTRON_WINDOW_FRAMES);
      for (let t = 0; t < count; t++) {
        const f = this.frames[t];
        for (let m = 0; m < NEMOTRON_MEL_BINS; m++) {
          sig[m * NEMOTRON_WINDOW_FRAMES + t] = f[m];
        }
      }
      this.frames = [];
      chunks.push(sig);
    }
    return chunks;
  }
}
