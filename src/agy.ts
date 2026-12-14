// Antigravity CLI(agy) 세션 지원: 카디널 플러그인 설치, 띄울 때 설정, 트랜스크립트 파서.
// session.ts 가 meta.agent === 'agy' 인 세션에서 씀. 확인한 버전: agy 1.5.19
//
// 세션별로 따로 줄 수 있는 게 적어서 이렇게 나눔 (자세한 건 docs/session-system.md "Antigravity 세션"):
//  - 훅·MCP: agy 는 전역(~/.gemini/config) / 프로젝트(.agents/) / 플러그인 설정에서만 읽음. 사용자 전역 설정이나
//    작업 폴더(사용자 저장소)를 건드리지 않게 카디널 전용 플러그인 ~/.gemini/config/plugins/cardinal/ 을 둠.
//    플러그인 내용은 설치 경로와 무관하게 고정이고, 카디널이 띄운 프로세스만 tmux 환경변수(CARDINAL_AGY_HOOK 등)로 켜짐
//    → 사용자가 직접 띄운 agy 에선 훅은 아무것도 안 하고 MCP 는 도구 0개짜리 빈 서버
//  - 신뢰 목록·권한: --settings (그 세션에만, 저장 안 됨). 사용자 설정의 목록에 카디널 것만 더해서 넘김
//  - 카디널 안내(시스템 프롬프트): SessionStart 훅이 injectSteps 시스템 메시지로 넣음 (agy-hook.ts)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT } from './paths.js';
import type { ToolCall, Turn } from './transcript.js';

export type Agent = 'claude' | 'agy' | 'codex';
export const AGENTS: Agent[] = ['claude', 'agy', 'codex'];
export const agentOf = (meta: { agent?: Agent }): Agent => meta.agent ?? 'claude';

const GEMINI_DIR = path.join(os.homedir(), '.gemini');
const AGY_APP_DIR = path.join(GEMINI_DIR, 'antigravity-cli');
export const PLUGIN_NAME = 'cardinal';
const PLUGIN_DIR = path.join(GEMINI_DIR, 'config', 'plugins', PLUGIN_NAME);
// 플러그인 MCP 서버 이름은 agy 가 "<플러그인>_<서버>" 로 붙임 (실측: cardinal-probe_cardprobe)
export const MCP_SERVER = `${PLUGIN_NAME}_cardinal`;

// SessionStart 훅이 넣을 카디널 안내. session.ts 가 세션 띄울 때 훅 폴더에 써둠 (agy-hook.ts 가 읽음)
export const AGY_PROMPT_FILE = 'agy-prompt.md';

export const transcriptPath = (conversationId: string) =>
  path.join(AGY_APP_DIR, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');

// ---------- 플러그인 ----------

// 플러그인 훅: 카디널이 띄운 세션만(환경변수가 있을 때만) 카디널 훅 스크립트를 부름. 없으면 출력 없이 0 → agy 는 평소대로
const HOOK_CMD = '[ -n "$CARDINAL_AGY_HOOK" ] && exec "${CARDINAL_NODE:-node}" "$CARDINAL_AGY_HOOK"; exit 0';
const handler = { type: 'command', command: HOOK_CMD, timeout: 10 };

function pluginFiles(): Record<string, string> {
  const json = (x: unknown) => JSON.stringify(x, null, 2) + '\n';
  return {
    'plugin.json': json({
      name: PLUGIN_NAME,
      description: '카디널(Cardinal)이 tmux 로 띄운 agy 세션의 상태 훅과 카디널 MCP 다리. 카디널 밖에서 띄운 agy 에선 아무것도 안 함',
    }),
    'hooks.json': json({
      cardinal: {
        SessionStart: [handler],
        PreInvocation: [handler],
        PostInvocation: [handler],
        Stop: [handler],
        PreToolUse: [{ matcher: '*', hooks: [handler] }],
        PostToolUse: [{ matcher: '*', hooks: [handler] }],
      },
    }),
    'mcp_config.json': json({
      mcpServers: {
        cardinal: {
          command: 'sh',
          // ${PLUGIN_ROOT} 는 agy 가 플러그인 MCP 설정에서 풀어줌. $0 = 다리 스크립트
          args: ['-c', 'exec "${CARDINAL_NODE:-node}" "$0"', '${PLUGIN_ROOT}/bridge.mjs'],
          // session_send wait / session_wait 가 최대 3600초 기다림 (claude 쪽 MCP_TOOL_TIMEOUT 과 같은 이유)
          timeoutSeconds: 3700,
        },
      },
    }),
    // agy-mcp.ts 는 다른 dist 파일을 import 하지 않아서 이 파일 하나로 돎
    'bridge.mjs': fs.readFileSync(path.join(ROOT, 'dist', 'agy-mcp.js'), 'utf8'),
  };
}

// agy 세션을 띄울 때마다 확인하고, 내용이 다를 때만 씀 (같은 기기의 다른 카디널 설치가 써도 내용이 같음)
export function ensurePlugin(): void {
  fs.mkdirSync(PLUGIN_DIR, { recursive: true });
  for (const [file, content] of Object.entries(pluginFiles())) {
    const p = path.join(PLUGIN_DIR, file);
    let cur: string | undefined;
    try {
      cur = fs.readFileSync(p, 'utf8');
    } catch {
      cur = undefined;
    }
    if (cur === content) continue;
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, content);
    fs.renameSync(tmp, p);
  }
}

