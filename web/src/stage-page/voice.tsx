import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  type AsrSettings,
  type AsrStatus,
  type Recording,
  isAsrReady,
  loadAsrSettings,
  micSupported,
  openAsrStream,
  preloadAsr,
  saveAsrSettings,
  startRecording,
  subscribeAsr,
  transcribe,
} from '../asr/client';
import { type UtterancePayload, VoiceListener, listenSupported } from '../asr/listen';
import { type LiveModel } from '../asr/live.worker';
import { LiveInput, type LiveStatus, streamFor } from '../asr/live';
import { modelOf } from '../asr/models';
import { beginPlayback, callConnecting, endPlayback, playingMedia, subscribeCall } from '../asr/route';
import { audioContext } from '../stage/agent/audio';
import { AsrOptions } from '../components/MicInput';
import { appVoice } from './app';
import { Cues } from './cue';
import { stripWake } from './wake';

// 스테이지 음성 입력. 글자로 바꾸는 건 대화 탭과 같은 기기 내 최종 전사 엔진 (설정 공유), 받는 방식만 셋:
//  버튼      누르면 녹음 시작, 다시 누르면 끝 (대화 탭 MicInput 과 같음, "인식되면 바로 보내기" 따름)
//  누르는 동안  버튼이나 Space 를 누르고 있는 동안만 들음, 떼면 바로 보냄
//  계속 듣기   켜 두면 말할 때마다 알아서 끊어서 보냄.
//            호출어를 켜면 이름("아로나, …")으로 시작하는 말만 보냄 (ming-voice 의 wake word 처럼)
type Mode = 'click' | 'ptt' | 'vad';

interface VoiceSettings {
  mode: Mode;
  partial: boolean;
  tdtPartial: boolean;
  tinyLive: boolean; // TinyASR: 말하는 중에도 표시 (끄면 말끝에 한 번만)
  smart: boolean;
  endMs: number;
  sensitivity: number;
  wake: boolean; // 계속 듣기: 이름을 부를 때만 보냄
  wakeWord: string;
  followS: number; // 답이 끝나고 이만큼은 이름 없이 받음
}

const KEY = 'cardinal.stage.voice';
const DEFAULTS: VoiceSettings = { mode: 'click', partial: true, tdtPartial: false, tinyLive: true, smart: true, endMs: 800, sensitivity: 0.5, wake: false, wakeWord: '아로나', followS: 8 };
const MODES: { id: Mode; label: string; hint: string }[] = [
  { id: 'click', label: '버튼', hint: '🎤 를 누르면 녹음, 다시 누르면 끝' },
  { id: 'ptt', label: '누르는 동안', hint: '🎤 나 Space 를 누르고 있는 동안만 듣고, 떼면 바로 보냄' },
  { id: 'vad', label: '계속 듣기', hint: '켜 두면 말할 때마다 끊어서 바로 보냄 (M 으로 켜고 끄기). 답변 재생 중에는 쉬고 끝나면 다시 듣습니다.' },
];
const PTT_IDLE_CLOSE_MS = 60_000; // 누르는 동안: 이만큼 안 쓰면 마이크를 닫음 (다음에 누를 때 다시 엶)

// 단일 스트리밍 모델(Nemotron)은 별도 실시간 워커 모델(Zipformer/Parakeet EOU)을 띄우지 않는다.
const isSinglePass = (settings: AsrSettings) => Boolean(modelOf(settings.model).streaming);
// 그중 TinyASR 은 실시간 표시 없이 말끝에 한 번만 인식하는 '일반' 도 고를 수 있다.
const isLive = (settings: AsrSettings, vs: VoiceSettings) => isSinglePass(settings) && (!modelOf(settings.model).liveOptional || vs.tinyLive);
// TDT 가 최종 언어를 자동 감지해도 영어 실시간 받아쓰기는 따로 켤 수 있다.
const liveLanguage = (settings: AsrSettings) => isSinglePass(settings) ? undefined : settings.model === 'tdt' ? 'en' : streamFor(settings.language);
const partialKey = (settings: AsrSettings) => settings.model === 'tdt' ? 'tdtPartial' : 'partial';

