"""스테이지 채널 단위·통합 테스트. 실서버·tmux·토큰 없이 임시 폴더에서 돎.

    cd server && uv run python -m unittest discover -s tests
"""

import asyncio
import dataclasses
import hashlib
import json
import os
import sqlite3
import tempfile
import time
import unittest
from datetime import datetime
from pathlib import Path
from unittest import mock

# 이 기기의 카디널 설정(홈·드라이브·토큰)을 하나도 안 물려받게
for k in list(os.environ):
    if k.startswith(("CARDINAL_", "DISCORD_", "SLACK_")):
        del os.environ[k]
os.environ.update(CARDINAL_ADMIN="0", CARDINAL_TMUX_REVIVE="0", CARDINAL_STAGE_TTS_URL="", CARDINAL_SDK="0")

from fastapi.testclient import TestClient  # noqa: E402

from cardinal_server import mcp_server  # noqa: E402
from cardinal_server.admin import AdminManager  # noqa: E402
from cardinal_server.app import create_app  # noqa: E402
from cardinal_server.channel.base import InboundMessage  # noqa: E402
from cardinal_server.config import load  # noqa: E402
from cardinal_server.db import DB, now  # noqa: E402
from cardinal_server.router import match_route  # noqa: E402
from cardinal_server.sessions import Sessions  # noqa: E402
from cardinal_server.stage import ensure_route, import_legacy  # noqa: E402


def add_session(db: DB, name: str, role: str = "worker", state: str = "idle") -> str:
    """살아 있는 세션 행. 수집기는 tmux 세션만 정리하므로 backend=sdk 로 둬서 안 지워지게 함"""
    sid = f"id-{name}"
    db.insert_sdk_session({"id": sid, "name": name, "role": role, "cwd": "/tmp", "created_at": now(),
                           "claude_session_id": None, "parent_id": None, "parent_name": None, "sdk_options": {}})
    db.update_sdk_session(sid, alive=True, state=state)
    return sid


