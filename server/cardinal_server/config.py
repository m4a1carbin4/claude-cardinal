"""환경변수 → 설정. CLI(TS)랑 같은 이름 씀."""

import os
import re
from dataclasses import dataclass
from pathlib import Path

# server/cardinal_server/config.py → 저장소 루트
REPO_ROOT = Path(__file__).resolve().parents[2]


@dataclass(frozen=True)
class Settings:
    home: Path  # CARDINAL_HOME, CLI랑 공유
    cli: Path  # cardinal CLI 경로
    db_path: Path
    inbox: Path  # 채널 이벤트 첨부파일 받아두는 곳
    host: str
    port: int
    token: str | None  # 있으면 HTTP/WS 전부 인증
    discord_token: str | None
    slack_bot_token: str | None  # xoxb-, API 호출
    slack_app_token: str | None  # xapp-, Socket Mode 접속
    sdk: bool  # CARDINAL_SDK=1 (cardinal-server --sdk): 서버 안 Claude Agent SDK 세션 사용 + 새 세션 기본 백엔드
    workspace: Path  # 작업 폴더를 안 주면 쓰는 고정 워크스페이스 (CLI 와 같은 곳)
    drive: Path  # 웹드라이브 (사람·세션이 같이 쓰는 파일 공간, drive.py)
    drive_max_upload: int  # 웹에서 올리는 파일 하나 한도 (바이트)
    admin: str | None  # 관리자 세션 기본 이름 (CARDINAL_ADMIN, 기본 cardinal). None = 끔
    admin_home: Path  # tmux 관리자 세션들의 고정 작업 폴더: 규칙 파일·작업 기록 (CARDINAL_ADMIN_HOME, 기본 <home>/admin, admin_home.py)
    admin_backend: str  # 관리자 세션 백엔드 (CARDINAL_ADMIN_BACKEND, 기본 tmux = claude+agy+codex 다중화, sdk = 기존 단일 SDK)
    ide_host: str | None  # 웹 UI 의 'VS Code 로 열기'가 SSH 원격으로 열 때 대상 (CARDINAL_IDE_HOST, 예 user@my-mac). None = 이 기기에서 열기
    stage_assets: Path  # 스테이지 페이지(/) 캐릭터·배경 파일 (CARDINAL_STAGE_ASSETS). 저장소엔 안 넣음
    stage_uploads: str  # 스테이지 채널로 주고받은 파일을 두는 드라이브 폴더 (CARDINAL_STAGE_UPLOADS). 아래 in/·out/<채널>/<날짜>/
    stage_max_file: int  # 스테이지에서 사람이 붙이는 파일 하나 한도 (바이트, CARDINAL_STAGE_MAX_FILE_MB)
    # 스테이지 음성 (ZONOS3-Mini, docs/stage.md "목소리")
    stage_tts_url: str  # 호스트 엔진 zonos3-server 주소 (CARDINAL_STAGE_TTS_URL, 기본 http://127.0.0.1:1919, 빈 값 = 끔)
    stage_tts_cmd: str | None  # 있으면 카디널이 이 명령으로 zonos3-server 를 띄우고 끔 (CARDINAL_STAGE_TTS_CMD)
    stage_tts_cwd: Path | None  # 위 명령의 작업 폴더 (CARDINAL_STAGE_TTS_CWD)
    stage_tts_engine: Path  # 기기 엔진 파일 engine.js·worker.js·codec-worker.js (CARDINAL_STAGE_TTS_ENGINE)
    stage_tts_models: Path  # 기기 엔진 모델 조각 (HF Zyphra/ZONOS3-Mini 의 web/, CARDINAL_STAGE_TTS_MODELS)
    stage_tts_voices: Path  # 저장한 목소리 (CARDINAL_STAGE_TTS_VOICES)

    @property
    def sessions_dir(self) -> Path:
        return self.home / "sessions"

    @property
    def stage_files(self) -> Path:
        """예전에 세션이 스테이지로 보낸 첨부. 읽기만 하고 새로 쓰지 않음 (지금은 stage_uploads)"""
        return self.home / "outbox" / "stage"

    @property
    def hooks_dir(self) -> Path:
        return self.home / "hooks"

    @property
    def url(self) -> str:
        host = "127.0.0.1" if self.host in ("0.0.0.0", "::") else self.host
        return f"http://{host}:{self.port}"


