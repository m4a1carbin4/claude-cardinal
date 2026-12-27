"""SQLite 저장소.

세션은 이름이 아니라 세션 고유 키(instanceId)로 구분함. 같은 이름을 다시 만들면 새 행이 생기고
예전 기록은 deleted_at 찍힌 채로 남음. claude 세션 ID는 /clear 하면 바뀌어서 키로 안 씀.
"""

import json
import sqlite3
import threading
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

SCHEMA = """
CREATE TABLE IF NOT EXISTS sessions (
  id                TEXT PRIMARY KEY,          -- 세션 고유 키 (instanceId, 예전 세션은 처음 claude 세션 ID)
  name              TEXT NOT NULL,
  role              TEXT NOT NULL,
  tmux              TEXT NOT NULL,
  cwd               TEXT NOT NULL,
  claude_args       TEXT NOT NULL DEFAULT '[]',
  created_at        TEXT NOT NULL,
  deleted_at        TEXT,                      -- 기록 폴더가 사라진 시각 (purge)
  alive             INTEGER NOT NULL DEFAULT 0,
  state             TEXT,
  state_at          TEXT,
  last_event        TEXT,
  detail            TEXT,
  tool              TEXT,
  transcript_path   TEXT,
  claude_session_id TEXT,                      -- 지금 claude 세션 ID (/clear 하면 바뀜)
  parent_id         TEXT,                      -- 이 세션을 만든 세션의 고유 키 (마스터가 띄운 워커)
  parent_name       TEXT,
  backend           TEXT NOT NULL DEFAULT 'tmux', -- tmux (CLI + Claude Code TUI) | sdk (서버 안 Claude Agent SDK)
  sdk_options       TEXT,                      -- sdk 세션 설정 (JSON). restart 할 때 그대로 다시 씀
  mcp               INTEGER NOT NULL DEFAULT 0, -- 카디널 MCP 에 붙어 있음 (sdk 는 항상, tmux 는 서버가 떠 있을 때 만든 것)
  agent             TEXT NOT NULL DEFAULT 'claude', -- tmux 세션 안 에이전트 CLI: claude (Claude Code) | agy (Antigravity CLI) | codex (OpenAI Codex CLI). sdk 는 claude
  admin             INTEGER NOT NULL DEFAULT 0, -- 관리자 세션 (tmux 이중화 관리자 또는 SDK 관리자)
  updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS sessions_name ON sessions(name, created_at);

CREATE TABLE IF NOT EXISTS session_events (   -- 훅 이벤트 (events.jsonl 수집)
  id          INTEGER PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id),
  at          TEXT NOT NULL,
  event       TEXT NOT NULL,
  tool        TEXT,
  data        TEXT NOT NULL                     -- 원본 줄 그대로
);
CREATE INDEX IF NOT EXISTS session_events_sid ON session_events(session_id, id);

CREATE TABLE IF NOT EXISTS sdk_turns (        -- sdk 세션의 턴 (tmux 세션은 트랜스크립트에서 읽음)
  id          INTEGER PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id),
  origin      TEXT NOT NULL,                    -- human (send) | agent (백그라운드 작업 알림 등)
  prompt      TEXT NOT NULL,
  prompt_at   TEXT NOT NULL,
  texts       TEXT NOT NULL DEFAULT '[]',
  tools       TEXT NOT NULL DEFAULT '[]',
  complete    INTEGER NOT NULL DEFAULT 0,
  interrupted INTEGER NOT NULL DEFAULT 0,
  result      TEXT,                             -- ResultMessage 요약 (JSON)
  ended_at    TEXT
);
CREATE INDEX IF NOT EXISTS sdk_turns_sid ON sdk_turns(session_id, id);

CREATE TABLE IF NOT EXISTS ingest_offsets (
  session_id  TEXT PRIMARY KEY,
  offset      INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS routes (           -- 어떤 채널 이벤트를 어떤 세션에 넘길지
  id          INTEGER PRIMARY KEY,
  session_id  TEXT NOT NULL REFERENCES sessions(id),
  platform    TEXT NOT NULL DEFAULT '*',        -- discord | slack | stage | local | * (* 에 stage 는 안 들어감)
  channel     TEXT,                             -- 채널 이름 또는 ID. NULL = 아무 채널
  trigger     TEXT,                             -- NULL = 모든 메시지
  match       TEXT NOT NULL DEFAULT 'prefix',   -- prefix | contains | regex | mention
  auto_reply  INTEGER NOT NULL DEFAULT 0,       -- 1이면 턴 끝나고 마지막 응답을 서버가 대신 답장
  allow_bots  INTEGER NOT NULL DEFAULT 0,       -- 1이면 다른 봇·앱이 보낸 메시지도 받음 (자기 자신은 빼고)
  history     INTEGER NOT NULL DEFAULT 0,       -- 에이전트가 한 번에 불러올 수 있는 지난 이벤트 수 상한 (0 = 못 불러옴)
  allow_send  INTEGER NOT NULL DEFAULT 0,       -- 1이면 이 세션이 이 라우트의 채널(channel 지정 필수)로 직접 메시지를 보낼 수 있음 (router_send)
  history_source TEXT NOT NULL DEFAULT 'slack', -- 이전 대화를 어디서: slack (플랫폼에서 직접, 안 되면 db) | db (카디널이 받아 둔 기록만)
  enabled     INTEGER NOT NULL DEFAULT 1,
  created_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS channel_events (   -- 외부 채널에서 받은 메시지
  id            TEXT PRIMARY KEY,               -- evt_xxxxxxxx
  platform      TEXT NOT NULL,
  channel_id    TEXT,
  channel_name  TEXT,
  guild         TEXT,
  message_id    TEXT,
  author        TEXT,
  content       TEXT NOT NULL,
  attachments   TEXT NOT NULL DEFAULT '[]',
  received_at   TEXT NOT NULL,
  source_ts     TEXT,                           -- 플랫폼 쪽 이 메시지의 ID/시각 (슬랙 ts)
  thread_ts     TEXT                            -- 스레드 안 메시지면 그 스레드 (슬랙 thread_ts)
);

CREATE TABLE IF NOT EXISTS deliveries (       -- 이벤트 → 세션 전달 기록
  id            INTEGER PRIMARY KEY,
  event_id      TEXT NOT NULL REFERENCES channel_events(id),
  session_id    TEXT NOT NULL REFERENCES sessions(id),
  route_id      INTEGER REFERENCES routes(id),
  status        TEXT NOT NULL,                  -- pending | sent | failed
  error         TEXT,
  delivered_at  TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS bus_messages (    -- 세션끼리 주고받는 채널(버스) 메시지 (bus.py)
  id          TEXT PRIMARY KEY,                 -- msg_xxxxxxxx
  at          TEXT NOT NULL,
  from_id     TEXT NOT NULL,                    -- 보낸 세션 고유 키 ('system' = 카디널이 알림)
  from_name   TEXT NOT NULL,
  to_names    TEXT NOT NULL,                    -- 받는 세션 이름들 (JSON 배열, 방송이면 보낼 때 풀어 둔 목록)
  broadcast   INTEGER NOT NULL DEFAULT 0,
  kind        TEXT NOT NULL,                    -- task (일 시킴, 결과 기대) | result (결과) | info (알림)
  text        TEXT NOT NULL,
  reply_to    TEXT,                             -- 답하는 메시지 ID
  thread      TEXT NOT NULL,                    -- 스레드 (첫 메시지 ID)
  depth       INTEGER NOT NULL DEFAULT 0        -- 스레드 안 몇 번째 (핑퐁 막기)
);
CREATE INDEX IF NOT EXISTS bus_messages_thread ON bus_messages(thread, at);
CREATE INDEX IF NOT EXISTS bus_messages_at ON bus_messages(at);

CREATE TABLE IF NOT EXISTS bus_deliveries (   -- 버스 메시지 → 받는 세션 전달 기록
  id            INTEGER PRIMARY KEY,
  msg_id        TEXT NOT NULL REFERENCES bus_messages(id),
  session_id    TEXT NOT NULL,
  session_name  TEXT NOT NULL,
  status        TEXT NOT NULL,                  -- pending | sent | failed
  error         TEXT,
  at            TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS bus_deliveries_msg ON bus_deliveries(msg_id);

CREATE TABLE IF NOT EXISTS channel_posts (     -- 세션 → 채널 직접 발송 기록 (router_send, 이벤트에 대한 답장이 아닌 것)
  id            INTEGER PRIMARY KEY,
  session_id    TEXT NOT NULL,
  session_name  TEXT NOT NULL,
  route_id      INTEGER,
  platform      TEXT NOT NULL,
  channel       TEXT NOT NULL,                  -- 라우트에 적힌 채널 (이름 또는 ID)
  text          TEXT NOT NULL,
  files         TEXT NOT NULL DEFAULT '[]',
  status        TEXT NOT NULL,                  -- sent | failed
  error         TEXT,
  external_ids  TEXT NOT NULL DEFAULT '[]',
  created_at    TEXT NOT NULL,
  thread_ts     TEXT                            -- 스레드 답글로 보냈으면 그 스레드 (슬랙)
);
CREATE INDEX IF NOT EXISTS channel_posts_at ON channel_posts(session_id, created_at);

CREATE TABLE IF NOT EXISTS replies (          -- 세션 → 채널 답장 기록
  id            INTEGER PRIMARY KEY,
  event_id      TEXT NOT NULL REFERENCES channel_events(id),
  session_id    TEXT,
  source        TEXT NOT NULL,                  -- tool (cardinal reply) | auto | import (예전 스테이지 기록)
  text          TEXT NOT NULL,
  files         TEXT NOT NULL DEFAULT '[]',
  status        TEXT NOT NULL,                  -- sent | failed
  error         TEXT,
  external_ids  TEXT NOT NULL DEFAULT '[]',
  created_at    TEXT NOT NULL
);
"""