const MODEL_MB: Record<LiveModel, number> = { ko: 73, en: 194, turn: 9 };
function liveModels(vs: VoiceSettings, settings: AsrSettings) {
  const stream = vs[partialKey(settings)] && listenSupported() ? liveLanguage(settings) : undefined;
  const turn = vs.mode === 'vad' && vs.smart && listenSupported();
  const models: LiveModel[] = [];
  if (stream) models.push(stream);
  if (turn) models.push('turn');
  return { stream, turn, models };
}

const MODEL_NAME: Record<LiveModel, string> = { ko: '한국어 Zipformer', en: '영어 Parakeet EOU', turn: 'Smart Turn' };

// 계속 듣기에서 소음·숨소리를 Whisper 가 지어내는 흔한 문장 (그대로 이것만 나오면 버림)
const PHANTOM =
  /^(감사합니다|고맙습니다|시청해 ?주셔서 감사합니다|구독과 좋아요.*|MBC 뉴스.*|thank you|thanks for watching|thank you for watching|you|bye)$/i;
const isPhantom = (t: string) => {
  const s = t.replace(/[\s.,!?~…。、]+$/u, '').trim();
  return !s || /^[\p{P}\s]*$/u.test(s) || PHANTOM.test(s);
};

function loadVoice(): VoiceSettings {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') };
  } catch {
    return DEFAULTS;
  }
}

// ---- 호출어 없이 받는 때 ----
// 이름만 부른 직후, 스테이지에서 보낸 말의 답을 기다리는 동안(setReplying), 답이 끝나고 followS 초
const wakeState = { until: 0, replying: false, followMs: DEFAULTS.followS * 1000, subs: new Set<() => void>() };
const notifyWake = () => wakeState.subs.forEach((f) => f());
const isAwake = () => wakeState.replying || Date.now() < wakeState.until;
function wakeFor(ms: number) {
  wakeState.until = Math.max(wakeState.until, Date.now() + ms);
  notifyWake();
}

// main.ts 가 부름: 보낸 말의 답을 기다리는 동안 true, 답이 오거나 그만 기다리면 false
export function setReplying(on: boolean) {
  const was = wakeState.replying;
  wakeState.replying = on;
  appVoice('reply', on);
  if (was && !on && playback.paused) playback.follow = true;
  else if (was && !on) wakeFor(wakeState.followMs);
  else notifyWake();
}

// 답이 온 때와 실제 오디오 재생은 각각 끝나는 시점이 다르다. 재생이 끝난 뒤
// 짧은 잔향까지 기다린 다음 마이크와 호출어 후속 대화 시간을 함께 재개한다.
const playback = { paused: false, follow: false, timer: 0, subs: new Set<(paused: boolean) => void>() };
// 소리를 내는 것은 답변 음성과 미리보기의 영상·음성(viewer.ts) 둘. 둘 다 멈춰야 다시 듣는다.
const playingBy = new Set<'reply' | 'media'>();
export function setPlayback(on: boolean, by: 'reply' | 'media' = 'reply') {
  if (on) playingBy.add(by);
  else playingBy.delete(by);
  const playing = playingBy.size > 0;
  clearTimeout(playback.timer);
  if (playing && !playback.paused) {
    beginPlayback();
    playback.paused = true;
    appVoice('playback', true);
    playback.follow ||= isAwake();
    playback.subs.forEach((f) => f(true));
  } else if (!playing && playback.paused) {
    playback.timer = window.setTimeout(() => {
      playback.paused = false;
      endPlayback();
      if (playback.follow) wakeFor(wakeState.followMs);
      playback.follow = false;
      playback.subs.forEach((f) => f(false));
      appVoice('playback', false);
    }, 240);
  }
}

const typingIn = (t: EventTarget | null) => t instanceof HTMLElement && (t.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(t.tagName));

