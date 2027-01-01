import { createHmac, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CARDINAL_HOME, ROOT, SESSIONS_DIR, WORKSPACE, hookDir, tmuxName, transcriptPath } from './paths.js';
import {
  listNames,
  readMeta,
  readState,
  removeSession,
  stateDir,
  writeMeta,
  writeState,
  type Role,
  type SessionMeta,
  type SessionState,
  type SessionStateFile,
} from './store.js';
import { withLock } from './lock.js';
import * as tmux from './tmux.js';
import * as agy from './agy.js';
import * as codex from './codex.js';
import { interruptedAt, lastTurn, readTurns, type Turn } from './transcript.js';

const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/;

const shq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------- 생성 ----------

const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Notification', 'Stop', 'SessionEnd'];
const TOOL_EVENTS = new Set(['PreToolUse', 'PostToolUse']);

// 훅 폴더를 명령 인자로 박음 → 이 claude 프로세스의 훅은 평생 이 폴더만 씀
function hookSettings(dir: string) {
  const command = `${shq(process.execPath)} ${shq(path.join(ROOT, 'dist', 'hook.js'))} ${shq(dir)}`;
  return {
    hooks: Object.fromEntries(
      HOOK_EVENTS.map((ev) => [
        ev,
        [{ matcher: TOOL_EVENTS.has(ev) ? '*' : undefined, hooks: [{ type: 'command', command, timeout: 10 }] }],
      ]),
    ),
  };
}

// Bash 도구는 사용자 셸 프로필로 PATH를 다시 잡아서 세션에 넣어준 PATH가 안 먹음 → 프롬프트에 절대경로 박음
const CLI = shq(path.join(ROOT, 'bin', 'cardinal'));

// 서버 없이 띄운 세션 (사람이 CLI 로 직접 쓰는 경우): 모델도 CLI 로 카디널을 다룸
const COMMON_PROMPT = (name: string, role: Role) => `
너는 카디널(Cardinal)이 띄운 tmux-Claude Code 세션 "${name}" 이고 레벨은 ${role} 이다.
세션 제어 CLI는 ${CLI} 이다 (\`${CLI} help\` 참고). 아래에서 \`cardinal\` 은 이 경로를 뜻한다.

\`[cardinal:event <이벤트ID>]\` 로 시작하는 메시지는 외부 채널(디스코드·슬랙 등)에서 온 이벤트다.
그 이벤트에 답할 때는 터미널에 쓰는 것만으로는 전달되지 않는다. 반드시 아래 도구로 보내라:
  \`cardinal reply <이벤트ID> "<답장 텍스트>" [--file <경로>]...\`
  - 긴 텍스트는 \`cardinal reply <이벤트ID> - <<'EOF' ... EOF\` 처럼 stdin으로
  - 이미지/파일은 --file 로 첨부 (최대 10개, 각 10MB). 이벤트 첨부파일은 메시지에 적힌 로컬 경로에 있다
이벤트 메시지에 \`이전 대화:\` 줄이 있으면 맥락이 필요할 때 \`cardinal history <이벤트ID> [n]\` 으로 그 채널의 지난 대화를 한 번에 n개 불러올 수 있다 (줄에 적힌 최대 개수까지).
`;

const MASTER_PROMPT = `
너는 마스터 세션이다. 작업을 나눌 때는 Claude Code 내장 서브 에이전트(Agent/Task 도구)나 워크플로 대신
\`cardinal new <이름> --prompt "<지시>" --wait\` 로 독립 워커 세션을 띄워서 맡겨라.
워커는 기본으로 너와 같은 작업 폴더에서 뜬다. 다른 폴더가 필요하면 \`--cwd <경로>\` (처음 쓰는 폴더면 \`--trust\` 도 같이).
사용자가 서브 에이전트를 쓰라고 따로 요청한 경우에만 예외.
- 지시 추가: \`cardinal send <이름> "<메시지>" --wait\` (마지막 응답이 출력됨)
- 상태 확인: \`cardinal ls\`, \`cardinal status <이름>\`
- 결과 확인: \`cardinal report <이름>\` (살아있는지 + 작업중/완료 + 마지막 턴 응답 전체), \`cardinal screen <이름>\` (현재 화면)
- 승인 대기(waiting)면 \`cardinal screen\` 으로 보고 \`cardinal keys <이름> <키>\` 로 처리
- 정리: \`cardinal kill <이름>\`
`;

// 서버가 떠 있으면 모델은 카디널 MCP(mcp__cardinal__*)만 씀. server/cardinal_server/sdk.py 의 프롬프트와 같은 내용
const MCP_COMMON_PROMPT = (name: string, role: Role) => `
너는 카디널(Cardinal)이 띄운 tmux-Claude Code 세션 "${name}" 이고 레벨은 ${role} 이다.
카디널은 카디널 MCP 도구(mcp__cardinal__*)로만 다룬다. cardinal CLI 는 사람용이니 Bash 로 부르지 마라.

\`[cardinal:event <이벤트ID>]\` 로 시작하는 메시지는 외부 채널(디스코드·슬랙 등)에서 온 이벤트다.
이벤트 답장이 아니라 채널에 새 메시지(알림·보고)를 보내야 하면 \`router_send_targets\` 로 보낼 수 있는 채널을 보고 \`router_send\` (channel, text, files) 로 보낸다. 목록에 없는 채널엔 못 보낸다.
이벤트 메시지에 \`이전 대화:\` 줄이 있으면 맥락이 필요할 때 \`mcp__cardinal__event_history\` 로 그 채널의 지난 대화를 한 번에 n개 불러올 수 있다 (줄에 적힌 최대 개수까지).
그 이벤트에 답할 때는 응답 텍스트만으로는 전달되지 않는다. 반드시 \`mcp__cardinal__reply\` 도구로 보내라
(event_id, text, files: 첨부할 로컬 파일 경로 목록, 최대 10개·각 10MB). 이벤트 첨부파일은 메시지에 적힌 로컬 경로에 있다.
웹드라이브(사람과 같이 쓰는 파일 공간)의 네 폴더는 /sessions/${name}, 공용은 /shared 다. 사람에게 줄 결과 파일은
\`mcp__cardinal__drive_upload\` 로 올리고, 드라이브 파일은 \`drive_list\` 로 보고 \`drive_load\` 로 작업 폴더에 가져온다.
글 파일은 \`drive_read\` / \`drive_write\` 로 바로 읽고 쓰고, \`drive_move\` / \`drive_delete\` 로 정리한다.
사람이 붙인 첨부는 지시 끝에 드라이브 경로와 로컬 경로로 안내된다.
다른 세션의 드라이브 폴더(/sessions/<그 이름>)도 읽고 쓸 수 있다 (결과를 주고받을 때).
다른 세션(워커·마스터)과는 기본 채널로도 주고받는다: \`channel_post\` (to, text) 는 보내고 바로 돌아오고(안 막힘) 상대가 끝나길 기다리지 않는다.
\`[cardinal:msg <ID>] <보낸 세션> → 너\` 로 시작하는 입력은 다른 세션이 이 채널로 보낸 메시지다. 일을 시킨 거라면 마친 뒤 반드시
\`channel_post\` 로 (to=보낸 세션, reply_to=<ID>, text=결과) 보내라. 응답 텍스트만으로는 상대에게 안 간다. 결과 보고(\`결과\`)엔 다시 답하지 않아도 된다.
일을 맡길 땐 \`channel_post\` 로 보내고 네 턴을 끝내도 된다. 결과는 같은 채널로 새 입력이 되어 돌아온다. \`channel_read\` 로 주고받은 기록과 전달 결과를 본다.
`;

const MCP_WORKER_PROMPT = `
너는 워커다. 새 세션을 만들 수는 없다. 다른 워커의 도움이 필요하면 \`session_list\` 로 이미 있는 워커를 보고
\`session_send\` (wait=true 면 응답까지) / \`session_wait\` / \`session_report\` 로 맡기고 결과를 받거나, 안 막히게 \`channel_post\` 로 보내고 결과를 채널로 받아라.
\`session_send\` 로는 마스터를 부를 수 없지만, 채널로는 마스터에게도 결과를 보낼 수 있다.
`;

