# 스테이지 (캐릭터와 대화하는 채널)

[English](stage.en.md) · 관련: [관리자 세션](admin-session.md), [서버의 채널·라우트](server.md), [카디널 MCP](mcp.md)

카디널의 메인 화면 (`/`). 화면 가득 캐릭터와 배경이 나오고, 캐릭터 아래 입력창에 쓴 말이 슬랙·디스코드 메시지처럼 **라우트를 거쳐 세션에 이벤트로** 감. 세션이 `reply`·`router_send` 로 보낸 글이 캐릭터 말풍선과 음성으로 나오고 문단마다 표정이 바뀜. 캐릭터 모듈은 BA-REA(Character Stage)에서 가져옴.

세션을 직접 다루는 [콘솔](web-ui.md)은 `/console` 이고, 대화 패널 위 링크를 누르면 스테이지 위에 덮여 열림 (아래 "카디널 콘솔 오버레이"). 토큰이 필요한데 없으면 그 링크가 `콘솔에서 토큰 입력` 으로 바뀜.

| 주소 | |
| --- | --- |
| `/` | 스테이지. `?channel=<채널>` 이면 그 채널로, `?embed=1` 이면 콘솔 링크를 숨김 |
| `/console` | 콘솔. `#s=<세션>`·`#channel`·`#bus`·`#drive` 로 화면 고르기 |
| `/stage` | 옛 스테이지 주소. 쿼리를 그대로 들고 `/` 로 넘어감 (설치된 안드로이드 앱·북마크용) |
| `/#s=<세션>` 등 | 콘솔이 `/` 에 있던 때의 북마크. 페이지가 `/console#…` 로 넘김 |

## 리소스 준비 (저장소에 없음)

캐릭터·배경은 블루 아카이브 클라이언트에서 뽑은 파일이라 **저장소에 넣지 않고 재배포도 안 됨**. 서버가 `CARDINAL_STAGE_ASSETS`(기본 `~/.cardinal/stage-assets`) 폴더에서 `/stage-assets/…`로 내려줌.

```
~/.cardinal/stage-assets/
  arona_spr/arona_spr.skel, arona_spr.atlas, arona_spr.png   # Spine 4.2 (claude 관리자 = 아로나)
  prana_spr/NP0035_spr.skel, NP0035_spr.atlas, NP0035_spr.png # Spine 4.2 (agy 관리자 = 프라나)
  # codex 관리자 = 코덱스: 전용 리소스 없음, 아로나 모델을 이름·대사만 바꿔 씀
  bg/BG_AronaRoom.jpg
```

BA-REA 의 `public/game-assets`와 같은 구조라 링크만 걸면 됨:

```
ln -s ~/BA-REA/public/game-assets ~/.cardinal/stage-assets
```

없으면 캐릭터 대신 "캐릭터를 못 불러옴" 안내가 나오고, 대화는 그대로 됨.

`/stage-assets`는 API 와 같은 토큰(`CARDINAL_TOKEN`)을 요구함. spine 로더가 헤더를 못 붙여서 스테이지 페이지가 `cardinal_token` 쿠키(경로 `/stage-assets`만)를 심어서 보냄.

## 채널

스테이지는 라우터에 붙은 플랫폼 하나(`platform: stage`, `channel/stage_adapter.py`)이고, 채널은 캐릭터마다 하나씩 셋이다.

| 채널 | 캐릭터 | 기본으로 연결되는 세션 |
| --- | --- | --- |
| `claude` | 아로나 | `cardinal-claude` (`CARDINAL_ADMIN_BACKEND=sdk` 면 SDK 관리자) |
| `agy` | 프라나 | `cardinal-agy` |
| `codex` | 코덱스 | `cardinal-codex` |

1. 페이지가 `/ws/stage` 에 붙으면 서버가 채널마다 연결된 세션과 최근 대화를 줌
2. 쓴 말은 고른 채널의 메시지로 `Router.handle` 에 들어가고, 라우트에 맞는 세션이 `[cardinal:event <ID>] stage #claude · 사용자` 를 받음. 본문 뒤에 말투·표정 안내가 한 줄 붙고, 기록(`channel_events`)에는 쓴 말 그대로 남음
3. 세션이 `reply` 로 답하면 그 채널에 바로 나옴. 여러 번 답해도 됨 (중간 보고 → 결과). **응답 텍스트만으로는 스테이지에 안 나옴**
4. 요청이 없어도 세션이 `router_send(channel="claude", text=…)` 로 먼저 말할 수 있음. `router_send_targets` 에 `stage` 채널이 보임
5. 지난 대화는 `event_history` 로 채널별로 봄: 받은 말, 답장, 먼저 보낸 말. 다른 채널 대화는 안 섞임
6. 답 → 대사: 코드 블록은 "(코드는 대화 탭에서)"로 바꾸고, 표·가로줄은 빼고, 마크다운 기호를 지우고, 문단마다 한 덩어리(160자 넘으면 문장 끝에서 자름). `[emo:NN]`은 그 문단부터 표정 번호