class Base(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = Path(self.tmp.name)
        with mock.patch.dict(os.environ, CARDINAL_HOME=str(self.home)):
            self.settings = dataclasses.replace(load(), port=1)


class UnitTest(Base):
    def test_star_route_never_gets_stage(self):
        r = {"id": 1, "platform": "*", "channel": None, "trigger": None, "match": "prefix"}
        self.assertFalse(match_route(r, InboundMessage("stage", "hi", "claude", "claude"))[0])
        self.assertTrue(match_route(r, InboundMessage("slack", "hi", "C1", "dev"))[0])
        r["platform"], r["channel"] = "stage", "#claude"
        self.assertTrue(match_route(r, InboundMessage("stage", "hi", "claude", "claude"))[0])
        self.assertFalse(match_route(r, InboundMessage("stage", "hi", "agy", "agy"))[0])

    def test_default_route_respects_existing(self):
        db = DB(self.settings.db_path)
        a, w = add_session(db, "cardinal-claude", "master"), add_session(db, "worker1")
        r = ensure_route(db, "claude", a)
        self.assertEqual((r["platform"], r["channel"], r["history"], r["allow_send"]), ("stage", "claude", 100, True))
        self.assertIsNone(ensure_route(db, "claude", a))
        # 사람이 다른 세션으로 돌려놓으면 다시 안 만듦. 그 세션이 지워지면 만듦
        db.delete_route(r["id"])
        db.add_route(w, {"platform": "stage", "channel": "#claude"})
        self.assertIsNone(ensure_route(db, "claude", a))
        db.mark_deleted(w)
        self.assertIsNotNone(ensure_route(db, "claude", a))

    def test_admin_start_attaches_route(self):
        db = DB(self.settings.db_path)
        sid = add_session(db, "cardinal-agy", "master")
        mgr = AdminManager(self.settings, db, None, None, None)
        with mock.patch.object(mgr, "_ensure_session", mock.AsyncMock(return_value=db.session_by_id(sid))):
            asyncio.run(mgr.ensure_agent("agy"))
            asyncio.run(mgr.ensure_agent("agy"))
        self.assertEqual([(r["session_id"], r["platform"], r["channel"]) for r in db.routes()], [(sid, "stage", "agy")])

    def test_selected_channel_keeps_old_state_keys(self):
        path = self.home / "admin_state.json"
        path.write_text(json.dumps({"active": "agy", "seq": 254}))
        mgr = AdminManager(self.settings, None, None, None, None)
        self.assertEqual(mgr.active, "agy")
        mgr.select("codex")
        self.assertEqual(json.loads(path.read_text()), {"active": "codex", "last_used": "codex", "seq": 254})

    def _legacy(self):
        f = self.home / "stage-history.jsonl"
        rows = [
            {"seq": 1, "at": "2026-12-01T00:00:00.000Z", "kind": "turn", "agent": "claude", "prompt": "[스테이지] 안녕", "reply": "[emo:03] 네!"},
            {"seq": 2, "at": "2026-12-01T00:01:00.000Z", "kind": "handover", "agent": "claude", "from": "claude", "to": "agy", "prompt": "x"},
            {"seq": 3, "at": "2026-12-01T00:02:00.000Z", "kind": "turn", "agent": "agy", "prompt": "이어서", "reply": ""},
        ]
        f.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in rows) + "\n깨진 줄\n", encoding="utf-8")
        return f

    def test_import_is_idempotent_backed_up_and_read_only(self):
        db, f = DB(self.settings.db_path), self._legacy()
        before = (hashlib.sha256(f.read_bytes()).hexdigest(), f.stat().st_mtime_ns)
        out = import_legacy(db, self.settings.db_path, f)
        self.assertEqual((out["events"], out["replies"], out["channels"]), (2, 1, {"claude": 1, "agy": 1, "codex": 0}))
        self.assertIsNone(import_legacy(db, self.settings.db_path, f))
        self.assertEqual(len(db.q("SELECT id FROM channel_events")), 2)
        self.assertEqual(before, (hashlib.sha256(f.read_bytes()).hexdigest(), f.stat().st_mtime_ns))
        baks = list(self.home.glob("cardinal.db.bak-*"))
        self.assertEqual(len(baks), 1)
        con = sqlite3.connect(baks[0])
        self.assertEqual(con.execute("SELECT count(*) FROM channel_events").fetchone()[0], 0)
        con.close()
        self.assertEqual(db.channel_timeline("stage", "claude", 10)[0]["content"], "안녕")

    def test_failed_backup_stops_import(self):
        db, f = DB(self.settings.db_path), self._legacy()
        with mock.patch("cardinal_server.stage.backup_db", side_effect=OSError("disk full")), self.assertRaises(OSError):
            import_legacy(db, self.settings.db_path, f)
        self.assertEqual(db.q("SELECT id FROM channel_events"), [])

    def test_upload_folder_and_limit_are_configurable(self):
        with mock.patch.dict(os.environ, CARDINAL_HOME=str(self.home), CARDINAL_STAGE_UPLOADS="shared/chat", CARDINAL_STAGE_MAX_FILE_MB="1"):
            s = load()
        with TestClient(create_app(dataclasses.replace(s, port=1))) as c:
            up = c.post("/api/stage/uploads", data={"channel": "codex"}, files={"files": ("a.txt", b"a")}).json()
            self.assertTrue(up[0]["path"].startswith("/shared/chat/in/codex/"))
            self.assertEqual(c.post("/api/stage/uploads", data={"channel": "codex"}, files={"files": ("b", b"0" * 1048577)}).status_code, 413)