const MCP_MASTER_PROMPT = `
너는 마스터 세션이다. 작업을 나눌 때는 내장 서브 에이전트(Agent 도구)나 워크플로 대신 카디널 도구(mcp__cardinal__*)로 독립 워커 세션을 띄워서 맡겨라.
- 워커 만들기: \`session_new\` (name, prompt, wait). 기본으로 너와 같은 작업 폴더, 같은 방식으로 뜬다
- 지시: \`session_send\` (wait=true 면 응답까지 받음). 오래 걸릴 일은 wait=false 로 보내고 \`session_wait\`.
  기다리고 싶지 않으면 \`channel_post\` 로 보내고 턴을 끝내라: 워커가 끝나면 결과가 채널로 새 입력이 되어 돌아온다 (여러 워커를 동시에 돌릴 때 편함)
- 상태/결과: \`session_list\`, \`session_report\` (작업중/완료 + 마지막 턴 응답 전체)
- 워커가 막히면: tmux 워커는 \`session_screen\` 으로 보고 \`session_keys\`, SDK 워커는 \`session_answer\`
- 정리: \`session_kill\`
사용자가 서브 에이전트를 쓰라고 따로 요청한 경우에만 예외.
`;

// 이중화 tmux 관리자 세션 프롬프트 (server/cardinal_server/sdk.py 의 ADMIN_PROMPT 와 같은 규칙 + claude/agy 공유·인수인계)
const CHARACTER: Record<agy.Agent, string> = { claude: '아로나', agy: '프라나', codex: '코덱스' };
const MCP_ADMIN_PROMPT = (base: string, name: string, agent: agy.Agent, url: string, cwd: string) => {
  // 예전에 저장소를 작업 폴더로 만든 관리자는 되살려도 그 폴더 그대로 → 관리자 폴더 안내를 빼고 예전 안내로
  const ownHome = cwd !== ROOT;
  const peer = agy.AGENTS.filter((a) => a !== agent).map((a) => `"${base}-${a}"`).join(', ');
  return `
너는 이 카디널 설치의 **관리자 세션(${name}, ${agent})**이다. 카디널 서버(FastAPI, ${url})가 띄운 이중화 tmux 관리자 중 하나로,
동료 관리자 세션 ${peer}와 같은 작업 폴더(${cwd})와 같은 공유 드라이브 폴더(/sessions/${base})를 함께 쓰며 작업을 이어받는다.
${ownHome ? `- 작업 폴더(${cwd})는 코드 저장소가 아니라 관리자 폴더다. 규칙은 AGENTS.md, 작업 기록은 work/registry.json(지금 상태)과 work/history.jsonl(이력), 형식은 work/FORMAT.md. 일을 시작하기 전에 읽고 따라라
- 워커를 만들 때 cwd(session_new)·repo(session_new_worktree)를 안 주면 카디널 저장소 기준이다
` : ''}- 카디널 소스: ${ROOT}${ownHome ? '' : ' (작업 폴더)'}. 문서는 docs/ (서버 흐름 docs/server.md, 세션 docs/session-system.md, 관리자 docs/admin-session.md, 스테이지 docs/stage.md)
- 카디널 데이터: ${CARDINAL_HOME} (DB cardinal.db, 로그 logs/, 세션 기록 sessions/, 채널 첨부 inbox/). 읽어서 상태를 파악해도 된다
- 모든 세션(워커·마스터, tmux·SDK)을 만들고, 지시하고, 결과를 받고, 다시 띄우고(session_restart), 끝낼 수 있다
- 채널 라우트(어떤 디스코드·슬랙 메시지를 어느 세션에 넘길지)는 route_list / route_add / route_delete 로 관리한다
- 서버·채널 상태는 server_status, 최근 채널 이벤트와 전달 결과는 event_list 로 본다
- 공유 작업 내역 (claude ↔ agy ↔ codex 공통 위치):
  - ${ownHome ? '진행 중인 일은 work/ 기록에, 그 밖의 장기 메모는' : '장기 메모·운영 규칙·진행 중인 일은 반드시'} 공유 드라이브 \`/sessions/${base}/NOTES.md\` 에 적어 두고, 일을 시작하거나 인수인계받을 때 \`drive_read\` 로 읽어라
  - 스테이지 대화는 에이전트마다 따로 쌓인다 (지난 대화는 \`mcp__cardinal__event_history\`). 다른 관리자에게 일을 넘길 때는 ${ownHome ? 'work/ 기록의 owner 를 바꾸고' : 'NOTES.md 에 적고'} \`mcp__cardinal__channel_post\` 로 알려라. \`/sessions/${base}/stage-history.md\` 는 예전 기록 보관용이다
지켜야 할 것:
- 서버 프로세스를 끄거나 다시 띄우는 일(launchctl, autostart.sh, systemctl 등)은 사람이 시킬 때만.
- 카디널 소스 수정·커밋·푸시는 사람이 시킬 때만. 실행 중인 서버는 체크아웃된 코드로 돈다
- 다른 세션을 끝내거나(kill) 라우트를 지우기 전에, 사람이 시킨 일인지 확인해라
스테이지: \`[cardinal:event <ID>] stage #${agent}\` 는 웹 스테이지 페이지(${url}/stage)에서 사람이 캐릭터(${CHARACTER[agent]})에게 말한 것이다.
다른 채널처럼 \`mcp__cardinal__reply\` 로 답하고, 먼저 말할 때는 \`mcp__cardinal__router_send\` (platform=stage, channel=${agent}) 로 보내라. 보낸 글은 ${CHARACTER[agent]}의 말풍선과 음성으로 한 덩어리씩 나온다. 짧게(몇 문장), 말하듯, 마크다운·표·코드블록 없이 답해라.
문단 맨 앞에 \`[emo:NN]\`을 붙이면 그 문단부터 표정이 바뀐다 (안 붙이면 기본 00). 자주 쓸 것:
  00 기본 미소, 03 눈웃음(기쁨), 11 아주 기쁨(하트), 13 뿌듯, 20·31 밝게 말하기, 32 활짝 웃음,
  02 놀람, 25 깨달음(반짝 눈), 22 결의(반짝 눈), 21 설렘, 04 당황, 28 경악, 16·19 부끄러운 당황, 18 부끄러워 외침,
  07·15 곤란, 09 난감한 웃음, 06 울먹, 05·14 삐짐, 26 시큰둥, 27 투덜, 12 아야(> <), 17·29·30 어지러움,
  10 한숨, 24 하품, 23 졸음, 99 차분히 눈 감음
긴 결과(코드, 표, 로그)는 드라이브(\`/sessions/${base}/\`)에 쓰고 어디 있는지만 말해라
`;
};

// agy 세션용으로 고친 안내. 카디널 MCP 도구 이름이 claude 와 다름 (플러그인 서버 cardinal_cardinal 의 도구)
function promptFor(text: string, a: agy.Agent): string {
  if (a === 'claude') return text;
  if (a === 'codex')
    // 카디널 MCP 도구 이름은 claude 와 같음 (mcp__cardinal__*). 셸 도구 이름만 다름
    return text
      .replaceAll('tmux-Claude Code 세션', 'tmux-Codex CLI(codex) 세션')
      .replaceAll('Claude Code 내장 서브 에이전트(Agent/Task 도구)', '내장 서브 에이전트')
      .replaceAll('내장 서브 에이전트(Agent 도구)', '내장 서브 에이전트')
      .replaceAll('Bash 로', '셸 명령으로');
  return text
    .replaceAll('tmux-Claude Code 세션', 'tmux-Antigravity CLI(agy) 세션')
    .replaceAll('mcp__cardinal__*', `카디널 MCP 서버(${agy.MCP_SERVER})의 도구`)
    .replaceAll('mcp__cardinal__', '')
    .replaceAll('Claude Code 내장 서브 에이전트(Agent/Task 도구)', '내장 서브 에이전트')
    .replaceAll('내장 서브 에이전트(Agent 도구)', '내장 서브 에이전트')
    .replaceAll('Bash 로', '셸 명령으로');
}

interface McpTarget {
  url: string; // /mcp/worker, /mcp/master 또는 /mcp/admin
  baseUrl: string; // http://127.0.0.1:7878
  key: string; // X-Cardinal-Key
}

// claude --mcp-config 에 넣을 설정
const claudeMcpConfig = (instanceId: string, m: McpTarget) => ({
  mcpServers: {
    cardinal: { type: 'http', url: m.url, headers: { 'X-Cardinal-Instance': instanceId, 'X-Cardinal-Key': m.key } },
  },
});

