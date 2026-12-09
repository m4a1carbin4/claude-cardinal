"""슬랙 봇 어댑터. Socket Mode 라서 공개 URL 없이 (서버가 127.0.0.1 이어도) 이벤트를 받음.

토큰 두 개: 봇 토큰(xoxb-, SLACK_BOT_TOKEN) 으로 API 호출, 앱 토큰(xapp-, SLACK_APP_TOKEN) 으로 Socket Mode 접속.
앱 설정(권한·이벤트 구독)은 docs/server.md 의 슬랙 봇 설정 참고.
"""

import asyncio
import logging
import re
from collections import OrderedDict
from datetime import datetime, timezone

import aiohttp
from slack_sdk.errors import SlackApiError
from slack_sdk.socket_mode.aiohttp import SocketModeClient
from slack_sdk.socket_mode.request import SocketModeRequest
from slack_sdk.socket_mode.response import SocketModeResponse
from slack_sdk.web.async_client import AsyncWebClient

from .base import InboundAttachment, InboundMessage, OnMessage, OutboundFile, split_text

log = logging.getLogger("cardinal.slack")

MAX_LEN = 4000  # 슬랙 권장 글자 수 (한도는 40000 이지만 길면 잘려 보임)
# 받는 메시지 종류. 수정·삭제·입장 같은 건 무시. bot_message 는 웹훅·알림 연동 (allow_bots 라우트에만 맞음)
_SUBTYPES = {None, "file_share", "thread_broadcast", "bot_message"}
_LINK = re.compile(r"<(https?://[^|>]+)(?:\|[^>]*)?>")
_CHANNEL_REF = re.compile(r"<#\w+\|([^>]*)>")


def plain_text(text: str) -> str:
    """슬랙 mrkdwn 을 평문에 가깝게: 링크 <url|글> → url, <#C1|이름> → #이름, &amp; 등 되돌림. <@U1> 멘션은 둠"""
    text = _LINK.sub(r"\1", text)
    text = _CHANNEL_REF.sub(r"#\1", text)
    return text.replace("&lt;", "<").replace("&gt;", ">").replace("&amp;", "&")


def _block_text(node) -> str:
    """Block Kit(blocks) 에서 글자만 뽑음. 알림 봇은 본문을 여기에만 넣기도 함"""
    if isinstance(node, list):
        return "\n".join(t for t in map(_block_text, node) if t)
    if not isinstance(node, dict):
        return ""
    kind, elements = node.get("type"), node.get("elements") or []
    if kind in ("rich_text_section", "rich_text_preformatted", "rich_text_quote"):  # 한 줄 안의 조각들
        return "".join(el.get("text") or el.get("url") or "" for el in elements)
    if kind == "rich_text_list":
        return "\n".join("- " + _block_text(el) for el in elements)
    text = node.get("text")
    parts = [text if isinstance(text, str) else (text or {}).get("text") or ""]
    parts += [_block_text(node[k]) for k in ("fields", "elements") if k in node]
    return "\n".join(t for t in parts if t)


def message_text(e: dict) -> str:
    """본문 + 옛 attachments(알림 연동이 많이 씀). text 가 비었으면 blocks 에서"""
    parts = [e.get("text") or _block_text(e.get("blocks") or [])]
    for a in e.get("attachments") or []:
        body = [a.get("pretext"), a.get("title"), a.get("text")]
        body += [f"{f.get('title')}: {f.get('value')}" for f in a.get("fields") or []]
        body = [t for t in body if t] or [_block_text(a.get("blocks") or []) or a.get("fallback")]
        parts += body
    return "\n".join(t for t in parts if t)


