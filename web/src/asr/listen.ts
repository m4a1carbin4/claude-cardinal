// 스테이지 입력은 모든 모드에서 같은 16kHz PCM 을 사용한다. 수동 입력은 즉시 녹음하고,
// 계속 듣기는 Silero 가 처리한 프레임만 마디로 나눈다. 단일 스트리밍 모델은 발화 중 청크를 직접 넘겨
// 실시간 표시와 최종 확정을 한 번에 처리한다.
import type { AsrStream } from './client';
import captureUrl from './capture.worklet.js?url&no-inline';
import { Endpoint, FRAME, FRAME_MS, PRE_ROLL, TRAILING, type VadOptions } from './endpoint';
import { concat, type LiveInput } from './live';
import { closeMic, openMic } from './route';
import type { CapturedFrame, VadResponse } from './vad.worker';

export const listenSupported = () => !!navigator.mediaDevices?.getUserMedia && typeof AudioWorkletNode !== 'undefined';

// Nemotron 560ms 스트리밍: 18 × 32ms = 576ms(9,216샘플) 단위로 넘기면 첫 청크부터 정확히 1스텝씩 실행된다.
const DIRECT_CHUNK_FRAMES = 18;

export interface DirectStreamFactory {
  isReady: () => boolean;
  chunkFrames?: number; // 한 번에 넘길 32ms 프레임 수 (모델의 스트리밍 단위)
  start: (onPartial: (text: string) => void) => AsrStream;
}

export interface UtterancePayload {
  audio: Float32Array;
  samples: number;
  stream?: AsrStream;
}

interface ListenerOptions {
  ctx: AudioContext;
  signal: AbortSignal;
  prepareLive: () => LiveInput | undefined;
  directStream?: DirectStreamFactory;
  vad?: VadOptions;
  smart: boolean;
  hold: () => boolean; // 지금은 마이크를 열지 않음 (미디어로 재생 중)
}

export interface ListenerHooks {
  onLevel: (level: number) => void;
  onSpeech: (speaking: boolean) => void;
  onUtterance: (payload: UtterancePayload) => void;
  onPartial: (text: string) => void;
  onReady: () => void;
  onMic: (open: boolean) => void; // 재생 때문에 닫았던 마이크를 다시 여는 중 / 다 엶
  onError: (message: string) => void;
  onLimit: () => void;
}

const modules = new WeakMap<AudioContext, Promise<void>>();
function install(ctx: AudioContext) {
  let load = modules.get(ctx);
  if (!load) {
    load = ctx.audioWorklet.addModule(captureUrl).catch((e) => {
      modules.delete(ctx);
      throw e;
    });
    modules.set(ctx, load);
  }
  return load;
}

function rms(audio: Float32Array) {
  let sum = 0;
  for (const v of audio) sum += v * v;
  return Math.sqrt(sum / audio.length);
}

const MIC: MediaTrackConstraints = { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true };
const REOPEN_TRIES = 4;
const REOPEN_WAIT_MS = 500;

const visible = (signal: AbortSignal) =>
  new Promise<void>((resolve) => {
    const check = () => {
      if (document.hidden && !signal.aborted) return;
      document.removeEventListener('visibilitychange', check);
      signal.removeEventListener('abort', check);
      resolve();
    };
    document.addEventListener('visibilitychange', check);
    signal.addEventListener('abort', check);
    check();
  });

export class VoiceListener {
  vad?: VadOptions;
  private detector?: Worker;
  private ready = false;
  private pending = 0;
  private live?: LiveInput;
  private directStream?: DirectStreamFactory;
  private activeStream?: AsrStream;
  private streamSent = 0;
  private endpoint = new Endpoint();
  private manual = false;
  private frames: Float32Array[] = [];
  private preroll: Float32Array[] = [];
  private closed = false;
  private paused = false;
  private gated = false; // 확인음이 울리는 동안 (stage-page/cue.ts)
  private epoch = 0;
  private stream?: MediaStream; // 미디어로 재생하는 동안은 없음
  private source?: MediaStreamAudioSourceNode;

  private constructor(
    private hooks: ListenerHooks,
    private ctx: AudioContext,
    private cap: AudioWorkletNode,
    private signal: AbortSignal,
  ) {}

  static async open(hooks: ListenerHooks, options: ListenerOptions) {
    const { ctx, signal, hold } = options;
    // 사용자 동작 중에 재생 잠금을 풀고, 권한을 기다리는 중 취소되면 뒤늦게 얻은 트랙도 닫는다.
    void ctx.resume().catch(() => {});
    let stream = hold() ? undefined : await openMic(MIC);
    const stop = () => {
      if (stream) closeMic(stream);
      stream = undefined;
    };
    signal.addEventListener('abort', stop, { once: true });
    let listener: VoiceListener | undefined;
    try {
      signal.throwIfAborted();
      await install(ctx);
      signal.throwIfAborted();
      if (hold()) stop(); // 여는 사이 재생이 시작됨
      const cap = new AudioWorkletNode(ctx, 'cardinal-cap', { numberOfOutputs: 0 });
      listener = new VoiceListener(hooks, ctx, cap, signal);
      if (stream) listener.attach(stream);
      listener.start(options);
      return listener;
    } catch (e) {
      listener?.close();
      stop();
      throw e;
    } finally {
      signal.removeEventListener('abort', stop);
    }
  }