// 카디널 서버가 떠 있으면 그 서버의 카디널 MCP 주소와 키. 키는 서버 비밀 키(mcp.key)로 만든 HMAC
// (server/cardinal_server/mcp_server.py session_key 와 같은 계산). 서버가 없으면 undefined → CLI 방식
async function mcpAttach(instanceId: string, role: Role, admin = false): Promise<McpTarget | undefined> {
  let url = process.env.CARDINAL_SERVER_URL;
  if (!url) {
    try {
      url = JSON.parse(fs.readFileSync(path.join(CARDINAL_HOME, 'server.json'), 'utf8')).url as string;
    } catch {
      return undefined;
    }
  }
  let secret: string;
  try {
    secret = fs.readFileSync(path.join(CARDINAL_HOME, 'mcp.key'), 'utf8').trim();
  } catch {
    return undefined;
  }
  if (!secret) return undefined;
  // server.json 은 서버가 죽으면서 못 지웠을 수도 있으니 살아있는지 확인 (토큰 걸린 서버는 401 이어도 떠 있는 것)
  const up = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500) })
    .then((r) => r.ok || r.status === 401)
    .catch(() => false);
  if (!up) return undefined;
  const level = admin ? 'admin' : role === 'master' ? 'master' : 'worker';
  return {
    url: `${url}/mcp/${level}`,
    baseUrl: url,
    key: createHmac('sha256', secret).update(instanceId).digest('hex'),
  };
}

export interface CreateOptions {
  name: string;
  role?: Role;
  prompt?: string;
  claudeArgs?: string[];
  cwd?: string; // 세션 작업 폴더. 없으면 고정 워크스페이스. 훅/기록 위치(CARDINAL_HOME)와는 무관
  trust?: boolean; // 작업 폴더 신뢰 다이얼로그가 뜨면 자동으로 수락 (명시적으로 줄 때만)
  noMcp?: boolean; // 서버가 떠 있어도 카디널 MCP 를 안 붙임 (모델이 CLI 를 씀)
  agent?: agy.Agent; // 세션 안에서 돌릴 에이전트 CLI. 기본 claude
  admin?: boolean; // 서버가 띄우는 tmux 관리자 세션 (/mcp/admin + 관리자·스테이지 프롬프트)
  adminBase?: string; // 이중화 관리자 공유 이름 (기본 cardinal)
}

// 처음 쓰는 폴더에서 claude 가 띄우는 "이 폴더를 신뢰하냐" 다이얼로그
// + --add-dir 로 준 폴더(웹드라이브)가 이 세션에선 처음이면 뜨는 "Adding a new directory" 다이얼로그 (No, exit / Yes, add it).
// 둘 다 기본 선택이 "No, exit" 라 Enter 만 치면 claude 가 꺼짐. 신뢰 다이얼로그 다음에 이어서 뜰 수도 있음
const TRUST_PROMPT_RE = /trust this folder|Adding a new directory/i;
const TRUST_YES_SELECTED_RE = /❯\s*(?:\d\.\s*)?Yes, (?:I trust|add it)/;
const TRUST_NO_SELECTED_RE = /❯\s*(?:\d\.\s*)?No, /;
const TRUST_WAIT_MS = 20_000;
// 다이얼로그를 하나 넘긴 뒤, 다음 다이얼로그가 안 뜨는지 더 지켜보는 시간
const TRUST_SETTLE_MS = 3_000;

