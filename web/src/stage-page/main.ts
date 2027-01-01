// 스테이지 페이지: 캐릭터(BA-REA 스테이지 모듈)마다 채널 하나 (claude → 아로나, agy → 프라나, codex → 코덱스).
// 슬랙·디스코드처럼 라우트로 이어진 세션과 메시지만 주고받음 (/ws/stage, docs/stage.md)
import { ApiError, api, authUrl, currentToken, storedToken, wsUrl, type StageUpload } from '../api';
import { BackgroundLayer, CharacterStage, SpineRenderer, unlockAudio, type CharacterDef, type SpineModel } from '../stage';
import { mountPanelToggle } from '../stage/panelToggle';
import { appChannel, onAppChannel, takeUrlChannel } from './app';
import { mountAttach } from './attach';
import { mountConsole } from './console';
import { createChat, type Chat, type ChatFile, type Row } from './chat';
import { aronaCharacter, aronaModel, BACKGROUND } from './arona';
import { driveChanged, mountDrive } from './drive';
import { ReplyHistory, type Line } from './lines';
import { mountMic, setPlayback, setReplying } from './mic';
import { createNotifier } from './notify';
import { pranaCharacter, pranaEmotion, pranaModel } from './prana';
import { mediaReady, playingMedia, unlockMedia } from '../asr/route';
import { TtsManager } from './tts/manager';
import { mountTts } from './tts/panel';
import { stagePlayer, type PcmInput } from './tts/player';
import { mountViewer, plainClick } from './viewer';
import './stage.css';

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

const notifier = createNotifier({ sound: () => soundBox.checked, baseTitle: document.title });

// 채널마다 대화 목록·다시 듣기를 따로 둠. 화면엔 고른 채널 것만
interface ChannelView {
  list: HTMLElement;
  chat: Chat;
  replies: ReplyHistory;
}
const views = Object.fromEntries(
  ADMIN_AGENTS.map((a): [AdminAgent, ChannelView] => {
    const list = document.createElement('div');
    list.className = 'st-log';
    list.setAttribute('role', 'log');
    list.setAttribute('aria-live', 'polite');
    list.hidden = true;
    log.append(list);
    return [a, { list, chat: createChat(list), replies: new ReplyHistory() }];
  }),
) as unknown as Record<AdminAgent, ChannelView>;
let activeAgent: AdminAgent = 'claude';
const note = (text: string) => views[activeAgent].chat.add('sys', text);

// 대화 패널: 넓은 화면은 처음부터 열고(캐릭터 무대가 왼쪽으로 줄어듦), 좁은 화면(모바일·좁은 창·타일 칸)은
// 접어서 캐릭터를 먼저 보여 줌. 오른쪽 위 버튼(H)으로 접고 열기 (body.chat-open, stage.css)
const narrow = window.matchMedia('(max-width: 700px)');
const panelToggle = mountPanelToggle([$('panel')], (visible) => {
  document.body.classList.toggle('chat-open', visible);
  // 처음 만들 때는 드라이브 패널이 아직 없음 (아래에서 폭에 맞게 만듦)
  if (visible && document.body.classList.contains('drive-open') && !roomy.matches) driveToggle.set(false);
}, {
  visible: !narrow.matches,
  label: (v) => (v ? '✕ 대화 닫기' : '☰ 대화'),
  title: (v) => (v ? '대화 패널 접기 (H)' : '대화 패널 열기 (H)'),
});
// 왼쪽 드라이브 패널: 대화 패널과 같은 방식. 둘 다 펼쳐도 캐릭터 자리가 남는 폭에서만 처음부터 열고,
// 그보다 좁으면 하나를 열 때 다른 하나를 접음
const roomy = window.matchMedia('(min-width: 1100px)');
let driveMounted = false;
const driveToggle = mountPanelToggle([$('drive-panel')], (visible) => {
  document.body.classList.toggle('drive-open', visible);
  if (!visible) return;
  if (!driveMounted) mountDrive($('drive'));
  driveMounted = true;
  if (!roomy.matches) panelToggle.set(false);
}, {
  visible: roomy.matches,
  label: (v) => (v ? '✕ 드라이브 닫기' : '📁 드라이브'),
  title: (v) => (v ? '드라이브 패널 접기 (D)' : '드라이브 패널 열기 (D)'),
  key: 'd',
  className: 'drive-toggle',
});
// 폭이 좁은 쪽 ↔ 넓은 쪽으로 넘어가면 그쪽 기본값으로 (창 크기 조절, 기기 회전)
narrow.addEventListener('change', () => panelToggle.set(!narrow.matches));
roomy.addEventListener('change', () => {
  driveToggle.set(roomy.matches);
  panelToggle.set(!narrow.matches);
});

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

