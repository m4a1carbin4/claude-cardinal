"""관리자 세션의 스테이지 캐릭터(이름·말하기 규칙·표정 코드)가 안 바뀌는지 확인.

CLI(dist)를 가짜 tmux 로 돌려 세 에이전트에 실제로 넘어가는 프롬프트를 뽑고 fixtures/admin_stage_*.txt 와 비교.
기준 파일은 관리자 폴더를 넣기 전(728add7)의 프롬프트에서 뽑은 것. 말투를 일부러 바꿀 때만 같이 고침.
스테이지 주소는 비교에서 뺌 (<STAGE>).
"""

import json
import os
import re
import shlex
import shutil
import subprocess
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

from cardinal_server.admin_home import render_profile
from cardinal_server.config import REPO_ROOT
from cardinal_server.sdk import ADMIN_PROMPT

AGENTS = {"claude": "아로나", "agy": "프라나", "codex": "코덱스"}
FIXTURES = Path(__file__).resolve().parent / "fixtures"
FAKE_TMUX = """#!/bin/sh
case "$*" in *new-session*) for a; do :; done; printf '%s' "$a" > "$FAKE_TMUX_LOG"; exit 0;; esac
exit 1
"""


def stage_part(prompt: str) -> str:
    part = prompt[prompt.index("스테이지: `[cardinal:event"):]
    return re.sub(r"(?:https?://[^\s()]+|\{url\}[^\s()]*)", "<STAGE>", part).strip() + "\n"


def launched_prompt(root: Path, agent: str, cwd: Path | None) -> str:
    """root/dist/cli.js 로 관리자 세션을 만들 때 에이전트에 넘어가는 카디널 안내. cwd 가 없으면 임시 관리자 폴더"""
    with tempfile.TemporaryDirectory() as t:
        tmp = Path(t)
        home = tmp / ".cardinal"
        (home / "admin").mkdir(parents=True)
        (tmp / "bin").mkdir()
        tmux = tmp / "bin" / "tmux"
        tmux.write_text(FAKE_TMUX)
        tmux.chmod(0o755)
        log = tmp / "command"
        # 환경을 비워서 이 기기의 카디널 서버·설정에 안 붙게. HOME 도 임시라 agy 플러그인 파일도 여기 생김
        env = {"HOME": t, "PATH": f"{tmp / 'bin'}:{os.environ['PATH']}", "CARDINAL_HOME": str(home), "FAKE_TMUX_LOG": str(log)}
        subprocess.run(["node", str(root / "dist" / "cli.js"), "new", f"cardinal-{agent}", "--agent", agent, "--admin",
                        "--admin-base", "cardinal", "--cwd", str(cwd or home / "admin"), "--json"],
                       env=env, cwd=t, check=True, capture_output=True, timeout=30)
        if agent == "agy":
            return next(home.glob("hooks/*/agy-prompt.md")).read_text(encoding="utf-8")
        argv = shlex.split(log.read_text(encoding="utf-8"))
        if agent == "claude":
            return argv[argv.index("--append-system-prompt") + 1]
        key = "developer_instructions="
        return json.loads(next(a for a in argv if a.startswith(key)).removeprefix(key))


def dist_problem() -> str | None:
    cli = REPO_ROOT / "dist" / "session.js"
    if not shutil.which("node"):
        return "node 없음"
    if not cli.is_file() or cli.stat().st_mtime < (REPO_ROOT / "src" / "session.ts").stat().st_mtime:
        return "dist 가 없거나 src 보다 오래됨 (pnpm build 먼저)"
    return None


class CharacterTest(unittest.TestCase):
    def test_tmux_admins_keep_their_character(self):
        if why := dist_problem():
            self.skipTest(why)
        cases = [(a, cwd) for a in AGENTS for cwd in (None, REPO_ROOT)]  # 새 관리자 폴더, 예전 세션의 저장소 폴더
        with ThreadPoolExecutor(3) as ex:
            prompts = list(ex.map(lambda c: launched_prompt(REPO_ROOT, *c), cases))
        for (agent, cwd), prompt in zip(cases, prompts):
            with self.subTest(agent=agent, cwd=cwd or "admin"):
                self.assertEqual(stage_part(prompt), (FIXTURES / f"admin_stage_{agent}.txt").read_text(encoding="utf-8"))
                self.assertIn(AGENTS[agent], prompt)
                for other, name in AGENTS.items():
                    if other != agent:
                        self.assertNotIn(name, prompt)

    def test_sdk_admin_keeps_its_character(self):
        self.assertEqual(stage_part(ADMIN_PROMPT), (FIXTURES / "admin_stage_sdk.txt").read_text(encoding="utf-8"))

    def test_fixtures_have_the_rules(self):
        for f in ("claude", "agy", "codex", "sdk"):
            text = (FIXTURES / f"admin_stage_{f}.txt").read_text(encoding="utf-8")
            for want in ("짧게(몇 문장), 말하듯, 마크다운·표·코드블록 없이", "[emo:NN]", "00 기본 미소", "99 차분히 눈 감음", "긴 결과(코드, 표, 로그)는 드라이브"):
                self.assertIn(want, text)

    def test_shared_rule_files_have_no_character(self):
        # 셋이 같이 읽는 파일이라 누구의 캐릭터도 넣지 않음
        for rel, data in render_profile({}).items():
            text = data.decode()
            for word in (*AGENTS.values(), "[emo:"):
                self.assertNotIn(word, text, rel)
        self.assertIn("시스템 프롬프트", render_profile({})["AGENTS.md"].decode())


if __name__ == "__main__":
    unittest.main()