// 작업 폴더 결정. 기록을 지우기 전에 검사해야 잘못된 경로 때문에 이전 세션 기록이 날아가지 않음.
// claude 는 실제 경로(realpath)로 트랜스크립트 폴더를 만드니까 그걸로 기록 (macOS /tmp → /private/tmp 등)
function resolveCwd(cwd?: string): string {
  if (!cwd) {
    fs.mkdirSync(WORKSPACE, { recursive: true });
    return fs.realpathSync(WORKSPACE);
  }
  const abs = path.resolve(cwd);
  if (!fs.statSync(abs, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`작업 폴더가 없거나 디렉터리가 아님: ${abs}`);
  return fs.realpathSync(abs);
}

// tmux 가 기본 셸(-c)로 돌릴 명령 문자열. 인자마다 작은따옴표로 감쌈 (sh/bash/zsh/fish 공통)
const shellQuote = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;
const shellCommand = (argv: string[]) => argv.map((a, i) => (i < 2 ? a : shellQuote(a))).join(' ');

// 이 CLI 를 부른 게 카디널 세션 안(예: 마스터의 Bash 도구)이면 그 세션.
// 세션을 띄울 때 env 로 넣어준 CARDINAL_SESSION/INSTANCE 가 남아 있음. 같은 이름으로 다시 만들어진 세션과 헷갈리지 않게
// meta 의 instanceId 까지 맞아야 인정
function callerSession(): SessionMeta | undefined {
  const name = process.env.CARDINAL_SESSION;
  const instanceId = process.env.CARDINAL_INSTANCE;
  if (!name || !instanceId) return undefined;
  const meta = readMeta(name);
  return meta?.instanceId === instanceId ? meta : undefined;
}

// 카디널 서버가 마스터 도구(session_new)로 만들 때 알려주는 부모. SDK 마스터는 meta 파일이 없어서 env 로 받음
// (작업 폴더는 서버가 --cwd 로 따로 넘김)
function serverParent(): { name: string; instanceId: string } | undefined {
  const name = process.env.CARDINAL_PARENT_NAME;
  const instanceId = process.env.CARDINAL_PARENT_ID;
  return name && instanceId ? { name, instanceId } : undefined;
}

// --trust: 신뢰 다이얼로그가 뜨면 "Yes, I trust this folder" 로 넘김. 안 뜨고 바로 준비되면 그냥 끝
async function acceptTrust(name: string, t: string): Promise<boolean> {
  const deadline = Date.now() + TRUST_WAIT_MS;
  let accepted = false;
  let settleAt = 0; // 마지막으로 Enter 친 시각 + 유예
  while (Date.now() < deadline) {
    const st = await getStatus(name);
    if (!st.alive || st.state !== 'starting') return accepted;
    // 하나 넘기고 나서 다음 다이얼로그가 안 뜬 채 유예가 지나면 끝
    if (accepted && !st.trustPrompt && Date.now() > settleAt) return true;
    if (st.trustPrompt) {
      // 다이얼로그가 그려진 직후엔 키를 아직 안 받아서 Down 이 씹히고 Enter 만 먹으면 기본값 "No, exit" 로 claude 가 꺼짐.
      // 그래서 커서(❯)가 "Yes" 줄에 온 걸 화면으로 확인한 뒤에만 Enter
      const screen = await tmux.capturePane(t).catch(() => '');
      if (TRUST_YES_SELECTED_RE.test(screen)) {
        await tmux.sendKeys(t, 'Enter');
        accepted = true;
        settleAt = Date.now() + TRUST_SETTLE_MS;
        await sleep(500); // 방금 넘긴 다이얼로그가 화면에서 지워질 때까지 다시 읽지 않음
        continue;
      }
      // 이 다이얼로그들은 Down 이 돌아가기도 해서(Yes 에서 또 누르면 No) 커서가 No 에 있는 걸 확인한 때만 누르고, 다시 그려질 때까지 기다림
      if (TRUST_NO_SELECTED_RE.test(screen)) {
        await tmux.sendKeys(t, 'Down');
        await sleep(600);
      }
    }
    await sleep(300);
  }
  return accepted;
}

const CREATE_LOCK_TIMEOUT_MS = 30_000;

// 같은 이름 생성은 이름별 락으로 한 번에 하나씩.
// 락 없이 "있나 확인 → 만들기" 를 하면 동시에 들어온 두 요청이 둘 다 확인을 통과해서
// meta.json 이 tmux 띄우기에 실패한 쪽 instanceId 를 가리킨 채 남음 (세션이 영원히 starting).
export async function createSession(opts: CreateOptions): Promise<SessionMeta> {
  const { name } = opts;
  if (!NAME_RE.test(name)) throw new Error(`세션 이름 규칙 위반: ${name} (영문/숫자/-/_ , 최대 48자)`);
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  return withLock(path.join(SESSIONS_DIR, `.create-${name}.lock`), CREATE_LOCK_TIMEOUT_MS, () => createLocked(opts));
}

// 지금 떠 있는 세션 목록에 같은 이름이 있으면 거부. 죽은 세션 기록만 남은 건 새로 만들어도 됨
async function assertNameFree(name: string): Promise<void> {
  const t = tmuxName(name);
  const existing = (await listStatus()).find((s) => s.name === name);
  if (existing?.alive) throw new Error(`이미 있는 세션: ${name} (${existing.state})`);
  // 카디널 기록 없이 같은 이름 tmux 세션만 떠 있는 경우도 막음
  if ((await tmux.listSessions()).includes(t)) throw new Error(`이미 있는 tmux 세션: ${t}`);
}

async function createLocked(opts: CreateOptions): Promise<SessionMeta> {
  const { name } = opts;
  const t = tmuxName(name);
  await assertNameFree(name);

  const admin = !!opts.admin;
  const role: Role = admin ? 'master' : (opts.role ?? 'worker');
  // 작업 폴더: --cwd > 만든 세션(마스터)의 작업 폴더 > 고정 워크스페이스.
  // 관리자가 만들면 관리자 폴더(관리자 규칙이 있음) 대신 카디널 저장소 (서버 mcp_server.py _work_cwd 와 같은 규칙)
  const parent = callerSession();
  const cwd = resolveCwd(opts.cwd ?? (parent?.admin ? ROOT : parent?.cwd));
  const parentRef = parent ? { name: parent.name, instanceId: parent.instanceId! } : serverParent();

  const agent = opts.agent ?? 'claude';
  if (!agy.AGENTS.includes(agent)) throw new Error(`모르는 에이전트: ${agent} (${agy.AGENTS.join(' | ')})`);
  const instanceId = randomUUID();
  const hdir = hookDir(instanceId);
  // agy·codex 는 대화 ID 를 미리 정할 수 없음 (--session-id 같은 게 없음). agy 는 첫 입력 때, codex 는 뜰 때 SessionStart 훅이 알려줌
  const claudeSessionId = agent === 'claude' ? randomUUID() : '';
  const claudeArgs = opts.claudeArgs ?? [];
  const mcp = opts.noMcp ? undefined : await mcpAttach(instanceId, role, admin);

  const meta: SessionMeta = {
    name,
    instanceId,
    tmux: t,
    role,
    ...(agent === 'claude' ? {} : { agent }),
    cwd,
    claudeSessionId,
    claudeArgs,
    createdAt: new Date().toISOString(),
    ...(parentRef ? { parent: parentRef } : {}),
    mcp: !!mcp,
    ...(admin ? { admin: true, ...(opts.adminBase ? { adminBase: opts.adminBase } : {}) } : {}),
  };
  // 이전에 같은 이름으로 죽은 세션 기록(이름 폴더 + 그 훅 폴더)이 남아 있으면 치우고 시작
  removeSession(name);
  fs.mkdirSync(hdir, { recursive: true });
  writeState(hdir, { state: 'starting', at: meta.createdAt, event: 'Create', claudeSessionId });
  writeMeta(meta);

  try {
    await launch(meta, mcp, agent === 'claude' ? ['--session-id', claudeSessionId] : [], opts.prompt, opts.trust);
  } catch (e) {
    // 안 뜬 인스턴스를 가리키는 meta/훅 폴더가 남지 않게 롤백
    removeSession(name);
    throw e;
  }
  if (agent !== 'claude') await agyReady(name);
  else if (opts.trust) await acceptTrust(name, t);
  return meta;
}

// tmux 안에 claude/agy 띄우기 (새로 만들기 / 되살리기 공통).
// session: claude 는 ['--session-id', id] 또는 ['--resume', id], agy 는 [] 또는 ['--conversation', id], codex 는 [] 또는 ['resume', id]
// trust: agy·codex 만 씀. 작업 폴더를 이 세션에서만 신뢰 목록에 넣어 다이얼로그를 안 띄움 (claude 는 acceptTrust 가 다이얼로그를 넘김)
async function launch(
  meta: SessionMeta,
  mcp: McpTarget | undefined,
  session: string[],
  prompt?: string,
  trust = false,
): Promise<void> {
  const { name, role, instanceId } = meta;
  const agent = agy.agentOf(meta);
  const adminBase = meta.adminBase || name.replace(/-(?:claude|agy|codex)$/, '') || 'cardinal';
  const serverUrl = mcp?.baseUrl ?? process.env.CARDINAL_SERVER_URL ?? 'http://127.0.0.1:7878';
  const systemPrompt = promptFor(
    (mcp
      ? MCP_COMMON_PROMPT(name, role) + (role === 'master' ? MCP_MASTER_PROMPT : MCP_WORKER_PROMPT)
      : COMMON_PROMPT(name, role) + (role === 'master' ? MASTER_PROMPT : '')) +
      (meta.admin ? MCP_ADMIN_PROMPT(adminBase, name, agent, serverUrl, meta.cwd) : ''),
    agent,
  );
  let argv: string[];
  let agentEnv: string[] = [];
  if (agent === 'agy') {
    agy.ensurePlugin();
    const hdir = hookDir(instanceId!);
    // 카디널 안내는 SessionStart 훅이 이 파일을 읽어 넣음 (agy-hook.ts)
    fs.writeFileSync(path.join(hdir, agy.AGY_PROMPT_FILE), systemPrompt);
    const settings = agy.sessionSettings({ trustDirs: trust ? [meta.cwd] : undefined, mcp: !!mcp });
    argv = [
      'agy',
      ...(Object.keys(settings).length ? ['--settings', JSON.stringify(settings)] : []),
      ...session,
      ...meta.claudeArgs,
      // agy 는 위치 인자로 첫 지시를 못 받음. -i 로 주면 띄우자마자 그 턴을 시작
      ...(prompt ? ['-i', prompt] : []),
    ];
    agentEnv = [
      ...agy.hookEnv(hdir),
      // tmux 세션엔 SSH_CONNECTION 이 없어 agy 가 OS 키링(KWallet 등)에서 토큰을 찾음.
      // 데스크톱 로그인이 없으면 키링이 안 떠서 매번 재로그인을 요구하므로, SSH 터미널 로그인과 같은 파일 토큰을 쓰게 함
      'AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1',
      // 카디널 MCP 다리(agy-mcp.ts)가 쓰는 주소·키. 없으면 다리는 도구 없는 빈 서버
      ...(mcp ? [`CARDINAL_MCP_URL=${mcp.url}`, `CARDINAL_MCP_KEY=${mcp.key}`] : []),
    ];
  } else if (agent === 'codex') {
    const hdir = hookDir(instanceId!);
    const cfg = codex.configArgs({
      // claude 와 같은 훅 스크립트(hook.ts): 입력 JSON 모양이 같음. 훅 폴더를 명령 인자로 박음
      hookCommand: `${shq(process.execPath)} ${shq(path.join(ROOT, 'dist', 'hook.js'))} ${shq(hdir)}`,
      cwd: meta.cwd,
      trust,
      instructions: systemPrompt,
      mcp: mcp ? { url: mcp.url } : undefined,
    });
    argv = [
      'codex',
      '--dangerously-bypass-hook-trust', // 이 프로세스의 훅만 신뢰 확인 없이 돎 (사용자 훅 설정엔 영향 없음)
      ...cfg,
      // 승인 정책을 따로 안 줬으면 on-request: 샌드박스 밖 작업은 사람에게 물음 (PermissionRequest 훅 → waiting).
      // 안 정하면 환경에 따라 granular(자동 거부)로 뜬 적이 있음 (실측)
      ...(meta.claudeArgs.some((a) => /^(-a|--ask-for-approval|--dangerously-bypass-approvals-and-sandbox|--approve-for-me)(=|$)/.test(a))
        ? []
        : ['--ask-for-approval', 'on-request']),
      ...meta.claudeArgs,
      // resume 은 서브커맨드라 옵션 뒤에 둠: codex [옵션] resume <ID> [지시]
      ...session,
      ...(prompt ? [prompt] : []),
    ];
    // MCP 헤더 값은 env_http_headers 로 이 환경변수에서 읽음 (키가 명령줄에 안 보임). CARDINAL_INSTANCE 는 아래 공통 env 에 이미 있음
    agentEnv = mcp ? [`${codex.MCP_ENV.key}=${mcp.key}`] : [];
  } else argv = [
    'claude',
    // 둘 다 값을 여러 개 받는 옵션이라 다음 인자가 -- 로 시작하는 자리에 둠 (끝에 두면 첫 지시를 값으로 먹음)
    ...(mcp ? ['--mcp-config', JSON.stringify(claudeMcpConfig(instanceId!, mcp)), '--allowedTools', 'mcp__cardinal'] : []),
    ...session,
    '--name', name,
    '--settings', JSON.stringify(hookSettings(hookDir(instanceId!))),
    '--append-system-prompt', systemPrompt,
    ...meta.claudeArgs,
    ...(prompt ? [prompt] : []),
  ];
  try {
    await tmux.tmux(
      'new-session', '-d',
      '-s', meta.tmux,
      '-c', meta.cwd,
      '-x', '200', '-y', '50',
      // 환경변수는 new-session -e 대신 env 로 넣음 (-e 는 tmux 3.2+ 에만 있음).
      // 명령도 셸 문자열 하나로: 인자 여러 개를 그대로 실행하는 건 tmux 3.0+ 라서
      shellCommand([
        'exec', 'env',
        `CARDINAL_SESSION=${name}`,
        `CARDINAL_INSTANCE=${instanceId}`,
        `CARDINAL_ROLE=${role}`,
        `CARDINAL_HOME=${CARDINAL_HOME}`,
        // 카디널 MCP 도구는 워커 응답을 오래 기다릴 수 있음 (session_send wait, session_wait 최대 3600초)
        'MCP_TOOL_TIMEOUT=3700000',
        `PATH=${path.join(ROOT, 'bin')}:${process.env.PATH ?? ''}`,
        ...agentEnv,
        ...argv,
      ]),
    );
  } catch (e: any) {
    const reason = String(e?.stderr ?? '').trim() || e?.message?.split('\n')[0] || String(e);
    throw new Error(`tmux 세션 생성 실패: ${reason}`);
  }
  // 웹/터미널 여러 군데서 붙어도 가장 최근에 만진 클라이언트 크기 따라가게
  await tmux.setOption(meta.tmux, 'window-size', 'latest').catch(() => {});
}

// ---------- 되살리기 ----------

export interface ReviveResult {
  name: string;
  claudeSessionId: string;
  resumed: boolean; // 대화 기록이 있어서 --resume(agy 는 --conversation) 으로 이어감 (false 면 같은 ID 로 새 대화)
  mcp: boolean;
  agent: agy.Agent;
}

// tmux 가 없어진(재부팅, tmux 서버 종료 등) 세션을 같은 인스턴스(이름·훅 폴더·카디널 MCP 키·DB 기록)와
// 같은 claude 대화 ID 로 다시 띄움. cardinal kill 로 끝낸 세션은 안 살림 (사람이 끝낸 것)
export async function reviveSession(name: string): Promise<ReviveResult> {
  fs.mkdirSync(SESSIONS_DIR, { recursive: true });
  return withLock(path.join(SESSIONS_DIR, `.create-${name}.lock`), CREATE_LOCK_TIMEOUT_MS, () => reviveLocked(name));
}

async function reviveLocked(name: string): Promise<ReviveResult> {
  const meta = readMeta(name);
  if (!meta) throw new Error(`모르는 세션: ${name}`);
  if (!meta.instanceId) throw new Error(`예전 방식 세션이라 못 살림: ${name}`);
  if (await tmux.hasSession(meta.tmux)) throw new Error(`이미 살아있음: ${name}`);
  if (!fs.statSync(meta.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`작업 폴더가 없음: ${meta.cwd}`);
  const hdir = hookDir(meta.instanceId);
  const prev = readState(hdir);
  // /clear 하면 claude 쪽 ID 가 바뀜 → 훅이 마지막으로 본 ID 가 지금 대화
  const agent = agy.agentOf(meta);
  const claudeSessionId = prev?.claudeSessionId || meta.claudeSessionId;
  // 첫 메시지 전에 죽었으면 트랜스크립트가 없음 → --resume 은 실패하니 같은 ID 로 새로
  // (agy 는 첫 입력 전엔 대화 ID 자체가 없음 → 새 대화)
  const resumed =
    agent === 'agy'
      ? !!claudeSessionId && fs.existsSync(agy.transcriptPath(claudeSessionId))
      : agent === 'codex'
        ? !!claudeSessionId && !!prev?.transcriptPath && fs.existsSync(prev.transcriptPath)
        : fs.existsSync(transcriptPath(meta.cwd, claudeSessionId));
  // 카디널 MCP 는 지금 서버 기준으로 다시 (서버 주소가 바뀌었을 수도, 서버 없이 살리면 CLI 방식)
  const mcp = await mcpAttach(meta.instanceId, meta.role, !!meta.admin);
  const now = new Date().toISOString();
  fs.mkdirSync(hdir, { recursive: true });
  // codex 는 롤아웃 경로를 훅 상태에서만 앎 → 이어받음 (첫 입력 전엔 훅이 안 옴)
  writeState(hdir, { state: 'starting', at: now, event: 'Revive', claudeSessionId, ...(agent === 'codex' && prev?.transcriptPath ? { transcriptPath: prev.transcriptPath } : {}) });
  // 직접 살리면 kill 표시도 지움 (다음 서버 시작 때도 되살아나게)
  const { killedAt: _killed, ...rest } = meta;
  writeMeta({ ...rest, mcp: !!mcp, revivedAt: now });
  if (agent === 'agy') {
    // 전에 이 폴더를 이미 신뢰했으니 신뢰 목록에 넣고 띄움
    await launch({ ...meta, mcp: !!mcp }, mcp, resumed ? ['--conversation', claudeSessionId] : [], undefined, true);
    await agyReady(name);
  } else if (agent === 'codex') {
    await launch({ ...meta, mcp: !!mcp }, mcp, resumed ? codex.RESUME_ARGS(claudeSessionId) : [], undefined, true);
    await agyReady(name);
  } else {
    await launch({ ...meta, mcp: !!mcp }, mcp, [resumed ? '--resume' : '--session-id', claudeSessionId]);
    // 전에 이 폴더를 이미 신뢰했으니 다이얼로그가 뜨면 넘김
    await acceptTrust(name, meta.tmux);
  }
  return { name, claudeSessionId, resumed, mcp: !!mcp, agent };
}

// 되살릴 대상: 기록은 있는데 tmux 가 없고, cardinal kill 로 끝낸 게 아닌 세션
export async function revivable(): Promise<string[]> {
  return (await listStatus())
    // event 'Kill' 은 killedAt 이 생기기 전에 kill 된 세션 (그때도 훅이 안 덮었으면 남아 있음)
    .filter((s) => !s.alive && s.instanceId && !s.killedAt && s.event !== 'Kill')
    .map((s) => s.name);
}

// ---------- 조회 ----------

export interface SessionStatus extends SessionMeta {
  currentClaudeSessionId: string; // /clear 뒤엔 meta.claudeSessionId 와 다름
  alive: boolean;
  trustPrompt?: boolean; // starting 인데 신뢰 다이얼로그가 떠 있음 (사람이나 --trust 가 넘겨야 함)
  restoredInput?: boolean; // 응답 전 Esc 중단으로 프롬프트가 입력창에 되돌아왔을 수 있음
  state: SessionState;
  stateAt?: string;
  event?: string;
  detail?: string;
  tool?: string;
}

const INTERRUPTED_DETAIL = '사람이 중단함 (Esc)';

// Esc 로 중단하면 Stop 훅이 안 와서 상태가 busy 에 남음. 사람이 개입한 거니까 거기서 손 떼고 idle 로 봄.
// 트랜스크립트에 마지막 사람 입력 뒤로 "[Request interrupted by user]" 가 있으면 중단된 것.
// 알아낸 건 state.json 에도 적어서 서버 DB/웹 UI 도 같은 상태를 보게 함 (그 사이 훅이 새로 썼으면 안 덮음)
// 작업 중이면 Claude Code 화면 맨 아래 줄에 "esc to interrupt" 가 떠 있음 (좁은 창에선 "esc to…" 로 잘림)
const BUSY_HINT_RE = /esc to/i;
const SCREEN_CHECK_MIN_AGE_MS = 3_000;
const SCREEN_RECHECK_MS = 800;
// 이보다 좁으면 안내가 잘려서 안 보일 수 있어 화면 판정은 안 함 (잘못 판정할 바엔 건너뜀)
const SCREEN_CHECK_MIN_WIDTH = 60;

// Codex 는 "Working (10s • esc to interrupt)" 줄이 입력창 위에 있어서 아래쪽 여러 줄을 봄
const footerShowsBusy = (screen: string, agent: agy.Agent = 'claude') =>
  agent === 'codex'
    ? codex.BUSY_RE.test(codex.lastLines(screen, 12))
    : BUSY_HINT_RE.test(screen.split('\n').filter((l) => l.trim()).slice(-3).join('\n'));

// 응답이 나오기 전에 Esc 로 중단하면 트랜스크립트에 중단 표시가 안 남고 (실측) 프롬프트가 입력창으로 되돌아옴.
// 그래서 화면으로 판정: busy 가 3초 넘게 그대로인데 맨 아래에 작업 중 안내가 없고,
// 0.8초 뒤 다시 봐도 훅이 새로 안 찍혔고 여전히 없으면 중단된 것
async function screenSaysStopped(meta: SessionMeta, s: SessionStateFile): Promise<boolean> {
  if (s.state !== 'busy' || Date.now() - Date.parse(s.at) < SCREEN_CHECK_MIN_AGE_MS) return false;
  if ((await tmux.paneWidth(meta.tmux).catch(() => 0)) < SCREEN_CHECK_MIN_WIDTH) return false;
  const first = await tmux.capturePane(meta.tmux).catch(() => null);
  const agent = agy.agentOf(meta);
  if (first === null || footerShowsBusy(first, agent)) return false;
  await sleep(SCREEN_RECHECK_MS);
  if (readState(stateDir(meta))?.at !== s.at) return false; // 그 사이 훅이 찍음 (Stop 등) → 정상 종료
  const second = await tmux.capturePane(meta.tmux).catch(() => null);
  return second !== null && !footerShowsBusy(second, agent);
}

async function applyInterrupt(meta: SessionMeta, s: SessionStateFile | undefined): Promise<SessionStateFile | undefined> {
  if (!s || (s.state !== 'busy' && s.state !== 'waiting')) return s;
  const file = transcriptFile(meta.name);
  const marked = file ? interruptedAt(file) : undefined;
  let next: SessionStateFile;
  if (marked && Date.parse(marked) >= Date.parse(s.at)) {
    next = { ...s, state: 'idle', at: marked, event: 'Interrupted', detail: INTERRUPTED_DETAIL, tool: undefined };
  } else if (await screenSaysStopped(meta, s)) {
    next = {
      ...s,
      state: 'idle',
      at: new Date().toISOString(),
      event: 'Interrupted',
      detail: `${INTERRUPTED_DETAIL}, 응답 전`,
      tool: undefined,
      // claude 는 응답 전 중단이면 프롬프트를 입력창에 되돌려 놓음. agy·codex 는 입력창을 비움 (실측)
      ...(agy.agentOf(meta) === 'claude' ? { restoredInput: true } : {}),
    };
  } else return s;
  const dir = stateDir(meta);
  try {
    if (readState(dir)?.at === s.at) writeState(dir, next);
  } catch {
    // 훅 폴더가 사라졌으면 그냥 보정값만 돌려줌
  }
  return next;
}

// agy 는 뜰 때 훅이 없음 (SessionStart 는 첫 입력 때). 그래서 starting 이면 화면을 보고
// 입력 대기 화면("? for shortcuts")이면 idle(Ready)로 적음. 신뢰 다이얼로그면 그대로 둠
// codex 도 같음 (실측: SessionStart 는 뜰 때가 아니라 첫 입력 때 한 번. 되살린 뒤에도 첫 입력 전엔 안 옴)
async function agyStarting(meta: SessionMeta, s: SessionStateFile | undefined): Promise<{ s?: SessionStateFile; trust: boolean }> {
  if (s && s.state !== 'starting') return { s, trust: false };
  const isCodex = agy.agentOf(meta) === 'codex';
  const screen = await tmux.capturePane(meta.tmux).catch(() => '');
  if ((isCodex ? codex.TRUST_PROMPT_RE : agy.TRUST_PROMPT_RE).test(screen)) return { s, trust: true };
  if (!(isCodex ? codex.READY_RE : agy.READY_RE).test((isCodex ? codex : agy).lastLines(screen, isCodex ? 4 : 3))) return { s, trust: false };
  const next: SessionStateFile = { ...(s ?? { claudeSessionId: meta.claudeSessionId }), state: 'idle', at: new Date().toISOString(), event: 'Ready' };
  const dir = stateDir(meta);
  try {
    // 그 사이 훅이 찍었으면(-i 첫 지시 등) 안 덮음
    if (readState(dir)?.at === s?.at) writeState(dir, next);
    else return { s: readState(dir), trust: false };
  } catch {
    // 훅 폴더가 사라졌으면 보정값만
  }
  return { s: next, trust: false };
}

// agy 는 승인 대기를 알리는 훅이 없음 (claude 의 Notification 같은 것). 작업 중 화면 맨 아래에 선택 다이얼로그가 떠 있으면
// waiting 으로 적고, 승인되면 다음 훅(PostToolUse 등)이 busy 로 되돌림. 다이얼로그가 사라졌는데 훅이 안 왔으면 busy 로 되돌림
async function agyDialog(meta: SessionMeta, s: SessionStateFile | undefined): Promise<SessionStateFile | undefined> {
  if (!s || (s.state !== 'busy' && s.state !== 'waiting')) return s;
  const screen = await tmux.capturePane(meta.tmux).catch(() => null);
  if (screen === null) return s;
  const open = agy.DIALOG_RE.test(agy.lastLines(screen, 4));
  let next: SessionStateFile | undefined;
  if (open && s.state === 'busy') {
    const what = screen.match(agy.PERMISSION_RE)?.[1]?.trim();
    next = { ...s, state: 'waiting', event: 'Dialog', detail: what ? `승인 대기: ${what.slice(0, 200)}` : '선택 대기 (화면 확인)' };
  } else if (!open && s.state === 'waiting' && s.event === 'Dialog') {
    next = { ...s, state: 'busy', event: 'DialogClosed', detail: undefined };
  } else return s;
  next.at = new Date().toISOString();
  const dir = stateDir(meta);
  try {
    if (readState(dir)?.at === s.at) writeState(dir, next);
  } catch {
    // 훅 폴더가 사라졌으면 보정값만
  }
  return next;
}

// codex 는 승인 대기를 PermissionRequest 훅이 waiting 으로 알려줌 (hook.ts). 그런데 승인/거부해도 그걸 알리는 훅이 바로는 안 옴
// (승인하면 명령이 끝나야 PostToolUse, 거부하면 Interrupt). 그래서 waiting 인데 선택창이 사라졌으면 busy 로 되돌림
async function codexDialog(meta: SessionMeta, s: SessionStateFile | undefined): Promise<SessionStateFile | undefined> {
  if (!s || s.state !== 'waiting' || s.event !== 'PermissionRequest') return s;
  if (Date.now() - Date.parse(s.at) < SCREEN_CHECK_MIN_AGE_MS / 3) return s; // 선택창이 막 떴을 때 화면이 아직 안 그려졌을 수 있음
  const screen = await tmux.capturePane(meta.tmux).catch(() => null);
  if (screen === null || codex.DIALOG_RE.test(codex.lastLines(screen, 12))) return s;
  const next: SessionStateFile = { ...s, state: 'busy', event: 'DialogClosed', detail: undefined, at: new Date().toISOString() };
  try {
    if (readState(stateDir(meta))?.at === s.at) writeState(stateDir(meta), next);
  } catch {
    // 훅 폴더가 사라졌으면 보정값만
  }
  return next;
}

const AGY_READY_TIMEOUT_MS = 60_000;

// agy 를 띄운 뒤 입력을 받을 수 있게 될 때까지 (또는 신뢰 다이얼로그에 걸리거나 죽을 때까지) 기다림
async function agyReady(name: string): Promise<void> {
  const deadline = Date.now() + AGY_READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const st = await getStatus(name);
    if (!st.alive || st.state !== 'starting' || st.trustPrompt) return;
    await sleep(300);
  }
}

export async function getStatus(name: string): Promise<SessionStatus> {
  const meta = readMeta(name);
  if (!meta) throw new Error(`모르는 세션: ${name}`);
  const agent = agy.agentOf(meta);
  const isAgy = agent !== 'claude'; // agy·codex: 뜰 때 화면으로 준비 판정
  const isCodex = agent === 'codex';
  const alive = await tmux.hasSession(meta.tmux);
  let s = alive ? await applyInterrupt(meta, readState(stateDir(meta))) : readState(stateDir(meta));
  let agyTrust = false;
  if (alive && isAgy) {
    ({ s, trust: agyTrust } = await agyStarting(meta, s));
    if (!isCodex) s = await agyDialog(meta, s);
  }
  if (alive && isCodex) s = await codexDialog(meta, s);
  // 아직 준비 전이면 신뢰 다이얼로그에 걸려 있는지 화면으로 확인 (starting 일 때만 봐서 비용 작음)
  const state = alive ? (s?.state ?? 'starting') : 'ended';
  const trustPrompt = isAgy
    ? state === 'starting' && agyTrust
    : state === 'starting' && TRUST_PROMPT_RE.test(await tmux.capturePane(meta.tmux).catch(() => ''));
  const trustKeys = isAgy ? 'Enter (다음부터는 --trust)' : 'Down Enter';
  return {
    ...meta,
    currentClaudeSessionId: s?.claudeSessionId || meta.claudeSessionId,
    alive,
    // tmux가 죽었으면 훅이 못 찍었어도 ended로 봄
    state,
    trustPrompt: trustPrompt || undefined,
    restoredInput: s?.restoredInput || undefined,
    stateAt: s?.at,
    event: s?.event,
    detail: trustPrompt ? `신뢰/폴더 추가 다이얼로그 대기 (${meta.cwd}) — cardinal keys ${name} ${trustKeys}` : s?.detail,
    tool: s?.tool,
  };
}

export async function listStatus(): Promise<SessionStatus[]> {
  const all = await Promise.all(listNames().map((n) => getStatus(n).catch(() => undefined)));
  return all
    .filter((s): s is SessionStatus => !!s)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export async function screen(name: string, lines = 0, escapes = false): Promise<string> {
  const st = await getStatus(name);
  if (!st.alive) throw new Error(`세션 안 살아있음: ${name}`);
  return tmux.capturePane(st.tmux, lines, escapes);
}

export function transcriptFile(name: string): string | undefined {
  const meta = readMeta(name);
  if (!meta) return undefined;
  const s = readState(stateDir(meta));
  if (agy.agentOf(meta) === 'agy') {
    // 훅이 마지막으로 본 대화 ID 기준 (/clear 하면 바뀜). 첫 입력 전엔 대화가 없음
    const id = s?.claudeSessionId || meta.claudeSessionId;
    return id ? agy.transcriptPath(id) : s?.transcriptPath;
  }
  // codex: 훅이 알려준 롤아웃 경로 (날짜 폴더 아래라 ID 만으로 못 구함). /clear 하면 새 파일
  if (agy.agentOf(meta) === 'codex') return s?.transcriptPath;
  // 훅이 마지막으로 본 claude 세션 ID 기준 (/clear 하면 바뀜)
  const file = transcriptPath(meta.cwd, s?.claudeSessionId ?? meta.claudeSessionId);
  // 예전 방식(세션별 cwd)으로 만든 세션이면 훅이 적어둔 경로로
  return fs.existsSync(file) ? file : s?.transcriptPath;
}

// 마지막 턴에서 assistant가 쓴 텍스트 전부 (중간 보고 포함)
export function lastReply(name: string): string | undefined {
  const file = transcriptFile(name);
  const turn = file ? lastTurn(file) : undefined;
  return turn?.texts.length ? turn.texts.join('\n\n') : undefined;
}

// dead: tmux 없음 / starting: 준비 전 / working: 작업 중 / waiting: 승인 대기 / done: 턴 끝나고 입력 대기
// interrupted: 사람이 Esc 로 중단함 (입력 대기지만 턴은 안 끝남)
export type Phase = 'dead' | 'starting' | 'working' | 'waiting' | 'done' | 'interrupted';

export interface Report {
  status: SessionStatus;
  phase: Phase;
  transcript?: string;
  turn?: Turn;
}

export async function report(name: string): Promise<Report> {
  const status = await getStatus(name);
  const phase: Phase = !status.alive
    ? 'dead'
    : status.state === 'busy'
      ? 'working'
      : status.state === 'idle'
        ? status.event === 'Interrupted'
          ? 'interrupted'
          : 'done'
        : status.state === 'ended'
          ? 'dead'
          : status.state;
  const transcript = transcriptFile(name);
  return { status, phase, transcript, turn: transcript ? lastTurn(transcript) : undefined };
}

// ---------- 제어 ----------

export interface SendOptions {
  submit?: boolean; // false면 입력창에 붙여넣기만
  force?: boolean; // waiting(권한 다이얼로그) 상태여도 보냄
  now?: boolean; // 작업 중이어도 안 기다리고 바로 넣음 (진행 중인 턴에 끼어듦)
  queueTimeoutMs?: number; // 락 + idle 대기 최대 시간 (기본 10분)
}

export interface SendResult {
  sentAt: number;
  accepted: boolean; // claude가 받았다는 훅 신호를 봤는지
  transcript?: string; // 보낼 때의 트랜스크립트
  turnIndex: number; // 이 메시지가 만들 턴의 위치 (보내기 직전 턴 개수)
}

// Enter 한 번 누르고 받았다는 신호를 기다리는 시간, 그리고 Enter 를 몇 번까지 눌러볼지
const ACCEPT_WAIT_MS = 3_000;
const ENTER_ATTEMPTS = 3;
// SessionStart 훅 직후엔 claude 화면이 아직 입력을 못 받음. 이때 Enter 를 치면 먹혀서
// 텍스트가 입력창에 남은 채 멈춤 (실측: 세션 4개를 동시에 띄우고 바로 보냈을 때 재현)
const STARTUP_SETTLE_MS = 1_500;

// 보낸 뒤 훅 상태가 sentAt 이후로 한 번이라도 바뀌면 claude가 입력을 받은 것
async function waitAccepted(name: string, sentAt: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const st = await getStatus(name);
    if (!st.alive) return false;
    if (st.stateAt && Date.parse(st.stateAt) >= sentAt) return true;
    await sleep(50);
  }
  return false;
}

// 한 세션에 들어가는 send 는 세션 락으로 한 줄로 세움:
//  1. 락 잡기 (다른 send 가 붙여넣기~Enter 하는 중이면 기다림)
//  2. 작업 중이면 idle 될 때까지 기다림. 작업 중에 넣으면 진행 중인 턴에 끼어들어서
//     메시지 하나 = 턴 하나가 안 됨 (실측: busy 중 보낸 2개 → UserPromptSubmit 3번, Stop 1번)
//  3. 붙여넣기 → Enter → claude가 받았다는 신호까지 보고 락 풀기
export async function send(name: string, text: string, opts: SendOptions = {}): Promise<SendResult> {
  const meta = readMeta(name);
  if (!meta) throw new Error(`모르는 세션: ${name}`);
  // tmux 가 한 번에 받는 크기 한도. 넘으면 tmux 가 거부하니까 락/대기 전에 미리 알려줌
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes > tmux.PASTE_MAX_BYTES)
    throw new Error(
      `보낼 텍스트가 tmux 한 번 전달 한도를 넘음: ${bytes}바이트 > ${tmux.PASTE_MAX_BYTES}바이트 (tmux 제약). ` +
        `긴 내용은 파일로 저장하고 그 경로를 보내세요`,
    );
  const dir = stateDir(meta);
  const queueTimeoutMs = opts.queueTimeoutMs ?? 600_000;
  const deadline = Date.now() + queueTimeoutMs;

  return withLock(path.join(dir, 'send.lock'), queueTimeoutMs, async () => {
    let st = await getStatus(name);
    if (!st.alive) throw new Error(`세션 안 살아있음: ${name}`);
    if (!opts.now && (st.state === 'busy' || st.state === 'starting')) {
      st = await wait(name, { timeoutMs: Math.max(1, deadline - Date.now()) });
    }
    if (!st.alive || st.state === 'ended') throw new Error(`세션 안 살아있음: ${name}`);
    // 신뢰 다이얼로그에 텍스트를 넣으면 다이얼로그 선택으로 먹힘. 600초 기다리지 말고 바로 알림
    if (st.trustPrompt) throw new Error(`${name}: ${st.detail}`);
    if (st.state === 'waiting' && !opts.force)
      throw new Error(`${name} 은(는) 승인 대기 중이라 메시지가 다이얼로그에 들어감. \`cardinal keys\`로 처리하거나 --force`);

    // 막 뜬 세션이면 화면이 입력을 받을 수 있게 될 때까지 조금 더
    if ((st.event === 'SessionStart' || st.event === 'Ready') && st.stateAt) {
      const age = Date.now() - Date.parse(st.stateAt);
      if (age < STARTUP_SETTLE_MS) await sleep(STARTUP_SETTLE_MS - age);
    }

    // 응답 전 Esc 로 중단된 뒤면 claude 가 그 프롬프트를 입력창에 되돌려 놓았을 수 있음.
    // 그대로 붙여넣으면 섞이니까 비우고 시작. C-u 는 한 줄만 지워서 BSpace 로 윗줄과 합치며 반복
    if (st.restoredInput) {
      await tmux.sendKeys(st.tmux, 'C-u', ...Array.from({ length: 40 }, () => ['BSpace', 'C-u']).flat());
      await sleep(150);
    }

    const transcript = transcriptFile(name);
    const turnIndex = transcript ? readTurns(transcript).length : 0;
    const sentAt = Date.now();
    await tmux.pasteText(st.tmux, text);
    if (opts.submit === false) return { sentAt, accepted: false, transcript, turnIndex };
    // 붙여넣기 직후 바로 Enter 치면 TUI가 가끔 삼킴
    await sleep(200);
    // Enter 가 먹히면 텍스트가 입력창에 남아 있으니 다시 누름.
    // 이미 받았는데 훅만 늦은 경우엔 빈 입력창에 Enter 라 아무 일도 안 일어남
    let accepted = false;
    for (let i = 0; i < ENTER_ATTEMPTS && !accepted; i++) {
      await tmux.sendKeys(st.tmux, 'Enter');
      accepted = await waitAccepted(name, sentAt, ACCEPT_WAIT_MS);
    }
    return { sentAt, accepted, transcript, turnIndex };
  });
}

