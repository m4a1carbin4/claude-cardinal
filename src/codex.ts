// OpenAI Codex CLI(codex) 세션 지원: 띄울 때 설정(-c 오버라이드)과 롤아웃(트랜스크립트) 파서.
// session.ts 가 meta.agent === 'codex' 인 세션에서 씀. 확인한 버전: codex-cli 0.160 ~ 0.177
//
// agy 와 달리 사용자 전역 설정이나 플러그인 파일을 하나도 안 건드림. codex 는 -c key=value(TOML) 오버라이드를
// 그 프로세스에만 적용하니까 훅·MCP·안내·신뢰를 전부 명령줄로 넘김 (실측):
//  - 훅:   -c 'hooks.<이벤트>=[{hooks=[{type="command",command="…",timeout=10}]}]' + --dangerously-bypass-hook-trust
//          (비관리 훅은 원래 /hooks 에서 사람이 신뢰해야 돎. 이 플래그가 그 프로세스에만 건너뜀)
//          훅 입력 JSON 은 claude 훅과 같은 snake_case (session_id, transcript_path, hook_event_name, prompt, tool_name …)
//          → hook.ts 를 그대로 씀. SessionStart 는 뜰 때 바로 옴 (agy 와 다름). 승인 대기는 PermissionRequest, Esc 중단은 Interrupt 훅
//  - MCP:  -c 'mcp_servers.cardinal.url=…' (Streamable HTTP 직접 지원 → agy 처럼 stdio 다리가 필요 없음).
//          헤더 값은 env_http_headers 로 환경변수에서 읽게 해서 키가 명령줄(ps)에 안 보임. 도구 이름은 claude 와 같은 mcp__cardinal__*
//  - 안내: -c developer_instructions="…" (claude 의 --append-system-prompt 대신)
//  - 신뢰: -c 'projects={"<폴더>"={trust_level="trusted"}}' (이 프로세스에만, config.toml 에 안 저장됨. 점이 든 경로 때문에 인라인 테이블)
//  - 업데이트 안내: -c check_for_update_on_startup=false (안 끄면 뜰 때 "Update now" 선택창이 떠서 Enter 가 설치를 실행해버림)
import os from 'node:os';
import path from 'node:path';
import type { ToolCall, Turn } from './transcript.js';

const CODEX_HOME = process.env.CODEX_HOME ?? path.join(os.homedir(), '.codex');
export { CODEX_HOME };

// TOML 문자열 리터럴 (JSON 문자열은 TOML 기본 문자열로도 유효)
const toml = (s: string) => JSON.stringify(s);

const HOOK_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PermissionRequest', 'PostToolUse', 'Stop', 'Interrupt'];

export interface McpEnv {
  url: string; // /mcp/worker | /mcp/master | /mcp/admin 까지 붙은 주소
}

// 카디널 MCP 헤더 값을 담는 환경변수 이름 (값은 tmux 환경변수로 들어감)
export const MCP_ENV = { instance: 'CARDINAL_INSTANCE', key: 'CARDINAL_MCP_KEY' };

// 세션별 -c 오버라이드 인자 (명령줄에 그대로 붙일 [-c, 값, ...] 배열)
export function configArgs(opts: {
  hookCommand: string; // node hook.js <훅 폴더>
  cwd: string;
  trust?: boolean;
  instructions?: string;
  mcp?: McpEnv;
}): string[] {
  const c: string[] = [];
  const set = (kv: string) => c.push('-c', kv);
  set('check_for_update_on_startup=false');
  for (const ev of HOOK_EVENTS) set(`hooks.${ev}=[{hooks=[{type="command",command=${toml(opts.hookCommand)},timeout=10}]}]`);
  // 점이 든 경로(~/.cardinal/…)는 -c 의 점 경로 파서가 따옴표를 무시하고 쪼개서 에러 → projects 를 통째로 인라인 테이블로 줌
  // (이 프로세스에만 적용. 사용자의 다른 프로젝트 신뢰 설정은 이 세션이 안 쓰니 상관없음)
  if (opts.trust) set(`projects={${toml(opts.cwd)}={trust_level="trusted"}}`);
  if (opts.instructions) set(`developer_instructions=${toml(opts.instructions)}`);
  if (opts.mcp) {
    set(`mcp_servers.cardinal.url=${toml(opts.mcp.url)}`);
    set(
      `mcp_servers.cardinal.env_http_headers={"X-Cardinal-Instance"=${toml(MCP_ENV.instance)},"X-Cardinal-Key"=${toml(MCP_ENV.key)}}`,
    );
    // session_send wait / session_wait 가 최대 3600초 기다림 (claude 쪽 MCP_TOOL_TIMEOUT 과 같은 이유)
    set('mcp_servers.cardinal.tool_timeout_sec=3700');
    // 카디널 도구는 매번 승인 묻지 않음 (claude 의 --allowedTools mcp__cardinal 과 같음)
    set('mcp_servers.cardinal.default_tools_approval_mode="approve"');
  }
  return c;
}

// codex 는 SessionStart 에서 세션 ID 를 알려주므로 agy 와 달리 미리 정할 필요 없음.
// 단 ID 를 띄울 때 정할 수는 없음 → 첫 SessionStart 훅이 state 에 적음 (resume 은 그 ID 로)
export const RESUME_ARGS = (id: string) => ['resume', id];