class VoiceTest(Base):
    def setUp(self):
        super().setUp()
        self.client = TestClient(create_app(self.settings))
        self.file = self.settings.stage_tts_voices / "active.json"
        self.a, self.b = self.save("arona"), self.save("prana")

    def save(self, name: str) -> str:
        r = self.client.post("/api/stage/voices", json={"recipe": {
            "name": name, "source": {"type": "blend", "a": "x", "b": "y", "t": 0.5}, "embedding": [0.1] * 192}})
        self.assertEqual(r.status_code, 201)
        return r.json()["id"]

    def put(self, vid, channel: str = ""):
        return self.client.put("/api/stage/voices/active" + (f"/{channel}" if channel else ""), json={"id": vid})

    def picked(self):
        d = self.client.get("/api/stage/voices").json()
        return d["active"], d["by_channel"]

    def test_old_file_and_old_client(self):
        # 예전 파일 {"id"} 그대로 읽고, 채널을 안 정했으면 예전 모양 그대로 씀
        self.file.write_text(json.dumps({"id": self.a}))
        self.assertEqual(self.picked(), (self.a, {}))
        self.assertEqual(self.put(self.b).json()["active"], self.b)
        self.assertEqual(json.loads(self.file.read_text()), {"id": self.b})
        # 기본만 바꾸는 옛 클라이언트가 채널별 목소리를 지우지 않음
        self.put(self.b, "agy")
        self.put(self.a)
        self.assertEqual(json.loads(self.file.read_text()), {"id": self.a, "by_channel": {"agy": self.b}})

    def test_channel_voice(self):
        self.put(self.a)
        self.assertEqual(self.put(self.b, "agy").json(), {"active": self.a, "by_channel": {"agy": self.b}})
        self.assertEqual(self.picked(), (self.a, {"agy": self.b}))
        for vid, channel in ((self.b, "claude"), (self.b, "nope"), ("v-none", "agy"), ("../x", "agy")):
            self.assertEqual(self.put(vid, channel).status_code, 404)
        self.assertEqual(self.picked(), (self.a, {"agy": self.b}))
        self.put(None, "agy")
        self.assertEqual(self.picked(), (self.a, {}))

    def test_delete_voice_keeps_other_choice(self):
        self.put(self.a)
        self.put(self.b, "agy")
        self.client.delete(f"/api/stage/voices/{self.a}")
        self.assertEqual(self.picked(), (None, {"agy": self.b}))
        self.client.delete(f"/api/stage/voices/{self.b}")
        self.assertEqual(self.picked(), (None, {}))
        self.assertFalse(self.file.exists())

    def test_broken_file(self):
        for text in ("", "[]", '{"id": 3, "by_channel": [1]}', '{"id": "../x", "by_channel": {"agy": {}, "zzz": "' + self.a + '"}}'):
            self.file.write_text(text)
            self.assertEqual(self.picked(), (None, {}))