// send 가 만든 턴 (send 이후 첫 턴). 끝난 직후 다른 send 가 새 턴을 시작해도 남의 턴을 안 읽음
export function turnOf(name: string, res: SendResult): Turn | undefined {
  const file = transcriptFile(name);
  if (!file) return undefined;
  const turns = readTurns(file);
  // /clear 등으로 트랜스크립트가 바뀌었으면 위치를 못 믿으니 마지막 턴
  if (file !== res.transcript || turns.length <= res.turnIndex) return turns.at(-1);
  return turns[res.turnIndex];
}

export const turnText = (t?: Turn) => (t?.texts.length ? t.texts.join('\n\n') : undefined);

const SETTLE_TIMEOUT_MS = 5_000;

// Stop 훅은 마지막 답 줄이 트랜스크립트 파일에 쓰이기 전에 옴 (실측: Stop 보다 80~130ms 늦게 파일에 나타남).
// Stop 직후 바로 읽으면 마지막 답을 놓치니까, 그 턴이 end_turn 으로 끝났다고 기록될 때까지 잠깐 더 기다림.
// waiting(승인 대기) 처럼 턴이 안 끝난 채 멈춘 경우는 기다려도 안 끝나니까 바로 지금까지의 걸 돌려줌.
export async function settledTurnOf(name: string, res: SendResult, st: SessionStatus): Promise<Turn | undefined> {
  // 사람이 중단한 턴은 기다려도 안 끝남
  if (st.state !== 'idle' || st.event === 'Interrupted') return turnOf(name, res);
  const deadline = Date.now() + SETTLE_TIMEOUT_MS;
  for (;;) {
    const t = turnOf(name, res);
    if (t?.complete || Date.now() > deadline) return t;
    await sleep(50);
  }
}

