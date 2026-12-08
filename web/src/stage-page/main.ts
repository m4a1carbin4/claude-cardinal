// 스테이지 페이지: 캐릭터(BA-REA 스테이지 모듈)를 관리자 세션에 바로 붙임 (docs/stage.md).
// 사람이 쓴 말 → /ws/sdk/<관리자> 로 보냄, 관리자 답 → 캐릭터 대사
import { ApiError, api, currentToken, wsUrl } from '../api';
import { BackgroundLayer, CharacterStage, SpineRenderer } from '../stage';
import { mountPanelToggle } from '../stage/panelToggle';
import { createActivity } from './activity';
import { aronaCharacter, aronaModel, BACKGROUND } from './arona';
import { lastEmotion, toLines } from './lines';
import { mountMic, setReplying } from './mic';
import { TtsManager } from './tts/manager';
import { mountTts } from './tts/panel';
import { stagePlayer } from './tts/player';
import './stage.css';

// 관리자가 스테이지에서 온 말인지 알아보는 표시 (관리자 프롬프트에 같은 말이 있음)
const MARK = '[스테이지]';
const READ_ALL_KEY = 'cardinal.stage.readAll';
const SOUND_KEY = 'cardinal.stage.sound';
const WAKE_REPLIES = [
  { text: '네, 선생님! 말씀하세요.', emotion: 20 },
  { text: '부르셨어요, 선생님?', emotion: 2 },
  { text: '네! 듣고 있어요.', emotion: 3 },
];

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusDot = $<HTMLSpanElement>('status-dot');
const statusText = $<HTMLSpanElement>('status-text');
const log = $<HTMLDivElement>('log');
const form = $<HTMLFormElement>('say');
const input = $<HTMLTextAreaElement>('say-text');
const stopBtn = $<HTMLButtonElement>('stop');
const readAll = $<HTMLInputElement>('read-all');
const soundBox = $<HTMLInputElement>('sound');
const chatLink = $<HTMLAnchorElement>('chat-link');
const echo = $<HTMLDivElement>('echo');
const adminBar = $<HTMLDivElement>('admin-bar');
const adminReviveBtn = $<HTMLButtonElement>('admin-revive');
const adminResetBtn = $<HTMLButtonElement>('admin-reset');
const agentBtns = {
  claude: adminBar.querySelector<HTMLButtonElement>('button[data-agent="claude"]')!,
  agy: adminBar.querySelector<HTMLButtonElement>('button[data-agent="agy"]')!,
};

// spine 로더는 헤더를 못 붙여서 리소스 요청엔 쿠키로 토큰을 실어 보냄
const token = currentToken();
if (token) {
  document.cookie = `cardinal_token=${encodeURIComponent(token)}; path=/stage-assets; SameSite=Strict`;
  // 기기 음성 엔진 워커가 받는 엔진 파일·모델 조각도 같은 방식 (/stage-tts)
  document.cookie = `cardinal_token=${encodeURIComponent(token)}; path=/stage-tts; SameSite=Strict`;
}

try {
  readAll.checked = localStorage.getItem(READ_ALL_KEY) === '1';
} catch {
  // 무시
}
readAll.addEventListener('change', () => {
  try {
    localStorage.setItem(READ_ALL_KEY, readAll.checked ? '1' : '0');
  } catch {
    // 무시
  }
});
try {
  soundBox.checked = localStorage.getItem(SOUND_KEY) === '1';
} catch {
  // 무시
}
soundBox.addEventListener('change', () => {
  try {
    localStorage.setItem(SOUND_KEY, soundBox.checked ? '1' : '0');
  } catch {
    // 무시
  }
});

function note(who: 'me' | 'admin' | 'sys' | 'failover', text: string) {
  const row = document.createElement('div');
  row.className = `log-row ${who}`;
  row.textContent = text;
  log.append(row);
  while (log.children.length > 60) log.firstElementChild?.remove();
  log.scrollTop = log.scrollHeight;
}

// 내가 보낸 말(글·음성 다)을 오른쪽 아래에 잠깐 보여 줌. 음성이 제대로 글자가 됐는지 바로 확인용
let echoTimer: number | undefined;
function showEcho(text: string) {
  echo.textContent = text;
  echo.classList.add('show');
  clearTimeout(echoTimer);
  echoTimer = window.setTimeout(() => echo.classList.remove('show'), Math.min(4000 + text.length * 80, 15000));
}

function setStatus(kind: 'ok' | 'busy' | 'off' | 'warn', text: string) {
  statusDot.className = `dot ${kind}`;
  statusText.textContent = text;
}

