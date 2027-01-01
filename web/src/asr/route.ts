// 소리 길: 마이크와 음성 출력이 같은 블루투스 기기를 '통화'(HFP/SCO)와 '미디어'(A2DP) 중 무엇으로 쓰게 할지 정한다.
//
// 브라우저는 마이크가 열려 있는 동안 출력을 통화로 돌린다.
//  Android Chrome  에코 제거 등을 켠 마이크가 하나라도 열려 있으면 통화 모드. 출력의 용도(통화·미디어)는 출력을 만들 때 정해지고,
//                  닫은 출력도 설정이 같으면 5초간 다시 쓴다. 그래서 마이크를 닫는 것만으로는 부족하고, 마이크가 닫혀 있을 때만
//                  켜는 재생 전용 AudioContext 가 따로 필요하다 (latencyHint 를 달리해 수집용과 출력이 섞이지 않게 함).
//  iOS Safari      수음하면 play-and-record. navigator.audioSession.type 으로 직접 정할 수 있다 (16.4+).
// track.enabled = false 로는 마이크가 닫히지 않는다.

export type OutputMode = 'auto' | 'media' | 'call';
export interface OutputSettings {
  mode: OutputMode;
  boost: number; // 1 = 그대로
  cue: boolean; // 말이 전송되면 확인음 (stage-page/cue.ts)
}

type SessionType = 'auto' | 'playback' | 'play-and-record';

const KEY = 'cardinal.stage.output';
export const BOOSTS = [1, 1.5, 2, 3];
// 마이크를 닫은 뒤 통화 → 미디어로 바뀔 시간. 대개 음성을 만드는 동안 같이 지나간다.
export const SETTLE_MS = 500;
// 블루투스 미디어 연결은 소리가 나와야 깨어나서 첫 음절이 잘릴 수 있다. 재생을 켜고 이만큼은 무음을 먼저 흘린다.
// 음성을 만드는 동안에도 무음이 나가므로 생성이 이보다 오래 걸리면 더 늦어지지 않는다.
export const LEAD_S = 0.3;
// 다른 곳에서 마이크를 놓지 않아도(권한 창, 목소리 녹음) 말은 한다.
const WAIT_MS = 3000;

function load(): OutputSettings {
  const settings: OutputSettings = { mode: 'auto', boost: 1, cue: true };
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? '{}');
    if (saved.mode === 'media' || saved.mode === 'call') settings.mode = saved.mode;
    if (BOOSTS.includes(saved.boost)) settings.boost = saved.boost;
    if (saved.cue === false) settings.cue = false;
  } catch {
    // 기본값
  }
  return settings;
}

let settings = load();
export const outputSettings = () => settings;
export function setOutputSettings(patch: Partial<OutputSettings>) {
  settings = { ...settings, ...patch };
  try {
    localStorage.setItem(KEY, JSON.stringify(settings));
  } catch {
    // 저장 안 돼도 이번엔 씀
  }
  if (!mediaFirst() && !playing) setSession('auto');
}

// iPadOS 는 Mac 으로 나와서 터치 여부로 가린다.
const isMobile = () =>
  /Android|iPhone|iPad|iPod/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

/** 말하는 동안 마이크를 닫고 미디어로 낼지 */
export const mediaFirst = () => settings.mode === 'media' || (settings.mode === 'auto' && isMobile());

// 값을 바꾼 적이 없으면 손대지 않는다 (기존 방식에서는 브라우저가 알아서 하던 그대로).
let session: SessionType = 'auto';
function setSession(type: SessionType) {
  if (session === type) return;
  session = type;
  const target = (navigator as Navigator & { audioSession?: { type: string } }).audioSession;
  if (!target) return;
  try {
    target.type = type;
  } catch {
    // 지원 안 하는 값
  }
}

// ---- 안드로이드 앱 (mobile/) ----

