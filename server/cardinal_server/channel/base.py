"""메시지 채널 공통 타입. 플랫폼(디스코드 등)마다 어댑터 하나."""

from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import Protocol


@dataclass
class InboundAttachment:
    filename: str
    size: int | None = None
    content_type: str | None = None
    url: str | None = None
    read: Callable[[], Awaitable[bytes]] | None = None  # 내용 가져오기 (어댑터가 채움)
    data: bytes | None = None  # 이미 내용이 있으면 (local)
    local_path: str | None = None  # 이미 이 컴퓨터에 저장돼 있으면 (stage). 라우터가 다시 저장하지 않음
    drive_path: str | None = None  # 그 파일의 웹드라이브 경로
    id: str | None = None  # 플랫폼 쪽 파일 ID (이전 대화에서 같은 파일을 다시 받지 않게 캐시 키로)


@dataclass
class InboundMessage:
    platform: str
    content: str
    channel_id: str | None = None
    channel_name: str | None = None
    guild: str | None = None
    message_id: str | None = None
    author: str | None = None
    mentions_bot: bool = False
    ts: str | None = None  # 이 메시지 자신의 플랫폼 ID/시각 (슬랙 ts). 이전 대화를 플랫폼에서 직접 가져올 때 기준
    thread_id: str | None = None  # 스레드 안 메시지면 그 스레드 (슬랙 thread_ts)
    from_bot: bool = False  # 다른 봇·앱이 보낸 메시지. allow_bots 라우트에만 맞음
    attachments: list[InboundAttachment] = field(default_factory=list)


@dataclass
class OutboundFile:
    filename: str
    data: bytes
    content_type: str | None = None
    drive_path: str | None = None  # 보내면서 웹드라이브에 저장했으면 그 경로 (stage 어댑터가 채움)


OnMessage = Callable[[InboundMessage], Awaitable[None]]


class Adapter(Protocol):
    platform: str

    async def start(self, on_message: OnMessage) -> None: ...

    async def stop(self) -> None: ...

    async def send_reply(self, event: dict, text: str, files: list[OutboundFile]) -> list[str]:
        """event(channel_events 행)에 답장. 보낸 메시지 ID 목록 반환"""
        ...

    # 선택: 이벤트와 무관하게 채널로 새 메시지를 보냄 (router_send). channel 은 채널 ID 또는 이름. 보낸 메시지 ID 목록 반환
    # async def send_message(self, channel: str, text: str, files: list[OutboundFile], thread_ts: str | None = None) -> list[str]: ...  (thread_ts 는 슬랙만)

    # 선택: 플랫폼에서 이전 대화를 직접 가져옴 (없으면 카디널 DB 기록만). slack 만 구현
    # async def history(self, event: dict, n: int, scope: str) -> list[dict]: ...

    # 선택: 라우터가 알려 줌 (화면이 카디널 안에 있는 stage 만 씀)
    # async def on_event(self, event: dict, matched: list[str]) -> None: ...  (받은 말이 기록됨, 라우트에 걸린 세션들)
    # async def on_delivery(self, event: dict, session: str, status: str, error: str | None) -> None: ...
    # async def on_routes_changed(self) -> None: ...


def split_text(text: str, limit: int) -> list[str]:
    """글자 수 제한 넘으면 줄 단위로 최대한 안 끊기게 나눔"""
    if len(text) <= limit:
        return [text] if text else []
    out: list[str] = []
    cur = ""
    for line in text.splitlines(keepends=True):
        while len(line) > limit:  # 한 줄이 제한보다 길면 강제로 자름
            if cur:
                out.append(cur)
                cur = ""
            out.append(line[:limit])
            line = line[limit:]
        if len(cur) + len(line) > limit:
            out.append(cur)
            cur = ""
        cur += line
    if cur:
        out.append(cur)
    return out