페이지가 닫혀 있을 때 온 글은 기록에 남아 다음에 열 때 나옴 (소리로는 안 읽음). 첨부는 아래 [파일 주고받기](#파일-주고받기).

### 파일 주고받기

주고받은 파일은 모두 웹드라이브의 정해진 폴더에 남는다. 드라이브 패널·콘솔·세션의 `drive_*` 도구에서 그대로 보임.

```
/stage-uploads/                       CARDINAL_STAGE_UPLOADS 로 바꿈 (드라이브 경로)
  in/<채널>/<YYYY-MM-DD>/<이름>         사람 → 세션
  out/<채널>/<YYYY-MM-DD>/<이름>        세션 → 사람
```

날짜는 서버 컴퓨터 시각. 같은 이름이 있으면 `a (1).png` 처럼 번호를 붙이고, 이름에 섞인 경로는 떼어 냄. 저절로 지워지지는 않음.

**보내기 (사람 → 세션)**: 입력창의 📎, 끌어다 놓기(드라이브 패널 밖 어디든), 붙여 넣기. 붙인 파일은 입력창 위에 칩으로 보이고 `✕` 로 뺌. 보낼 때 올라가고, 음성으로 말해도 붙여 둔 파일이 같이 감. 글 없이 파일만도 됨. 실패하면 파일과 글이 입력창에 그대로 남음.

- 한 번에 10개, 하나당 10MB(`CARDINAL_STAGE_MAX_FILE_MB`). 더 큰 파일은 드라이브 패널에 올리고 경로를 말하면 됨
- 페이지는 `POST /api/stage/uploads`(`channel`, `files[]`)로 먼저 저장하고, 돌려받은 `path` 를 `/ws/stage` `send` 의 `attachments` 에 넣음. 그 채널의 `in/` 폴더에 있는 파일만 받음
- 세션이 받는 이벤트에는 슬랙 첨부와 같은 줄에 드라이브 경로가 더 붙음 (드라이브는 이미 이 컴퓨터에 있어서 따로 내려받지 않음):

```
첨부 1개:
- /home/me/.cardinal/drive/stage-uploads/in/claude/2027-01-01/화면.png (image/png, 120KB) · 드라이브 /stage-uploads/in/claude/2027-01-01/화면.png
```

**받기 (세션 → 사람)**: `reply`·`router_send` 의 `files` 로 보낸 파일(최대 10개·각 10MB, 도구의 한도). 대화에 그림은 썸네일, 나머지는 `📎 이름 (크기)` 로 나오고 누르면 [미리보기 창](#미리보기-창)으로 열림. 새 탭으로 열 때 HTML·SVG 처럼 스크립트가 돌 수 있는 파일은 받기만 함.

- 링크는 `/api/stage/drive/<드라이브 경로>`. 드라이브에서 지우거나 옮긴 파일은 이름만 남음
- 드라이브에 두기 전에 보낸 첨부는 `~/.cardinal/outbox/stage/` 에 그대로 있고 `/api/stage/files/<메시지>/<번호>` 로 계속 열림
- `event_history` 에도 나옴: 사람이 붙인 것은 `attachments`, 세션이 보낸 것은 `files` (`drive_path` 포함)

### 미리보기 창

대화 첨부(보낸 것·받은 것)와 드라이브 패널의 파일은 새 탭이 아니라 스테이지 위 창에서 열린다 (`viewer.ts`). 페이지를 떠나지 않으므로 `/ws/stage`·답변 음성·계속 듣기가 이어짐.

- 그림: 누르거나 `⤢` 로 원본 크기 ↔ 화면 맞춤. 같은 글(드라이브는 같은 폴더)의 그림은 `‹` `›`·화살표 키·밀기로 넘김
- 영상·음성: 눌러야 재생되고, 닫으면 멈춤. PDF 는 그대로, 글은 2MB 까지(HTML 도 소스로). 그 밖은 이름·크기와 받기 버튼
- `↗` 새 탭, `⬇` 받기. `Ctrl`/`⌘`/`Shift`/가운데 클릭은 전처럼 새 탭·새 창
- 닫기: `✕`, 바깥 누르기, `Esc`, 뒤로 가기. 콘솔과 겹치면 나중에 연 것부터 닫힘
- **영상·음성에서 소리가 나는 동안**은 답변 재생과 같은 규칙(아래 "목소리"의 출력 설정)을 따름
  - 계속 듣기는 켜진 채 쉼(영상 소리를 받아 적지 않게). 멈추거나 끝나거나 음소거하거나 닫으면 다시 들음. 잠깐 멈춤·탐색은 0.5초까지 이어진 것으로 봄
  - 미디어 우선 출력(폰 기본)이면 마이크를 먼저 닫고 재생해서 시작이 0.5초쯤 늦음
  - 읽던 답변은 멈추고(`↻ 다시 재생` 으로 들음), 그사이 온 답변은 글로 먼저 보이고 소리는 재생이 멈춘 뒤에 남

**라우트**: 관리자 세션이 뜰 때 서버가 자기 채널에 기본 라우트를 붙임 (모든 메시지, `history` 100, `history_source` db, `allow_send`). 다른 채널과 똑같이 웹 UI 나 `route_list` / `route_add` / `route_delete` 로 바꿈.

- 보통 워커도 `route_add(session="my-worker", platform="stage", channel="agy", history=100, history_source="db", allow_send=true)` 로 붙일 수 있음. 한 채널에 세션이 둘이면 둘 다 받음
- 채널을 다른 세션으로 옮기려면 새 라우트를 먼저 붙이고 기본 라우트를 지움. 그 채널을 맡은 라우트가 하나라도 있으면 기본 라우트를 다시 만들지 않음 (하나도 없으면 다음 서버 시작·복구 때 다시 생김)
- `platform: "*"` 라우트는 스테이지 말을 **받지 않음**. 캐릭터와 한 말이 엉뚱한 세션으로 새지 않게, `stage` 라고 적은 라우트만 받음

**전달 표시**: 내 말 아래에 `전달 중…` → `전달됨`, 안 되면 `전달 실패: <이유>`. 스테이지가 아는 건 연결된 세션이 있는지와 전달 결과까지이고, 세션이 지금 무슨 일을 하는지(작업 중, 쓰는 도구)는 보여 주지 않음. 진행 중인 일을 멈추거나 권한 질문에 답하려면 위쪽 링크로 세션 터미널을 열면 됨. 연결된 관리자 세션이 꺼져 있으면 `복구` 버튼이 나옴.

### 없어진 것: 자동 승계와 공유 기록

예전 스테이지는 관리자 세션의 트랜스크립트와 화면을 지켜보며 돌았다. 독립 채널이 되면서 그 감시에 기대던 기능이 없어졌다.

- **claude 한도 소진 → agy 자동 승계**: 없음. claude 가 답이 없거나 한도가 찼으면 사람이 `agy · 프라나` 버튼으로 채널을 바꿔 다시 말함
- **에이전트를 바꿀 때 붙던 `[인수인계]` 요약**: 없음. 세션끼리는 `/sessions/cardinal/NOTES.md` 와 `channel_post` 로 넘김
- `stage-history.md`·`stage-history.jsonl`: 더 안 씀. 파일은 보관용으로 그대로 둠
- `작업 중단` 버튼, 활동 배지, `/api/stage/admin`(GET)·`select`·`handover`·`reset-exhausted`

**예전 기록 옮기기**: 서버가 시작할 때 `/sessions/<관리자 이름>/stage-history.jsonl` 의 턴을 채널별 기록으로 복사함. 원본은 읽기만 하고, 새로 옮길 턴이 있을 때만 먼저 DB 를 `cardinal.db.bak-<날짜>` 로 백업함. 줄 내용으로 ID 를 만들어서 다시 시작해도 겹치지 않음. 승계 기록은 대화가 아니라서 안 옮김.

## 화면

**입력창**: 캐릭터 무대 아래 가운데에 늘 떠 있음. 패널을 열지 않아도 바로 쓰고 보낼 수 있고(폰에서도), 아래 줄에 🎤 음성 입력 · `■ 재생 중단` 또는 `↻ 다시 재생` · `↑` 보내기. `Enter` 보내기, `Shift+Enter` 줄바꿈. 입력칸은 글 길이에 따라 최대 160px 까지 늘어나고, 캐릭터 말풍선·보낸 말 표시는 입력창 높이만큼 위로 올라감.

**오른쪽 대화 패널** (ChatGPT 식): 연결 상태·`Claude · 아로나` / `agy · 프라나` / `codex · 코덱스` 채널 선택 → 그 채널의 대화 목록 → 접힌 `설정 · 목소리` 가 한 칸에 모여 있음. 채널을 바꾸면 캐릭터와 대화 목록이 같이 바뀌고, 안 보고 있는 채널에 새 글이 오면 버튼에 빨간 점이 붙음. 오른쪽 위 `☰ 대화` / `✕ 대화 닫기` 버튼(또는 `H`)으로 접고 염.

- 내 말은 오른쪽 둥근 말풍선(아래에 전달 결과), 세션 답은 왼쪽에 이름 + 글(코드 블록·`코드`·**굵게** 서식, 이어 말하면 이름 줄 생략).
- 바닥 근처를 보고 있을 때만 새 글에 따라 내려감.
- 대화 목록은 채널마다 최근 200줄만 화면에 둠. 접속하면 서버가 준 채널별 최근 대화를 먼저 채움.
- 넓은 화면(700px 넘음): 처음부터 열려 있고, 열려 있으면 캐릭터 무대(와 입력창)가 그만큼 왼쪽으로 줄어듦 (폭 34vw, 320–440px).
- 좁은 화면(700px 이하: 폰·좁은 창·카디널 타일 칸): **처음엔 접혀 있어서** 캐릭터와 입력창만 보임. 열면 패널이 화면을 덮되 아래 입력창은 그대로 보여서, 대화를 보면서 이어 쓸 수 있음.
- 창 크기를 바꾸거나 폰을 돌려 700px 을 넘나들면 그쪽 기본값(넓으면 열림, 좁으면 접힘)으로 바뀜.

**왼쪽 드라이브 패널**: 모든 세션 폴더(`/sessions/*`)와 공용 폴더(`/shared`)를 보고, 파일을 올리고, 새 폴더를 만듦. 파일을 누르면 [미리보기 창](#미리보기-창)으로 열림. 세션이 파일을 올리면 보고 있던 폴더가 바로 바뀜. 고치기·지우기는 콘솔 드라이브 탭에서.

- **올리기**: `⬆ 올리기` 로 고르거나(여러 개) 패널에 끌어다 놓으면 지금 보는 폴더에 올라감. 파일마다 진행 막대가 나오고, 실패한 것만 이유와 함께 남음. 같은 이름이 있으면 `a (1).txt` 로. 폴더째로는 못 올림. 하나당 한도는 웹드라이브와 같음 (`CARDINAL_DRIVE_MAX_MB`, 기본 1024)
- **새 폴더**: `+ 폴더` 를 누르고 이름을 넣으면 지금 폴더 안에 생김

- 폭과 접히는 방식은 대화 패널과 같음. 왼쪽 위 `📁 드라이브` / `✕ 드라이브 닫기` 버튼(또는 `D`)으로 접고 염
- 1100px 이상: 두 패널이 다 열린 채 시작하고 캐릭터는 그 사이에. 700–1100px: 대화만 열린 채 시작하고, 하나를 열면 다른 하나가 접힘 (캐릭터 자리가 없어져서). 700px 이하: 둘 다 접힌 채 시작하고, 열면 화면을 덮되 입력창은 그대로
- 경로 검사는 웹드라이브 API 가 그대로 함 (`..`·밖을 가리키는 링크 거절). [웹드라이브](drive.md)

**카디널 콘솔 오버레이**: 대화 패널 위 `<세션> 열기` 를 누르면 카디널 콘솔(`/console`)이 스테이지 위에 전체 화면으로 덮임. 페이지를 옮기지 않으므로 `/ws/stage` 연결·답변 읽기·마이크·음성 인식 워커가 그대로 이어짐 (열려 있는 동안에도 듣고 말함).

- 닫기: 오른쪽 위 `✕`, 뒤로 가기(안드로이드 앱 포함), 콘솔 상태 메뉴의 `스테이지`. `Ctrl`/`⌘`/`Shift`/가운데 클릭은 전처럼 새 탭·새 창
- 콘솔은 처음 열 때 `/console?embed=1#s=<세션>` 을 `iframe` 으로 한 번만 불러오고, 닫으면 숨기기만 함. 숨은 동안에도 보던 터미널 연결은 남음. 다른 채널에서 다시 열면 주소 해시만 바꿔 그 세션으로 옮겨 감
- 연 채로 새로고침하면 다시 열림. 콘솔에서 서버 토큰을 바꿨으면 닫을 때 스테이지를 한 번 새로 불러옴
- 덮인 콘솔에서는 타일의 스테이지 칸을 못 엶 (스테이지가 겹치면 연결과 마이크가 둘이 됨)

그 밖에:

- 🎤 음성 입력: 아래 [음성 입력](#음성-입력)
- 🔊 대사를 소리 내어 읽기: 아래 [목소리](#목소리-tts)
- `재생 중단`은 음성 재생만 멈춤. 세션이 하던 일은 그대로
- 세션이 터미널에서 확인(권한 등)을 기다리는 중이면 보낸 말이 `전달 실패` 로 나옴. 터미널에서 답한 뒤 다시 보내면 됨
- 다른 탭·앱을 보는 사이 글이 오면 탭 제목에 `(개수)`, 앱 배지(PWA 설치 시). `알림음` 을 켜면 짧은 소리도 (페이지를 한 번 만진 뒤부터, 기본 꺼짐)
- 캐릭터 만지기(머리 쓰다듬기, 헤일로·몸 누르기)는 페이지 안에서만 반응하고 세션에는 안 보냄 (토큰 아끼려고)
- `H` 또는 오른쪽 위 버튼으로 대화 패널 접기/열기 (접혀 있으면 보낸 말은 입력창 오른쪽 위에 잠깐 뜸)
- 개발자 도구에서 `stage.agent.play({ text, emotion })`, `renderer.setExpression('05')`로 직접 만져 볼 수 있음

## 음성 입력

스테이지에서 ⚙를 열고 **언어**와 **듣는 방식**을 고른다. 한국어 대화는 `Nemotron 3.5 Streaming 0.6B`(기본, 단일 패스 실시간 스트리밍), `한국어`, `계속 듣기`, `말끝 자동 조절`을 권장한다. 내려받는 양이나 느린 기기가 걱정되면 `TinyASR`(한국어 약 41MB)을 고른다. `미리 받기`로 선택한 모델을 먼저 준비할 수 있다. 마이크 권한은 녹음을 시작할 때 요청한다. HTTPS 또는 localhost가 필요하다.

| 방식 | 녹음 | 확정한 뒤 |
| --- | --- | --- |
| 버튼 | 🎤 누르면 시작, 다시 누르면 종료 | 입력창 뒤에 붙임. `인식되면 바로 보내기`를 켜면 즉시 전송 |
| 누르는 동안 | 🎤 또는 `Space`를 누른 동안. 1분 동안 쓰지 않으면 마이크를 닫음 | 떼면 바로 전송 |
| 계속 듣기 | 🎧 또는 `M`으로 켜고 끔. 말끝을 감지해 마디별로 끊음 | 마디마다 한 번씩 전송 |

**재생 중**에는 듣지 않는다. 폰·태블릿에서는 마이크를 아예 닫았다가 다시 연다([소리 출력](#소리-출력-블루투스)). 사람 목소리나 주변 소리가 재생을 끊지 않는다. `■ 재생 중단`은 현재 음성·말풍선·생성 요청과 대기열을 비운다. 끝까지 재생하거나 중단하면 잔향 0.24초 후에 계속 듣기로 복귀한다. 텍스트만 표시할 때는 계속 듣는다.

**↻ 다시 재생**은 직전 답변의 문단과 표정을 처음부터 재생한다. 세션이 보낸 글 하나가 답변 하나다. 입력 전송이나 대화 기록 추가는 없다. 완성된 합성 음성은 마지막 답변에 한해 메모리에 최대 16MiB 보관한다. 중단된 줄, 용량을 넘긴 줄, 새로고침 후 불러온 기록은 필요할 때 다시 합성한다. 목소리가 꺼져 있으면 말풍선만 표시한다.

### 처리 단계와 모델

| 기능 | 이전 스테이지 | 브라우저에서 쓰는 구성 |
| --- | --- | --- |
| **실시간 · 확정 통합 전사 (기본)** | Zipformer 72M(실시간) + Cohere Nano(최종) 2단 | [Nemotron 3.5 Streaming 0.6B INT8](https://huggingface.co/csukuangfj2/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11) (원본 [nvidia/nemotron-3.5-asr-streaming-0.6b](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b)) 약 651 MiB. 560ms 캐시 인식 FastConformer-RNNT로 **단일 패스** 실시간 표시·말끝 즉시 확정(한국어·영어·일본어·중국어·자동 등 40+개 언어, 문장부호 포함) |
| 가벼운 전사 (선택) | 없음 | [TinyASR](https://github.com/dkaraush/tinyasr) INT4 (GPL-3.0-or-later, [모델](https://huggingface.co/TelegramMessenger/TinyASR)). 언어팩 하나에 31~39MB, 한국어 합계 약 41MB. **실시간**(0.32초 단위 표시 + 말끝에 전체 문맥으로 다시 읽어 확정)과 **일반**(말끝에 한 번만) 중 선택. [아래](#tinyasr) |
| 대체 전사 (선택) | Whisper / Nano / TDT | Whisper base/small/large-v3-turbo, Cohere Transcribe 2.0 Nano INT8(520MB), Parakeet TDT 0.6B v3 INT8(667MB, 유럽어 전용). 비스트리밍 모델 선택 시 한국어 Zipformer 72M(73MB) / 영어 Parakeet EOU 120M(194MB) 보조 받아쓰기 선택 가능 |
| 말소리·무음 | 음량과 배경 소음의 차이 | [Silero VAD v4](https://github.com/snakers4/silero-vad/tree/v4.0) 약 1.8MB, 32ms 프레임별 음성 확률과 음량을 함께 확인 |
| 말끝 | 기본 0.8초 대기 | [Smart Turn v3.2](https://github.com/pipecat-ai/smart-turn) 약 9MB로 쉼마다 대기 시간 조절 |

PWA 안에서 ONNX Runtime Web과 WebAssembly를 쓰므로 APK 설치가 필요 없다. 기본 구성은 **Nemotron 3.5 Streaming 0.6B(약 651 MiB) + Smart Turn(약 9MB)**이며 앱 번들의 Silero VAD(1.8MB)와 공통 WASM(약 27MB)이 별도다. 기기 메모리가 부족하면 TinyASR이나 Whisper base(CPU)를 선택할 수 있다.

- 수음은 AudioWorklet에서 16kHz 모노로 변환한다. 계속 듣기는 발화 앞 최대 704ms, 누르는 동안은 이미 열린 마이크에서 최대 320ms를 포함한다. AudioWorklet이 없는 브라우저는 버튼 모드에서 MediaRecorder로 녹음한다.
- 부분 결과는 입력창 위에 실시간 표시한다. 기본 모델 `Nemotron 3.5 Streaming 0.6B`는 560ms 단위로 캐시를 이어 가며 실시간으로 전사하고, 말끝이 확정되면 남은 꼬리만 플러시해 같은 모델 결과를 그대로 확정 전송한다(별도 재전사 없음). 비스트리밍 모델(Whisper/Nano/TDT)을 고른 경우에만 기존 보조 받아쓰기(Zipformer/Parakeet EOU)를 따로 켤 수 있다. 자동 전송을 끈 버튼 모드도 직접 보내기 전까지 입력창에만 남는다.
- 말끝은 기본 0.8초, 조절 범위는 0.4~2초다. 0.288초 쉬면 최근 최대 8초를 판정한다. 이어 말할 가능성이 높으면 0.6초 더 기다리고 끝날 가능성이 높으면 기본 시간의 72%까지 줄인다. 짧은 말에는 여유를 두고 한 마디는 최대 28초다. 예측이 늦거나 실패하면 기본 규칙을 쓰고 다시 말하기 시작한 뒤 도착한 이전 판정은 버린다.
- `이름을 부를 때만 보내기`를 켜면 호출어(기본 `아로나`)를 확인한 뒤 떼고 보낸다. 대기 중에는 부분 결과를 숨긴다. 이름만 부르면 스테이지가 직접 응답한다. 답변을 기다리는 동안과 재생 후 기본 8초 동안 이름 없이 이어 말할 수 있다.
- 음성 인식은 브라우저 워커에서 처리한다. 마이크 원본과 부분 결과는 서버로 보내지 않는다. 외부 모델은 처음에 Hugging Face에서(TinyASR 의 WASM 은 GitHub 에서) 받고 브라우저 캐시에 저장한다. 저장 공간이 부족하거나 캐시가 삭제되면 다시 받을 수 있다. 세션 통신과 아래의 호스트 음성 합성에는 네트워크가 필요하다. [모델·라이브러리 출처](../web/public/speech-notices.txt)
- 모델·언어·자동 전송·CPU 선택은 대화 탭과 공유한다(`cardinal.asr`). 듣는 방식·말끝·호출어는 이 브라우저의 스테이지 설정(`cardinal.stage.voice`)이다.

### TinyASR

- **고르기**: ⚙ → 모델 `TinyASR`. 바로 위에 `실시간` / `일반`이 나온다(기본 실시간, `cardinal.stage.voice` 의 `tinyLive`). 대화 탭의 🎤 는 늘 일반 방식이다. 기본 모델은 그대로 Nemotron 이다.
- **언어팩**: 목록의 15개 언어를 11개 팩으로 처리한다. 언어를 바꾸면 그 팩만 더 받고, 메모리에는 하나만 둔다. `자동`은 tinylid(3.9MB 추가)가 말소리로 언어를 고른다. 1.5초 이상 듣고 정하므로 첫 표시가 늦고, 처음 듣는 언어면 그때 팩을 받는다. 확신이 낮으면 직전 언어(처음엔 브라우저 언어)를 쓰므로 한국어만 쓴다면 `한국어`로 고정하는 편이 낫다.
- **확정**: 30초 이하는 세션을 버리고 전체 음성을 다시 읽는다. 더 긴 녹음은 스트리밍 세션이 이미 확정한 결과를 쓴다. 기기가 1.5초 넘게 밀리면 그 마디는 실시간 표시를 멈추고 끝에서만 인식한다. 말끝 판정은 다른 모델과 같은 Silero + Smart Turn 이다.
- **헤더**: 단일 스레드 WASM(SIMD, 가능하면 relaxed SIMD)이라 SharedArrayBuffer 와 COOP/COEP 헤더가 필요 없다. 스레드판은 웹 UI 와 스테이지 `iframe` 양쪽을 cross-origin isolation 으로 바꿔야 해서 쓰지 않는다.
- **라이선스**: 코드·WASM·모델 모두 GPL-3.0-or-later 다. 그래서 **저장소·빌드 결과·카디널 서버 어디에도 넣지 않는다**. 고른 사람의 브라우저가 공식 배포처에서 고정된 리비전을 직접 받고, 크기와 SHA-256 이 맞을 때만 실행한다(`web/src/asr/tinyasr-packs.ts`). 서버가 캐시해 내려주거나 설치본에 넣으면 재배포가 되니 하지 말 것. 카디널을 외부에 배포하려면 런타임 연결까지 포함해 라이선스를 따로 검토해야 한다(이 저장소에는 아직 라이선스 표시가 없음).
- **올리기**: `tinyasr-packs.ts` 의 커밋·리비전·크기·해시를 함께 바꾼다. C API(`include/tinyasr.h`)가 바뀌었는지도 본다.

Nemotron 과 비교 (2026-12-28, i5-13600KF, 헤드리스 Chromium, 둘 다 CPU 단일 스레드, 공개 한국어 샘플 4개 2.7~6.6초):

| | TinyASR (한국어) | Nemotron 3.5 |
| --- | --- | --- |
| 내려받기 | 40.6MB | 682MB (651MiB) |
| 처음 준비 (받기 포함, 이 회선) | 3.1초 | 19.8초 |
| 다시 준비 (캐시) | 0.35초 | 1.6초 |
| 첫 실시간 표시 (말소리 시작부터) | 0.72~0.74초 | 0.90~2.06초 |
| 말끝 → 확정 (실시간) | 0.34~0.74초 | 0.66~0.95초 |
| 끝난 녹음 한 번에 (일반) | 0.18~0.66초 | 1.9~4.1초 |
| 결과 | 4개 모두 정답과 같음 (띄어쓰기 1곳 차이) | 1개에서 단어 오류(지하철 → 제아철), 띄어쓰기 3곳 차이 |

깨끗한 낭독 4개뿐이라 정확도의 우열을 말할 만한 표본은 아니다. 실제 마이크·소음·휴대폰에서는 재지 않았다.

### 음성 회귀 테스트

`web`에서 `pnpm test`로 말끝·잔향 경계·리샘플링·답변 기록을 검사한다. `pnpm build` 후 `pnpm exec playwright-core install chromium`으로 브라우저를 준비하거나 `CHROMIUM_PATH`를 지정하고 `pnpm run test:stage`를 실행한다. 기본 테스트는 서버와 음성 합성을 모의하고 실제 AudioWorklet·Silero·재생기를 사용한다. `STAGE_ASR_E2E=1 pnpm run test:stage`는 [공개 한국어 음성](https://huggingface.co/k2-fsa/sherpa-onnx-streaming-zipformer-korean-2024-06-16/tree/main/test_wavs)과 실제 모델도 내려받아 재생 전후와 문장 중간의 긴 쉼을 검사한다. `STAGE_ASR_MODEL=tinyasr` 을 더하면 같은 검사를 TinyASR 로 한다(기본 nemotron). 별도 빌드 경로는 `STAGE_DIST`로 지정한다.

### 채널 테스트

- `cd server && uv run python -m unittest discover -s tests`: 라우트 매칭, 이벤트·답장·먼저 보내기·이전 대화(MCP 도구까지), 파일 주고받기, 기록 옮기기, 경로 방어
- `cd web && pnpm build && pnpm test:stage-console`: 같은 서버로 콘솔 오버레이와 미리보기 창을 여닫는 동안 연결·마이크·인식 워커가 이어지는지, 뒤로 가기, 폰 키보드 위 키바를 검사 (음성 모델·합성·터미널은 모의, 키보드는 창 줄이기로 흉내)
- `cd web && pnpm build && pnpm test:stage-files`: 드라이브 패널 올리기·새 폴더, 첨부 보내기·받기(고르기·끌어다 놓기·붙여 넣기·실패), 폰 화면
- `cd web && pnpm build && pnpm test:stage-routes`: `/`·`/console`·`/stage` 와 옛 북마크를 카디널 서버와 vite preview(launch.sh) 양쪽에서
- `cd web && pnpm build && pnpm test:stage-channel`: 임시 홈·임의 포트에 진짜 서버를 띄우고(`server/tests/stage_server.py`, 세션은 가짜) 브라우저로 왕복·음성·드라이브 패널·화면 폭을 검사. `PYTHON`(기본 `server/.venv/bin/python`), `CHROMIUM_PATH`, `SHOTS`(스크린샷 폴더)

## 목소리 (TTS)

세션이 보낸 글을 캐릭터가 **소리 내어 읽음**. 모델은 [ZONOS3-Mini](https://huggingface.co/Zyphra/ZONOS3-Mini), 대사 줄이 오는 대로 스트리밍으로 만들어서 첫 소리가 바로(호스트 CPU 기준 ~0.15–0.3초) 나오고, 소리 크기로 입 모양을 움직임. 대화 패널의 `설정 · 목소리` 를 펼치면 `🔊` 줄이 나옴.

### 엔진 둘 (같은 v2 API)

| 엔진 | 어디서 만드나 | 경로 |
| --- | --- | --- |
| 기기 | 이 브라우저의 GPU (WebGPU). upstream `servers/web` 의 `engine.js` 를 웹 워커에서 돌림 (`localFetch` 가 v2 API 를 흉내 냄). 처음엔 모델 ~1GB(backbone + zac)를 받고 브라우저 Cache Storage 에 둠 | 엔진 파일 `/stage-tts/engine/*`, 모델 조각 `/stage-tts/models/*` |
| 호스트 | 카디널 서버 컴퓨터의 `zonos3-server` (CPU ggml). 카디널 서버가 받는 조각을 쌓지 않고 바로 흘려보냄 | `/api/stage/tts/v2/{generate,speakers,capabilities,controls,health}` → `CARDINAL_STAGE_TTS_URL` |

둘 다 `/v2/generate` 를 `stream: true, format: "pcm"`(float32 44.1kHz 모노)로 부르고, 받는 쪽 코드(`tts/backend.ts` 의 `streamGenerate`, `tts/player.ts`)는 같이 씀.

⚙ 고르기 (`localStorage` `cardinal.stage.tts`, 이 브라우저에만):

- **자동**(기본): WebGPU 가 있고 어댑터가 소프트웨어가 아니며 버퍼 한도가 넉넉하면 기기 엔진을 뒤에서 불러옴. 불러오는 동안은 호스트로 말함. 다 불러오면 시험 문장 하나를 만들어 RTF(생성 시간 / 소리 길이)가 0.6 이하면 기기로, 아니면 호스트로 (호스트가 꺼져 있으면 느려도 기기)
- **기기** / **호스트 CPU**: 그것만. 호스트 CPU 는 기기 엔진을 아예 안 불러와서 이 브라우저의 GPU 를 안 씀 (GPU 가 꽉 찼을 때. 음성 입력도 `CPU 로만` 을 켜면 둘 다 GPU 없이 돔). **끔**: 말풍선만
- 패널 줄에 지금 엔진, 캐릭터 목소리, 마지막 줄의 첫 소리까지 시간(TTFA)·RTF 가 보이고, 펼치면 이유·기기 불러오기 진행·생성 대기 줄 수·오류가 보임

### 대사 → 소리

1. 답이 와서 대사 줄로 나뉘면(`lines.ts`) 줄마다 `tts.line(text)` 가 바로 PCM 스트림을 돌려줌 → 감독(`AgentDirector`) 큐에 `audio` 로 들어감
2. 생성은 뒤에서 차례로 한 줄씩: 앞 줄이 재생되는 동안 다음 줄을 미리 만듦 (`tts/manager.ts`)
3. 재생(`tts/player.ts`)은 조각이 오는 대로 한 AudioContext 시간축에 이어 붙여 예약 (빈틈 없음, 첫 조각만 0.12초(기기 0.2초) 늦게, 미디어 우선이면 [앞 무음](#소리-출력-블루투스)도). analyser 의 RMS 를 감독이 33ms 마다 읽어 입을 엶/닫음. 줄과 줄 사이는 0.25초
4. `재생 중단`이나 캐릭터 교체 시 재생과 생성을 멈춤. 사용자 음성, 텍스트 전송, 새 턴 시작으로는 끊지 않음
5. 글자·기호만 있는 줄(이모지 등)은 안 읽음. 생성이 실패하면 그 줄은 말풍선만

### 소리 출력 (블루투스)

브라우저는 마이크가 열려 있는 동안 소리를 **통화**로 낸다. 블루투스 차량·이어폰은 이때 통화 음질(HFP, 작고 먹먹함)로 바뀐다. 트랙을 `enabled = false` 로 두는 것으로는 풀리지 않고 마이크를 닫아야 **미디어**(A2DP)로 돌아온다. `설정 · 목소리` → 🔊 줄을 펴면 고를 수 있다 (이 브라우저에만 저장, `cardinal.stage.output`).

| 소리 출력 | 답변을 읽는 동안 |
| --- | --- |
| 자동 (기본) | 폰·태블릿은 미디어 우선, PC 는 기존 |
| 미디어 우선 | 마이크를 닫고 미디어로 냄. 끝나면 다시 엶 |
| 기존 | 마이크를 열어 둔 채 수음만 쉼. 다시 듣기가 빠름 |

`소리 크기`는 1·1.5·2·3배. 1배가 아니면 리미터를 거쳐 큰 소리가 깨지지 않게 한다.

미디어 우선의 순서 (`web/src/asr/route.ts`):

1. 재생 시작 → 마이크 트랙 `stop()`, 수음용 AudioContext `suspend()`
2. 마이크가 닫힌 뒤 0.5초 대기 (음성 생성과 같이 지나감) → `navigator.audioSession.type = 'playback'` (Safari 16.4+ 만. Chrome 에는 없음)
3. **재생 전용** AudioContext(`latencyHint: 'playback'`)를 켜고 무음 0.3초를 먼저 흘린 뒤 소리. 블루투스가 깨어나는 동안 첫 음절이 잘리지 않게
4. 답변이 다 끝나거나 중단되면 0.24초 뒤 재생용을 재우고 `play-and-record` → 마이크 다시 열기. 실패하면 0.5초 간격으로 4번까지, 화면이 꺼져 있으면 다시 보일 때. 권한 거부는 되묻지 않고 끝냄

재생용 AudioContext 가 따로인 이유: Android Chrome 은 출력을 만들 때 통화·미디어를 정하고, 닫은 출력도 설정이 같으면 5초간 다시 쓴다. 수음하던 컨텍스트로 이어서 재생하면 마이크를 닫아도 통화로 남을 수 있다.

안드로이드 앱에서는 마이크를 열기 전에 앱이 차·이어폰을 통화로 붙이고, 다 닫으면 뗀다. 붙는 동안 버튼에 `블루투스 연결 중…` 이 뜬다 ([mobile/README.md](../mobile/README.md#차이어폰-블루투스)).

한계: 웹에서 A2DP·HFP 를 직접 고를 수는 없다. **듣는 중**에는 여전히 통화 모드라 다른 앱의 음악이 멈추거나 먹먹할 수 있다. 전환 시간은 차·폰마다 달라, 답변이 끝나고 버튼이 `🎧 듣는 중`으로 돌아오기 전에 한 말은 빠진다. 실제 폰·블루투스에서는 아직 확인하지 않았다.

### 확인음

음성 입력이 **전송되는 순간** 짧은 2음("띠롱", 0.24초)을 낸다. 화면을 안 봐도 내 말이 갔는지 알 수 있다. 음원 파일 없이 Web Audio 로 만들고 `소리 크기`를 따른다. `설정 · 목소리` → 🔊 줄의 `말이 전송되면 확인음`으로 끈다 (기본 켜짐, `cardinal.stage.output` 의 `cue`).

| 상황 | 소리 |
| --- | --- |
| 음성이 글자로 확정되어 서버로 보냄 (방식·엔진 상관없이) | 높은 2음 |
| 버튼·누르는 동안: 너무 짧음, 인식된 말 없음 | 낮은 1음 |
| 인식 오류, 서버와 끊겨 못 보냄, 듣는 중 마이크가 끊김 | 낮은 1음 |
| 계속 듣기: 빈 결과, 소음 문구, 이름을 안 부름 | 없음 (기침·소음마다 울리지 않게) |
| 직접 끔(취소), `바로 보내기`를 끈 버튼 입력, 글로 쓴 말 | 없음 |

보낸 뒤 세션에 `전달 실패`한 것은 소리로 알리지 않는다.

**다시 인식되지 않게** (`stage-page/cue.ts`): 수음 막기 → 소리 → 기기 지연(0.1~0.5초)과 울림 0.24초 → 수음 재개. 약 0.6초이고, 이때 한 말은 빠진다. 마이크는 닫지 않고 AudioWorklet 에서 프레임만 버린다. 결과가 나왔을 때 이미 다음 말을 하는 중이면 그 말이 끝난 뒤에 낸다. 확인음 도중에 🎤 를 누르면 소리를 끊고 바로 듣는다.

**어느 길로 내나** (`route.ts` 의 `cueOutput`): 지금 열려 있는 길을 그대로 쓰고 길을 바꾸지 않는다.

- 마이크가 열려 있으면 (계속 듣기, 누르는 동안) 수음과 같은 출력. 블루투스에서는 통화 음질이다. 미디어로 내려면 마이크를 닫아야 해서 1초 가까이 못 듣고, 곧 올 답변 때 통화↔미디어를 한 번 더 오가게 된다
- 마이크가 닫혀 있으면 (버튼) 답변과 같은 길. 미디어 우선이면 재생 전용 출력에 무음 0.3초를 앞에 둔다
- 답변 재생 중이면 그 답변의 출력. 답변이 시작되거나 끝나면 남은 확인음은 버린다. 답변의 앞 무음은 따로 있어 첫 음절에 영향이 없다

### 목소리 디자인 · 저장

`🎛 목소리 디자인…` 창 (지금 엔진으로 미리 들음):

- **기본 목소리**: 엔진의 기본 목소리 목록(한국어 Seoyeon·Minjun 등 27~30개), ▶ 로 원본 듣기
- **섞기**: 두 목소리를 화자 임베딩 구면 보간(slerp, `speaker_blend_*`)으로. 임베딩 모드로만 말함
- **내 음성**: 파일 올리기나 녹음(30초까지). 브라우저에서 모노 44.1kHz wav 로 바꾸고 작으면 키움. 엔진에 올려(`POST /v2/speakers`) 화자로 바꿈
- **조절**: 언어, 화자 방식(reference: 참고 음성을 이어 말하듯 / embedding: 임베딩만), 말 빠르기·크기(`condition_values`, 체크포인트의 condition rows: `speaking_rate` UTF-8 바이트/초, `loudness` LUFS), temperature, speaker CFG, seed. 스티어링 번들(`steer.gguf`)이 있는 엔진이면 `controls` 슬라이더도 나옴 (지금 받은 모델엔 둘 다 없음)
- **캐릭터가 말하기**: 시험 대사를 캐릭터가 입 모양까지 그대로 말함 + TTFA·RTF·seed
- **저장**: 카디널 서버 목소리 저장소로. `지금 캐릭터 목소리로` 를 켜 두면 바로 지금 보는 채널의 캐릭터 목소리가 됨. 저장한 목소리는 같은 창에서 캐릭터로·고치기·지우기, 패널의 `캐릭터 목소리` 에서 채널마다 고름 (서버에 저장이라 어느 브라우저에서나 같음)

저장소 (`CARDINAL_STAGE_TTS_VOICES`, 기본 `~/.cardinal/stage-tts/voices/`):

```
voices/<id>/voice.json     # 레시피: name, source({type: default, label} | {type: blend, a, b, t} | {type: clip}),
                           #   language, speaker_mode, condition_values, controls, params, test_text, embedding(192개 숫자)
voices/<id>/reference.wav  # 내 음성일 때 참고 음성
voices/active.json         # {"id": 기본 목소리, "by_channel": {"agy": …, "codex": …}} (by_channel 은 없어도 됨)
```

**채널별 목소리**: claude(아로나)는 기본 목소리를 쓰고, agy(프라나)·codex 는 따로 고를 수 있음. 안 고르면(또는 고른 목소리를 지우면) 기본을 따라감. 대사는 보고 있는 채널이 아니라 **그 답이 온 채널**의 목소리로 읽음 (모든 채널 읽기를 켰을 때도). `PUT /api/stage/voices/active` `{id}` 는 기본만, `PUT /api/stage/voices/active/{agy|codex}` `{id}` 는 그 채널만 바꿈 (`id: null` = 다시 기본). `GET /api/stage/voices` 는 `active` 와 `by_channel` 을 같이 줌.

저장할 때 늘 화자 임베딩을 같이 넣음 (기본 목소리는 `GET /v2/speakers/{id}/embedding`, 섞기는 브라우저에서 slerp, 내 음성은 엔진이 만든 것). 쓸 때 엔진마다:

| 목소리 | 호스트 | 기기 |
| --- | --- | --- |
| 기본 | 같은 이름의 기본 목소리 id (두 엔진이 같은 id) | 같음 |
| 섞기 | 임베딩을 `.npy` 로 올림 → 임베딩 모드 | 같음 |
| 내 음성 | `reference.wav` 를 올림 (reference 모드 됨) | 임베딩을 `.npy` 로 올림 (음성 → 화자 변환 모델 ~2.7GB 를 안 받게) |

올린 id 는 브라우저가 기억하고, 엔진이 다시 켜져서 모르는 id 라고 하면(400) 다시 올리고 한 번 더 함. zonos3-server 는 올린 목소리를 `X-TTS-Session-ID` 별로 두는데 카디널이 `cardinal-stage` 로 고정해서 넘김.

### 준비

**호스트 엔진** (CPU, 4코어 이상 권장. i5-13600KF 에서 RTF ~0.25, 동시 4줄까지 실시간):

```bash
# ZONOS3-Mini 저장소의 servers/ggml 빌드와 GGUF (backbone-ptq.gguf, zac-keep2.gguf, spk-encoder.gguf)가 있다고 치고
cd ZONOS3-Mini/servers/ggml
./build/zonos3-server gguf/backbone-ptq.gguf --cpu --zac-cpu --host 127.0.0.1 --port 1919 --batch 4 \
  --tts-default-voices-dir ../../assets/default_voices --spk-encoder gguf/spk-encoder.gguf
```

카디널이 띄우고 끄게 하려면 `CARDINAL_STAGE_TTS_CMD` 에 위 명령, `CARDINAL_STAGE_TTS_CWD` 에 작업 폴더. 서버가 시작할 때(그리고 요청이 왔는데 답이 없을 때) 그 주소가 답하지 않으면 띄우고, 카디널이 꺼질 때 같이 끔. 로그는 `~/.cardinal/stage-tts/zonos3-server.log`. 이미 그 주소에서 답하는 서버가 있으면 그걸 씀.

**기기 엔진** (WebGPU, https 또는 localhost 에서만):

```bash
# 엔진 빌드 (ZONOS3-Mini 저장소)
pnpm install && pnpm --dir servers/web build
mkdir -p ~/.cardinal/stage-tts && cp -r servers/web/dist ~/.cardinal/stage-tts/engine
# 모델 조각 (HF Zyphra/ZONOS3-Mini 의 web/). 내 음성을 기기에서 화자로 바꾸려면 encoder·teacher 도
hf download Zyphra/ZONOS3-Mini --include 'web/backbone/*' 'web/zac/*' 'web/voices/*' 'web/companions/*' 'web/laci/*' 'web/spk/*' \
  --local-dir ~/.cardinal/stage-tts/hf
ln -s hf/web ~/.cardinal/stage-tts/models
```

`/stage-tts/*` 도 API 토큰을 요구함. 워커가 헤더를 못 붙여서 스테이지 페이지가 `cardinal_token` 쿠키(경로 `/stage-tts`)를 심음.

설정 (환경변수):

| 변수 | 기본 | |
| --- | --- | --- |
| `CARDINAL_STAGE_TTS_URL` | `http://127.0.0.1:1919` | 호스트 zonos3-server. 빈 값이면 호스트 끔 |
| `CARDINAL_STAGE_TTS_CMD` | 없음 | 있으면 카디널이 zonos3-server 를 띄우고 끔 |
| `CARDINAL_STAGE_TTS_CWD` | 없음 | 위 명령의 작업 폴더 |
| `CARDINAL_STAGE_TTS_ENGINE` | `~/.cardinal/stage-tts/engine` | `engine.js`, `worker.js`, `codec-worker.js` |
| `CARDINAL_STAGE_TTS_MODELS` | `~/.cardinal/stage-tts/models` | 모델 조각 (`backbone/`, `zac/`, `voices/` …) |
| `CARDINAL_STAGE_TTS_VOICES` | `~/.cardinal/stage-tts/voices` | 저장한 목소리 |

`GET /api/stage/tts/status` 가 호스트가 답하는지·카디널이 띄웠는지, 기기 엔진 파일·모델이 있는지 알려줌.

시험용: `localStorage` `cardinal.stage.tts.forceDevice=1` 이면 소프트웨어 WebGPU(SwiftShader)여도 기기 엔진을 씀 (GPU 없는 헤드리스에서 연결 확인용, RTF ~70 이라 실제로는 못 씀). 개발자 도구에서 `tts.state`, `tts.setMode('host')`.

## 표정 번호

직접 하나씩 띄워서 붙인 이름. 관리자 프롬프트에도 같은 목록이 있음.

| 번호 | 표정 | 번호 | 표정 |
| --- | --- | --- | --- |
| 00 | 기본 미소 | 17 | 어지러움 (소용돌이 눈) |
| 01 | 미소 (깜빡임) | 18 | 부끄러워 외침 (> <, 홍조) |
| 02 | 놀람 (입 동그랗게) | 19 | 부끄러운 당황 |
| 03 | 눈웃음 (기쁨) | 20 | 밝게 말하기 |
| 04 | 당황 (땀) | 21 | 설렘 (반짝 눈, 하트) |
| 05 | 삐짐 (주황 헤일로) | 22 | 결의 (반짝 눈) |
| 06 | 울먹 | 23 | 졸음 (침) |
| 07 | 곤란 (이 악묾) | 24 | 하품 |
| 08 | 신나서 말하기 | 25 | 깨달음 (반짝 눈, 놀람) |
| 09 | 난감한 웃음 | 26 | 시큰둥 |
| 10 | 한숨 (눈 감고) | 27 | 투덜 |
| 11 | 아주 기쁨 (하트 헤일로) | 28 | 경악 (흰 눈) |
| 12 | 아야 (> <) | 29 | 어지러움 + 홍조 |
| 13 | 뿌듯 (눈 감고 미소) | 30 | 어지러움 + 땀 |
| 14 | 뾰로통 | 31 | 밝은 미소로 말하기 |
| 15 | 곤란 | 32 | 활짝 웃음 |
| 16 | 부끄러운 당황 (땀) | 99 | 차분히 눈 감음 |

## 카디널 타일 화면에 끼우기

콘솔의 `⊞ 타일` 화면에서 `🎭 스테이지 칸` (또는 칸 드롭다운의 `🎭 스테이지`)을 고르면 세션 칸들과 나란히 스테이지가 뜸. `/?embed=1` 을 `iframe` 으로 끼우는 방식이라 기능은 같고, 콘솔로 가는 링크만 숨김. 자세한 건 [웹 UI](web-ui.md#타일-배치-화면-쪼개기).

## 앱으로 설치 (PWA)

스테이지는 PWA 라서 (콘솔 `/console` 도 같은 방식으로 따로 설치됨: `web/public/cardinal.webmanifest`, 같은 서비스 워커) 안드로이드 Chrome 등에서 "앱 설치 / 홈 화면에 추가"로 설치할 수 있다 (설치하면 주소창 없이 스테이지가 바로 열림).

- **HTTPS 또는 `localhost` 에서만 설치됨** (브라우저 규칙). `http://wgnw.worker.ai:16050` 같은 http 주소는 일반 웹페이지로만 동작. 폰에서 쓰려면 HTTPS 로 내보내야 함 (예: Tailscale serve/funnel, Cloudflare Tunnel)
- 메타데이터: `web/public/stage.webmanifest` (이름·`start_url=/`·`scope=/`·`display=standalone`·테마색·아이콘 192/512/maskable), iOS 용 `apple-touch-icon.png` 와 메타 태그는 `web/index.html`
- 주소를 옮기기 전에 설치한 앱: `id` 는 그대로 둬서(`/stage`, 콘솔은 `/`) 같은 앱으로 이어짐. 전에 깔아 둔 콘솔 앱(Cardinal)은 여는 주소가 `/` 라 스테이지가 먼저 뜨고, 그 앱에서 콘솔을 한 번 열면 브라우저가 새 여는 주소(`/console`)를 받아 감
- `web/public/sw.js`: 설치 조건용 서비스 워커. 해시 붙은 `/assets/*` 와 아이콘만 캐시하고 페이지·API·웹소켓·`/stage-assets` 는 항상 네트워크로 (서버 상태·토큰이 낡아 보이면 안 되므로). 앱 코드를 바꿔도 해시가 달라져 새로 받음
- 오프라인에서는 서버에 붙어야 쓸 수 있어서 동작 안 함 (설치 가능하게만 한 것)

## 안드로이드 앱

[`mobile/`](../mobile/README.md). 이 페이지를 그대로 띄우되, 음성을 쓰는 동안은 화면이 꺼져도 듣고 말한다. 브라우저와 PWA 는 화면이 꺼지면 멈출 수 있다. 페이지는 `stage-page/app.ts` 로 마이크·답 대기·재생 중인지와 보고 있는 채널만 앱에 알린다.

앱을 닫아 두어도 답변과 먼저 보낸 말(`router_send`)이 팝업 알림으로 온다. 앱의 서비스가 이 페이지와 같은 `/ws/stage` 에 직접 붙어 받고, 구글 푸시는 쓰지 않는다. 알림을 누르면 `/?channel=<채널>` 처럼 그 채널이 열린다 (앱은 아직 `/stage?channel=…` 로 열고 서버가 넘겨 줌). 언제 안 오는지는 [mobile/README.md](../mobile/README.md) 의 "언제까지 오나".

## 내가 보낸 말 표시

보낸 말(글·음성 모두)을 (대화 패널이 접혀 있는 동안) 입력창 오른쪽 위 작은 칸에 잠깐(글자 수에 따라 4~15초) 보여 준다. 음성이 글자로 제대로 바뀌어 보내졌는지 바로 볼 수 있음.

## 파일

| 파일 | |
| --- | --- |
| `web/index.html`, `web/src/stage-page/` | 페이지 (`main.ts` 연결·입력·채널·캐릭터 전환, `chat.ts` 대화 목록, `drive.tsx` 드라이브 패널, `attach.ts` 입력창 첨부, `files.ts` 끌어다 놓기·붙여 넣기, `viewer.ts` 미리보기 창, `modal.ts` 겹치는 창, `console.ts` 콘솔 오버레이 (콘솔 쪽은 `web/src/embed.ts`), `notify.ts` 안 보는 사이 알림, `mic.tsx`·`voice.tsx` 음성 입력, `lines.ts` 답 → 대사, `arona.ts`·`prana.ts` 캐릭터 설정, `stage.css`) |
| `web/src/stage-page/wake.ts` | 호출어: 이름으로 시작하는지 (자모로 풀어 비슷한 것까지) |
| `web/src/stage-page/tts/` | 목소리: `backend.ts` 엔진 둘(기기·호스트)·스트리밍 생성·wav/npy/slerp, `player.ts` 빈틈 없는 PCM 재생(입 모양), `manager.ts` 엔진 고르기·대사 생성 큐·끊기, `voices.ts` 목소리 저장소·엔진별 화자 필드, `panel.tsx` 패널 줄, `designer.tsx` 목소리 디자인 창 |
| `server/cardinal_server/stage_tts.py` | 호스트 TTS 프록시(스트리밍 그대로), zonos3-server 띄우기·끄기, 목소리 저장소 |
| `web/src/asr/` | `route.ts` 마이크 여닫기와 미디어·통화 출력·확인음 출력, `listen.ts` 수음·재생 중 대기, `endpoint.ts` 말끝 판정, `vad.worker.ts` 음성 감지, `live.worker.ts` 실시간 받아쓰기·Smart Turn, `worker.ts` 최종 전사, `tinyasr.ts`·`tinyasr-packs.ts` TinyASR 연결부와 받을 파일 목록 |
| `web/src/stage/` | BA-REA 캐릭터 스테이지 모듈 (`src/` 그대로 + `panelToggle.ts`). 고칠 땐 BA-REA 쪽과 맞출 것 |
| `web/vite.config.ts` | `index.html`(스테이지)·`console.html`(콘솔) 빌드 입력, `/stage` → `/` (launch.sh 는 vite 가 페이지를 줌), 개발 서버 `/stage-assets`·`/stage-tts` 프록시 |
| `server/cardinal_server/channel/stage_adapter.py` | 스테이지 채널 어댑터: 보내기, 첨부, 연결 상태, 화면에 줄 기록 |
| `server/cardinal_server/stage.py` | 기본 라우트, 예전 기록 옮기기 |
| `server/cardinal_server/app.py` | `/ws/stage`, `/api/stage`, `/api/stage/uploads`, `/api/stage/drive/…`, `/api/stage/files/…`(옛 첨부), `/api/stage/admin/revive`, `/`, `/console`, `/stage`(넘기기), `/stage-assets/…`, `/stage-tts/{engine,models}/…`, `/api/stage/tts/…`, `/api/stage/voices…` |
| `server/cardinal_server/sdk.py`, `src/session.ts` | 관리자 프롬프트의 스테이지 규칙·표정 목록 |
| `server/cardinal_server/config.py` | `CARDINAL_STAGE_ASSETS`, `CARDINAL_STAGE_UPLOADS`, `CARDINAL_STAGE_MAX_FILE_MB`, `CARDINAL_STAGE_TTS_*` |

## 확인한 것

채널로 바꾼 뒤 (격리 서버 + 헤드리스 Chromium, 세션은 가짜라 **실제 모델이 답하는 것까지는 안 봄**):

- 말하기 → 이벤트 전달 → MCP `reply` → 화면·음성 요청. `router_send` 로 먼저 보낸 글도 화면·음성 요청·`event_history` 에 나옴
- 보통 워커를 `agy` 채널에 라우트로 붙여 왕복. 안 고른 채널의 글은 소리 없이 빨간 점만. 연결 없는 채널은 `전달 실패`
- 새로고침하면 채널별 기록이 그대로 나오고 다시 읽지 않음
- 드라이브 패널: 두 패널 폭·높이 같음, 글·그림 미리보기, 세션이 만든 파일 바로 보임, 1440·900·390px 접힘 동작
- 실제 `stage-history.jsonl` 사본(254줄)으로 옮기기: 이벤트 253(claude 179, agy 74), 답 252, 두 번째 실행은 0건, 원본 그대로

그 전 버전에서 (음성은 그대로라 지금도 해당):

- 확인음: 헤드리스 Chromium 에서 나가는 소리를 가짜 마이크로 되먹여, 전송 뒤에 울리고 다시 인식되지 않음을 확인했다 (수음 막기를 빼면 확인음이 한 번 더 전송됨). 말하는 중 미루기, 답변과 겹침, 낮은 음, 끄기, 버튼 모드의 미디어 출력도 검사했다. 음성 감지와 인식은 모의다. **실제 폰·블루투스의 크기와 지연은 들어 봐야 한다.**
- 소리 출력: 헤드리스 Chromium 에서 가짜 마이크·`audioSession` 으로 미디어 우선의 순서(마이크 닫기 → 0.5초 → playback → 소리 → 마이크 다시 열기), 줄 사이에 다시 열지 않음, 재생 중단, 재시도, 권한 거부, 누르는 동안, 기존 방식을 검사했다. **실제 출력이 A2DP 로 바뀌는지는 폰에서 봐야 한다.**
- 음성 입력은 헤드리스 Chromium에서 가상 마이크로 확인했다. 0.95초가량 쉰 한국어 문장은 한 번만 전송되고 분리한 두 문장은 각각 전송됐다. 재생 중 잡음과 발화는 전송되지 않았다. 수동 중단, 지연 문단, 재생 후 듣기 복귀, 버튼 녹음과 `Space`도 검사했다. 실제 휴대폰과 시끄러운 방에서의 품질은 별도 확인이 필요하다.
- 호출어: 이름 없는 말 → 이름만 → 이름 없는 부탁 순으로 넣어 봄 → 첫 말은 "이름을 안 불러서 안 보냄", 이름만 부르니 아로나가 "네, 선생님! 말씀하세요.", 이어서 한 "지금 몇 시인지 알려줘"는 이름 없이 보내져 답이 말풍선으로. 답이 끝나고 8초 뒤 다시 `💤 대기`. 이름 맞추기는 13가지 문장으로 따로 확인 ("아론아 …", "아로나야 …", "헤이 아로나, …", "아 로나 …" 은 받고 "아니야 …", "아라 …", "Corona …" 는 안 받음)
- 목소리 (임시 홈·포트 7891 서버, 이 컴퓨터의 zonos3-server :1919, 헤드리스 Chrome + puppeteer):
  - 호스트 프록시: curl 로 `/api/stage/tts/v2/generate` 스트리밍 → 첫 조각 ~145–180ms (직접 붙으면 ~130ms), 12조각으로 나눠 옴 (쌓지 않음). `/v2/edit` 같은 다른 경로는 404, `/stage-tts/models/../..` 는 404
  - 페이지(호스트): 대사 두 줄을 감독 큐에 넣음 → 두 줄 다 말하고 끝남, TTFA ~130–280ms, RTF ~0.27. 세 줄 넣고 1.2초 뒤 끊기 → 셋 다 interrupted, 생성 대기 0
  - 목소리 디자인 UI: 섞기(Seoyeon + Sakura, 말 빠르기 켬) → 캐릭터가 말하기(TTFA 750ms, RTF 0.35) → 저장·캐릭터로. 내 음성(15.5초 wav 파일 올리기) → 저장(reference.wav + 임베딩 192). 둘 다 저장소에서 골라 대사로 말함 (내 음성 첫 줄은 참고 음성 올리기까지 TTFA 2.2초, 섞기는 임베딩 .npy 올려 TTFA 128ms)
  - 모르는 화자 id 로 생성하면 zonos3-server 가 400 "Unknown cached speaker id" → 클라이언트가 다시 올리고 한 번 더 하는 경로. **실제로 zonos3-server 를 다시 켜서 확인하진 않음** (메모리가 모자라 두 번째 서버를 못 띄움)
  - `CARDINAL_STAGE_TTS_CMD`: 가짜 서버(`python3 -m http.server`, `/v2/health` 만)로 띄우기·상태(`managed/running`)·카디널 끌 때 같이 꺼짐 확인. 진짜 zonos3-server 로는 안 해 봄
  - 기기 엔진: 이 컴퓨터는 디스플레이가 없고 GPU 메모리가 거의 차 있어 헤드리스 Chrome 이 SwiftShader(소프트웨어)만 받음 → 자동은 "소프트웨어 WebGPU" 로 보고 호스트를 씀 (의도대로). `forceDevice` 로 강제하면 쿠키 인증으로 모델 ~921MB 를 받아 엔진을 올리고(~99초), `localFetch` 로 목록(27개)·스트리밍 생성까지 됨 (RTF 69). **실제 GPU 에서 속도·소리 품질·자동 전환(RTF ≤ 0.6)은 확인 못 함**
  - 소리를 사람 귀로 들어 보진 않음 (헤드리스). 입 모양(레벨 미터)도 눈으로는 안 봄
- 실제 폰(터치·화면 키보드)에선 아직 안 해 봄
