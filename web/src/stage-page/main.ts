// 스테이지 페이지: 캐릭터(BA-REA 스테이지 모듈)를 이중화 관리자 세션에 붙임 (docs/stage.md).
// claude 관리자 → 아로나, agy 관리자 → 프라나 (동일 스테이지 템플릿에서 모델·모션 데이터만 교체)
import { ApiError, api, currentToken, wsUrl } from '../api';
import { BackgroundLayer, CharacterStage, SpineRenderer, unlockAudio, type CharacterDef, type SpineModel } from '../stage';
import { mountPanelToggle } from '../stage/panelToggle';
import { createActivity } from './activity';
import { createChat } from './chat';
import { aronaCharacter, aronaModel, BACKGROUND } from './arona';
import { ReplyHistory, type Line } from './lines';
import { mountMic, setPlayback, setReplying } from './mic';
import { pranaCharacter, pranaEmotion, pranaModel } from './prana';
import { TtsManager } from './tts/manager';
import { mountTts } from './tts/panel';
import { stagePlayer, type PcmInput } from './tts/player';
import './stage.css';

// 관리자가 스테이지에서 온 말인지 알아보는 표시 (관리자 프롬프트에 같은 말이 있음)
const MARK = '[스테이지]';
const READ_ALL_KEY = 'cardinal.stage.readAll';
const SOUND_KEY = 'cardinal.stage.sound';

type AdminAgent = 'claude' | 'agy' | 'codex';
const ADMIN_AGENTS: readonly AdminAgent[] = ['claude', 'agy', 'codex'];
const isAdminAgent = (a: unknown): a is AdminAgent => ADMIN_AGENTS.includes(a as AdminAgent);

interface StageProfile {
  model: SpineModel;
  character: CharacterDef;
  emotions?: (emotion: number) => string | null;
  wakeReplies: { text: string; emotion: number }[];
  shortLabel: string;
}

