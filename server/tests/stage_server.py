"""브라우저 E2E(web/tests/stage-channel.browser.mjs)용 격리 서버. 임시 홈·임의 포트에서 진짜 앱을 띄우되
세션은 가짜 행(e2e-claude, e2e-worker)이고 전달은 기록만 함 → tmux·모델·외부 채널을 안 건드림.
첫 줄로 {"url","home"} 을 찍음. 종료는 SIGTERM"""

import dataclasses
import json
import os
import socket
import sys
import tempfile

# 이 기기의 카디널 설정(홈·드라이브·목소리·토큰)을 하나도 안 물려받게
KEEP = ("CARDINAL_WEB_DIST", "CARDINAL_STAGE_ASSETS")
for k in list(os.environ):
    if k.startswith(("CARDINAL_", "DISCORD_", "SLACK_")) and k not in KEEP:
        del os.environ[k]
TMP = tempfile.TemporaryDirectory(prefix="cardinal-stage-e2e-")
os.environ.update(CARDINAL_HOME=TMP.name, CARDINAL_ADMIN="0", CARDINAL_TMUX_REVIVE="0", CARDINAL_STAGE_TTS_URL="", CARDINAL_SDK="0")

import uvicorn  # noqa: E402

from cardinal_server.app import create_app  # noqa: E402
from cardinal_server.config import load  # noqa: E402
from cardinal_server.db import now  # noqa: E402
from cardinal_server.sessions import Sessions  # noqa: E402
from cardinal_server.stage import ensure_route  # noqa: E402


async def fake_send(self, name, text, **_kw):
    return {"accepted": True}


def main() -> None:
    Sessions.send = fake_send
    with TMP as tmp, socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        port = s.getsockname()[1]
        app = create_app(dataclasses.replace(load(), host="127.0.0.1", port=port))
        db = app.state.db

        @app.post("/api/e2e/ready")
        async def ready():
            # 서버가 뜨면서 남은 sdk 세션 행을 정리하니 뜬 뒤에 넣음
            for name in ("e2e-claude", "e2e-worker"):
                db.insert_sdk_session({"id": f"id-{name}", "name": name, "role": "worker", "cwd": tmp, "created_at": now(),
                                       "claude_session_id": None, "parent_id": None, "parent_name": None, "sdk_options": {}})
                db.update_sdk_session(f"id-{name}", alive=True, state="idle")
            ensure_route(db, "claude", "id-e2e-claude")
            await app.state.router.routes_changed()
            return {"ok": True}

        # 웹 UI 전체 받기(/{path}) 뒤에 붙어도 POST 라 안 가로챔
        print(json.dumps({"url": f"http://127.0.0.1:{port}", "home": tmp}), flush=True)
        uvicorn.Server(uvicorn.Config(app, log_level="warning")).run(sockets=[s])


if __name__ == "__main__":
    sys.exit(main())
