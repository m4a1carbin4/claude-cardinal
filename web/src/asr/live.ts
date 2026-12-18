import { FRAME } from './endpoint';
import type { LiveModel, LiveRequest, LiveResponse } from './live.worker';

export type LiveStatus = Extract<LiveResponse, { type: 'status' }>;
export type StreamLanguage = 'ko' | 'en';
export const streamFor = (language: string): StreamLanguage | undefined =>
  language === 'korean' ? 'ko' : language === 'english' ? 'en' : undefined;

export function concat(frames: Float32Array[]) {
  const out = new Float32Array(frames.length * FRAME);
  for (let i = 0; i < frames.length; i++) out.set(frames[i], i * FRAME);
  return out;
}

interface LiveHooks {
  onPartial: (text: string, seq: number, eou: boolean) => void;
  onTurn: (seq: number, probability: number) => void;
}

const CHUNK = 5; // 5 × 32ms = 160ms
const MAX_PENDING = 3;

export class LiveInput {
  failed = false;
  private hooks?: LiveHooks;
  private worker = new Worker(new URL('./live.worker.ts', import.meta.url), { type: 'module' });
  private ready = new Set<LiveModel>();
  private id = 0;
  private sent = 0;
  private pending = 0;

  constructor(private stream: StreamLanguage | undefined, turn: boolean, onStatus: (s: LiveStatus) => void) {
    this.worker.onerror = (e) => {
      this.failed = true;
      this.close();
      const error = e.message || '인식 워커가 종료됨';
      if (turn) onStatus({ type: 'status', model: 'turn', progress: 0, error });
      if (stream) onStatus({ type: 'status', model: stream, progress: 0, error });
    };
    this.worker.onmessage = (e: MessageEvent<LiveResponse>) => {
      const m = e.data;
      if (m.type === 'status') {
        if (m.progress === 100) this.ready.add(m.model);
        else this.ready.delete(m.model);
        if (m.error) this.failed = true;
        onStatus(m);
      } else if (m.id === this.id && this.hooks) {
        if (m.type === 'turn') this.hooks.onTurn(m.seq, m.probability);
        else {
          this.pending--;
          if (m.text || m.eou) this.hooks.onPartial(m.text, m.seq, m.eou);
        }
      }
    };
    this.worker.postMessage({ type: 'init', stream, turn } satisfies LiveRequest);
  }

  // 미리 받은 모델과 마이크의 수명을 분리한다. 트랙이 닫히면 이전 마디의 입력을 버린다.
  attach(hooks?: LiveHooks) {
    this.reset();
    this.hooks = hooks;
  }

  reset() {
    if (this.sent) this.worker.postMessage({ type: 'reset' } satisfies LiveRequest);
    this.id++; // 직전 마디에서 늦게 도착한 부분 결과·말끝 판정 무효화
    this.sent = this.pending = 0;
  }

  push(frames: Float32Array[]) {
    if (!this.stream || !this.ready.has(this.stream)) return;
    // 모델 준비가 늦었거나 기기가 느릴 때는 쌓인 과거를 재생하지 않고 최근 구간에서 재시작.
    if (frames.length - this.sent > 64) {
      this.reset();
      this.sent = frames.length - 15;
    }
    while (frames.length >= this.sent + CHUNK && this.pending < MAX_PENDING) {
      const audio = concat(frames.slice(this.sent, this.sent + CHUNK));
      this.sent += CHUNK;
      this.pending++;
      this.worker.postMessage({ type: 'chunk', id: this.id, seq: this.sent, audio } satisfies LiveRequest, [audio.buffer]);
    }
  }

  probe(frames: Float32Array[]) {
    if (!this.ready.has('turn')) return;
    const audio = concat(frames.slice(-250)); // 마지막 8초
    this.worker.postMessage({ type: 'pause', id: this.id, seq: frames.length, audio } satisfies LiveRequest, [audio.buffer]);
  }

  close() {
    this.hooks = undefined;
    this.ready.clear();
    this.worker.terminate();
  }
}