const renderer = new SpineRenderer(aronaModel);
const stage = new CharacterStage({
  container: $('stage'),
  character: aronaCharacter,
  renderer,
  background: new BackgroundLayer([{ image: BACKGROUND, depth: 0.5 }], 20),
  // 음성(TTS): 생성 중인 PCM 을 빈틈 없이 이어 재생, 소리 크기로 입 모양 (tts/player.ts)
  agent: { player: stagePlayer },
});
mountPanelToggle([$('panel')]);

// ---- 음성 (ZONOS3-Mini 스트리밍 TTS, docs/stage.md "목소리") ----
const tts = new TtsManager();
void tts.init();
// 소리가 있는 대사는 끝나고 잠깐만 쉬고 다음 줄 (기본 0.8초는 말이 끊겨 들림)
const TTS_HOLD_MS = 250;

/** 대사 한 줄: 말할 수 있으면 음성도 같이 (생성은 큐에 넣는 순간 뒤에서 시작해서 앞 줄 재생 중에 다음 줄을 만듦) */
function say(text: string, emotion: number | null) {
  const audio = tts.line(text);
  return stage.agent.play({ text, emotion, audio, holdMs: audio ? TTS_HOLD_MS : undefined });
}

/** 말 끊기: 지금 대사와 기다리는 대사, 생성 중인 음성까지 */
function hush() {
  stage.agent.interrupt();
  tts.stopAll();
}

mountTts($('tts'), tts, (text, audio) => {
  hush();
  void stage.agent.play({ text, audio, holdMs: TTS_HOLD_MS });
});

// 관리자가 지금 뭘 하는지(생각/도구/답 필요)를 캐릭터 옆 배지로
const activity = createActivity({
  anchor: $('stage').querySelector<HTMLElement>('.ba-stage__character')!,
  sound: () => soundBox.checked,
  baseTitle: document.title,
});
// 개발자 도구에서 만져 보기용: stage.agent.play({ text, emotion }), renderer.setExpression('05'), tts.state, activity.update({ alive: true, state: 'busy', tool: 'Bash' })
Object.assign(window, { stage, renderer, tts, activity });

// ---- 관리자 세션 연결 (/ws/stage: tmux 이중화 claude+agy 또는 레거시 SDK) ----

type AdminAgent = 'claude' | 'agy';

interface AgentInfo {
  name: string;
  agent: AdminAgent;
  alive: boolean;
  state: string;
  tool?: string | null;
  detail?: string | null;
  exhausted?: { at: string; reason: string } | null;
}

let ws: WebSocket | null = null;
let mode: 'tmux' | 'sdk' = 'tmux';
let activeAgent: AdminAgent = 'claude';
let agentsInfo: Record<AdminAgent, AgentInfo> | null = null;
let historyLoaded = false;
let ourTurn = false; // 지금 도는 턴이 스테이지에서 보낸 것인지
let emotion: number | null = null; // 이번 턴 표정 (문단마다 [emo:NN] 으로 바뀜)

function dotClass(info: AgentInfo | undefined): string {
  if (!info || !info.alive) return 'dot off';
  if (info.state === 'busy') return 'dot busy';
  if (info.state === 'waiting') return 'dot warn';
  return 'dot ok';
}

function renderAdminBar() {
  if (mode !== 'tmux' || !agentsInfo) {
    adminBar.hidden = true;
    return;
  }
  adminBar.hidden = false;
  for (const a of ['claude', 'agy'] as const) {
    const btn = agentBtns[a];
    const info = agentsInfo[a];
    btn.classList.toggle('on', activeAgent === a);
    btn.classList.toggle('exhausted', !!info?.exhausted);
    const dot = btn.querySelector('.dot');
    if (dot) dot.className = dotClass(info);
    const label = a === 'claude' ? 'Claude' : 'agy';
    const suffix = info?.exhausted ? ' (소진)' : info && !info.alive ? ' (꺼짐)' : '';
    btn.title = info?.exhausted
      ? `${info.name}: 사용량 소진 (${info.exhausted.reason})`
      : `${info?.name ?? label} (${info?.alive ? info.state : '꺼짐'})`;
    const lbl = btn.querySelector('.lbl');
    if (lbl) lbl.textContent = `${label}${suffix}`;
  }
  const cur = agentsInfo[activeAgent];
  adminReviveBtn.hidden = !!cur?.alive;
  adminResetBtn.hidden = !agentsInfo.claude?.exhausted;
  if (cur?.name) {
    chatLink.href = `/#s=${encodeURIComponent(cur.name)}`;
    chatLink.textContent = `${cur.name} 터미널`;
  }
}

