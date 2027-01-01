# Cardinal MCP

[한국어](mcp.md) · Related: [server](server.en.md), [session system](session-system.en.md), [SDK mode](sdk-mode.en.md)

**When the Cardinal server is running, models inside sessions drive Cardinal only through MCP tools (`mcp__cardinal__*`).** tmux + Claude Code sessions and SDK sessions use the same MCP on the same server. The `cardinal` CLI stays, but it's for humans stepping in.

## Why the change

There used to be two paths:

- tmux sessions: the system prompt carried the CLI's absolute path and usage, and the model ran `cardinal new/send/reply …` through Bash
- SDK sessions: tools came from an in-process MCP server (`create_sdk_mcp_server`)

So the tools were implemented twice, and both relied on the model following the prompt. A worker could create sessions by calling the CLI, and the caller was known only through an environment variable (`CARDINAL_SESSION`).

Now:

- The tools live in one place, `server/cardinal_server/mcp_server.py`, shared by both backends
- The server decides the tool list per role: workers don't see master tools at all
- The caller is verified with a key on every request (not an environment variable)
- Usage lives in the tool descriptions, so the prompts got shorter

## Layout

```
                    cardinal-server (FastAPI)
                     └ /mcp  ── CardinalMcp.app
                          ├ /mcp/worker  → MCPServer "cardinal" (reply, session_list, session_send/wait/report → existing workers only, drive_*)
                          └ /mcp/master  → MCPServer "cardinal" (above + session_new/kill/screen/keys/answer, can call anyone)
                               ▲ checks X-Cardinal-Instance / X-Cardinal-Key (401 / 403)
              ┌────────────────┴────────────────┐
   tmux claude (started by the CLI)        SDK session (in the server)
   --mcp-config '{"mcpServers":{"cardinal":  mcp_servers={"cardinal":
     {"type":"http","url":…,"headers":…}}}'    {"type":"http","url":…,"headers":…}}
   --allowedTools mcp__cardinal            allowed_tools=[…, "mcp__cardinal"]
```

- Streamable HTTP, **stateless** (each request stands alone), so a server restart doesn't leave sessions with stale MCP session state.
- Both `/mcp/worker` and `/mcp/worker/` work (`Mount` wants a trailing `/`, so a small dispatcher sits in front).
- Mounted before the web UI catch-all (`/{path}`); otherwise `/mcp/...` falls into it (measured: 405).

## Session channel (default shared channel)

A session-to-session asynchronous message path that every session (master, worker, admin) shares **with no setup**. Unlike `session_send wait=true` it doesn't hold the caller until the other side finishes: posting returns immediately. It is separate from the external channels (Discord/Slack → routes).

```
A: channel_post(to="B", text="do this")  → returns at once (A may end its turn)
        │ the server feeds it into B's input (queued after B's current work)
        ▼
B: [cardinal:msg msg_ab12…] A → you ... does the work →  channel_post(to="A", reply_to="msg_ab12…", text="result")
        │ the server feeds it into A's input (starts a new turn even if A was idle)
        ▼
A: [cardinal:msg msg_cd34…] B → you · result for msg_ab12… ...
```

- **What the receiver sees** starts with `[cardinal:msg <ID>] <sender> → you`. For a `task` it adds a note to send the result with `channel_post(to=sender, reply_to=<ID>)`; the response text alone is not delivered.
- **kind**: `task` (default), `result` (default when `reply_to` is given; no reply needed), `info` (notice; default for broadcasts).
- **Broadcast** `to="*"`: masters/admin only. Goes to every other live session (each may run a turn, so use sparingly).
- **Threads**: messages chained by `reply_to` share a `thread` (the first message ID); `channel_read(thread=…)` shows them together.
- **When it can't be delivered** (receiver ended, or waiting on an approval/question): recorded as failed and Cardinal tells the sender with an `info` message, so nobody waits forever. Broadcasts don't notify.
- **Guards**: 20,000 chars per message (write big things to the web drive and send the path), 20 recipients, 30 posts per minute per session, 40 levels per thread (stops endless back-and-forth).
- **tmux sessions** use it the same way when attached to the Cardinal MCP (created while the server was up). A session without MCP can receive but can't reply on the channel.
- **Records / watching**: DB tables `bus_messages` / `bus_deliveries`; `GET /api/bus?session=&thread=&limit=`; live on `/ws/channel` (`{"type":"bus","message":…}`, `{"type":"bus_delivery","msg_id","session","status","error"}`).