const MCP_RECONNECT_RE = /reconnected to cardinal/i;
const MCP_RECONNECT_FAIL_RE = /(failed|error)[^\n]*cardinal|cardinal[^\n]*(failed|error)/i;

// 카디널 서버가 다시 뜨면 claude 는 끊긴 카디널 MCP 를 스스로 다시 붙지 않음 (실측: 도구가 사라진 채로 남음).
// 서버가 뜬 뒤 살아있는 MCP 세션마다 부름: send 와 같은 락으로 한 줄로 서서, 손 놓았을 때 /mcp reconnect 를 침
export async function mcpReconnect(name: string, queueTimeoutMs = 600_000): Promise<boolean> {
  const meta = readMeta(name);
  if (!meta) throw new Error(`모르는 세션: ${name}`);
  if (!meta.mcp) throw new Error(`카디널 MCP 없이 띄운 세션: ${name}`);
  // agy 는 stdio 다리(agy-mcp.ts)가, codex 는 자체 HTTP MCP 클라이언트가 요청마다 서버에 새로 붙어서 (서버가 stateless) 다시 붙일 게 없음
  if (agy.agentOf(meta) !== 'claude') return true;
  const deadline = Date.now() + queueTimeoutMs;
  return withLock(path.join(stateDir(meta), 'send.lock'), queueTimeoutMs, async () => {
    let st = await getStatus(name);
    if (!st.alive) throw new Error(`세션 안 살아있음: ${name}`);
    if (st.state === 'busy' || st.state === 'starting') st = await wait(name, { timeoutMs: Math.max(1, deadline - Date.now()) });
    if (!st.alive || st.state === 'ended') throw new Error(`세션 안 살아있음: ${name}`);
    if (st.trustPrompt || st.state === 'waiting') throw new Error(`${name}: 다이얼로그 대기 중이라 못 함 (${st.detail ?? st.state})`);
    if (st.restoredInput) {
      await tmux.sendKeys(st.tmux, 'C-u', ...Array.from({ length: 40 }, () => ['BSpace', 'C-u']).flat());
      await sleep(150);
    }
    const before = (await tmux.capturePane(st.tmux).catch(() => '')).match(new RegExp(MCP_RECONNECT_RE, 'gi'))?.length ?? 0;
    await tmux.pasteText(st.tmux, '/mcp reconnect cardinal');
    await sleep(200);
    await tmux.sendKeys(st.tmux, 'Enter');
    for (let i = 0; i < 40; i++) {
      await sleep(250);
      const scr = await tmux.capturePane(st.tmux).catch(() => '');
      if ((scr.match(new RegExp(MCP_RECONNECT_RE, 'gi'))?.length ?? 0) > before) return true;
      if (MCP_RECONNECT_FAIL_RE.test(scr.split('/mcp reconnect cardinal').pop() ?? '')) return false;
    }
    return false;
  });
}

