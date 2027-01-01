"""관리자 폴더 준비(admin_home.py)와 관리자 세션 생성 인자 테스트. tmux·모델 없이 임시 폴더에서 돎."""

import asyncio
import dataclasses
import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from cardinal_server import admin_home
from cardinal_server.admin import AdminManager
from cardinal_server.config import REPO_ROOT, load
from cardinal_server.db import DB
from cardinal_server.mcp_server import CardinalMcp

RULES = ("AGENTS.md", "CLAUDE.md", "work/FORMAT.md")


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name) / "cardinal"
        self.home.mkdir()
        # 이 기기·다른 테스트의 카디널 설정을 안 물려받게 (os.environ 자체는 안 바꿈)
        env = {k: v for k, v in os.environ.items() if not k.startswith(("CARDINAL_", "DISCORD_", "SLACK_"))}
        patch = mock.patch.dict(os.environ, {**env, "CARDINAL_HOME": str(self.home)}, clear=True)
        patch.start()
        self.addCleanup(patch.stop)
        self.settings = dataclasses.replace(load(), port=1)
        self.admin = self.settings.admin_home


class ConfigTest(Base):
    def test_default_and_override(self):
        self.assertEqual(self.admin, self.home / "admin")
        with mock.patch.dict(os.environ, CARDINAL_ADMIN_HOME="~/x-admin"):
            self.assertEqual(load().admin_home, Path.home() / "x-admin")
        with mock.patch.dict(os.environ, CARDINAL_ADMIN_HOME=""):
            self.assertEqual(load().admin_home, self.home / "admin")


class SeedTest(Base):
    def seed(self, repo="/repo"):
        admin_home.seed(self.admin, {"admin_home": str(self.admin), "admin_sessions": "c-claude · c-agy · c-codex",
                                     "admin_example": "c-claude", "repo": repo, "home": str(self.home)})

    def test_creates_everything_with_values_filled(self):
        self.seed()
        for rel in RULES:
            text = (self.admin / rel).read_text(encoding="utf-8")
            self.assertTrue(text)
            self.assertNotIn("{{", text)
        agents = (self.admin / "AGENTS.md").read_text(encoding="utf-8")
        self.assertIn(str(self.admin), agents)
        self.assertIn("c-codex", agents)
        self.assertIn("\n@AGENTS.md\n", (self.admin / "CLAUDE.md").read_text(encoding="utf-8"))
        reg = json.loads((self.admin / "work" / "registry.json").read_text(encoding="utf-8"))
        self.assertEqual((reg["version"], reg["tasks"]), (1, []))
        self.assertTrue(reg["updated_at"])
        self.assertEqual((self.admin / "work" / "history.jsonl").read_bytes(), b"")

    def test_second_run_writes_nothing(self):
        self.seed()
        before = {p: (p.stat().st_mtime_ns, p.stat().st_ino) for p in self.admin.rglob("*")}
        self.seed()
        self.assertEqual(before, {p: (p.stat().st_mtime_ns, p.stat().st_ino) for p in self.admin.rglob("*")})

    def test_updates_untouched_but_keeps_user_edits(self):
        self.seed()
        fmt = self.admin / "work" / "FORMAT.md"
        fmt.write_text("내 형식", encoding="utf-8")
        self.seed(repo="/moved")
        self.assertIn("/moved", (self.admin / "AGENTS.md").read_text(encoding="utf-8"))
        self.assertEqual(fmt.read_text(encoding="utf-8"), "내 형식")
        # 한 번 갱신된 뒤에도 계속 따라감
        self.seed(repo="/again")
        self.assertIn("/again", (self.admin / "AGENTS.md").read_text(encoding="utf-8"))
        self.assertEqual(fmt.read_text(encoding="utf-8"), "내 형식")

    def test_preexisting_or_unknown_files_are_user_files(self):
        self.admin.mkdir()
        (self.admin / "AGENTS.md").write_text("먼저 있던 규칙", encoding="utf-8")
        self.seed()
        self.assertEqual((self.admin / "AGENTS.md").read_text(encoding="utf-8"), "먼저 있던 규칙")
        # 표시 파일이 깨지면 무엇이 원본인지 모르니 안 덮음
        (self.admin / admin_home.MANIFEST).write_text("깨짐", encoding="utf-8")
        (self.admin / "CLAUDE.md").write_text("내 것", encoding="utf-8")
        self.seed()
        self.assertEqual((self.admin / "CLAUDE.md").read_text(encoding="utf-8"), "내 것")

    def test_symlinked_rule_is_left_alone(self):
        self.admin.mkdir()
        target = self.home / "my-rules.md"
        target.write_text("링크 규칙", encoding="utf-8")
        (self.admin / "AGENTS.md").symlink_to(target)
        self.seed()
        self.assertTrue((self.admin / "AGENTS.md").is_symlink())
        self.assertEqual(target.read_text(encoding="utf-8"), "링크 규칙")

    def test_records_are_never_rewritten(self):
        self.seed()
        reg, hist = self.admin / "work" / "registry.json", self.admin / "work" / "history.jsonl"
        reg.write_text("깨진 json 이어도", encoding="utf-8")
        hist.write_text('{"task":"T-1"}\n', encoding="utf-8")
        self.seed(repo="/moved")
        self.assertEqual(reg.read_text(encoding="utf-8"), "깨진 json 이어도")
        self.assertEqual(hist.read_text(encoding="utf-8"), '{"task":"T-1"}\n')