def now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _row(r: sqlite3.Row | None) -> dict[str, Any] | None:
    if r is None:
        return None
    d = dict(r)
    for k in ("claude_args", "attachments", "files", "external_ids", "data", "sdk_options", "texts", "tools", "result", "to_names"):
        if k in d and isinstance(d[k], str):
            d[k] = json.loads(d[k])
    for k in ("alive", "auto_reply", "allow_bots", "allow_send", "enabled", "complete", "interrupted", "mcp", "broadcast", "admin"):
        if k in d and d[k] is not None:
            d[k] = bool(d[k])
    return d


class DB:
    def __init__(self, path: Path):
        path.parent.mkdir(parents=True, exist_ok=True)
        # 서버는 이벤트 루프 하나라 연결 하나 공유. 쿼리는 다 짧아서 락으로 충분
        self.conn = sqlite3.connect(path, check_same_thread=False, isolation_level=None)
        self.conn.row_factory = sqlite3.Row
        self.conn.execute("PRAGMA journal_mode=WAL")
        self.conn.execute("PRAGMA foreign_keys=ON")
        self.conn.executescript(SCHEMA)
        self._migrate()
        self.lock = threading.Lock()

    def _migrate(self) -> None:
        cols = {r[1] for r in self.conn.execute("PRAGMA table_info(sessions)")}
        if "claude_session_id" not in cols:
            self.conn.execute("ALTER TABLE sessions ADD COLUMN claude_session_id TEXT")
        for col in ("parent_id", "parent_name", "sdk_options"):
            if col not in cols:
                self.conn.execute(f"ALTER TABLE sessions ADD COLUMN {col} TEXT")
        if "backend" not in cols:
            self.conn.execute("ALTER TABLE sessions ADD COLUMN backend TEXT NOT NULL DEFAULT 'tmux'")
        if "mcp" not in cols:
            self.conn.execute("ALTER TABLE sessions ADD COLUMN mcp INTEGER NOT NULL DEFAULT 0")
            self.conn.execute("UPDATE sessions SET mcp=1 WHERE backend='sdk'")
        if "agent" not in cols:
            self.conn.execute("ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT 'claude'")
        if "admin" not in cols:
            self.conn.execute("ALTER TABLE sessions ADD COLUMN admin INTEGER NOT NULL DEFAULT 0")
        if "allow_bots" not in {r[1] for r in self.conn.execute("PRAGMA table_info(routes)")}:
            self.conn.execute("ALTER TABLE routes ADD COLUMN allow_bots INTEGER NOT NULL DEFAULT 0")
        if "history" not in {r[1] for r in self.conn.execute("PRAGMA table_info(routes)")}:
            self.conn.execute("ALTER TABLE routes ADD COLUMN history INTEGER NOT NULL DEFAULT 0")
        if "history_source" not in {r[1] for r in self.conn.execute("PRAGMA table_info(routes)")}:
            self.conn.execute("ALTER TABLE routes ADD COLUMN history_source TEXT NOT NULL DEFAULT 'slack'")
        if "allow_send" not in {r[1] for r in self.conn.execute("PRAGMA table_info(routes)")}:
            self.conn.execute("ALTER TABLE routes ADD COLUMN allow_send INTEGER NOT NULL DEFAULT 0")
        for col in ("source_ts", "thread_ts"):
            if col not in {r[1] for r in self.conn.execute("PRAGMA table_info(channel_events)")}:
                self.conn.execute(f"ALTER TABLE channel_events ADD COLUMN {col} TEXT")
        if "thread_ts" not in {r[1] for r in self.conn.execute("PRAGMA table_info(channel_posts)")}:
            self.conn.execute("ALTER TABLE channel_posts ADD COLUMN thread_ts TEXT")

    def q(self, sql: str, params: tuple | dict = ()) -> list[dict[str, Any]]:
        with self.lock:
            return [_row(r) for r in self.conn.execute(sql, params).fetchall()]  # type: ignore[misc]

    def one(self, sql: str, params: tuple | dict = ()) -> dict[str, Any] | None:
        rows = self.q(sql, params)
        return rows[0] if rows else None

    def exec(self, sql: str, params: tuple | dict = ()) -> int:
        with self.lock:
            return self.conn.execute(sql, params).lastrowid or 0

    # ---------- 세션 ----------

    def upsert_session(self, meta: dict, state: dict | None, alive: bool) -> None:
        s = state or {}
        # tmux가 죽었으면 훅이 못 찍었어도 ended
        st = s.get("state", "starting") if alive else "ended"
        self.exec(
            """
            INSERT INTO sessions (id, name, role, tmux, cwd, claude_args, created_at, alive,
                                  state, state_at, last_event, detail, tool, transcript_path,
                                  claude_session_id, parent_id, parent_name, mcp, agent, admin, updated_at)
            VALUES (:id, :name, :role, :tmux, :cwd, :args, :created, :alive,
                    :state, :state_at, :event, :detail, :tool, :transcript, :claude_sid, :parent_id, :parent_name,
                    :mcp, :agent, :admin, :now)
            ON CONFLICT(id) DO UPDATE SET
              alive=:alive, state=:state, state_at=:state_at, last_event=:event, detail=:detail,
              tool=:tool, transcript_path=COALESCE(:transcript, transcript_path),
              claude_session_id=:claude_sid, agent=:agent, admin=:admin, deleted_at=NULL, updated_at=:now
            """,
            {
                "id": meta.get("instanceId") or meta["claudeSessionId"],
                "name": meta["name"],
                "role": meta["role"],
                "tmux": meta["tmux"],
                "cwd": meta["cwd"],
                "args": json.dumps(meta.get("claudeArgs", [])),
                "created": meta["createdAt"],
                "alive": int(alive),
                "state": st,
                "state_at": s.get("at"),
                "event": s.get("event"),
                "detail": s.get("detail"),
                "tool": s.get("tool"),
                "transcript": s.get("transcriptPath"),
                "claude_sid": s.get("claudeSessionId") or meta["claudeSessionId"],
                "parent_id": (meta.get("parent") or {}).get("instanceId"),
                "parent_name": (meta.get("parent") or {}).get("name"),
                "mcp": int(bool(meta.get("mcp"))),
                "agent": meta.get("agent") or "claude",
                "admin": int(bool(meta.get("admin"))),
                "now": now(),
            },
        )

    def mark_deleted(self, session_id: str) -> None:
        self.exec(
            "UPDATE sessions SET deleted_at=?, alive=0, state='ended', updated_at=? WHERE id=? AND deleted_at IS NULL",
            (now(), now(), session_id),
        )

    def live_session_ids(self, backend: str | None = None) -> list[str]:
        if backend:
            return [r["id"] for r in self.q("SELECT id FROM sessions WHERE deleted_at IS NULL AND backend=?", (backend,))]
        return [r["id"] for r in self.q("SELECT id FROM sessions WHERE deleted_at IS NULL")]

    # sdk 세션은 파일이 없어서 서버가 직접 씀 (ingest 는 tmux 세션만 다룸)

    def insert_sdk_session(self, row: dict) -> None:
        opts = row.get("sdk_options") or {}
        self.exec(
            """
            INSERT INTO sessions (id, name, role, tmux, cwd, claude_args, created_at, alive, state, state_at,
                                  last_event, detail, claude_session_id, parent_id, parent_name, backend,
                                  sdk_options, mcp, admin, updated_at)
            VALUES (:id, :name, :role, '', :cwd, '[]', :created_at, 0, 'starting', :created_at,
                    'Create', NULL, :claude_session_id, :parent_id, :parent_name, 'sdk', :sdk_options, 1, :admin, :created_at)
            """,
            {**row, "sdk_options": json.dumps(opts), "admin": int(bool(opts.get("admin")))},
        )

    SDK_FIELDS = ("alive", "state", "state_at", "last_event", "detail", "tool", "transcript_path",
                  "claude_session_id", "sdk_options")

    def update_sdk_session(self, session_id: str, **fields: Any) -> None:
        fields = {k: v for k, v in fields.items() if k in self.SDK_FIELDS}
        if "alive" in fields:
            fields["alive"] = int(bool(fields["alive"]))
        if "sdk_options" in fields:
            fields["sdk_options"] = json.dumps(fields["sdk_options"] or {})
        sets = ", ".join(f"{k}=:{k}" for k in fields)
        self.exec(f"UPDATE sessions SET {sets}, updated_at=:now WHERE id=:id", {**fields, "id": session_id, "now": now()})

    def session_by_id(self, session_id: str) -> dict | None:
        return self.one("SELECT * FROM sessions WHERE id=?", (session_id,))

    def sessions(self, include_deleted: bool = False) -> list[dict]:
        where = "" if include_deleted else "WHERE deleted_at IS NULL"
        return self.q(f"SELECT * FROM sessions {where} ORDER BY created_at")

    def session_by_name(self, name: str) -> dict | None:
        """이름으로 찾으면 가장 최근에 만든 (안 지워진) 세션"""
        return self.one(
            "SELECT * FROM sessions WHERE name=? AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 1", (name,)
        )

    # ---------- 훅 이벤트 ----------

    def get_offset(self, session_id: str) -> int:
        r = self.one("SELECT offset FROM ingest_offsets WHERE session_id=?", (session_id,))
        return r["offset"] if r else 0

    def add_session_events(self, session_id: str, lines: list[dict], offset: int) -> None:
        with self.lock:
            self.conn.execute("BEGIN")
            try:
                self.conn.executemany(
                    "INSERT INTO session_events (session_id, at, event, tool, data) VALUES (?, ?, ?, ?, ?)",
                    [(session_id, e.get("at", now()), e.get("event", "?"), e.get("tool"), json.dumps(e)) for e in lines],
                )
                self.conn.execute(
                    "INSERT INTO ingest_offsets (session_id, offset) VALUES (?, ?)"
                    " ON CONFLICT(session_id) DO UPDATE SET offset=excluded.offset",
                    (session_id, offset),
                )
                self.conn.execute("COMMIT")
            except Exception:
                self.conn.execute("ROLLBACK")
                raise

    def add_session_event(self, session_id: str, e: dict) -> None:
        """sdk 세션 훅 이벤트 (tmux 세션의 events.jsonl 한 줄과 같은 모양)"""
        self.exec(
            "INSERT INTO session_events (session_id, at, event, tool, data) VALUES (?, ?, ?, ?, ?)",
            (session_id, e.get("at", now()), e.get("event", "?"), e.get("tool"), json.dumps(e, default=str)),
        )

    # ---------- sdk 턴 ----------

    def add_sdk_turn(self, session_id: str, t: dict) -> int:
        return self.exec(
            "INSERT INTO sdk_turns (session_id, origin, prompt, prompt_at) VALUES (?, ?, ?, ?)",
            (session_id, t["origin"], t["prompt"], t["prompt_at"]),
        )

    def update_sdk_turn(self, turn_id: int, t: dict) -> None:
        self.exec(
            "UPDATE sdk_turns SET prompt=?, texts=?, tools=?, complete=?, interrupted=?, result=?, ended_at=? WHERE id=?",
            (t["prompt"], json.dumps(t["texts"]), json.dumps(t["tools"]), int(t["complete"]), int(t["interrupted"]),
             json.dumps(t.get("result")) if t.get("result") is not None else None, t.get("ended_at"), turn_id),
        )

    def sdk_turns(self, session_id: str, limit: int = 20, origin: str | None = None) -> list[dict]:
        where, params = "session_id=?", [session_id]
        if origin:
            where += " AND origin=?"
            params.append(origin)
        rows = self.q(f"SELECT * FROM sdk_turns WHERE {where} ORDER BY id DESC LIMIT ?", (*params, limit))
        return rows[::-1]

    def session_events(self, session_id: str, limit: int = 200) -> list[dict]:
        rows = self.q("SELECT * FROM session_events WHERE session_id=? ORDER BY id DESC LIMIT ?", (session_id, limit))
        return rows[::-1]

    # ---------- 라우트 ----------

    def add_route(self, session_id: str, r: dict) -> dict:
        rid = self.exec(
            "INSERT INTO routes (session_id, platform, channel, trigger, match, auto_reply, allow_bots, history, history_source, allow_send, enabled, created_at)"
            " VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)",
            (
                session_id,
                r.get("platform") or "*",
                r.get("channel"),
                r.get("trigger"),
                r.get("match") or "prefix",
                int(bool(r.get("auto_reply"))),
                int(bool(r.get("allow_bots"))),
                max(0, int(r.get("history") or 0)),
                "db" if r.get("history_source") == "db" else "slack",
                # 직접 보내기는 채널이 정해진 라우트에서만 (아무 채널·모든 플랫폼 라우트로는 못 켬)
                int(bool(r.get("allow_send")) and bool((r.get("channel") or "").strip("# ")) and (r.get("platform") or "*") != "*"),
                now(),
            ),
        )
        return self.one("SELECT * FROM routes WHERE id=?", (rid,))  # type: ignore[return-value]

    def routes(self, session_id: str | None = None) -> list[dict]:
        if session_id:
            return self.q("SELECT * FROM routes WHERE session_id=? ORDER BY id", (session_id,))
        return self.q("SELECT * FROM routes ORDER BY id")

    def active_routes(self) -> list[dict]:
        """살아있는 세션에 붙은 켜진 라우트 + 세션 정보"""
        return self.q(
            """
            SELECT r.*, s.name AS session_name, s.state AS session_state, s.alive AS session_alive,
                   s.backend AS session_backend, s.mcp AS session_mcp
            FROM routes r JOIN sessions s ON s.id = r.session_id
            WHERE r.enabled = 1 AND s.deleted_at IS NULL AND s.alive = 1
            ORDER BY r.id
            """
        )

    def delete_route(self, route_id: int) -> None:
        # 이 라우트로 전달한 기록(deliveries.route_id)이 있으면 외래 키에 걸려 못 지움 → 기록은 두고 라우트 연결만 끊음
        with self.lock:
            self.conn.execute("BEGIN")
            try:
                self.conn.execute("UPDATE deliveries SET route_id=NULL WHERE route_id=?", (route_id,))
                self.conn.execute("DELETE FROM routes WHERE id=?", (route_id,))
                self.conn.execute("COMMIT")
            except BaseException:
                self.conn.execute("ROLLBACK")
                raise

    # ---------- 채널 이벤트 / 전달 / 답장 ----------

    def add_channel_event(self, ev: dict) -> None:
        self.exec(
            "INSERT INTO channel_events (id, platform, channel_id, channel_name, guild, message_id, author,"
            " content, attachments, received_at, source_ts, thread_ts) VALUES (:id, :platform, :channel_id, :channel_name, :guild,"
            " :message_id, :author, :content, :attachments, :received_at, :source_ts, :thread_ts)",
            {"source_ts": None, "thread_ts": None, **ev, "attachments": json.dumps(ev.get("attachments", []))},
        )

    def set_event_attachments(self, event_id: str, attachments: list[dict]) -> None:
        self.exec("UPDATE channel_events SET attachments=? WHERE id=?", (json.dumps(attachments), event_id))

    def channel_event(self, event_id: str) -> dict | None:
        return self.one("SELECT * FROM channel_events WHERE id=?", (event_id,))

    def channel_events(self, limit: int = 50) -> list[dict]:
        evs = self.q("SELECT * FROM channel_events ORDER BY received_at DESC LIMIT ?", (limit,))
        for ev in evs:
            ev["deliveries"] = self.q(
                "SELECT d.*, s.name AS session_name FROM deliveries d JOIN sessions s ON s.id=d.session_id"
                " WHERE d.event_id=? ORDER BY d.id",
                (ev["id"],),
            )
            ev["replies"] = self.q("SELECT * FROM replies WHERE event_id=? ORDER BY id", (ev["id"],))
        return evs

    def event_history(self, ev: dict, n: int) -> list[dict]:
        """이 이벤트와 같은 채널(플랫폼+채널)에서 이 이벤트보다 먼저 온 이벤트 n개 (오래된 것부터) + 각 이벤트에 나간 답장"""
        rows = self.q(
            "SELECT * FROM channel_events WHERE platform=? AND channel_id IS ? AND (received_at < ? OR (received_at = ? AND rowid < "
            "(SELECT rowid FROM channel_events WHERE id=?))) ORDER BY received_at DESC, rowid DESC LIMIT ?",
            (ev["platform"], ev.get("channel_id"), ev["received_at"], ev["received_at"], ev["id"], n),
        )[::-1]
        for r in rows:
            r["replies"] = self.q("SELECT * FROM replies WHERE event_id=? AND status='sent' ORDER BY id", (r["id"],))
        return rows

    def channel_timeline(self, platform: str, channel_id: str, n: int, before: dict | None = None) -> list[dict]:
        """한 채널의 최근 대화 n개 (오래된 것부터): 받은 이벤트(+ 나간 답장, kind=event)와 세션이 먼저 보낸 글(kind=post).
        before 를 주면 그 이벤트보다 먼저 것만"""
        end = before or {"id": "", "platform": platform, "channel_id": channel_id, "received_at": "9999"}
        events = [{**e, "kind": "event"} for e in self.event_history(end, n)]
        posts = [{**p, "kind": "post"} for p in self.q(
            "SELECT * FROM channel_posts WHERE platform=? AND ltrim(trim(channel), '#')=? AND status='sent' AND created_at<=?"
            " ORDER BY created_at DESC, id DESC LIMIT ?", (platform, channel_id, end["received_at"], n))[::-1]]
        return sorted(events + posts, key=lambda x: x.get("received_at") or x["created_at"])[-n:]

    def send_routes(self, session_id: str) -> list[dict]:
        """이 세션이 직접 보낼 수 있는 라우트: 켜져 있고, 직접 보내기 허용, 채널과 플랫폼이 정해진 것"""
        return [r for r in self.q("SELECT * FROM routes WHERE session_id=? AND enabled=1 AND allow_send=1 ORDER BY id", (session_id,))
                if (r.get("channel") or "").strip("# ") and r["platform"] != "*"]

    def channel_id_for(self, platform: str, name: str) -> str | None:
        """받은 이벤트 기록에서 채널 이름 → 채널 ID"""
        row = self.one("SELECT channel_id FROM channel_events WHERE platform=? AND channel_name=? AND channel_id IS NOT NULL"
                       " ORDER BY received_at DESC LIMIT 1", (platform, name))
        return row["channel_id"] if row else None

    def add_channel_post(self, p: dict) -> dict:
        pid = self.exec(
            "INSERT INTO channel_posts (session_id, session_name, route_id, platform, channel, text, files, status, error,"
            " external_ids, created_at, thread_ts) VALUES (:session_id, :session_name, :route_id, :platform, :channel, :text, :files,"
            " :status, :error, :external_ids, :created_at, :thread_ts)",
            {"thread_ts": None, **p, "files": json.dumps(p.get("files", [])), "external_ids": json.dumps(p.get("external_ids", [])), "created_at": now()},
        )
        return self.one("SELECT * FROM channel_posts WHERE id=?", (pid,))  # type: ignore[return-value]

    def channel_posts(self, limit: int = 50) -> list[dict]:
        return self.q("SELECT * FROM channel_posts ORDER BY id DESC LIMIT ?", (limit,))

    def count_recent_posts(self, session_id: str, since: str) -> int:
        row = self.one("SELECT COUNT(*) AS n FROM channel_posts WHERE session_id=? AND created_at>=?", (session_id, since))
        return int(row["n"]) if row else 0

    def delivery_for(self, event_id: str, session_id: str) -> dict | None:
        """이 세션에 이 이벤트를 넘긴 기록 (가장 최근) + 그 라우트의 history 상한"""
        return self.one(
            "SELECT d.*, r.history AS route_history, r.history_source AS route_history_source FROM deliveries d LEFT JOIN routes r ON r.id=d.route_id"
            " WHERE d.event_id=? AND d.session_id=? ORDER BY d.id DESC LIMIT 1",
            (event_id, session_id),
        )

    def add_delivery(self, event_id: str, session_id: str, route_id: int | None, status: str, error: str | None) -> None:
        self.exec(
            "INSERT INTO deliveries (event_id, session_id, route_id, status, error, delivered_at) VALUES (?, ?, ?, ?, ?, ?)",
            (event_id, session_id, route_id, status, error, now()),
        )

    def start_delivery(self, event_id: str, session_id: str, route_id: int | None) -> int:
        """전달 시작. 세션 락/idle 을 기다리는 동안은 pending"""
        return self.exec(
            "INSERT INTO deliveries (event_id, session_id, route_id, status, error, delivered_at) VALUES (?, ?, ?, 'pending', NULL, ?)",
            (event_id, session_id, route_id, now()),
        )

    def finish_delivery(self, delivery_id: int, status: str, error: str | None = None) -> None:
        self.exec("UPDATE deliveries SET status=?, error=?, delivered_at=? WHERE id=?", (status, error, now(), delivery_id))

    def was_delivered(self, event_id: str, session_id: str) -> bool:
        return bool(
            self.one("SELECT 1 FROM deliveries WHERE event_id=? AND session_id=? AND status='sent'", (event_id, session_id))
        )

    def add_reply(self, r: dict) -> dict:
        rid = self.exec(
            "INSERT INTO replies (event_id, session_id, source, text, files, status, error, external_ids, created_at)"
            " VALUES (:event_id, :session_id, :source, :text, :files, :status, :error, :external_ids, :created_at)",
            {
                **r,
                "files": json.dumps(r.get("files", [])),
                "external_ids": json.dumps(r.get("external_ids", [])),
                "created_at": now(),
            },
        )
        return self.one("SELECT * FROM replies WHERE id=?", (rid,))  # type: ignore[return-value]

    def has_reply(self, event_id: str, session_id: str | None = None) -> bool:
        """이 이벤트에 나간 답장이 있나. session_id 없으면 누가 보냈든"""
        if session_id is None:
            return bool(self.one("SELECT 1 FROM replies WHERE event_id=? AND status='sent'", (event_id,)))
        return bool(
            self.one("SELECT 1 FROM replies WHERE event_id=? AND session_id=? AND status='sent'", (event_id, session_id))
        )

    # ---------- 세션끼리 채널 (bus.py) ----------

    def add_bus_message(self, m: dict) -> dict:
        self.exec(
            "INSERT INTO bus_messages (id, at, from_id, from_name, to_names, broadcast, kind, text, reply_to, thread, depth)"
            " VALUES (:id, :at, :from_id, :from_name, :to_names, :broadcast, :kind, :text, :reply_to, :thread, :depth)",
            {**m, "to_names": json.dumps(m["to_names"]), "broadcast": int(m.get("broadcast", False))},
        )
        return self.bus_message(m["id"])  # type: ignore[return-value]

    def bus_message(self, msg_id: str) -> dict | None:
        return self.one("SELECT * FROM bus_messages WHERE id=?", (msg_id,))

    def bus_messages(self, limit: int = 50, session: str | None = None, thread: str | None = None) -> list[dict]:
        """최근 것부터. session 을 주면 그 세션이 보낸 것, 받은 것, 방송(을 받은 것)만"""
        where, params = [], []
        if thread:
            where.append("thread=?")
            params.append(thread)
        if session:
            where.append("(from_name=? OR EXISTS (SELECT 1 FROM json_each(to_names) WHERE value=?))")
            params += [session, session]
        sql = "SELECT * FROM bus_messages" + (" WHERE " + " AND ".join(where) if where else "") + " ORDER BY at DESC, rowid DESC LIMIT ?"
        return self.q(sql, (*params, limit))

    def start_bus_delivery(self, msg_id: str, session_id: str, session_name: str) -> int:
        return self.exec(
            "INSERT INTO bus_deliveries (msg_id, session_id, session_name, status, error, at) VALUES (?, ?, ?, 'pending', NULL, ?)",
            (msg_id, session_id, session_name, now()),
        )

    def finish_bus_delivery(self, delivery_id: int, status: str, error: str | None = None) -> None:
        self.exec("UPDATE bus_deliveries SET status=?, error=?, at=? WHERE id=?", (status, error, now(), delivery_id))

    def bus_deliveries(self, msg_id: str) -> list[dict]:
        return self.q("SELECT * FROM bus_deliveries WHERE msg_id=? ORDER BY id", (msg_id,))

    def bus_recent_posts(self, from_id: str, since: str) -> int:
        r = self.one("SELECT COUNT(*) AS n FROM bus_messages WHERE from_id=? AND at>=?", (from_id, since))
        return int(r["n"]) if r else 0