export async function keys(name: string, ...k: string[]): Promise<void> {
  const st = await getStatus(name);
  if (!st.alive) throw new Error(`세션 안 살아있음: ${name}`);
  await tmux.sendKeys(st.tmux, ...k);
}

export interface WaitOptions {
  since?: number; // 이 시각 이후에 찍힌 상태만 인정 (send 직후 대기용)
  timeoutMs?: number;
  until?: SessionState[];
  accept?: (st: SessionStatus) => boolean; // 추가 조건
}

// 세션이 손 놓을 때까지(idle/waiting/ended) 대기
export async function wait(name: string, opts: WaitOptions = {}): Promise<SessionStatus> {
  const until = opts.until ?? ['idle', 'waiting', 'ended'];
  const deadline = opts.timeoutMs ? Date.now() + opts.timeoutMs : Infinity;
  for (;;) {
    const st = await getStatus(name);
    // 신뢰 다이얼로그는 사람(또는 --trust)이 넘겨야 풀림. 기다려봐야 소용없으니 바로 돌려줌
    if (st.trustPrompt) return st;
    const fresh = !opts.since || (st.stateAt && Date.parse(st.stateAt) >= opts.since) || st.state === 'ended';
    if (fresh && until.includes(st.state) && (!opts.accept || opts.accept(st))) return st;
    if (Date.now() > deadline) throw Object.assign(new Error(`대기 시간 초과: ${name} (${st.state})`), { status: st });
    await sleep(500);
  }
}

export async function kill(name: string, purge = false): Promise<void> {
  const meta = readMeta(name);
  if (!meta) throw new Error(`모르는 세션: ${name}`);
  if (purge) {
    if (await tmux.hasSession(meta.tmux)) await tmux.killSession(meta.tmux);
    return removeSession(name);
  }
  // tmux 를 죽이기 전에 표시 (죽는 claude 의 SessionEnd 훅보다 먼저, 훅이 못 건드리는 meta 에)
  writeMeta({ ...meta, killedAt: new Date().toISOString() });
  if (await tmux.hasSession(meta.tmux)) await tmux.killSession(meta.tmux);
  const dir = stateDir(meta);
  if (fs.existsSync(dir)) writeState(dir, { ...(readState(dir) ?? {}), state: 'ended', at: new Date().toISOString(), event: 'Kill' });
}
