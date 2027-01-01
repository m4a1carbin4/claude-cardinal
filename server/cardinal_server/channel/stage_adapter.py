"""스테이지(메인 화면 /) 채널. 슬랙·디스코드와 같은 자리의 독립 채널이고, 라우터·이벤트·답장을 그대로 씀.

- 채널은 캐릭터마다 하나: claude(아로나) / agy(프라나) / codex(코덱스). 대화 기록도 채널마다 따로
- 받기: /ws/stage 의 {"type":"send"} → Router.handle → 라우트가 맞는 세션에 `[cardinal:event <ID>]`
- 보내기: 세션의 reply(이벤트 답장) / router_send(먼저 말하기) → 열려 있는 스테이지 페이지에 바로 뿌림.
  페이지가 닫혀 있어도 DB(replies, channel_posts)에 남아서 다음에 열 때 나옴
- 파일: 주고받은 것 모두 드라이브 <CARDINAL_STAGE_UPLOADS>/in|out/<채널>/<날짜>/ 에 둠. 사람이 붙인 파일은 /api/stage/uploads 가
  먼저 저장하고, 말과 함께 그 경로만 옴 → 세션에는 슬랙 첨부처럼 로컬 경로를 알려 줌
세션이 지금 무슨 턴·도구를 도는지는 모름 (다른 채널과 같음). 아는 건 연결된 세션이 있는지와 전달 결과뿐.
"""

import io
import json
import re
import secrets
from collections.abc import Awaitable, Callable
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

from ..db import DB, now
from ..drive import Drive, DriveError
from .base import InboundAttachment, OnMessage, OutboundFile

STAGE_CHANNELS = ("claude", "agy", "codex")
MAX_FILES = 10  # 메시지 하나에 붙이는 파일 수 (reply 도구와 같음)
_ID_RE = re.compile(r"^stg_[0-9a-f]{12}$")


def norm_channel(channel: str | None) -> str:
    return (channel or "").strip().lstrip("#").strip()


def check_route(platform: str, channel: str | None) -> str | None:
    """스테이지 라우트의 채널이 틀렸으면 그 이유 (채널을 비우면 스테이지 채널 전부)"""
    if platform == "stage" and norm_channel(channel) not in ("", *STAGE_CHANNELS):
        return f"스테이지 채널은 {', '.join(STAGE_CHANNELS)} 중 하나 (비우면 전부)"
    return None


