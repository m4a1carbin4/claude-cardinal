// Antigravity CLI(agy) 세션용 카디널 MCP 다리: stdio(MCP) ⇄ 카디널 서버의 Streamable HTTP MCP.
//
// 왜 필요한가: agy 는 MCP 설정을 ~/.gemini/config/mcp_config.json, <프로젝트>/.agents/mcp_config.json, 플러그인
// mcp_config.json 에서만 읽고 (--settings 로는 못 넣음, 실측 "unknown setting mcpServers"), 플러그인 설정의 ${VAR} 도
// 환경변수로 안 풀림 (실측: 문자 그대로 "${CARDINAL_MCP_URL}" 로 요청함). 그래서 세션마다 다른 주소·키를 직접 못 넣음.
// → 카디널 플러그인(agy-plugin.ts)에 이 다리를 stdio 서버로 등록하고, 세션별 값은 tmux 가 넣어준 환경변수로 받음:
//   CARDINAL_MCP_URL       /mcp/worker 또는 /mcp/master 까지 붙은 주소
//   CARDINAL_INSTANCE      X-Cardinal-Instance 헤더
//   CARDINAL_MCP_KEY       X-Cardinal-Key 헤더 (서버 비밀 키로 만든 HMAC)
// 카디널이 띄운 세션이 아니면(환경변수 없음) 도구 0개짜리 빈 서버로 답함 → 사용자가 직접 띄운 agy 엔 아무 영향 없음.
//
// 카디널 MCP 서버는 stateless 라 요청마다 독립. 서버가 다시 떠도 다음 요청부터 그냥 됨 (claude 처럼 /mcp reconnect 가 필요 없음).
// 기본은 받은 주소. 거기 연결이 안 되면 서버가 다른 주소로 다시 떴을 수 있으니 ~/.cardinal/server.json 주소로 한 번 더.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import readline from 'node:readline';

// 플러그인 폴더에 이 파일만 복사돼서 돌기 때문에 다른 dist 파일을 import 하지 않음 (paths.ts 와 같은 계산)
const CARDINAL_HOME = process.env.CARDINAL_HOME ?? path.join(os.homedir(), '.cardinal');

type Msg = { jsonrpc: '2.0'; id?: string | number | null; method?: string; params?: any; result?: any; error?: any };

const URL_ENV = process.env.CARDINAL_MCP_URL;
const INSTANCE = process.env.CARDINAL_INSTANCE;
const KEY = process.env.CARDINAL_MCP_KEY;
const active = !!(URL_ENV && INSTANCE && KEY);

const out = (m: Msg) => process.stdout.write(JSON.stringify(m) + '\n');

// 서버가 다른 주소로 다시 떴을 때의 주소. 경로(/mcp/<레벨>)는 처음 받은 걸 유지
function fallbackUrl(): string | undefined {
  try {
    const info = JSON.parse(fs.readFileSync(path.join(CARDINAL_HOME, 'server.json'), 'utf8')) as { url?: string };
    const url = info.url ? info.url.replace(/\/$/, '') + new URL(URL_ENV!).pathname : undefined;
    return url !== URL_ENV ? url : undefined;
  } catch {
    return undefined;
  }
}

async function post(url: string, m: Msg): Promise<Response> {
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
      'x-cardinal-instance': INSTANCE!,
      'x-cardinal-key': KEY!,
    },
    body: JSON.stringify(m),
  });
}

// 응답이 JSON 하나이거나 SSE 스트림(data: 줄마다 JSON-RPC 메시지)
async function forward(m: Msg): Promise<Msg[]> {
  let res: Response;
  try {
    res = await post(URL_ENV!, m);
  } catch (e) {
    const alt = fallbackUrl();
    if (!alt) throw e;
    res = await post(alt, m);
  }
  if (res.status === 202 || res.status === 204) return [];
  const body = await res.text();
  if (!res.ok) throw new Error(`카디널 MCP 서버 응답 ${res.status}: ${body.slice(0, 200)}`);
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const msgs: Msg[] = [];
    for (const ev of body.split(/\r?\n\r?\n/)) {
      const data = ev
        .split(/\r?\n/)
        .filter((l) => l.startsWith('data:'))
        .map((l) => l.slice(5).replace(/^ /, ''))
        .join('\n');
      if (data) msgs.push(JSON.parse(data));
    }
    return msgs;
  }
  return body.trim() ? [JSON.parse(body)] : [];
}

// 카디널 세션이 아닐 때: 도구 없는 빈 서버
function idle(m: Msg): Msg | undefined {
  if (m.id === undefined || m.id === null) return undefined; // 알림
  if (m.method === 'initialize')
    return {
      jsonrpc: '2.0',
      id: m.id,
      result: {
        protocolVersion: m.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'cardinal', version: '0' },
        instructions: '카디널이 띄운 세션이 아니라 카디널 도구가 없음',
      },
    };
  if (m.method === 'tools/list') return { jsonrpc: '2.0', id: m.id, result: { tools: [] } };
  if (m.method === 'ping') return { jsonrpc: '2.0', id: m.id, result: {} };
  return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: '카디널 세션 아님' } };
}

async function handle(m: Msg): Promise<void> {
  if (!active) {
    const r = idle(m);
    if (r) out(r);
    return;
  }
  try {
    for (const r of await forward(m)) out(r);
  } catch (e: any) {
    if (m.id !== undefined && m.id !== null) out({ jsonrpc: '2.0', id: m.id, error: { code: -32000, message: e?.message ?? String(e) } });
  }
}

// 요청은 동시에 여러 개 올 수 있음 (오래 기다리는 session_wait 중에 다른 도구 호출). 줄마다 따로 처리
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let m: Msg;
  try {
    m = JSON.parse(line);
  } catch {
    return;
  }
  void handle(m);
});
rl.on('close', () => setTimeout(() => process.exit(0), 100));