class SlackAdapter:
    platform = "slack"

    def __init__(self, bot_token: str, app_token: str):
        self.bot_token = bot_token
        self.web = AsyncWebClient(token=bot_token)
        self.client = SocketModeClient(app_token=app_token, web_client=self.web)
        self.bot_user_id: str | None = None
        self.bot_id: str | None = None  # 봇이 보낸 메시지의 bot_id (자기 메시지 거르기)
        self.team: str | None = None
        self._task: asyncio.Task | None = None
        self._callback: OnMessage | None = None
        self._names: dict[str, str] = {}  # 채널·사용자 ID → 이름 (한 번 물어보면 기억)
        # 멘션은 message 와 app_mention 이 둘 다 오고, 재전송도 있어서 (채널, ts) 로 한 번만
        self._seen: OrderedDict[tuple[str, str], None] = OrderedDict()
        # connecting → ready / failed: <사유> / closed. /api/health 로 보임
        self.status = "connecting"

    async def start(self, callback: OnMessage) -> None:
        self._callback = callback
        self.client.socket_mode_request_listeners.append(self._on_request)
        self._task = asyncio.create_task(self._connect())

    async def _connect(self) -> None:
        # 토큰이 틀려도 서버는 계속 뜨고 슬랙만 꺼짐 (디스코드와 같게)
        try:
            auth = await self.web.auth_test()
            self.bot_user_id, self.bot_id, self.team = auth["user_id"], auth.get("bot_id"), auth.get("team")
            await self.client.connect()
            self.status = "ready"
            log.info("슬랙 연결됨: %s (%s)", auth.get("user"), self.team)
        except asyncio.CancelledError:
            raise
        except Exception as e:
            # 슬랙 API 오류는 코드만 (invalid_auth, not_allowed_token_type 등)
            why = e.response.get("error") if isinstance(e, SlackApiError) else e
            self.status = f"failed: {type(e).__name__}: {why}"
            log.error("슬랙 연결 실패 → 슬랙 채널 꺼짐: %s: %s", type(e).__name__, why)

    async def stop(self) -> None:
        self.status = "closed"
        if self._task:
            self._task.cancel()
        await self.client.close()

    # ---------- 받기 ----------

    async def _on_request(self, client: SocketModeClient, req: SocketModeRequest) -> None:
        # 3초 안에 ack 안 하면 슬랙이 다시 보냄 → 먼저 ack 하고 처리
        await client.send_socket_mode_response(SocketModeResponse(envelope_id=req.envelope_id))
        if req.type != "events_api":
            return
        event = (req.payload or {}).get("event") or {}
        if event.get("type") not in ("message", "app_mention"):
            return
        try:
            await self._on_message(event)
        except Exception:
            log.exception("메시지 처리 실패")

    async def _on_message(self, e: dict) -> None:
        if e.get("subtype") not in _SUBTYPES:
            return
        # 자기 자신은 무시 (답장 루프 방지). 다른 봇·앱은 from_bot 으로 표시해서 allow_bots 라우트만 받게
        if e.get("user") == self.bot_user_id or (self.bot_id and e.get("bot_id") == self.bot_id):
            return
        from_bot = bool(e.get("bot_id")) or e.get("subtype") == "bot_message"
        if not from_bot and not e.get("user"):
            return
        channel, ts = e.get("channel"), e.get("ts")
        if not channel or not ts or self._seen_before(channel, ts):
            return
        text = message_text(e)
        im = e.get("channel_type") == "im" or channel.startswith("D")
        msg = InboundMessage(
            platform=self.platform,
            content=plain_text(text),
            channel_id=channel,
            channel_name="dm" if im else await self._channel_name(channel),
            guild=self.team,
            ts=ts,
            thread_id=e.get("thread_ts"),
            # 답장할 자리(스레드 ts): 스레드 안이면 그 스레드, 채널이면 이 메시지에 스레드로, DM 은 스레드 없이
            message_id=e.get("thread_ts") or (None if im else ts),
            author=await self._author(e),
            mentions_bot=e.get("type") == "app_mention" or (self.bot_user_id is not None and f"<@{self.bot_user_id}" in text),
            from_bot=from_bot,
            attachments=[self._attachment(f) for f in e.get("files") or [] if f.get("mode") != "tombstone"],
        )
        if self._callback:
            await self._callback(msg)

    def _seen_before(self, channel: str, ts: str) -> bool:
        key = (channel, ts)
        if key in self._seen:
            return True
        self._seen[key] = None
        while len(self._seen) > 1000:
            self._seen.popitem(last=False)
        return False

    async def _channel_name(self, channel: str) -> str:
        if channel not in self._names:
            try:
                info = await self.web.conversations_info(channel=channel)
                self._names[channel] = info["channel"].get("name") or channel
            except Exception as e:  # channels:read 권한이 없으면 ID 로
                log.warning("슬랙 채널 이름 못 가져옴 %s: %s", channel, e)
                return channel
        return self._names[channel]

    async def _author(self, e: dict) -> str:
        # 웹훅·연동은 user 가 없고 username / bot_profile 에 이름이 있음
        if not e.get("bot_id") and e.get("user"):
            return await self._user_name(e["user"])
        return e.get("username") or (e.get("bot_profile") or {}).get("name") or e.get("bot_id") or e.get("user") or "bot"

    async def _user_name(self, user: str) -> str:
        if user not in self._names:
            try:
                u = (await self.web.users_info(user=user))["user"]
                p = u.get("profile") or {}
                self._names[user] = p.get("display_name") or p.get("real_name") or u.get("name") or user
            except Exception as e:  # users:read 권한이 없으면 ID 로
                log.warning("슬랙 사용자 이름 못 가져옴 %s: %s", user, e)
                return user
        return self._names[user]

    def _attachment(self, f: dict) -> InboundAttachment:
        url = f.get("url_private_download") or f.get("url_private")

        async def read() -> bytes:
            if not url:
                raise ValueError("받을 주소 없음")
            async with aiohttp.ClientSession() as s, s.get(url, headers={"Authorization": f"Bearer {self.bot_token}"}) as r:
                r.raise_for_status()
                # files:read 권한이 없으면 200 으로 로그인 페이지(html)를 줌
                if r.content_type == "text/html" and f.get("mimetype") != "text/html":
                    raise ValueError("파일 대신 로그인 페이지가 옴 (봇에 files:read 권한 필요)")
                return await r.read()

        return InboundAttachment(filename=f.get("name") or f.get("id") or "file", size=f.get("size"),
                                 content_type=f.get("mimetype"), url=f.get("permalink") or url, read=read, id=f.get("id"))

    # ---------- 이전 대화 (슬랙에서 직접) ----------

    async def _history_item(self, m: dict) -> dict | None:
        """슬랙 메시지 하나 → 이력 항목. 입장·삭제 같은 건 None"""
        if m.get("subtype") not in _SUBTYPES:
            return None
        mine = m.get("user") == self.bot_user_id or (self.bot_id is not None and m.get("bot_id") == self.bot_id)
        ts = m.get("ts") or ""
        try:
            at = datetime.fromtimestamp(float(ts), timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")
        except ValueError:
            at = ts
        item = {"id": ts, "at": at, "author": "나(카디널 봇)" if mine else await self._author(m),
                "text": plain_text(message_text(m))}
        if mine:
            item["from_me"] = True
        if m.get("thread_ts") and m["thread_ts"] != ts:
            item["thread_ts"] = m["thread_ts"]  # 스레드 안 답글이면 부모 ts
        elif m.get("reply_count"):
            item["replies"] = m["reply_count"]  # 이 메시지가 스레드 부모 (id 를 thread_ts 로 쓰면 이 스레드에 답함)
        # 첨부는 InboundAttachment 로 넘김. 내려받아 저장하는 건 부르는 쪽(router)이 함
        files = [self._attachment(f) for f in m.get("files") or [] if f.get("mode") != "tombstone"]
        if files:
            item["_files"] = files
        return item

    async def history(self, event: dict, n: int, scope: str = "auto") -> list[dict]:
        """이 이벤트보다 먼저 온 메시지 n개 (오래된 것부터). scope: thread (스레드 안) | channel (채널 본문) |
        auto (스레드 안 이벤트면 thread, 아니면 channel). 슬랙 API 오류는 그대로 던짐 (부르는 쪽이 DB 기록으로 대신함)"""
        channel, ts, thread = event["channel_id"], event.get("source_ts"), event.get("thread_ts")
        if not ts:
            raise ValueError("이 이벤트엔 슬랙 메시지 시각이 없음 (이전 버전에서 받은 것)")
        if scope == "thread" and not thread:
            raise ValueError("스레드 안 메시지가 아님")
        in_thread = bool(thread) and scope in ("auto", "thread")
        fetch = min(max(n * 2, n + 5), 200)  # 입장 같은 건 걸러지니 조금 더 받음
        if in_thread:
            # 스레드는 오래된 것부터 오고 latest 로 자르면 앞쪽만 와서, 현재 메시지까지 전부 받아 뒤에서 n개
            msgs, cursor = [], None
            while True:
                r = await self.web.conversations_replies(channel=channel, ts=thread, latest=ts, inclusive=False,
                                                         limit=200, cursor=cursor)
                msgs += r.get("messages") or []
                cursor = (r.get("response_metadata") or {}).get("next_cursor")
                if not cursor or len(msgs) > 1000:
                    break
            msgs = [m for m in msgs if m.get("ts") != ts][-fetch:]
        else:
            r = await self.web.conversations_history(channel=channel, latest=ts, inclusive=False, limit=fetch)
            msgs = [m for m in (r.get("messages") or []) if m.get("ts") != ts][::-1]
        items = [i for i in [await self._history_item(m) for m in msgs] if i]
        return items[-n:]

    # ---------- 답장 ----------

    async def _channel_id(self, channel: str) -> str:
        if re.fullmatch(r"[CGD][A-Z0-9]{8,}", channel):
            return channel
        name, cursor = channel.lstrip("#"), None
        while True:  # channels:read / groups:read 권한 필요
            r = await self.web.conversations_list(types="public_channel,private_channel", limit=200, cursor=cursor,
                                                  exclude_archived=True)
            for c in r.get("channels") or []:
                if c.get("name") == name:
                    return c["id"]
            cursor = (r.get("response_metadata") or {}).get("next_cursor")
            if not cursor:
                raise RuntimeError(f"슬랙 채널을 못 찾음: {channel} (봇이 볼 수 있는 채널만. 라우트에 채널 ID 로 적어도 됨)")

    async def send_message(self, channel: str, text: str, files: list[OutboundFile], thread_ts: str | None = None) -> list[str]:
        """새 메시지. thread_ts 를 주면 그 메시지의 스레드에 답글로, 없으면 채널 본문에.
        channel: 채널 ID 또는 이름. 봇이 그 채널에 초대돼 있어야 함"""
        cid = await self._channel_id(channel)
        ids: list[str] = []
        for chunk in split_text(text, MAX_LEN):
            r = await self.web.chat_postMessage(channel=cid, text=chunk, thread_ts=thread_ts)
            ids.append(r["ts"])
        if files:
            r = await self.web.files_upload_v2(
                channel=cid, thread_ts=thread_ts, file_uploads=[{"file": f.data, "filename": f.filename, "title": f.filename} for f in files])
            ids += [f["id"] for f in r.get("files") or []]
        return ids

    async def send_reply(self, event: dict, text: str, files: list[OutboundFile]) -> list[str]:
        channel, thread = event["channel_id"], event.get("message_id")
        ids: list[str] = []
        for chunk in split_text(text, MAX_LEN):
            r = await self.web.chat_postMessage(channel=channel, text=chunk, thread_ts=thread)
            ids.append(r["ts"])
        if files:
            r = await self.web.files_upload_v2(
                channel=channel, thread_ts=thread,
                file_uploads=[{"file": f.data, "filename": f.filename, "title": f.filename} for f in files],
            )
            ids += [f["id"] for f in r.get("files") or []]
        return ids