class AppTest(Base):
    def setUp(self):
        super().setUp()
        self.sent: list[tuple[str, str]] = []
        self.accept = True

        async def send(_self, name, text, **_kw):
            self.sent.append((name, text))
            return {"accepted": self.accept}

        p = mock.patch.object(Sessions, "send", send)
        p.start()
        self.addCleanup(p.stop)
        self.app = create_app(self.settings)
        self.client = TestClient(self.app)
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)
        self.db, self.router = self.app.state.db, self.app.state.router
        # 서버가 뜨면서 남은 sdk 세션을 정리하니 뜬 뒤에 넣음
        self.sid = add_session(self.db, "worker1")

    def route(self, **kw):
        body = {"platform": "stage", "channel": "claude", "history": 100, "history_source": "db", "allow_send": True, **kw}
        return self.client.post("/api/sessions/worker1/routes", json=body)

    def mcp(self, tool: str, **args):
        """이 세션이 카디널 MCP 도구를 부른 것과 같은 요청 (/mcp/worker)"""
        key = mcp_server.session_key(mcp_server.load_key(self.home), self.sid)
        r = self.client.post("/mcp/worker", headers={
            "X-Cardinal-Instance": self.sid, "X-Cardinal-Key": key, "Accept": "application/json, text/event-stream",
            "Host": "127.0.0.1:1"}, json={"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": tool, "arguments": args}})
        self.assertEqual(r.status_code, 200, r.text)
        body = r.text
        if "data:" in body:
            body = next(x[5:] for x in body.splitlines() if x.startswith("data:"))
        res = json.loads(body)["result"]
        return res.get("isError", False), res["content"][0]["text"]

    @staticmethod
    def until(ws, type_, **want):
        for _ in range(20):
            m = ws.receive_json()
            if m["type"] == type_ and all(m.get(k) == v for k, v in want.items()):
                return m
        raise AssertionError(type_)

    def test_non_admin_session_full_round_trip(self):
        self.assertEqual(self.route().status_code, 201)
        with self.client.websocket_connect("/ws/stage") as ws:
            hello = ws.receive_json()
            self.assertEqual(hello["channels"][0], {"channel": "claude", "sessions": ["worker1"], "connected": True})
            self.assertEqual(hello["history"], {"claude": [], "agy": [], "codex": []})
            ws.send_json({"type": "send", "channel": "claude", "text": "첫 말", "client_id": "c1", "id": "c1"})
            m = self.until(ws, "message")
            self.assertEqual((m["client_id"], m["message"]["text"], m["message"]["from"]), ("c1", "첫 말", "user"))
            eid = m["message"]["id"]
            self.until(ws, "delivery", event_id=eid, status="sent")

            # 세션이 받은 글: 슬랙과 같은 이벤트 형식 + 말투 안내 한 줄
            name, text = self.sent[0]
            self.assertEqual(name, "worker1")
            self.assertTrue(text.startswith(f"[cardinal:event {eid}] stage #claude"))
            self.assertIn("mcp__cardinal__reply", text)
            self.assertEqual(sum("[emo:NN]" in x for x in text.splitlines()), 1)

            f = self.home / "그림 1.png"
            f.write_bytes(b"png")
            err, _ = self.mcp("reply", event_id=eid, text="[emo:03] 답이에요", files=[str(f)])
            self.assertFalse(err)
            m = self.until(ws, "message")
            self.assertEqual((m["channel"], m["message"]["text"], m["message"]["event_id"]), ("claude", "[emo:03] 답이에요", eid))
            r = self.client.get(m["message"]["files"][0]["url"])
            self.assertEqual((r.status_code, r.content), (200, b"png"))
            reply_id = m["message"]["id"]

            # 먼저 말하기
            _, targets = self.mcp("router_send_targets")
            self.assertEqual([(t["platform"], t["channel"]) for t in json.loads(targets)], [("stage", "claude")])
            err, _ = self.mcp("router_send", channel="claude", text="먼저 말해요")
            self.assertFalse(err)
            m = self.until(ws, "message")
            self.assertEqual((m["message"]["text"], m["message"]["event_id"]), ("먼저 말해요", None))
            post_id = m["message"]["id"]
            err, why = self.mcp("router_send", channel="agy", text="남의 채널")
            self.assertTrue(err, why)

            time.sleep(0.01)
            ws.send_json({"type": "send", "channel": "claude", "text": "둘째 말", "client_id": "c2"})
            eid2 = self.until(ws, "message")["message"]["id"]
            self.until(ws, "delivery", event_id=eid2, status="sent")

        err, h = self.mcp("event_history", event_id=eid2, n=10)
        self.assertFalse(err, h)
        h = json.loads(h)
        self.assertEqual(h["source"], "db")
        self.assertEqual([(e["text"], [r["text"] for r in e.get("replies", [])]) for e in h["events"]],
                         [("첫 말", ["[emo:03] 답이에요"]), ("먼저 말해요", [])])  # 사용자 말은 원문 그대로 (안내 줄 없음)
        self.assertEqual(h["events"][1]["sent_by"], "router_send")

        # 다시 붙으면 같은 ID 로 전부 다시 받음
        hist = self.client.get("/api/stage").json()["history"]
        self.assertEqual([m["id"] for m in hist["claude"]], [eid, reply_id, post_id, eid2])
        self.assertEqual(hist["agy"], [])

    def test_channels_are_separate(self):
        self.route()
        self.route(channel="agy")
        ids = {}
        for c in ("claude", "agy", "claude"):
            ev = self.client.portal.call(self.router.handle, InboundMessage("stage", f"{c} 말", c, c))
            ids[c] = ev["id"]
        self.wait_sent(3)
        _, h = self.mcp("event_history", event_id=ids["claude"])
        self.assertEqual([e["text"] for e in json.loads(h)["events"]], ["claude 말"])
        _, h = self.mcp("event_history", event_id=ids["agy"])
        self.assertEqual(json.loads(h)["events"], [])

    def upload(self, *files, channel="claude"):
        return self.client.post("/api/stage/uploads", data={"channel": channel}, files=[("files", f) for f in files])

    def test_person_to_session_files(self):
        self.route()
        day = f"{datetime.now():%Y-%m-%d}"
        box = f"/stage-uploads/in/claude/{day}"
        r = self.upload(("../../사진 #1?.png", b"png", "image/png"), ("사진 #1?.png", b"png2", "image/png"), ("쪽.html", b"<script>", "text/html"))
        self.assertEqual(r.status_code, 201, r.text)
        up = r.json()
        # 경로는 떼고 이름만, 같은 이름은 번호
        self.assertEqual([u["path"] for u in up], [f"{box}/사진 #1?.png", f"{box}/사진 #1? (1).png", f"{box}/쪽.html"])
        with self.client.websocket_connect("/ws/stage") as ws:
            self.assertEqual(ws.receive_json()["upload"], {"max_files": 10, "max_bytes": 10 * 1024 * 1024})
            ws.send_json({"type": "send", "channel": "claude", "text": "이거 봐요", "attachments": [u["path"] for u in up[1:]], "client_id": "c1"})
            m = self.until(ws, "message")["message"]
            self.assertEqual([f["filename"] for f in m["files"]], ["사진 #1? (1).png", "쪽.html"])
            self.until(ws, "delivery", event_id=m["id"], status="sent")
            # 글 없이 파일만
            ws.send_json({"type": "send", "channel": "claude", "text": "", "attachments": [up[0]["path"]]})
            m2 = self.until(ws, "message")["message"]
            self.until(ws, "delivery", event_id=m2["id"], status="sent")
            # 이 채널에 올린 파일이 아니면 거절
            (self.home / "drive/shared/a.txt").write_text("x")
            for bad in ("/shared/a.txt", f"{box}/../../agy/x", "/stage-uploads/in/claude/../../../shared/a.txt", f"{box}/없음.png", "/stage-uploads/in/claude"):
                ws.send_json({"type": "send", "channel": "claude", "text": "x", "attachments": [bad], "id": bad})
                self.assertFalse(self.until(ws, "result", id=bad)["ok"], bad)
        self.assertEqual(len(self.sent), 2)

        # 세션이 받은 글: 슬랙 첨부와 같은 줄에 드라이브 경로를 더함
        text = self.sent[0][1]
        local = self.home.resolve() / "drive" / f"{box}/사진 #1? (1).png".lstrip("/")
        self.assertEqual(local.read_bytes(), b"png2")
        self.assertIn(f"첨부 2개:\n- {local} (image/png, 0KB) · 드라이브 {box}/사진 #1? (1).png\n", text)
        self.assertIn("(본문 없음)", self.sent[1][1])

        # 링크: 그림은 바로 보기, html 은 받기만
        r = self.client.get(m["files"][0]["url"])
        self.assertEqual((r.content, r.headers["content-disposition"][:6]), (b"png2", "inline"))
        self.assertTrue(self.client.get(m["files"][1]["url"]).headers["content-disposition"].startswith("attachment"))
        # 기록: 다시 붙은 화면과 세션의 event_history
        hist = self.client.get("/api/stage").json()["history"]["claude"]
        self.assertEqual(hist[0]["files"], m["files"])
        h = json.loads(self.mcp("event_history", event_id=m2["id"])[1])["events"][0]["attachments"][0]
        self.assertEqual((h["drive_path"], h["local_path"]), (f"{box}/사진 #1? (1).png", str(local)))

    def test_files_are_kept_without_a_route(self):
        up = self.upload(("a.txt", b"a", "text/plain"), channel="agy").json()
        with self.client.websocket_connect("/ws/stage") as ws:
            ws.send_json({"type": "send", "channel": "agy", "text": "", "attachments": [up[0]["path"]]})
            self.assertEqual(len(self.until(ws, "message")["message"]["files"]), 1)
        self.assertEqual(len(self.client.get("/api/stage").json()["history"]["agy"][0]["files"]), 1)

    def test_upload_limits(self):
        big = b"0" * (10 * 1024 * 1024 + 1)
        self.assertEqual(self.upload(("ok.txt", b"1", "text/plain"), ("big.bin", big, "application/octet-stream")).status_code, 413)
        self.assertEqual([p for p in (self.home / "drive/stage-uploads/in/claude").rglob("*") if p.is_file()], [])  # 반만 남지 않음
        self.assertEqual(self.upload(*[(f"{i}.txt", b"1", "text/plain") for i in range(11)]).status_code, 400)
        self.assertEqual(self.upload(("a.txt", b"1", "text/plain"), channel="../x").status_code, 400)
        name = self.upload(("가" * 300 + ".png", b"1", "image/png")).json()[0]["filename"]
        self.assertTrue(name.endswith("가.png") and len(name.encode()) <= 200)

    def test_session_to_person_files(self):
        self.route()
        ev = self.client.portal.call(self.router.handle, InboundMessage("stage", "그림 줘", "claude", "claude"))
        day = f"{datetime.now():%Y-%m-%d}"
        f = self.home / "결과 1.png"
        f.write_bytes(b"png")
        with self.client.websocket_connect("/ws/stage") as ws:
            self.assertFalse(self.mcp("reply", event_id=ev["id"], text="여기요", files=[str(f)])[0])
            one = self.until(ws, "message")["message"]
            f.write_bytes(b"png2")
            self.assertFalse(self.mcp("router_send", channel="claude", text="", files=[str(f)])[0])
            two = self.until(ws, "message")["message"]
        out = self.home / f"drive/stage-uploads/out/claude/{day}"
        self.assertEqual(sorted((p.name, p.read_bytes()) for p in out.iterdir()), [("결과 1 (1).png", b"png2"), ("결과 1.png", b"png")])
        self.assertFalse((self.home / "outbox").exists())
        self.assertEqual([self.client.get(m["files"][0]["url"]).content for m in (one, two)], [b"png", b"png2"])
        # 다시 열어도 같은 링크, 세션의 이전 대화에도 드라이브 경로
        hist = self.client.get("/api/stage").json()["history"]["claude"]
        self.assertEqual([m["files"] for m in hist], [[], one["files"], two["files"]])
        last = self.client.portal.call(self.router.handle, InboundMessage("stage", "끝", "claude", "claude"))
        h = json.loads(self.mcp("event_history", event_id=last["id"])[1])["events"]
        self.assertEqual(h[0]["replies"][0]["files"], [{"filename": "결과 1.png", "size": 3, "drive_path": f"/stage-uploads/out/claude/{day}/결과 1.png"}])
        self.assertEqual(h[1]["files"][0]["drive_path"], f"/stage-uploads/out/claude/{day}/결과 1 (1).png")

    def test_old_reply_files_still_open(self):
        mid = "stg_00000000000a"
        (self.home / "outbox/stage" / mid).mkdir(parents=True)
        (self.home / "outbox/stage" / mid / "0_old.png").write_bytes(b"old")
        ev = self.client.portal.call(self.router.handle, InboundMessage("stage", "예전 말", "claude", "claude"))
        self.db.add_reply({"event_id": ev["id"], "session_id": None, "source": "tool", "text": "예전 답", "status": "sent", "error": None,
                           "files": [{"filename": "old.png", "size": 3, "content_type": None}], "external_ids": [mid]})
        f = self.client.get("/api/stage").json()["history"]["claude"][1]["files"][0]
        self.assertEqual((f["url"], self.client.get(f["url"]).content), (f"/api/stage/files/{mid}/0", b"old"))

    def test_same_name_uploads_at_once_keep_both(self):
        drive = self.router.adapters["stage"].drive

        async def one(data):
            chunks = [data, b""]

            async def read(_n):
                await asyncio.sleep(0.01)
                return chunks.pop(0)
            return await drive.save_upload("/shared", "image.png", read)

        async def both():
            return await asyncio.gather(one(b"1"), one(b"2"))
        out = self.client.portal.call(both)
        self.assertEqual(sorted(Path(e["local_path"]).read_bytes() for e in out), [b"1", b"2"])

    def test_old_stage_address_redirects_home(self):
        for query in ("", "?token=a%26b&channel=agy"):
            r = self.client.get("/stage" + query, follow_redirects=False)
            self.assertEqual((r.status_code, r.headers["location"]), (307, "/" + query))

    def wait_sent(self, n):
        for _ in range(100):
            if len(self.sent) >= n:
                return
            time.sleep(0.02)
        self.fail(f"{len(self.sent)} < {n}")

    def test_no_route_and_undeliverable(self):
        with self.client.websocket_connect("/ws/stage") as ws:
            self.assertFalse(ws.receive_json()["channels"][0]["connected"])
            ws.send_json({"type": "send", "channel": "claude", "text": "아무도 없나요"})
            self.assertEqual(self.until(ws, "message")["message"]["delivery"]["status"], "failed")
            # 라우트를 붙이면 바로 연결로 바뀜
            self.route()
            self.assertTrue(self.until(ws, "channels")["channels"][0]["connected"])
            self.db.update_sdk_session(self.sid, state="waiting")
            ws.send_json({"type": "send", "channel": "claude", "text": "확인 대기 중"})
            self.assertIn("waiting", self.until(ws, "delivery")["error"])
            ws.send_json({"type": "send", "channel": "nope", "text": "x", "id": "9"})
            self.assertFalse(self.until(ws, "result", id="9")["ok"])
        self.assertEqual(self.sent, [])

    def test_route_validation(self):
        self.assertEqual(self.route(channel="general").status_code, 422)
        self.assertEqual(self.route(channel="#codex").status_code, 201)
        self.assertEqual(self.route(channel=None, allow_send=False).status_code, 201)

    def test_busy_state_is_not_sent_to_stage(self):
        self.route()
        stage = self.router.adapters["stage"]
        stage.channels_changed()
        for st in ("busy", "idle", "waiting"):
            self.db.update_sdk_session(self.sid, state=st, tool="Bash")
            self.assertIsNone(stage.channels_changed())
        self.assertNotIn("Bash", json.dumps(self.client.get("/api/stage").json()))

    def test_file_and_drive_paths_stay_inside(self):
        (self.home / "outbox/stage/stg_000000000000").mkdir(parents=True)
        (self.home / "outbox/stage/stg_000000000000/0_a.html").write_text("<script>1</script>")
        r = self.client.get("/api/stage/files/stg_000000000000/0")
        self.assertTrue(r.headers["content-disposition"].startswith("attachment"))
        for bad in ("/api/stage/files/..%2F..%2Fx/0", "/api/stage/files/stg_zz/0"):
            self.assertEqual(self.client.get(bad).status_code, 404)
        (self.home / "drive/shared/out").symlink_to("/etc")
        for ep in ("/api/drive", "/api/drive/file", "/api/drive/text"):
            for bad in ("/../cardinal.db", "/shared/../../cardinal.db", "/shared/out/passwd"):
                self.assertIn(self.client.get(ep, params={"path": bad}).status_code, (400, 404), (ep, bad))


if __name__ == "__main__":
    unittest.main()