export function StageVoice({
  onText,
  onWake,
}: {
  onText: (text: string, send: boolean) => boolean;
  onWake?: () => void;
}) {
  const [asrSettings, setAsrSettings] = useState<AsrSettings>(() => loadAsrSettings('nemotron'));
  const [vs, setVs] = useState<VoiceSettings>(loadVoice);
  const [asr, setAsr] = useState<AsrStatus>({});
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState('');
  const [recording, setRecording] = useState(false); // 버튼 녹음 중 / 누르는 동안 누르고 있음
  const [seconds, setSeconds] = useState(0);
  const [listening, setListening] = useState(false); // 계속 듣기 켜짐
  const [paused, setPaused] = useState(playback.paused);
  const [speaking, setSpeaking] = useState(false); // 계속 듣기: 지금 말소리가 들림
  const [pending, setPending] = useState(0); // 글자로 바꾸는 중인 마디 수
  const [awake, setAwake] = useState(isAwake); // 호출어 없이 받는 중
  const [opening, setOpening] = useState(false);
  const connecting = useSyncExternalStore(subscribeCall, callConnecting);
  const [partial, setPartial] = useState('');
  const [aux, setAux] = useState<Partial<Record<LiveModel, LiveStatus>>>({});
  const auxWorker = useRef<LiveInput | undefined>(undefined);
  const auxTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const generation = useRef(0);
  const controller = useRef<AbortController | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const rec = useRef<Recording | null>(null);
  const listener = useRef<VoiceListener | null>(null);
  const held = useRef(false);
  const cues = useRef<Cues>(undefined);
  cues.current ??= new Cues({
    busy: () => (listener.current ? listener.current.busy : !!controller.current),
    gate: (on) => listener.current?.gate(on),
  }, audioContext);
  const timer = useRef<ReturnType<typeof setInterval> | undefined>(undefined);
  const idle = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  // 콜백 안에서 최신 값 쓰기용
  const live = useRef({ asrSettings, vs, onText, onWake });
  live.current = { asrSettings, vs, onText, onWake };

  useEffect(() => subscribeAsr(setAsr), []);

  // 깨어 있는 시간이 끝나면 화면도 바꿈
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(t);
      setAwake(isAwake());
      if (!wakeState.replying && wakeState.until > Date.now()) t = setTimeout(check, wakeState.until - Date.now() + 50);
    };
    wakeState.subs.add(check);
    check();
    return () => {
      wakeState.subs.delete(check);
      clearTimeout(t);
    };
  }, []);
  useEffect(() => {
    wakeState.followMs = vs.followS * 1000;
  }, [vs.followS]);

  const updateAsr = (patch: Partial<AsrSettings>) => {
    const next = { ...asrSettings, ...patch };
    setAsrSettings(next);
    saveAsrSettings(next);
  };
  const updateVoice = (patch: Partial<VoiceSettings>) => {
    const next = { ...vs, ...patch };
    setVs(next);
    try {
      localStorage.setItem(KEY, JSON.stringify(next));
    } catch {
      // 저장 안 돼도 이번엔 씀
    }
  };

  const level = (v: number) => btn.current?.style.setProperty('--lv', v.toFixed(3));

  // 한 마디를 글자로 → onText. send=false 면 입력창에 붙임. vad: 계속 듣기에서 온 마디 (소음 문장 거르기, 호출어)
  // 전송되면 확인음. 못 보냈을 때의 낮은 음은 직접 눌러 말한 때와 오류에만 (계속 듣기는 기침·소음도 마디가 되어 자꾸 울림)
  const run = useCallback(async (payload: UtterancePayload, send: boolean, vad?: { awake: boolean }) => {
    const missed = () => { if (send && !vad) cues.current!.play('failed'); };
    if (payload.samples < 16_000 * 0.3) {
      payload.stream?.reset();
      setNote('너무 짧음');
      missed();
      return;
    }
    const secs = payload.samples / 16_000; // transcribe/finish 가 버퍼를 워커로 넘겨서 먼저 잼
    const { model, language, cpuOnly } = live.current.asrSettings;
    const id = generation.current;
    setPending((n) => n + 1);
    try {
      const { text: heard, ms } = payload.stream
        ? await payload.stream.finish(payload.audio)
        : await transcribe(payload.audio, model, language, cpuOnly);
      if (id !== generation.current) return;
      let text = heard;
      if (!text || (vad && isPhantom(text))) {
        setNote(text ? '소음 문구 제외' : '인식된 말 없음');
        missed();
        return;
      }
      const { wake, wakeWord } = live.current.vs;
      if (vad && wake) {
        // 깨어 있을 땐 이름이 없어도 받고, 있으면 떼고 보냄
        const rest = stripWake(text, wakeWord);
        if (rest === null && !(vad.awake || isAwake())) {
          setNote(`이름을 안 불러서 안 보냄: “${text}”`);
          return;
        }
        if (rest === '') {
          // 이름만 부름: 대답하고 이어서 하는 말은 이름 없이 받음
          wakeFor(wakeState.followMs);
          setNote('불렀음 · 이어서 말하세요');
          live.current.onWake?.();
          return;
        }
        if (rest !== null) text = rest;
      }
      setNote(`${secs.toFixed(1)}초 → ${(ms / 1000).toFixed(1)}초에 인식`);
      const sent = live.current.onText(text, send);
      if (send) cues.current!.play(sent ? 'sent' : 'failed');
      if (vad && wake) wakeFor(wakeState.followMs); // 답이 오기 전까지 이어서 말해도 받게
    } catch (e) {
      if (id !== generation.current) return;
      setNote(`인식 실패: ${(e as Error).message}`);
      if (send) cues.current!.play('failed');
    } finally {
      if (id === generation.current) setPending((n) => n - 1);
    }
  }, []);

  const unloadLive = useCallback(() => {
    clearTimeout(auxTimer.current);
    auxWorker.current?.close();
    auxWorker.current = undefined;
    setAux({});
  }, []);

  // 다시 눌렀을 때는 준비된 모델만 재사용한다. 녹음은 즉시 종료한다.
  const scheduleUnload = useCallback(() => {
    clearTimeout(auxTimer.current);
    if (auxWorker.current && !controller.current) auxTimer.current = setTimeout(unloadLive, 120_000);
  }, [unloadLive]);

  const prepareLive = useCallback(() => {
    const { stream, turn } = liveModels(live.current.vs, live.current.asrSettings);
    if (!stream && !turn) return;
    clearTimeout(auxTimer.current);
    if (auxWorker.current?.failed) unloadLive();
    if (!auxWorker.current) {
      const worker = new LiveInput(stream, turn, (s) => {
        if (auxWorker.current !== worker) return;
        setAux((prev) => ({ ...prev, [s.model]: s }));
        scheduleUnload();
      });
      auxWorker.current = worker;
    }
    scheduleUnload();
    return auxWorker.current;
  }, [scheduleUnload, unloadLive]);

  const releaseMic = useCallback(() => {
    clearTimeout(idle.current);
    clearInterval(timer.current);
    controller.current?.abort();
    controller.current = null;
    listener.current = null;
    rec.current?.cancel();
    rec.current = null;
    appVoice('mic', false);
    held.current = false;
    level(0);
    setOpening(false);
    setPartial('');
    scheduleUnload();
    setListening(false);
    setSpeaking(false);
    setRecording(false);
    cues.current!.flush();
  }, [scheduleUnload]);

  // 사용자가 껐거나 모드를 바꾸면 워커에 남은 확정 전사도 전송하지 않는다.
  const cancel = useCallback(() => {
    generation.current++;
    setPending(0);
    releaseMic();
    unloadLive();
  }, [releaseMic, unloadLive]);

  const finishManual = useCallback(async (draftOnly = false) => {
    held.current = false;
    clearInterval(timer.current);
    setRecording(false);
    setPartial('');
    const r = rec.current;
    rec.current = null;
    const l = listener.current;
    const ptt = live.current.vs.mode === 'ptt';
    const send = !draftOnly && (ptt || live.current.asrSettings.autoSend);
    if (r) {
      const id = generation.current;
      releaseMic();
      try {
        const audio = await r.stop();
        if (id === generation.current) await run({ audio, samples: audio.length }, send);
      } catch (e) {
        if (id !== generation.current) return;
        setNote('녹음 실패 · ' + (e as Error).message);
        if (send) cues.current!.play('failed');
      }
      return;
    }
    if (!l?.recording) {
      releaseMic(); // 권한 대기 중 버튼을 뗌
      return;
    }
    const payload = l.end();
    if (ptt) idle.current = setTimeout(releaseMic, PTT_IDLE_CLOSE_MS);
    else releaseMic();
    void run(payload, send);
    cues.current!.flush();
  }, [releaseMic, run]);

  useEffect(() => {
    const sync = (paused: boolean) => {
      setPaused(paused);
      cues.current!.cancel(); // 출력을 재우고 켜는 때라 남은 소리가 나중에 울리지 않게
      const manual = live.current.vs.mode !== 'vad';
      if (paused && manual && controller.current && (!listener.current || listener.current.recording)) {
        // 재생(다시 듣기 포함)이 사용자의 전송 동작이 되지 않도록 겹친 수동 녹음은 초안에만 남긴다.
        void finishManual(true);
      }
      // 미디어로 재생할 때는 마이크를 닫는다. 누르는 동안 모드는 다음에 누를 때 새로 연다.
      if (paused && manual && playingMedia()) releaseMic();
      listener.current?.setPaused(paused, playingMedia());
    };
    playback.subs.add(sync);
    sync(playback.paused);
    return () => { playback.subs.delete(sync); };
  }, [finishManual, releaseMic]);

  const start = useCallback(async () => {
    const { vs: config, asrSettings: settings } = live.current;
    const automatic = config.mode === 'vad';
    if (playback.paused && !automatic) return;
    cues.current!.cancel(); // 확인음보다 지금 할 말이 먼저
    clearTimeout(idle.current);
    setNote('');
    setSeconds(0);
    const owner = controller.current ??= new AbortController();
    const { signal } = owner;
    try {
      if (!listener.current) {
        setOpening(true);
        if (!listenSupported() && config.mode === 'click') {
          // AudioWorklet 미지원 브라우저의 기존 버튼 방식
          const r = await startRecording();
          if (signal.aborted) return r.cancel();
          rec.current = r;
        } else {
          let awakeAtStart = false;
          const l = await VoiceListener.open({
            onLevel: level,
            onReady: () => {
              setOpening(false);
              setListening(true);
            },
            onMic: (open) => {
              setOpening(!open);
              if (open) {
                appVoice('mic', true);
                cues.current!.flush();
              }
              // 마이크를 다시 여는 데 걸린 시간만큼 이름 없이 받는 시간이 줄지 않게
              if (open && isAwake() && !wakeState.replying) wakeFor(wakeState.followMs);
            },
            onSpeech: (on) => {
              awakeAtStart = on && isAwake();
              setSpeaking(on);
              setPartial('');
              if (on) setNote('');
              else cues.current!.flush();
            },
            onPartial: (text) => {
              if (signal.aborted || playback.paused) return;
              if (automatic && live.current.vs.wake && !awakeAtStart) return;
              setPartial(text);
            },
            onUtterance: (payload) => void run(payload, true, { awake: awakeAtStart }),
            onLimit: () => void finishManual(),
            onError: (message) => {
              cancel();
              setNote('음성 입력 중단 · ' + message);
              cues.current!.play('failed');
            },
          }, {
            signal, ctx: audioContext(),
            vad: automatic ? { endMs: config.endMs, sensitivity: config.sensitivity } : undefined,
            prepareLive,
            directStream: isLive(settings, config)
              ? {
                  isReady: () => isAsrReady(settings.model, settings.language, settings.cpuOnly),
                  chunkFrames: settings.model === 'tinyasr' ? 10 : undefined, // 320ms
                  start: (onPartial) => openAsrStream(settings.model, settings.language, settings.cpuOnly, onPartial),
                }
              : undefined,
            smart: config.smart,
            hold: () => playback.paused && playingMedia(),
          });
          if (signal.aborted) return l.close();
          listener.current = l;
          l.setPaused(playback.paused, playingMedia());
        }
      }
      appVoice('mic', true);
      preloadAsr(settings.model, settings.language, settings.cpuOnly);
      if (automatic) return;
      setOpening(false);
      listener.current?.begin();
      setRecording(true);
      const t0 = Date.now();
      timer.current = setInterval(() => {
        const s = Math.floor((Date.now() - t0) / 1000);
        setSeconds(s);
        if (s >= 300) void finishManual();
      }, 250);
    } catch (e) {
      if (signal.aborted) return;
      releaseMic();
      setNote('마이크를 못 엶 · ' + (e as Error).message);
    }
  }, [cancel, finishManual, prepareLive, releaseMic, run]);

  const toggleListen = useCallback(() => {
    if (controller.current) {
      cancel();
      setNote('계속 듣기 끔');
    } else void start();
  }, [start, cancel]);

  const pttDown = useCallback(() => {
    if (held.current || playback.paused) return;
    held.current = true;
    void start();
  }, [start]);

  const pttUp = useCallback(() => {
    if (held.current) void finishManual();
  }, [finishManual]);

  const clickToggle = () => {
    if (controller.current) void finishManual();
    else void start();
  };

  useEffect(() => {
    if (listener.current?.vad) listener.current.vad = { endMs: vs.endMs, sensitivity: vs.sensitivity };
  }, [vs.endMs, vs.sensitivity, listening]);

  useEffect(() => {
    window.addEventListener('pagehide', cancel);
    return () => {
      window.removeEventListener('pagehide', cancel);
      cancel();
    };
  }, [cancel, vs.mode, vs.partial, vs.tdtPartial, vs.tinyLive, vs.smart, asrSettings.language, asrSettings.model]);

  // 키: 누르는 동안 = Space, 계속 듣기 = M (입력창에 쓰는 중엔 안 받음)
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (typingIn(e.target) || e.metaKey || e.ctrlKey || e.altKey) return;
      if (vs.mode === 'ptt' && e.code === 'Space' && !(e.target instanceof HTMLButtonElement && e.target !== btn.current)) {
        e.preventDefault();
        if (!e.repeat) void pttDown();
      } else if (vs.mode === 'vad' && e.key.toLowerCase() === 'm' && !e.repeat) void toggleListen();
    };
    const up = (e: KeyboardEvent) => {
      if (vs.mode === 'ptt' && e.code === 'Space') pttUp();
    };
    // 창을 벗어나면 뗀 것으로
    const blur = () => pttUp();
    document.addEventListener('keydown', down);
    document.addEventListener('keyup', up);
    window.addEventListener('blur', blur);
    return () => {
      document.removeEventListener('keydown', down);
      document.removeEventListener('keyup', up);
      window.removeEventListener('blur', blur);
    };
  }, [vs.mode, pttDown, pttUp, toggleListen]);

  const supported = listenSupported() || (vs.mode === 'click' && micSupported());
  const singlePass = isLive(asrSettings, vs);
  const liveOptional = modelOf(asrSettings.model).liveOptional;
  const stream = listenSupported() ? liveLanguage(asrSettings) : undefined;
  const busy = opening || recording || listening || pending > 0;
  const { models } = liveModels(vs, asrSettings);
  const extras = Object.values(aux);
  const preparing = extras.find((s) => s.progress < 100 && !s.error);
  const unavailable = extras.filter((s) => s.error).map((s) => MODEL_NAME[s.model]);
  const loading = asr.loading?.model === asrSettings.model ? asr.loading : undefined;
  const label = paused && listening ? '⏸ 듣기 대기' : opening ? (connecting ? '블루투스 연결 중…' : '준비 중…') :
    vs.mode === 'click'
      ? recording
        ? `■ ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`
        : '🎤'
      : vs.mode === 'ptt'
        ? recording
          ? '● 듣는 중'
          : '🎤 누르고 말하기'
        : !listening
          ? '🎧 계속 듣기'
          : speaking
            ? '● 말하는 중'
            : vs.wake && !awake
              ? `💤 “${vs.wakeWord}” 대기`
              : '🎧 듣는 중';
  const state = recording || speaking ? 'recording' : listening && !paused ? 'listening' : '';
  const status =
    paused && listening ? '재생이 끝나면 다시 듣습니다' :
    loading ? `${singlePass ? '실시간 음성 모델' : '최종 전사 모델'} ${Math.round(loading.progress)}%` :
    pending > 0 ? `${singlePass ? '문장 마무리 중' : '최종 전사 중'}${pending > 1 ? ` (${pending})` : ''}…` :
    preparing ? `${MODEL_NAME[preparing.model]} 준비 중 ${preparing.progress}%` :
    note || asr.error;

  return (
    <div className="mic">
      {/* 설정·안내는 입력줄 위로 떠서 쌓임 */}
      <div className="mic-pop">
        {open && (
          <div className="mic-settings">
            <div className="voice-modes" role="radiogroup" aria-label="듣는 방식">
              {MODES.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  role="radio"
                  aria-checked={vs.mode === m.id}
                  className={vs.mode === m.id ? 'on' : ''}
                  onClick={() => updateVoice({ mode: m.id })}
                  title={m.hint}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <div className="small muted">{MODES.find((m) => m.id === vs.mode)?.hint}</div>
            {liveOptional ? (
              <>
                <div className="voice-modes" role="radiogroup" aria-label="받아쓰기 방식">
                  {([[true, '실시간'], [false, '일반']] as const).map(([on, name]) => (
                    <button key={name} type="button" role="radio" aria-checked={vs.tinyLive === on} className={vs.tinyLive === on ? 'on' : ''}
                      disabled={busy} onClick={() => updateVoice({ tinyLive: on })}>
                      {name}
                    </button>
                  ))}
                </div>
                <div className="small muted">
                  {vs.tinyLive
                    ? '말하는 중 0.32초 단위로 표시하고, 말이 끝나면 전체 문맥으로 다시 읽어 확정합니다.'
                    : '말이 끝난 뒤 전체를 한 번에 인식합니다. 말하는 동안 CPU를 쓰지 않습니다.'}
                </div>
              </>
            ) : singlePass ? (
              <div className="small muted">단일 모델 실시간 스트리밍 · 말하는 중 0.56초 단위로 표시하고 말끝에 그대로 확정합니다.</div>
            ) : stream ? (
              <label className="check">
                <input type="checkbox" checked={vs[partialKey(asrSettings)]} disabled={busy} onChange={(e) => updateVoice({ [partialKey(asrSettings)]: e.target.checked })} />
                실시간 받아쓰기 · {MODEL_NAME[stream]} ({MODEL_MB[stream]}MB)
              </label>
            ) : (
              <div className="small muted">실시간 받아쓰기는 Nemotron·TinyASR 또는 한국어/영어 보조 모델에서 사용할 수 있습니다.</div>
            )}
            {vs.mode === 'vad' && (
              <>
                <label className="check">
                  <input type="checkbox" checked={vs.smart} disabled={busy} onChange={(e) => updateVoice({ smart: e.target.checked })} />
                  말끝 자동 조절 · Smart Turn (9MB)
                </label>
                <label title="기본 대기 시간입니다. 자동 조절을 켜면 말끝 판단에 따라 짧게 또는 길게 기다립니다.">
                  말끝 대기 {(vs.endMs / 1000).toFixed(1)}초
                  <input type="range" min={400} max={2000} step={100} value={vs.endMs} onChange={(e) => updateVoice({ endMs: Number(e.target.value) })} />
                </label>
                <label title="높이면 작은 목소리도 잡지만 주변 소리도 말로 봄">
                  민감도 {Math.round(vs.sensitivity * 100)}
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.05}
                    value={vs.sensitivity}
                    onChange={(e) => updateVoice({ sensitivity: Number(e.target.value) })}
                  />
                </label>
                <label className="check" title="켜면 이름으로 시작하는 말만 보냄 (“아로나, 오늘 날씨 어때?”). 이름만 부르면 대답하고, 이어서 하는 말은 이름 없이 받음">
                  <input type="checkbox" checked={vs.wake} onChange={(e) => updateVoice({ wake: e.target.checked })} /> 이름을 부를 때만 보내기 (호출어)
                </label>
                {vs.wake && (
                  <>
                    <label>
                      이름
                      <input
                        className="wake-word"
                        value={vs.wakeWord}
                        onChange={(e) => updateVoice({ wakeWord: e.target.value })}
                        onBlur={(e) => !e.target.value.trim() && updateVoice({ wakeWord: DEFAULTS.wakeWord })}
                      />
                    </label>
                    <label title="스테이지에서 보낸 말의 답이 끝나고 이만큼은 이름 없이 이어서 말해도 받음 (답을 기다리는 동안도)">
                      답 뒤 이름 없이 {vs.followS}초
                      <input type="range" min={0} max={30} step={1} value={vs.followS} onChange={(e) => updateVoice({ followS: Number(e.target.value) })} />
                    </label>
                  </>
                )}
              </>
            )}
            <div className="mic-final">{singlePass ? '실시간 · 확정 통합 전사 (기기에서 처리)' : '최종 전사 · 기기에서 처리'}</div>
            <AsrOptions
              settings={asrSettings}
              update={updateAsr}
              asr={asr}
              busy={busy}
              extraModels={models.length ? {
                prepare: prepareLive,
                ready: models.every((key) => aux[key]?.progress === 100),
                temporary: extras.some((s) => s.temporary),
                progress: preparing?.progress,
                size: models.reduce((sum, key) => sum + MODEL_MB[key], 0),
              } : undefined}
              autoSendLabel={vs.mode === 'click' ? '인식되면 바로 보내기' : null}
            />
          </div>
        )}
        {unavailable.length > 0 && (
          <div className="small err-text" title={extras.find((s) => s.error)?.error}>
            {unavailable.join(', ')} 준비 실패 · {unavailable.includes(MODEL_NAME.turn) ? '기본 말끝 대기 사용' : '최종 전사만 사용'}
          </div>
        )}
        {partial && (
          <div className="mic-partial" role="status"><span>받아쓰는 중</span>{partial.slice(-160)}</div>
        )}
        {status && <div className={`small ${asr.error && !note && !pending ? 'err-text' : 'muted'}`}>{status}</div>}
      </div>
      <div className="row">
        <button
          ref={btn}
          type="button"
          className={`mic-btn ${state} ${vs.mode}`}
          disabled={!supported || (paused && vs.mode !== 'vad')}
          aria-label={vs.mode === 'vad' ? '계속 듣기' : vs.mode === 'ptt' ? '누르고 말하기' : '음성 녹음'}
          aria-pressed={opening || listening || recording}
          title={
            !supported
              ? '마이크는 https 또는 localhost/127.0.0.1 주소에서만 쓸 수 있음'
              : paused && vs.mode !== 'vad' ? '재생을 중단한 뒤 녹음하세요' : MODES.find((m) => m.id === vs.mode)?.hint
          }
          onClick={() => (vs.mode === 'click' ? void clickToggle() : vs.mode === 'vad' ? void toggleListen() : undefined)}
          onPointerDown={(e) => {
            if (vs.mode !== 'ptt') return;
            e.preventDefault();
            // 누른 채 버튼 밖으로 나가도 뗄 때까지 듣게
            try {
              e.currentTarget.setPointerCapture(e.pointerId);
            } catch {
              // 못 잡으면 버튼 위에서 뗄 때만 끝남
            }
            void pttDown();
          }}
          onPointerUp={() => vs.mode === 'ptt' && pttUp()}
          onPointerCancel={() => vs.mode === 'ptt' && pttUp()}
        >
          {label}
        </button>
        <button type="button" className={`ghost small ${open ? 'on' : ''}`} onClick={() => setOpen(!open)} title="음성 입력 설정" aria-expanded={open}>
          ⚙
        </button>
      </div>
    </div>
  );
}
