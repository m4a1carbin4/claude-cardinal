# 관리자 세션

[English](admin-session.en.md) · 관련: [SDK 모드](sdk-mode.md), [카디널 MCP](mcp.md), [서버](server.md)

카디널 설치 전체를 맡는 **관리자 세션**. 기본 백엔드(`CARDINAL_ADMIN_BACKEND=tmux`)는 SDK 모드가 아닌 **일반 tmux 다중화 관리자(`claude` + `agy` + `codex` 세션)** 로 뜨며, `CARDINAL_ADMIN_BACKEND=sdk`(+ `--sdk`)로 두면 기존 단일 SDK 관리자 모드로 동작한다.

## 다중화 tmux 관리자 (기본, `CARDINAL_ADMIN_BACKEND=tmux`)

- 서버가 시작되면(SDK 모드 여부와 무관) 같은 작업 폴더([관리자 폴더](#관리자-폴더-cardinaladmin))에 tmux 마스터 세션을 띄움:
  - `<CARDINAL_ADMIN>-claude` (기본 `cardinal-claude`, Claude Code)
  - `<CARDINAL_ADMIN>-agy` (기본 `cardinal-agy`, Antigravity CLI)
  - `<CARDINAL_ADMIN>-codex` (기본 `cardinal-codex`, OpenAI Codex CLI. `codex` 가 PATH 에 없으면 이것만 건너뜀. [codex 세션](session-system.md#codex-세션-codex))
- 이미 존재하면 `cardinal revive`로 기존 대화를 이어서 되살리고, 없으면 `--admin --admin-base <base> --trust`로 생성함
- **공유 작업 공간·기록**: 세 세션 모두 작업 폴더는 관리자 폴더, 공유 드라이브 폴더는 `/sessions/<base>` (기본 `/sessions/cardinal`, `NOTES.md` 공유. `stage-history.*` 는 예전 스테이지 기록 보관용). `--add-dir`로 드라이브·`~/.cardinal`·저장소(codex 제외) 접근 허용
- **권한·보호**: 모두 `/mcp/admin` 권한을 가지며, 예약 이름(`<base>`, `<base>-claude`, `<base>-agy`, `<base>-codex`)은 다른 세션에 쓸 수 없고 `purge`·다른 세션의 `session_kill`이 차단됨
- **스테이지 연결**: 뜰 때 자기 [스테이지](stage.md) 채널(`claude` / `agy` / `codex`)에 기본 라우트가 붙음. 말을 주고받는 건 다른 채널과 같고(`[cardinal:event …]` → `reply`), 대화 기록도 채널마다 따로
- **승계는 사람이**: claude 한도 소진 시 agy 로 넘기던 자동 승계와 `[인수인계]` 요약은 없음. 스테이지에서 `agy · 프라나` 버튼으로 채널을 바꿔 말하고, 세션끼리는 `NOTES.md` 와 `channel_post` 로 넘김

## 관리자 폴더 (`~/.cardinal/admin`)

tmux 관리자 세션들의 고정 작업 폴더. 코드 저장소(라이브 체크아웃)가 아니라 여기서 뜨고, 셋이 같은 규칙과 작업 기록을 씀. 위치는 `CARDINAL_ADMIN_HOME` 으로 바꿈 (기본 `$CARDINAL_HOME/admin`).

```
~/.cardinal/admin/
  AGENTS.md            공통 규칙. codex·agy 가 바로 읽음
  CLAUDE.md            claude 용. @AGENTS.md 로 가져오기만 함
  work/FORMAT.md       기록 형식
  work/registry.json   작업의 지금 상태 {"version":1,"updated_at":…,"tasks":[…]}
  work/history.jsonl   바뀐 일을 한 줄씩 덧붙이는 이력
  .profile.json        서버가 마지막으로 쓴 규칙 파일의 해시
```

- **규칙 요약**: 관리자는 관리·분석·제안을 맡고, 따로 요청이 없으면 주요 작업은 워커에게 맡김. 요청은 먼저 분류하고, 스테이지 요청은 작업보다 답변이 먼저. 기록에 관련된 진행 중 작업이 있으면 그 세션에 이어 맡기고, 새 분류이거나 동시에 돌릴 일일 때만 새 워커를 만듦
- **원본**: `server/cardinal_server/admin_profile/*.tmpl`. 경로·세션 이름은 만들 때 실제 값으로 채움
- **준비와 갱신**: 서버가 관리자 세션을 확인할 때마다(서버 시작, 스테이지에서 되살리기) 폴더를 맞춤
  - 없는 규칙 파일은 만듦 (지워도 다시 생김)
  - 서버가 쓴 그대로인 파일은 원본이 바뀌면 갱신됨. **사용자가 고친 파일은 안 건드림** (원본으로 돌아가려면 그 파일을 지우면 됨)
  - `registry.json`·`history.jsonl` 은 없을 때만 빈 것으로 만들고, 있으면 내용이 깨졌어도 안 씀
- **읽을 수 있는 폴더**: claude·agy 에는 드라이브·카디널 데이터·저장소를 `--add-dir` 로 줌. codex 의 `--add-dir` 은 쓰기 허용 폴더라서 저장소는 뺌 (읽기는 원래 됨)
- **워커의 기본 작업 폴더**: 관리자가 `session_new` 의 `cwd`, `session_new_worktree` 의 `repo` 를 안 주면 관리자 폴더가 아니라 카디널 저장소
- **캐릭터**: 이름·말투·표정 코드는 같이 쓰는 규칙 파일에 안 넣고, 지금처럼 세션마다 시스템 프롬프트로 줌 (`src/session.ts` 의 `MCP_ADMIN_PROMPT`)
- **예전 세션**: 저장소를 작업 폴더로 만들어진 관리자 세션은 되살려도 그 폴더 그대로라 대화와 쌓인 말투가 이어짐. 세션 기록(`sessions/<이름>/`)이 없어 새로 만들 때부터 관리자 폴더에서 뜸
- SDK 관리자(`CARDINAL_ADMIN_BACKEND=sdk`)는 그대로 저장소에서 뜸

### 예전 관리자에서 옮기기

저장소에서 뜨던 관리자의 기록과 작업 내역을 관리자 폴더의 새 세션으로 넘기는 도구. `server/` 에서 실행하고, 세션을 끄거나 띄우지는 않음.

```
python -m cardinal_server.admin_migrate plan   --out DIR            초안: registry.json, history.jsonl, handoff/<세션>.md, review.md
python -m cardinal_server.admin_migrate check  --from DIR           고친 초안 검사
python -m cardinal_server.admin_migrate apply  --from DIR --yes     관리자 폴더에 넣기 (비어 있을 때만)
python -m cardinal_server.admin_migrate backup --agent A --out DIR  세션 기록·DB 사본 (꺼진 세션만, --with-conversation: 대화까지)
```

- `plan` 은 카디널·에이전트 데이터를 읽기만 함. 작업은 채널 메시지·세션·git 에서 뽑은 추정이라 항목마다 `needs_review` 가 달림. 사람이 확인해 `[]` 로 비워야 `apply` 됨
- `handoff/<세션>.md` 에는 그 캐릭터의 실제 스테이지 답 예시, 사용자 선호 후보, claude 자동 메모리, 옛 대화 위치가 들어감. 새 세션이 첫 턴에 읽음
- 초안에는 대화 내용이 들어 있음 (권한 600, 토큰처럼 보이는 값은 가림)
- 전환은 한 세션씩: `cardinal kill <이름>` → `sessions/<이름>/` 을 다른 곳으로 옮겨 둠 (지우지 않음) → 스테이지에서 되살리기. 되돌릴 땐 새 세션을 끄고 그 폴더를 제자리에 놓은 뒤 되살리면 예전 대화로 이어짐. `--purge` 는 되돌릴 수 없으니 쓰지 말 것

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

캐릭터로 말 걸기: [스테이지](stage.md) (메인 화면 `/`).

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
| `server/cardinal_server/admin.py` | 다중화 tmux 관리자(`AdminManager`): `claude`+`agy`+`codex` 생성·복구, 스테이지 기본 라우트, 마지막에 고른 채널 |
| `server/cardinal_server/admin_home.py`, `admin_profile/` | 관리자 폴더 준비·갱신, 규칙 파일 원본 |
| `server/cardinal_server/sdk.py` | `ADMIN_PROMPT`, `SdkManager.ensure_admin` (`CARDINAL_ADMIN_BACKEND=sdk` 전용) |
| `server/cardinal_server/mcp_server.py` | `/mcp/admin`, 관리 도구, tmux/SDK 관리자 판별 및 `session_kill` 막기 |
| `server/cardinal_server/sessions.py` | 관리자 예약 이름·`purge` 보호, `restart` (sdk/tmux 공통) |
| `server/cardinal_server/config.py` | `CARDINAL_ADMIN`, `CARDINAL_ADMIN_BACKEND`, `CARDINAL_ADMIN_HOME` |
| `server/cardinal_server/app.py` | `/ws/stage`, `/api/stage/admin/revive`, `/api/health`의 `admin`, 세션 행 `admin` |
| `src/session.ts`, `src/cli.ts`, `src/store.ts` | tmux 관리자 세션 생성(`--admin`, `--admin-base`), `/mcp/admin` 연결, 관리자·스테이지 프롬프트 |

## 확인한 것

임시 홈·포트 7889 서버로:

- 처음 켤 때 `cardinal` 행을 만들고 자동으로 뜸 (`idle`), health 에 `admin` 나옴
- `purge`, 같은 이름으로 만들기, `resume=false` 다시 띄우기 → 전부 400 과 이유
- 관리자에게 `server_status`·`route_list`·`session_list`를 부르게 함 → 잘 됨 (`session_list`에 `admin: true`)
- 서버 껐다 켜기 → 행 ID·claude 대화 ID 그대로, 바로 전 대화를 기억함
- 보통 마스터 세션 키로 `/mcp/master` 200, `/mcp/admin` 403. 관리자 키로 `tools/list` 하면 관리 도구 6개가 더 있음
- 대화 파일을 치우고 서버 다시 켜기 → "같은 ID 로 새 대화" 경고 후 같은 claude 대화 ID 로 뜨고 대답함
