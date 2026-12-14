# 관리자 세션

[English](admin-session.en.md) · 관련: [SDK 모드](sdk-mode.md), [카디널 MCP](mcp.md), [서버](server.md)

카디널 설치 전체를 맡는 **관리자 세션**. 기본 백엔드(`CARDINAL_ADMIN_BACKEND=tmux`)는 SDK 모드가 아닌 **일반 tmux 다중화 관리자(`claude` + `agy` + `codex` 세션)** 로 뜨며, `CARDINAL_ADMIN_BACKEND=sdk`(+ `--sdk`)로 두면 기존 단일 SDK 관리자 모드로 동작한다.

## 다중화 tmux 관리자 (기본, `CARDINAL_ADMIN_BACKEND=tmux`)

- 서버가 시작되면(SDK 모드 여부와 무관) 같은 작업 폴더(카디널 저장소)에 tmux 마스터 세션을 띄움:
  - `<CARDINAL_ADMIN>-claude` (기본 `cardinal-claude`, Claude Code)
  - `<CARDINAL_ADMIN>-agy` (기본 `cardinal-agy`, Antigravity CLI)
  - `<CARDINAL_ADMIN>-codex` (기본 `cardinal-codex`, OpenAI Codex CLI. `codex` 가 PATH 에 없으면 이것만 건너뜀. [codex 세션](session-system.md#codex-세션-codex))
- 이미 존재하면 `cardinal revive`로 기존 대화를 이어서 되살리고, 없으면 `--admin --admin-base <base> --trust`로 생성함
- **공유 작업 공간·기록**: 세 세션 모두 작업 폴더는 카디널 저장소, 공유 드라이브 폴더는 `/sessions/<base>` (기본 `/sessions/cardinal`, `NOTES.md`와 자동 기록 `stage-history.md`·`stage-history.jsonl` 공유). `--add-dir`로 드라이브와 `~/.cardinal` 접근 허용
- **권한·보호**: 모두 `/mcp/admin` 권한을 가지며, 예약 이름(`<base>`, `<base>-claude`, `<base>-agy`, `<base>-codex`)은 다른 세션에 쓸 수 없고 `purge`·다른 세션의 `session_kill`이 차단됨
- **교차 선택 및 승계**:
  - 최초 기본값은 `claude`, 요청 시 에이전트 명시 선택 또는 이전 마지막 사용 세션(`~/.cardinal/admin_state.json`) 유지
  - `claude` 턴에서 사용량/한도 소진(응답 또는 tmux 화면 배너)이 감지되면 `agy`로 자동 전환하고 직전 공유 대화·진행 맥락과 `/sessions/<base>/NOTES.md`·`stage-history.md` 경로를 `[인수인계]` 헤더로 전달해 작업을 이어감
  - `codex` 는 스테이지 버튼·`agent: codex` 로 **직접 고르거나 수동 인수인계**(`POST /api/stage/admin/handover`)로 넘겨받는 대상. 한도 소진 자동 승계는 `claude → agy` 만

## 단일 SDK 관리자 (`CARDINAL_ADMIN_BACKEND=sdk`)

- `--sdk`와 함께 `CARDINAL_ADMIN_BACKEND=sdk`를 줄 때만 사용. 이름은 `cardinal` (`CARDINAL_ADMIN`으로 바꿈, `CARDINAL_ADMIN=0`이면 끔)
- 처음 켤 때 세션 기록(행)을 만들고, 그 뒤로는 **그 행 하나를 계속 씀** → 카디널 세션 ID(`id`)도 claude 대화 ID(`claude_session_id`)도 안 바뀜
- 서버가 요청을 받기 시작하면 이어서 띄움 (`resume_on_start`와 같은 길, 카디널 MCP 에 붙어야 해서)
- 같은 이름의 SDK 세션이 이미 있으면 그걸 관리자로 바꿔서 이어감. tmux 세션이 그 이름을 쓰고 있으면 경고만 남기고 안 띄움
- 역할은 `master`, 작업 폴더는 카디널 저장소, `sdk_options`에 `admin: true`, `resume_on_start: true`
- 대화 파일(`~/.claude/projects/…/<ID>.jsonl`)이 없어졌으면 **같은 ID 로 새 대화**를 시작함 (ID 유지). 이어가기 자체가 실패하면(파일 손상 등) 새 ID 로라도 뜸 (서버가 켜져 있는 동안 관리자는 있어야 해서)

## 다른 세션과 다른 점

| | 관리자 | 보통 마스터 |
| --- | --- | --- |
| 카디널 MCP | `/mcp/admin` (마스터 도구 + 아래 관리 도구) | `/mcp/master` |
| 시스템 프롬프트 | 마스터 프롬프트 + 관리자 프롬프트 (저장소·데이터 위치, 지킬 것) | 마스터 프롬프트 |
| 읽을 수 있는 폴더 | 저장소 + 드라이브 + 카디널 데이터(`~/.cardinal`: DB, 로그) | 작업 폴더 + 드라이브 |
| 지우기 (`purge`) | 안 됨. 끄기(kill)만 되고, 서버를 다시 켜면 이어서 뜸 | 됨 |
| 새 대화로 다시 띄우기 (`resume=false`) | 안 됨 (같은 대화를 이어감) | 됨 |
| 다른 세션이 `session_kill` | 안 됨 (사람만 웹 UI/API 로) | 마스터가 할 수 있음 |
| 이름 | 예약됨. 다른 세션은 이 이름으로 못 만듦 | |

캐릭터로 말 걸기: [스테이지](stage.md) (`/stage`).

웹 UI 에는 `admin` 배지가 붙고, `GET /api/health`에 `admin: {name, state, alive}`가 나옴. 세션 행에는 `admin: true`.

## 관리 도구 (`/mcp/admin`에만)

| 도구 | 하는 일 |
| --- | --- |
| `session_restart` | 끝난 세션 다시 띄우기. SDK 는 `resume=true`(기본)면 대화 이어서, tmux 는 tmux 가 없어진 것만 같은 대화로 (`cardinal revive`) |
| `route_list` | 채널 라우트 목록 (`session`을 주면 그 세션 것만). 각 줄에 세션 이름 |
| `route_add` | 라우트 추가 (`session`, `platform`, `channel`, `trigger`, `match`, `auto_reply`, `allow_bots`, `history`, `history_source`, `allow_send`) |
| `route_delete` | 라우트 지우기 (`route_id`) |
| `server_status` | 서버 주소, SDK 모드, 채널 연결 상태, 세션 수 |
| `event_list` | 최근 채널 이벤트와 전달·답장 결과 |

그 밖에 마스터 도구(세션 만들기·보내기·기다리기·보고·끄기, 화면·키, 질문 답하기)와 드라이브 도구는 그대로.

`/mcp/admin`은 부른 세션이 관리자인지(이름 + `admin` 옵션 + SDK + master) 확인해서 아니면 403.

## 오래 사는 세션이라

- 대화가 길어지면 Claude Code 가 앞부분을 요약함. 프롬프트에서 오래 기억할 것을 드라이브 `/sessions/cardinal/NOTES.md`에 적고 일 시작할 때 다시 읽으라고 시킴
- 서버 끄기·다시 띄우기(`launchctl`, `autostart.sh`), 카디널 소스 수정·커밋·푸시는 **사람이 시킬 때만** 하라고 프롬프트에 넣음 (서버를 끄면 자기도 꺼지고, 서버는 체크아웃된 코드로 돎)
- 다른 세션 끄기·라우트 지우기 전에는 사람이 시킨 일인지 확인하라고 함

## 파일

| 파일 | |
| --- | --- |
| `server/cardinal_server/admin.py` | 다중화 tmux 관리자(`AdminManager`): `claude`+`agy`+`codex` 생성·복구, 선택 유지, 공유 기록(`stage-history.md`), 한도 소진 감지·자동 승계 |
| `server/cardinal_server/sdk.py` | `ADMIN_PROMPT`, `SdkManager.ensure_admin` (`CARDINAL_ADMIN_BACKEND=sdk` 전용) |
| `server/cardinal_server/mcp_server.py` | `/mcp/admin`, 관리 도구, tmux/SDK 관리자 판별 및 `session_kill` 막기 |
| `server/cardinal_server/sessions.py` | 관리자 예약 이름·`purge` 보호, `restart` (sdk/tmux 공통) |
| `server/cardinal_server/config.py` | `CARDINAL_ADMIN`, `CARDINAL_ADMIN_BACKEND` |
| `server/cardinal_server/app.py` | `/ws/stage`, `/api/stage/admin/*`, `/api/health`의 `admin`, 세션 행 `admin` |
| `src/session.ts`, `src/cli.ts`, `src/store.ts` | tmux 관리자 세션 생성(`--admin`, `--admin-base`), `/mcp/admin` 연결, 관리자·스테이지 프롬프트 |

## 확인한 것

임시 홈·포트 7889 서버로:

- 처음 켤 때 `cardinal` 행을 만들고 자동으로 뜸 (`idle`), health 에 `admin` 나옴
- `purge`, 같은 이름으로 만들기, `resume=false` 다시 띄우기 → 전부 400 과 이유
- 관리자에게 `server_status`·`route_list`·`session_list`를 부르게 함 → 잘 됨 (`session_list`에 `admin: true`)
- 서버 껐다 켜기 → 행 ID·claude 대화 ID 그대로, 바로 전 대화를 기억함
- 보통 마스터 세션 키로 `/mcp/master` 200, `/mcp/admin` 403. 관리자 키로 `tools/list` 하면 관리 도구 6개가 더 있음
- 대화 파일을 치우고 서버 다시 켜기 → "같은 ID 로 새 대화" 경고 후 같은 claude 대화 ID 로 뜨고 대답함
