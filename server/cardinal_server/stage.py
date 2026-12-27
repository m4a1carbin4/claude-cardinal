"""스테이지 채널 준비: 기본 라우트, 예전 기록(stage-history.jsonl) 옮기기. 채널 자체는 channel/stage_adapter.py"""

import hashlib
import json
import logging
import sqlite3
from datetime import datetime
from pathlib import Path

from .channel.stage_adapter import STAGE_CHANNELS, norm_channel
from .db import DB

log = logging.getLogger("cardinal.stage")

DEFAULT_HISTORY = 100


def ensure_route(db: DB, channel: str, session_id: str) -> dict | None:
    """스테이지 채널에 기본 라우트(그 관리자 세션, 모든 메시지, 이전 대화·먼저 보내기 켬)를 붙임.
    안 지워진 세션의 라우트가 이미 그 채널을 맡고 있으면 그대로 둠 (사람이 다른 세션으로 돌려놓은 것도 존중)"""
    live = {s["id"] for s in db.sessions()}
    if any(r["platform"] == "stage" and norm_channel(r["channel"]) == channel and r["session_id"] in live for r in db.routes()):
        return None
    r = db.add_route(session_id, {"platform": "stage", "channel": channel, "history": DEFAULT_HISTORY,
                                  "history_source": "db", "allow_send": True})
    log.info("스테이지 #%s 기본 라우트 추가 (route %s)", channel, r["id"])
    return r


# ---------- 예전 기록 옮기기 ----------
# 채널이 되기 전 스테이지는 셋의 대화를 파일 하나(stage-history.jsonl)에 섞어 썼음. 그 턴들을 채널별 기록으로 한 번 복사.
# 원본은 읽기만 함. 이벤트 ID 를 줄 내용으로 만들어서 몇 번을 돌려도 겹치지 않음


def _legacy_turns(path: Path) -> list[dict]:
    turns = []
    for line in path.read_text(encoding="utf-8", errors="replace").splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if not isinstance(e, dict) or e.get("kind") != "turn" or e.get("agent") not in STAGE_CHANNELS or not e.get("at"):
            continue
        prompt = str(e.get("prompt") or "").removeprefix("[스테이지]").strip()
        if prompt:
            turns.append({"id": "evt_h" + hashlib.sha1(line.strip().encode()).hexdigest()[:15], "channel": e["agent"],
                          "seq": e.get("seq"), "at": e["at"], "prompt": prompt, "reply": str(e.get("reply") or "").strip()})
    return turns


def backup_db(db: DB, path: Path) -> Path:
    """DB 사본 <파일>.bak-<날짜> (이미 있으면 시각까지 붙임). WAL 에 있는 것까지 들어가게 sqlite 백업 API 로"""
    stamp = datetime.now()
    dest = path.with_name(f"{path.name}.bak-{stamp:%Y%m%d}")
    if dest.exists():
        dest = path.with_name(f"{path.name}.bak-{stamp:%Y%m%d-%H%M%S}")
    out = sqlite3.connect(dest)
    try:
        with db.lock:
            db.conn.backup(out)
    finally:
        out.close()
    dest.chmod(0o600)
    return dest


def import_legacy(db: DB, db_path: Path, history: Path) -> dict | None:
    """예전 stage-history.jsonl 의 턴을 채널 기록으로. 새로 옮길 게 있을 때만 DB 를 백업하고 한 트랜잭션으로 넣음"""
    if not history.is_file():
        return None
    turns = _legacy_turns(history)
    have = {r["id"] for r in db.q("SELECT id FROM channel_events WHERE platform='stage' AND message_id LIKE 'legacy:%'")}
    new = {t["id"]: t for t in turns if t["id"] not in have}
    if not new:
        return None
    backup = backup_db(db, db_path)
    counts = dict.fromkeys(STAGE_CHANNELS, 0)
    replies = 0
    with db.lock:
        db.conn.execute("BEGIN")
        try:
            for t in new.values():
                db.conn.execute(
                    "INSERT INTO channel_events (id, platform, channel_id, channel_name, message_id, author, content, received_at)"
                    " VALUES (?, 'stage', ?, ?, ?, '사용자', ?, ?)",
                    (t["id"], t["channel"], t["channel"], f"legacy:{t['seq']}", t["prompt"], t["at"]))
                counts[t["channel"]] += 1
                if t["reply"]:
                    db.conn.execute("INSERT INTO replies (event_id, source, text, status, created_at) VALUES (?, 'import', ?, 'sent', ?)",
                                    (t["id"], t["reply"], t["at"]))
                    replies += 1
            db.conn.execute("COMMIT")
        except BaseException:
            db.conn.execute("ROLLBACK")
            raise
    out = {"events": len(new), "replies": replies, "channels": counts, "backup": str(backup)}
    log.info("예전 스테이지 기록 옮김: %s", out)
    return out
