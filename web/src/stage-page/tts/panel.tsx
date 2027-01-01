// 스테이지 왼쪽 패널의 "목소리" 칸: 엔진 고르기(자동·기기·호스트·끔), 지금 엔진·속도, 캐릭터 목소리, 목소리 디자인 열기
import { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import type { PcmInput } from './player';
import { BOOSTS, mediaFirst, outputSettings, setOutputSettings, type OutputMode, type OutputSettings } from '../../asr/route';
import { Designer } from './designer';
import { DEFAULT_CHANNEL, FALLBACK_VOICE, type TtsManager, type TtsMode, type TtsState } from './manager';
import './tts.css';

const MODES: { id: TtsMode; label: string; hint: string }[] = [
  { id: 'auto', label: '자동', hint: 'WebGPU 가 되고 시험 생성이 충분히 빠르면 기기, 아니면 호스트' },
  { id: 'device', label: '기기', hint: '이 브라우저의 GPU 로 생성 (처음엔 모델 ~1GB 받음)' },
  { id: 'host', label: '호스트 CPU', hint: '카디널 서버 컴퓨터의 zonos3-server(CPU) 로 생성. 이 브라우저의 GPU(WebGPU)는 안 씀 (기기 엔진도 안 불러옴)' },
  { id: 'off', label: '끔', hint: '말풍선만' },
];

export interface VoiceChannel {
  id: string;
  label: string;
}

const OUTPUTS: { id: OutputMode; label: string; hint: string }[] = [
  { id: 'auto', label: '자동', hint: '폰·태블릿은 미디어 우선, PC 는 기존 방식' },
  { id: 'media', label: '미디어 우선', hint: '말하는 동안 마이크를 닫아 블루투스가 통화 음질로 바뀌지 않게 함' },
  { id: 'call', label: '기존', hint: '말하는 동안에도 마이크를 열어 둠. 다시 듣기가 빠르지만 통화 음질로 들릴 수 있음' },
];

const ms = (v: number) => (v < 1000 ? `${Math.round(v)}ms` : `${(v / 1000).toFixed(1)}s`);

export function useTts(tts: TtsManager): TtsState {
  const [s, setS] = useState(tts.state);
  useEffect(() => tts.subscribe(setS), [tts]);
  return s;
}

interface PanelProps {
  tts: TtsManager;
  channels: VoiceChannel[];
  onTest: (text: string, audio: PcmInput) => void;
}

function TtsPanel({ tts, channels, onTest }: PanelProps) {
  const s = useTts(tts);
  const [open, setOpen] = useState(false);
  const [designer, setDesigner] = useState(false);
  const [output, setOutput] = useState(outputSettings);
  const updateOutput = (patch: Partial<OutputSettings>) => {
    setOutputSettings(patch);
    setOutput(outputSettings());
  };
  const voiceName = tts.voiceFor().name;
  const [voiceError, setVoiceError] = useState('');
  const pickVoice = (id: string, channel: string) => {
    setVoiceError('');
    tts.setVoice(id || null, channel).catch((e: Error) => setVoiceError(`목소리를 못 바꿈: ${e.message}`));
  };
  const dot = s.active ? 'ok' : s.mode === 'off' ? '' : s.device.state === 'loading' ? 'busy' : 'warn';
  const engine = s.active === 'device' ? '기기' : s.active === 'host' ? '호스트' : s.mode === 'off' ? '끔' : '못 씀';

  return (
    <div className="tts">
      <button type="button" className="tts-head" onClick={() => setOpen(!open)} title={s.why}>
        <span className={`dot ${dot}`} />
        <span>🔊 {engine}</span>
        <span className="tts-voice">{s.mode !== 'off' && voiceName}</span>
        {s.last && s.mode !== 'off' && (
          <span className="tts-stat" title="첫 소리까지 (TTFA) · 생성 시간 / 소리 길이 (RTF, 1 보다 작아야 실시간)">
            {ms(s.last.ttfa)} · RTF {s.last.rtf?.toFixed(2) ?? '–'}
          </span>
        )}
        <span className="st-spacer" />
        <span className="tts-caret">{open ? '▴' : '▾'}</span>
      </button>
      {open && (
        <div className="tts-body">
          <div className="voice-modes" role="radiogroup" aria-label="음성 엔진">
            {MODES.map((m) => (
              <button
                key={m.id}
                type="button"
                role="radio"
                aria-checked={s.mode === m.id}
                className={s.mode === m.id ? 'on' : ''}
                title={m.hint}
                onClick={() => tts.setMode(m.id)}
              >
                {m.label}
              </button>
            ))}
          </div>
          <div className="small muted">{s.why}</div>
          <div className="small muted">
            기기: {s.device.state === 'idle' ? '안 불러옴' : s.device.note || s.device.state}
            {s.device.state === 'loading' && <progress max={100} value={s.device.progress} />}
            <br />
            호스트: {{ unknown: '확인 중', ok: '켜짐', down: '답 없음', off: '꺼짐' }[s.host]}
          </div>
          {s.last && (
            <div className="small muted">
              마지막 ({s.last.backend === 'device' ? '기기' : '호스트'}): 첫 소리 {ms(s.last.ttfa)} · 생성 {ms(s.last.genMs)} · 소리 {s.last.audioSec.toFixed(1)}초 · RTF{' '}
              {s.last.rtf?.toFixed(2) ?? '–'}
            </div>
          )}
          {s.queue > 0 && <div className="small muted">생성 대기 {s.queue}줄</div>}
          {s.error && <div className="small err-text">{s.error}</div>}
          <div className="small">캐릭터 목소리</div>
          {channels
            .filter((c) => c.id === DEFAULT_CHANNEL || s.byChannel)
            .map((c) => {
              const base = c.id === DEFAULT_CHANNEL;
              return (
                <label key={c.id} className="tts-row">
                  {s.byChannel ? c.label : '모든 채널'}
                  <select
                    data-voice-channel={c.id}
                    value={(base ? s.voice?.id : s.byChannel?.[c.id]) ?? ''}
                    onChange={(e) => pickVoice(e.target.value, c.id)}
                  >
                    <option value="">{base ? FALLBACK_VOICE.name : `Claude 와 같게 (${(s.voice ?? FALLBACK_VOICE).name})`}</option>
                    {s.voices.map((v) => (
                      <option key={v.id} value={v.id}>
                        {v.name}
                      </option>
                    ))}
                  </select>
                </label>
              );
            })}
          {voiceError && <div className="small err-text">{voiceError}</div>}
          <div className="small">소리 출력</div>
          <div className="voice-modes" role="radiogroup" aria-label="소리 출력">
            {OUTPUTS.map((o) => (
              <button
                key={o.id}
                type="button"
                role="radio"
                aria-checked={output.mode === o.id}
                className={output.mode === o.id ? 'on' : ''}
                title={o.hint}
                onClick={() => updateOutput({ mode: o.id })}
              >
                {o.label}
              </button>
            ))}
          </div>
          <div className="small muted">
            {mediaFirst()
              ? '말하는 동안 마이크를 닫고 미디어로 냅니다. 끝나면 마이크를 다시 열어 듣기까지 조금 걸립니다.'
              : '말하는 동안 마이크를 열어 둡니다. 블루투스에서는 통화 음질로 들릴 수 있습니다.'}
          </div>
          <label className="tts-row">
            소리 크기
            <select value={output.boost} onChange={(e) => updateOutput({ boost: Number(e.target.value) })}>
              {BOOSTS.map((b) => (
                <option key={b} value={b}>
                  {b === 1 ? '그대로' : `${b}배`}
                </option>
              ))}
            </select>
          </label>
          <label className="check" title="음성 입력이 전송되면 띠롱, 눌러서 한 말을 못 알아들었거나 오류면 낮은 음 하나">
            <input type="checkbox" checked={output.cue} onChange={(e) => updateOutput({ cue: e.target.checked })} />
            말이 전송되면 확인음
          </label>
          <button type="button" className="tts-design-btn" onClick={() => setDesigner(true)}>
            🎛 목소리 디자인…
          </button>
        </div>
      )}
      {designer && <Designer tts={tts} onClose={() => setDesigner(false)} onTest={onTest} />}
    </div>
  );
}

/** onTest: 디자인 창의 "들어보기"를 캐릭터가 말하게 (입 모양까지) */
export function mountTts(host: HTMLElement, tts: TtsManager, channels: VoiceChannel[], onTest: (text: string, audio: PcmInput) => void) {
  createRoot(host).render(<TtsPanel tts={tts} channels={channels} onTest={onTest} />);
}
