"""이중화 tmux 관리자 세션(claude + agy + codex) 관리 및 스테이지(/stage) 실시간 연동.

- 기본 관리자 백엔드: tmux (CARDINAL_ADMIN_BACKEND=tmux, 기본값).
  <base>-claude, <base>-agy, <base>-codex tmux 마스터 세션을 같은 작업 폴더(REPO_ROOT)와
  같은 공유 드라이브 폴더(/sessions/<base>)로 띄우고 /mcp/admin 권한을 부여함.
- 요청 대상 선택:
  1. 요청에 agent('claude' | 'agy')가 명시되면 그 세션 선택
  2. 없으면 이전 마지막 사용 세션(last_used) 유지
  3. 최초 초기값은 'claude'
- 자동 승계(Failover / Handover):
  claude 관리자 턴에서 사용량/한도 소진이 감지되면 agy 관리자 세션으로 자동 전환하고,
  공유 작업 내역(/sessions/<base>/stage-history.md, NOTES.md)과 직전 진행 맥락을 인계해 요청을 이어감.
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import os
import re
import shutil
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from .cli import Cli, CliError
from .config import REPO_ROOT, Settings
from .db import DB, now
from .drive import Drive
from .ingest import Ingestor

log = logging.getLogger("cardinal.admin")

ADMIN_AGENTS: tuple[str, ...] = ("claude", "agy", "codex")
STAGE_MARK = "[스테이지]"
MAX_HANDOVER_CHARS = 3500
HISTORY_MD_LIMIT = 40
HISTORY_HELLO_LIMIT = 24
TURN_POLL_S = 0.3
FLUSH_WAIT_S = 1.6
TURN_TIMEOUT_S = 1800.0

# Claude Code 사용량/요청 한도 소진 패턴 (트랜스크립트 응답 또는 tmux 화면 배너)
CLAUDE_LIMIT_PATTERNS: tuple[re.Pattern[str], ...] = (
    re.compile(r"you(?:'|’)ve hit your (?:claude )?limit", re.I),
    re.compile(r"hit your (?:claude )?(?:usage |rate )?limit", re.I),
    re.compile(r"usage limit reached", re.I),
    re.compile(r"you(?:'|’)ve reached your (?:claude )?(?:usage |message |session )?limit", re.I),
    re.compile(r"out of (?:extra )?usage", re.I),
    re.compile(r"rate[ _-]?limit(?:_error| exceeded| reached)", re.I),
    re.compile(r"quota[ _-]?exceeded|insufficient_quota", re.I),
    re.compile(r"credit balance is too low", re.I),
    re.compile(r"api error:\s*429\b", re.I),
    re.compile(r"(?:session|usage|weekly|5[- ]hour) limit.*resets?", re.I),
)

_INTERRUPT_RE = re.compile(r"^\[Request interrupted by user")
_NON_HUMAN_RE = re.compile(
    r"^(<command-name>|<command-message>|<local-command-|<task-notification>|This session is being continued|Caveat: )"
)
_AGY_USER_REQ_RE = re.compile(r"<USER_REQUEST>\n?([\s\S]*?)\n?</USER_REQUEST>")
_EMO_STRIP_RE = re.compile(r"\[emo:\d{1,2}\]\s*")


def _clip(s: str, n: int) -> str:
    return s if len(s) <= n else s[:n] + "…"


def _ts(s: str | None) -> float:
    if not s:
        return 0.0
    try:
        return datetime.fromisoformat(s.replace("Z", "+00:00")).timestamp()
    except ValueError:
        return 0.0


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


# ---------- 트랜스크립트 파서 (CLI src/transcript.ts · src/agy.ts 와 같은 규칙) ----------

def claude_transcript_path(cwd: str, claude_session_id: str) -> Path:
    claude_dir = Path(os.environ.get("CLAUDE_CONFIG_DIR") or (Path.home() / ".claude")).expanduser()
    proj = re.sub(r"[^A-Za-z0-9]", "-", cwd)
    return claude_dir / "projects" / proj / f"{claude_session_id}.jsonl"


def agy_transcript_path(conversation_id: str) -> Path:
    return Path.home() / ".gemini" / "antigravity-cli" / "brain" / conversation_id / ".system_generated" / "logs" / "transcript.jsonl"


def _parse_agy_turns(raw: str) -> list[dict[str, Any]]:
    turns: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    for line in raw.split("\n"):
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        rtype = rec.get("type")
        if rtype == "USER_INPUT":
            if rec.get("source") != "USER_EXPLICIT":
                continue
            content = str(rec.get("content") or "")
            m = _AGY_USER_REQ_RE.search(content)
            prompt = (m.group(1) if m else content).strip()
            cur = {
                "prompt": prompt,
                "prompt_at": rec.get("created_at"),
                "texts": [],
                "tools": [],
                "complete": False,
                "interrupted": False,
                "ended_at": None,
            }
            turns.append(cur)
            continue
        if not cur:
            continue
        if rtype == "PLANNER_RESPONSE":
            text = rec.get("content")
            if isinstance(text, str) and text.strip():
                cur["texts"].append(text.strip())
            calls = rec.get("tool_calls") or []
            for c in calls:
                if isinstance(c, dict):
                    cur["tools"].append({"name": str(c.get("name") or "?")})
            cur["complete"] = (not calls) and rec.get("status") == "DONE"
            cur["ended_at"] = rec.get("created_at")
    return turns


def _claude_user_text(rec: dict[str, Any]) -> str | None:
    c = (rec.get("message") or {}).get("content")
    if isinstance(c, str):
        return c
    if not isinstance(c, list):
        return None
    if any(isinstance(b, dict) and b.get("type") == "tool_result" for b in c):
        return None
    parts = [b.get("text", "") for b in c if isinstance(b, dict) and b.get("type") == "text"]
    joined = "\n".join(parts)
    return joined or None


def _parse_claude_turns(raw: str) -> list[dict[str, Any]]:
    has_origin = '"origin":{"kind"' in raw
    turns: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    for line in raw.split("\n"):
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        rtype = rec.get("type")
        if rtype == "user" and not rec.get("isMeta") and not rec.get("isSidechain"):
            text = _claude_user_text(rec)
            if text is None:
                continue
            t = text.strip()
            if _INTERRUPT_RE.match(t):
                if cur:
                    cur["interrupted"] = True
                    cur["complete"] = False
                    cur["ended_at"] = rec.get("timestamp")
                cur = None
                continue
            origin = (rec.get("origin") or {}).get("kind")
            if origin == "task-notification" or t.startswith("<task-notification>"):
                cur = None
                continue
            is_human = (origin == "human") if has_origin else (not _NON_HUMAN_RE.match(t))
            if is_human:
                cur = {
                    "prompt": text,
                    "prompt_at": rec.get("timestamp"),
                    "texts": [],
                    "tools": [],
                    "complete": False,
                    "interrupted": False,
                    "ended_at": None,
                }
                turns.append(cur)
            continue
        if rtype != "assistant" or rec.get("isSidechain") or not cur:
            continue
        msg = rec.get("message") or {}
        for b in msg.get("content") or []:
            if not isinstance(b, dict):
                continue
            if b.get("type") == "text" and isinstance(b.get("text"), str) and b["text"].strip():
                cur["texts"].append(b["text"].strip())
            elif b.get("type") == "tool_use":
                cur["tools"].append({"name": str(b.get("name") or "?")})
        cur["complete"] = msg.get("stop_reason") == "end_turn"
        cur["ended_at"] = rec.get("timestamp")
    return turns


def _codex_text(item: dict[str, Any]) -> str:
    return "".join(
        b.get("text", "") for b in (item.get("content") or []) if isinstance(b, dict) and isinstance(b.get("text"), str)
    ).strip()


def _codex_tool(item: dict[str, Any]) -> str | None:
    """Codex 롤아웃 item → 도구 이름 (CLI src/codex.ts toolOf 와 같은 규칙)"""
    t = item.get("type")
    if t == "McpToolCall":
        return f"mcp__{item.get('server')}__{item.get('tool')}"
    if t == "CommandExecution":
        return "Bash"
    if t in ("UserMessage", "AgentMessage", "Reasoning", None):
        return None
    return str(t)


def _parse_codex_turns(raw: str) -> list[dict[str, Any]]:
    """Codex 롤아웃(event_msg: task_started / item_completed / task_complete / turn_aborted)"""
    turns: list[dict[str, Any]] = []
    cur: dict[str, Any] | None = None
    for line in raw.split("\n"):
        if not line:
            continue
        try:
            rec = json.loads(line)
        except ValueError:
            continue
        if rec.get("type") != "event_msg":
            continue
        p = rec.get("payload") or {}
        pt = p.get("type")
        if pt == "task_started":
            cur = {"prompt": "", "prompt_at": rec.get("timestamp"), "texts": [], "tools": [],
                   "complete": False, "interrupted": False, "ended_at": None}
            turns.append(cur)
        elif pt == "item_completed" and cur is not None:
            item = p.get("item") or {}
            if item.get("type") == "UserMessage":
                if not cur["prompt"]:
                    cur["prompt"] = _codex_text(item)
            elif item.get("type") == "AgentMessage":
                t = _codex_text(item)
                if t:
                    cur["texts"].append(t)
            else:
                tool = _codex_tool(item)
                if tool:
                    cur["tools"].append(tool)
        elif pt == "task_complete" and cur is not None:
            cur["complete"] = True
            cur["ended_at"] = rec.get("timestamp")
        elif pt == "turn_aborted" and cur is not None:
            cur["interrupted"] = True
            cur["complete"] = False
            cur["ended_at"] = rec.get("timestamp")
    return turns


def read_turns(path: Path | None) -> list[dict[str, Any]]:
    if not path or not path.is_file():
        return []
    try:
        raw = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return []
    if not raw.strip():
        return []
    first = raw.split("\n", 1)[0]
    try:
        rec = json.loads(first)
        if isinstance(rec, dict) and "step_index" in rec:
            return _parse_agy_turns(raw)
        if isinstance(rec, dict) and rec.get("type") == "session_meta" and rec.get("payload"):
            return _parse_codex_turns(raw)
    except ValueError:
        pass
    return _parse_claude_turns(raw)


def _match_limit_line(text: str) -> str | None:
    for raw_line in text.splitlines():
        line = raw_line.strip()
        if not line:
            continue
        for pat in CLAUDE_LIMIT_PATTERNS:
            if pat.search(line):
                return _clip(line, 200)
    return None


def detect_claude_usage_limit(texts: list[str], screen: str | None = None, detail: str | None = None) -> str | None:
    """클로드 사용량/한도 소진 여부 판별.

    일반 긴 대화 중 'rate limit'을 설명하는 오탐을 막기 위해:
    1. tmux 화면 최근 20줄(TUI 배너/오류)에 한도 문구가 뜨면 즉시 감지
    2. 훅 detail 에 한도 문구가 있으면 감지
    3. 응답 텍스트가 짧거나(<= 450자) 마지막 짧은 블록이 한도 오류 문구인 경우 감지
    """
    if screen:
        tail = "\n".join(line for line in screen.splitlines() if line.strip())
        tail_lines = "\n".join(tail.splitlines()[-20:])
        if hit := _match_limit_line(tail_lines):
            return hit
    if detail:
        if hit := _match_limit_line(detail):
            return hit
    if texts:
        joined = "\n\n".join(texts).strip()
        if len(joined) <= 450:
            if hit := _match_limit_line(joined):
                return hit
        last = texts[-1].strip()
        if len(last) <= 280:
            if hit := _match_limit_line(last):
                return hit
    return None


async def _capture_tmux_pane(tmux_name: str) -> str | None:
    try:
        proc = await asyncio.create_subprocess_exec(
            "tmux", "capture-pane", "-p", "-t", f"={tmux_name}:",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        )
        out, _ = await proc.communicate()
        return out.decode("utf-8", "replace") if proc.returncode == 0 else None
    except OSError:
        return None


# ---------- 이중화 tmux 관리자 매니저 ----------

class AdminManager:
    def __init__(self, settings: Settings, db: DB, cli: Cli, ingestor: Ingestor, drive: Drive):
        self.settings = settings
        self.db = db
        self.cli = cli
        self.ingestor = ingestor
        self.drive = drive
        self.subscribers: set[asyncio.Queue] = set()
        self._send_lock = asyncio.Lock()
        self._active_watch: asyncio.Task | None = None
        self._watch_agent: str | None = None
        self._last_waiting: dict[str, bool] = {}
        self._last_state_json = ""
        self._state = self._load_state()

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

    # ---------- 상태 · 공유 기록 파일 ----------

    @property
    def _state_path(self) -> Path:
        return self.settings.home / "admin_state.json"

    @property
    def shared_dir(self) -> Path:
        return self.drive.root / "sessions" / self.base

    @property
    def history_jsonl(self) -> Path:
        return self.shared_dir / "stage-history.jsonl"

    @property
    def history_md(self) -> Path:
        return self.shared_dir / "stage-history.md"

    def _load_state(self) -> dict[str, Any]:
        raw = _read_json(self._state_path) or {}
        active = raw.get("active") if raw.get("active") in ADMIN_AGENTS else "claude"
        last_used = raw.get("last_used") if raw.get("last_used") in ADMIN_AGENTS else active
        synced = raw.get("last_synced_seq")
        if not isinstance(synced, dict):
            synced = {}
        return {
            "active": active,
            "last_used": last_used,
            "seq": int(raw.get("seq") or 0),
            "last_synced_seq": {a: int(synced.get(a) or 0) for a in ADMIN_AGENTS},
            "claude_exhausted": raw.get("claude_exhausted") if isinstance(raw.get("claude_exhausted"), dict) else None,
        }

    def _save_state(self) -> None:
        _write_json(self._state_path, self._state)

    def _ensure_shared_dir(self) -> None:
        self.drive.ensure_session(self.base)
        self.shared_dir.mkdir(parents=True, exist_ok=True)

    def read_history(self, limit: int = HISTORY_HELLO_LIMIT) -> list[dict[str, Any]]:
        if not self.history_jsonl.is_file():
            return []
        entries: list[dict[str, Any]] = []
        try:
            for line in self.history_jsonl.read_text(encoding="utf-8", errors="replace").splitlines():
                if not line.strip():
                    continue
                try:
                    entries.append(json.loads(line))
                except ValueError:
                    continue
        except OSError:
            return []
        return entries[-limit:] if limit > 0 else entries

    def _append_history(self, entry: dict[str, Any]) -> dict[str, Any]:
        self._ensure_shared_dir()
        self._state["seq"] = int(self._state.get("seq") or 0) + 1
        rec = {"seq": self._state["seq"], "at": now(), **entry}
        with self.history_jsonl.open("a", encoding="utf-8") as f:
            f.write(json.dumps(rec, ensure_ascii=False) + "\n")
        self._save_state()
        self._rewrite_history_md()
        return rec

    def _rewrite_history_md(self) -> None:
        recent = self.read_history(HISTORY_MD_LIMIT)
        lines = [
            f"# {self.base} 관리자 공유 작업·스테이지 기록",
            "",
            f"- 공유 작업 폴더: `{REPO_ROOT}`",
            f"- 장기 메모: `/sessions/{self.base}/NOTES.md`",
            f"- 현재 활성 세션: `{self.session_name(self._state['active'])}` (최근 사용: `{self._state['last_used']}`)",
            "",
        ]
        for e in recent:
            at = str(e.get("at") or "")[:19].replace("T", " ")
            seq = e.get("seq", "?")
            if e.get("kind") == "handover":
                lines.append(f"## #{seq} [{at}] 인수인계: {e.get('from')} → {e.get('to')}")
                lines.append(f"- 사유: {e.get('reason') or '-'}")
                if e.get("prompt"):
                    lines.append(f"- 승계 요청: {_clip(str(e['prompt']), 400)}")
                if e.get("partial_tools"):
                    lines.append(f"- 직전 도구: {', '.join(e['partial_tools'])}")
                if e.get("partial_reply"):
                    lines.append(f"- 직전 부분 응답: {_clip(str(e['partial_reply']), 600)}")
                lines.append("")
            else:
                agent = e.get("agent", "?")
                status = "중단" if e.get("interrupted") else ("완료" if e.get("complete", True) else "진행중")
                lines.append(f"## #{seq} [{at}] {agent} ({status})")
                lines.append(f"- 사용자: {_clip(str(e.get('prompt') or ''), 500)}")
                if e.get("tools"):
                    lines.append(f"- 도구: {', '.join(e['tools'])}")
                reply = _EMO_STRIP_RE.sub("", str(e.get("reply") or "")).strip()
                if reply:
                    lines.append(f"- 응답: {_clip(reply, 800)}")
                lines.append("")
        tmp = self.history_md.with_suffix(".md.tmp")
        tmp.write_text("\n".join(lines), encoding="utf-8")
        tmp.replace(self.history_md)

    # ---------- 상태 스냅샷 · 브로드캐스트 ----------

    def _agent_snapshot(self, agent: str) -> dict[str, Any]:
        name = self.session_name(agent)
        row = self.db.session_by_name(name)
        alive = bool(row and row.get("alive") and not row.get("deleted_at"))
        state = (row.get("state") or "ended") if (row and alive) else "ended"
        return {
            "name": name,
            "agent": agent,
            "alive": alive,
            "state": state,
            "tool": row.get("tool") if (row and alive) else None,
            "detail": row.get("detail") if row else None,
            "exhausted": self._state.get("claude_exhausted") if agent == "claude" else None,
        }

    def status_payload(self) -> dict[str, Any]:
        agents = {a: self._agent_snapshot(a) for a in ADMIN_AGENTS}
        active = self._state["active"]
        cur = agents[active]
        return {
            "mode": "tmux",
            "base": self.base,
            "active": active,
            "last_used": self._state["last_used"],
            "agents": agents,
            "status": {
                "name": cur["name"],
                "agent": active,
                "alive": cur["alive"],
                "state": cur["state"],
                "tool": cur["tool"],
                "detail": cur["detail"],
                "exhausted": cur["exhausted"],
            },
        }

    def health_summary(self) -> dict[str, Any] | None:
        if not self.enabled:
            return None
        p = self.status_payload()
        cur = p["status"]
        any_alive = any(info["alive"] for info in p["agents"].values())
        return {
            "name": cur["name"],
            "base": self.base,
            "backend": "tmux",
            "active": p["active"],
            "last_used": p["last_used"],
            "state": cur["state"],
            "alive": cur["alive"],
            "any_alive": any_alive,
            "agents": p["agents"],
        }

    def emit(self, msg: dict[str, Any]) -> None:
        for q in list(self.subscribers):
            if q.full():
                with contextlib.suppress(asyncio.QueueEmpty):
                    q.get_nowait()
            q.put_nowait(msg)

    def on_sessions_changed(self) -> None:
        """Ingestor 가 세션 변화를 감지할 때 호출 → 스테이지 구독자에게 최신 상태 푸시"""
        if not self.enabled or not self.subscribers:
            return
        payload = self.status_payload()
        snap = json.dumps(payload, sort_keys=True, ensure_ascii=False)
        if snap != self._last_state_json:
            self._last_state_json = snap
            self.emit({"type": "state", **payload})
        # waiting 전환 감지 → pending 알림
        for agent, info in payload["agents"].items():
            is_waiting = info["alive"] and info["state"] == "waiting"
            was_waiting = self._last_waiting.get(agent, False)
            self._last_waiting[agent] = is_waiting
            if is_waiting and not was_waiting:
                self.emit({
                    "type": "pending",
                    "agent": agent,
                    "session": info["name"],
                    "detail": info.get("detail") or "승인/입력 대기",
                })

    # ---------- 시작 · 생성 · 되살리기 ----------

    async def ensure_agent(self, agent: str) -> dict[str, Any] | None:
        """지정 에이전트(claude | agy)의 관리자 tmux 세션이 살아있게 보장 (있으면 revive, 없으면 new)"""
        if agent not in ADMIN_AGENTS:
            raise ValueError(f"모르는 관리자 에이전트: {agent}")
        self._ensure_shared_dir()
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

        extra_args = [f"--add-dir={self.drive.root}", f"--add-dir={self.settings.home}"]
        try:
            await self.cli.new(
                name,
                role="master",
                cwd=str(REPO_ROOT),
                trust=True,
                agent=agent,
                claude_args=extra_args,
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
        self.on_sessions_changed()

    # ---------- 교차 선택 · 인수인계 ----------

    def select(self, agent: str, *, clear_exhausted: bool = False) -> dict[str, Any]:
        if agent not in ADMIN_AGENTS:
            raise ValueError(f"모르는 에이전트: {agent} (claude | agy | codex)")
        self._state["active"] = agent
        self._state["last_used"] = agent
        if clear_exhausted and agent == "claude":
            self._state["claude_exhausted"] = None
        self._save_state()
        payload = self.status_payload()
        self._last_state_json = json.dumps(payload, sort_keys=True, ensure_ascii=False)
        self.emit({"type": "state", **payload})
        return payload

    def clear_claude_exhausted(self) -> dict[str, Any]:
        self._state["claude_exhausted"] = None
        self._save_state()
        payload = self.status_payload()
        self._last_state_json = json.dumps(payload, sort_keys=True, ensure_ascii=False)
        self.emit({"type": "state", **payload})
        return payload

    def resolve_target(self, requested: str | None = None) -> str:
        """요청 전달 시 대상 에이전트 결정: 명시 선택 > 이전 마지막 사용 세션 (최초 기본 claude)"""
        if requested in ADMIN_AGENTS:
            return requested
        last = self._state.get("last_used")
        return last if last in ADMIN_AGENTS else "claude"

    def _peer(self, agent: str) -> str:
        """자동 승계/인수인계의 기본 상대: claude ↔ agy, codex 는 claude (codex 로 가는 건 수동 선택)"""
        return "agy" if agent == "claude" else "claude"

    def _build_handover_prompt(
        self,
        target: str,
        user_text: str,
        *,
        handover_from: str | None = None,
        handover_reason: str | None = None,
        partial_reply: str | None = None,
        partial_tools: list[str] | None = None,
    ) -> str:
        clean_user = user_text.removeprefix(STAGE_MARK).strip()
        synced_seq = int(self._state["last_synced_seq"].get(target) or 0)
        all_hist = self.read_history(20)
        unsynced = [
            e for e in all_hist
            if int(e.get("seq") or 0) > synced_seq and e.get("agent") != target
        ]

        if not handover_from and not unsynced:
            return f"{STAGE_MARK} {clean_user}"

        src = handover_from or self._peer(target)
        parts = [f"{STAGE_MARK} [인수인계: {src} → {target}]"]
        if handover_reason:
            parts.append(f"사유: {handover_reason}")
        parts.append(f"공유 작업 폴더: {REPO_ROOT} · 공유 기록: /sessions/{self.base}/NOTES.md, /sessions/{self.base}/stage-history.md")
        if unsynced:
            parts.append("직전 공유 대화/작업 내역:")
            for e in unsynced[-5:]:
                if e.get("kind") == "handover":
                    parts.append(f"- [인수인계 {e.get('from')}→{e.get('to')}] 사유: {_clip(str(e.get('reason') or ''), 120)}")
                else:
                    q = _clip(str(e.get("prompt") or ""), 160)
                    a = _clip(_EMO_STRIP_RE.sub("", str(e.get("reply") or "")).strip(), 220)
                    tools = f" (도구: {', '.join(e['tools'][:6])})" if e.get("tools") else ""
                    parts.append(f"- [{e.get('agent')}] 요청: {q} / 응답: {a or '(없음)'}{tools}")
        if partial_tools:
            parts.append(f"직전 턴에서 실행한 도구: {', '.join(partial_tools[:10])}")
        if partial_reply:
            parts.append(f"직전 턴 부분 응답: {_clip(_EMO_STRIP_RE.sub('', partial_reply).strip(), 500)}")

        header = _clip("\n".join(parts), MAX_HANDOVER_CHARS)
        return f"{header}\n\n위 작업 맥락을 자연스럽게 이어받아 아래 요청을 처리하고 스테이지 형식으로 답해라:\n{clean_user}"

    def _transcript_for(self, agent: str, row: dict[str, Any] | None) -> Path | None:
        if not row:
            return None
        name = self.session_name(agent)
        meta = _read_json(self.settings.sessions_dir / name / "meta.json") or {}
        iid = meta.get("instanceId")
        state = _read_json(self.settings.hooks_dir / iid / "state.json") if iid else None
        sid = (state or {}).get("claudeSessionId") or row.get("claude_session_id") or meta.get("claudeSessionId")
        if agent == "agy":
            return agy_transcript_path(sid) if sid else None
        if agent == "codex":
            # 롤아웃은 날짜 폴더 아래라 ID 만으로 경로를 못 구함 → 훅이 알려준 경로
            tp = (state or {}).get("transcriptPath")
            return Path(tp) if tp else None
        tp = (state or {}).get("transcriptPath") or row.get("transcript_path")
        if tp:
            p = Path(tp)
            if p.is_file():
                return p
        cwd = row.get("cwd") or meta.get("cwd") or str(REPO_ROOT)
        return claude_transcript_path(cwd, sid) if sid else None

    def _state_file_for(self, agent: str) -> dict[str, Any] | None:
        name = self.session_name(agent)
        meta = _read_json(self.settings.sessions_dir / name / "meta.json") or {}
        iid = meta.get("instanceId")
        return _read_json(self.settings.hooks_dir / iid / "state.json") if iid else None

    # ---------- 송신 · 스트리밍 감시 · 자동 승계 ----------

    async def send(
        self,
        text: str,
        *,
        agent: str | None = None,
        handover_from: str | None = None,
        handover_reason: str | None = None,
        partial_reply: str | None = None,
        partial_tools: list[str] | None = None,
        failover_attempted: bool = False,
    ) -> dict[str, Any]:
        if not self.enabled:
            raise RuntimeError("tmux 이중화 관리자 모드가 꺼져 있음")
        clean_user = text.removeprefix(STAGE_MARK).strip()
        if not clean_user:
            raise ValueError("보낼 내용이 비어 있음")

        async with self._send_lock:
            return await self._send_locked(
                clean_user,
                agent=agent,
                handover_from=handover_from,
                handover_reason=handover_reason,
                partial_reply=partial_reply,
                partial_tools=partial_tools,
                failover_attempted=failover_attempted,
            )

    async def _send_locked(
        self,
        clean_user: str,
        *,
        agent: str | None = None,
        handover_from: str | None = None,
        handover_reason: str | None = None,
        partial_reply: str | None = None,
        partial_tools: list[str] | None = None,
        failover_attempted: bool = False,
    ) -> dict[str, Any]:
        target = self.resolve_target(agent)
        row = await self.ensure_agent(target)
        if not row or not row.get("alive"):
            peer = self._peer(target)
            if not failover_attempted:
                peer_row = await self.ensure_agent(peer)
                if peer_row and peer_row.get("alive"):
                    reason = f"{self.session_name(target)} 세션 기동 불가"
                    self._record_handover(target, peer, reason, clean_user, None, None)
                    self.emit({
                        "type": "failover",
                        "from": target,
                        "to": peer,
                        "reason": reason,
                        "prompt": clean_user,
                    })
                    target = peer
                    row = peer_row
                    handover_from = self._peer(peer)
                    handover_reason = reason
                    failover_attempted = True
            if not row or not row.get("alive"):
                raise RuntimeError(f"관리자 세션을 띄우지 못함: {self.session_name(target)}")

        # 활성·최근 사용 세션 갱신 및 알림
        self._state["active"] = target
        self._state["last_used"] = target
        self._save_state()
        self.emit({"type": "state", **self.status_payload()})

        name = self.session_name(target)
        payload = self._build_handover_prompt(
            target,
            clean_user,
            handover_from=handover_from,
            handover_reason=handover_reason,
            partial_reply=partial_reply,
            partial_tools=partial_tools,
        )

        before_tp = self._transcript_for(target, row)
        before_turns = len(read_turns(before_tp))
        sent_at = time.time()

        # 이전 감시 태스크가 남아 있으면 정리 (현재 실행 중인 failover 태스크 자신은 취소하지 않음)
        cur_task = asyncio.current_task()
        if self._active_watch and not self._active_watch.done() and self._active_watch is not cur_task:
            self._active_watch.cancel()

        try:
            res = await self.cli.send(name, payload, wait=False)
        except CliError as e:
            if target == "claude" and not failover_attempted:
                reason = f"claude 전송 실패: {e}"
                self._mark_failover("claude", "agy", reason, clean_user, [], [])
                return await self._send_locked(
                    clean_user,
                    agent="agy",
                    handover_from="claude",
                    handover_reason=reason,
                    failover_attempted=True,
                )
            raise RuntimeError(str(e))

        self.emit({
            "type": "turn_start",
            "agent": target,
            "session": name,
            "origin": "stage",
            "prompt": f"{STAGE_MARK} {clean_user}",
        })

        self._watch_agent = target
        self._active_watch = asyncio.create_task(
            self._watch_turn(
                agent=target,
                session_name=name,
                user_text=clean_user,
                before_turns=before_turns,
                sent_at=sent_at,
                failover_attempted=failover_attempted,
            )
        )
        return {"agent": target, "session": name, "accepted": res.get("accepted", True)}

    def _record_handover(
        self,
        from_agent: str,
        to_agent: str,
        reason: str,
        prompt: str,
        partial_reply: str | None,
        partial_tools: list[str] | None,
    ) -> dict[str, Any]:
        return self._append_history({
            "kind": "handover",
            "from": from_agent,
            "to": to_agent,
            "agent": from_agent,
            "reason": reason,
            "prompt": prompt,
            "partial_reply": partial_reply or "",
            "partial_tools": partial_tools or [],
        })

    def _mark_failover(
        self,
        from_agent: str,
        to_agent: str,
        reason: str,
        user_text: str,
        partial_texts: list[str],
        partial_tools: list[str],
    ) -> str | None:
        if from_agent == "claude":
            self._state["claude_exhausted"] = {"at": now(), "reason": reason}
        self._state["active"] = to_agent
        self._state["last_used"] = to_agent
        self._save_state()

        partial_reply = "\n\n".join(partial_texts).strip() or None
        self._record_handover(from_agent, to_agent, reason, user_text, partial_reply, partial_tools)
        self.emit({
            "type": "failover",
            "from": from_agent,
            "to": to_agent,
            "reason": reason,
            "prompt": user_text,
        })
        self.emit({"type": "state", **self.status_payload()})
        return partial_reply

    async def _trigger_failover(
        self,
        from_agent: str,
        to_agent: str,
        reason: str,
        user_text: str,
        partial_texts: list[str],
        partial_tools: list[str],
    ) -> dict[str, Any]:
        partial_reply = self._mark_failover(from_agent, to_agent, reason, user_text, partial_texts, partial_tools)
        return await self.send(
            user_text,
            agent=to_agent,
            handover_from=from_agent,
            handover_reason=reason,
            partial_reply=partial_reply,
            partial_tools=partial_tools,
            failover_attempted=True,
        )

    async def _watch_turn(
        self,
        *,
        agent: str,
        session_name: str,
        user_text: str,
        before_turns: int,
        sent_at: float,
        failover_attempted: bool,
    ) -> None:
        emitted_count = 0
        collected_texts: list[str] = []
        collected_tools: list[str] = []
        seen_busy = False
        idle_since: float | None = None
        last_screen_check = 0.0
        deadline = sent_at + TURN_TIMEOUT_S
        tmux_name = f"cardinal-{session_name}"

        try:
            while time.time() < deadline:
                await asyncio.sleep(TURN_POLL_S)
                row = self.db.session_by_name(session_name)
                st_file = self._state_file_for(agent) or {}
                alive = bool(row and row.get("alive"))
                state = (st_file.get("state") or (row.get("state") if row else None) or "ended") if alive else "ended"
                state_at = _ts(st_file.get("at") or (row.get("state_at") if row else None))
                event = st_file.get("event") or (row.get("last_event") if row else None)
                detail = st_file.get("detail") or (row.get("detail") if row else None)

                if state in ("busy", "waiting") and state_at >= sent_at - 1.0:
                    seen_busy = True
                    idle_since = None

                # 트랜스크립트에서 새 텍스트 블록 수집
                tp = self._transcript_for(agent, row)
                turns = read_turns(tp)
                turn: dict[str, Any] | None = None
                if len(turns) > before_turns:
                    turn = turns[before_turns]
                elif turns and _ts(turns[-1].get("prompt_at")) >= sent_at - 2.0:
                    turn = turns[-1]

                if turn:
                    collected_texts = list(turn.get("texts") or [])
                    collected_tools = [t.get("name", "?") for t in (turn.get("tools") or [])]

                    # 클로드 한도 소진 즉시 감지 (응답 텍스트)
                    if agent == "claude" and not failover_attempted:
                        if hit := detect_claude_usage_limit(collected_texts, None, detail):
                            log.warning("클로드 사용량 소진 감지(응답): %s → agy 자동 승계", hit)
                            await self._trigger_failover("claude", "agy", hit, user_text, collected_texts[:emitted_count], collected_tools)
                            return

                    # 새 텍스트 블록 스트리밍 방출
                    while emitted_count < len(collected_texts):
                        chunk = collected_texts[emitted_count]
                        emitted_count += 1
                        self.emit({
                            "type": "message",
                            "agent": agent,
                            "session": session_name,
                            "text": chunk,
                        })

                # 클로드 tmux 화면 한도 배너 주기 점검 (~1.5초 간격 또는 턴 종료 시)
                is_finished_state = (not alive) or (
                    state == "idle" and (seen_busy or state_at >= sent_at or (turn is not None and turn.get("complete")))
                ) or (event == "Interrupted" and state_at >= sent_at)

                now_t = time.time()
                if agent == "claude" and not failover_attempted and (is_finished_state or now_t - last_screen_check >= 1.5):
                    last_screen_check = now_t
                    screen = await _capture_tmux_pane(tmux_name) if alive else None
                    if hit := detect_claude_usage_limit(collected_texts, screen, detail):
                        log.warning("클로드 사용량 소진 감지(화면): %s → agy 자동 승계", hit)
                        await self._trigger_failover("claude", "agy", hit, user_text, collected_texts[:emitted_count], collected_tools)
                        return

                if not is_finished_state:
                    # 턴이 시작조차 안 되고 5초 이상 지났는데 화면에 한도 문구가 있는지 추가 확인
                    continue

                # Stop 훅 직후 트랜스크립트 flush 대기 (최대 FLUSH_WAIT_S)
                if idle_since is None:
                    idle_since = now_t
                if alive and not (turn and (turn.get("complete") or turn.get("interrupted"))) and (now_t - idle_since) < FLUSH_WAIT_S:
                    continue

                # 최종 flush 후 한 번 더 체크
                tp = self._transcript_for(agent, self.db.session_by_name(session_name))
                turns = read_turns(tp)
                if len(turns) > before_turns:
                    turn = turns[before_turns]
                    collected_texts = list(turn.get("texts") or [])
                    collected_tools = [t.get("name", "?") for t in (turn.get("tools") or [])]

                if agent == "claude" and not failover_attempted:
                    screen = await _capture_tmux_pane(tmux_name) if alive else None
                    if hit := detect_claude_usage_limit(collected_texts, screen, detail):
                        log.warning("클로드 사용량 소진 감지(종료): %s → agy 자동 승계", hit)
                        await self._trigger_failover("claude", "agy", hit, user_text, collected_texts[:emitted_count], collected_tools)
                        return

                while emitted_count < len(collected_texts):
                    chunk = collected_texts[emitted_count]
                    emitted_count += 1
                    self.emit({
                        "type": "message",
                        "agent": agent,
                        "session": session_name,
                        "text": chunk,
                    })

                interrupted = bool((turn and turn.get("interrupted")) or event == "Interrupted")
                complete = bool(turn and turn.get("complete")) if turn else (not interrupted and alive)

                # 클로드가 정상 응답을 냈으면 기존 소진 플래그 해제
                if agent == "claude" and collected_texts and self._state.get("claude_exhausted"):
                    self._state["claude_exhausted"] = None

                rec = self._append_history({
                    "kind": "turn",
                    "agent": agent,
                    "session": session_name,
                    "prompt": user_text,
                    "reply": "\n\n".join(collected_texts),
                    "tools": collected_tools,
                    "complete": complete,
                    "interrupted": interrupted,
                })
                self._state["last_synced_seq"][agent] = rec["seq"]
                self._save_state()

                self.emit({
                    "type": "turn",
                    "agent": agent,
                    "session": session_name,
                    "complete": complete,
                    "interrupted": interrupted,
                })
                return
        except asyncio.CancelledError:
            return
        except Exception:
            log.exception("관리자 턴 감시 중 오류 (%s)", session_name)
            self.emit({
                "type": "turn",
                "agent": agent,
                "session": session_name,
                "complete": False,
                "interrupted": True,
            })

    async def interrupt(self, agent: str | None = None) -> dict[str, Any]:
        target = agent if agent in ADMIN_AGENTS else (self._watch_agent or self._state["active"])
        name = self.session_name(target)
        if self._active_watch and not self._active_watch.done():
            self._active_watch.cancel()
        try:
            await self.cli.run("keys", name, "Escape")
        except CliError as e:
            raise RuntimeError(str(e))
        await self.ingestor.sync()
        return {"ok": True, "agent": target, "session": name}

    async def manual_handover(self, to_agent: str, reason: str | None = None) -> dict[str, Any]:
        if to_agent not in ADMIN_AGENTS:
            raise ValueError(f"모르는 에이전트: {to_agent} (claude | agy | codex)")
        from_agent = self._peer(to_agent)
        row = await self.ensure_agent(to_agent)
        if not row or not row.get("alive"):
            raise RuntimeError(f"인계 대상 세션을 띄우지 못함: {self.session_name(to_agent)}")
        why = reason or "사용자 수동 전환"
        self._record_handover(from_agent, to_agent, why, "", None, None)
        payload = self.select(to_agent, clear_exhausted=(to_agent == "claude"))
        self.emit({
            "type": "failover",
            "from": from_agent,
            "to": to_agent,
            "reason": why,
            "prompt": "",
        })
        return payload

    async def shutdown(self) -> None:
        if self._active_watch and not self._active_watch.done():
            self._active_watch.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await self._active_watch
