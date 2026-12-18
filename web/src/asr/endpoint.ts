// 벽시계나 워커 응답 시간 대신 마이크 프레임을 기준으로 말머리·말끝을 판단한다.
export const FRAME_MS = 32;
export const FRAME = 512;
export const PRE_ROLL = 22; // 잡음 직후 Silero 가 늦게 확신해도 첫 음절을 보존 (704ms)
export const TRAILING = 6; // 확정 전사에 남길 끝 여백
const PROBE = 9; // 약 0.29초 쉬었을 때 한 번만 Smart Turn 에 물어본다.
const MAX_FRAMES = Math.floor(28_000 / FRAME_MS);

export interface VadOptions {
  endMs: number;
  sensitivity: number;
}

export type Decision = 'idle' | 'start' | 'continue' | 'probe' | 'discard' | 'finish';

export class Endpoint {
  private onset = 0;
  private strong = 0;
  private voiced = 0;
  private volume = 0;
  private resumed = 0;
  private prediction?: number;
  private eou = false;
  private elapsed = 0;
  pause = 0;

  get voicedMs() { return this.voiced * FRAME_MS; }
  get active() { return this.voiced > 0; }

  // seq 는 이번 마디 앞부분을 포함한 프레임 수. 말이 재개됐으면 앞선 쉼의 응답을 버린다.
  turn(seq: number, probability: number) {
    if (this.active && this.pause >= PROBE && seq === this.elapsed - this.pause + PROBE) this.prediction = probability;
  }

  endToken(seq: number) {
    if (this.active && this.pause && seq >= this.elapsed - this.pause) this.eou = true;
  }

  private waitMs(base: number) {
    // 짧은 대답/머뭇거림은 여유를 준다. 예측이 없거나 늦어도 무한 대기하지 않는다.
    const short = this.voicedMs < 900;
    if (this.eou) return Math.max(384, base * 0.55);
    if ((this.prediction ?? 0.5) < 0.35) return Math.min(2600, base + 600);
    if (short) return base + 250;
    if ((this.prediction ?? 0.5) >= 0.7) return Math.max(400, base * 0.72);
    return base;
  }

  push(probability: number, rms: number, options: VadOptions, preRoll = PRE_ROLL, canStart = true): Decision {
    const sensitivity = Math.max(0, Math.min(1, options.sensitivity));
    const high = 0.86 - 0.42 * sensitivity;
    const low = high * 0.55;
    const floor = 0.0015 - 0.0012 * sensitivity;
    const strong = probability >= high && rms >= floor;
    if (!this.active) {
      this.onset = strong && canStart ? this.onset + 1 : 0;
      if (this.onset < 3) return 'idle';
      this.voiced = this.strong = this.onset;
      this.volume = rms;
      this.elapsed = preRoll;
      return 'start';
    }

    this.elapsed++;
    // 낮은 유지 문턱으로 약한 음절도 붙이되, 침묵 중 한 프레임만 튄 소리로 타이머를 되감지 않는다.
    const speech = probability >= low && rms >= Math.max(floor * 0.5, this.volume * 0.025);
    this.resumed = speech ? this.resumed + 1 : 0;
    if (speech && (this.pause < 4 || this.resumed >= 2)) {
      this.voiced++;
      if (strong) this.strong++;
      this.volume += (rms - this.volume) / Math.min(this.voiced, 30);
      this.pause = 0;
      this.prediction = undefined;
      this.eou = false;
    } else {
      this.pause++;
    }

    const valid = this.voicedMs >= 224 && this.strong >= 5;
    if (this.elapsed >= MAX_FRAMES) return valid ? 'finish' : 'discard';
    if (this.pause === PROBE) return valid ? 'probe' : 'discard';
    const base = Math.min(2000, Math.max(400, options.endMs));
    if (!speech && this.pause * FRAME_MS >= this.waitMs(base)) return valid ? 'finish' : 'discard';
    return 'continue';
  }
}
