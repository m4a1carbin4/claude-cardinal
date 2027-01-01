"""채널 이벤트 → 세션 전달, 세션 → 채널 답장."""

import asyncio
import logging
import re
import secrets
from collections.abc import Awaitable, Callable
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .channel.base import Adapter, InboundMessage, OutboundFile
from .config import Settings
from .db import DB, now

log = logging.getLogger("cardinal.router")

SEND_RATE_MAX = 10        # 세션 하나가 SEND_RATE_WINDOW_S 동안 router_send 로 보낼 수 있는 횟수
SEND_RATE_WINDOW_S = 60
MAX_SEND_TEXT = 8000
MAX_HISTORY = 100          # 라우트 history 상한의 최댓값
HISTORY_TEXT_CLAMP = 2000  # 이력 한 줄(이벤트·답장) 글자 수 (넘으면 자름)
MAX_ATTACHMENT_BYTES = 1024 * 1024 * 1024  # 1GB
AUTO_REPLY_TIMEOUT_S = 900
# 전달을 시작해도 되는 상태. busy/starting 은 CLI 가 idle 될 때까지 기다렸다가 넣음 (최대 600초).
# waiting(승인 대기)은 CLI 가 거부하니까 바로 실패 처리
DELIVERABLE_STATES = {"idle", "busy", "starting"}

# 외부에서 온 글자 중 탭/줄바꿈 빼고 제어 문자는 지움.
# tmux 는 붙여넣기 내용을 거르지 않아서 ESC[201~ 같은 게 그대로 감 (Claude Code 가 걸러주긴 하지만 방어용)
_CTRL = re.compile(r"[\x00-\x08\x0b-\x1f\x7f]")


def clean(s: str | None) -> str | None:
    return _CTRL.sub("", s) if s else s


def match_route(route: dict, msg: InboundMessage) -> tuple[bool, str]:
    """라우트 조건에 맞으면 (True, 트리거 뗀 본문)"""
    # 스테이지는 캐릭터(세션)와 하는 1:1 대화라 platform=stage 로 콕 집은 라우트만. '*' 로는 안 감
    if msg.platform == "stage" and route["platform"] != "stage":
        return False, ""
    if route["platform"] not in ("*", msg.platform):
        return False, ""
    if msg.from_bot and not route.get("allow_bots"):
        return False, ""
    ch = (route.get("channel") or "").lstrip("#")
    if ch and ch not in (msg.channel_name, msg.channel_id):
        return False, ""

    content = msg.content
    trigger = route.get("trigger")
    kind = route["match"]
    if kind == "mention":
        # 디스코드 <@123>/<@!123>, 슬랙 <@U123>/<@U123|이름>
        return msg.mentions_bot, re.sub(r"<@!?\w+(?:\|[^>]*)?>", "", content).strip()
    if not trigger:
        return True, content
    if kind == "prefix":
        return (True, content[len(trigger):].strip()) if content.startswith(trigger) else (False, "")
    if kind == "contains":
        return trigger in content, content
    if kind == "regex":
        try:
            return bool(re.search(trigger, content)), content
        except re.error:
            log.warning("라우트 %s 정규식 오류: %s", route["id"], trigger)
            return False, ""
    return False, ""


# 스테이지 이벤트에 붙는 한 줄 (캐릭터 말풍선·음성으로 나가서 보통 채널과 말투가 다름). 표정 전체 목록은 docs/stage.md
STAGE_HINT = ("스테이지 답: 말풍선·음성으로 나가니 짧게 말하듯, 마크다운 없이. "
              "문단 앞 [emo:NN] 은 표정 (00 미소 03 기쁨 02 놀람 04 당황 06 울먹 22 결의)")


def _sent_files(files: list[OutboundFile]) -> list[dict]:
    """보낸 첨부의 기록. 어댑터가 드라이브에 저장했으면 그 경로까지 (보낸 뒤에 부를 것)"""
    return [{"filename": f.filename, "size": len(f.data), "content_type": f.content_type,
             **({"drive_path": f.drive_path} if f.drive_path else {})} for f in files]


def _safe_name(name: str) -> str:
    return re.sub(r"[^\w.\-]+", "_", name).strip("._") or "file"