function setStatus(kind: 'ok' | 'off', text: string) {
  statusDot.className = `dot ${kind}`;
  statusText.textContent = text;
}

/** 첫 화면인데 토큰이 없음: 입력은 콘솔이 받으므로 그 링크가 보이게. 콘솔을 닫으면 새 토큰으로 다시 시작함 */
function needToken() {
  setStatus('off', '토큰 필요');
  chatLink.textContent = '콘솔에서 토큰 입력';
  panelToggle.set(true);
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
let waiting = 0; // 캐릭터 준비나 미리보기 재생이 끝나기를 기다리는 대사
let clip: { idle: Promise<void>; end: () => void } | null = null; // 미리보기에서 영상·음성이 소리를 내는 중

function updatePlaybackButtons() {
  const busy = waiting > 0 || !!stage?.agent.busy;
  stopPlayback.hidden = !busy;
  replayLast.hidden = busy;
  replayLast.disabled = busy || !views[activeAgent].replies.last.length;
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

  // 개발자 도구에서 만져 보기용
  Object.assign(window, { stage: nextStage, renderer: nextRenderer, tts, switchCharacter });

  stageReady = nextStage
    .start()
    .catch((e) =>
      note(`${profile.character.name} 캐릭터를 못 불러옴: ${(e as Error).message} (docs/stage.md 의 리소스 준비 참고)`),
    )
    .then(() => {});
}

/** 대사 한 줄: 캐릭터 전환 중이면 준비된 뒤 재생, 말할 수 있으면 음성도 같이 */
async function say(line: Line, options?: { preview?: PcmInput; reply?: Line[]; channel?: AdminAgent }) {
  const { text, emotion } = line;
  const { preview, reply, channel = activeAgent } = options ?? {};
  const gen = speechGen;
  waiting++;
  updatePlaybackButtons();
  await stageReady;
  while (clip && (preview || tts.enabled)) await clip.idle; // 영상과 겹쳐 말하지 않음
  if (gen !== speechGen || !stage) {
    await preview?.stream.cancel().catch(() => {});
    return;
  }
  waiting--;
  const audio = preview ?? tts.line(text, channel, reply && { reply, line });
  const result = await stage.agent.play({ text, emotion, audio, holdMs: audio ? TTS_HOLD_MS : undefined });
  if (result.interrupted && preview && !preview.stream.locked) await preview.stream.cancel().catch(() => {});
}

unlockMedia();
const voiceChannels = ADMIN_AGENTS.map((id) => ({ id, label: PROFILES[id].shortLabel }));
mountTts($('tts'), tts, voiceChannels, (text, audio) => void say({ text, emotion: null }, { preview: audio }));

stopPlayback.addEventListener('click', () => {
  hush();
});
replayLast.addEventListener('click', () => {
  if (replayLast.disabled) return;
  void unlockAudio().catch(() => {});
  const { last } = views[activeAgent].replies;
  for (const line of last) void say(line, { reply: last });
});

// ---- 스테이지 채널 연결 (/ws/stage) ----

interface ChannelInfo {
  channel: AdminAgent;
  sessions: string[]; // 라우트로 이어져 있고 살아 있는 세션
  connected: boolean;
}
interface Delivery {
  status: 'pending' | 'sent' | 'failed';
  error?: string | null;
}
interface StageMessage {
  id: string;
  from: 'user' | 'session';
  text: string;
  event_id: string | null; // 답장이면 그 이벤트, 세션이 먼저 한 말이면 null
  files: ChatFile[];
  delivery?: Delivery | null;
}

let ws: WebSocket | null = null;
let channels: Partial<Record<AdminAgent, ChannelInfo>> = {};
let admins: Partial<Record<AdminAgent, string>> = {}; // 채널 기본 관리자 세션 이름 (복구 버튼용)
let unread = new Set<AdminAgent>();
let seen = new Set<string>(); // 그린 메시지 ID (다시 붙었을 때 겹치지 않게)
const sentRows = new Map<string, Row>(); // client_id·요청 ID → 내가 방금 보낸 줄
const eventRows = new Map<string, { row: Row; status?: string }>(); // 이벤트 ID → 줄 (전달 결과 표시)

function renderChannels() {
  for (const a of ADMIN_AGENTS) {
    const btn = agentBtns[a];
    const info = channels[a];
    btn.classList.toggle('on', activeAgent === a);
    btn.classList.toggle('unread', unread.has(a));
    btn.setAttribute('aria-pressed', String(activeAgent === a));
    btn.querySelector('.dot')!.className = info?.connected ? 'dot ok' : 'dot off';
    btn.title = info?.connected ? `연결된 세션: ${info.sessions.join(', ')}` : '연결된 세션 없음';
    views[a].list.hidden = activeAgent !== a;
  }
  const cur = channels[activeAgent];
  adminReviveBtn.hidden = !cur || cur.connected || !admins[activeAgent];
  const name = cur?.sessions[0];
  chatLink.href = name ? `/console#s=${encodeURIComponent(name)}` : '/console';
  chatLink.textContent = name ? `${name} 열기` : '콘솔';
  if (cur) setStatus(cur.connected ? 'ok' : 'off', cur.connected ? '연결됨' : '연결된 세션 없음');
}

function selectChannel(a: AdminAgent) {
  activeAgent = a;
  unread.delete(a);
  appChannel(a);
  tts.setChannel(a);
  switchCharacter(a);
  renderChannels();
  updatePlaybackButtons();
  views[a].chat.toBottom();
}

function showDelivery(row: Row, d: Delivery) {
  if (d.status === 'pending') row.state('전달 중…');
  else if (d.status === 'sent') row.state('전달됨');
  else row.state(`전달 실패: ${/waiting$/.test(d.error ?? '') ? '세션이 터미널에서 확인을 기다리는 중' : (d.error ?? '')}`, true);
}

// 보낸 말의 답을 기다리는 동안은 호출어 없이 받음. 답이 안 오면 이만큼 뒤에 그만둠
const REPLY_WAIT_MS = 120_000;
let awaiting: number | undefined;
function awaitReply(on: boolean) {
  clearTimeout(awaiting);
  setReplying(on);
  if (on) awaiting = window.setTimeout(() => setReplying(false), REPLY_WAIT_MS);
}

const withAuth = (files: ChatFile[]) => files.map((f) => ({ ...f, url: authUrl(f.url) }));
const shownText = (text: string) => text.replace(/\[emo:\d{1,2}\]\s*/g, '').trim();

/** 메시지 한 줄 그리기. 지난 기록과 실시간이 같이 씀 */
function draw(a: AdminAgent, m: StageMessage) {
  seen.add(m.id);
  const { chat } = views[a];
  if (m.from === 'user') {
    const row = chat.add('me', m.text, undefined, withAuth(m.files));
    eventRows.set(m.id, { row, status: m.delivery?.status });
    if (m.delivery?.status === 'failed') showDelivery(row, m.delivery);
    return;
  }
  const files = withAuth(m.files);
  const text = shownText(m.text);
  if (text || files.length) chat.add('admin', text, PROFILES[a].character.name, files);
}

function onStageMessage(a: AdminAgent, m: StageMessage, clientId?: string) {
  if (seen.has(m.id)) return;
  const mine = clientId ? sentRows.get(clientId) : undefined;
  if (mine) {
    // 이 창에서 보낸 말: 이미 그려 놨으니 이벤트 ID 만 이어 둠
    seen.add(m.id);
    eventRows.set(m.id, { row: mine, status: m.delivery?.status });
    if (m.delivery) {
      showDelivery(mine, m.delivery);
      if (m.delivery.status === 'failed') awaitReply(false);
    }
    return;
  }
  draw(a, m);
  if (m.from !== 'session') return;
  const lines = views[a].replies.add(m.text);
  notifier.message();
  if (a === activeAgent) awaitReply(false);
  else {
    unread.add(a);
    renderChannels();
  }
  if (a === activeAgent || readAll.checked) for (const line of lines) void say(line, { reply: lines, channel: a });
  updatePlaybackButtons();
}

function onHello(m: any) {
  admins = m.admins ?? {};
  if (m.upload) attach.setLimits(m.upload);
  // 다시 붙었을 때도 서버 기록으로 새로 그림 (끊긴 사이 온 말까지. 소리로는 안 읽음)
  seen = new Set();
  sentRows.clear();
  eventRows.clear();
  for (const a of ADMIN_AGENTS) {
    views[a].chat.clear();
    for (const msg of (m.history?.[a] ?? []) as StageMessage[]) {
      draw(a, msg);
      if (msg.from === 'session') views[a].replies.add(msg.text);
    }
    views[a].chat.toBottom();
  }
  onChannels(m.channels);
  updatePlaybackButtons();
}

function onChannels(list: ChannelInfo[] | undefined) {
  channels = Object.fromEntries((list ?? []).map((c) => [c.channel, c]));
  renderChannels();
}

function onMessage(m: any) {
  switch (m.type) {
    case 'hello':
      onHello(m);
      break;
    case 'channels':
      onChannels(m.channels);
      break;
    case 'message':
      if (isAdminAgent(m.channel)) onStageMessage(m.channel, m.message, m.client_id);
      break;
    case 'delivery': {
      const e = eventRows.get(m.event_id);
      // 여러 세션이 받는 채널이면 하나라도 받았으면 전달된 것
      if (!e || e.status === 'sent') break;
      e.status = m.status;
      showDelivery(e.row, m);
      if (m.status === 'failed' && m.channel === activeAgent) awaitReply(false);
      break;
    }
    case 'drive':
      driveChanged(m.path);
      break;
    case 'result': {
      const row = sentRows.get(m.id);
      if (m.ok) break;
      if (row) {
        row.state(`전달 실패: ${m.error ?? ''}`, true);
        awaitReply(false);
      } else note(`실패: ${m.error ?? ''}`);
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
      let m: unknown;
      try {
        m = JSON.parse(e.data);
      } catch {
        return; // JSON 아니면 무시
      }
      onMessage(m);
    };
    sock.onclose = (e) => {
      ws = null;
      awaitReply(false);
      if (e.code === 4401) return needToken();
      setStatus('off', '연결 끊김 · 다시 붙는 중');
      setTimeout(open, retry);
      retry = Math.min(retry * 2, 15000);
    };
  };
  open();
}

let sendSeq = 0;
const newId = () => `${Date.now().toString(36)}-${(sendSeq++).toString(36)}-${Math.random().toString(36).slice(2, 8)}`;

function sendWs(payload: Record<string, unknown>): boolean {
  if (!ws || ws.readyState !== WebSocket.OPEN) {
    note('서버에 안 붙어 있어요');
    return false;
  }
  ws.send(JSON.stringify({ id: newId(), channel: activeAgent, ...payload }));
  return true;
}

const attach = mountAttach($('say-files'), $('say-attach'), $<HTMLInputElement>('say-file'), input);

function post(channel: AdminAgent, text: string, files: StageUpload[] = []): boolean {
  const id = newId();
  if (!sendWs({ type: 'send', channel, text, attachments: files.map((f) => f.path), id, client_id: id })) return false;
  const { chat } = views[channel];
  sentRows.set(id, chat.add('me', text, undefined, withAuth(files)));
  chat.toBottom();
  if (channel === activeAgent) awaitReply(true);
  showEcho([text, files.length && `📎 ${files.length}개`].filter(Boolean).join(' '));
  return true;
}

/** 글이나 음성으로 한 말. 붙여 둔 파일이 있으면 같이 감. 보냈으면 true (입력창 비우기용) */
function sendText(text: string): boolean {
  if (!attach.ready) return post(activeAgent, text);
  if (ws?.readyState !== WebSocket.OPEN) {
    note('서버에 안 붙어 있어요');
    return false;
  }
  void sendWithFiles(activeAgent, text);
  return true;
}

async function sendWithFiles(channel: AdminAgent, text: string) {
  const up = await attach.upload(channel).catch(() => null); // 이유는 칩 아래에 나옴
  if (up && post(channel, text, up.files)) return up.done();
  // 못 보냄: 파일은 입력창에 남아 있으니 한 말도 되돌려 놓음
  input.value = [text, input.value.trim()].filter(Boolean).join('\n');
  fitInput();
}

function openChannel(a: AdminAgent) {
  if (activeAgent === a) return;
  awaitReply(false);
  selectChannel(a);
  if (ws?.readyState === WebSocket.OPEN) sendWs({ type: 'select' });
}
for (const a of ADMIN_AGENTS) agentBtns[a].addEventListener('click', () => openChannel(a));

// 콘솔은 페이지를 옮기지 않고 위에 덮어 엶 (console.ts). 새 탭·새 창으로 여는 클릭은 링크 그대로
const consoleOverlay = mountConsole($('console'), () => {
  // 콘솔에서 토큰을 넣거나 바꿨으면 이 페이지의 연결·쿠키도 새 토큰으로 다시 시작해야 함
  const stored = storedToken();
  if (stored && stored !== token) location.reload();
});
chatLink.addEventListener('click', (e) => {
  if (!plainClick(e)) return;
  e.preventDefault();
  consoleOverlay.open(channels[activeAgent]?.sessions[0] ?? null);
});

// 대화 첨부·드라이브 파일 미리보기. 영상·음성 소리가 나는 동안은 답변 음성과 같은 규칙으로 마이크를 쉬고(스피커 소리를 안 받아 적게),
// 읽던 답변은 멈추고(↻ 로 다시 들음) 그사이 온 답변은 재생이 멈춘 뒤에 읽는다
const viewer = mountViewer($('viewer'), (on) => {
  if (on) {
    let end!: () => void;
    clip = { idle: new Promise((resolve) => (end = resolve)), end };
    setPlayback(true, 'media');
    hush();
    return playingMedia() ? mediaReady() : undefined;
  }
  setPlayback(false, 'media');
  clip?.end();
  clip = null;
});

// 앱의 답변 알림을 눌러 들어옴: 그 채널로 바꾸고, 온 글을 바로 읽게 대화 패널을 엶
onAppChannel((a) => {
  if (!isAdminAgent(a)) return;
  consoleOverlay.close();
  viewer.close();
  openChannel(a);
  panelToggle.set(true);
});
const urlChannel = takeUrlChannel();
if (isAdminAgent(urlChannel)) panelToggle.set(true);

adminReviveBtn.addEventListener('click', () => {
  if (sendWs({ type: 'revive' })) note(`${admins[activeAgent]} 세션 복구 요청…`);
});

form.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = input.value.trim();
  if ((text || attach.ready) && sendText(text)) {
    input.value = '';
    fitInput();
  }
});
// 음성 입력: 바로 보내기(누르는 동안·계속 듣기는 늘, 버튼은 설정 따라)면 보내고, 아니면 입력창에 이어 붙임
mountMic($('mic'), (text, send) => {
  if (send) return sendText(text);
  input.value = input.value.trim() ? `${input.value.trimEnd()} ${text}` : text;
  fitInput();
  input.focus();
  return false;
}, () => {
  // 호출어: 이름만 불렀을 때 대답 (세션에는 안 보냄)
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
api.health().then(
  (h) => {
    selectChannel(isAdminAgent(urlChannel) ? urlChannel : isAdminAgent(h.admin?.active) ? h.admin.active : 'claude');
    connectStage();
  },
  (e) => {
    selectChannel(isAdminAgent(urlChannel) ? urlChannel : 'claude');
    if (e instanceof ApiError && e.status === 401) needToken();
    else {
      setStatus('off', '서버에 못 붙음 · 다시 붙는 중');
      connectStage();
    }
  },
);

// PWA: 서비스 워커 등록 (설치 가능 조건). 안 되는 환경(http 도메인 등)이면 그냥 일반 웹페이지로 동작
if ('serviceWorker' in navigator && window.isSecureContext) {
  navigator.serviceWorker.register('/sw.js').catch(() => {});
}