const PROFILES: Record<AdminAgent, StageProfile> = {
  claude: {
    model: aronaModel,
    character: aronaCharacter,
    wakeReplies: [
      { text: '네, 선생님! 말씀하세요.', emotion: 20 },
      { text: '부르셨어요, 선생님?', emotion: 2 },
      { text: '네! 듣고 있어요.', emotion: 3 },
    ],
    shortLabel: 'Claude · 아로나',
  },
  agy: {
    model: pranaModel,
    character: pranaCharacter,
    emotions: pranaEmotion,
    wakeReplies: [
      { text: '네, 선생님. 말씀하십시오.', emotion: 15 },
      { text: '부르셨습니까, 선생님?', emotion: 2 },
      { text: '프라나, 수신 중입니다.', emotion: 3 },
    ],
    shortLabel: 'agy · 프라나',
  },
  // 코덱스 전용 스파인 리소스는 아직 없음 → 아로나 모델에 이름·대사만 코덱스 (docs/stage.md "캐릭터")
  codex: {
    model: aronaModel,
    character: { ...aronaCharacter, name: '코덱스' },
    wakeReplies: [
      { text: '네, 선생님. 코덱스입니다. 말씀하세요.', emotion: 20 },
      { text: '부르셨어요, 선생님?', emotion: 2 },
      { text: '코덱스, 듣고 있어요.', emotion: 3 },
    ],
    shortLabel: 'codex · 코덱스',
  },
};

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const statusDot = $<HTMLSpanElement>('status-dot');
const statusText = $<HTMLSpanElement>('status-text');
const log = $<HTMLDivElement>('log');
const form = $<HTMLFormElement>('say');
const input = $<HTMLTextAreaElement>('say-text');
const stopBtn = $<HTMLButtonElement>('stop');
const stopPlayback = $<HTMLButtonElement>('stop-playback');
const replayLast = $<HTMLButtonElement>('replay-last');
const readAll = $<HTMLInputElement>('read-all');
const soundBox = $<HTMLInputElement>('sound');
const chatLink = $<HTMLAnchorElement>('chat-link');
// 카디널 타일 화면의 칸 안에 끼워 넣어 열린 경우 (?embed=1): 카디널로 가는 링크는 숨김
if (new URLSearchParams(location.search).has('embed')) chatLink.hidden = true;
const echo = $<HTMLDivElement>('echo');
const adminBar = $<HTMLDivElement>('admin-bar');
const adminReviveBtn = $<HTMLButtonElement>('admin-revive');
const adminResetBtn = $<HTMLButtonElement>('admin-reset');
const agentBtns = {
  claude: adminBar.querySelector<HTMLButtonElement>('button[data-agent="claude"]')!,
  agy: adminBar.querySelector<HTMLButtonElement>('button[data-agent="agy"]')!,
  codex: adminBar.querySelector<HTMLButtonElement>('button[data-agent="codex"]')!,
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

const chat = createChat(log);
const note = (who: 'me' | 'admin' | 'sys' | 'failover', text: string, agent?: string) => chat.add(who, text, agent);

// 대화 패널: 넓은 화면은 처음부터 열고(캐릭터 무대가 왼쪽으로 줄어듦), 좁은 화면(모바일·좁은 창·타일 칸)은
// 접어서 캐릭터를 먼저 보여 줌. 오른쪽 위 버튼(H)으로 접고 열기 (body.chat-open, stage.css)
const narrow = window.matchMedia('(max-width: 700px)');
const panelToggle = mountPanelToggle([$('panel')], (visible) => document.body.classList.toggle('chat-open', visible), {
  visible: !narrow.matches,
  label: (v) => (v ? '✕ 대화 닫기' : '☰ 대화'),
  title: (v) => (v ? '대화 패널 접기 (H)' : '대화 패널 열기 (H)'),
});
// 폭이 좁은 쪽 ↔ 넓은 쪽으로 넘어가면 그쪽 기본값으로 (창 크기 조절, 기기 회전)
narrow.addEventListener('change', () => panelToggle.set(!narrow.matches));

// 입력창 높이(--say-h): 말풍선·내 말 표시·좁은 화면에서 열린 패널이 입력창을 피해 그 위에 오게
new ResizeObserver(() => {
  document.documentElement.style.setProperty('--say-h', `${Math.ceil(form.getBoundingClientRect().height)}px`);
}).observe(form);

// 입력칸 높이: 글 길이에 따라 늘어나고 최대 160px
function fitInput() {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 160)}px`;
}
input.addEventListener('input', fitInput);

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

// ---- 음성 (ZONOS3-Mini 스트리밍 TTS, docs/stage.md "목소리") ----
const tts = new TtsManager();
void tts.init();
// 소리가 있는 대사는 끝나고 잠깐만 쉬고 다음 줄 (기본 0.8초는 말이 끊겨 들림)
const TTS_HOLD_MS = 250;

// ---- 동적 캐릭터 스테이지 (동일 템플릿: claude = 아로나, agy = 프라나, codex = 코덱스(아로나 모델)) ----
let stage: CharacterStage | null = null;
let mountedAgent: AdminAgent | null = null;
let stageReady: Promise<void> = Promise.resolve();
let speechGen = 0; // hush/교체 시 이전 대기 대사 무효화
let waiting = 0; // 캐릭터 준비를 기다리는 대사
const replies = new ReplyHistory();
let activity: ReturnType<typeof createActivity> | null = null;

function updatePlaybackButtons() {
  const busy = waiting > 0 || !!stage?.agent.busy;
  stopPlayback.hidden = !busy;
  replayLast.hidden = busy;
  replayLast.disabled = busy || !replies.last.length;
}

/** 말 끊기: 지금 대사와 기다리는 대사, 생성 중인 음성까지 */
function hush() {
  speechGen += 1;
  waiting = 0;
  stage?.agent.interrupt();
  tts.stopAll();
  setPlayback(false);
  updatePlaybackButtons();
}

function switchCharacter(agent: AdminAgent) {
  if (mountedAgent === agent && stage) return;
  const profile = PROFILES[agent];
  hush();
  stage?.destroy();
  mountedAgent = agent;

  const nextRenderer = new SpineRenderer(profile.model);
  const nextStage = new CharacterStage({
    container: $('stage'),
    character: profile.character,
    renderer: nextRenderer,
    background: new BackgroundLayer([{ image: BACKGROUND, depth: 0.5 }], 20),
    // 음성(TTS): 생성 중인 PCM 을 빈틈 없이 이어 재생, 소리 크기로 입 모양 (tts/player.ts)
    agent: { player: stagePlayer, emotions: profile.emotions },
  });
  stage = nextStage;
  nextStage.agent.on('start', ({ event }) => {
    if (stage === nextStage) setPlayback(!!event.audio);
  });
  nextStage.agent.on('busy', (busy) => {
    if (stage !== nextStage) return;
    if (!busy) setPlayback(false);
    updatePlaybackButtons();
  });
  updatePlaybackButtons();

  const anchor = $('stage').querySelector<HTMLElement>('.ba-stage__character')!;
  if (!activity) {
    activity = createActivity({ anchor, sound: () => soundBox.checked, baseTitle: document.title });
  } else {
    activity.setAnchor(anchor);
  }
  // 개발자 도구에서 만져 보기용
  Object.assign(window, { stage: nextStage, renderer: nextRenderer, tts, activity, switchCharacter });

  stageReady = nextStage
    .start()
    .catch((e) =>
      note('sys', `${profile.character.name} 캐릭터를 못 불러옴: ${(e as Error).message} (docs/stage.md 의 리소스 준비 참고)`),
    );
}

/** 대사 한 줄: 캐릭터 전환 중이면 준비된 뒤 재생, 말할 수 있으면 음성도 같이 */
async function say(line: Line, options?: { preview?: PcmInput; reply?: Line[] }) {
  const { text, emotion } = line;
  const { preview, reply } = options ?? {};
  const gen = speechGen;
  waiting++;
  updatePlaybackButtons();
  await stageReady;
  if (gen !== speechGen || !stage) {
    await preview?.stream.cancel().catch(() => {});
    return;
  }
  waiting--;
  const audio = preview ?? tts.line(text, reply && { reply, line });
  const result = await stage.agent.play({ text, emotion, audio, holdMs: audio ? TTS_HOLD_MS : undefined });
  if (result.interrupted && preview && !preview.stream.locked) await preview.stream.cancel().catch(() => {});
}

mountTts($('tts'), tts, (text, audio) => void say({ text, emotion: null }, { preview: audio }));

stopPlayback.addEventListener('click', () => {
  replies.stop();
  hush();
});
replayLast.addEventListener('click', () => {
  if (replayLast.disabled) return;
  void unlockAudio().catch(() => {});
  for (const line of replies.last) void say(line, { reply: replies.last });
});

// ---- 관리자 세션 연결 (/ws/stage: tmux 다중화 claude+agy+codex 또는 레거시 SDK) ----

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
  for (const a of ADMIN_AGENTS) {
    const btn = agentBtns[a];
    const info = agentsInfo[a];
    btn.classList.toggle('on', activeAgent === a);
    btn.classList.toggle('exhausted', !!info?.exhausted);
    const dot = btn.querySelector('.dot');
    if (dot) dot.className = dotClass(info);
    const label = PROFILES[a].shortLabel;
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
  for (const line of replies.append(text)) void say(line, { reply: replies.last });
  updatePlaybackButtons();
}

const agentLabel = (a: string | undefined) => (isAdminAgent(a) ? PROFILES[a].character.name : (a ?? '관리자'));

function applyAdminState(m: any) {
  if (m.mode === 'tmux' || m.mode === 'sdk') mode = m.mode;
  if (isAdminAgent(m.active)) activeAgent = m.active;
  if (m.agents) agentsInfo = m.agents;
  switchCharacter(activeAgent);
  renderAdminBar();

  const s = m.status ?? m;
  activity?.update(s);
  chat.typing(!!s.alive && s.state === 'busy');
  stopBtn.hidden = !(s.alive && s.state === 'busy');
  const tag = mode === 'tmux' ? `[${PROFILES[activeAgent].character.name}] ` : '';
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
      if (e.prompt) note('me', String(e.prompt).replace(MARK, '').trim());
      const clean = String(e.reply || '').replace(/\[emo:\d{1,2}\]\s*/g, '').trim();
      if (clean) {
        note('admin', clean, agentLabel(e.agent));
        replies.append(String(e.reply));
      }
    }
  }
  updatePlaybackButtons();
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
      if (isAdminAgent(m.agent)) {
        activeAgent = m.agent;
        switchCharacter(activeAgent);
        renderAdminBar();
      }
      replies.begin();
      setReplying(ourTurn); // 호출어: 스테이지 턴이 도는 동안과 끝난 뒤 잠깐은 이름 없이 받음
      break;
    case 'turn':
      replies.finish();
      ourTurn = false;
      setReplying(false);
      break;
    case 'failover': {
      const from: AdminAgent = isAdminAgent(m.from) ? m.from : 'claude';
      const to: AdminAgent = isAdminAgent(m.to) ? m.to : 'agy';
      const reason = m.reason ? ` (${m.reason})` : '';
      note('failover', `⚡ ${PROFILES[from].character.name}(${from}) → ${PROFILES[to].character.name}(${to}) 작업 승계${reason}`);
      activeAgent = to;
      switchCharacter(to);
      renderAdminBar();
      if (m.prompt) {
        void say({
          text: from === 'claude' && to === 'agy'
            ? '클로드 사용량이 소진되어 프라나가 이어서 처리하겠습니다.'
            : `${PROFILES[to].character.name}가 작업을 이어받겠습니다.`,
          emotion: 4,
        });
      }
      break;
    }
    case 'pending':
      activity?.update({ alive: true, state: 'waiting' });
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
        note('admin', text.replace(/\[emo:\d{1,2}\]\s*/g, ''), mode === 'tmux' ? agentLabel(m.agent ?? activeAgent) : agentLabel(undefined));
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
      note('admin', text.replace(/\[emo:\d{1,2}\]\s*/g, ''), agentLabel(undefined));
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
      ourTurn = false;
      replies.finish();
      setReplying(false);
      activity?.update({ alive: false });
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
  const payload =
    mode === 'tmux'
      ? { type: 'send', text, agent: activeAgent }
      : { type: 'send', text: `${MARK} ${text}`, wait: false };
  sendWs(payload);
  note('me', text);
  chat.toBottom();
  showEcho(text);
  return true;
}

for (const a of ADMIN_AGENTS) {
  agentBtns[a].addEventListener('click', () => {
    if (mode !== 'tmux' || activeAgent === a) return;
    activeAgent = a;
    switchCharacter(a);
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
  if (text && sendText(text)) {
    input.value = '';
    fitInput();
  }
});
// 음성 입력: 바로 보내기(누르는 동안·계속 듣기는 늘, 버튼은 설정 따라)면 보내고, 아니면 입력창에 이어 붙임
mountMic($('mic'), (text, send) => {
  if (send) {
    sendText(text);
    return;
  }
  input.value = input.value.trim() ? `${input.value.trimEnd()} ${text}` : text;
  fitInput();
  input.focus();
}, () => {
  // 호출어: 이름만 불렀을 때 대답 (관리자에겐 안 보냄)
  const list = PROFILES[activeAgent].wakeReplies;
  const reply = list[Math.floor(Math.random() * list.length)];
  void say(reply);
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    form.requestSubmit();
  }
});
stopBtn.addEventListener('click', () => {
  sendWs({ type: 'interrupt', ...(mode === 'tmux' ? { agent: activeAgent } : {}) });
});

api.health().then(
  (h) => {
    const admin = h.admin;
    const initial: AdminAgent = admin && isAdminAgent(admin.active) ? admin.active : 'claude';
    activeAgent = initial;
    switchCharacter(initial);
    if (!admin) {
      setStatus('off', '관리자 세션 없음 (CARDINAL_ADMIN 확인)');
      return;
    }
    chatLink.href = `/#s=${encodeURIComponent(admin.name)}`;
    chatLink.textContent = admin.backend === 'sdk' ? `${admin.name} 대화 탭` : `${admin.name} 터미널`;
    connectStage();
  },
  (e) => {
    switchCharacter('claude');
    setStatus('off', e instanceof ApiError && e.status === 401 ? '토큰 필요 (메인 화면에서 입력)' : '서버에 못 붙음');
  },
);

// PWA: 서비스 워커 등록 (설치 가능 조건). 안 되는 환경(http 도메인 등)이면 그냥 일반 웹페이지로 동작
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
