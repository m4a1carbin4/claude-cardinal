"""예전 관리자 세션의 기록·작업 내역을 관리자 폴더(admin_home)로 옮기기 위한 도구.

    python -m cardinal_server.admin_migrate plan   --out DIR             초안 만들기 (카디널·에이전트 데이터는 읽기만)
    python -m cardinal_server.admin_migrate check  --from DIR            사람이 고친 초안 검사
    python -m cardinal_server.admin_migrate apply  --from DIR --yes      검사를 통과한 초안을 관리자 폴더에 넣기
    python -m cardinal_server.admin_migrate backup --agent A --out DIR   세션 기록·DB 사본 (--with-conversation: 대화까지)

세션을 끄거나 띄우거나 옮기는 일은 하지 않음. 전체 순서와 되돌리기는 docs/admin-session.md "예전 관리자에서 옮기기".
작업 기록은 메시지·git 에서 뽑은 추정이라, 확실하지 않은 것에는 needs_review 를 달고 그게 남아 있으면 apply 를 거절함.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import shutil
import sqlite3
import subprocess
import sys
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

from .channel.stage_adapter import STAGE_CHANNELS as AGENTS
from .config import Settings, load

STATUSES = ("new", "assigned", "in_progress", "review", "done", "blocked", "cancelled")
EVENTS = ("created", "assigned", "status", "message", "approval", "note")
RESERVE = 2 * 1024**3  # 백업한 뒤에도 남겨 둘 디스크
SECRET = re.compile(
    r"(xox[abposr]-[\w-]+|xapp-[\w-]+|sk-[\w-]{16,}|gh[pousr]_\w{20,}|github_pat_\w+|AIza[\w-]{30,}|ya29\.[\w.-]+"
    r"|(?i:(?:token|secret|password|passwd|api[_-]?key|비밀번호|토큰)[\"']?\s*[:=]\s*)[\"']?[^\s\"',]{8,}|(?i:bearer\s+)[\w.-]{16,})")
OPEN_WORDS = re.compile(r"진행 중|대기|보류|예정|승인 전|미완|중단|awaiting|pending|in progress|blocked", re.I)
RULE_WORDS = re.compile(r"규칙|금지|항상|사용자 지시|사람 지시|선호|permanent rule|never|always", re.I)


class MigrateError(Exception):
    pass


def clip(s: str | None, n: int) -> str:
    """비밀값처럼 보이는 것을 가리고 한 줄로 줄임"""
    s = " ".join(SECRET.sub("[가림]", s or "").split())
    return s if len(s) <= n else s[:n] + "…"


def read_json(p: Path) -> dict[str, Any]:
    try:
        d = json.loads(p.read_text(encoding="utf-8"))
        return d if isinstance(d, dict) else {}
    except (OSError, ValueError):
        return {}


def write_private(p: Path, text: str) -> None:
    """대화 내용이 들어가니 본인만 읽게"""
    p.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    fd = os.open(p, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as f:
        f.write(text)


def open_ro(path: Path) -> sqlite3.Connection:
    if not path.is_file():
        raise MigrateError(f"DB 가 없음: {path}")
    c = sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro", uri=True)
    c.row_factory = sqlite3.Row
    return c


def ts(s: str) -> datetime:
    return datetime.fromisoformat(s.replace("Z", "+00:00"))


def local(s: str) -> str:
    return ts(s).astimezone().isoformat(timespec="seconds")


# ---------- 무엇이 어디 있나 ----------

def locate(st: Settings, agent: str, user_home: Path) -> dict[str, Any]:
    """관리자 세션 하나의 기록·대화 위치. 대화 ID 는 meta 가 아니라 훅 상태의 것이 지금 것 (/clear 로 바뀔 수 있음)"""
    name = f"{st.admin or 'cardinal'}-{agent}"
    sdir = st.sessions_dir / name
    meta = read_json(sdir / "meta.json")
    if not meta:
        return {"name": name, "agent": agent, "found": False, "record": [], "conversation": []}
    hdir = st.hooks_dir / str(meta.get("instanceId"))
    state = read_json(hdir / "state.json")
    sid = str(state.get("claudeSessionId") or meta.get("claudeSessionId") or "")
    transcript = state.get("transcriptPath")
    record, conv = [sdir, hdir], []
    if agent == "claude":
        if transcript:
            t = Path(transcript)
            conv += [t, t.with_suffix("")]  # <ID>.jsonl 과 하위 에이전트·도구 결과 폴더 <ID>/
            record.append(t.parent / "memory")
    elif agent == "agy":
        if sid:
            app = user_home / ".gemini" / "antigravity-cli"
            conv += [app / "brain" / sid, *(app / "conversations" / f"{sid}.db{x}" for x in ("", "-wal", "-shm"))]
    elif transcript:
        conv.append(Path(transcript))
    return {"name": name, "agent": agent, "found": True, "cwd": meta.get("cwd"), "instance": meta.get("instanceId"),
            "conversation_id": sid, "record": [p for p in record if p.exists()], "conversation": [p for p in conv if p.exists()]}


def size_of(p: Path) -> int:
    if p.is_dir():
        return sum(f.lstat().st_size for f in p.rglob("*") if f.is_symlink() or f.is_file())
    return p.stat().st_size


# ---------- 작업 뽑기 ----------

def git(cwd: str, *args: str) -> str | None:
    try:
        r = subprocess.run(["git", "-C", cwd, *args], capture_output=True, text=True, timeout=20,
                           env={**os.environ, "GIT_OPTIONAL_LOCKS": "0"})
    except (OSError, subprocess.TimeoutExpired):
        return None
    return r.stdout.strip() if r.returncode == 0 else None


def git_info(cwd: str) -> dict[str, Any] | None:
    top = git(cwd, "rev-parse", "--show-toplevel") if os.path.isdir(cwd) else None
    if not top:
        return None
    common = git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir") or ""
    base = next((b for b in ("origin/main", "origin/master", "main", "master") if git(cwd, "rev-parse", "--verify", "-q", b)), None)
    commits = (git(cwd, "log", "--format=%h", "-30", f"{base}..HEAD") or "").split() if base else []
    return {"top": top, "branch": git(cwd, "branch", "--show-current") or None, "linked": Path(common).parent != Path(top),
            "repo": Path(common).parent.name, "base": (git(cwd, "merge-base", "HEAD", base) or "")[:7] if base else None,
            "unmerged": commits, "dirty": bool(git(cwd, "status", "--porcelain"))}


def source_of(db: sqlite3.Connection, text: str) -> dict[str, Any]:
    for ref in re.findall(r"evt_\w+", text):
        if r := db.execute("SELECT platform FROM channel_events WHERE id=?", (ref,)).fetchone():
            return {"channel": r["platform"], "ref": ref, "requester": "user", "reply_to": ref}
    return {"channel": None, "ref": None, "requester": None, "reply_to": None}


def extract_tasks(db: sqlite3.Connection, admins: set[str], now: datetime, stale_days: int) -> tuple[list, list, list]:
    """관리자가 일을 맡긴, 아직 기록이 있는 세션마다 작업 하나. (tasks, history, 작업으로 안 만든 세션)"""
    sessions = [dict(r) for r in db.execute("SELECT * FROM sessions WHERE deleted_at IS NULL ORDER BY created_at")]
    sent, answers = defaultdict(list), defaultdict(list)
    for r in db.execute("SELECT * FROM bus_messages ORDER BY at, rowid"):
        m = dict(r)
        if m["kind"] == "task" and m["from_name"] in admins and not m["broadcast"]:
            for to in json.loads(m["to_names"]):
                sent[to].append(m)
        elif m["kind"] == "result" and m["reply_to"]:
            answers[(m["from_name"], m["reply_to"])].append(m)
    tasks, history, skipped, seq = [], [], [], defaultdict(int)
    for s in sessions:
        name = s["name"]
        if name in admins:
            continue
        # 같은 이름으로 다시 만든 세션이면 그 전의 지시는 지금 세션의 일이 아님
        msgs = [m for m in sent[name] if ts(m["at"]) >= ts(s["created_at"])]
        if not msgs:
            skipped.append({"session": name, "parent": s["parent_name"], "state": s["state"], "cwd": s["cwd"]})
            continue
        last = msgs[-1]
        review, g = [], git_info(s["cwd"])
        unanswered = [m for m in msgs if not answers[(name, m["id"])]]
        status = "in_progress"
        if last in unanswered:
            review.append(f"마지막 지시 {last['id']} 에 결과 메시지가 없음: 진행 중인지 끝났는지 확인")
        elif s["state"] in ("busy", "waiting"):
            review.append("마지막 지시의 결과는 왔지만 세션이 아직 작업 중")
        else:
            status = "review"
            review.append("결과 메시지는 왔음: 사용자가 승인해서 끝난 일(done)인지, 승인 대기(review)인지 확인")
        older = [m["id"] for m in unanswered if m is not last]
        if older:
            review.append(f"그 전 지시 {len(older)}건도 결과 메시지가 없음 (최근: {', '.join(older[-3:])})")
        if not s["alive"]:
            review.append("세션이 꺼져 있음")
        ends = [a for m in msgs for a in answers[(name, m["id"])]]
        touched = max([last["at"], *(a["at"] for a in ends)], key=ts)
        if now - ts(touched) > timedelta(days=stale_days):
            review.append(f"{(now - ts(touched)).days}일 동안 오간 메시지가 없음")
        # 공유 체크아웃의 브랜치는 이 세션 것이라고 볼 수 없으니, 따로 받은 worktree 일 때만 적음
        own = g if g and g["linked"] else None
        if own and own["unmerged"]:
            review.append(f"브랜치 {own['branch']} 에 아직 안 합친 커밋 {len(own['unmerged'])}개")
        if own and own["dirty"]:
            review.append("worktree 에 커밋 안 한 변경이 있음")
        day = ts(msgs[0]["at"]).astimezone().strftime("%Y%m%d")
        seq[day] += 1
        tid = f"T-{day}-{seq[day]:03d}"
        src = source_of(db, last["text"])
        if not src["channel"]:
            review.append("요청이 온 곳을 메시지에서 못 찾음 (source)")
        tasks.append({
            "id": tid, "title": f"{name}: {clip(last['text'], 90)}", "category": (g["repo"] if g else Path(s["cwd"]).name),
            "kind": "feature", "status": status, "priority": "normal", "source": src, "owner": last["from_name"],
            "worker": {"session": name, "worktree": own["top"] if own else s["cwd"], "branch": own["branch"] if own else None,
                       "base": own["base"] if own else None},
            "commits": own["unmerged"] if own else [], "outputs": [], "needs_approval": [], "related": [],
            "created_at": local(msgs[0]["at"]), "updated_at": local(touched),
            "summary": clip((ends[-1] if ends and ts(ends[-1]["at"]) >= ts(last["at"]) else last)["text"], 200),
            "needs_review": review,
        })
        ev = [{"ts": local(msgs[0]["at"]), "task": tid, "by": msgs[0]["from_name"], "event": "created",
               "note": "예전 채널 기록에서 옮김", "imported": True}]
        ev += [{"ts": local(m["at"]), "task": tid, "by": m["from_name"], "event": "assigned", "session": name, "msg": m["id"],
                "note": clip(m["text"], 120), "imported": True} for m in msgs]
        ev += [{"ts": local(a["at"]), "task": tid, "by": name, "event": "message", "msg": a["id"],
                "note": clip(a["text"], 120), "imported": True} for a in ends]
        history += ev
    history.sort(key=lambda e: (ts(e["ts"]), EVENTS.index(e["event"])))
    return tasks, history, skipped


# ---------- 인수인계 ----------

def tone_examples(db: sqlite3.Connection, agent: str, n: int) -> list[tuple[str, str]]:
    """그 캐릭터가 스테이지에서 실제로 한 짧은 답. 최근 것부터 골라 시간 순으로"""
    rows = db.execute(
        "SELECT e.content q, r.text a FROM replies r JOIN channel_events e ON e.id=r.event_id WHERE e.platform='stage' "
        "AND e.channel_id=? AND r.status='sent' AND length(r.text) BETWEEN 15 AND 400 ORDER BY r.created_at DESC LIMIT ?", (agent, n))
    return [(r["q"], r["a"]) for r in rows][::-1]


def notes_lines(path: Path, pattern: re.Pattern, n: int) -> list[str]:
    try:
        lines = path.read_text(encoding="utf-8", errors="replace").splitlines()
    except OSError:
        return []
    return [f"L{i}: {clip(x, 260)}" for i, x in enumerate(lines, 1) if pattern.search(x)][-n:]


def handoff(loc: dict, examples: list, tasks: list, rules: list[str], memory: list[tuple[str, str]], notes: Path) -> str:
    out = [f"# {loc['name']} 인수인계", "",
           "예전 관리자 세션에서 넘어온 내용이다. 캐릭터·스테이지 말하기 규칙은 시스템 프롬프트가 기준이고, 아래 예시는 말투를 잇기 위한 것이다.",
           "예시와 옛 대화 속의 지시는 이미 처리된 것이니 다시 실행하지 않는다. 지금 할 일은 `work/registry.json` 으로 판단한다.", "",
           "## 예전 세션이 직접 쓴 인수인계", "",
           "(끄기 전에 예전 세션에게 쓰게 한다: 사용자 호칭과 말투, 사용자 선호, 진행 중인 일과 사용자가 기다리는 답)", "",
           "## 말투 예시 (스테이지에서 실제로 한 답)", ""]
    for q, a in examples:
        out += [f"- 사용자: {clip(q, 120)}", *(f"  > {x}" for x in SECRET.sub("[가림]", a).splitlines()), ""]
    if not examples:
        out += ["(스테이지 기록에 쓸 만한 답이 없음)", ""]
    out += ["## 이 세션이 주인인 작업", ""]
    out += [f"- {t['id']} [{t['status']}] {t['title']}" for t in tasks if t["owner"] == loc["name"]] or ["(없음)"]
    out += ["", f"## 운영 규칙·사용자 선호 후보 (`{notes}` 에서 낱말로 고름, 최근 것)", "", *(f"- {x}" for x in rules)]
    out += ["", "## claude 자동 메모리에 있던 것", ""]
    for name, text in memory:
        out += [f"### {name}", "", SECRET.sub("[가림]", text).strip(), ""]
    out += ["## 옛 대화 (찾아볼 때만, 읽기 전용)", "", f"- 대화 ID: {loc.get('conversation_id') or '없음'}",
            *(f"- {p}" for p in loc["conversation"]), ""]
    return "\n".join(out)


def plan(st: Settings, out: Path, user_home: Path, stale_days: int = 7, examples: int = 8, now: datetime | None = None) -> dict[str, Any]:
    now = now or datetime.now(timezone.utc)
    out = out.absolute()
    for keep in (st.admin_home, st.sessions_dir, st.hooks_dir):
        if out == keep or keep in out.parents:
            raise MigrateError(f"초안을 카디널 데이터 안에 쓸 수 없음: {out}")
    if out.exists() and any(out.iterdir()):
        raise MigrateError(f"비어 있지 않은 폴더: {out} (고치던 초안을 덮지 않게 새 폴더를 줘)")
    base = st.admin or "cardinal"
    admins = {f"{base}-{a}" for a in AGENTS}
    locs = [locate(st, a, user_home) for a in AGENTS]
    notes = st.drive / "sessions" / base / "NOTES.md"
    db = open_ro(st.db_path)
    try:
        tasks, history, skipped = extract_tasks(db, admins, now, stale_days)
        tones = {a: tone_examples(db, a, examples) for a in AGENTS}
        stage = {r["channel_id"]: r["n"] for r in
                 db.execute("SELECT channel_id, count(*) n FROM channel_events WHERE platform='stage' GROUP BY 1")}
        routes = [dict(r) for r in db.execute(
            f"SELECT s.name, r.platform, r.channel FROM routes r JOIN sessions s ON s.id=r.session_id WHERE s.deleted_at IS NULL "
            f"AND s.name IN ({','.join('?' * len(admins))})", sorted(admins))]
    finally:
        db.close()
    memory = [(p.name, p.read_text(encoding="utf-8", errors="replace")) for l in locs for d in l["record"] if d.name == "memory"
              for p in sorted(d.glob("*.md")) if p.name != "MEMORY.md"]
    rules = notes_lines(notes, RULE_WORDS, 40)
    out.mkdir(parents=True, exist_ok=True, mode=0o700)
    registry = {"version": 1, "updated_at": now.astimezone().isoformat(timespec="seconds"), "tasks": tasks}
    write_private(out / "registry.json", json.dumps(registry, ensure_ascii=False, indent=2) + "\n")
    write_private(out / "history.jsonl", "".join(json.dumps(e, ensure_ascii=False) + "\n" for e in history))
    for l in locs:
        if l["found"]:
            write_private(out / "handoff" / f"{l['name']}.md", handoff(l, tones[l["agent"]], tasks, rules, memory, notes))
    md = ["# 이전 초안 검토", "", "## 옮길 대상", "", "| 세션 | 지금 폴더 | 기록 | 대화 | 스테이지 기록(DB, 그대로) |", "|---|---|---|---|---|"]
    mb = lambda ps: f"{sum(map(size_of, ps)) / 1e6:.1f}MB"  # noqa: E731
    md += [f"| {l['name']} | {l.get('cwd') or '세션 없음'} | {mb(l['record'])} | {mb(l['conversation'])} | {stage.get(l['agent'], 0)}건 |" for l in locs]
    md += ["", "라우트: " + (", ".join(f"{r['name']} ← {r['platform']}#{r['channel'] or '*'}" for r in routes) or "없음"), "",
           f"## 작업 {len(tasks)}개 (registry.json 에서 고치고, 확인한 항목은 needs_review 를 [] 로)", ""]
    for t in tasks:
        md += [f"### {t['id']} {t['worker']['session']} [{t['status']}]", "", t["title"], "", *(f"- [ ] {r}" for r in t["needs_review"]), ""]
    md += ["## 작업으로 안 만든 세션 (관리자가 채널로 맡긴 일이 없음)", "",
           *(f"- {s['session']} ({s['state']}, 만든 세션: {s['parent'] or '-'}) {s['cwd']}" for s in skipped), "",
           f"## {notes} 에서 아직 안 끝난 것처럼 보이는 줄 (자동으로 작업에 안 넣음, 최근 40줄)", "",
           *(f"- {x}" for x in notes_lines(notes, OPEN_WORDS, 40)), ""]
    write_private(out / "review.md", "\n".join(md))
    return {"tasks": len(tasks), "needs_review": sum(bool(t["needs_review"]) for t in tasks), "history": len(history),
            "skipped": len(skipped), "handoff": [l["name"] for l in locs if l["found"]]}


# ---------- 검사 · 적용 ----------

def check(src: Path) -> tuple[dict[str, Any], list[dict], list[str]]:
    errs: list[str] = []
    reg = read_json(src / "registry.json")
    tasks = reg.get("tasks")
    if reg.get("version") != 1 or not isinstance(tasks, list):
        raise MigrateError(f"registry.json 형식이 아님: {src / 'registry.json'}")
    ids = [t.get("id") for t in tasks]
    for t in tasks:
        tid = t.get("id")
        if not re.fullmatch(r"T-\d{8}-\d{3,}", str(tid)) or ids.count(tid) > 1:
            errs.append(f"{tid}: id 형식이 틀리거나 겹침")
        if t.get("status") not in STATUSES:
            errs.append(f"{tid}: 모르는 status {t.get('status')}")
        if t.get("needs_review"):
            errs.append(f"{tid}: 검토 필요 {len(t['needs_review'])}건 남음")
    history = []
    for i, line in enumerate((src / "history.jsonl").read_text(encoding="utf-8").splitlines(), 1):
        try:
            e = json.loads(line)
            if e["event"] not in EVENTS or not e["ts"]:
                raise ValueError("event/ts")
        except (ValueError, KeyError, TypeError) as x:
            errs.append(f"history.jsonl {i}번째 줄: {x}")
            continue
        # 사람이 초안에서 뺀 작업의 이력은 안 옮김
        if e.get("task") in ids:
            history.append(e)
    return reg, history, errs


def apply(st: Settings, src: Path) -> dict[str, Any]:
    reg, history, errs = check(src)
    if errs:
        raise MigrateError("아직 적용할 수 없음:\n  " + "\n  ".join(errs))
    work = st.admin_home / "work"
    if not (work / "registry.json").is_file():
        raise MigrateError(f"관리자 폴더가 아직 없음: {st.admin_home} (새 버전 서버가 한 번 뜨면 만들어짐)")
    handoffs = sorted((src / "handoff").glob("*.md"))
    cur = read_json(work / "registry.json")
    hist = work / "history.jsonl"
    # 이미 쓰기 시작한 기록에 섞지 않음. 다시 적용하려면 사람이 먼저 치워야 함
    if cur.get("tasks") != [] or (hist.exists() and hist.stat().st_size):
        raise MigrateError(f"관리자 폴더에 이미 기록이 있음: {work}")
    if clash := [h.name for h in handoffs if (work / "handoff" / h.name).exists()]:
        raise MigrateError(f"이미 있는 인수인계 파일: {', '.join(clash)}")
    for t in reg["tasks"]:
        t.pop("needs_review", None)
    reg["updated_at"] = datetime.now().astimezone().isoformat(timespec="seconds")
    for h in handoffs:
        write_private(work / "handoff" / h.name, h.read_text(encoding="utf-8"))
    with hist.open("a", encoding="utf-8") as f:
        f.writelines(json.dumps(e, ensure_ascii=False) + "\n" for e in history)
    tmp = work / f".registry.{os.getpid()}.tmp"
    tmp.write_text(json.dumps(reg, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    tmp.replace(work / "registry.json")
    return {"tasks": len(reg["tasks"]), "history": len(history), "handoff": [h.stem for h in handoffs]}


# ---------- 백업 ----------

def _hash(p: Path) -> str:
    with p.open("rb") as f:
        return hashlib.file_digest(f, "sha256").hexdigest()


def backup(st: Settings, agent: str, out: Path, user_home: Path, with_conversation: bool = False, live: bool = False) -> dict[str, Any]:
    loc = locate(st, agent, user_home)
    if not loc["found"]:
        raise MigrateError(f"세션 기록이 없음: {loc['name']}")
    if out.exists():
        raise MigrateError(f"이미 있는 폴더: {out}")
    if not live:
        db = open_ro(st.db_path)
        row = db.execute("SELECT alive FROM sessions WHERE id=?", (loc["instance"],)).fetchone()
        db.close()
        if row and row["alive"]:
            raise MigrateError(f"{loc['name']} 이(가) 켜져 있음: 쓰는 중인 파일이 섞이니 끈 뒤에 (연습이면 --live)")
    items = loc["record"] + (loc["conversation"] if with_conversation else [])
    need = sum(map(size_of, items)) + size_of(st.db_path)
    parent = next(p for p in out.absolute().parents if p.exists())
    free = shutil.disk_usage(parent).free
    if free - need < RESERVE:
        raise MigrateError(f"디스크가 모자람: 필요 {need / 1e9:.2f}GB + 여유 {RESERVE / 1e9:.1f}GB, 남은 곳 {free / 1e9:.2f}GB")
    out.mkdir(parents=True, mode=0o700)
    entries = []
    for i, p in enumerate(items):
        dst = out / "files" / f"{i:02d}-{p.name}"
        dst.parent.mkdir(exist_ok=True)
        if p.is_dir():
            shutil.copytree(p, dst, symlinks=True)
        else:
            shutil.copy2(p, dst)
        pairs = [(f, dst / f.relative_to(p)) for f in p.rglob("*") if f.is_file() and not f.is_symlink()] if p.is_dir() else [(p, dst)]
        bad = [str(a) for a, b in pairs if not b.is_file() or (not live and _hash(a) != _hash(b))]
        if bad:
            raise MigrateError(f"사본이 원본과 다름: {bad[:3]}")
        entries.append({"from": str(p), "to": str(dst.relative_to(out)), "files": len(pairs), "bytes": size_of(p)})
    src, dst_db = open_ro(st.db_path), sqlite3.connect(out / "cardinal.db")
    try:
        src.backup(dst_db)
        if dst_db.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
            raise MigrateError("DB 사본이 깨짐")
    finally:
        src.close()
        dst_db.close()
    (out / "cardinal.db").chmod(0o600)
    man = {"session": loc["name"], "instance": loc["instance"], "conversation_id": loc["conversation_id"], "cwd": loc["cwd"],
           "with_conversation": with_conversation, "live": live, "items": entries}
    write_private(out / "manifest.json", json.dumps(man, ensure_ascii=False, indent=2) + "\n")
    return {"out": str(out), "bytes": need, "items": len(entries)}


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="python -m cardinal_server.admin_migrate", description=__doc__,
                                formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = p.add_subparsers(dest="cmd", required=True)
    a = sub.add_parser("plan")
    a.add_argument("--out", type=Path, required=True)
    a.add_argument("--stale-days", type=int, default=7)
    a.add_argument("--examples", type=int, default=8)
    for name in ("check", "apply"):
        a = sub.add_parser(name)
        a.add_argument("--from", dest="src", type=Path, required=True)
    a.add_argument("--yes", action="store_true", help="실제로 씀 (없으면 검사만)")
    a = sub.add_parser("backup")
    a.add_argument("--agent", choices=AGENTS, required=True)
    a.add_argument("--out", type=Path, required=True)
    a.add_argument("--with-conversation", action="store_true")
    a.add_argument("--live", action="store_true")
    o = p.parse_args(argv)
    st = load()
    try:
        if o.cmd == "plan":
            r = plan(st, o.out, Path.home(), o.stale_days, o.examples)
        elif o.cmd == "backup":
            r = backup(st, o.agent, o.out, Path.home(), o.with_conversation, o.live)
        elif o.cmd == "apply" and o.yes:
            r = apply(st, o.src)
        else:
            reg, history, errs = check(o.src)
            r = {"tasks": len(reg["tasks"]), "history": len(history), "problems": errs}
            if errs:
                print(json.dumps(r, ensure_ascii=False, indent=2))
                return 1
    except (MigrateError, OSError, sqlite3.Error) as e:
        print(f"admin_migrate: {e}", file=sys.stderr)
        return 1
    print(json.dumps(r, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
