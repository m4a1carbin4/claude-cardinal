// 확인음: 말이 전송되면 높은 2음("띠롱"), 보내려다 못 보내면 낮은 1음. 화면을 안 봐도 결과를 알게.
//
// 길   지금 쓰는 출력을 그대로 쓴다 (route.ts cueOutput). 확인음 때문에 마이크를 여닫지 않으므로 블루투스가 통화↔미디어로 오가지 않는다.
// 순서  수음 막기 → 소리 → 울림이 가실 때까지 대기 → 수음 재개. 말하는 중이면 그 말을 자르지 않게 끝난 뒤에 낸다.
import { cueOutput, outlet, outputSettings, releaseCue } from '../asr/route.ts';

export type Cue = 'sent' | 'failed';

/** 확인음이 마이크로 다시 들어가지 않게 막는 문 (voice.tsx) */
export interface CueMic {
  busy: () => boolean; // 말을 받는 중이거나 마이크를 여는 중
  gate: (on: boolean) => void;
}

interface Tone {
  type: OscillatorType;
  hz: number;
  at: number;
  length: number;
  gain: number;
}
// 통화 음질(300~3400Hz)로 나가도 들리는 높이
export const TONES: Record<Cue, Tone[]> = {
  sent: [
    { type: 'sine', hz: 784, at: 0, length: 0.12, gain: 0.2 },
    { type: 'sine', hz: 1175, at: 0.09, length: 0.15, gain: 0.2 },
  ],
  failed: [{ type: 'triangle', hz: 330, at: 0, length: 0.2, gain: 0.22 }],
};
const ATTACK_S = 0.012;
// 수음 멈춤이 AudioWorklet 에 닿을 틈
const START_S = 0.03;
// 소리가 끝난 뒤 울림이 가실 때까지 (재생 뒤 다시 듣기와 같은 값)
export const ECHO_MS = 240;

const length = (cue: Cue) => Math.max(...TONES[cue].map((t) => t.at + t.length));
/** 기기까지 가는 시간. 블루투스는 크고, 모르는 브라우저는 0 을 준다. */
const latency = (ctx: AudioContext) => Math.min(0.5, Math.max(0.1, ctx.outputLatency || 0));

/** 소리를 예약하고, 바로 끊는 함수를 돌려준다 */
function sound(ctx: AudioContext, cue: Cue, at: number) {
  const bus = ctx.createGain();
  const out = outlet(ctx);
  bus.connect(out);
  const oscs = TONES[cue].map((tone) => {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    const from = at + tone.at;
    const to = from + tone.length;
    osc.type = tone.type;
    osc.frequency.value = tone.hz;
    // 0 에서 올렸다가 0 으로 내려 딱 소리가 없다
    gain.gain.setValueAtTime(0, from);
    gain.gain.linearRampToValueAtTime(tone.gain, from + ATTACK_S);
    gain.gain.setTargetAtTime(0, from + ATTACK_S, tone.length / 4);
    gain.gain.setValueAtTime(tone.gain * Math.exp(-(tone.length * 0.8 - ATTACK_S) / (tone.length / 4)), from + tone.length * 0.8);
    gain.gain.linearRampToValueAtTime(0, to);
    osc.connect(gain).connect(bus);
    osc.start(from);
    osc.stop(to);
    return osc;
  });
  return () => {
    for (const osc of oscs) osc.disconnect();
    bus.disconnect();
    if (out !== ctx.destination) out.disconnect();
  };
}

export class Cues {
  private pending?: Cue;
  private current?: { stop?: () => void; timer?: ReturnType<typeof setTimeout> };

  private mic: CueMic;
  private shared: () => AudioContext;

  constructor(mic: CueMic, shared: () => AudioContext) {
    this.mic = mic;
    this.shared = shared;
  }

  /** 지금 내거나, 말을 받는 중이면 flush 때 낸다. 밀린 것은 마지막 하나만. */
  play(cue: Cue) {
    if (!outputSettings().cue) return;
    this.pending = cue;
    this.flush();
  }

  /** 밀린 확인음이 있고 이제 낼 수 있으면 낸다 (말이 끝났을 때, 마이크를 닫거나 다 열었을 때) */
  flush() {
    if (!this.pending || this.current || this.mic.busy()) return;
    const cue = this.pending;
    this.pending = undefined;
    void this.start(cue).catch(() => {});
  }

  /** 울리던 확인음을 끊고 바로 다시 듣는다 (누르고 말하기 시작, 답변 재생 시작·끝). 밀린 것은 그대로 둔다. */
  cancel() {
    const { current } = this;
    if (!current) return;
    this.current = undefined;
    clearTimeout(current.timer);
    current.stop?.();
    this.mic.gate(false);
    releaseCue();
  }

  private async start(cue: Cue) {
    const run: NonNullable<Cues['current']> = (this.current = {});
    const output = await cueOutput(this.shared).catch(() => undefined);
    if (this.current !== run) {
      if (!this.current) releaseCue(); // 끊긴 뒤에 켜진 출력을 다시 재움
      return;
    }
    if (!output || this.mic.busy()) {
      // 출력을 못 켰으면 조용히 넘어가고, 기다리는 사이 말을 시작했으면 끝난 뒤로 미룬다
      this.current = undefined;
      if (output) this.pending ??= cue;
      releaseCue();
      return;
    }
    const { ctx } = output;
    this.mic.gate(true);
    const at = Math.max(output.at, ctx.currentTime + START_S);
    run.stop = sound(ctx, cue, at);
    run.timer = setTimeout(() => {
      this.cancel();
      this.flush();
    }, (at - ctx.currentTime + length(cue) + latency(ctx)) * 1000 + ECHO_MS);
  }
}
