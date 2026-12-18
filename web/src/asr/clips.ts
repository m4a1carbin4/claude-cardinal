// 긴 버튼 녹음은 한 번에 모델에 올리지 않는다. 각 35초의 끝쪽 5초에서
// 100ms 단위로 가장 조용한 구간을 찾아 자르고, 마지막 조각은 0.5초 이상 남긴다.
const RATE = 16_000;
const WINDOW = RATE / 10;
const LIMIT = RATE * 35;

export function* clips(audio: Float32Array) {
  let start = 0;
  while (audio.length - start > LIMIT) {
    const end = Math.min(start + LIMIT, audio.length - RATE / 2);
    let cut = end;
    let min = Infinity;
    for (let i = end - WINDOW; i >= start + RATE * 30; i -= WINDOW) {
      let energy = 0;
      for (let j = i; j < i + WINDOW; j++) energy += audio[j] * audio[j];
      if (energy < min) {
        min = energy;
        cut = i + WINDOW / 2;
      }
    }
    yield audio.subarray(start, cut);
    start = cut;
  }
  if (start < audio.length) yield audio.subarray(start);
}