  private start({ prepareLive, directStream, vad, smart, signal }: ListenerOptions) {
    this.vad = vad;
    this.directStream = directStream;
    signal.addEventListener('abort', () => this.close(), { once: true });
    this.cap.onprocessorerror = () => this.fail('마이크 수집 오류');
    this.cap.port.onmessage = (e: MessageEvent<CapturedFrame>) => this.capture(e.data);

    if (vad) {
      this.detector = new Worker(new URL('./vad.worker.ts', import.meta.url), { type: 'module' });
      this.detector.onerror = (e) => this.fail(e.message || '음성 감지 워커 오류');
      this.detector.onmessage = (e: MessageEvent<VadResponse>) => {
        if (this.closed) return;
        const m = e.data;
        if (m.type === 'error') this.fail(m.message);
        else if (m.type === 'ready') {
          this.ready = true;
          this.hooks.onReady();
        } else if (m.epoch === this.epoch) {
          this.pending--;
          this.detect(m.mic, m.probability, m.canStart);
        }
      };
    }

    this.live = prepareLive();
    this.live?.attach({
      onPartial: (text, seq, eou) => {
        if (eou && smart) this.endpoint.endToken(seq);
        if (text && !this.paused) this.hooks.onPartial(text);
      },
      onTurn: (seq, p) => this.endpoint.turn(seq, p),
    });
  }

  private attach(stream: MediaStream) {
    this.stream = stream;
    stream.getAudioTracks()[0].onended = () => {
      if (this.stream === stream) this.fail('마이크 연결이 끊겼습니다.');
    };
    this.source = this.ctx.createMediaStreamSource(stream);
    this.source.connect(this.cap);
  }

  private detach() {
    const { stream } = this;
    this.stream = undefined;
    this.source?.disconnect();
    this.source = undefined;
    if (stream) closeMic(stream);
  }

  // 닫았던 마이크를 다시 연다. 블루투스가 바뀌는 중이거나 화면이 꺼져 있으면 바로 안 열릴 수 있어 다시 해 본다.
  private async reopen() {
    const { epoch } = this;
    const stale = () => this.closed || this.epoch !== epoch;
    this.hooks.onMic(false);
    for (let left = REOPEN_TRIES; ; ) {
      try {
        const stream = await openMic(MIC);
        if (stale()) return closeMic(stream);
        await this.ctx.resume();
        if (stale()) return closeMic(stream);
        this.attach(stream);
        this.cap.port.postMessage({ paused: false, epoch });
        this.hooks.onMic(true);
        return;
      } catch (e) {
        if (stale()) return;
        if (document.hidden) await visible(this.signal);
        else if ((e as Error).name !== 'NotAllowedError' && --left > 0) await new Promise((resolve) => setTimeout(resolve, REOPEN_WAIT_MS));
        else return this.fail((e as Error).message);
        if (stale()) return;
      }
    }
  }

  // 재생 중에는 수음 자체를 쉰다. 직전에 워커로 보낸 프레임도 다시 듣기 시작할 때 섞지 않는다.
  // release: 마이크까지 닫는다 (미디어로 재생, route.ts). 수집용 출력도 통화로 남지 않게 같이 재운다.
  setPaused(paused: boolean, release = false) {
    if (this.closed || this.paused === paused) return;
    this.paused = paused;
    this.gated = false;
    this.epoch++;
    if (paused && release) {
      this.detach();
      void this.ctx.suspend().catch(() => {});
    }
    if (!paused && !this.stream) void this.reopen();
    else this.cap.port.postMessage({ paused, epoch: this.epoch });
    for (const track of this.stream?.getAudioTracks() ?? []) track.enabled = !paused;
    this.pending = 0;
    this.frames = [];
    this.preroll = [];
    this.endpoint = new Endpoint();
    this.resetStream();
    this.live?.reset();
    this.hooks.onLevel(0);
    this.hooks.onSpeech(false);
  }

  /** 말을 받는 중이거나 마이크를 다시 여는 중. 이때 수음을 막으면 말이 잘린다. */
  get busy() { return !this.paused && (this.manual || this.endpoint.active || !this.stream); }