## Channel event history (`event_history`)

An external channel (Discord, Slack, Stage, local) event arrives as a single `[cardinal:event <ID>]`. When the agent needs context it can load **several earlier events in one call**.

- **Route option `history`** (0–100, default 0 = cannot load): the most events the agent may load **at once** for events received through this route. Set per route (web UI route form "이전 대화 불러오기 (최대 개수)", `route_add(history=…)`, `POST …/routes {"history": N}`)
- Event messages delivered by a route with the option on get an `이전 대화: …` line (tool name and the cap). History is **not attached automatically**; it is loaded on demand so the input doesn't bloat
- `event_history(event_id, n?, scope?)`: `n` defaults to and is capped by the route's `history`. Returns the `n` messages that came **before** that event, oldest first. Each text is clipped to 2000 characters
- **Attachments**: history items with files carry `attachments` as `{filename, size, content_type, url, local_path | error}` (Stage items also have `drive_path`; files a session sent are under that message's `files`). When fetched directly from Slack, Cardinal downloads each file to `<CARDINAL_HOME>/inbox/_history/slack/<channel>/<fileId>_<name>` (the same file is not downloaded twice) and returns that path as `local_path`. At most 20 files per call; the rest and failures get `error` and `url` only. Downloading needs the `files:read` scope. When falling back to the recorded history (db), the `local_path` saved at event time is returned as is
- **Route option `history_source`** (default `slack`):
  - `slack`: fetched **directly from Slack** (`conversations.history` / `conversations.replies`). Includes conversation from before the server connected, messages people posted, and the Cardinal bot's own (`from_me`). Needs the bot scopes `channels:history`, `groups:history`, `im:history`, `mpim:history` (in the default manifest). If that fails (missing scope, bot not in the channel, rate limit, …) it **falls back to Cardinal's records** and says why in `note`. `source` in the response tells `slack` from `db`
  - `db`: only the events Cardinal stored (`channel_events`) plus the replies sent to each (`replies`), i.e. what it received while connected
  - Platforms other than Slack (Discord, local) always use `db`
- **`scope`** (when fetching from Slack): `auto` (default) = the earlier messages of the thread if the event is inside one, otherwise the channel body / `thread` / `channel`. The `db` source is always per channel
- Slack events now store the message time (`source_ts`) and thread (`thread_ts`) when received. Events received before this feature have no time, so they fall back to `db`
- Not allowed if that event was never delivered to this session, the delivering route has `history` 0, or the route was deleted
- tmux sessions without MCP use `cardinal history <event-id> [n]` (CLI, JSON output); REST is `GET /api/events/<id>/history?session=<name>&n=<N>&scope=<auto|thread|channel>` (CLI: `--scope`)

## Posting to a channel directly (`router_send`)

`reply` answers a received event; `router_send` posts a **new message** (notice, announcement, report) with no event. It cannot post anywhere: only to channels **a route allows**:

- **Route option `allow_send`** (default off): to turn it on the route must have a concrete `platform` (not `*`) and a `channel`. Otherwise REST returns 422, `route_add` errors, and the web UI disables the checkbox. Per route
- `router_send_targets()`: `route_id / platform / channel` of my enabled routes that have `allow_send`
- `router_send(channel, text, files?, platform?, thread_ts?)`: `channel` is one from that list (name, with or without `#`, or ID). Pass `platform` if the same name exists on several platforms. Only the session's **own** routes count; anything not in the list is refused, and so is a disabled or deleted route. `thread_ts` (Slack only, like `1796778769.155939`) posts the message as a **thread reply** to that message (omit it to post in the channel body). The `id` of an `event_history` item is that message's ts; for a reply inside a thread, pass the item's `thread_ts` (the parent) to continue the same thread. A thread parent carries `replies` (reply count). Discord and local refuse it
- Name → ID: first from the stored event records, otherwise Slack uses `conversations.list` (channels the bot can see) and Discord searches the text channels of the servers the bot is in. If a name is ambiguous, write the channel ID in the route. The bot must be in the channel
- Limits: 10 per minute per session, 8000 characters, attachments as for `reply` (10 files, 10MB each). Slack and Discord split long text. It is a new top-level message, not a thread or reply
- Every post is stored in `channel_posts` (failures too), announced on `/ws/channel` as `post_saved`, and listed at `GET /api/channel/posts`. Separate from event replies (`replies`)
- Only sessions attached to MCP (SDK sessions, tmux sessions with MCP). The `local` platform pushes `{"type":"post", "channel", "text", "files"}` to `/ws/channel` subscribers

## Tools

| Tool | Worker | Master | What it does |
| --- | :-: | :-: | --- |
| `reply(event_id, text, files[])` | ✓ | ✓ | reply to a channel event. files may be relative to the working dir; max 10, 10MB each |
| `router_send_targets()` | ✓ | ✓ | channels I may **post to directly** (routes with `allow_send` on and an explicit channel) |
| `router_send(channel, text, files[]?, platform?, thread_ts?)` | ✓ | ✓ | send a **new message** to an external channel (Discord, Slack, Stage, local), not a reply to an event → [Posting to a channel directly](#posting-to-a-channel-directly-router_send) |
| `event_history(event_id, n?)` | ✓ | ✓ | load the channel's **earlier conversation, n events at once** (oldest first, with the replies sent to each). The cap is the `history` option of the route that delivered the event → [Channel event history](#channel-event-history-event_history) |
| `session_list()` | ✓ | ✓ | session list (name, role, backend, state, working dir, creator) |
| `channel_post(to, text, reply_to?, kind?)` | ✓ | ✓ | post to the **default session-to-session channel**. Non-blocking (returns right away). `to` is one or more session names; masters/admin can broadcast with `"*"` → [session channel](#session-channel-default-shared-channel) |
| `channel_read(limit?, thread?)` | ✓ | ✓ | messages I sent or received (oldest first), plus delivery results for the ones I sent |
| `drive_list` `drive_read` `drive_write` `drive_move` `drive_delete` | ✓ | ✓ | work with webdrive files (list, read/write text, move, delete). A path without `/` is relative to my session folder → [webdrive](drive.en.md) |
| `drive_upload(src, path?, keep_source?)` / `drive_load(path, dest?)` | ✓ | ✓ | move local → drive / copy drive → local |
| `session_new(name, prompt?, role?, cwd?, backend?, wait?, timeout_s?, attachments?, agent?)` | | ✓ | create a worker. cwd, backend and agent (claude/agy/codex, tmux-to-tmux only) default to the caller's (for an admin, cwd defaults to the Cardinal repo). Records the parent |
| `session_send(name, text, wait=true, timeout_s?, now?, attachments?)` | ✓* | ✓ | send an instruction (queued after the current work). `attachments`: drive files to hand over |
| `session_wait(name, timeout_s?)` | ✓* | ✓ | wait for the current work to finish, then report. Returns right away on a question/permission wait |
| `session_report(name)` | ✓* | ✓ | alive?, working/done/interrupted, last human turn in full, pending questions (SDK) |
| `session_kill(name, purge?)` | | ✓ | end a session |
| `session_screen(name, lines?)` | | ✓ | screen of a tmux session (check approval dialogs) |
| `session_keys(name, keys[])` | | ✓ | keys to a tmux session (handle dialogs) |
| `session_answer(name, pending_id, answers?, allow?, message?)` | | ✓ | answer an SDK session's question/permission |

- send/wait/kill/keys on yourself are refused.
- **Worker rules (✓\*)**: workers can't create sessions (no `session_new`). Instead they can hand work to **existing workers** with `session_send`/`session_wait`/`session_report` and get the result back. Calling a master or an unknown session is refused (`워커는 마스터를 부를 수 없음` = workers can't call masters, `모르는 세션 … 워커는 새 세션을 못 만듦` = unknown session, workers can't create sessions). Masters can call anyone.
- **Deadlock guard**: the server tracks who is waiting on whom (`session_send wait=true`, `session_wait`) and refuses a wait that would loop back to the caller. E.g. w1 calls w2 with wait, and inside that turn w2 sends to w1 with wait: w1's turn can't end, so both would hang until timeout → `교착: …` (deadlock) error. `wait=false` isn't blocked.
- Waiting tools (`session_send wait`, `session_wait`, `session_new wait`) cap at 3600s. The session side's MCP timeout is raised with `MCP_TOOL_TIMEOUT=3700000` (ms) (tmux via env, SDK via `env`).
- All tools go through the server's `Sessions` (backend dispatch), so a tmux master can create SDK workers and an SDK master tmux workers.

## Who's calling

- Server secret: `~/.cardinal/mcp.key` (created on first server start, 0600)
- Session key: `HMAC-SHA256(secret, instanceId)`, sent as `X-Cardinal-Instance: <instanceId>` and `X-Cardinal-Key: <key>`
- The server recomputes and compares the key on every request, then looks up the session row (syncing once more if a just-started tmux session isn't in the DB yet). Deleted session → 401; a worker calling `/mcp/master` → 403.
- No per-session token has to be stored, and the CLI can derive the key from the same file.
- The same OS user can read the key file. This decides "which session is calling, with which role"; it isn't a security boundary within one user.
- Separate from `CARDINAL_TOKEN` (web/API token). `/mcp` only takes session keys.

## Attaching it to sessions

### tmux sessions (`cardinal new`)

`mcpAttach()` in `src/session.ts`:

1. Server URL: `CARDINAL_SERVER_URL` (set by the server when it calls the CLI) → else `~/.cardinal/server.json`
2. Attach if `~/.cardinal/mcp.key` exists and `/api/health` answers within 1.5s (200/401)
3. Put `--mcp-config <JSON> --allowedTools mcp__cardinal` early in the claude args (both take multiple values, so at the end they'd swallow the initial prompt)
4. Use the MCP system prompt (below), write `"mcp": true` to `meta.json`, set env `MCP_TOOL_TIMEOUT=3700000`

With no server, or with `--no-mcp`, it's the old way: the CLI prompt and `mcp: false`. That's for people using only the CLI without a server.

When the server creates a session from a master tool, it passes the parent to the CLI via env `CARDINAL_PARENT_NAME` / `CARDINAL_PARENT_ID` (an SDK master has no meta file, so env is the only way). Before, tmux workers created by an SDK master lost their parent record.

### agy sessions (`cardinal new --agent agy`)

Antigravity CLI can't take a per-session MCP config. Instead, the Cardinal plugin (`~/.gemini/config/plugins/cardinal/`) registers a stdio bridge (`src/agy-mcp.ts`) as the `cardinal` server. The bridge forwards requests to the same HTTP endpoint with the same headers, built from `CARDINAL_MCP_URL`/`CARDINAL_INSTANCE`/`CARDINAL_MCP_KEY` in the tmux env. Permission comes from `mcp(cardinal_cardinal/*)` in `--settings` `permissions.allow`. The server is stateless, so nothing needs reattaching after a server restart (`mcp-reconnect` succeeds immediately). Details in [session-system.en.md](session-system.en.md#antigravity-sessions-agy).

### codex sessions (`cardinal new --agent codex`)

Codex CLI speaks Streamable HTTP MCP natively, so no bridge is needed. At launch the URL is given with `-c mcp_servers.cardinal.url=…`, and the `X-Cardinal-Instance`/`X-Cardinal-Key` headers are read from tmux environment variables through `env_http_headers` (the key never shows in the command line). Tool names are the same `mcp__cardinal__*` as claude's, with `tool_timeout_sec=3700` and `default_tools_approval_mode="approve"`. See [session-system.en.md](session-system.en.md#codex-sessions-codex).

### SDK sessions

`_build_options()` in `sdk.py` puts the same HTTP config into `mcp_servers["cardinal"]` (`mcp_server.mcp_config()`). The in-process MCP server is gone.

`resume_on_start` sessions start only once the server is accepting requests (`resume_when_serving`). During lifespan startup `/mcp` isn't served yet, so starting them then would fail to connect the Cardinal tools.

### Prompts

Prompts for MCP sessions (tmux: `MCP_*_PROMPT` in `src/session.ts`, SDK: `sdk.py`; same content):

- Common: "drive Cardinal only via `mcp__cardinal__*`; the CLI is for humans, don't call it through Bash"; `[cardinal:event <ID>]` marks an external event and replies only arrive via `mcp__cardinal__reply`
- Worker: can't create sessions; hands work to existing workers with `session_send`/`session_wait`/`session_report` (not masters). Can read/write other sessions' drive folders
- Master: `session_new` workers instead of built-in subagents, `session_send`/`session_wait`/`session_report`, when stuck `session_screen`+`session_keys` (tmux) / `session_answer` (SDK), `session_kill`

The reply hint at the end of channel deliveries matches the session: sessions with `sessions.mcp` (SDK always) get `mcp__cardinal__reply`, others `cardinal reply …`.

## When the server restarts

- **tmux claude doesn't reconnect a dropped MCP server by itself** (measured: after a server restart the tools stay gone, and asking again just says "not connected").
- So once the server is accepting requests, it runs `cardinal mcp-reconnect <name>` for each live tmux session with `mcp`:
  - queues on the same session lock as send and waits for current work to finish
  - types `/mcp reconnect cardinal` + Enter (works directly, no menu; measured)
  - succeeds when a new "Successfully reconnected to cardinal" appears on screen
- SDK sessions end and restart with the server, so they reconnect anyway.
- tmux sessions created while the server was down stay in CLI mode (`mcp: false`); they don't switch to MCP later.

## Shutdown

- No server→session notification stream (`GET` SSE); `GET` gets 405.
  - Left open, the claude processes keep holding those connections. Uvicorn then waits for them on shutdown and never reaches SDK session cleanup (lifespan shutdown). Measured: still not exited minutes after SIGTERM. The SDK claudes hold the connection, and stopping those claudes is exactly what lifespan shutdown does, so they wait on each other.
- `timeout_graceful_shutdown=5`: long MCP calls (`session_wait` etc.) or POST streams clients keep open are cut after 5s and cleanup proceeds. Shutdown now takes about 6s.

## Verified

On a scratch server (`--sdk`, haiku model):

- `/mcp/worker`, `/mcp/worker/`, `/mcp/master` without a key → 401, unknown path → 404. With an MCP client: worker key → 2 tools; the same key on `/mcp/master` → 403
- tmux worker created via the API: `meta.mcp=true`, called `mcp__cardinal__session_list` without a permission prompt
- tmux master used `session_new` to create a tmux worker and an SDK worker, collected their answers ("apple", "banana") with `wait`; both `parent=tm1`
- SDK master created a tmux worker, then `session_send(wait=false)` → `session_wait` → `session_report` → `session_kill(purge)`; worker `parent=sm1`
- local channel event → tmux worker replied "5" via `mcp__cardinal__reply` (`source: tool`)
- `cardinal new` without a server → `mcp: false` (CLI mode) / with a server → `true`, `--no-mcp` → `false`
- Server restart: the `resume_on_start` SDK master came back with Cardinal MCP connected (10 tools); 3 tmux sessions got an automatic `/mcp reconnect` and could call tools again
- Shutdown: before blocking `GET`, still not exited minutes after SIGTERM (cause above) → after, 6s

## Notes

- While the server is down, tmux sessions calling Cardinal tools fail (connection refused). They reattach as above once it's back.
- A session whose MCP connection failed at startup (e.g. the server misbehaved then) reattaches on the next server restart's `mcp-reconnect`, or a human runs `cardinal mcp-reconnect <name>`.
- haiku sometimes gets tool arguments wrong (left out `backend` and got an SDK worker; `message` instead of `text`). It reads the error and fixes it.
- The SDK warning `CanUseToolShadowedWarning: can_use_tool will not be invoked for: mcp__cardinal` is intended (Cardinal tools aren't gated).
- Not tried yet: an actual `session_wait` over 10 minutes, a real Discord bot.