function speak(text: string) {
  const lines = toLines(text, emotion);
  emotion = lastEmotion(lines, emotion);
  for (const l of lines) void say(l.text, l.emotion);
}

function applyAdminState(m: any) {
  if (m.mode === 'tmux' || m.mode === 'sdk') mode = m.mode;
  if (m.active === 'claude' || m.active === 'agy') activeAgent = m.active;
  if (m.agents) agentsInfo = m.agents;
  renderAdminBar();

  const s = m.status ?? m;
  activity.update(s);
  const tag = mode === 'tmux' ? `[${activeAgent}] ` : '';
  if (!s.alive) setStatus('off', `${tag}관리자 꺼져 있음`);
  else if (s.state === 'busy') setStatus('busy', s.tool ? `${tag}작업 중 · ${s.tool}` : `${tag}생각 중…`);
  else if (s.state === 'waiting') setStatus('warn', `${tag}확인 대기 · 터미널에서 답해 주세요`);
  else setStatus('ok', `${tag}대기`);
}

function loadHistoryOnce(items: any[] | undefined) {
  if (historyLoaded || !Array.isArray(items) || !items.length) return;
  historyLoaded = true;
  for (const e of items.slice(-12)) {
    if (e.kind === 'handover') {
      note('failover', `⚡ ${e.from} → ${e.to} 승계 (${e.reason || '전환'})`);
    } else if (e.kind === 'turn') {
      if (e.prompt) note('me', String(e.prompt));
      const clean = String(e.reply || '').replace(/\[emo:\d{1,2}\]\s*/g, '').trim();
      if (clean) note('admin', `[${e.agent}] ${clean}`);
    }
  }
}

function onMessage(m: any) {
  switch (m.type) {
    case 'hello':
      applyAdminState(m);
      loadHistoryOnce(m.history);
      break;
    case 'state':
      applyAdminState(m);
      break;
    case 'turn_start':
      ourTurn = m.origin === 'stage' || String(m.prompt ?? '').startsWith(MARK);
      if (m.agent === 'claude' || m.agent === 'agy') {
        activeAgent = m.agent;
        renderAdminBar();
      }
      // 스테이지에서 새로 말을 걸었으면 하던 말은 끊음
      if (ourTurn) hush();
      emotion = null;
      setReplying(ourTurn); // 호출어: 스테이지 턴이 도는 동안과 끝난 뒤 잠깐은 이름 없이 받음
      break;
    case 'turn':
      ourTurn = false;
      setReplying(false);
      break;
    case 'failover': {
      const from = m.from ?? 'claude';
      const to = m.to ?? 'agy';
      const reason = m.reason ? ` (${m.reason})` : '';
      note('failover', `⚡ ${from} → ${to} 작업 승계${reason}`);
      if (to === 'claude' || to === 'agy') {
        activeAgent = to;
        renderAdminBar();
      }
      if (m.prompt) {
        hush();
        void say(
          from === 'claude' && to === 'agy'
            ? '클로드 사용량이 소진되어 agy 관리자로 이어서 처리할게요!'
            : `${to} 관리자로 작업을 이어받을게요!`,
          4,
        );
      }
      break;
    }
    case 'pending':
      activity.update({ alive: true, state: 'waiting' });
      note('sys', `관리자(${m.session ?? activeAgent}) 확인 대기: ${m.detail ?? m.pending?.tool ?? '질문'} → 터미널 탭에서 확인해 주세요`);
      break;
    case 'result':
      if (!m.ok) note('sys', `실패: ${m.error ?? ''}`);
      break;
    case 'message': {
      // tmux 모드: { type: 'message', agent, session, text }
      if (typeof m.text === 'string') {
        const text = m.text.trim();
        if (!text) return;
        const prefix = mode === 'tmux' && m.agent ? `[${m.agent}] ` : '';
        note('admin', `${prefix}${text.replace(/\[emo:\d{1,2}\]\s*/g, '')}`);
        if (ourTurn || readAll.checked) speak(text);
        break;
      }
      // 레거시 SDK 모드: { type: 'message', message: AssistantMessage }
      const msg = m.message;
      if (msg?.type !== 'AssistantMessage' || msg.parent_tool_use_id) return;
      const text = (msg.content ?? [])
        .filter((b: any) => b.type === 'TextBlock' && b.text)
        .map((b: any) => b.text as string)
        .join('\n\n');
      if (!text) return;
      note('admin', text.replace(/\[emo:\d{1,2}\]\s*/g, ''));
      if (ourTurn || readAll.checked) speak(text);
      break;
    }
  }
}

