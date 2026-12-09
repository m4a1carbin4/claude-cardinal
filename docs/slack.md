# 슬랙 채널

[English](slack.en.md) · 관련: [서버](server.md) (채널·라우트·답장 흐름), [카디널 MCP](mcp.md)

디스코드처럼 슬랙 메시지를 라우트 따라 세션에 넘기고, 세션이 `mcp__cardinal__reply`(또는 `cardinal reply`)로 답함. 라우트·자동 답장·첨부 저장은 디스코드와 같은 걸 씀 ([서버](server.md) 흐름 C~E). 서버가 떠 있을 때만 있음.

**Socket Mode**로 붙음: 서버가 슬랙에 웹소켓으로 먼저 접속해서 이벤트를 받음. 그래서 공개 URL(Request URL)이 필요 없고 서버가 127.0.0.1 에만 떠 있어도 됨.

## 켜기

토큰 두 개가 다 있어야 켜짐. 하나만 있으면 경고 로그만 남기고 꺼짐.

| 환경변수 | |
| --- | --- |
| `SLACK_BOT_TOKEN` | 봇 토큰 `xoxb-…`. 메시지 보내기, 채널·사용자 이름, 파일 받기/올리기 |
| `SLACK_APP_TOKEN` | 앱 토큰 `xapp-…` (scope `connections:write`). Socket Mode 접속 |

```sh
SLACK_BOT_TOKEN=xoxb-… SLACK_APP_TOKEN=xapp-… uv run cardinal-server
# launchd 로 띄운 서버면 토큰을 넣고 다시 설치 (plist 에 평문으로 들어감)
SLACK_BOT_TOKEN=xoxb-… SLACK_APP_TOKEN=xapp-… ./autostart.sh install --sdk
```

로그에 `슬랙 연결됨: <봇 이름> (<워크스페이스>)`가 뜨고 `GET /api/health`의 `channels.slack`이 `ready`면 OK. 토큰이 틀리면 `failed: SlackApiError: invalid_auth` 처럼 슬랙 오류 코드가 보이고 슬랙만 꺼짐 (서버는 그대로). 웹 UI 위쪽에도 "슬랙" 상태가 뜸 (꺼져 있으면 안 보임).

## 슬랙 앱 만들기

1. https://api.slack.com/apps → **Create New App** → **From a manifest** → 워크스페이스 고르기 → 아래 YAML 붙여넣기 → Create.
2. **Basic Information → App-Level Tokens → Generate Token and Scopes**: 이름 아무거나, scope `connections:write` → 나온 `xapp-…`가 `SLACK_APP_TOKEN`.
3. **Install App → Install to Workspace** → 허용 → 나온 **Bot User OAuth Token** `xoxb-…`가 `SLACK_BOT_TOKEN`.
4. 봇이 메시지를 볼 채널에서 `/invite @Cardinal`. 봇이 들어간 채널 메시지만 옴 (DM 은 바로 됨).

```yaml
display_information:
  name: Cardinal
features:
  bot_user:
    display_name: Cardinal
    always_online: true
  app_home:
    messages_tab_enabled: true
    messages_tab_read_only_enabled: false
oauth_config:
  scopes:
    bot:
      - app_mentions:read
      - channels:history
      - groups:history
      - im:history
      - mpim:history
      - channels:read
      - groups:read
      - im:read
      - mpim:read
      - users:read
      - chat:write
      - files:read
      - files:write
settings:
  event_subscriptions:
    bot_events:
      - app_mention
      - message.channels
      - message.groups
      - message.im
      - message.mpim
  interactivity:
    is_enabled: false
  org_deploy_enabled: false
  socket_mode_enabled: true
  token_rotation_enabled: false
```

권한이 하는 일: `*:history` + `message.*` 이벤트 = 메시지 받기, `app_mentions:read` = 멘션 받기, `*:read`·`users:read` = 채널·사람 이름, `chat:write` = 답장, `files:read`/`files:write` = 첨부 받기/올리기. 멘션만 받고 싶으면 `message.*`와 `*:history`를 빼도 됨 (그럼 `match: mention` 라우트만 맞음). 권한을 바꾸면 앱을 다시 설치해야 함.

## 라우트

```json
{"platform":"slack","channel":"dev","trigger":"!ask","match":"prefix"}
{"platform":"slack","match":"mention","auto_reply":true}
{"platform":"slack","channel":"rdk-alert","trigger":"Response Error","match":"contains","allow_bots":true}
```

- `channel`은 채널 이름(`dev`, `#dev`) 또는 ID(`C0123…`). DM 은 이름이 `dm`.
- `mention`은 봇을 `@`한 메시지. 본문에서 `<@U…>` 멘션은 떼고 넘김.
- `allow_bots: true`면 다른 봇·앱(웹훅, 알림 연동, Workflow Builder 등)이 보낸 메시지도 받음. 기본은 사람 메시지만. 이 봇 자신은 항상 뺌 (답장 루프 방지). 웹 UI 라우트 입력의 "다른 봇 메시지도 받기".
- 웹 UI 라우트 입력의 플랫폼에 `slack`이 있음. `platform: "*"`면 디스코드·슬랙·local 다 맞음.

## 받는 메시지

`message`(채널, 비공개 채널, DM, 그룹 DM)와 `app_mention` 이벤트를 받아서 `InboundMessage`로 바꿈.