def _admin_name(v: str) -> str | None:
    v = v.strip()
    return None if v.lower() in ("", "0", "false", "off") else v


IDE_HOST_RE = re.compile(r"^[A-Za-z0-9._@:\[\]-]{1,128}$")


def _admin_backend(v: str) -> str:
    v = v.strip().lower()
    return "sdk" if v == "sdk" else "tmux"


def _ide_host(v: str) -> str | None:
    # URL 에 그대로 들어가니 호스트/별칭에 쓰는 글자만 (그 밖이면 안 쓰는 걸로)
    v = v.strip()
    return v if IDE_HOST_RE.match(v) else None


def load() -> Settings:
    home = Path(os.environ.get("CARDINAL_HOME", Path.home() / ".cardinal")).expanduser()
    return Settings(
        home=home,
        cli=Path(os.environ.get("CARDINAL_CLI", REPO_ROOT / "bin" / "cardinal")),
        db_path=Path(os.environ.get("CARDINAL_DB", home / "cardinal.db")),
        inbox=home / "inbox",
        host=os.environ.get("CARDINAL_HOST", "127.0.0.1"),
        port=int(os.environ.get("CARDINAL_PORT", "7878")),
        token=os.environ.get("CARDINAL_TOKEN") or None,
        discord_token=os.environ.get("DISCORD_TOKEN") or None,
        slack_bot_token=os.environ.get("SLACK_BOT_TOKEN") or None,
        slack_app_token=os.environ.get("SLACK_APP_TOKEN") or None,
        sdk=os.environ.get("CARDINAL_SDK", "") not in ("", "0", "false"),
        workspace=Path(os.environ.get("CARDINAL_WORKSPACE", home / "workspace")).expanduser(),
        drive=Path(os.environ.get("CARDINAL_DRIVE", home / "drive")).expanduser(),
        drive_max_upload=int(os.environ.get("CARDINAL_DRIVE_MAX_MB", "1024")) * 1024 * 1024,
        admin=_admin_name(os.environ.get("CARDINAL_ADMIN", "cardinal")),
        admin_home=Path(os.environ.get("CARDINAL_ADMIN_HOME") or home / "admin").expanduser().absolute(),
        admin_backend=_admin_backend(os.environ.get("CARDINAL_ADMIN_BACKEND", "tmux")),
        ide_host=_ide_host(os.environ.get("CARDINAL_IDE_HOST", "")),
        stage_assets=Path(os.environ.get("CARDINAL_STAGE_ASSETS", home / "stage-assets")).expanduser(),
        stage_uploads=os.environ.get("CARDINAL_STAGE_UPLOADS", "").strip() or "/stage-uploads",
        stage_max_file=int(os.environ.get("CARDINAL_STAGE_MAX_FILE_MB", "10")) * 1024 * 1024,
        stage_tts_url=os.environ.get("CARDINAL_STAGE_TTS_URL", "http://127.0.0.1:1919").strip().rstrip("/"),
        stage_tts_cmd=os.environ.get("CARDINAL_STAGE_TTS_CMD") or None,
        stage_tts_cwd=Path(os.environ["CARDINAL_STAGE_TTS_CWD"]).expanduser() if os.environ.get("CARDINAL_STAGE_TTS_CWD") else None,
        stage_tts_engine=Path(os.environ.get("CARDINAL_STAGE_TTS_ENGINE", home / "stage-tts" / "engine")).expanduser(),
        stage_tts_models=Path(os.environ.get("CARDINAL_STAGE_TTS_MODELS", home / "stage-tts" / "models")).expanduser(),
        stage_tts_voices=Path(os.environ.get("CARDINAL_STAGE_TTS_VOICES", home / "stage-tts" / "voices")).expanduser(),
    )
