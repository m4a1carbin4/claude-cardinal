"""세션 제어 한 곳: 백엔드(tmux = cardinal CLI, sdk = 서버 안 SdkManager)를 이름으로 골라서 부름.

라우터(채널 전달), API, 마스터 도구가 다 이걸 써서 두 백엔드가 같은 규칙으로 돎.
"""

import os
import re
from pathlib import Path
from typing import Any

from .cli import Cli, CliError
from .config import Settings
from .db import DB
from .drive import Drive, DriveError
from .ingest import Ingestor
from .sdk import SdkError, SdkManager

# CLI(src/session.ts NAME_RE)와 같은 규칙
NAME_RE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$")
# tmux 세션 안 에이전트 CLI (src/agy.ts AGENTS 와 같음). claude = Claude Code, agy = Antigravity CLI, codex = OpenAI Codex CLI
AGENTS = ("claude", "agy", "codex")


class SessionError(Exception):
    pass


class Sessions:
    def __init__(self, settings: Settings, db: DB, cli: Cli, ingestor: Ingestor, sdk: SdkManager | None,
                 drive: Drive, admin_mgr: Any = None):
        self.settings = settings
        self.db = db
        self.cli = cli
        self.ingestor = ingestor
        self.sdk = sdk
        self.drive = drive
        self.admin_mgr = admin_mgr

    def backend_of(self, name: str) -> str | None:
        row = self.db.session_by_name(name)
        return row["backend"] if row else None

    def _sdk(self):
        if not self.sdk:
            raise SessionError("SDK 모드가 꺼져 있음 (cardinal-server --sdk 또는 CARDINAL_SDK=1)")
        return self.sdk

    def sdk_session(self, name: str):
        """이 이름이 sdk 세션이면 그 세션, 아니면 에러"""
        if self.backend_of(name) != "sdk":
            raise SessionError(f"SDK 세션이 아님: {name}")
        try:
            return self._sdk().get(name)
        except LookupError as e:
            raise SessionError(str(e))

    def _resolve_cwd(self, cwd: str | None) -> str:
        if not cwd:
            self.settings.workspace.mkdir(parents=True, exist_ok=True)
            return os.path.realpath(self.settings.workspace)
        if not os.path.isabs(cwd):
            raise SessionError(f"cwd 는 절대 경로여야 함: {cwd}")
        if not Path(cwd).is_dir():
            raise SessionError(f"작업 폴더가 없거나 디렉터리가 아님: {cwd}")
        return os.path.realpath(cwd)

    async def create(self, *, name: str, role: str = "worker", prompt: str | None = None, cwd: str | None = None,
                     backend: str | None = None, sdk: dict | None = None, parent: dict | None = None,
                     trust: bool = False, args: list[str] | None = None, agent: str | None = None) -> dict:
        backend = backend or ("sdk" if self.settings.sdk else "tmux")
        agent = agent or "claude"
        if agent not in AGENTS:
            raise SessionError(f"모르는 에이전트: {agent} ({' | '.join(AGENTS)})")
        if backend == "sdk" and agent != "claude":
            raise SessionError("SDK 세션은 claude 만 (agy·codex 는 backend=tmux)")
        if not NAME_RE.match(name):
            raise SessionError(f"세션 이름 규칙 위반: {name} (영문/숫자/-/_ , 최대 48자)")
        if self.admin_mgr and name in self.admin_mgr.reserved_names():
            raise SessionError(f"관리자 세션 예약 이름: {name} (서버가 띄움, 다른 세션엔 못 씀)")
        if name == self.settings.admin and self.settings.sdk and self.settings.admin_backend == "sdk":
            raise SessionError(f"관리자 세션 이름: {name} (서버가 띄움, 다른 세션엔 못 씀)")
        existing = self.db.session_by_name(name)
        if backend == "sdk":
            if not self.settings.sdk:
                raise SessionError("SDK 모드가 꺼져 있음 (cardinal-server --sdk 또는 CARDINAL_SDK=1)")
            mgr = self._sdk()
            if args:
                raise SessionError("SDK 세션은 claude 인자(args) 대신 sdk 옵션을 씀")
            # 이름은 두 백엔드가 같이 씀. tmux 쪽 기록이 남아 있으면 그 이름은 못 씀 (어느 쪽인지 헷갈림)
            if existing and existing["backend"] == "tmux":
                raise SessionError(f"tmux 세션이 쓰는 이름: {name} (kill --purge 하고 다시)")
            if (self.settings.sessions_dir / name / "meta.json").exists():
                raise SessionError(f"tmux 세션 기록이 남아 있는 이름: {name} (cardinal kill {name} --purge)")
            # 첫 지시를 받기 전에 자기 드라이브 폴더가 있게
            self.drive.ensure_session(name)
            try:
                sess = await mgr.create(name, role, self._resolve_cwd(cwd), dict(sdk or {}), parent, prompt)
            except SdkError as e:
                raise SessionError(str(e))
            return self.db.session_by_id(sess.id) or {}
        if backend != "tmux":
            raise SessionError(f"모르는 백엔드: {backend}")
        if sdk:
            raise SessionError("sdk 옵션은 backend=sdk 에서만")
        if cwd and not os.path.isabs(cwd):
            raise SessionError(f"cwd 는 절대 경로여야 함: {cwd}")
        if existing and existing["backend"] == "sdk":
            if existing["alive"]:
                raise SessionError(f"SDK 세션이 쓰는 이름: {name}")
            # 끝난 sdk 세션 이름은 넘겨받음 (기록은 삭제 표시로 남김)
            self._sdk().sessions.pop(name, None) if self.sdk else None
            self.db.mark_deleted(existing["id"])
        self.drive.ensure_session(name)
        # 드라이브를 작업 폴더 밖이어도 묻지 않고 읽게. --add-dir 은 값을 여러 개 받는 옵션이라
        # = 로 붙여야 뒤에 오는 첫 지시를 폴더로 먹지 않음 (agy 도 같은 이름·형식의 옵션)
        claude_args = [*(args or []), f"--add-dir={self.drive.root}"]
        try:
            await self.cli.new(name, role, prompt, claude_args, cwd=cwd, trust=trust, parent=parent, agent=agent)
        except CliError as e:
            raise SessionError(str(e))
        await self.ingestor.sync()
        return self.db.session_by_name(name) or {}

    def with_attachments(self, text: str, attachments: list[str] | None) -> str:
        if not attachments:
            return text
        try:
            note = self.drive.attachment_note(self.drive.attachment_entries(attachments))
        except DriveError as e:
            raise SessionError(str(e))
        return f"{text.rstrip()}\n\n{note}" if text.strip() else note

    async def send(self, name: str, text: str, *, wait: bool = False, timeout_s: float | None = None,
                   submit: bool = True, force: bool = False, now: bool = False,
                   attachments: list[str] | None = None) -> Any:
        text = self.with_attachments(text, attachments)
        if self.backend_of(name) == "sdk":
            if not submit:
                raise SessionError("SDK 세션엔 입력창이 없어서 붙여넣기만(submit=false)은 못 함")
            try:
                return await self.sdk_session(name).send(text, wait=wait, timeout_s=timeout_s, now_=now, force=force)
            except SdkError as e:
                raise SessionError(str(e))
        try:
            return await self.cli.send(name, text, wait=wait, timeout_s=int(timeout_s) if timeout_s else None,
                                       submit=submit, force=force, now=now)
        except CliError as e:
            raise SessionError(str(e))

    async def report(self, name: str) -> dict:
        if self.backend_of(name) == "sdk":
            return self.sdk_session(name).report()
        try:
            return await self.cli.json("report", name)
        except CliError as e:
            raise SessionError(str(e))

    def is_admin(self, name: str) -> bool:
        if self.admin_mgr and self.admin_mgr.is_admin_name(name):
            return True
        return bool(self.sdk and self.sdk.admin and self.sdk.admin.name == name)

    async def restart(self, name: str, resume: bool = True) -> dict:
        """끝난 세션 다시 띄우기. sdk 는 (기본) 대화 이어서, tmux 는 tmux 가 없어진 것만 같은 대화로 (cardinal revive)"""
        if self.backend_of(name) == "sdk":
            self.sdk_session(name)
            try:
                sess = await self._sdk().restart(name, resume=resume)
            except SdkError as e:
                raise SessionError(str(e))
            return self.db.session_by_id(sess.id) or {}
        if not self.db.session_by_name(name):
            raise SessionError(f"모르는 세션: {name}")
        try:
            await self.cli.run("revive", name, timeout=120, env={"CARDINAL_SERVER_URL": self.settings.url})
        except CliError as e:
            raise SessionError(str(e))
        await self.ingestor.sync()
        return self.db.session_by_name(name) or {}

    async def kill(self, name: str, purge: bool = False) -> None:
        if self.backend_of(name) == "sdk":
            self.sdk_session(name)
            try:
                await self._sdk().kill(name, purge)
            except SdkError as e:
                raise SessionError(str(e))
            return
        if purge and self.admin_mgr and self.admin_mgr.is_admin_name(name):
            raise SessionError(f"관리자 세션 {name} 은 지울(purge) 수 없음 (끄기만 가능, 재시작 시 이어서 뜸)")
        try:
            await self.cli.run("kill", name, *(["--purge"] if purge else []))
        except CliError as e:
            raise SessionError(str(e))
        await self.ingestor.sync()