def format_delivery(ev: dict, route: dict, body: str, cli_path: Path) -> str:
    # 카디널 MCP 에 붙은 세션(sdk 는 항상)은 MCP 도구로, 서버 없이 띄운 tmux 세션은 CLI 로 답장
    mcp = route.get("session_backend") == "sdk" or bool(route.get("session_mcp"))
    where = f"{ev['platform']} #{clean(ev.get('channel_name') or ev.get('channel_id')) or '?'}"
    if ev.get("guild"):
        where += f" ({clean(ev['guild'])})"
    body = clean(body) or ""
    lines = [
        f"[cardinal:event {ev['id']}] {where} · {clean(ev.get('author')) or '?'}",
    ]
    if route.get("trigger") or route["match"] == "mention":
        lines.append(f"트리거: {route.get('trigger') or '@멘션'} ({route['match']})")
    if ev["platform"] == "slack" and ev.get("source_ts"):
        # 이 이벤트를 일으킨 (멘션·prefix 등 트리거에 맞은) 슬랙 메시지의 ts. 스레드 안이면 그 스레드 ts 도
        ts = f"슬랙 ts: {clean(ev['source_ts'])}"
        if ev.get("thread_ts") and ev["thread_ts"] != ev["source_ts"]:
            ts += f" · 스레드 ts: {clean(ev['thread_ts'])}"
        lines.append(ts)
    lines += ["----", body or "(본문 없음)", "----"]
    atts = ev.get("attachments") or []
    if atts:
        lines.append(f"첨부 {len(atts)}개:")
        for a in atts:
            info = ", ".join(x for x in (a.get("content_type"), f"{(a.get('size') or 0) // 1024}KB") if x)
            lines.append(f"- {clean(a.get('local_path') or a.get('url'))} ({info})"
                         + (f" · 드라이브 {clean(a['drive_path'])}" if a.get("drive_path") else "")
                         + (f" 저장 실패: {a['error']}" if a.get("error") else ""))
    hist = int(route.get("history") or 0)
    if hist:
        # 에이전트가 필요할 때 한 번에 여러 개를 직접 불러오게 (자동으로 붙이지는 않음 → 입력이 안 부풀음)
        if mcp:
            lines.append(f"이전 대화: mcp__cardinal__event_history 도구 (event_id={ev['id']}, n=가져올 개수, 최대 {hist})")
        else:
            lines.append(f"이전 대화: {cli_path} history {ev['id']} [n]  (n=가져올 개수, 최대 {hist})")
    if ev["platform"] == "stage":
        lines.append(STAGE_HINT)
    if route.get("auto_reply"):
        lines.append("이 이벤트는 턴이 끝나면 마지막 응답이 자동으로 답장됨. 따로 보내고 싶으면 아래 도구 사용.")
    if mcp:
        lines.append(f"답장: mcp__cardinal__reply 도구 (event_id={ev['id']}, text, files)")
    else:
        lines.append(f"답장: {cli_path} reply {ev['id']} \"<답장>\" [--file <경로>]")
    return "\n".join(lines)


def _clip(s: str | None) -> str:
    s = clean(s) or ""
    return s if len(s) <= HISTORY_TEXT_CLAMP else s[:HISTORY_TEXT_CLAMP] + f"… (+{len(s) - HISTORY_TEXT_CLAMP}자)"


def _clip_item(i: dict) -> dict:
    return {**i, "text": _clip(i.get("text"))}


def _history_files_of(row: dict) -> dict:
    """답장·먼저 보낸 글에 붙였던 파일"""
    files = [{k: f[k] for k in ("filename", "size", "drive_path") if f.get(k) is not None} for f in row.get("files") or []]
    return {"files": files} if files else {}


def _history_item(e: dict) -> dict:
    if e.get("kind") == "post":  # 세션이 router_send 로 먼저 보낸 글
        return {"id": f"post_{e['id']}", "at": e["created_at"], "author": e["session_name"], "text": _clip(e["text"]),
                "sent_by": "router_send", **_history_files_of(e)}
    item = {"id": e["id"], "at": e["received_at"], "author": clean(e.get("author")), "text": _clip(e.get("content"))}
    if e.get("source_ts"):
        item["ts"] = e["source_ts"]
        if e.get("thread_ts"):
            item["thread_ts"] = e["thread_ts"]
    atts = e.get("attachments") or []
    if atts:
        item["attachments"] = [
            {k: clean(a.get(k)) if isinstance(a.get(k), str) else a.get(k) for k in ("filename", "size", "content_type", "local_path", "drive_path", "url", "error") if a.get(k) is not None}
            for a in atts
        ]
    if e.get("replies"):
        item["replies"] = [{"at": r["created_at"], "text": _clip(r["text"]), **_history_files_of(r)} for r in e["replies"]]
    return item


