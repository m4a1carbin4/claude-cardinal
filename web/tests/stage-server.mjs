// 브라우저 테스트용 진짜 카디널 서버 (임시 홈·임의 포트, 가짜 세션: server/tests/stage_server.py)
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createInterface } from 'node:readline';

const serverDir = resolve('../server');

export async function startServer(t) {
  const proc = spawn(process.env.PYTHON || resolve(serverDir, '.venv/bin/python'), ['tests/stage_server.py'], {
    cwd: serverDir,
    env: { ...process.env, PYTHONPATH: serverDir, CARDINAL_WEB_DIST: resolve(process.env.STAGE_DIST || 'dist') },
    stdio: ['ignore', 'pipe', process.env.STAGE_DEBUG ? 'inherit' : 'ignore'],
  });
  t.after(() => proc.kill('SIGTERM'));
  const { url, home } = JSON.parse(await new Promise((ok, no) => {
    createInterface({ input: proc.stdout }).once('line', ok);
    proc.once('exit', (c) => no(new Error(`server exited ${c}`)));
  }));
  for (let i = 0; ; i++) {
    try {
      if ((await fetch(url + '/api/e2e/ready', { method: 'POST' })).ok) break;
    } catch {
      if (i > 100) throw new Error('server not ready');
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  // 세션 안 모델이 부르는 것과 같은 MCP 요청
  const tool = async (session, name, args = {}) => {
    const id = 'id-' + session;
    const key = createHmac('sha256', readFileSync(home + '/mcp.key', 'utf8').trim()).update(id).digest('hex');
    const res = await fetch(url + '/mcp/worker', {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'x-cardinal-instance': id, 'x-cardinal-key': key },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
    });
    const body = await res.text();
    const { result } = JSON.parse(body.split('\n').find((l) => l.startsWith('data:'))?.slice(5) ?? body);
    assert.ok(!result.isError, result.content[0].text);
    return result.content[0].text;
  };
  return { url, home, tool };
}
