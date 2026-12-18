// 스테이지 마이크 수집기. 스피커로 출력하지 않고 16kHz 모노 32ms 단위로 넘긴다.
class Capture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.acc = this.sum = this.n = 0;
    this.mic = new Float32Array(512);
    this.epoch = 0;
    this.port.onmessage = ({ data }) => {
      if (data.close) {
        this.closed = true;
        return;
      }
      this.paused = data.paused;
      this.epoch = data.epoch;
      this.acc = this.sum = this.n = 0;
    };
  }

  process(inputs) {
    if (this.closed) return false;
    const mic = inputs[0]?.[0];
    if (this.paused || !mic) return true;
    for (let i = 0; i < mic.length; i++) {
      let rest = 1;
      // 44.1kHz 등 정수배가 아닌 경우에도 구간 경계에 걸친 샘플은 비율대로 나눈다.
      while (rest > 0) {
        const weight = Math.min(rest, this.ratio - this.acc);
        this.sum += mic[i] * weight;
        this.acc += weight;
        rest -= weight;
        if (this.acc >= this.ratio) {
          this.mic[this.n++] = this.sum / this.ratio;
          this.acc = this.sum = 0;
          if (this.n === 512) {
            this.port.postMessage({ mic: this.mic, epoch: this.epoch }, [this.mic.buffer]);
            this.mic = new Float32Array(512);
            this.n = 0;
          }
        }
      }
    }
    return true;
  }
}

registerProcessor('cardinal-cap', Capture);