// 카디널 훅/다리를 켜는 환경변수 (tmux 세션 env 로 들어감)
export function hookEnv(hookDir: string): string[] {
  return [
    `CARDINAL_AGY_HOOK=${path.join(ROOT, 'dist', 'agy-hook.js')}`,
    `CARDINAL_NODE=${process.execPath}`,
    `CARDINAL_HOOK_DIR=${hookDir}`,
  ];
}

// ---------- --settings ----------

function userSettings(): Record<string, any> {
  try {
    return JSON.parse(fs.readFileSync(path.join(AGY_APP_DIR, 'settings.json'), 'utf8'));
  } catch {
    return {};
  }
}

// --settings 의 키는 사용자 설정을 통째로 덮을 수 있어서, 사용자 목록에 카디널 것만 더한 걸 넘김
export function sessionSettings(opts: { trustDirs?: string[]; mcp: boolean }): Record<string, unknown> {
  const user = userSettings();
  const out: Record<string, unknown> = {};
  if (opts.trustDirs?.length) {
    const cur: string[] = Array.isArray(user.trustedWorkspaces) ? user.trustedWorkspaces : [];
    out.trustedWorkspaces = [...new Set([...cur, ...opts.trustDirs])];
  }
  if (opts.mcp) {
    const perms = user.permissions && typeof user.permissions === 'object' ? user.permissions : {};
    const allow: string[] = Array.isArray(perms.allow) ? perms.allow : [];
    out.permissions = { ...perms, allow: [...new Set([...allow, `mcp(${MCP_SERVER}/*)`])] };
  }
  return out;
}

// ---------- 화면 ----------

// 처음 쓰는 폴더: "Do you trust the contents of this project?" (기본 선택이 "Yes, I trust this folder" 라 Enter 로 넘어감)
export const TRUST_PROMPT_RE = /trust the contents of this project/i;
// 입력 대기 화면 맨 아래 줄. 작업 중엔 "esc to cancel"
export const READY_RE = /\? for shortcuts/;

// 작업 중에 뜨는 선택 다이얼로그 (명령/도구 실행 승인 등). 승인 대기 훅이 없어서 화면으로 판정.
// 맨 아래 몇 줄에 "↑/↓ Navigate" 안내가 뜸 (실측: "Requesting permission for: … Run this command? > 1. Yes, run command …")
export const DIALOG_RE = /↑\/↓ Navigate/;
export const PERMISSION_RE = /Requesting permission for:\s*\n\s*(.+)/;

export const lastLines = (screen: string, n = 3) =>
  screen
    .split('\n')
    .filter((l) => l.trim())
    .slice(-n)
    .join('\n');

// ---------- 트랜스크립트 ----------
// ~/.gemini/antigravity-cli/brain/<대화 ID>/.system_generated/logs/transcript.jsonl, 한 줄 = 한 스텝 (실측):
//   {"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","status":"DONE","created_at":"…Z",
//    "content":"<USER_REQUEST>\n지시\n</USER_REQUEST>\n<ADDITIONAL_METADATA>…"}
//   {"type":"PLANNER_RESPONSE","source":"MODEL","content":"답","tool_calls":[{"name":"run_command","args":{…}}],…}
//   {"type":"GENERIC","source":"MODEL","content":"도구 결과…"}  ← 도구 실행 결과 등
// 턴 = 사람 입력(USER_INPUT/USER_EXPLICIT)부터 다음 사람 입력 전까지. 도구 호출 없는 PLANNER_RESPONSE 로 끝나면 완료.
// Esc 중단은 기록이 안 남음 (실측) → interrupted 는 여기서 못 앎 (session.ts 가 화면으로 판정)

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n) + '…' : s);

export const isAgyRecord = (rec: any) => rec && typeof rec === 'object' && 'step_index' in rec;

function userRequest(content: string): string {
  const m = content.match(/<USER_REQUEST>\n?([\s\S]*?)\n?<\/USER_REQUEST>/);
  return (m ? m[1] : content).trim();
}

// 트랜스크립트의 도구 인자 값은 JSON 으로 한 번 더 감싼 문자열 ("\"ls -la\"", "5000") → 풀어서 보여줌
function unwrapArgs(args: unknown): unknown {
  if (!args || typeof args !== 'object') return args;
  return Object.fromEntries(
    Object.entries(args as Record<string, unknown>).map(([k, v]) => {
      if (typeof v !== 'string') return [k, v];
      try {
        return [k, JSON.parse(v)];
      } catch {
        return [k, v];
      }
    }),
  );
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
    if (rec.type === 'USER_INPUT') {
      if (rec.source !== 'USER_EXPLICIT') continue;
      cur = {
        prompt: userRequest(String(rec.content ?? '')),
        promptAt: rec.created_at,
        texts: [],
        tools: [],
        complete: false,
        interrupted: false,
      };
      turns.push(cur);
      continue;
    }
    if (!cur) continue;
    if (rec.type === 'PLANNER_RESPONSE') {
      const text = typeof rec.content === 'string' ? rec.content.trim() : '';
      if (text) cur.texts.push(text);
      const calls: ToolCall[] = (rec.tool_calls ?? []).map((c: any) => ({
        name: String(c?.name ?? '?'),
        input: clip(JSON.stringify(unwrapArgs(c?.args ?? {})), 300),
      }));
      cur.tools.push(...calls);
      cur.complete = !calls.length && rec.status === 'DONE';
      cur.endedAt = rec.created_at;
    }
    // 그 밖의 스텝(도구 결과 등)은 complete 를 안 바꿈: 도구를 부른 응답 뒤라 이미 미완료
  }
  return turns;
}