  // 확인음이 다시 인식되지 않게 잠깐 수음을 버린다. 마이크와 트랙은 그대로 두어 소리 길이 바뀌지 않는다.
  // 막는 동안의 프레임은 AudioWorklet 에서 버려서, 화면이 밀려도 뒤늦게 섞이지 않는다.
  gate(on: boolean) {
    if (this.closed || this.paused || this.gated === on) return;
    this.gated = on;
    this.epoch++;
    this.cap.port.postMessage({ paused: on, epoch: this.epoch });
    if (!on) return;
    this.pending = 0;
    this.preroll = [];
    this.endpoint = new Endpoint();
    this.hooks.onLevel(0);
  }

  private resetStream() {
    this.activeStream?.reset();
    this.activeStream = undefined;
    this.streamSent = 0;
  }

  private pushDirectStream() {
    if (!this.directStream) return;
    if (!this.activeStream && this.directStream.isReady()) {
      this.activeStream = this.directStream.start((text) => {
        if (!this.closed && !this.paused && text) this.hooks.onPartial(text);
      });
    }
    if (!this.activeStream) return;
    const size = this.directStream.chunkFrames ?? DIRECT_CHUNK_FRAMES;
    while (this.frames.length >= this.streamSent + size) {
      const chunk = concat(this.frames.slice(this.streamSent, this.streamSent + size));
      this.streamSent += size;
      this.activeStream.push(chunk);
    }
  }

  private takeUtterance(endLen: number): UtterancePayload {
    const samples = endLen * FRAME;
    const stream = this.activeStream;
    const sent = this.streamSent;
    this.activeStream = undefined;
    this.streamSent = 0;
    if (stream && sent > 0) {
      const tail = endLen > sent ? concat(this.frames.slice(sent, endLen)) : new Float32Array(0);
      return { audio: tail, samples, stream };
    }
    stream?.reset();
    return { audio: concat(this.frames.slice(0, endLen)), samples };
  }

  begin() {
    this.resetStream();
    this.live?.reset();
    this.manual = true;
    this.frames = [...this.preroll];
    this.pushDirectStream();
  }

  end(): UtterancePayload {
    this.manual = false;
    this.live?.reset();
    const payload = this.takeUtterance(this.frames.length);
    this.frames = [];
    return payload;
  }

  get recording() { return this.manual; }

  private fail(message: string) {
    if (this.closed) return;
    this.close();
    this.hooks.onError(message);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    this.cap.port.postMessage({ close: true });
    this.cap.port.close();
    this.detach();
    this.detector?.terminate();
    this.resetStream();
    this.live?.attach();
    this.frames = this.preroll = [];
    // 공유 AudioContext 는 닫지 않는다. 마이크를 끈 뒤에도 TTS 는 계속 재생된다.
  }

  private capture(frame: CapturedFrame) {
    if (this.closed || this.paused || frame.epoch !== this.epoch) return;
    const { mic } = frame;
    this.hooks.onLevel(Math.min(1, Math.max(0, (20 * Math.log10(rms(mic) + 1e-9) + 60) / 50)));
    if (this.detector) {
      if (!this.ready) return;
      // 워커 정지 시 뒤늦은 전송이나 메모리 누적을 막는다. 음량 감지로 대체하지 않는다.
      if (++this.pending > 64) return this.fail('음성 감지 지연 · 계속 듣기를 다시 켜 주세요.');
      this.detector.postMessage(frame, [mic.buffer]);
    } else {
      this.remember(mic);
      if (!this.manual) return;
      this.frames.push(mic);
      this.pushDirectStream();
      this.live?.push(this.frames);
      if (this.frames.length * FRAME_MS >= 300_000) this.hooks.onLimit();
    }
  }

  private remember(mic: Float32Array) {
    this.preroll.push(mic);
    if (this.preroll.length > (this.vad ? PRE_ROLL : 10)) this.preroll.shift();
  }

  private detect(mic: Float32Array, probability: number, canStart: boolean) {
    this.remember(mic);
    const decision = this.endpoint.push(probability, rms(mic), this.vad!, this.preroll.length, canStart);
    if (decision === 'idle') return;
    if (decision === 'start') {
      this.frames = [...this.preroll];
      this.hooks.onSpeech(true);
    } else this.frames.push(mic);

    if (decision === 'finish' || decision === 'discard') {
      const trim = Math.max(0, this.endpoint.pause - TRAILING);
      if (decision === 'finish') {
        const endLen = Math.max(0, this.frames.length - trim);
        this.hooks.onUtterance(this.takeUtterance(endLen));
      } else {
        this.resetStream();
      }
      this.frames = [];
      this.preroll = [];
      this.endpoint = new Endpoint();
      this.live?.reset();
      this.hooks.onSpeech(false);
    } else {
      if (decision === 'probe') this.live?.probe(this.frames);
      this.pushDirectStream();
      this.live?.push(this.frames);
    }
  }
}
