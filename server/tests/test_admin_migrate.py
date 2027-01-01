"""관리자 이전 도구(admin_migrate.py) 테스트. 가짜 카디널 홈·가짜 사용자 홈·임시 git 저장소만 씀."""

import dataclasses
import hashlib
import json
import os
import subprocess
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from unittest import mock

from cardinal_server import admin_home, admin_migrate as mig
from cardinal_server.config import load
from cardinal_server.db import DB

NOW = datetime(2027, 1, 2, tzinfo=timezone.utc)
SECRET = "xoxb-1234567890-abcdefghij"


def snapshot(root: Path) -> dict[str, str]:
    return {str(p.relative_to(root)): hashlib.sha256(p.read_bytes()).hexdigest() for p in root.rglob("*")
            if p.is_file() and not p.name.endswith(("-shm", "-wal"))}


class MigrateTest(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.tmp = Path(t.name)
        self.user = self.tmp / "user"
        self.home = self.user / ".cardinal"
        self.home.mkdir(parents=True)
        env = {k: v for k, v in os.environ.items() if not k.startswith(("CARDINAL_", "DISCORD_", "SLACK_", "GIT_"))}
        p = mock.patch.dict(os.environ, {**env, "CARDINAL_HOME": str(self.home)}, clear=True)
        p.start()
        self.addCleanup(p.stop)
        self.st = dataclasses.replace(load(), port=1)
        self.db = DB(self.st.db_path)
        self.addCleanup(self.db.conn.close)
        self.out = self.tmp / "draft"
        self.conv = {
            "claude": self.user / ".claude/projects/-old/c-1.jsonl",
            "agy": self.user / ".gemini/antigravity-cli/brain/a-1/log.jsonl",
            "codex": self.user / ".codex/sessions/2026/rollout-x-1.jsonl",
        }
        for a, f in self.conv.items():
            f.parent.mkdir(parents=True)
            f.write_text(f"{a} 대화\n")
            self.session(f"cardinal-{a}", agent=a, role="master", sid={"claude": "c-1", "agy": "a-1", "codex": "x-1"}[a], transcript=f)
        (self.conv["claude"].parent / "memory").mkdir()
        (self.conv["claude"].parent / "memory" / "rule.md").write_text("업스케일은 2배")
        convs = self.user / ".gemini/antigravity-cli/conversations"
        convs.mkdir()
        (convs / "a-1.db").write_text("agy db")
        notes = self.st.drive / "sessions" / "cardinal" / "NOTES.md"
        notes.parent.mkdir(parents=True)
        notes.write_text(f"# 노트\n- 사용자 지시: 파일 삭제 금지\n- 렌더 승인 대기 token={SECRET}\n")

    def session(self, name, *, agent="claude", role="worker", alive=True, state="idle", cwd="/nowhere", sid="s", transcript=None,
                created="2026-12-20T00:00:00.000Z"):
        iid = f"i-{name}"
        meta = {"name": name, "instanceId": iid, "tmux": name, "role": role, "agent": agent, "cwd": cwd, "claudeSessionId": "옛ID",
                "claudeArgs": [], "createdAt": created}
        st = {"state": state, "at": created, "claudeSessionId": sid, "transcriptPath": str(transcript) if transcript else None}
        for p, d in ((self.st.sessions_dir / name / "meta.json", meta), (self.st.hooks_dir / iid / "state.json", st)):
            p.parent.mkdir(parents=True)
            p.write_text(json.dumps(d))
        self.db.upsert_session(meta, st, alive)

    def msg(self, mid, at, frm, to, kind, text, reply_to=None):
        self.db.exec("INSERT INTO bus_messages (id,at,from_id,from_name,to_names,broadcast,kind,text,reply_to,thread,depth) "
                     "VALUES (?,?,?,?,?,0,?,?,?,?,0)", (mid, at, f"i-{frm}", frm, json.dumps([to]), kind, text, reply_to, reply_to or mid))

    def stage(self, eid, channel, q, a):
        self.db.exec("INSERT INTO channel_events (id,platform,channel_id,channel_name,author,content,attachments,received_at) "
                     "VALUES (?,'stage',?,?,'{}',?,'[]','2026-12-30T00:00:00Z')", (eid, channel, channel, q))
        self.db.exec("INSERT INTO replies (event_id,source,text,files,status,external_ids,created_at) "
                     "VALUES (?,'tool',?,'[]','sent','[]','2026-12-30T00:00:01Z')", (eid, a))

    def plan(self, **kw):
        return mig.plan(self.st, self.out, self.user, now=NOW, **kw)

    def tasks(self):
        return {t["worker"]["session"]: t for t in json.loads((self.out / "registry.json").read_text())["tasks"]}

    def test_statuses_are_guesses_marked_for_review(self):
        self.stage("evt_1", "claude", "방 만들어 줘", "[emo:03] 네, 바로 시작할게요! 조금만 기다려 주세요.")
        self.session("DONE-W")
        self.msg("m1", "2027-01-01T00:00:00.000Z", "cardinal-claude", "DONE-W", "task", f"방 만들기 (evt_1) 토큰: {SECRET}")
        self.msg("m2", "2027-01-01T01:00:00.000Z", "DONE-W", "cardinal-claude", "result", "다 만들었음", "m1")
        self.session("OPEN-W", alive=False, state="ended")
        self.msg("m3", "2026-12-21T00:00:00.000Z", "cardinal-agy", "OPEN-W", "task", "렌더")
        self.session("SUB-W")
        self.msg("m4", "2027-01-01T00:00:00.000Z", "MM", "SUB-W", "task", "다른 마스터가 시킨 일")
        self.session("REUSED", created="2026-12-31T00:00:00.000Z")
        self.msg("m5", "2026-12-25T00:00:00.000Z", "cardinal-agy", "REUSED", "task", "같은 이름의 예전 세션 일")
        r = self.plan()
        t = self.tasks()
        self.assertEqual(set(t), {"DONE-W", "OPEN-W"})
        self.assertEqual((t["DONE-W"]["status"], t["DONE-W"]["owner"], t["DONE-W"]["source"]["channel"]), ("review", "cardinal-claude", "stage"))
        self.assertEqual(t["DONE-W"]["summary"], "다 만들었음")
        self.assertEqual(t["OPEN-W"]["status"], "in_progress")
        why = " ".join(t["OPEN-W"]["needs_review"])
        for w in ("m3", "꺼져", "12일", "source"):
            self.assertIn(w, why)
        # 추정만으로 끝난 일이라고 적지 않음
        self.assertTrue(all(x["needs_review"] and x["status"] != "done" for x in t.values()))
        self.assertEqual((r["tasks"], r["needs_review"], r["skipped"]), (2, 2, 2))
        self.assertIn("SUB-W", (self.out / "review.md").read_text())

    def test_worktree_branch_and_commits(self):
        repo, wt = self.tmp / "repo", self.tmp / "wt"
        g = lambda d, *a: subprocess.run(["git", "-C", str(d), "-c", "user.name=t", "-c", "user.email=t@t", *a], check=True, capture_output=True)  # noqa: E731
        repo.mkdir()
        g(repo, "init", "-b", "main")
        g(repo, "commit", "--allow-empty", "-m", "a")
        g(repo, "worktree", "add", "-b", "feat", str(wt))
        g(wt, "commit", "--allow-empty", "-m", "b")
        for n, cwd in (("WT", wt), ("SHARED", repo)):
            self.session(n, cwd=str(cwd))
            self.msg(f"m-{n}", "2027-01-01T00:00:00.000Z", "cardinal-claude", n, "task", "일")
        self.plan()
        t = self.tasks()
        self.assertEqual((t["WT"]["worker"]["branch"], len(t["WT"]["commits"]), t["WT"]["category"]), ("feat", 1, "repo"))
        self.assertIn("안 합친 커밋 1개", " ".join(t["WT"]["needs_review"]))
        self.assertEqual((t["SHARED"]["worker"]["branch"], t["SHARED"]["commits"]), (None, []))

    def test_handoff_keeps_each_character_and_hides_secrets(self):
        self.stage("evt_1", "claude", "안녕", "[emo:03] 선생님, 안녕하세요! 아로나예요.")
        self.stage("evt_2", "agy", "안녕", "[emo:07] 선생님. 프라나, 대기 중이었습니다.")
        self.session("W")
        self.msg("m1", "2027-01-01T00:00:00.000Z", "cardinal-claude", "W", "task", f"키 {SECRET}")
        self.plan()
        claude, agy = ((self.out / "handoff" / f"cardinal-{a}.md").read_text() for a in ("claude", "agy"))
        self.assertIn("[emo:03] 선생님, 안녕하세요! 아로나예요.", claude)
        self.assertNotIn("프라나", claude)
        self.assertIn("프라나", agy)
        self.assertNotIn("아로나", agy)
        for text in (claude, agy):
            self.assertIn("파일 삭제 금지", text)
            self.assertIn("업스케일은 2배", text)
        self.assertIn("T-20270101-001", claude)
        self.assertIn("c-1", claude)  # meta 의 옛 ID 가 아니라 훅 상태의 지금 대화
        for p in self.out.rglob("*"):
            if p.is_file():
                self.assertNotIn(SECRET, p.read_text(), p)
                self.assertEqual(p.stat().st_mode & 0o077, 0, p)

    def test_plan_changes_nothing_and_never_overwrites_a_draft(self):
        self.session("W")
        self.msg("m1", "2027-01-01T00:00:00.000Z", "cardinal-claude", "W", "task", "일")
        before = snapshot(self.user)
        self.plan()
        self.assertEqual(snapshot(self.user), before)
        with self.assertRaises(mig.MigrateError):
            self.plan()
        with self.assertRaises(mig.MigrateError):
            mig.plan(self.st, self.st.admin_home / "x", self.user)
        self.assertFalse(self.st.admin_home.exists())

    def test_apply_needs_review_done_and_empty_records(self):
        self.session("W")
        self.session("DROP")
        for n in ("W", "DROP"):
            self.msg(f"m-{n}", "2027-01-01T00:00:00.000Z", "cardinal-claude", n, "task", "일")
        self.plan()
        reg_p, work = self.out / "registry.json", self.st.admin_home / "work"
        with self.assertRaisesRegex(mig.MigrateError, "검토 필요"):
            mig.apply(self.st, self.out)
        reg = json.loads(reg_p.read_text())
        reg["tasks"] = [{**t, "needs_review": []} for t in reg["tasks"] if t["worker"]["session"] == "W"]
        reg_p.write_text(json.dumps(reg))
        with self.assertRaisesRegex(mig.MigrateError, "아직 없음"):
            mig.apply(self.st, self.out)
        admin_home.seed(self.st.admin_home, {})
        r = mig.apply(self.st, self.out)
        self.assertEqual((r["tasks"], r["history"]), (1, 2))
        saved = json.loads((work / "registry.json").read_text())
        self.assertNotIn("needs_review", saved["tasks"][0])
        self.assertEqual({json.loads(x)["task"] for x in (work / "history.jsonl").read_text().splitlines()}, {saved["tasks"][0]["id"]})
        self.assertTrue((work / "handoff" / "cardinal-claude.md").is_file())
        before = snapshot(work)
        with self.assertRaisesRegex(mig.MigrateError, "이미 기록이 있음"):
            mig.apply(self.st, self.out)
        self.assertEqual(snapshot(work), before)

    def test_backup(self):
        dst = self.tmp / "bak"
        with self.assertRaisesRegex(mig.MigrateError, "켜져 있음"):
            mig.backup(self.st, "agy", dst, self.user)
        self.db.exec("UPDATE sessions SET alive=0")
        with mock.patch.object(mig.shutil, "disk_usage", return_value=mock.Mock(free=mig.RESERVE)):
            with self.assertRaisesRegex(mig.MigrateError, "모자람"):
                mig.backup(self.st, "agy", dst, self.user)
        self.assertFalse(dst.exists())
        before = snapshot(self.user)
        mig.backup(self.st, "agy", dst, self.user, with_conversation=True)
        self.assertEqual(snapshot(self.user), before)
        man = json.loads((dst / "manifest.json").read_text())
        self.assertEqual([Path(i["from"]).name for i in man["items"]], ["cardinal-agy", "i-cardinal-agy", "a-1", "a-1.db"])
        for i in man["items"]:
            a, b = Path(i["from"]), dst / i["to"]
            self.assertEqual(snapshot(a) if a.is_dir() else a.read_bytes(), snapshot(b) if b.is_dir() else b.read_bytes())
        c = mig.open_ro(dst / "cardinal.db")
        self.assertEqual(c.execute("SELECT count(*) FROM sessions").fetchone()[0], 3)
        c.close()
        mig.backup(self.st, "claude", self.tmp / "bak2", self.user)
        names = [Path(i["from"]).name for i in json.loads((self.tmp / "bak2" / "manifest.json").read_text())["items"]]
        self.assertEqual(names, ["cardinal-claude", "i-cardinal-claude", "memory"])


if __name__ == "__main__":
    unittest.main()