// ---------- 화면 ----------

// 처음 쓰는 폴더: "Trust this folder?" (기본 선택이 "1. Trust and continue" 라 Enter 로 넘어감)
export const TRUST_PROMPT_RE = /Trust this folder\?/;
// 입력 대기 화면 맨 아래 줄 ("← for agents · ? for shortcuts"). 구버전은 "? for shortcuts" 만
export const READY_RE = /\? for shortcuts/;
// 작업 중엔 상태 줄에 "Working (10s • esc to interrupt)". 입력창 아래 상태 줄 위치가 버전마다 달라서 아래쪽 여러 줄에서 찾음
export const BUSY_RE = /esc to interrupt/i;
// 승인 선택창 (명령·패치 실행 승인 등). 맨 아래 쪽에 이 안내가 뜸 (실측)
export const DIALOG_RE = /Press enter to confirm or esc to cancel/i;
export const PERMISSION_RE = /\$ (.+)\n/;

export const lastLines = (screen: string, n = 3) =>
  screen
    .split('\n')
    .filter((l) => l.trim())
    .slice(-n)
    .join('\n');

// ---------- 롤아웃(트랜스크립트) ----------
// ~/.codex/sessions/YYYY/MM/DD/rollout-<시각>-<세션 ID>.jsonl (경로는 훅의 transcript_path 가 알려줌). 한 줄 = 한 레코드:
//   {"timestamp":"…Z","type":"session_meta","payload":{"id":"…","cwd":"…",…}}
//   {"type":"event_msg","payload":{"type":"task_started","turn_id":"…"}}                      ← 턴 시작
//   {"type":"event_msg","payload":{"type":"item_completed","item":{"type":"UserMessage","content":[{"type":"text","text":"지시"}]}}}
//   … item.type: AgentMessage(phase commentary|final_answer, content[].text) / McpToolCall(server, tool, arguments) /
//     CommandExecution(command[]) / Reasoning …
//   {"type":"event_msg","payload":{"type":"task_complete","last_agent_message":"…"}}          ← 정상 종료
//   {"type":"event_msg","payload":{"type":"turn_aborted","reason":"interrupted"}}            ← Esc 중단 (이건 기록이 남음)
// 같은 내용이 response_item 줄로도 중복해서 기록되니 event_msg 쪽만 씀.

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

export const isCodexRecord = (rec: any) => rec && typeof rec === 'object' && rec.type === 'session_meta' && !!rec.payload;

const itemText = (item: any): string =>
  (Array.isArray(item?.content) ? item.content : [])
    .map((b: any) => (typeof b?.text === 'string' ? b.text : ''))
    .join('')
    .trim();

function toolOf(item: any): ToolCall | undefined {
  switch (item?.type) {
    case 'McpToolCall':
      return { name: `mcp__${item.server}__${item.tool}`, input: clip(JSON.stringify(item.arguments ?? {}), 300) };
    case 'CommandExecution':
      return {
        name: 'Bash',
        input: clip(JSON.stringify({ command: Array.isArray(item.command) ? item.command.slice(2).join(' ') || item.command.join(' ') : item.command }), 300),
      };
    case 'UserMessage':
    case 'AgentMessage':
    case 'Reasoning':
    case undefined:
      return undefined;
    default:
      return { name: String(item.type), input: '' };
  }
}

export function parseTurns(raw: string): Turn[] {
  const turns: Turn[] = [];
  let cur: Turn | undefined;
  for (const line of raw.split('\n')) {
    if (!line) continue;
    let rec: any;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // 쓰는 중인 마지막 줄
    }
    if (rec.type !== 'event_msg') continue;
    const p = rec.payload ?? {};
    switch (p.type) {
      case 'task_started':
        // 사람 입력으로 시작한 턴만. (다른 에이전트가 시킨 턴 등은 turn_trigger 가 다름)
        cur = { prompt: '', promptAt: rec.timestamp, texts: [], tools: [], complete: false, interrupted: false };
        turns.push(cur);
        break;
      case 'item_completed': {
        if (!cur) break;
        const item = p.item;
        if (item?.type === 'UserMessage') {
          if (!cur.prompt) cur.prompt = itemText(item);
        } else if (item?.type === 'AgentMessage') {
          const t = itemText(item);
          if (t) cur.texts.push(t);
        } else {
          const tool = toolOf(item);
          if (tool) cur.tools.push(tool);
        }
        break;
      }
      case 'task_complete':
        if (cur) {
          cur.complete = true;
          cur.endedAt = rec.timestamp;
        }
        break;
      case 'turn_aborted':
        if (cur) {
          cur.interrupted = true;
          cur.complete = false;
          cur.endedAt = rec.timestamp;
        }
        break;
    }
  }
  return turns;
}

// 끝에서부터 보고 마지막 턴이 중단(turn_aborted)으로 끝났으면 그 시각
export function interruptedAtTail(raw: string): string | undefined {
  const lines = raw.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    let rec: any;
    try {
      rec = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    if (rec.type !== 'event_msg') continue;
    const t = rec.payload?.type;
    if (t === 'turn_aborted') return rec.timestamp;
    if (t === 'task_started' || t === 'task_complete') return undefined;
  }
  return undefined;
}