class CreateTest(Base):
    def manager(self):
        cli = mock.Mock(new=mock.AsyncMock(), run=mock.AsyncMock())
        drive = mock.Mock(root=self.home / "drive")
        return AdminManager(self.settings, DB(self.settings.db_path), cli, mock.Mock(sync=mock.AsyncMock()), drive), cli

    def test_new_sessions_start_in_admin_home(self):
        mgr, cli = self.manager()
        for agent in ("claude", "agy", "codex"):
            cli.new.reset_mock()
            # 세션을 띄우는 순간엔 규칙 파일이 이미 있어야 함
            cli.new.side_effect = lambda *a, **k: self.assertTrue((self.admin / "AGENTS.md").is_file())
            asyncio.run(mgr._ensure_session(agent))
            kw = cli.new.call_args.kwargs
            self.assertEqual(kw["cwd"], str(self.admin))
            want = [f"--add-dir={self.home / 'drive'}", f"--add-dir={self.home}"]
            # codex 의 --add-dir 은 쓰기 허용이라 저장소를 안 줌
            self.assertEqual(kw["claude_args"], want if agent == "codex" else [*want, f"--add-dir={REPO_ROOT}"])
        cli.run.assert_not_called()

    def test_existing_session_is_revived_with_its_own_cwd(self):
        mgr, cli = self.manager()
        meta = self.settings.sessions_dir / "cardinal-claude" / "meta.json"
        meta.parent.mkdir(parents=True)
        before = json.dumps({"name": "cardinal-claude", "cwd": "/old", "admin": True})
        meta.write_text(before)
        with mock.patch.object(mgr.db, "session_by_name", side_effect=[None, {"alive": 1}]):
            asyncio.run(mgr._ensure_session("claude"))
        self.assertEqual(cli.run.call_args.args, ("revive", "cardinal-claude"))
        cli.new.assert_not_called()
        self.assertEqual(meta.read_text(), before)

    def test_unusable_home_skips_creation(self):
        self.admin.write_text("폴더가 아님")
        mgr, cli = self.manager()
        self.assertIsNone(asyncio.run(mgr._ensure_session("claude")))
        cli.new.assert_not_called()

    def test_workers_of_admin_default_to_repo(self):
        m = CardinalMcp.__new__(CardinalMcp)
        m.settings = self.settings
        admin = {"name": "cardinal-claude", "role": "master", "backend": "tmux", "admin": True, "cwd": str(self.admin)}
        self.assertEqual(m._work_cwd(admin), str(REPO_ROOT))
        self.assertEqual(m._work_cwd({"name": "m", "role": "master", "backend": "tmux", "cwd": "/w"}), "/w")


if __name__ == "__main__":
    unittest.main()