function connectStage() {
  let retry = 1000;
  const open = () => {
    const sock = new WebSocket(wsUrl('/ws/stage'));
    ws = sock;
    sock.onopen = () => {
      retry = 1000;
    };
    sock.onmessage = (e) => {
      try {
        onMessage(JSON.parse(e.data));
      } catch {
        // JSON 아니면 무시
      }
    };
    sock.onclose = (e) => {
      ws = null;
      setReplying(false);
      activity.update({ alive: false });
      setStatus('off', e.code === 4401 ? '토큰 필요 (메인 화면에서 입력)' : '연결 끊김 · 다시 붙는 중');
      if (e.code === 4401 || e.code === 4404) return;
      setTimeout(open, retry);
      retry = Math.min(retry * 2, 15000);
    };
  };
  open();
}

function sendWs(payload: Record<string, unknown>): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    note('sys', '관리자에 안 붙어 있어요');
    return false;
  }
  ws.send(JSON.stringify({ id: `st${Date.now().toString(36)}`, ...payload }));
  return true;
}

// 보냈으면 true (입력창 비우기용)
function sendText(text: string): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    note('sys', '관리자에 안 붙어 있어요');
    return false;
  }
  hush();
  const payload =
    mode === 'tmux'
      ? { type: 'send', text, agent: activeAgent }
      : { type: 'send', text: `${MARK} ${text}`, wait: false };
  sendWs(payload);
  note('me', text);
  showEcho(text);
  return true;
}

for (const a of ['claude', 'agy'] as const) {
  agentBtns[a].addEventListener('click', () => {
    if (mode !== 'tmux' || activeAgent === a) return;
    activeAgent = a;
    renderAdminBar();
    sendWs({ type: 'select', agent: a });
  });
}

adminReviveBtn.addEventListener('click', () => {
  sendWs({ type: 'revive', agent: activeAgent });
  note('sys', `${activeAgent} 관리자 세션 복구 요청…`);
});

adminResetBtn.addEventListener('click', () => {
  sendWs({ type: 'reset_exhausted' });
  note('sys', '클로드 사용량 소진 표시를 해제했습니다');
});

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if (text && sendText(text)) input.value = '';
});
// 음성 입력: 바로 보내기(누르는 동안·계속 듣기는 늘, 버튼은 설정 따라)면 보내고, 아니면 입력창에 이어 붙임
mountMic($('mic'), (text, send) => {
  if (send) {
    sendText(text);
    return;
  }
  input.value = input.value.trim() ? `${input.value.trimEnd()} ${text}` : text;
  input.focus();
}, () => {
  // 호출어: 이름만 불렀을 때 대답 (관리자에겐 안 보냄)
  const reply = WAKE_REPLIES[Math.floor(Math.random() * WAKE_REPLIES.length)];
  hush();
  void say(reply.text, reply.emotion);
}, () => {
  // 사람이 말하기 시작하면 캐릭터는 말을 멈춤 (끼어들기)
  if (stage.agent.busy) hush();
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    form.requestSubmit();
  }
});
stopBtn.addEventListener('click', () => {
  hush();
  if (ws?.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: 'interrupt', id: `st${Date.now().toString(36)}`, ...(mode === 'tmux' ? { agent: activeAgent } : {}) }));
  }
});

void stage.start().catch((e) => note('sys', `캐릭터를 못 불러옴: ${(e as Error).message} (docs/stage.md 의 리소스 준비 참고)`));

api.health().then(
  (h) => {
    const admin = h.admin;
    if (!admin) {
      setStatus('off', '관리자 세션 없음 (CARDINAL_ADMIN 확인)');
      return;
    }
    chatLink.href = `/#s=${encodeURIComponent(admin.name)}`;
    chatLink.textContent = admin.backend === 'sdk' ? `${admin.name} 대화 탭` : `${admin.name} 터미널`;
    connectStage();
  },
  (e) => setStatus('off', e instanceof ApiError && e.status === 401 ? '토큰 필요 (메인 화면에서 입력)' : '서버에 못 붙음'),
);

// PWA: 서비스 워커 등록 (설치 가능 조건). 안 되는 환경(http 도메인 등)이면 그냥 일반 웹페이지로 동작
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