// 앱은 마이크를 열기 전에 차·이어폰을 통화로 붙이고, 다 닫으면 뗀다. 브라우저에는 없어서 바로 지나간다.
interface CallPort {
  postMessage(message: 'open' | 'close'): void;
  onmessage: ((e: { data: string }) => void) | null;
}
const callPort = () => (globalThis as { CardinalAudio?: CallPort }).CardinalAudio;
// 앱은 2.5초 안에 답한다. 답이 없어도 듣기는 한다.
const CALL_WAIT_MS = 4000;
let call: Promise<void> | undefined;
let connecting = false;
const callSubs = new Set<() => void>();
function setConnecting(on: boolean) {
  if (connecting === on) return;
  connecting = on;
  callSubs.forEach((f) => f());
}
/** 차·이어폰을 붙이느라 아직 못 듣는 중. 이때 한 말은 빠지므로 화면에 알린다. */
export const callConnecting = () => connecting;
export function subscribeCall(f: () => void) {
  callSubs.add(f);
  return () => void callSubs.delete(f);
}

function enterCall() {
  const port = callPort();
  if (!port) return;
  return (call ??= new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      clearTimeout(slow);
      setConnecting(false);
      resolve();
    };
    const timer = setTimeout(done, CALL_WAIT_MS);
    // 블루투스가 없으면 바로 답이 와서 표시하지 않는다
    const slow = setTimeout(() => setConnecting(true), 150);
    port.onmessage = (e) => {
      if (e.data === 'ready') done();
    };
    port.postMessage('open');
  }));
}

function leaveCall() {
  if (!call) return;
  call = undefined;
  callPort()?.postMessage('close');
}

// ---- 마이크 ----

let mics = 0; // 열려 있거나 여는 중
let closedAt = -Infinity;
const idleSubs = new Set<() => void>();
const opened = new WeakSet<MediaStream>();

function dropMic() {
  closedAt = performance.now();
  if (--mics) return;
  leaveCall();
  if (!playing) setSession('auto');
  idleSubs.forEach((f) => f());
}

export async function openMic(audio: MediaTrackConstraints): Promise<MediaStream> {
  mics++;
  try {
    if (mediaFirst()) {
      // 'playback' 인 채로는 마이크가 안 열린다. 재생용 출력도 통화 모드로 다시 만들어지지 않게 먼저 끈다.
      setSession('play-and-record');
      if (!playing) await player?.suspend().catch(() => {});
    }
    await enterCall();
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    opened.add(stream);
    return stream;
  } catch (e) {
    dropMic();
    throw e;
  }
}

/** openMic 으로 연 마이크를 놓는다. 여러 번 불러도 된다. */
export function closeMic(stream: MediaStream) {
  for (const track of stream.getTracks()) track.stop();
  if (opened.delete(stream)) dropMic();
}

async function settled() {
  const left = closedAt + SETTLE_MS - performance.now();
  if (left > 0) await new Promise((resolve) => setTimeout(resolve, left));
}

async function micClosed() {
  if (mics) {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        idleSubs.delete(done);
        resolve();
      };
      const timer = setTimeout(done, WAIT_MS);
      idleSubs.add(done);
    });
  }
  await settled();
}

// ---- 재생 ----

let player: AudioContext | undefined;
let audibleFrom: number | undefined; // 이번 답변에서 앞 무음이 끝나는 시각
let playing = false; // 답변 재생 중
let media = false; // 그 답변을 미디어로 냄

/** 미디어로 낼 때 쓰는 재생 전용 AudioContext */
export const mediaContext = () => (player ??= new AudioContext({ latencyHint: 'playback' }));

/** 답변 재생 시작. 끝날 때까지 같은 길을 쓰고(도중에 설정을 바꿔도), 미디어로 낼지 돌려준다. */
export function beginPlayback() {
  if (!playing) media = mediaFirst();
  playing = true;
  return media;
}
export const playingMedia = () => playing && media;

/** 미디어로 낼 준비: 마이크가 닫히기를 기다렸다가 바꾼다. 우리 AudioContext 를 안 거치는 <video>·<audio> 도 이것만 기다리면 된다. */
export async function mediaReady() {
  await micClosed();
  if (playingMedia() && !mics) setSession('playback'); // 다른 녹음이 아직 쓰는 중이면 끊지 않는다
}