HISTORY_MAX_FILES = 20  # 한 번 조회에서 내려받는 첨부 수 (넘으면 나머지는 주소만)


class Router:
    def __init__(self, settings: Settings, db: DB, sessions: Any, publish: Callable[[dict], Awaitable[None]]):
        self.settings = settings
        self.db = db
        self.sessions = sessions  # sessions.Sessions: 백엔드(tmux/sdk)에 맞춰 보냄
        self.publish = publish  # /ws/channel 로 알림
        self.adapters: dict[str, Adapter] = {}
        self._tasks: set[asyncio.Task] = set()
        # 세션별 전달 락. 한 세션엔 이벤트를 하나씩만 넘김 (CLI 의 세션 락과 별개로 서버 안 순서 보장)
        self._session_locks: dict[str, asyncio.Lock] = {}

    def add_adapter(self, adapter: Adapter) -> None:
        self.adapters[adapter.platform] = adapter

    def _bg(self, coro) -> None:
        t = asyncio.create_task(coro)
        self._tasks.add(t)
        t.add_done_callback(self._tasks.discard)

    # ---------- 받기 ----------

    async def _save_attachments(self, event_id: str, msg: InboundMessage) -> list[dict]:
        out = []
        folder = self.settings.inbox / event_id
        for a in msg.attachments:
            item = {"filename": a.filename, "size": a.size, "content_type": a.content_type, "url": a.url}
            if a.local_path:
                out.append({**item, "local_path": a.local_path, "drive_path": a.drive_path})
                continue
            try:
                if a.size and a.size > MAX_ATTACHMENT_BYTES:
                    raise ValueError(f"{MAX_ATTACHMENT_BYTES // 1024 // 1024}MB 초과")
                data = a.data if a.data is not None else (await a.read() if a.read else None)
                if data is None:
                    raise ValueError("내용 없음")
                folder.mkdir(parents=True, exist_ok=True)
                path = folder / _safe_name(a.filename)
                path.write_bytes(data)
                item["local_path"] = str(path)
                item["size"] = len(data)
            except Exception as e:  # 첨부 하나 실패해도 이벤트는 전달
                item["error"] = str(e)
            out.append(item)
        return out

    async def handle(self, msg: InboundMessage) -> dict:
        """외부 메시지 하나 처리: DB 기록 → 라우트 매칭 → 세션 전달"""
        ev = {
            "id": "evt_" + secrets.token_hex(4),
            "platform": msg.platform,
            "channel_id": msg.channel_id,
            "channel_name": msg.channel_name,
            "guild": msg.guild,
            "message_id": msg.message_id,
            "author": msg.author,
            "content": msg.content,
            "attachments": [],
            "received_at": now(),
            "source_ts": msg.ts,
            "thread_ts": msg.thread_id,
        }
        self.db.add_channel_event(ev)

        matched = [(r, body) for r in self.db.active_routes() for ok, body in [match_route(r, msg)] if ok]
        # 받을 세션이 없으면 내려받지 않음. 이미 저장된 것(stage)은 대화 기록에 보이게 적어 둠
        if msg.attachments and (matched or all(a.local_path for a in msg.attachments)):
            ev["attachments"] = await self._save_attachments(ev["id"], msg)
            self.db.set_event_attachments(ev["id"], ev["attachments"])

        await self._hook(ev["platform"], "on_event", ev, sorted({r["session_name"] for r, _ in matched}))
        delivered_to = set()
        for route, body in matched:
            sid = route["session_id"]
            if sid in delivered_to:  # 한 세션에 라우트가 여러 개 걸려도 한 번만
                continue
            delivered_to.add(sid)
            self._bg(self._deliver(ev, route, body))

        await self.publish({"type": "event", "event": ev, "matched": [r["session_name"] for r, _ in matched]})
        return {**ev, "matched": sorted({r["session_name"] for r, _ in matched})}

    async def _deliver(self, ev: dict, route: dict, body: str) -> None:
        sid, name = route["session_id"], route["session_name"]
        if route["session_state"] not in DELIVERABLE_STATES:
            error = f"세션 상태 {route['session_state']}"
            self.db.add_delivery(ev["id"], sid, route["id"], "failed", error)
            await self._delivery_changed(ev, name, "failed", error)
            return
        text = format_delivery(ev, route, body, self.settings.cli)
        did = self.db.start_delivery(ev["id"], sid, route["id"])
        await self._delivery_changed(ev, name, "pending")
        status, error = "sent", None
        # 한 세션엔 하나씩. auto_reply 는 답장까지 한 사이클이 끝나야 다음 이벤트로
        async with self._session_locks.setdefault(sid, asyncio.Lock()):
            try:
                if route.get("auto_reply"):
                    res = await self.sessions.send(name, text, wait=True, timeout_s=AUTO_REPLY_TIMEOUT_S) or {}
                    if not res.get("accepted"):
                        status, error = "failed", "claude가 받았다는 신호 없음"
                    elif res.get("interrupted"):
                        # 사람이 Esc 로 끼어든 거라 그 턴은 사람 몫. 자동 답장은 안 함
                        error = "사람이 중단함 (Esc) → 자동 답장 안 함"
                    elif res.get("timedOut"):
                        # 전달은 됐음. 턴이 안 끝나서 자동 답장만 못 함 (에이전트가 cardinal reply 로 직접 답할 수는 있음)
                        error = f"턴이 {AUTO_REPLY_TIMEOUT_S}초 안에 안 끝나서 자동 답장 안 함"
                    self.db.finish_delivery(did, status, error)
                    # CLI 가 돌려주는 last 는 이 메시지가 만든 턴의 답 (다음 턴 아님)
                    last = res.get("last")
                    # 누가 됐든 (이 세션, 마스터 등) 이미 이 이벤트에 답장했으면 자동 답장은 생략
                    skip = res.get("timedOut") or res.get("interrupted")
                    if status == "sent" and not skip and last and not self.db.has_reply(ev["id"]):
                        await self.reply(ev["id"], name, last, [], source="auto")
                else:
                    res = await self.sessions.send(name, text)
                    if not (res or {}).get("accepted"):
                        status, error = "failed", "claude가 받았다는 신호 없음"
                    self.db.finish_delivery(did, status, error)
            except Exception as e:
                log.warning("전달 실패 %s → %s: %s", ev["id"], name, e)
                status, error = "failed", str(e)
                self.db.finish_delivery(did, status, error)
        await self._delivery_changed(ev, name, status, error)

    async def _delivery_changed(self, ev: dict, session: str, status: str, error: str | None = None) -> None:
        await self.publish({"type": "delivery", "event_id": ev["id"], "session": session, "status": status, "error": error})
        await self._hook(ev["platform"], "on_delivery", ev, session, status, error)

    async def _hook(self, platform: str, name: str, *args) -> None:
        """어댑터가 원하면(스테이지) 이벤트·전달 결과도 알려 줌. 여기서 나는 오류로 전달을 막지는 않음"""
        fn = getattr(self.adapters.get(platform), name, None)
        if fn is None:
            return
        try:
            await fn(*args)
        except Exception:
            log.exception("%s %s 실패", platform, name)

    async def routes_changed(self) -> None:
        """라우트나 세션이 바뀜 → 연결된 세션을 보여 주는 어댑터에 알림"""
        for platform in list(self.adapters):
            await self._hook(platform, "on_routes_changed")

    # ---------- 채널로 직접 보내기 (이벤트 답장이 아님) ----------

    def send_targets(self, session_id: str) -> list[dict]:
        return [{"route_id": r["id"], "platform": r["platform"], "channel": r["channel"]} for r in self.db.send_routes(session_id)]

    async def send(self, me: dict, channel: str, text: str, files: list[OutboundFile], platform: str | None = None,
                   thread_ts: str | None = None) -> dict:
        """이 세션의 라우트 중 allow_send 가 켜져 있고 채널이 명시된 것에만 새 메시지를 보냄.
        channel/platform 이 그 라우트와 일치해야 함 (플랫폼이 하나뿐이면 생략 가능). 못 보내면 PermissionError/LookupError"""
        text = (text or "").strip()
        thread_ts = (thread_ts or "").strip() or None
        if thread_ts and not re.fullmatch(r"\d{9,}\.\d{3,}", thread_ts):
            raise ValueError("thread_ts 는 슬랙 메시지 ts (예: 1796778769.155939) 여야 함")
        if not text and not files:
            raise ValueError("보낼 텍스트나 파일이 필요")
        if len(text) > MAX_SEND_TEXT:
            raise ValueError(f"메시지가 너무 긺 ({len(text)} > {MAX_SEND_TEXT}자)")
        want = (channel or "").strip().lstrip("#")
        routes = [r for r in self.db.send_routes(me["id"]) if r["channel"].strip().lstrip("#") == want
                  and (platform is None or r["platform"] == platform)]
        if not routes:
            known = ", ".join(f"{r['platform']}:{r['channel']}" for r in self.db.send_routes(me["id"])) or "(없음)"
            raise PermissionError(f"이 세션에 '{channel}' 로 직접 보내기를 허용한 라우트가 없음. 보낼 수 있는 곳: {known}")
        if len({r["platform"] for r in routes}) > 1:
            raise ValueError(f"플랫폼을 정해야 함 ({', '.join(sorted({r['platform'] for r in routes}))})")
        route = routes[0]
        since = (datetime.now(timezone.utc) - timedelta(seconds=SEND_RATE_WINDOW_S)).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        if self.db.count_recent_posts(me["id"], since) >= SEND_RATE_MAX:
            raise PermissionError(f"너무 많이 보냄 (1분에 {SEND_RATE_MAX}번까지)")
        adapter = self.adapters.get(route["platform"])
        rec = {"session_id": me["id"], "session_name": me["name"], "route_id": route["id"], "platform": route["platform"],
               "channel": route["channel"], "text": text, "thread_ts": thread_ts,
               "files": [],
               "external_ids": [], "error": None}
        try:
            if adapter is None or not hasattr(adapter, "send_message"):
                raise RuntimeError(f"{route['platform']} 채널이 연결 안 돼 있거나 직접 보내기를 지원하지 않음")
            # 받아 둔 이벤트에서 채널 ID 를 알면 그걸로 (이름 조회 API 를 안 거침)
            target = self.db.channel_id_for(route["platform"], want) or route["channel"].strip()
            if thread_ts and route["platform"] != "slack":
                raise ValueError(f"thread_ts 는 슬랙에서만 씀 ({route['platform']})")
            rec["external_ids"] = await (adapter.send_message(target, text, files, thread_ts=thread_ts) if thread_ts
                                         else adapter.send_message(target, text, files))
            rec["status"] = "sent"
        except Exception as e:
            rec["status"], rec["error"] = "failed", str(e)
        rec["files"] = _sent_files(files)
        saved = self.db.add_channel_post(rec)
        await self.publish({"type": "post_saved", "post": saved})
        if rec["status"] != "sent":
            raise RuntimeError(rec["error"])
        return saved

    # ---------- 이전 대화 ----------

    async def history(self, event_id: str, session_id: str | None, n: int | None = None, scope: str = "auto") -> dict:
        """[cardinal:event] 가 속한 채널의 지난 대화를 한 번에 n개 (오래된 것부터).
        상한은 이 세션에 이벤트를 넘긴 라우트의 history 옵션 (0 이면 안 줌). 못 주면 PermissionError.
        라우트 history_source 가 slack 이고 플랫폼 어댑터가 지원하면 플랫폼에서 직접, 안 되면 카디널이 받아 둔 기록(db)으로"""
        ev = self.db.channel_event(event_id)
        if not ev:
            raise LookupError(f"모르는 이벤트: {event_id}")
        d = self.db.delivery_for(event_id, session_id) if session_id else None
        if not d:
            raise PermissionError("이 세션에 전달된 이벤트가 아님")
        cap = min(int(d.get("route_history") or 0), MAX_HISTORY)
        if cap <= 0:
            raise PermissionError("이 이벤트를 넘긴 라우트에 이전 대화(history) 옵션이 꺼져 있음")
        if scope not in ("auto", "thread", "channel"):
            raise ValueError("scope 는 auto, thread, channel 중 하나")
        n = cap if n is None else max(1, min(int(n), cap))
        out: dict[str, Any] = {"event_id": event_id, "limit": cap}
        adapter = self.adapters.get(ev["platform"])
        if d.get("route_history_source") != "db" and adapter is not None and hasattr(adapter, "history"):
            try:
                items = await adapter.history(ev, n, scope)
                await self._history_files(ev, items)
                return {**out, "source": ev["platform"], "scope": scope, "count": len(items), "events": [_clip_item(i) for i in items]}
            except Exception as e:
                # 권한(missing_scope)·채널에 없음·호출 제한 등. 기록으로 대신하되 이유를 알려 줌
                why = getattr(getattr(e, "response", None), "get", lambda *_: None)("error") or str(e)
                log.warning("플랫폼 이전 대화 실패 %s: %s → 기록으로 대신", event_id, why)
                out["note"] = f"{ev['platform']} 에서 직접 못 가져와서 카디널이 받아 둔 기록으로 대신함 ({why})"
        # 스테이지는 카디널이 곧 플랫폼이라 세션이 먼저 보낸 글(router_send)까지 기록에 다 있음
        events = (self.db.channel_timeline("stage", ev["channel_id"], n, before=ev) if ev["platform"] == "stage"
                  else self.db.event_history(ev, n))
        return {**out, "source": "db", "count": len(events), "events": [_history_item(e) for e in events]}

    async def _history_files(self, ev: dict, items: list[dict]) -> None:
        """플랫폼에서 가져온 이력 항목의 첨부(_files)를 내려받아 attachments 로 바꿈.
        파일 ID 로 캐시해서 같은 파일은 다시 안 받음. 크기 제한·개수 제한(HISTORY_MAX_FILES)을 넘으면 주소만 줌"""
        folder = self.settings.inbox / "_history" / _safe_name(ev["platform"]) / _safe_name(ev["channel_id"])
        left = HISTORY_MAX_FILES
        for item in items:
            atts = item.pop("_files", None)
            if not atts:
                continue
            out = []
            for a in atts:
                rec: dict[str, Any] = {"filename": clean(a.filename), "size": a.size, "content_type": a.content_type, "url": a.url}
                path = folder / f"{_safe_name(a.id or secrets.token_hex(3))}_{_safe_name(a.filename)}"
                try:
                    if path.exists():
                        rec["local_path"] = str(path)
                    elif left <= 0:
                        rec["error"] = f"한 번에 {HISTORY_MAX_FILES}개까지만 내려받음 (url 로 직접)"
                    else:
                        if a.size and a.size > MAX_ATTACHMENT_BYTES:
                            raise ValueError(f"{MAX_ATTACHMENT_BYTES // 1024 // 1024}MB 초과")
                        data = a.data if a.data is not None else (await a.read() if a.read else None)
                        if data is None:
                            raise ValueError("내용 없음")
                        left -= 1
                        folder.mkdir(parents=True, exist_ok=True)
                        path.write_bytes(data)
                        rec["local_path"] = str(path)
                        rec["size"] = len(data)
                except Exception as e:  # 첨부 하나 실패해도 이력은 줌
                    rec["error"] = str(e)
                out.append({k: v for k, v in rec.items() if v is not None})
            item["attachments"] = out

    # ---------- 답장 ----------

    async def reply(self, event_id: str, session_name: str | None, text: str, files: list[OutboundFile],
                    source: str = "tool") -> dict:
        ev = self.db.channel_event(event_id)
        if not ev:
            raise LookupError(f"모르는 이벤트: {event_id}")
        adapter = self.adapters.get(ev["platform"])
        sess = self.db.session_by_name(session_name) if session_name else None
        rec = {
            "event_id": event_id,
            "session_id": sess["id"] if sess else None,
            "source": source,
            "text": text,
            "files": [],
            "external_ids": [],
            "error": None,
        }
        try:
            if adapter is None:
                raise RuntimeError(f"{ev['platform']} 채널이 연결 안 돼 있음")
            rec["external_ids"] = await adapter.send_reply(ev, text, files)
            rec["status"] = "sent"
        except Exception as e:
            rec["status"] = "failed"
            rec["error"] = str(e)
        rec["files"] = _sent_files(files)
        saved = self.db.add_reply(rec)
        await self.publish({"type": "reply_saved", "reply": saved})
        if rec["status"] != "sent":
            raise RuntimeError(rec["error"])
        return saved