class StageAdapter:
    platform = "stage"
    status = "ready"

    def __init__(self, db: DB, files_dir: Path, drive: Drive, uploads: str, max_file_bytes: int,
                 publish: Callable[[dict], Awaitable[None]]):
        self.db = db
        self.files_dir = files_dir  # 예전에 세션이 보낸 첨부 (<files_dir>/<메시지 ID>/<번호>_<이름>). 읽기만
        self.drive = drive
        self.uploads = drive.norm(uploads)
        self.max_file_bytes = max_file_bytes
        self.publish = publish  # /ws/stage 구독자에게
        self._last_channels = ""
        for box in ("in", "out"):  # 드라이브 화면에서 처음부터 보이게
            for c in STAGE_CHANNELS:
                drive.local(self._box(box, c)).mkdir(parents=True, exist_ok=True)

    async def start(self, callback: OnMessage) -> None:
        self.callback = callback

    async def stop(self) -> None:
        pass

    # ---------- 파일 ----------

    def _box(self, box: str, channel: str) -> str:
        return f"{self.uploads.rstrip('/')}/{box}/{channel}"

    async def _store(self, box: str, channel: str, files: list[tuple[str, Callable[[int], Awaitable[bytes]]]],
                     max_bytes: int | None = None) -> list[dict]:
        """오늘 폴더에 저장. 하나라도 실패하면 먼저 저장한 것도 지움"""
        folder = f"{self._box(box, channel)}/{datetime.now():%Y-%m-%d}"
        if not self.drive.local(folder).exists():
            self.drive.mkdir(folder)  # 채널 폴더를 보고 있는 화면에도 새 날짜 폴더가 뜨게
        saved: list[dict] = []
        try:
            for name, read in files:
                saved.append(await self.drive.save_upload(folder, name, read, max_bytes=max_bytes))
        except BaseException:
            for e in saved:
                self.drive.delete(e["path"])
            raise
        return saved

    async def save_inbound(self, channel: str, files: list[tuple[str, Callable[[int], Awaitable[bytes]]]]) -> list[dict]:
        """사람이 붙인 파일. 돌려준 path 를 {"type":"send","attachments":[…]} 로 보내면 그 말에 붙음"""
        if channel not in STAGE_CHANNELS:
            raise DriveError(f"모르는 스테이지 채널: {channel or '(없음)'}")
        if not files or len(files) > MAX_FILES:
            raise DriveError(f"첨부는 1~{MAX_FILES}개")
        return [{"path": e["path"], **file_link(e["name"], e["size"], e["path"])}
                for e in await self._store("in", channel, files, self.max_file_bytes)]

    def inbound_attachments(self, channel: str, paths: object) -> list[InboundAttachment]:
        """말에 붙여 보낸 드라이브 경로 → 첨부. 이 채널의 받은 파일 폴더에 있는 것만"""
        if not isinstance(paths, list) or len(paths) > MAX_FILES:
            raise DriveError(f"첨부는 최대 {MAX_FILES}개")
        out = []
        for p in paths:
            path = self.drive.norm(str(p))
            if not path.startswith(self._box("in", channel) + "/"):
                raise DriveError(f"스테이지에 올린 파일이 아님: {path}")
            e = self.drive.entry(self.drive.file(path))
            out.append(InboundAttachment(filename=e["name"], size=e["size"], content_type=e["content_type"],
                                         local_path=e["local_path"], drive_path=e["path"]))
        return out

    # ---------- 보내기 ----------

    async def _emit(self, channel: str | None, text: str, files: list[OutboundFile], event_id: str | None) -> list[str]:
        channel = norm_channel(channel)
        if channel not in STAGE_CHANNELS:
            raise RuntimeError(f"모르는 스테이지 채널: {channel or '(없음)'} ({', '.join(STAGE_CHANNELS)})")
        mid = "stg_" + secrets.token_hex(6)
        if files:
            saved = await self._store("out", channel, [(f.filename, _reader(f.data)) for f in files])
            for f, e in zip(files, saved):
                f.drive_path = e["path"]
        await self.publish({"type": "message", "channel": channel, "message": {
            "id": mid, "from": "session", "at": now(), "text": text, "event_id": event_id,
            "files": file_links(mid, [{"filename": f.filename, "size": len(f.data), "drive_path": f.drive_path} for f in files]),
        }})
        return [mid]

    async def send_message(self, channel: str, text: str, files: list[OutboundFile]) -> list[str]:
        return await self._emit(channel, text, files, None)

    async def send_reply(self, event: dict, text: str, files: list[OutboundFile]) -> list[str]:
        return await self._emit(event.get("channel_id"), text, files, event["id"])

    def file_path(self, mid: str, index: int) -> Path | None:
        """드라이브에 두기 전에 보낸 첨부 (files_dir)"""
        if not _ID_RE.match(mid):
            return None
        return next((p for p in (self.files_dir / mid).glob(f"{int(index)}_*") if p.is_file()), None)

    # ---------- 라우터가 알려 주는 것 ----------

    async def on_event(self, ev: dict, matched: list[str]) -> None:
        """받은 말을 다른 창의 스테이지에도 (client_id 로 보낸 창은 자기 것인 줄 앎)"""
        await self.publish({"type": "message", "channel": ev["channel_id"], "client_id": str(ev.get("message_id") or "").removeprefix("web:"),
                            "message": {"id": ev["id"], "from": "user", "at": ev["received_at"], "text": ev["content"],
                                        "event_id": ev["id"], "files": file_links(ev["id"], ev["attachments"]), "delivery": None if matched else NO_ROUTE}})

    async def on_delivery(self, ev: dict, session: str, status: str, error: str | None) -> None:
        await self.publish({"type": "delivery", "channel": ev["channel_id"], "event_id": ev["id"],
                            "session": session, "status": status, "error": error})

    # ---------- 화면에 줄 상태·기록 ----------

    def channels(self) -> list[dict]:
        """채널마다 연결된(라우트가 있고 살아 있는) 세션"""
        out = []
        routes = [r for r in self.db.active_routes() if r["platform"] == "stage"]
        for c in STAGE_CHANNELS:
            names = sorted({r["session_name"] for r in routes if norm_channel(r["channel"]) in ("", c)})
            out.append({"channel": c, "sessions": names, "connected": bool(names)})
        return out

    def channels_changed(self) -> dict | None:
        """지난번과 달라졌으면 보낼 메시지. 세션 상태(busy 등)만 바뀐 건 달라진 게 아님"""
        chans = self.channels()
        snap = json.dumps(chans)
        if snap == self._last_channels:
            return None
        self._last_channels = snap
        return {"type": "channels", "channels": chans}

    async def on_routes_changed(self) -> None:
        if msg := self.channels_changed():
            await self.publish(msg)

    def history(self, limit: int = 40) -> dict[str, list[dict]]:
        """채널마다 최근 대화 (시간순). 받은 말·답장·먼저 보낸 말을 한 줄씩"""
        out = {}
        for c in STAGE_CHANNELS:
            msgs = []
            for e in self.db.channel_timeline("stage", c, limit):
                if e["kind"] == "post":
                    msgs.append(_sent(e, f"post_{e['id']}", None))
                    continue
                msgs.append({"id": e["id"], "from": "user", "at": e["received_at"], "text": e["content"],
                             "event_id": e["id"], "files": file_links(e["id"], e["attachments"]), "delivery": self._delivery(e)})
                msgs += [_sent(r, f"reply_{r['id']}", e["id"]) for r in e["replies"]]
            out[c] = sorted(msgs, key=lambda m: m["at"])
        return out

    def _delivery(self, ev: dict) -> dict | None:
        if str(ev.get("message_id") or "").startswith("legacy:"):
            return None  # 예전 기록에서 옮긴 것 (라우터를 안 거침)
        rows = self.db.q("SELECT status, error FROM deliveries WHERE event_id=? ORDER BY id", (ev["id"],))
        if not rows:
            return NO_ROUTE
        # 여러 세션이 받으면 하나라도 받았으면 전달된 것
        return next((r for r in rows if r["status"] == "sent"), rows[-1])


def _sent(row: dict, fallback_id: str, event_id: str | None) -> dict:
    mid = next(iter(row.get("external_ids") or []), fallback_id)
    return {"id": mid, "from": "session", "at": row["created_at"], "text": row["text"], "event_id": event_id,
            "files": file_links(mid, row.get("files") or [])}


NO_ROUTE = {"status": "failed", "error": "연결된 세션 없음"}


def _reader(data: bytes) -> Callable[[int], Awaitable[bytes]]:
    buf = io.BytesIO(data)

    async def read(n: int) -> bytes:
        return buf.read(n)

    return read


def file_link(filename: str, size: int | None, drive_path: str) -> dict:
    return {"filename": filename, "size": size, "url": "/api/stage/drive" + quote(drive_path)}


def file_links(mid: str, files: list[dict]) -> list[dict]:
    """채팅에 줄 첨부 링크. 드라이브 경로가 없는 건 예전 기록이라 <files_dir> 에서 찾음"""
    return [file_link(f.get("filename") or "file", f.get("size"), f["drive_path"]) if f.get("drive_path")
            else {"filename": f.get("filename") or "file", "size": f.get("size"), "url": f"/api/stage/files/{mid}/{i}"}
            for i, f in enumerate(files)]
