import FFT from 'fft.js';

// Zipformer 한국어 모델의 Kaldi OnlineFbank 설정. 16kHz, 25ms 창, 10ms 간격, 80 mel.
// 45행 중 32행(320ms)씩 전진한다. 첫 프레임은 왼쪽 120샘플을 반사(snip_edges=false).
const WINDOW = 400;
const HOP = 160;
const FFT_SIZE = 512;
const BINS = 80;
const ROWS = 45;
const STEP = 32;
const LEFT = (WINDOW - HOP) / 2;

const mel = (hz: number) => Math.log1p(hz / 700);
const width = (mel(7600) - mel(20)) / (BINS + 1);
const filters = Array.from({ length: BINS }, (_, i) => {
  const center = mel(20) + (i + 1) * width;
  const weights: [number, number][] = [];
  for (let k = 0; k < FFT_SIZE / 2; k++) {
    const w = 1 - Math.abs(mel(k * 16000 / FFT_SIZE) - center) / width;
    if (w > 0) weights.push([k, w]);
  }
  return weights;
});
const povey = Float32Array.from({ length: WINDOW }, (_, i) => (0.5 - 0.5 * Math.cos(2 * Math.PI * i / (WINDOW - 1))) ** 0.85);

export class OnlineFbank {
  private fft = new FFT(FFT_SIZE);
  private windowed = new Float32Array(FFT_SIZE);
  private spectrum = new Float32Array(FFT_SIZE * 2);
  private power = new Float32Array(FFT_SIZE / 2);
  private pcm = new Float32Array(0);

  push(samples: Float32Array) {
    const offset = this.pcm.length || LEFT;
    const data = new Float32Array(offset + samples.length);
    if (this.pcm.length) data.set(this.pcm);
    else for (let i = 0; i < LEFT; i++) data[i] = samples[LEFT - 1 - i];
    data.set(samples, offset);
    this.pcm = data;
    if (data.length < (ROWS - 1) * HOP + WINDOW) return null;

    const rows = new Float32Array(ROWS * BINS);
    for (let t = 0; t < ROWS; t++) {
      const frame = data.subarray(t * HOP, t * HOP + WINDOW);
      let mean = 0;
      for (const v of frame) mean += v;
      mean /= WINDOW;
      for (let i = 0; i < WINDOW; i++) {
        const prev = frame[Math.max(0, i - 1)];
        this.windowed[i] = (frame[i] - mean - 0.97 * (prev - mean)) * povey[i];
      }
      this.fft.realTransform(this.spectrum, this.windowed);
      for (let k = 0; k < this.power.length; k++) this.power[k] = this.spectrum[2 * k] ** 2 + this.spectrum[2 * k + 1] ** 2;
      for (let j = 0; j < BINS; j++) {
        let energy = 0;
        for (const [k, w] of filters[j]) energy += this.power[k] * w;
        rows[t * BINS + j] = Math.log(Math.max(2 ** -23, energy));
      }
    }
    this.pcm = data.slice(STEP * HOP);
    return rows;
  }
}
