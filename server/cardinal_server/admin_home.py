"""관리자 세션들의 고정 작업 폴더(settings.admin_home, 기본 ~/.cardinal/admin) 준비.

규칙 파일 원본은 admin_profile/*.tmpl. 이름에 .tmpl 을 붙여 둔 건, 저장소에서 일하는 세션이 그 폴더를 읽다가
CLAUDE.md/AGENTS.md 를 자기 규칙으로 받아들이지 않게 하려는 것.

갱신: 서버가 마지막으로 쓴 내용의 해시를 .profile.json 에 적어 두고, 파일이 그 내용 그대로일 때만 새 원본으로 바꿈.
사용자가 고친 파일은 안 건드림. 작업 기록(work/registry.json, work/history.jsonl)은 없을 때만 만들고 그 뒤로는 안 씀.
"""

from __future__ import annotations

import hashlib
import json
import logging
import os
from datetime import datetime
from pathlib import Path

log = logging.getLogger("cardinal.admin")

PROFILE_DIR = Path(__file__).resolve().parent / "admin_profile"
MANIFEST = ".profile.json"


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _replace(p: Path, data: bytes) -> None:
    p.parent.mkdir(parents=True, exist_ok=True)
    tmp = p.with_name(f".{p.name}.{os.getpid()}.tmp")
    tmp.write_bytes(data)
    tmp.replace(p)


def _create(p: Path, text: str) -> None:
    """없을 때만 만듦 (있으면 내용이 무엇이든 그대로)"""
    p.parent.mkdir(parents=True, exist_ok=True)
    try:
        with p.open("x", encoding="utf-8") as f:
            f.write(text)
    except FileExistsError:
        pass


def _manifest(p: Path) -> dict[str, str]:
    try:
        files = json.loads(p.read_text(encoding="utf-8"))["files"]
        return dict(files) if isinstance(files, dict) else {}
    except (OSError, ValueError, KeyError, TypeError):
        return {}  # 없거나 깨졌으면 지금 있는 파일을 다 사용자가 고친 걸로 봄


def render_profile(values: dict[str, str]) -> dict[str, bytes]:
    """규칙 파일 상대 경로 → 값을 채운 내용"""
    out = {}
    for src in sorted(PROFILE_DIR.rglob("*.tmpl")):
        text = src.read_text(encoding="utf-8")
        for k, v in values.items():
            text = text.replace("{{" + k + "}}", v)
        out[src.relative_to(PROFILE_DIR).as_posix().removesuffix(".tmpl")] = text.encode()
    return out


def seed(admin_home: Path, values: dict[str, str]) -> None:
    """폴더·규칙 파일·빈 기록을 준비. 여러 번 불러도 됨"""
    admin_home.mkdir(parents=True, exist_ok=True)
    known = _manifest(admin_home / MANIFEST)
    written = dict(known)
    for rel, data in render_profile(values).items():
        p = admin_home / rel
        # 링크는 사용자가 걸어 둔 것이라 대상이 없어도 그대로 둠
        if p.is_symlink():
            continue
        if p.exists():
            cur = _sha(p.read_bytes())
            if cur != _sha(data):
                if cur != known.get(rel):
                    log.info("관리자 규칙 파일 %s: 사용자가 고친 것이라 그대로 둠 (원본은 %s)", p, PROFILE_DIR / f"{rel}.tmpl")
                    continue
                _replace(p, data)
                log.info("관리자 규칙 파일 갱신: %s", p)
        else:
            _replace(p, data)
        written[rel] = _sha(data)
    if written != known:
        _replace(admin_home / MANIFEST, (json.dumps({"version": 1, "files": written}, indent=2) + "\n").encode())

    empty = {"version": 1, "updated_at": datetime.now().astimezone().isoformat(timespec="seconds"), "tasks": []}
    _create(admin_home / "work" / "registry.json", json.dumps(empty, ensure_ascii=False, indent=2) + "\n")
    _create(admin_home / "work" / "history.jsonl", "")