/** 소리를 내기 직전: 마이크가 닫히기를 기다렸다가 미디어로 바꾼다. 소리를 시작해도 되는 시각(재생 컨텍스트 기준)을 돌려준다. */
export async function startMedia() {
  await mediaReady();
  if (!playingMedia()) return 0; // 기다리는 사이 중단됨
  const ctx = mediaContext();
  await ctx.resume();
  return (audibleFrom ??= ctx.currentTime + LEAD_S);
}

/** 답변 재생이 다 끝남. 마이크를 다시 열기 전에 부른다. */
export function endPlayback() {
  playing = media = false;
  audibleFrom = undefined;
  void player?.suspend().catch(() => {});
  if (!mics) setSession('auto');
}

/** 소리 크기 보정: 키운 만큼 큰 소리가 깨지지 않게 리미터를 거친다. 1배면 그대로. */
export function outlet(ctx: AudioContext): AudioNode {
  const { boost } = settings;
  if (boost === 1) return ctx.destination;
  const gain = ctx.createGain();
  gain.gain.value = boost;
  const limiter = ctx.createDynamicsCompressor();
  limiter.threshold.value = -6;
  limiter.knee.value = 0;
  limiter.ratio.value = 20;
  limiter.attack.value = 0.002;
  limiter.release.value = 0.1;
  gain.connect(limiter).connect(ctx.destination);
  return gain;
}

// ---- 확인음 ----

// 사용자 동작 전이면 resume 이 끝나지 않는다. 늦게 켜져서 엉뚱한 때 울리느니 내지 않는다.
const CUE_WAIT_MS = 400;
async function running(ctx: AudioContext) {
  if (ctx.state === 'running') return true;
  await Promise.race([ctx.resume(), new Promise((resolve) => setTimeout(resolve, CUE_WAIT_MS))]);
  return (ctx.state as AudioContextState) === 'running';
}

/**
 * 확인음을 낼 출력과 시작해도 되는 시각. 길을 새로 바꾸지 않는다.
 *  답변 재생 중       그 답변과 같은 출력
 *  마이크가 열려 있음    수음에 쓰는 공용 출력. 이미 돌고 있는 길이라 바로 난다 (블루투스면 통화 그대로).
 *                미디어로 내려면 마이크를 닫아야 해서 1초 가까이 못 듣고 답변 때 또 오간다.
 *  마이크가 닫혀 있음    답변과 같은 길. 미디어 우선이면 재생 전용 출력 + 앞 무음
 */
export async function cueOutput(shared: () => AudioContext): Promise<{ ctx: AudioContext; at: number } | undefined> {
  if (playingMedia()) {
    const at = await startMedia();
    return at ? { ctx: mediaContext(), at } : undefined;
  }
  if (mics || playing || !mediaFirst()) {
    const ctx = shared();
    return (await running(ctx)) ? { ctx, at: ctx.currentTime } : undefined;
  }
  await settled();
  if (mics || playing) return cueOutput(shared); // 기다리는 사이 길이 바뀜
  const ctx = mediaContext();
  return (await running(ctx)) ? { ctx, at: ctx.currentTime + LEAD_S } : undefined;
}

/** 확인음이 끝남. 답변이 쓰는 중이 아니면 재생 전용 출력을 다시 재운다. */
export function releaseCue() {
  if (!playing) void player?.suspend().catch(() => {});
}

/** 첫 터치·키 입력 때 재생 잠금을 풀어 둔다 (iOS 는 사용자 동작 밖에서 처음 켜는 것을 막음). */
export function unlockMedia() {
  const events = ['click', 'touchend', 'keydown'] as const;
  const unlock = () => {
    if (!mediaFirst() || mics) return;
    const ctx = mediaContext();
    void ctx.resume().then(() => events.forEach((e) => window.removeEventListener(e, unlock, true)), () => {});
  };
  events.forEach((e) => window.addEventListener(e, unlock, true));
}
