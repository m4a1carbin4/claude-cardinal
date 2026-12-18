// 16kHz/512 샘플. 작은 유성음은 VAD가 첫 단어 뒤에야 반응하기도 한다.
// 약 64~500Hz의 주기성이 있는 구간만 감지 입력을 보정하고, 원본 PCM은 보존한다.
function periodic(x: Float32Array) {
  const half = x.length / 2;
  for (let lag = 32; lag <= 250; lag += 2) {
    let energy = 0;
    let cross = 0;
    for (let i = half; i < x.length; i += 2) {
      const a = x[i];
      const b = x[i - lag];
      energy += a * a + b * b;
      cross += a * b;
    }
    if (2 * cross > 0.55 * energy) return true;
  }
  return false;
}

export class DetectorLevel {
  private peak = 0;
  private hold = 0;
  canStart = false;

  prepare(x: Float32Array) {
    let energy = 0;
    let difference = 0;
    let peak = this.peak * 0.91;
    for (let i = 0; i < x.length; i++) {
      peak = Math.max(peak, Math.abs(x[i]));
      energy += x[i] * x[i];
      if (i) difference += (x[i] - x[i - 1]) ** 2;
    }
    this.peak = peak;
    // 백색소음처럼 이웃 샘플의 차분 에너지가 큰 프레임만으로 마디를 시작하지 않는다.
    // 첫 자음은 앞부분 버퍼에 남기고, 마디 안의 무성음은 그대로 쓴다.
    this.canStart = difference < 1.25 * energy;
    // 무음과 고주파 잡음은 건너뛴다. 약 0.25초 동안은 뒤따르는 무성음도 같은 크기로 유지한다.
    if (peak < 0.1 && energy > x.length * 0.0004 ** 2 && difference < energy && periodic(x)) this.hold = 8;
    if (!this.hold) return x;
    this.hold--;
    const gain = Math.min(8, 0.1 / peak);
    return gain > 1 ? x.map((v) => v * gain) : x;
  }
}