| 필드 | 값 |
| --- | --- |
| `channel_id` / `channel_name` | 채널 ID / 이름 (`conversations.info`, 기억해 둠). DM 은 `dm` |
| `guild` | 워크스페이스 이름 |
| `author` | 표시 이름 → 실명 → 사용자 이름 순 (`users.info`, 기억해 둠). 봇은 `username` → `bot_profile.name` |
| `message_id` | **답장할 스레드 ts**: 스레드 안이면 그 스레드, 채널 메시지면 그 메시지 ts, DM 은 비움 |
| `mentions_bot` | `app_mention` 이거나 본문에 `<@봇>`이 있으면 |
| `content` | `text` + `attachments`(pretext, title, text, fields). `text`가 비었으면 `blocks`에서 글자만. 링크 `<url\|글>` → `url`, `<#C1\|이름>` → `#이름`, `&amp;`·`&lt;`·`&gt;` 되돌림 |
| `from_bot` | `bot_id`가 있거나 subtype 이 `bot_message`. `allow_bots` 라우트에만 맞음 |
| 첨부 | `url_private_download`를 봇 토큰으로 받음. `files:read`가 없으면 슬랙이 로그인 페이지(html)를 200 으로 줘서 그걸 오류로 잡음 |

- 무시: 이 봇 자신의 메시지 (답장 루프 방지), 수정·삭제·입장 같은 subtype (`file_share`, `thread_broadcast`, `bot_message`는 받음).
- 다른 봇 메시지는 받긴 하지만 `allow_bots` 없는 라우트엔 안 맞음. 이벤트 기록(`channel_events`)엔 남음.
- 멘션은 `message`와 `app_mention`이 둘 다 오고, 슬랙이 같은 이벤트를 다시 보내기도 해서 (채널, ts)로 한 번만 처리.
- 슬랙은 3초 안에 ack 를 받아야 해서 받자마자 ack 하고 처리함.

## 답장

- 채널 메시지에는 **그 메시지 스레드**로 답함 (채널을 안 어지럽히게). 스레드 안에서 온 건 그 스레드로. DM 은 스레드 없이.
- 글은 4000자씩 나눠 보냄 (슬랙 권장 길이). 파일은 `files_upload_v2`로 같은 스레드에 올림.
- 파일 한도는 CLI·답장 API 의 기존 한도(10개, 각 10MB)를 그대로 씀.
- 돌려받는 ID 는 보낸 메시지 ts 들과 올린 파일 ID.

## 이전 대화 (슬랙에서 직접)

라우트 `history` 가 켜져 있고 `history_source` 가 `slack`(기본)이면 `event_history` 가 카디널 기록이 아니라 슬랙 API 로 직접 읽음.

- 스레드 안 이벤트면 `conversations.replies`, 채널 본문이면 `conversations.history` (`scope`: `auto` / `thread` / `channel`). 그 이벤트보다 먼저 온 것 n개, 오래된 것부터.
- 이 봇이 보낸 메시지는 `from_me: true`, 작성자 `나(카디널 봇)`.
- 첨부파일은 카디널이 내려받아 `<CARDINAL_HOME>/inbox/_history/slack/<채널>/<파일ID>_<이름>` 에 저장하고 `attachments[].local_path` 로 줌 (같은 파일은 다시 안 받음, 한 번에 20개, 실패는 `error`). `files:read` 필요.
- 슬랙 호출이 실패하면(권한 부족 `missing_scope`, 봇이 채널에 없음, 호출 제한 등) 카디널이 받아 둔 기록으로 대신하고 `note` 에 이유를 적음. 필요한 권한은 위 manifest 의 `*:history`.
- 자세한 건 [카디널 MCP](mcp.md#채널-이벤트-이력-event_history).

## 채널로 직접 보내기

라우트 `allow_send` 가 켜진 (채널이 명시된) 슬랙 라우트가 있으면 그 세션이 `router_send` 로 이벤트 없이 그 채널에 새 메시지를 보냄. `chat.postMessage` (채널 이름이면 `conversations.list` 로 ID 를 찾음), 파일은 `files_upload_v2`. `thread_ts` 를 주면 두 호출 모두 그 스레드에 답글로 (이전 대화 항목 `id`/`thread_ts` 로 특정 메시지 스레드에 답하기). 기록은 `/api/channel/posts`. 자세한 건 [카디널 MCP](mcp.md#채널로-직접-보내기-router_send).

## 서버가 여럿일 때

슬랙 앱 하나(앱 토큰 하나)에 Socket Mode 연결이 여러 개 붙으면 이벤트가 연결들에 **나뉘어** 전달돼서 서버끼리 이벤트를 가져감. 카디널 서버마다 **슬랙 앱을 따로** 만들고, 그 앱의 봇 토큰(`xoxb-`)과 앱 토큰(`xapp-`)을 짝으로 넣을 것 (서로 다른 앱의 토큰을 섞으면 안 됨).

## 파일

| 파일 | |
| --- | --- |
| `server/cardinal_server/channel/slack_adapter.py` | Socket Mode 접속, 이벤트 → `InboundMessage`, 답장 |
| `server/cardinal_server/app.py` | 토큰 있으면 어댑터 시작, `/api/health`의 `slack` |
| `server/cardinal_server/router.py` | 멘션 떼기 (`<@U…>`, `<@U…\|이름>`) |

## 확인한 것 / 안 한 것

- 슬랙 API 를 가짜로 바꿔서: 채널 메시지·멘션 중복·봇 메시지·수정 이벤트·스레드·DM+파일 변환, 라우트 매칭(mention, prefix), 4000자 나누기, 스레드 답장, DM 답장, 파일 올리기 인자
- 로컬 HTTP 서버로 첨부 받기 (Bearer 토큰, 로그인 페이지면 오류)
- 가짜 토큰으로 서버 시작 → 서버는 뜨고 `slack: failed: SlackApiError: invalid_auth`
- 실제 슬랙 워크스페이스에 연결해 돌리는 중 (이벤트 받기·답장). 이전 대화 직접 조회·첨부 내려받기·`router_send` 는 가짜 어댑터로만 확인, 실제 슬랙으로는 아직 안 돌려봄
