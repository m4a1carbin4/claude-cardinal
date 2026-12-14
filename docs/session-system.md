# tmux 기반 Claude 세션 시스템

[English](session-system.en.md)

카디널 본체 들어가기 전 바닥 공사. Claude Code 세션 하나 = tmux 세션 하나 (`--agent agy` 면 Antigravity CLI, [아래](#antigravity-세션-agy), `--agent codex` 면 OpenAI Codex CLI, [아래](#codex-세션-codex)), 그걸 CLI/웹소켓/다른 claude 세션에서 만지는 구조.

## 한눈에

```
 사람 (터미널)        브라우저 / 외부          다른 claude 세션 (마스터)
      │                    │                         │ mcp__cardinal__* (/mcp)
      │                    ▼                         │  (서버 없이 띄운 세션은 Bash로 CLI)
      │          cardinal-server (Python) ◀──────────┘
  cardinal CLI             │ cardinal CLI 호출
      └──────────┬─────────┘
                 ▼
          src/session.ts   ← 생성/조회/제어 공통 로직
            │         │
      tmux 명령     ~/.cardinal/sessions/<이름>/meta.json   (이름 ↔ instanceId)
            │       ~/.cardinal/hooks/<instanceId>/        (state.json · events.jsonl)
            ▼         ▲
   tmux 세션 cardinal-<이름>
     └─ claude (--session-id, --settings 훅) ── 훅 → dist/hook.js <훅 폴더> ─┘
```

CLI는 서버 없이 tmux랑 파일만 직접 만짐. 서버(`server/`, Python)는 CLI를 호출하고 파일을 DB로 모음 → [server.md](server.md).

## 파일 구성

| 파일 | 역할 |
| --- | --- |
| `src/paths.ts` | 경로 상수. `CARDINAL_HOME` (기본 `~/.cardinal`), tmux 접두사 `cardinal-` |
| `src/tmux.ts` | tmux 명령 얇은 래퍼 (has/list/kill, capture-pane, send-keys, paste) |
| `src/store.ts` | 세션 기록 파일 읽기/쓰기 |
| `src/hook.ts` | Claude Code 훅. 이벤트 받아서 상태 갱신 |
| `src/session.ts` | 생성, 상태 조회, send/keys/wait, report, kill |
| `src/transcript.ts` | 트랜스크립트(jsonl)를 턴 단위로 파싱 (agy 파일이면 `agy.ts`, codex 롤아웃이면 `codex.ts` 로) |
| `src/agy.ts` | [Antigravity 세션](#antigravity-세션-agy): 카디널 플러그인, `--settings`, 화면 판정, 트랜스크립트 파서 |
| `src/agy-hook.ts` | agy 훅 (플러그인이 부름). 이벤트 받아서 상태 갱신, 첫 입력 때 카디널 안내 넣기 |
| `src/agy-mcp.ts` | agy 용 카디널 MCP 다리 (stdio ⇄ 서버 Streamable HTTP) |
| `src/codex.ts` | [Codex 세션](#codex-세션-codex): `-c` 오버라이드(훅·MCP·안내·신뢰), 화면 판정, 롤아웃 파서 (훅은 `hook.ts` 재사용) |
| `src/reply.ts` | `cardinal reply` (채널 이벤트에 답장, 서버로 전송) |
| `src/cli.ts` | `cardinal` 명령 |
| `bin/cardinal` | CLI 래퍼 스크립트 |

## 세션 만들기

`cardinal new <이름>` 하면 대충 이렇게 돌아감:

0. 작업 폴더: `--cwd <경로>` > **이 CLI를 부른 카디널 세션(마스터)의 작업 폴더** > 고정 워크스페이스 `$CARDINAL_WORKSPACE` (기본 `~/.cardinal/workspace`, 없으면 만듦). 마스터가 `cardinal new`로 워커를 띄우면 마스터 안의 `CARDINAL_SESSION`/`CARDINAL_INSTANCE` 환경변수로 부모를 알아내고 (그 세션 `meta.json`의 instanceId까지 맞아야 인정), 워커 `meta.json`에 `parent: {name, instanceId}`를 남김. `--cwd`를 주면 그 폴더 (있는 디렉터리여야 함, 상대 경로는 호출한 위치 기준). 어느 쪽이든 실제 경로(realpath)로 `meta.json`의 `cwd`에 기록. 경로 검사는 아래 3번에서 예전 기록을 지우기 **전에** 해서, 잘못된 경로를 줘도 같은 이름의 예전 기록은 그대로 남음.
1. 이름 검사 (`[A-Za-z0-9][A-Za-z0-9_-]{0,47}`).
   이후 단계는 전부 **이름별 생성 락**(`sessions/.create-<이름>.lock`, 최대 30초 대기) 안에서 함. 같은 이름 생성은 한 번에 하나씩.
   - 락 안에서 지금 세션 목록을 봄: 같은 이름이 살아 있으면 `이미 있는 세션: <이름> (<상태>)`, 카디널 기록 없이 같은 이름 tmux 세션만 있어도 `이미 있는 tmux 세션`으로 거부. 죽은 세션 기록만 남은 이름은 새로 만듦.
   - 락은 tmux가 뜬 다음에 풂 → 뒤에서 기다리던 같은 이름 요청은 목록에서 앞 세션을 보고 거부됨.
   - 락이 없을 땐 동시에 들어온 두 요청이 둘 다 확인을 통과해서, `meta.json`이 tmux 띄우기에 실패한 쪽 instanceId를 가리킨 채 남았음 (세션이 영원히 `starting`).
2. UUID 두 개 발급: **instanceId** (세션 고유 키, 훅 폴더 이름)와 처음 claude 세션 ID (`--session-id`로 넘김).
3. 같은 이름으로 남은 예전 기록(이름 폴더 + 그 이름이 가리키던 훅 폴더) 지우고,
   `hooks/<instanceId>/` 만들어서 `state.json(starting)` 쓰고, 마지막에 `sessions/<이름>/meta.json` 씀.
4. tmux 실행:
   ```
   tmux new-session -d -s cardinal-<이름> -c <작업 폴더> -x 200 -y 50 \
     "exec env CARDINAL_SESSION=<이름> CARDINAL_INSTANCE=<instanceId> CARDINAL_ROLE=<role> CARDINAL_HOME=... \
        MCP_TOOL_TIMEOUT=3700000 PATH=<repo>/bin:\$PATH \
        'claude' ['--mcp-config' '<카디널 MCP JSON>' '--allowedTools' 'mcp__cardinal'] \
        '--session-id' '<uuid>' '--name' '<이름>' '--settings' '<훅 JSON>' \
        '--append-system-prompt' '<역할 프롬프트>' [claude 인자...] [첫 프롬프트]"
   ```
   `[...]` 부분은 카디널 서버가 떠 있을 때만 ([카디널 MCP](mcp.md#세션에-붙이기)). 명령은 tmux 기본 셸이 `-c`로 돌리는 문자열 하나. 인자는 전부 작은따옴표로 감싸서 따옴표·`$`·백틱·줄바꿈이 그대로 감. 환경변수를 `new-session -e`가 아니라 `env`로 넣는 건 `-e`가 tmux 3.2+에만 있어서 (그 전 버전은 `unknown option -- e`로 실패). `exec`라 pane 프로세스는 바로 claude.
5. `window-size latest` 설정 → 여러 군데서 붙어도 마지막에 만진 쪽 크기 따라감.

4번 tmux 실행이 실패하면 3번에서 쓴 `meta.json`과 훅 폴더를 지우고 `tmux 세션 생성 실패: <tmux 에러>`로 끝냄 (안 뜬 인스턴스를 가리키는 기록이 안 남게).

claude가 종료되면 tmux 세션도 같이 사라짐.

### 작업 폴더와 기록 위치

- **기록 위치는 항상 고정**: `meta.json`(`$CARDINAL_HOME/sessions/<이름>/`)과 훅 폴더(`$CARDINAL_HOME/hooks/<instanceId>/`)는 작업 폴더와 상관없음. 서버가 보는 위치도 이것뿐. 작업 폴더엔 카디널 파일이 하나도 안 생김.
- **작업 폴더는 세션별**: 기본은 고정 워크스페이스, `--cwd`(API는 `cwd`, 절대 경로만)로 바꿀 수 있음. 마스터가 만든 워커는 `--cwd`가 없으면 마스터와 같은 폴더 (이미 신뢰한 폴더라 신뢰 다이얼로그도 안 뜸).
- 서버가 CLI를 부를 땐 `CARDINAL_SESSION`/`CARDINAL_INSTANCE`/`CARDINAL_ROLE`을 지우고 부름. 서버를 카디널 세션 안에서 띄웠어도 웹/API로 만든 세션이 그 세션의 폴더를 물려받지 않게.
- 마스터 도구(`session_new`)로 만들 땐 서버가 `CARDINAL_PARENT_NAME`/`CARDINAL_PARENT_ID`를 넣어서 부르고, CLI가 그걸 `meta.parent`에 적음 (작업 폴더는 서버가 `--cwd`로 따로 넘김).
- claude는 트랜스크립트를 `~/.claude/projects/<작업 폴더 경로에서 영숫자 아닌 건 전부 '-'>/<세션 ID>.jsonl` 에 씀 (`CLAUDE_CONFIG_DIR` 쓰면 그 아래). 카디널은 `meta.json`의 `cwd`(실제 경로)와 훅이 알려준 지금 세션 ID로 이 경로를 계산함 (`transcriptPath()` in `src/paths.ts`). 그래서 작업 폴더가 세션마다 달라도, `/tmp` 같은 심볼릭 링크 경로를 줘도, 세션이 죽은 뒤에도 찾을 수 있음.

### 신뢰 다이얼로그 (처음 쓰는 작업 폴더)

claude는 처음 보는 폴더에서 "이 폴더를 신뢰하냐" 다이얼로그를 띄움. 넘기기 전까지 세션은 `starting`.

- **감지**: 상태가 `starting`이면 화면에 그 다이얼로그가 떠 있는지 확인해서 `trustPrompt: true` + detail `작업 폴더 신뢰 다이얼로그 대기 (<경로>) — cardinal keys <이름> Down Enter`.
- **기다리지 않음**: 사람(또는 `--trust`)이 넘겨야 풀리니까 `new --wait`/`wait`는 바로 돌아오고(`new --wait`는 안내와 함께 exit 1), `send`는 바로 거부함. 서버 전달도 600초 `pending` 대신 즉시 `failed` + 이유.
- **`--trust`** (API `trust: true`): 만들 때 다이얼로그가 뜨면 "Yes, I trust this folder"로 넘김 (최대 20초 기다림, 생성 락 안에서). 명시적으로 줄 때만 동작.
  - 커서(`❯`)가 "Yes" 줄에 온 걸 화면으로 확인한 뒤에만 `Enter`, 아니면 `Down`을 다시 누름. 다이얼로그가 그려진 직후엔 키를 아직 안 받아서, 예전처럼 `Down`·`Enter`를 바로 보내면 `Down`이 씹히고 기본값 "No, exit"가 선택돼 claude가 꺼졌음 (Claude Code 2.1.309에서 3번 중 3번).
  - 같은 방식으로 **"Adding a new directory"** 다이얼로그(`No, exit` / `Yes, add it`)도 넘김. 서버가 워커에 `--add-dir=<웹드라이브>`를 주는데, Claude Code 2.1.327부터 그 폴더가 이 세션에서 처음이면 세션마다 이 다이얼로그가 뜸 (신뢰 다이얼로그와 연달아 뜰 수도 있음). 이 다이얼로그는 `Down`이 돌아가서(Yes에서 또 누르면 No) 커서가 "No"에 있을 때만 `Down`을 누름.
- 한 번 신뢰한 폴더는 claude가 기억해서 다음부턴 안 뜸. 기본 워크스페이스도 처음 한 번은 뜸.

### 훅 주입

`--settings`로 훅을 넣어서 사용자 설정 파일은 안 건드림 (기존 훅이랑 합쳐짐). 등록하는 이벤트:
`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`, `Stop`, `SessionEnd`.
명령은 `node <repo>/dist/hook.js <훅 폴더>`, 타임아웃 10초. **훅 폴더 경로가 명령 인자로 박혀 있음.**

훅은 **stdout에 절대 아무것도 안 찍음** (SessionStart/UserPromptSubmit 출력은 claude 컨텍스트에 들어가버려서). 에러 나도 항상 exit 0.

### 세션 고유 키와 훅 폴더

세션 하나(= claude 프로세스 하나)마다 **전용 훅 폴더가 하나**씩 있음. 훅은 그 폴더만 쓰고, 세션 이름은 모름.

```
~/.cardinal/
  sessions/<이름>/meta.json         카디널만 씀. 이름 → instanceId 연결은 여기서만
  hooks/<instanceId>/state.json     그 인스턴스의 훅만 씀
  hooks/<instanceId>/events.jsonl
```

- **훅 폴더는 띄울 때 훅 명령에 박힘.** 훅은 환경변수나 이름으로 폴더를 찾지 않음. 그 claude 프로세스는 평생 그 폴더만 씀.
- **이름 재사용**: `kill` 직후 같은 이름으로 `new` 하면 새 instanceId → 새 폴더. 이전 프로세스의 늦은 `SessionEnd`는 자기 옛 폴더로 가는데, `new`가 옛 폴더를 지웠으니 아무것도 안 씀. 예전엔 이게 새 세션 상태를 `ended`로 덮어썼음.
- **`/clear`**: claude 세션 ID는 바뀌지만 같은 프로세스라 같은 훅 폴더. 훅이 매번 받는 `session_id`를 `state.json`의 `claudeSessionId`에 적어둬서, 트랜스크립트도 최신 ID 기준으로 찾음. `meta.json`의 `claudeSessionId`는 처음 값 그대로 (`status`에선 `currentClaudeSessionId`로 지금 값을 같이 보여줌).
- **purge 뒤 늦은 훅**: 훅도 저장소도 폴더를 새로 만들지 않음. 폴더가 없으면 그냥 끝. 예전엔 meta 없는 폴더가 되살아났음.
- 서버 DB도 세션을 instanceId로 구분 (`sessions.id`). 지금 claude 세션 ID는 `claude_session_id` 칼럼.
- 예전 방식으로 만든 세션(meta에 `instanceId` 없음)은 이름 폴더를 같이 씀. 훅도 인자 없이 불리면 `CARDINAL_SESSION`으로 예전 폴더를 찾음.

### 역할 프롬프트

모델이 카디널을 다루는 길은 둘 중 하나로 정해짐.

- **서버가 떠 있으면 (기본)**: 카디널 MCP(`mcp__cardinal__*`)만. 프롬프트는 "카디널은 MCP 도구로만, CLI는 사람용이니 Bash로 부르지 마라" + 외부 이벤트는 `mcp__cardinal__reply`로. 마스터는 `session_new`/`session_send`/`session_wait`/`session_report`/… 로 워커를 다룸. 워커에겐 마스터 도구가 아예 안 보임. 자세한 건 [카디널 MCP](mcp.md).
- **서버 없이 띄웠거나 `--no-mcp`**: 예전 CLI 방식.
  - 공통: "너는 카디널이 띄운 세션 `<이름>`, 레벨은 `<role>`", CLI 절대경로 알려줌.
  - 마스터만: 작업 나눌 때 내장 서브 에이전트/워크플로 말고 `cardinal new ... --wait`로 워커 띄우라고 함. 사용자가 따로 요청하면 예외. send/ls/status/report/screen/keys/kill 사용법 포함.
  - CLI를 절대경로로 박는 이유: claude의 Bash 도구가 사용자 셸 프로필로 PATH를 다시 잡아서 tmux `-e PATH`가 안 먹음. 테스트 때 마스터가 `cardinal`을 못 찾았음.

어느 쪽으로 떴는지는 `meta.json`의 `mcp` (DB `sessions.mcp`, 웹 UI 세션 정보의 "카디널 도구").

## 상태

| 상태 | 뜻 | 찍는 이벤트 |
| --- | --- | --- |
| `starting` | tmux는 떴는데 claude 준비 전 (신뢰 다이얼로그 등) | 생성 시 카디널이 씀 |
| `idle` | 입력 대기 | `SessionStart`, `Stop`, `Notification(idle_prompt)`, 사람의 Esc 중단 (이벤트 `Interrupted`, 아래) |
| `busy` | 작업 중 | `UserPromptSubmit`, `PreToolUse`, `PostToolUse` |
| `waiting` | 승인 같은 사람 손 필요 | 그 밖의 `Notification` |
| `ended` | 종료 | `SessionEnd`, `cardinal kill`, 또는 tmux 세션이 없으면 |

`PostToolUse`도 `busy`로 찍는 건 승인 후 `waiting`에서 다시 `busy`로 돌아오게 하려고.
단, 도구 이벤트는 이미 턴 안(`busy`/`waiting`)일 때만 반영함. `Stop` 뒤에 `PostToolUse` 없는 `PreToolUse`가 가끔 찍히는데
메인 트랜스크립트엔 흔적이 없음 (백그라운드 작업으로 추정). 이걸 받아주면 끝난 세션이 계속 `busy`로 보여서 막아둠.
턴은 항상 `UserPromptSubmit`으로 시작하니까 문제없음.
tmux가 죽었는데 훅이 못 찍은 경우도 조회할 때 `ended`로 보정.

### Esc 중단 = 사람이 개입한 것

사람이 Esc로 중단하면 `Stop` 훅이 안 와서 상태가 `busy`에 남음. 그 턴은 사람 손으로 넘어간 거라, 카디널은 거기서 손을 떼고 **사람에게 맡김**.

- 감지: 트랜스크립트 끝(뒤쪽 512KB)을 봐서, 마지막 사람 입력 뒤로 `[Request interrupted by user]` (도구 실행 중이면 `… for tool use]`)가 있고 그 시각이 훅 상태보다 늦으면 중단된 것.
- **응답 전 중단**: 응답이 한 글자도 나오기 전에 Esc를 누르면 트랜스크립트에 중단 표시가 **안 남고**, Claude Code가 그 프롬프트를 입력창에 되돌려 놓음 (실측). 그래서 화면으로도 판정: 작업 중이면 화면 맨 아래 줄에 `esc to interrupt`(좁으면 `esc to…`)가 떠 있음. 상태가 `busy`로 3초 넘게 그대로인데 맨 아래 3줄에 이게 없고, 0.8초 뒤 다시 봐도 훅이 새로 안 찍혔고 여전히 없으면 중단. 창 폭이 60칸 미만이면 안내가 잘릴 수 있어서 화면 판정은 안 함 (잘못 판정할 바엔 건너뜀). 정상 10초 작업 중 12번 조회해도 오판 0.
- **되돌아온 프롬프트 비우기**: 화면 판정으로 잡은 중단은 `restoredInput: true`를 같이 기록. 다음 `send`는 붙여넣기 전에 입력창을 비움 (`C-u`는 한 줄만 지워서 `BSpace`로 윗줄과 합치며 반복). 안 비우면 되돌아온 프롬프트와 새 메시지가 한 프롬프트로 합쳐짐.
- 처리: 상태를 `idle` + 이벤트 `Interrupted` + "사람이 중단함 (Esc)"로 봄. CLI가 조회할 때 `state.json`에도 적음 (그 사이 훅이 새로 썼으면 안 덮음). 서버 수집기도 같은 규칙으로 DB에 반영해서 아무도 CLI를 안 불러도 웹 UI에 보임.
- 결과: 기다리던 `send --wait`는 바로 끝나고 `interrupted: true` + 중단 전까지의 응답을 돌려줌 (실측: Esc 후 1초 안). 다음 `send`는 바로 들어감 (예전엔 idle 대기로 최대 600초 막혔음). `auto_reply`는 보내지 않고 전달 기록에 "사람이 중단함 (Esc) → 자동 답장 안 함". `report`의 phase는 `interrupted`.

### 기록 파일

- `sessions/<이름>/meta.json`: 만들 때 한 번 씀 (이름, **instanceId**, tmux 이름, role, cwd, 처음 claude 세션 ID, claude 인자, 생성 시각)
- `hooks/<instanceId>/state.json`: 훅이 계속 덮어씀 (state, 시각, 이벤트, detail, 마지막 도구, transcript 경로, 지금 claude 세션 ID)
- `hooks/<instanceId>/events.jsonl`: 훅 이벤트 전부 한 줄씩 추가 (프롬프트는 2000자, 도구 입력은 300자까지만, `prompt_id`, claude 세션 ID 포함)

meta랑 훅 파일은 쓰는 쪽이 달라서 (카디널 vs 훅) 폴더부터 나눠둠. 쓸 때는 tmp 파일에 쓰고 rename.

## 제어

### send

같은 세션에 들어가는 `send`는 전부 **한 줄로 섬** (CLI 여러 개, 서버, 마스터 세션 다 포함). `src/session.ts`의 `send`, 락은 `src/lock.ts`.

0. **크기 확인**: 텍스트가 16,000바이트를 넘으면 바로 거부 (tmux 한도, [안내](#알려진-문제--할-것)).
1. **세션 락 잡기**: 훅 폴더의 `send.lock`. 다른 `send`가 붙여넣기~Enter 하는 중이면 기다림.
   - 락 파일 내용은 `<pid> <잡은 시각 ms>`. 잡고 있던 프로세스가 죽었거나 **30분 넘게** 잡혀 있으면 죽은 락으로 보고 치움 (pid가 다른 프로세스에 재사용돼서 살아 보이는 경우도 결국 풀림).
   - 치우기 직전에 내용을 다시 읽어서, 그 사이 남이 새로 잡은 락은 안 지움. 풀 때도 내 락일 때만 지움.
   - 내용을 tmp 파일에 먼저 쓰고 `link`로 락 파일을 만들어서, 빈 락 파일이 보이는 순간이 없음.
   - 예전 형식(pid만 있는 락)도 읽음.
2. **idle 대기**: 세션이 `busy`/`starting`이면 idle 될 때까지 기다림 (기본 최대 600초, `--queue-timeout`).
   - 이유: 작업 중에 보낸 메시지는 대기열에 안 쌓이고 **진행 중인 턴에 바로 끼어듦**. 실측: busy 중에 보낸 2개 → `UserPromptSubmit` 3번, `Stop` 1번. 그러면 메시지 하나 = 턴 하나가 안 돼서 `--wait`/`auto_reply`가 남의 답을 가져감.
   - `--now`: 안 기다리고 바로 넣음 (일부러 끼워넣고 싶을 때).
3. 대상이 `waiting`이면 거부 (다이얼로그에 텍스트가 들어가니까). `--force`로 무시 가능.
4. **막 뜬 세션이면 잠깐 대기**: 상태가 `SessionStart`로 idle이 된 지 1.5초가 안 됐으면 1.5초까지 기다림. `SessionStart` 훅 직후엔 claude 화면이 아직 입력을 못 받아서 Enter가 먹힘 (실측: 세션 4개를 동시에 띄우고 바로 이벤트를 넣었을 때 텍스트가 입력창에 남은 채 멈춤).
5. 보내기 직전 트랜스크립트의 턴 개수를 기억 (= 이 메시지가 만들 턴의 위치).
6. `tmux set-buffer` → `paste-buffer -p` (bracketed paste). `send-keys`로 보내면 줄바꿈에서 엔터로 먹혀서 이렇게 함.
7. 200ms 쉬고 `Enter`. 바로 치면 TUI가 가끔 삼킴. `--no-enter`면 붙여넣기만 (락도 바로 풂).
8. **받았는지 확인 + Enter 재시도**: 훅 상태가 보낸 시각 이후로 바뀌는지 3초 동안 봄 (50ms 간격). 안 바뀌면 Enter를 다시 누르고 또 3초, **최대 3번** (Enter가 먹혔으면 텍스트가 입력창에 남아 있으니까). 이미 받았는데 훅만 늦은 거면 빈 입력창에 Enter라 아무 일도 안 일어남. 그래도 못 보면 `accepted: false`.
   - `--wait`인데 `accepted: false`면 턴을 기다리지 않고 바로 실패 (exit 1, `--json`이면 결과 JSON도 먼저 찍음). 예전엔 안 들어간 메시지의 턴을 `--timeout`까지 기다렸음.

동시에 들어온 `send`의 순서는 락을 먼저 잡은 순서.

### keys

`tmux send-keys` 그대로. 신뢰 다이얼로그 (`Down Enter`), 승인 선택지, `Escape`, `C-c` 같은 거.

### wait

0.5초마다 상태 파일 확인. 기본은 `idle`/`waiting`/`ended` 중 하나 되면 끝.
`send --wait`는 보낸 시각 이후에 찍힌 상태만 인정해서, 보내자마자 아직 `idle`인 걸 끝난 걸로 착각하지 않음.
끝나면 마지막 턴이 아니라 **5단계에서 기억한 위치의 턴** (= 자기가 만든 턴) 답을 출력함. 끝난 직후 다른 `send`가 다음 턴을 시작해도 남의 답을 안 가져감. `/clear` 등으로 트랜스크립트가 바뀌었으면 마지막 턴.
- **Stop 뒤 트랜스크립트 기다림**: `Stop` 훅은 마지막 답 줄이 트랜스크립트 파일에 쓰이기 **전에** 옴 (실측: 파일에 나타나는 게 `Stop`보다 80~130ms 늦음). 바로 읽으면 마지막 답을 놓쳐서 `auto_reply`가 빈 답이 됐었음. 그래서 그 턴이 `end_turn`으로 끝났다고 기록될 때까지 최대 5초 더 봄. `waiting`으로 멈춘 턴은 안 기다리고 지금까지의 걸 돌려줌.
- **시간 초과**: `--timeout` 안에 안 끝나면 실패가 아니라 "메시지는 들어갔는데 아직 안 끝남". `--json`이면 `timedOut: true` + 지금까지의 부분 응답으로 exit 0, 텍스트 모드면 부분 응답 출력 후 exit 1.
`new --prompt --wait`는 이벤트가 `Stop`인 `idle`까지 기다림 (SessionStart의 idle은 건너뜀).

### report (결과 보고)

`cardinal report <이름> [--tools] [--json]`. 다른 세션이 뭘 했는지 확인하는 용도.

1. **살아있나**: tmux 세션 있는지 확인.
2. **작업 중인가, 끝났나**: 훅 상태로 phase 결정.

   | phase | 조건 |
   | --- | --- |
   | `dead` | tmux 없음, 또는 `ended` |
   | `starting` | 아직 준비 전 |
   | `working` | `busy` |
   | `waiting` | 승인 대기 |
   | `done` | `idle` (턴 끝나고 입력 대기) |
   | `interrupted` | `idle`인데 사람이 Esc로 중단함 (턴은 안 끝남) |

3. **마지막 응답**: 트랜스크립트에서 마지막 턴을 파싱해서 가져옴.

트랜스크립트는 한 턴이 블록 단위로 여러 줄에 쪼개져 있음:

```
user       text          ← 지시 (턴 시작)
assistant  text          ← 중간 보고
assistant  tool_use
user       tool_result
...
assistant  text          ← 마지막 답 (stop_reason: end_turn)
```

`src/transcript.ts`가 이걸 턴으로 묶음. `user` 줄이라고 다 사람 입력이 아니라서 종류를 나눔 (전부 실측으로 확인):

| `user` 줄 | 구분 | 처리 |
| --- | --- | --- |
| 사람 입력, `send`로 붙여넣은 것 | `origin.kind: "human"` | **턴 시작** |
| 백그라운드 작업 완료 알림 `<task-notification>…` | `origin.kind: "task-notification"` | claude가 스스로 시작한 턴. 사람 턴으로 안 세고, 그 답이 앞 사람 턴에 섞이지 않게 끊음 |
| `[Request interrupted by user]` (`… for tool use]`) | origin 없음 | 진행 중이던 사람 턴을 `interrupted`로 끝냄 |
| `/clear`·`/compact` 명령 줄, 명령 출력, 압축 요약 | origin 없음 | 무시 (턴을 끊지도 않음. 턴 도중 자동 압축 뒤 이어지는 답은 같은 턴) |
| `tool_result`, `isMeta`, `isSidechain` | | 무시 |

- `origin` 필드가 없던 예전 버전 트랜스크립트는 내용 패턴(`<command-name>`, `<local-command-`, `<task-notification>`, `This session is being continued` 등)으로 구분.
- 턴 시작 뒤 `assistant` 줄의 text 블록 전부 → `texts` (중간 보고 포함), tool_use → `tools`
- 마지막 `assistant` 줄의 `stop_reason`이 `end_turn`이면 `complete`
- 예전엔 사람 입력이 아닌 줄도 전부 턴 시작으로 봐서, `/clear`·`/compact` 뒤에 `last`가 비거나, 백그라운드 알림에 대한 답이 "마지막 턴"으로 나왔음. 실제 트랜스크립트로 확인: 명령/요약/알림 줄이 섞인 파일에서 예전 9턴 → 지금 사람 턴 1개. 백그라운드 알림 턴이 생겨도 `last`/`report`는 사람 턴의 답을 보여주고, 다음 `send --wait`도 자기 턴을 정확히 고름.

작업 중일 때 report 하면 지금까지 쓴 부분 응답이 나오고 "아직 진행 중" 표시가 붙음. 세션이 죽은 뒤에도 트랜스크립트는 남아 있어서 report 됨.
`last`는 같은 파싱 결과에서 마지막 턴 텍스트만 출력함. `send --wait`는 같은 파서로 자기가 만든 턴을 골라 출력함.

### revive (되살리기)

재부팅이나 tmux 서버 종료로 tmux 가 없어지면 claude 도 같이 끝남 (`SessionEnd`). 기록(meta, 훅 폴더)은 남아 있으니 같은 세션으로 다시 띄움:

- **같은 세션**: 이름, 세션 고유 키(훅 폴더), 작업 폴더, claude 인자, 역할이 그대로. 그래서 DB 기록, 라우트, 웹드라이브 폴더, 카디널 MCP 키가 이어짐
- **같은 claude 대화 ID**: 훅이 마지막으로 본 ID (`/clear` 했으면 바뀐 쪽). 트랜스크립트가 있으면 `claude --resume <ID>`로 대화를 이어감. 첫 메시지 전에 죽어서 트랜스크립트가 없으면 `--session-id <같은 ID>`로 새로
- 카디널 MCP 는 지금 떠 있는 서버 기준으로 다시 붙임 (서버 없이 살리면 CLI 방식). 프롬프트도 지금 버전으로 (규칙이 바뀌었으면 새 규칙)
- 작업 폴더 신뢰 다이얼로그가 뜨면 넘김 (전에 이미 신뢰한 폴더)
- 같은 이름 만들기와 같은 락을 씀

**`cardinal kill` 로 끝낸 세션은 `--all` 이 안 살림** (사람이 끝낸 것). kill 표시는 `meta.json` 의 `killedAt`에 둠: `state.json`에 `Kill`을 써도 죽어가는 claude 의 `SessionEnd` 훅이 늦게 와서 덮어씀 (실측). 예전에 kill 된 세션은 상태 이벤트가 `Kill`로 남아 있으면 그것도 빼줌. 이름을 찍어 직접 `cardinal revive <이름>` 하면 kill 된 것도 살리고 표시를 지움.

**카디널 서버가 뜰 때 알아서 `cardinal revive --all`** (요청을 받기 시작한 뒤, 카디널 MCP 를 붙여야 해서). 그래서 서버를 자동 실행하면 (macOS launchd [autostart.sh](../autostart.sh), Linux systemd·cron [autostart-linux.sh](../autostart-linux.sh)) 재부팅 뒤 로그인하면 세션이 대화째 돌아옴. 끄려면 `CARDINAL_TMUX_REVIVE=0`. 웹 UI 의 tmux 세션 "다시 시작" 버튼 / `POST /api/sessions/<이름>/restart`도 같은 것.

launchd 아래에서 띄운 tmux 서버는 따로 떨어져 나가서(부모 PID 1, 자기 프로세스 그룹) 서버를 다시 시작해도 안 죽음 (확인).

## Antigravity 세션 (agy)

`cardinal new <이름> --agent agy` 하면 tmux 안에 Claude Code 대신 **Google Antigravity CLI(`agy`)** 를 띄움. 기본은 `--agent claude` 라 안 주면 예전과 똑같음. 서버·웹 UI·MCP `session_new` 도 `agent` 를 받음 (backend 는 tmux 만, SDK 는 claude 만). 확인한 버전: agy 1.5.19 (로그인은 미리 돼 있어야 함. OAuth 를 물으면 `cardinal attach` 로 사람이 처리).

```
cardinal new a1 --agent agy --trust --prompt "..." --wait   # -- 뒤는 agy 인자 (예: -- --model gemini-4-neon-high)
cardinal send a1 "..." --wait / report / last / keys / screen / kill / revive   # claude 세션과 같음
```

agy 는 세션별로 줄 수 있는 설정이 적어서(훅·MCP 는 설정 파일로만, 첫 대화 ID 를 미리 못 정함 등) 아래처럼 맞춤. 코드는 `src/agy.ts`(플러그인·설정·트랜스크립트), `src/agy-hook.ts`(훅), `src/agy-mcp.ts`(MCP 다리).

### 띄우기

```
tmux … "exec env CARDINAL_SESSION=… CARDINAL_INSTANCE=… CARDINAL_HOME=… PATH=… \
   CARDINAL_AGY_HOOK=<repo>/dist/agy-hook.js CARDINAL_NODE=<node> CARDINAL_HOOK_DIR=<훅 폴더> \
   [CARDINAL_MCP_URL=<서버>/mcp/<worker|master> CARDINAL_MCP_KEY=<HMAC>] \
   'agy' ['--settings' '<JSON>'] ['--conversation' '<대화 ID>'] [agy 인자… (서버는 --add-dir=<드라이브>)] ['-i' '<첫 지시>']"
```

- 작업 폴더는 tmux `-c` (agy 에 `--cwd` 없음). 웹드라이브는 claude 와 같은 `--add-dir=<드라이브>`.
- `--settings` 는 그 세션에만 쓰이고 저장 안 됨. **사용자 설정(`~/.gemini/antigravity-cli/settings.json`)의 목록에 카디널 것만 더해서** 넘김 (키 단위로 덮어써서):
  - `permissions.allow` + `mcp(cardinal_cardinal/*)` → 카디널 MCP 도구가 승인 없이 돎
  - `--trust`(와 revive) 면 `trustedWorkspaces` + 작업 폴더 → 신뢰 다이얼로그가 안 뜨고, 사용자 설정에도 안 남음
- 첫 지시(`--prompt`)는 `-i` 로 (agy 는 위치 인자로 첫 지시를 못 받음).
- agy 는 뜰 때 훅이 안 옴 → 화면 맨 아래가 `? for shortcuts` 면 `idle`(event `Ready`)로 적음 (`new` 가 최대 60초 기다림, 이후 조회 때도 확인).

### 훅: 카디널 플러그인

agy 는 훅을 `~/.gemini/config/hooks.json`, `<프로젝트>/.agents/hooks.json`, 플러그인 `hooks.json` 에서만 읽음 (`settings.json`/`--settings` 의 hooks 는 안 읽음, 설정 폴더를 바꾸는 옵션·환경변수도 없음). 사용자 전역 설정을 덮어쓰거나 사용자 저장소(작업 폴더)에 `.agents/` 를 만들지 않으려고 **카디널 전용 플러그인** `~/.gemini/config/plugins/cardinal/` 을 씀. agy 세션을 띄울 때마다 내용이 다르면 다시 씀.

- 내용은 설치 위치와 상관없이 고정. 훅 명령은 `[ -n "$CARDINAL_AGY_HOOK" ] && exec "$CARDINAL_NODE" "$CARDINAL_AGY_HOOK"; exit 0` 하나라서 **카디널이 띄운 프로세스(tmux env 가 있는 것)만** 카디널 훅을 부르고, 사용자가 직접 띄운 agy 에선 아무것도 안 함 (출력 없이 0 → agy 는 평소대로). 플러그인 훅 프로세스도 agy 의 환경변수를 그대로 물려받음 (실측).
- 다른 카디널 설치(worktree 등)가 써도 내용이 같아서 서로 안 꼬임. 각 세션은 자기 env 의 `CARDINAL_AGY_HOOK` 경로를 부름.
- 지우려면 폴더째 지우면 됨 (다음 agy 세션 때 다시 생김).

훅 → 상태 (실측, `src/agy-hook.ts`):

| 이벤트 | 상태 | 비고 |
| --- | --- | --- |
| `SessionStart` | busy | 뜰 때가 아니라 **새 대화의 첫 입력 때** 한 번 (`/clear` 뒤 첫 입력 때 또). `conversationId` 를 state 의 `claudeSessionId` 로 적음. `--conversation` 으로 이어 띄울 땐 안 옴 |
| `PreInvocation` | busy | 모델 호출마다. 턴 시작 = `invocationNum` 0 |
| `PreToolUse` / `PostToolUse` | busy | 턴 밖(idle)에서 온 건 무시 (claude 와 같은 규칙) |
| `PostInvocation` | - | 로그만 |
| `Stop` | idle | **턴마다 한 번** 옴 (`fullyIdle: true`, `terminationReason: NO_TOOL_CALL`). `fullyIdle: false` 면 그대로 둠 |

- `PreToolUse` 훅이 `{}` 를 출력하면 **도구가 거부됨** (decision 필수, 실측). 그래서 카디널 훅은 `SessionStart` 말고는 아무것도 출력 안 함.
- **승인 대기 알림 훅이 없음** (claude 의 `Notification`). 작업 중 화면 맨 아래 4줄에 선택 다이얼로그 안내(`↑/↓ Navigate`)가 뜨면 `waiting`(event `Dialog`, detail `승인 대기: <명령>`)으로 보고, 다이얼로그가 닫혔는데 훅이 안 왔으면 `busy` 로 되돌림. CLI 는 조회할 때 state.json 에 적고, 서버 수집기(`ingest.py agy_screen`)도 같은 규칙으로 DB 를 보정. 기본 auto 모드는 웬만한 명령을 다 자동 승인해서 잘 안 뜸 (accept-edits 모드의 명령 실행 승인으로 확인).
- **Esc 중단은 `Stop` 도 트랜스크립트 표시도 없음** (실측). 작업 중엔 맨 아래가 `esc to cancel` 이라 claude 와 같은 화면 판정(`esc to` 가 3초 넘게 안 보이면 중단)이 그대로 먹힘 → `idle`/`Interrupted`. agy 는 중단해도 입력창이 비어 있어서 `restoredInput` 은 안 씀.

### 카디널 안내 (시스템 프롬프트)

agy 엔 `--append-system-prompt` 가 없고, 규칙 파일(`AGENTS.md`/`GEMINI.md`)은 작업 폴더나 전역(`~/.gemini/…`)에만 둘 수 있어서 세션마다 다르게 못 줌. 대신 카디널이 띄울 때 훅 폴더에 `agy-prompt.md` 를 써두고, **`SessionStart` 훅이 `injectSteps` 시스템 메시지로 넣음**. 대화 기록에 남아서 `--conversation` 으로 이어 띄워도 그대로 있고, `/clear` 하면 새 대화 첫 입력 때 다시 들어감 (확인). 내용은 claude 와 같은 역할 프롬프트에서 도구 이름만 agy 식으로 바꾼 것.

### 카디널 MCP: stdio 다리

agy 는 MCP 도 설정 파일(전역/프로젝트/플러그인)에서만 읽고 (`--settings` 에 `mcpServers` 를 넣으면 `unknown setting`), 플러그인 MCP 설정의 `${VAR}` 는 환경변수로 안 풀림 (실측: 문자 그대로 `${CARDINAL_MCP_URL}` 로 요청). 세션마다 다른 주소·키(`X-Cardinal-Instance`/`X-Cardinal-Key`)를 직접 못 넣어서, 플러그인에 **stdio MCP 서버 `cardinal`** 로 다리(`bridge.mjs` = `dist/agy-mcp.js` 복사본)를 등록함:

- 다리는 tmux env 의 `CARDINAL_MCP_URL`/`CARDINAL_INSTANCE`/`CARDINAL_MCP_KEY` 로 JSON-RPC 를 카디널 서버 Streamable HTTP 로 그대로 넘김 (JSON / SSE 응답 둘 다).
- env 가 없으면(카디널 밖 agy) 도구 0개짜리 빈 서버로 답함.
- 카디널 MCP 가 stateless 라 **서버가 다시 떠도 다음 호출부터 그냥 됨** (claude 처럼 `/mcp reconnect` 할 필요 없음, `mcp-reconnect` 은 agy 세션에선 바로 성공). 받은 주소로 연결이 안 되면 `server.json` 의 주소로 한 번 더 해봄.
- agy 에서 서버 이름은 `<플러그인>_<서버>` = `cardinal_cardinal`. 모델은 `call_mcp_tool(ServerName=cardinal_cardinal, ToolName=…)` 로 부름. 오래 기다리는 도구 때문에 `timeoutSeconds: 3700`.

### 트랜스크립트

`~/.gemini/antigravity-cli/brain/<대화 ID>/.system_generated/logs/transcript.jsonl`, 한 줄 = 한 스텝 (형식은 문서에 없어서 실측):

```
{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"…","content":"<USER_REQUEST>\n지시\n</USER_REQUEST>\n<ADDITIONAL_METADATA>…"}
{"type":"SYSTEM_MESSAGE","source":"SYSTEM_SDK",…}                 ← 훅이 넣은 안내 등
{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"답","tool_calls":[{"name":"run_command","args":{…}}]}
{"type":"GENERIC","source":"MODEL","content":"도구 결과…"}
```

턴 = `USER_INPUT`(source `USER_EXPLICIT`)부터 다음 사람 입력 전까지, 응답 = `PLANNER_RESPONSE` 의 `content`, 도구 = `tool_calls` (인자 값이 JSON 문자열로 한 번 더 감싸져 있어서 풀어서 보여줌). 도구 호출 없는 `DONE` 응답으로 끝나면 완료. `transcript.ts readTurns` 가 첫 줄 모양(`step_index`)으로 agy 파일을 알아보고 `agy.ts parseTurns` 로 넘김 → `report`/`last`/`send --wait` 가 그대로 씀. 훅이 주는 `transcriptPath` 는 `transcript_full.jsonl` 이라 state 에는 그게 남지만 카디널은 대화 ID 로 `transcript.jsonl` 을 찾음.

### 되살리기

`revive` 는 훅이 마지막으로 본 대화 ID 의 트랜스크립트가 있으면 `agy --conversation <ID>` (같은 대화), 첫 입력 전에 죽었으면 새로 띄움. 신뢰 목록에 작업 폴더를 넣어 띄움 (이미 신뢰했던 폴더).

### 확인한 것 / 안 되는 것

확인 (agy 1.5.19, 임시 서버 `CARDINAL_HOME` 따로, 포트 17878):
- CLI `new --agent agy --trust` → `idle`(Ready), `send --wait` → `busy` → `idle`, 응답·도구 목록이 `report`/`last` 로. `new --prompt --wait` (`-i`).
- 카디널 안내가 들어감 (자기 세션 이름·역할을 앎), 카디널 MCP 도구가 승인 없이 돎 (`session_list`, `drive_read`).
- API 로 agy 마스터 생성 → 마스터가 `session_new` 로 워커를 만듦 (agent 를 안 줘도 agy 로 물려받음) → `wait=true` 로 답 받음.
- 서버 재시작 뒤 다시 붙이기 없이 MCP 도구 호출 됨.
- Esc 중단 → `Interrupted` (CLI, 서버 수집기 둘 다). 명령 승인 다이얼로그 → `waiting` → 승인 뒤 `idle` (둘 다).
- 신뢰 다이얼로그: `--trust` 없이 처음 쓰는 폴더 → `starting` + `trustPrompt`, `new --wait` 가 바로 실패로 알려줌.
- tmux 를 죽인 뒤 `revive` → `--conversation` 으로 같은 대화 (첫 질문을 기억함). `/clear` → 대화 ID 바뀜 + 안내 다시 들어감. `kill`/`kill --purge`.

안 되는 것 / 다른 점:
- 첫 입력 전엔 대화 ID 가 없음 (`claudeSessionId` 가 빈 문자열). 그 전에 죽으면 revive 는 새 대화.
- `waiting` 은 화면 판정이라 다이얼로그 문구가 바뀌면 못 알아볼 수 있음. 질문(사람에게 묻는 선택지)도 같은 안내가 뜨면 `waiting` 으로 봄 (미확인).
- `/clear` 같은 슬래시 명령은 훅이 없어서 `send` 가 "받았다는 신호를 못 봄" 경고를 냄 (실제로는 들어감).
- Ctrl+C 는 idle 일 때 두 번 누르면 agy 가 꺼짐. 중단은 `cardinal keys <이름> Escape` 를 권장.
- 카디널 MCP 서버 쪽 `instructions` 를 agy 가 쓰는지는 미확인 (안내는 SessionStart 시스템 메시지로 따로 넣음).
- 테스트할 때 쓴 대화들은 agy `/resume` 목록에 남음 (`agy conversations` 로 정리).

## Codex 세션 (codex)

`cardinal new <이름> --agent codex` 하면 tmux 안에 Claude Code 대신 **OpenAI Codex CLI(`codex`)** 를 띄움. 서버·웹 UI·MCP `session_new` 도 `agent: codex` 를 받음 (backend 는 tmux 만). 확인한 버전: codex-cli 0.160 ~ 0.177 (로그인 `codex login` 은 미리 돼 있어야 함). 코드는 `src/codex.ts` 하나 + `hook.ts`(claude 와 같은 훅 스크립트 재사용).

```
cardinal new c1 --agent codex --trust --prompt "..." --wait   # -- 뒤는 codex 인자 (예: -- --model gpt-5 --sandbox workspace-write)
cardinal send c1 "..." --wait / report / last / keys / screen / kill / revive   # claude 세션과 같음
```

agy 와 달리 **사용자 전역 설정·플러그인 파일을 하나도 안 건드림**. codex 는 `-c key=value`(TOML) 오버라이드를 그 프로세스에만 적용하니까 훅·MCP·안내·신뢰를 전부 명령줄로 넘김 (실측):

```
tmux … "exec env CARDINAL_SESSION=… CARDINAL_INSTANCE=… CARDINAL_ROLE=… CARDINAL_HOME=… PATH=… \
   [CARDINAL_MCP_KEY=<HMAC>] \
   codex --dangerously-bypass-hook-trust -c check_for_update_on_startup=false \
     -c 'hooks.<이벤트>=[{hooks=[{type="command",command="node hook.js <훅 폴더>",timeout=10}]}]' …(이벤트 7개) \
     [-c 'projects={"<작업 폴더>"={trust_level="trusted"}}'] -c 'developer_instructions="<카디널 안내>"' \
     [-c 'mcp_servers.cardinal.url="<서버>/mcp/<레벨>"' -c 'mcp_servers.cardinal.env_http_headers={…}' …] \
     --ask-for-approval on-request [codex 인자… (서버는 --add-dir=<드라이브>)] [resume <세션 ID>] ['<첫 지시>']"
```

- 작업 폴더는 tmux `-c`. 첫 지시(`--prompt`)는 위치 인자로 줌.
- **훅**: `hooks.<이벤트>` 오버라이드 + `--dangerously-bypass-hook-trust`. 비관리 훅은 원래 `/hooks` 에서 사람이 신뢰해야 돌지만 이 플래그가 **그 프로세스에만** 건너뜀. 훅 입력 JSON 이 claude 와 같은 snake_case(`session_id`, `transcript_path`, `hook_event_name`, `prompt`, `tool_name`, …)라 **`hook.ts` 를 그대로** 씀. 쓰는 이벤트: `SessionStart` `UserPromptSubmit` `PreToolUse` `PermissionRequest` `PostToolUse` `Stop` `Interrupt`.
- **MCP**: codex 는 Streamable HTTP MCP 를 직접 지원해서 agy 같은 stdio 다리가 필요 없음. 헤더 값은 `env_http_headers` 로 환경변수(`CARDINAL_INSTANCE`, `CARDINAL_MCP_KEY`)에서 읽게 해서 키가 명령줄(`ps`)에 안 보임. `tool_timeout_sec=3700`(오래 기다리는 도구), `default_tools_approval_mode="approve"`(카디널 도구는 승인 안 물음). **도구 이름이 claude 와 같은 `mcp__cardinal__*`** 라서 역할 프롬프트의 도구 이름을 안 바꿈. stateless 라 서버가 다시 떠도 다음 호출부터 그냥 됨 (`mcp-reconnect` 은 codex 세션에선 바로 성공).
- **안내(시스템 프롬프트)**: `developer_instructions` (claude 의 `--append-system-prompt` 대신). 역할 프롬프트에서 `tmux-Claude Code 세션` → `tmux-Codex CLI(codex) 세션`, `Bash 로` → `셸 명령으로` 로만 고침.
- **신뢰**: `--trust`(와 revive)면 `projects={"<폴더>"={trust_level="trusted"}}` 로 이 프로세스에만 신뢰 → 다이얼로그 안 뜸, `config.toml` 에도 안 남음. 점이 든 경로(`~/.cardinal/…`)는 `-c projects."<경로>".trust_level=…` 로 주면 점 경로 파서가 따옴표를 무시하고 쪼개서 에러라 **인라인 테이블**로 줌 (실측). `--trust` 없이 처음 쓰는 폴더면 `Trust this folder?` 선택창(기본 `1. Trust and continue`)이 떠서 `trustPrompt` 로 알리고 `cardinal keys <이름> Enter` 로 넘김.
- **업데이트 안내 끄기**: `-c check_for_update_on_startup=false`. 안 끄면 뜰 때 `Update now` 선택창이 뜨는데 기본이 설치 실행이라 Enter 가 codex 를 업데이트해버림 (실측).
- **승인 정책**: 사용자 인자에 `-a/--ask-for-approval`/`--dangerously-bypass-approvals-and-sandbox`/`--approve-for-me` 가 없으면 `--ask-for-approval on-request` 를 넣음. 안 정하면 환경에 따라 `granular`(샌드박스 밖 작업 자동 거부)로 뜬 적이 있음 (실측).

### 상태 (훅 → state, 실측)

- **`SessionStart` 는 뜰 때가 아니라 첫 입력 때 한 번** (`source: startup`, 되살린 뒤엔 첫 입력 전엔 안 옴. agy 와 같음). 그래서 뜬 직후엔 화면 맨 아래가 `? for shortcuts` 면 `idle`(event `Ready`)로 적음 (`new` 가 최대 60초 기다림, 이후 조회 때도 확인. 서버 DB 쪽도 `ingest.py codex_screen` 이 같은 규칙).
- 턴마다 `UserPromptSubmit` → (`PreToolUse` → [`PermissionRequest`] → `PostToolUse`)\* → `Stop`. `Stop` 의 `last_assistant_message` 가 마지막 답.
- **승인 대기 = `PermissionRequest` 훅** (agy 와 달리 훅이 있음) → `waiting`(detail `승인 대기: <명령>`). 승인/거부해도 그걸 알리는 훅이 바로는 안 와서 (승인하면 명령이 끝나야 `PostToolUse`, 거부는 `Interrupt`) **선택창 안내(`Press enter to confirm or esc to cancel`)가 화면에서 사라지면** `busy`(event `DialogClosed`)로 되돌림. 선택지: `1. Yes` / `2. Yes, and don't ask again…` / `3. No` (`cardinal keys <이름> Enter` 또는 `Escape`).
- **Esc 중단 = `Interrupt` 훅** (`Stop` 은 안 옴) → hook.ts 가 `idle` + event `Interrupted` 로 적음. 롤아웃에도 `turn_aborted` 가 남아서 `interruptedAt` 이 보조로 봄. 작업 중엔 `Working (10s • esc to interrupt)` 줄이 입력창 위에 있어서(맨 아래 3줄이 아님) 화면 판정은 아래 12줄에서 `esc to interrupt` 를 찾음. 중단해도 입력창은 비워짐 (claude 와 달리 프롬프트를 되돌려 놓지 않음).
- 같은 입력창이라 `send` 는 claude 와 똑같이 붙여넣기 → Enter → `UserPromptSubmit` 확인. 여러 줄 입력도 됨.

### 트랜스크립트 (롤아웃)

`~/.codex/sessions/YYYY/MM/DD/rollout-<시각>-<세션 ID>.jsonl`. 날짜 폴더 아래라 ID 만으로 경로를 못 구함 → **훅의 `transcript_path` 를 state 에 적어서** 씀 (revive 도 이어받음). 한 줄 = 한 레코드, 같은 내용이 `response_item` 으로도 중복 기록되니 `event_msg` 만 씀:

```
task_started → item_completed(UserMessage) → item_completed(AgentMessage: commentary…) → item_completed(McpToolCall | CommandExecution)… → AgentMessage(final_answer) → task_complete
                                                                                                                      (Esc 중단이면 turn_aborted)
```

`transcript.ts readTurns` 가 첫 줄(`session_meta`)로 codex 파일을 알아보고 `codex.ts parseTurns` 로 넘김. 응답 = `AgentMessage` 전부(중간 보고 포함), 도구 = `McpToolCall`(`mcp__<서버>__<도구>`) / `CommandExecution`(`Bash`), 완료 = `task_complete`, 중단 = `turn_aborted`. Python 쪽은 `admin.py _parse_codex_turns`, `ingest.py interrupted_at`.

### 되살리기

`revive` 는 훅이 마지막으로 본 세션 ID 와 롤아웃 파일이 있으면 `codex … resume <세션 ID>` (같은 대화), 첫 입력 전에 죽었으면 새로 띄움. 신뢰는 넣고 띄움 (이미 신뢰했던 폴더). 오버라이드(`-c`) 는 `resume` 앞에 둠.

### 관리자·스테이지

`CARDINAL_ADMIN_BACKEND=tmux`(기본)에서 관리자가 **claude + agy + codex 3중화**: `<base>-codex` 세션이 같이 뜸 (`codex` CLI 가 PATH 에 없으면 그것만 건너뜀). 스테이지엔 `codex · 코덱스` 버튼이 있음. 한도 소진 자동 승계(claude → agy)는 그대로이고 codex 는 수동 선택·인수인계 대상. 자세히는 [admin-session.md](admin-session.md), [stage.md](stage.md).

### 확인한 것 / 안 되는 것

확인 (codex-cli 0.160 → 0.177.4, 임시 `CARDINAL_HOME`, 포트 7889/7890):
- CLI `new --agent codex --trust --prompt --wait` → `idle`, 카디널 MCP 도구(`ping_card` 가짜 서버) 호출 성공 (헤더 `X-Cardinal-Instance`/`X-Cardinal-Key` 가 환경변수에서 실림), `send --wait`(여러 줄 포함) → 응답·도구 목록이 `report`/`last` 로, 안내(`developer_instructions`)가 적용됨.
- 승인 대기 → `waiting` + detail, `keys Escape` → `idle`/`Interrupted`, 작업 중 `keys Escape` → 중단. `kill` 후 `revive` → `resume` 으로 같은 대화, `idle`(Ready).
- 서버: 관리자 3중화 기동, 스테이지 웹소켓으로 `agent: codex` 에게 말 걸어 답 받음 (`stage-history.md` 에 기록). 롤아웃 파서(Python/TS) 실제 파일로 확인.

안 되는 것 / 미확인:
- 스테이지 캐릭터 전용 Spine 리소스가 없음 → 코덱스는 아로나 모델에 이름·대사만 다름.
- 자동 승계(한도 소진)는 claude → agy 만. codex 한도 소진 문구 감지는 없음.
- `PermissionRequest` 로 MCP 도구가 승인을 물을 땐(`approve` 가 아닌 도구) 화면 판정은 명령 줄(`$ …`)이 없어 detail 이 짧을 수 있음.
- 실제 Codex 로 쓰는 모델·계정 한도는 사용자 설정을 따름 (카디널은 `--model` 등을 `-- …` 로 넘기기만).
- 테스트한 대화들은 `~/.codex/sessions` 와 `codex resume` 목록에 남음 (`codex delete <ID>` 로 정리).

## CLI

```
cardinal new <이름> [--role worker|master] [--agent claude|agy|codex] [--cwd DIR] [--trust] [--prompt TEXT] [--wait] [--no-mcp] [-- claude·agy·codex 인자...]
cardinal ls [--json]
cardinal status <이름> [--json]
cardinal send <이름> <텍스트|-> [--wait] [--timeout 초] [--no-enter] [--force]
cardinal keys <이름> <키...>
cardinal mcp-reconnect <이름>               # 카디널 MCP 다시 붙이기 (서버가 다시 뜨면 서버가 부름)
cardinal wait <이름> [--timeout 초]
cardinal screen <이름> [--lines N]          # Claude Code 는 대체 화면이라 tmux 스크롤백이 거의 없음
cardinal report <이름> [--tools] [--json]
cardinal last <이름>
cardinal attach <이름>
cardinal kill <이름> [--purge]
cardinal revive <이름> | --all [--json]     # tmux 가 없어진 세션을 같은 세션·같은 claude 대화로 (서버가 뜰 때 --all)
cardinal reply <이벤트ID> <텍스트|-> [--file 경로]...
```

`new`/`send`/`kill`/`revive`는 `--json` 주면 결과를 JSON으로 (서버가 이걸 씀).

## 서버

HTTP/웹소켓, DB, 메시지 채널은 Python 서비스로 분리됨 → [server.md](server.md).

## 테스트해본 것

- 워커 생성 → 파일 쓰기 지시 → `send --wait`로 응답 받기. 이벤트 `SessionStart → UserPromptSubmit → PreToolUse(Bash) → PostToolUse → Stop` 확인.
- 여러 줄 메시지 (bracketed paste).
- 마스터가 알아서 워커 띄우고 → 답 받고 → kill.
- `report`: 작업 중엔 `working` + 부분 응답, 끝나면 `done` + 중간 보고까지 포함한 전체 응답, kill 뒤엔 `dead` + 기록. 마스터가 `report`로 워커 응답 전체를 받아옴.
- 계산한 트랜스크립트 경로 = 훅이 알려준 경로 (일치 확인).

## 알려진 문제 / 할 것

- 작업 폴더를 처음 쓸 때 신뢰 다이얼로그 때문에 `starting`에서 멈춤 → 감지해서 바로 알려줌. `--trust`로 만들거나 `cardinal keys <이름> Down Enter` ([신뢰 다이얼로그](#신뢰-다이얼로그-처음-쓰는-작업-폴더)).
- `waiting` 상태는 실제로 못 띄워봄 (테스트 세션이 auto mode라 승인 프롬프트가 안 뜸).
- `Stop` 뒤 정체불명 `PreToolUse`는 막아뒀지만 정체는 아직 모름. `events.jsonl`의 `promptId`로 추적 가능.
- `cardinal kill`은 tmux만 죽이고 바로 끝남. `SessionEnd` 훅(reason `other`)은 그 뒤에 늦게 뜸. 카디널도 `ended`를 직접 씀.

동시성 / 훅 분석에서 확인된 것 (실제 재현):

- **같은 세션 안 동시 훅끼리 `state.json` 덮어쓰기.** 병렬 도구 호출이면 훅 프로세스가 같은 밀리초에 뜸 (`PreToolUse` 3개 동시 확인). 거의 동시에 시작한 두 훅은 어느 쪽이 이길지 정해져 있지 않음. 승인 대기 중인데 `busy`로 보일 수 있음 (원리만 재현, 실제 승인 창으로는 미확인).
- **`/clear` 직후 약 50ms `ended`.** `SessionEnd(clear)` → `SessionStart(clear)` 순서로 와서.
- **백그라운드 작업이 끝나면 claude가 스스로 턴을 시작함** (`<task-notification>` 입력). 그동안 상태는 `busy`(실제로 일하는 중이니 맞음). 그 턴의 답은 `report`/`last`에 안 나옴 (사람 턴만 보여줌).
- 추정 (미확인): 턴 도중 자동 압축이 일어나면 `SessionStart(compact)` 때문에 그 턴 끝까지 `idle`로 보일 것. `auth_success` 같은 알림 타입도 `waiting`으로 잘못 찍힐 것.

안내 (문제 아님):

- **한 번에 보낼 수 있는 텍스트는 16,000바이트까지.** tmux가 명령 하나로 받는 크기 한도라서 따름 (실측 한계 16,343바이트, tmux 3.6a). 넘으면 tmux에 넘기기 전에 `보낼 텍스트가 tmux 한 번 전달 한도를 넘음: N바이트 > 16000바이트 (tmux 제약)`으로 바로 거부. 한글은 글자당 3바이트라 약 5,300자. 긴 내용은 파일로 저장하고 경로를 보낼 것.

해결된 것:
- 이름 재사용 시 이전 세션 훅의 오염, `/clear` 뒤 옛 트랜스크립트 읽기, purge 뒤 폴더 되살아남 → 세션별 훅 폴더 ([세션 고유 키와 훅 폴더](#세션-고유-키와-훅-폴더)).
- 동시 `send`가 한 입력으로 합쳐짐 (0.2초 이하 간격이면 항상 `firstsecond`처럼 합쳐졌음), 작업 중에 보낸 메시지가 진행 중인 턴에 끼어듦 → 세션 락 + idle 대기 ([send](#send)). 실제 claude에서 이벤트 2개를 0.1초 간격으로 넣어도 턴 2개로 따로 처리되고, 자동 답장도 각자 맞게 감.
- Esc 중단 뒤 `busy`에 멈춰 `wait`/`send`가 막힘 → 사람 개입으로 처리 ([Esc 중단](#esc-중단--사람이-개입한-것)).
- 트랜스크립트 파서가 명령 줄·압축 요약·백그라운드 알림을 턴으로 봄 → 사람 입력만 턴 ([report](#report-결과-보고)).
