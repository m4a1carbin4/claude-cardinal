"""카디널 MCP 서버: 세션 안 모델(tmux Claude Code / SDK)이 카디널을 다루는 유일한 길.

서버가 떠 있으면 모델은 CLI 대신 이 도구들만 씀 (CLI 는 사람이 직접 개입할 때용).
- /mcp/worker: reply, session_list, 있는 워커 부르기(session_send/wait/report), 웹드라이브(drive_*)
- /mcp/master: 위 + 세션 만들기/정리/화면/키/질문 답하기. 마스터는 워커·마스터 누구든 부름
- /mcp/admin: 위 + 세션 다시 띄우기, 채널 라우트 관리, 서버 상태, 채널 이벤트. 관리자 세션(settings.admin)만
워커는 새 세션을 못 만들고, 이미 있는 워커에게만 일을 맡김 (마스터는 못 부름).
누가 불렀는지는 헤더로: X-Cardinal-Instance (세션 고유 키) + X-Cardinal-Key (서버 비밀 키로 만든 HMAC).
CLI 도 같은 비밀 키 파일(~/.cardinal/mcp.key)로 키를 만들어 tmux 세션에 넣어줌.
"""

import asyncio
import contextlib
import hashlib
import hmac
import json
import logging
import os
import secrets
from pathlib import Path
from typing import Any

from mcp.server.mcpserver import Context, MCPServer
from mcp.server.mcpserver.exceptions import ToolError

from .channel.base import OutboundFile
from .channel.stage_adapter import check_route as check_stage_route
from .config import REPO_ROOT, Settings
from .db import DB
from .drive import Drive, DriveError
from . import worktree as wtree
from .bus import Bus, BusError

log = logging.getLogger("cardinal.mcp")

MAX_REPLY_FILES = 10
MAX_REPLY_FILE_BYTES = 10 * 1024 * 1024
DEFAULT_WAIT_S = 600
MAX_WAIT_S = 3600
INSTANCE_HEADER = "x-cardinal-instance"
KEY_HEADER = "x-cardinal-key"

WORKER_INSTRUCTIONS = (
    "카디널(Cardinal) 세션 도구. `[cardinal:event <ID>]` 로 시작하는 외부 채널 이벤트에 답할 때는 응답 텍스트가 아니라 "
    "reply 도구로 보내야 전달됨. "
    "웹드라이브는 사람(웹 UI)과 세션이 같이 쓰는 파일 공간: 너의 폴더는 /sessions/<너의 세션 이름>, 공용은 /shared. "
    "파일 다루기: drive_list(목록) drive_read/drive_write(글 파일 읽기/만들기·고치기) drive_move(옮기기·이름 바꾸기) "
    "drive_delete(지우기), 로컬 파일과 주고받기: drive_upload(로컬 → 드라이브로 옮김) drive_load(드라이브 → 로컬로 복사). "
    "드라이브 경로를 / 없이 쓰면 너의 폴더 기준. 다른 세션 폴더(/sessions/<그 이름>)도 읽고 쓸 수 있음 (결과를 주고받을 때). "
    "새 세션은 못 만들지만 이미 있는 워커에게는 session_send / session_wait / session_report 로 일을 맡기고 결과를 받을 수 있음 "
    "(session_list 로 확인). "
    "모든 세션은 서로 부르는 기본 채널을 같이 씀: channel_post(to, text) 로 다른 세션(워커든 마스터든)에 메시지를 보내면 "
    "기다리지 않고 바로 돌아오고, 상대는 일을 마친 뒤 같은 도구로 결과를 너에게 돌려보냄 (그 결과는 새 입력으로 들어옴). "
    "일을 맡길 땐 channel_post 후 네 턴을 끝내도 되고, `[cardinal:msg <ID>]` 로 시작하는 입력은 이 채널 메시지임 "
    "(받은 일을 마치면 channel_post 에 reply_to=<ID>, to=보낸 세션 으로 결과를 보내야 전달됨). channel_read 로 주고받은 기록과 전달 결과 확인."
)
MASTER_INSTRUCTIONS = WORKER_INSTRUCTIONS + (
    " 마스터는 일을 나눌 때 내장 서브 에이전트 대신 session_new 로 독립 워커 세션을 띄워 맡기고, "
    "session_send / session_wait / session_report 로 지시하고 결과를 받음 (마스터는 다른 마스터도 부를 수 있음). "
    "같은 저장소를 여러 워커가 동시에 고치게 할 때는 session_new_worktree 로 워커마다 git worktree 를 따로 줌."
)

ADMIN_INSTRUCTIONS = MASTER_INSTRUCTIONS + (
    " 관리자는 이 카디널 설치 전체를 관리함: 세션 다시 띄우기(session_restart), 채널 라우트(route_list/route_add/route_delete), "
    "서버·채널 상태(server_status), 최근 채널 이벤트와 전달 결과(event_list)."
)
LEVELS = ("worker", "master", "admin")


def load_key(home: Path) -> bytes:
    """서버 비밀 키. 없으면 만듦 (CLI 도 이 파일을 읽어 tmux 세션용 키를 만듦)"""
    path = home / "mcp.key"
    with contextlib.suppress(FileNotFoundError):
        k = path.read_text().strip()
        if k:
            return k.encode()
    home.mkdir(parents=True, exist_ok=True)
    k = secrets.token_hex(32)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w") as f:
        f.write(k)
    return k.encode()


