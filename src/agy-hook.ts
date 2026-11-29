// Antigravity CLI(agy) 훅으로 불리는 스크립트. hook.ts(Claude Code 용)의 agy 판.
// stdin 으로 agy 훅 이벤트 JSON(camelCase) 받아서 같은 상태 파일(state.json / events.jsonl) 갱신.
//
// agy 는 훅을 ~/.gemini/config/hooks.json, <프로젝트>/.agents/hooks.json, 플러그인 hooks.json 에서만 읽음
// (--settings 나 settings.json 의 hooks 는 안 읽음). 그래서 카디널 플러그인(agy.ts ensurePlugin)의 hooks.json 이
// 모든 agy 프로세스에서 불리고, 카디널이 띄운 세션만 tmux 환경변수로 이 스크립트와 훅 폴더를 알려줌:
//   CARDINAL_AGY_HOOK = 이 파일 경로 (플러그인 훅 명령이 이게 있을 때만 node 로 부름. 없으면 아무것도 안 함)
//   CARDINAL_HOOK_DIR = 이 세션 인스턴스의 훅 폴더
//
// 실측 (agy 1.5.19):
//  - SessionStart 는 뜰 때가 아니라 새 대화의 첫 입력 때 한 번 (뒤이어 PreInvocation). /clear 뒤 첫 입력 때 또 옴
//  - 턴마다 PreInvocation → (PreToolUse → PostToolUse)* → PostInvocation → … → Stop(fullyIdle: true)
//  - Esc 로 중단하면 Stop 이 안 옴 (트랜스크립트에도 표시 없음) → 화면 판정(session.ts screenSaysStopped)으로 보정
//  - PreToolUse 에 {} 를 출력하면 도구가 거부됨 (decision 필수). 아무것도 안 출력하면 평소대로 → 출력은 SessionStart 만
//  - 승인 대기 알림 훅은 없음 → waiting 은 화면으로 판정 (session.ts)
import fs from 'node:fs';
import path from 'node:path';
import { AGY_PROMPT_FILE } from './agy.js';
import { appendEvent, readState, writeState, type SessionState } from './store.js';

interface AgyHookInput {
  hookEventName: string;
  conversationId?: string;
  transcriptPath?: string;
  cwd?: string;
  lastUserInput?: string;
  modelName?: string;
  toolCall?: { name?: string; args?: unknown };
  terminationReason?: string;
  fullyIdle?: boolean;
  error?: string;
  invocationNum?: number;
}

const clip = (s: string | undefined, n = 200) =>
  s === undefined ? undefined : s.length > n ? s.slice(0, n) + '…' : s;

function nextState(e: AgyHookInput): SessionState | undefined {
  switch (e.hookEventName) {
    case 'SessionStart':
    case 'PreInvocation':
    case 'PreToolUse':
    case 'PostToolUse':
      return 'busy';
    case 'Stop':
      // fullyIdle=false 면 아직 뭔가(이어지는 실행) 남은 것. 그땐 그대로 두고 다음 Stop 을 기다림
      return e.fullyIdle === false ? undefined : 'idle';
    default:
      return undefined; // PostInvocation 등: 로그만
  }
}

async function main() {
  const dir = process.env.CARDINAL_HOOK_DIR;
  if (!dir || !fs.existsSync(dir)) return; // 카디널 세션 아님, 또는 이미 지워진 세션

  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  const e = JSON.parse(raw) as AgyHookInput;
  const at = new Date().toISOString();

  // 새 대화 첫 입력: 카디널 안내를 시스템 메시지로 넣음 (claude 의 --append-system-prompt 대신).
  // 대화 기록에 남아서 --conversation 으로 이어도 그대로 있음
  if (e.hookEventName === 'SessionStart') {
    try {
      const prompt = fs.readFileSync(path.join(dir, AGY_PROMPT_FILE), 'utf8');
      if (prompt.trim()) process.stdout.write(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: prompt } }] }));
    } catch {
      // 안내 파일 없음 → 그냥 진행
    }
  }

  appendEvent(dir, {
    at,
    event: e.hookEventName,
    tool: e.toolCall?.name,
    prompt: e.hookEventName === 'PreInvocation' && e.invocationNum === 0 ? clip(e.lastUserInput, 2000) : undefined,
    reason: e.terminationReason,
    message: e.error || undefined,
    toolInput: e.toolCall?.args === undefined ? undefined : clip(JSON.stringify(e.toolCall.args), 300),
    claudeSessionId: e.conversationId,
  });

  const state = nextState(e);
  if (!state) return;

  const prev = readState(dir);
  // 턴 밖에서 튀어나온 도구 이벤트는 반영 안 함 (hook.ts 와 같은 규칙). 턴은 항상 SessionStart/PreInvocation 으로 시작
  const toolEvent = e.hookEventName === 'PreToolUse' || e.hookEventName === 'PostToolUse';
  if (toolEvent && prev?.state !== 'busy' && prev?.state !== 'waiting') return;
  const turnStart = e.hookEventName === 'SessionStart' || (e.hookEventName === 'PreInvocation' && e.invocationNum === 0);
  writeState(dir, {
    state,
    at,
    event: e.hookEventName,
    detail: state === 'busy' ? (turnStart ? clip(e.lastUserInput) : prev?.detail) : undefined,
    tool: toolEvent ? e.toolCall?.name : state === 'busy' && !turnStart ? prev?.tool : undefined,
    transcriptPath: e.transcriptPath ?? prev?.transcriptPath,
    // agy 대화 ID (/clear 하면 바뀜). 필드 이름은 claude 세션과 같이 씀
    claudeSessionId: e.conversationId ?? prev?.claudeSessionId,
  });
}

// 훅이 실패해도 agy 흐름은 절대 막지 않기 (출력 없이 0 으로 끝나면 평소대로)
main().catch(() => {}).finally(() => process.exit(0));
