"""다중화 tmux 관리자 세션(claude + agy + codex) 관리.

<base>-claude, <base>-agy, <base>-codex tmux 마스터 세션을 같은 작업 폴더(settings.admin_home, admin_home.py)와 같은 공유 드라이브 폴더
(/sessions/<base>)로 띄우고 /mcp/admin 권한을 줌 (CARDINAL_ADMIN_BACKEND=tmux, 기본값).

스테이지(/stage)와는 채널 라우트로만 이어짐: 뜰 때 자기 채널(stage #claude 등)에 기본 라우트를 붙이고 (stage.py),
말을 주고받는 건 다른 채널과 똑같이 라우터가 함. 턴·도구 상태를 엿보거나 다른 관리자로 자동 승계하지 않음.
"""

from __future__ import annotations

import json
import logging
import os
import shutil
from pathlib import Path
from typing import Any

from . import admin_home
from .channel.stage_adapter import STAGE_CHANNELS as ADMIN_AGENTS
from .cli import Cli, CliError
from .config import REPO_ROOT, Settings
from .db import DB
from .drive import Drive
from .ingest import Ingestor
from .stage import ensure_route

log = logging.getLogger("cardinal.admin")


def _read_json(p: Path) -> dict[str, Any] | None:
    try:
        return json.loads(p.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return None


def _write_json(p: Path, data: Any) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_suffix(p.suffix + f".{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(p)


class AdminManager:
    def __init__(self, settings: Settings, db: DB, cli: Cli, ingestor: Ingestor, drive: Drive):
        self.settings = settings
        self.db = db
        self.cli = cli
        self.ingestor = ingestor
        self.drive = drive
        # 스테이지에서 마지막으로 고른 채널. 예전 버전이 쓰던 다른 키(seq 등)는 되돌릴 때를 위해 그대로 둠
        self._state = _read_json(self._state_path) or {}

    @property
    def enabled(self) -> bool:
        return bool(self.settings.admin) and self.settings.admin_backend == "tmux"

    @property
    def base(self) -> str:
        return self.settings.admin or "cardinal"

    def session_name(self, agent: str) -> str:
        return f"{self.base}-{agent}"

    def reserved_names(self) -> set[str]:
        if not self.enabled:
            return set()
        return {self.base, *(self.session_name(a) for a in ADMIN_AGENTS)}

    def agent_of_name(self, name: str) -> str | None:
        if not self.enabled:
            return None
        for a in ADMIN_AGENTS:
            if name == self.session_name(a):
                return a
        return None

    def is_admin_name(self, name: str) -> bool:
        return self.agent_of_name(name) is not None

    def is_admin_row(self, row: dict[str, Any] | None) -> bool:
        if not row or not self.enabled:
            return False
        return (
            row.get("backend") == "tmux"
            and row.get("role") == "master"
            and self.is_admin_name(str(row.get("name") or ""))
            and bool(row.get("admin"))
        )

    # ---------- 상태 ----------

    @property
    def _state_path(self) -> Path:
        return self.settings.home / "admin_state.json"

    @property
    def shared_dir(self) -> Path:
        return self.drive.root / "sessions" / self.base

    def _ensure_shared_dir(self) -> None:
        self.drive.ensure_session(self.base)
        self.shared_dir.mkdir(parents=True, exist_ok=True)

    def _ensure_home(self) -> bool:
        """고정 작업 폴더와 규칙 파일·기록 준비. 규칙 파일을 못 써도 폴더만 있으면 세션은 띄움"""
        home = self.settings.admin_home
        try:
            admin_home.seed(home, {
                "admin_home": str(home),
                "admin_sessions": " · ".join(self.session_name(a) for a in ADMIN_AGENTS),
                "admin_example": self.session_name("claude"),
                "repo": str(REPO_ROOT),
                "home": str(self.settings.home),
            })
        except OSError as e:
            log.warning("관리자 폴더 %s 준비 실패: %s", home, e)
        return home.is_dir()

    def _extra_args(self, agent: str) -> list[str]:
        dirs = [self.drive.root, self.settings.home]
        # 저장소는 읽고 조사하라고 줌. codex 는 --add-dir 이 "쓰기 허용 폴더"이고 읽기는 원래 어디든 되니 안 줌
        if agent != "codex":
            dirs.append(REPO_ROOT)
        return [f"--add-dir={d}" for d in dirs]

    @property
    def active(self) -> str:
        a = self._state.get("active")
        return a if a in ADMIN_AGENTS else "claude"

    def select(self, agent: str) -> None:
        """스테이지에서 마지막으로 고른 채널을 기억 (다음에 열 때 처음 보여 줄 캐릭터)"""
        if agent not in ADMIN_AGENTS:
            raise ValueError(f"모르는 에이전트: {agent} ({' | '.join(ADMIN_AGENTS)})")
        if self._state.get("active") != agent:
            self._state = {**self._state, "active": agent, "last_used": agent}
            _write_json(self._state_path, self._state)

    def _agent_snapshot(self, agent: str) -> dict[str, Any]:
        name = self.session_name(agent)
        row = self.db.session_by_name(name)
        alive = bool(row and row.get("alive"))
        return {"name": name, "agent": agent, "alive": alive, "state": (row.get("state") if row and alive else None) or "ended"}

    def health_summary(self) -> dict[str, Any] | None:
        if not self.enabled:
            return None
        agents = {a: self._agent_snapshot(a) for a in ADMIN_AGENTS}
        cur = agents[self.active]
        return {
            "name": cur["name"],
            "base": self.base,
            "backend": "tmux",
            "active": self.active,
            "last_used": self.active,
            "state": cur["state"],
            "alive": cur["alive"],
            "any_alive": any(a["alive"] for a in agents.values()),
            "agents": agents,
        }

    # ---------- 시작 · 생성 · 되살리기 ----------

    async def ensure_agent(self, agent: str) -> dict[str, Any] | None:
        """관리자 tmux 세션이 살아있게 하고, 자기 스테이지 채널에 라우트로 이어 줌"""
        row = await self._ensure_session(agent)
        if row:
            ensure_route(self.db, agent, row["id"])
        return row

    async def _ensure_session(self, agent: str) -> dict[str, Any] | None:
        """있으면 그대로, 꺼졌으면 revive, 없으면 new"""
        if agent not in ADMIN_AGENTS:
            raise ValueError(f"모르는 관리자 에이전트: {agent}")
        self._ensure_shared_dir()
        home_ok = self._ensure_home()
        name = self.session_name(agent)
        self.drive.ensure_session(name)
        await self.ingestor.sync()
        row = self.db.session_by_name(name)
        if row and row.get("alive") and not row.get("deleted_at"):
            return row

        meta_path = self.settings.sessions_dir / name / "meta.json"
        if meta_path.is_file():
            meta = _read_json(meta_path) or {}
            # 예전에 admin 표시 없이 같은 이름으로 남아 있으면 admin 플래그 보강
            if not meta.get("admin"):
                meta["admin"] = True
                meta["adminBase"] = self.base
                meta["role"] = "master"
                _write_json(meta_path, meta)
            try:
                await self.cli.run("revive", name, timeout=120, env={"CARDINAL_SERVER_URL": self.settings.url})
                await self.ingestor.sync()
                row = self.db.session_by_name(name)
                if row and row.get("alive"):
                    log.info("tmux 관리자 세션 되살림: %s (%s)", name, agent)
                    return row
            except CliError as e:
                log.warning("tmux 관리자 세션 %s 되살리기 실패 → 새로 생성 시도: %s", name, e)

        if not home_ok:
            log.warning("관리자 폴더가 없어 %s 세션을 안 만듦: %s", name, self.settings.admin_home)
            return None
        try:
            await self.cli.new(
                name,
                role="master",
                cwd=str(self.settings.admin_home),
                trust=True,
                agent=agent,
                claude_args=self._extra_args(agent),
                admin=True,
                admin_base=self.base,
            )
            await self.ingestor.sync()
            log.info("tmux 관리자 세션 생성: %s (%s)", name, agent)
            return self.db.session_by_name(name)
        except CliError as e:
            log.warning("tmux 관리자 세션 %s (%s) 생성 실패: %s", name, agent, e)
            return None

    async def ensure_all(self) -> None:
        """서버 시작 시 claude + agy + codex 관리자 tmux 세션 모두 준비 (codex 는 CLI 가 있을 때만)"""
        if not self.enabled:
            return
        self._ensure_shared_dir()
        for agent in ADMIN_AGENTS:
            # codex 가 안 깔린 기기에선 건너뜀 (깔려 있으면 claude·agy 와 같이 띄움)
            if agent == "codex" and not shutil.which("codex"):
                log.info("codex CLI 없음 → codex 관리자 세션은 안 띄움")
                continue
            await self.ensure_agent(agent)