def session_key(secret: bytes, instance_id: str) -> str:
    # src/session.ts mcpAttach 와 같은 계산
    return hmac.new(secret, instance_id.encode(), hashlib.sha256).hexdigest()


def mcp_config(settings: Settings, secret: bytes, instance_id: str, role: str) -> dict:
    """세션에 붙일 MCP 서버 설정 (SDK mcp_servers / claude --mcp-config 의 한 항목)"""
    return {
        "type": "http",
        "url": f"{settings.url}/mcp/{role if role in LEVELS else 'worker'}",
        "headers": {"X-Cardinal-Instance": instance_id, "X-Cardinal-Key": session_key(secret, instance_id)},
    }


def _json(x: Any) -> str:
    return json.dumps(x, ensure_ascii=False, indent=1, default=str)


class CardinalMcp:
    def __init__(self, settings: Settings, db: DB, sessions: Any, router: Any, ingestor: Any, drive: Drive, bus: Bus):
        self.settings = settings
        self.bus = bus
        self.drive = drive
        self.db = db
        self.sessions = sessions  # sessions.Sessions
        self.router = router
        self.ingestor = ingestor
        self.secret = load_key(settings.home)
        # 누가 누구의 응답을 기다리는 중인지 (세션 이름 → 기다리는 상대들). 교착 막기용
        self._waits: dict[str, list[str]] = {}
        self.worker = MCPServer("cardinal", instructions=WORKER_INSTRUCTIONS)
        self.master = MCPServer("cardinal", instructions=MASTER_INSTRUCTIONS)
        self.admin = MCPServer("cardinal", instructions=ADMIN_INSTRUCTIONS)
        self._register()
        # stateless: 서버가 재시작돼도 세션 쪽 MCP 연결 상태가 안 꼬임 (요청마다 독립)
        self.apps = {
            level: self._guard(srv.streamable_http_app(streamable_http_path="/", stateless_http=True), level)
            for level, srv in (("worker", self.worker), ("master", self.master), ("admin", self.admin))
        }

    async def app(self, scope, receive, send):
        """/mcp 에 붙는 ASGI 앱. /mcp/worker, /mcp/master, /mcp/admin (끝 / 있어도 없어도) → 각 MCP 서버의 / 로"""
        rest = scope["path"][len(scope.get("root_path", "")):] if scope["path"].startswith(scope.get("root_path", "")) else scope["path"]
        target = self.apps.get(rest.strip("/").removeprefix("mcp/"))
        if target is None or scope["type"] not in ("http", "websocket"):
            if scope["type"] == "http":
                await send({"type": "http.response.start", "status": 404, "headers": [(b"content-type", b"text/plain")]})
                await send({"type": "http.response.body", "body": b"cardinal mcp: /mcp/worker, /mcp/master or /mcp/admin"})
            return
        await target({**scope, "path": "/", "raw_path": b"/", "root_path": ""}, receive, send)

    @contextlib.asynccontextmanager
    async def run(self):
        async with self.worker.session_manager.run(), self.master.session_manager.run(), self.admin.session_manager.run():
            yield

    # ---------- 인증 ----------

    async def _caller_row(self, instance_id: str | None, key: str | None) -> dict | None:
        if not instance_id or not key or not hmac.compare_digest(key, session_key(self.secret, instance_id)):
            return None
        row = self.db.session_by_id(instance_id)
        if row is None:
            # 막 뜬 tmux 세션은 수집기가 아직 DB 에 안 넣었을 수 있음
            await self.ingestor.sync()
            row = self.db.session_by_id(instance_id)
        return row if row and not row.get("deleted_at") else None

    def is_admin(self, row: dict) -> bool:
        """관리자 세션: tmux 이중화 관리자(<base>-claude / <base>-agy) 또는 SDK 관리자(<base>)"""
        if not self.settings.admin or row.get("role") != "master":
            return False
        if self.settings.admin_backend == "tmux":
            names = {f"{self.settings.admin}-claude", f"{self.settings.admin}-agy", f"{self.settings.admin}-codex"}
            return row.get("backend") == "tmux" and row["name"] in names and bool(row.get("admin"))
        return (row["name"] == self.settings.admin and row.get("backend") == "sdk"
                and bool((row.get("sdk_options") or {}).get("admin")))

    def _work_cwd(self, me: dict) -> str:
        """새 워커의 기본 작업 폴더: 부른 세션과 같은 곳. 관리자는 자기 폴더(관리자 규칙·기록)가 아니라 카디널 저장소"""
        return str(REPO_ROOT) if self.is_admin(me) else me["cwd"]

    def _allowed(self, row: dict, level: str) -> bool:
        if level == "admin":
            return self.is_admin(row)
        return level == "worker" or row["role"] == "master"

    def _guard(self, app, level: str):
        async def asgi(scope, receive, send):
            if scope["type"] == "http" and scope["method"] == "GET":
                # 서버 → 세션 알림 스트림(GET SSE)은 안 씀. 열어두게 하면 클라이언트(claude)가 연결을 계속 잡고 있어서
                # uvicorn 이 종료 때 그 연결을 기다리다 SDK 세션 정리(lifespan)까지 못 감 (실측: 종료가 안 끝남)
                await send({"type": "http.response.start", "status": 405,
                            "headers": [(b"allow", b"POST, DELETE"), (b"content-type", b"text/plain")]})
                await send({"type": "http.response.body", "body": b"cardinal mcp: no server-initiated stream"})
                return
            if scope["type"] == "http":
                h = {k.decode().lower(): v.decode() for k, v in scope.get("headers", [])}
                row = await self._caller_row(h.get(INSTANCE_HEADER), h.get(KEY_HEADER))
                if row is None or not self._allowed(row, level):
                    status = 401 if row is None else 403
                    body = b"cardinal mcp: unknown session" if row is None else f"cardinal mcp: {level} only".encode()
                    await send({"type": "http.response.start", "status": status,
                                "headers": [(b"content-type", b"text/plain")]})
                    await send({"type": "http.response.body", "body": body})
                    return
            await app(scope, receive, send)

        return asgi

    def _caller(self, ctx: Context) -> dict:
        h = ctx.headers or {}
        row = self.db.session_by_id(h.get(INSTANCE_HEADER, ""))
        if not row:
            raise ToolError("부른 세션을 모름")
        return row

    # ---------- 도구 ----------

    def _register(self) -> None:
        for srv in (self.worker, self.master, self.admin):
            srv.add_tool(self.reply, name="reply", description=(
                "외부 채널 이벤트([cardinal:event <ID>])에 답장. 응답 텍스트만으로는 전달되지 않으니 반드시 이걸로 보냄. "
                "files: 첨부할 로컬 파일 경로 (작업 폴더 기준 상대 경로 가능, 최대 10개·각 10MB)"))
            srv.add_tool(self.event_history, name="event_history", description=(
                "채널 이벤트([cardinal:event <ID>])가 온 채널의 이전 대화를 한 번에 여러 개 불러오기 (오래된 것부터, 각 이벤트에 나간 답장 포함). "
                "n: 개수 (기본·최대 = 그 이벤트를 넘긴 라우트의 history 설정, 이벤트 메시지에 적혀 있음). scope: auto(기본: 스레드 안 이벤트면 그 스레드, 아니면 채널) | thread | channel (슬랙에서 직접 가져올 때). 필요할 때만 쓰고 한 번에 필요한 만큼 가져옴"))
            srv.add_tool(self.router_send_targets, name="router_send_targets", description=(
                "내가 외부 채널(디스코드·슬랙·스테이지)로 직접 메시지를 보낼 수 있는 곳 (라우트에 직접 보내기가 허용되고 채널이 정해진 것). 없으면 빈 목록"))
            srv.add_tool(self.router_send, name="router_send", description=(
                "이벤트 답장이 아니라 채널에 **새 메시지**를 보냄 (알림·공지·보고). router_send_targets 에 나온 채널로만 보낼 수 있음. "
                "channel: 그 목록의 채널 이름 또는 ID, platform: 같은 이름이 여러 플랫폼에 있을 때만. "
                "thread_ts: 슬랙 전용 — 그 메시지의 스레드에 답글로 보냄 (event_history 항목의 id, 스레드 안 답글이면 그 항목의 thread_ts 를 넣어 같은 스레드에 이어서). 없으면 채널 본문. "
                "files: 첨부 로컬 경로 (reply 와 같은 한도). 이벤트에 답하는 건 reply 를 쓸 것"))
            srv.add_tool(self.channel_post, name="channel_post", description=(
                "세션끼리 쓰는 기본 채널에 메시지 보내기 (안 막힘: 보내고 바로 돌아옴, 상대가 끝나길 기다리지 않음). "
                "to: 받을 세션 이름(들) (session_list 로 확인). 마스터·관리자는 \"*\" 로 살아있는 모든 세션에 방송. "
                "text: 일 지시이거나 결과. 일을 맡기면 상대가 끝낸 뒤 결과를 같은 도구로 너에게 돌려보내고, 그건 네 새 입력(`[cardinal:msg <ID>]`)으로 들어옴 "
                "→ 보낸 뒤 턴을 끝내도 됨. 받은 일의 결과는 reply_to=<받은 메시지 ID>, to=보낸 세션 으로 보냄 (응답 텍스트만으로는 안 감). "
                "kind: task(일 시킴, 기본) | result(결과, reply_to 를 주면 기본) | info(알림, 답 필요 없음, 방송이면 기본). "
                "긴 내용은 웹드라이브에 쓰고 경로만 보내 (한 메시지 2만 자까지). 못 넘기면(상대 종료·승인 대기 등) 카디널이 알려줌"))
            srv.add_tool(self.channel_read, name="channel_read", description=(
                "기본 채널에서 내가 보냈거나 받은 메시지 (오래된 것부터). 보낸 것엔 전달 결과(sent/pending/failed)가 같이 나옴. "
                "thread 를 주면 그 스레드(첫 메시지 ID)만. limit 기본 20 (최대 100)"))
            srv.add_tool(self.session_list, name="session_list",
                         description="카디널 세션 목록과 상태 (이름, 역할, 방식, 상태, 작업 폴더, 만든 세션)")
            srv.add_tool(self.drive_list, name="drive_list", description=(
                "웹드라이브 폴더 내용 (사람과 같이 쓰는 파일 공간). path 를 안 주면 너의 세션 폴더, / 로 시작하면 드라이브 루트 기준 "
                "(/shared 공용, /sessions/<이름> 세션별). 항목마다 local_path 가 있어 바로 읽을 수도 있음"))
            srv.add_tool(self.drive_read, name="drive_read", description=(
                "웹드라이브 글 파일(UTF-8, 2MB 까지) 내용 읽기. 바이너리는 drive_load 로 로컬에 복사해서"))
            srv.add_tool(self.drive_write, name="drive_write", description=(
                "웹드라이브에 글 파일 만들기/고치기 (내용 전체를 씀, 폴더는 알아서 만듦). overwrite=false 면 새 파일만"))
            srv.add_tool(self.drive_move, name="drive_move", description=(
                "웹드라이브 안에서 옮기기/이름 바꾸기. dst 가 있는 폴더면 그 안으로"))
            srv.add_tool(self.drive_delete, name="drive_delete", description=(
                "웹드라이브 파일/폴더 지우기 (폴더는 recursive=true 여야 내용째). /shared, /sessions/<이름> 자체는 못 지움"))
            srv.add_tool(self.drive_load, name="drive_load", description=(
                "웹드라이브 파일/폴더를 로컬로 복사 (드라이브 쪽은 그대로). dest 를 안 주면 작업 폴더에 같은 이름으로, "
                "상대 경로는 작업 폴더 기준, 있는 폴더면 그 안으로"))
            srv.add_tool(self.drive_upload, name="drive_upload", description=(
                "로컬 파일/폴더를 웹드라이브로 옮김 (사람이 웹 UI 에서 받아 갈 수 있음). 기본은 이동이라 로컬 원본은 없어짐 "
                "(keep_source=true 면 복사). src 상대 경로는 작업 폴더 기준. path 를 안 주면 너의 세션 폴더에 같은 이름으로, "
                "/ 로 끝나거나 있는 폴더면 그 안으로"))
        for srv, who in ((self.worker, "이미 있는 워커 세션"), (self.master, "세션"), (self.admin, "세션")):
            srv.add_tool(self.session_send, name="session_send", description=(
                f"{who}에 지시 보내기. 작업 중이면 끝난 뒤 차례로 들어감. wait=true(기본)면 그 턴의 응답(last)까지 기다림. "
                "오래 걸릴 일은 wait=false 로 보내고 session_wait 로 기다려도 됨. 서로 기다리게 되는 호출(교착)은 거부됨. "
                "attachments: 같이 넘길 웹드라이브 파일 경로 목록 (받는 세션에 로컬 경로와 함께 안내됨)"))
            srv.add_tool(self.session_wait, name="session_wait", description=(
                f"{who}가 지금 하는 일을 끝낼 때까지 기다린 뒤 결과 보고를 돌려줌 (질문/권한 대기에 걸리면 바로 돌려줌)"))
            srv.add_tool(self.session_report, name="session_report", description=(
                f"{who} 결과 보고: 살아있는지, 작업중/완료/중단, 마지막 사람 턴의 지시와 응답 전체, 답 기다리는 질문(SDK)"))
        for m in (self.master, self.admin):
            m.add_tool(self.session_new, name="session_new", description=(
                "독립 워커 세션 만들기 (내장 서브 에이전트 대신). cwd 를 안 주면 너와 같은 작업 폴더(관리자는 카디널 저장소), backend 를 안 주면 너와 같은 방식. "
                "agent: tmux 세션 안에서 돌릴 에이전트 (claude = Claude Code, agy = Antigravity CLI, codex = OpenAI Codex CLI). 안 주면 너와 같은 것 (sdk 는 claude만). "
                "prompt 를 주면 바로 첫 지시를 보내고, wait=true 면 그 턴의 응답까지 기다려 돌려줌. "
                "attachments: 첫 지시에 붙일 웹드라이브 경로 목록"))
            m.add_tool(self.session_new_worktree, name="session_new_worktree", description=(
                "session_new 와 같은데, 워커의 작업 폴더를 새 git worktree 로 만들어 줌 (저장소를 여러 워커가 동시에 고쳐도 안 겹침). "
                "repo(기본: 너의 작업 폴더, 관리자는 카디널 저장소)가 git 저장소일 때만 됨. 브랜치는 branch(기본: 세션 이름)로, 이미 있으면 그걸 체크아웃하고 "
                "없으면 base(기본: 지금 HEAD)에서 새로 만듦. worktree 위치는 dir 로 정하고, 안 주면 카디널 워크스페이스 안 "
                "<저장소>-<세션 이름>. 세션 만들기가 실패하면 만든 worktree 는 되돌림. 세션을 끝내도 worktree 는 남음 (git worktree remove 로 정리). "
                "나머지(prompt, wait, attachments, backend, agent, role)는 session_new 와 같음"))
            m.add_tool(self.session_kill, name="session_kill",
                       description="세션 끝내기 (purge=true 면 기록도 삭제 표시)")
            m.add_tool(self.session_screen, name="session_screen", description=(
                "tmux 세션의 지금 화면 텍스트 (승인 다이얼로그 등 확인용). lines 로 스크롤백 추가"))
            m.add_tool(self.session_keys, name="session_keys", description=(
                "tmux 세션에 키 보내기 (예: [\"Down\", \"Enter\"], [\"Escape\"]). 승인 다이얼로그 처리용"))
            m.add_tool(self.session_answer, name="session_answer", description=(
                "SDK 세션의 질문/권한 확인에 답하기 (session_report 의 pending 참고). "
                "질문: answers={질문 텍스트: 고른 답}. 권한: allow=true/false (+ message)"))
        a = self.admin
        a.add_tool(self.session_restart, name="session_restart", description=(
            "끝난 세션 다시 띄우기. SDK 세션은 resume=true(기본)면 마지막 대화를 이어서, false 면 새 대화. "
            "tmux 세션은 tmux 가 없어진 것만 같은 대화로 (cardinal revive)"))
        a.add_tool(self.route_list, name="route_list", description=(
            "채널 라우트 목록 (어떤 디스코드·슬랙·스테이지·local 메시지를 어느 세션에 넘기는지). session 을 주면 그 세션 것만"))
        a.add_tool(self.route_add, name="route_add", description=(
            "세션에 채널 라우트 추가. platform: discord|slack|stage|local|* (* 에 stage 는 안 들어감), channel: 채널 이름 또는 ID (없으면 아무 채널, stage 는 claude|agy|codex), "
            "match: prefix|contains|regex|mention, trigger: 없으면 모든 메시지 (mention 은 안 씀), "
            "auto_reply: 턴 끝나면 마지막 응답을 서버가 대신 답장, allow_bots: 다른 봇·웹훅 메시지도 받음, "
            "history: 에이전트가 event_history 로 한 번에 불러올 수 있는 이전 이벤트 수 상한 (0=못 불러옴, 최대 100), history_source: slack(기본, 슬랙에서 직접·안 되면 db) | db(카디널 기록만), allow_send: 이 세션이 router_send 로 이 라우트의 채널에 직접 메시지를 보낼 수 있게 (channel 과 platform 지정 필수)"))
        a.add_tool(self.route_delete, name="route_delete", description="채널 라우트 지우기 (route_list 의 id)")
        a.add_tool(self.server_status, name="server_status", description=(
            "서버 상태: 주소, SDK 모드, 채널(discord/slack/stage/local) 연결 상태, 세션 수(살아있는/전체)"))
        a.add_tool(self.event_list, name="event_list", description=(
            "최근 채널 이벤트(외부에서 온 메시지)와 어느 세션에 전달됐는지/실패했는지. limit 기본 20"))

    async def reply(self, event_id: str, text: str = "", files: list[str] | None = None, ctx: Context = None) -> str:
        me = self._caller(ctx)
        files = files or []
        if len(files) > MAX_REPLY_FILES:
            raise ToolError(f"첨부는 최대 {MAX_REPLY_FILES}개")
        out = []
        for f in files:
            p = Path(f) if os.path.isabs(f) else Path(me["cwd"]) / f
            try:
                if p.stat().st_size > MAX_REPLY_FILE_BYTES:
                    raise ToolError(f"파일이 너무 큼 (> 10MB): {p}")
                out.append(OutboundFile(p.name, p.read_bytes(), None))
            except OSError as e:
                raise ToolError(f"파일을 못 읽음: {p} ({e})")
        if not text.strip() and not out:
            raise ToolError("보낼 텍스트나 파일이 필요")
        try:
            saved = await self.router.reply(event_id, me["name"], text, out)
        except Exception as e:
            raise ToolError(f"답장 실패: {e}")
        return f"답장 보냄 (reply {saved['id']})"

    async def router_send_targets(self, ctx: Context = None) -> str:
        me = self._caller(ctx)
        return _json(self.router.send_targets(me["id"]))

    async def router_send(self, channel: str, text: str = "", files: list[str] | None = None, platform: str | None = None,
                          thread_ts: str | None = None, ctx: Context = None) -> str:
        me = self._caller(ctx)
        files = files or []
        if len(files) > MAX_REPLY_FILES:
            raise ToolError(f"첨부는 최대 {MAX_REPLY_FILES}개")
        out = []
        for f in files:
            p = Path(f) if os.path.isabs(f) else Path(me["cwd"]) / f
            try:
                if p.stat().st_size > MAX_REPLY_FILE_BYTES:
                    raise ToolError(f"파일이 너무 큼 (> 10MB): {p}")
                out.append(OutboundFile(p.name, p.read_bytes(), None))
            except OSError as e:
                raise ToolError(f"파일을 못 읽음: {p} ({e})")
        try:
            saved = await self.router.send(me, channel, text, out, platform, thread_ts)
        except (PermissionError, ValueError, RuntimeError) as e:
            raise ToolError(f"채널 발송 실패: {e}")
        where = f" (스레드 {saved['thread_ts']})" if saved.get("thread_ts") else ""
        return f"{saved['platform']} {saved['channel']}{where} 로 보냄 (post {saved['id']})"

    async def event_history(self, event_id: str, n: int | None = None, scope: str = "auto", ctx: Context = None) -> str:
        me = self._caller(ctx)
        try:
            return _json(await self.router.history(event_id, me["id"], n, scope))
        except (LookupError, PermissionError, ValueError) as e:
            raise ToolError(str(e))

    async def channel_post(self, to: str | list[str], text: str, reply_to: str | None = None, kind: str | None = None,
                           ctx: Context = None) -> str:
        me = self._caller(ctx)
        try:
            msg = await self.bus.post(me, to, text, reply_to=reply_to, kind=kind)
        except BusError as e:
            raise ToolError(str(e))
        return _json({"id": msg["id"], "thread": msg["thread"], "to": msg["to_names"], "kind": msg["kind"],
                      "status": "queued (전달은 뒤에서, 결과는 채널로 옴 — 기다리지 않아도 됨)"})

    async def channel_read(self, limit: int = 20, thread: str | None = None, ctx: Context = None) -> str:
        me = self._caller(ctx)
        return _json(self.bus.read(me, limit, thread))

    async def session_list(self, ctx: Context = None) -> str:
        self._caller(ctx)
        rows = [{**{k: s[k] for k in ("name", "role", "backend", "agent", "state", "alive", "cwd", "parent_name")},
                 **({"admin": True} if self.is_admin(s) else {})}
                for s in self.db.sessions()]
        return _json(rows)

    def _not_self(self, me: dict, name: str, what: str) -> None:
        if name == me["name"]:
            raise ToolError(f"자기 자신에게는 {what} 못 함")

    def _callable(self, me: dict, name: str, what: str) -> None:
        """부를 수 있는 상대인지: 자기 자신 X, 워커는 이미 있는 워커만 (마스터는 누구든)"""
        self._not_self(me, name, what)
        if me["role"] == "master":
            return
        row = self.db.session_by_name(name)
        if not row or row.get("deleted_at"):
            raise ToolError(f"모르는 세션: {name} (워커는 새 세션을 못 만듦, session_list 로 있는 워커 확인)")
        if row["role"] != "worker":
            raise ToolError(f"워커는 마스터를 부를 수 없음: {name}")

    @contextlib.contextmanager
    def _waiting(self, me: dict, name: str):
        """me 가 name 을 기다리는 동안 표시. name 쪽에서 (거쳐서라도) me 를 기다리고 있으면 교착이라 거부.
        (A 가 B 를 기다리는 턴 안에서 B 가 A 에게 wait 로 보내면, A 는 그 턴이 안 끝나서 둘 다 시간 끝까지 멈춤)"""
        seen, todo = set(), [name]
        while todo:
            cur = todo.pop()
            if cur == me["name"]:
                raise ToolError(f"교착: {name} 이(가) 이미 너({me['name']})의 응답을 기다리는 중. "
                                "wait=false 로 보내거나, 지금 턴을 끝내서 답을 돌려줘")
            if cur not in seen:
                seen.add(cur)
                todo.extend(self._waits.get(cur, ()))
        self._waits.setdefault(me["name"], []).append(name)
        try:
            yield
        finally:
            self._waits[me["name"]].remove(name)
            if not self._waits[me["name"]]:
                del self._waits[me["name"]]

    async def _create_session(self, me: dict, *, name: str, role: str, cwd: str, backend: str | None,
                              agent: str | None = None) -> dict:
        backend = backend or me["backend"]
        # 에이전트도 안 주면 너와 같은 것 (tmux 끼리일 때만. sdk 는 항상 claude)
        if not agent:
            agent = (me.get("agent") or "claude") if backend == "tmux" and me["backend"] == "tmux" else "claude"
        return await self.sessions.create(
            name=name, role=role, prompt=None, cwd=cwd, backend=backend, agent=agent,
            parent={"id": me["id"], "name": me["name"]}, trust=True)

    async def _first_prompt(self, me: dict, row: dict, prompt: str | None, wait: bool, timeout_s: int,
                            attachments: list[str] | None) -> dict[str, Any]:
        out: dict[str, Any] = {"created": row.get("name"), "backend": row.get("backend"), "agent": row.get("agent"),
                               "cwd": row.get("cwd")}
        if prompt:
            out["send"] = await self.sessions.send(row["name"], prompt, wait=wait, timeout_s=min(timeout_s, MAX_WAIT_S),
                                                   attachments=self._drive_paths(me, attachments))
        return out

    async def session_new(self, name: str, prompt: str | None = None, role: str = "worker", cwd: str | None = None,
                          backend: str | None = None, wait: bool = False, timeout_s: int = DEFAULT_WAIT_S,
                          attachments: list[str] | None = None, agent: str | None = None, ctx: Context = None) -> str:
        me = self._caller(ctx)
        if role not in ("worker", "master"):
            raise ToolError("role 은 worker 또는 master")
        try:
            row = await self._create_session(me, name=name, role=role, cwd=cwd or self._work_cwd(me), backend=backend,
                                             agent=agent)
            out = await self._first_prompt(me, row, prompt, wait, timeout_s, attachments)
        except ToolError:
            raise
        except Exception as e:
            raise ToolError(f"실패: {e}")
        return _json(out)

    async def session_new_worktree(self, name: str, prompt: str | None = None, role: str = "worker",
                                   repo: str | None = None, branch: str | None = None, base: str | None = None,
                                   dir: str | None = None, backend: str | None = None, wait: bool = False,
                                   timeout_s: int = DEFAULT_WAIT_S, attachments: list[str] | None = None,
                                   agent: str | None = None, ctx: Context = None) -> str:
        me = self._caller(ctx)
        if role not in ("worker", "master"):
            raise ToolError("role 은 worker 또는 master")
        self.settings.workspace.mkdir(parents=True, exist_ok=True)
        try:
            wt = await wtree.create(cwd=repo or self._work_cwd(me), name=name, base_dir=self.settings.workspace,
                                    branch=branch, base=base, dir=dir)
        except wtree.WorktreeError as e:
            raise ToolError(f"worktree 실패: {e}")
        try:
            row = await self._create_session(me, name=name, role=role, cwd=wt.cwd, backend=backend, agent=agent)
        except BaseException as e:
            # 세션이 안 만들어졌으니 방금 만든 worktree(와 새 브랜치)는 되돌림
            await asyncio.shield(wtree.remove(wt))
            if not isinstance(e, Exception):
                raise
            raise ToolError(f"실패: {e}")
        try:
            out = await self._first_prompt(me, row, prompt, wait, timeout_s, attachments)
        except ToolError:
            raise
        except Exception as e:
            # 세션은 이미 있음 → worktree 는 남김
            raise ToolError(f"세션은 만들어짐 (cwd={wt.cwd}, branch={wt.branch}), 첫 지시 실패: {e}")
        out["worktree"] = {"path": wt.path, "branch": wt.branch, "new_branch": wt.new_branch, "repo": wt.repo}
        return _json(out)

    async def session_send(self, name: str, text: str, wait: bool = True, timeout_s: int = DEFAULT_WAIT_S,
                           now: bool = False, attachments: list[str] | None = None, ctx: Context = None) -> str:
        me = self._caller(ctx)
        self._callable(me, name, "보내기")
        try:
            with self._waiting(me, name) if wait else contextlib.nullcontext():
                res = await self.sessions.send(name, text, wait=wait, timeout_s=min(timeout_s, MAX_WAIT_S), now=now,
                                               attachments=self._drive_paths(me, attachments))
        except ToolError:
            raise
        except Exception as e:
            raise ToolError(f"실패: {e}")
        return _json(res)

    async def session_wait(self, name: str, timeout_s: int = DEFAULT_WAIT_S, ctx: Context = None) -> str:
        me = self._caller(ctx)
        self._callable(me, name, "기다리기")
        loop = asyncio.get_running_loop()
        deadline = loop.time() + min(timeout_s, MAX_WAIT_S)
        with self._waiting(me, name):
            while True:
                try:
                    rep = await self.sessions.report(name)
                except Exception as e:
                    raise ToolError(f"실패: {e}")
                if rep.get("phase") not in ("working", "starting") or rep.get("pending"):
                    return _json(rep)
                if loop.time() >= deadline:
                    return _json({**rep, "timedOut": True})
                await asyncio.sleep(1.5)

    async def session_report(self, name: str, ctx: Context = None) -> str:
        me = self._caller(ctx)
        if me["role"] != "master":
            self._callable(me, name, "결과 보기")
        try:
            return _json(await self.sessions.report(name))
        except Exception as e:
            raise ToolError(f"실패: {e}")

    async def session_kill(self, name: str, purge: bool = False, ctx: Context = None) -> str:
        me = self._caller(ctx)
        self._not_self(me, name, "kill")
        row = self.db.session_by_name(name)
        if row and self.is_admin(row):
            raise ToolError(f"관리자 세션은 도구로 못 끔: {name} (사람이 웹 UI/API 로)")
        try:
            await self.sessions.kill(name, purge)
        except Exception as e:
            raise ToolError(f"실패: {e}")
        return "끝냄"

    def _tmux_only(self, name: str) -> None:
        row = self.db.session_by_name(name)
        if not row:
            raise ToolError(f"모르는 세션: {name}")
        if row["backend"] != "tmux":
            raise ToolError(f"tmux 세션만: {name} 은 SDK 세션 (session_report / session_answer 사용)")

    async def session_screen(self, name: str, lines: int = 0, ctx: Context = None) -> str:
        self._caller(ctx)
        self._tmux_only(name)
        try:
            return await self.sessions.cli.run("screen", name, "--lines", str(max(0, lines)))
        except Exception as e:
            raise ToolError(f"실패: {e}")

    async def session_keys(self, name: str, keys: list[str], ctx: Context = None) -> str:
        me = self._caller(ctx)
        self._not_self(me, name, "키 보내기")
        self._tmux_only(name)
        try:
            await self.sessions.cli.run("keys", name, *keys)
        except Exception as e:
            raise ToolError(f"실패: {e}")
        return "보냄"

    async def session_answer(self, name: str, pending_id: str, answers: dict[str, str] | None = None,
                             allow: bool = True, message: str | None = None, ctx: Context = None) -> str:
        self._caller(ctx)
        try:
            return _json(self.sessions.sdk_session(name).answer(pending_id, answers, allow, message, None))
        except Exception as e:
            raise ToolError(f"실패: {e}")

    # ---------- 관리자 ----------

    async def session_restart(self, name: str, resume: bool = True, ctx: Context = None) -> str:
        me = self._caller(ctx)
        self._not_self(me, name, "restart")
        try:
            row = await self.sessions.restart(name, resume=resume)
        except Exception as e:
            raise ToolError(f"실패: {e}")
        return _json({k: row.get(k) for k in ("name", "backend", "state", "alive", "claude_session_id")})

    def _session_id(self, name: str) -> str:
        row = self.db.session_by_name(name)
        if not row:
            raise ToolError(f"모르는 세션: {name}")
        return row["id"]

    async def route_list(self, session: str | None = None, ctx: Context = None) -> str:
        self._caller(ctx)
        names = {s["id"]: s["name"] for s in self.db.sessions(include_deleted=True)}
        rows = self.db.routes(self._session_id(session) if session else None)
        return _json([{**r, "session": names.get(r["session_id"])} for r in rows])

    async def route_add(self, session: str, platform: str = "*", channel: str | None = None, trigger: str | None = None,
                        match: str = "prefix", auto_reply: bool = False, allow_bots: bool = False,
                        history: int = 0, history_source: str = "slack", allow_send: bool = False,
                        ctx: Context = None) -> str:
        self._caller(ctx)
        if platform not in ("discord", "slack", "stage", "local", "*"):
            raise ToolError("platform 은 discord, slack, stage, local, * 중 하나")
        if why := check_stage_route(platform, channel):
            raise ToolError(why)
        if match not in ("prefix", "contains", "regex", "mention"):
            raise ToolError("match 는 prefix, contains, regex, mention 중 하나")
        if not 0 <= history <= 100:
            raise ToolError("history 는 0~100")
        if history_source not in ("slack", "db"):
            raise ToolError("history_source 는 slack 또는 db")
        if allow_send and (not (channel or "").strip("# ") or platform == "*"):
            raise ToolError("allow_send 는 platform 과 channel 이 정해진 라우트에서만")
        r = self.db.add_route(self._session_id(session), {"platform": platform, "channel": channel, "trigger": trigger,
                                                         "match": match, "auto_reply": auto_reply, "allow_bots": allow_bots,
                                                         "history": history, "history_source": history_source,
                                                         "allow_send": allow_send})
        await self.router.routes_changed()
        return _json(r)

    async def route_delete(self, route_id: int, ctx: Context = None) -> str:
        self._caller(ctx)
        if not self.db.one("SELECT id FROM routes WHERE id=?", (route_id,)):
            raise ToolError(f"모르는 라우트: {route_id}")
        self.db.delete_route(route_id)
        await self.router.routes_changed()
        return "지움"

    async def server_status(self, ctx: Context = None) -> str:
        self._caller(ctx)
        rows = self.db.sessions()
        return _json({
            "url": self.settings.url,
            "sdk": self.settings.sdk,
            "channels": {"local": "ready", "discord": "off", "slack": "off",
                         **{p: getattr(a, "status", "ready") for p, a in self.router.adapters.items()}},
            "sessions": {"alive": sum(1 for r in rows if r["alive"]), "total": len(rows)},
            "home": str(self.settings.home),
        })

    async def event_list(self, limit: int = 20, ctx: Context = None) -> str:
        self._caller(ctx)
        events = self.db.channel_events(max(1, min(limit, 200)))
        return _json(events)

    # ---------- 웹드라이브 ----------

    def _home(self, me: dict) -> str:
        """부른 세션의 드라이브 폴더 (/ 없는 드라이브 경로의 기준)"""
        self.drive.ensure_session(me["name"])
        return self.drive.session_path(me["name"])

    def _drive_paths(self, me: dict, paths: list[str] | None) -> list[str]:
        try:
            return [self.drive.norm(p, self._home(me)) for p in paths or []]
        except DriveError as e:
            raise ToolError(str(e))

    @staticmethod
    def _local(me: dict, p: str) -> Path:
        return Path(os.path.expanduser(p)) if os.path.isabs(os.path.expanduser(p)) else Path(me["cwd"]) / p

    async def drive_list(self, path: str = "", ctx: Context = None) -> str:
        me = self._caller(ctx)
        try:
            return _json(self.drive.list(path or ".", self._home(me)))
        except (DriveError, OSError) as e:
            raise ToolError(str(e))

    async def drive_load(self, path: str, dest: str = "", overwrite: bool = False, ctx: Context = None) -> str:
        me = self._caller(ctx)
        try:
            out = await asyncio.to_thread(self.drive.load_local, path, self._home(me),
                                          self._local(me, dest or "."), overwrite)
        except (DriveError, OSError) as e:
            raise ToolError(str(e))
        return _json({"loaded": self.drive.norm(path, self._home(me)), "local_path": str(out)})

    async def drive_upload(self, src: str, path: str = "", keep_source: bool = False, overwrite: bool = False,
                           ctx: Context = None) -> str:
        me = self._caller(ctx)
        try:
            e = await asyncio.to_thread(self.drive.upload_local, self._local(me, src), path, self._home(me),
                                        keep_source, overwrite)
        except (DriveError, OSError) as e:
            raise ToolError(str(e))
        return _json({"uploaded": e["path"], "local_path": e["local_path"], "size": e["size"],
                      "moved": not keep_source})

    async def drive_read(self, path: str, ctx: Context = None) -> str:
        me = self._caller(ctx)
        try:
            return self.drive.read_text(path, self._home(me))["content"]
        except (DriveError, OSError) as e:
            raise ToolError(str(e))

    async def drive_write(self, path: str, content: str, overwrite: bool = True, ctx: Context = None) -> str:
        me = self._caller(ctx)
        try:
            e = self.drive.write_text(path, content, self._home(me), overwrite)
        except (DriveError, OSError) as e:
            raise ToolError(str(e))
        return _json({"written": e["path"], "size": e["size"], "local_path": e["local_path"]})

    async def drive_move(self, src: str, dst: str, overwrite: bool = False, ctx: Context = None) -> str:
        me = self._caller(ctx)
        try:
            e = self.drive.move(src, dst, overwrite, self._home(me))
        except (DriveError, OSError) as e:
            raise ToolError(str(e))
        return _json({"moved": e["path"]})

    async def drive_delete(self, path: str, recursive: bool = False, ctx: Context = None) -> str:
        me = self._caller(ctx)
        try:
            await asyncio.to_thread(self.drive.delete, path, recursive, self._home(me))
        except (DriveError, OSError) as e:
            raise ToolError(str(e))
        return f"지움: {self.drive.norm(path, self._home(me))}"
