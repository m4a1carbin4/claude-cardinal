# Admin session

[한국어](admin-session.md) · Related: [SDK mode](sdk-mode.en.md), [Cardinal MCP](mcp.en.md), [server](server.en.md)

**One master session** that looks after the whole Cardinal install. Every time the SDK-mode server (`cardinal-server --sdk`) starts, the server brings it up itself and continues **the same session ID and the same claude conversation**. You talk to it and have it manage sessions, routes and channels.

## Multi-agent tmux admin (default, `CARDINAL_ADMIN_BACKEND=tmux`)

The section below describes the legacy single SDK admin. By default the server instead starts **three tmux master sessions** in the [admin folder](#admin-folder-cardinaladmin) (the Korean [admin-session.md](admin-session.md) has the full description):

- `<CARDINAL_ADMIN>-claude` (Claude Code), `<CARDINAL_ADMIN>-agy` (Antigravity CLI) and `<CARDINAL_ADMIN>-codex` (OpenAI Codex CLI, skipped alone when `codex` isn't on PATH — see [Codex sessions](session-system.en.md#codex-sessions-codex)). Reserved names; all have `/mcp/admin` rights and share the drive folder `/sessions/<base>` (`NOTES.md`; `stage-history.*` is an archive of the old stage).
- Each one gets a default route to its own [stage](stage.en.md) channel (`claude` / `agy` / `codex`) and talks there like on any other channel (`[cardinal:event …]` → `reply`), with a separate history per channel.
- There is no automatic failover on a usage limit. Switch channels on the stage yourself (`agy · 프라나`); sessions hand work over through `NOTES.md` and `channel_post`.

### Admin folder (`~/.cardinal/admin`)

The fixed working directory of the tmux admin sessions. They start here instead of in the code repo (the live checkout) and share one set of rules and work records. Move it with `CARDINAL_ADMIN_HOME` (default `$CARDINAL_HOME/admin`).

```
~/.cardinal/admin/
  AGENTS.md            shared rules, read directly by codex and agy
  CLAUDE.md            for claude, only imports @AGENTS.md
  work/FORMAT.md       record format
  work/registry.json   current state of each task {"version":1,"updated_at":…,"tasks":[…]}
  work/history.jsonl   append-only history, one line per change
  .profile.json        hashes of the rule files as the server last wrote them
```

- **Rules in short**: admins manage, analyse and propose; unless asked otherwise they hand the main work to workers. They classify each request first, and a stage request gets its answer before the work starts. If the records show a related task in progress, it goes to that session; a new worker is only for a new category or for work that has to run in parallel
- **Source**: `server/cardinal_server/admin_profile/*.tmpl` (in Korean). Paths and session names are filled in when the files are written
- **Seeding and updates**: each time the server checks an admin session (server start, revive from the stage) it brings the folder up to date
  - Missing rule files are created (also after you delete one)
  - A file that is still exactly as the server wrote it follows template changes. **Files you edited are left alone** (delete the file to go back to the template)
  - `registry.json` and `history.jsonl` are only created, empty, when missing. Existing ones are never written, even if they don't parse
- **Readable dirs**: claude and agy get the drive, Cardinal data and the repo through `--add-dir`. For codex `--add-dir` means writable, so the repo is left out (it can read it anyway)
- **Default working dir of workers**: when an admin omits `cwd` in `session_new` or `repo` in `session_new_worktree`, it's the Cardinal repo, not the admin folder
- **Characters**: names, speaking style and expression codes stay out of the shared rule files. Each session still gets its own through the system prompt (`MCP_ADMIN_PROMPT` in `src/session.ts`)
- **Older sessions**: an admin session created in the repo keeps that directory when revived, so its conversation and the personality built up in it carry on. The admin folder applies once a session is created anew, i.e. when its record (`sessions/<name>/`) is gone
- The SDK admin (`CARDINAL_ADMIN_BACKEND=sdk`) still runs in the repo

### Moving over from the old admins

A tool that carries the records and work of admins that ran in the repo over to new sessions in the admin folder. Run it in `server/`. It never stops or starts a session.

```
python -m cardinal_server.admin_migrate plan   --out DIR            draft: registry.json, history.jsonl, handoff/<session>.md, review.md
python -m cardinal_server.admin_migrate check  --from DIR           validate the edited draft
python -m cardinal_server.admin_migrate apply  --from DIR --yes     put it in the admin folder (only while that is empty)
python -m cardinal_server.admin_migrate backup --agent A --out DIR  copy of the session record and DB (stopped sessions only, --with-conversation adds the conversation)
```

- `plan` only reads Cardinal and agent data. Tasks are guesses from channel messages, sessions and git, so each one carries `needs_review`. `apply` refuses until a human has checked them and set it to `[]`
- `handoff/<session>.md` has real stage replies of that character, likely user preferences, claude's auto memory and where the old conversation is. The new session reads it in its first turn
- Drafts contain conversation text (mode 600, values that look like tokens are masked)
- Switch one session at a time: `cardinal kill <name>` → move `sessions/<name>/` aside (don't delete it) → revive from the stage. To go back, stop the new session, put that folder back and revive: the old conversation continues. Don't use `--purge`, it can't be undone

## How it starts

- Named `cardinal` (change with `CARDINAL_ADMIN`, `CARDINAL_ADMIN=0` turns it off). SDK mode only
- On the first start it creates the session row, and from then on **keeps using that one row** → neither the Cardinal session ID (`id`) nor the claude conversation ID (`claude_session_id`) changes
- It starts once the server accepts requests (same path as `resume_on_start`, since it has to attach to the Cardinal MCP)
- If an SDK session with that name already exists, it's turned into the admin and continued. If a tmux session uses the name, it only logs a warning and doesn't start
- Role `master`, working directory = the Cardinal repo, `sdk_options` has `admin: true`, `resume_on_start: true`
- If the conversation file (`~/.claude/projects/…/<ID>.jsonl`) is gone, it starts **a new conversation with the same ID** (ID kept). If resuming itself fails (corrupt file etc.), it starts with a new ID anyway (the admin should exist while the server runs)

## How it differs

| | Admin | Regular master |
| --- | --- | --- |
| Cardinal MCP | `/mcp/admin` (master tools + the admin tools below) | `/mcp/master` |
| System prompt | master prompt + admin prompt (repo/data locations, rules) | master prompt |
| Readable dirs | repo + drive + Cardinal data (`~/.cardinal`: DB, logs) | working dir + drive |
| Delete (`purge`) | no. Only kill; it comes back on the next server start | yes |
| Restart as a new conversation (`resume=false`) | no (continues the same conversation) | yes |
| `session_kill` from another session | no (humans only, via web UI/API) | masters can |
| Name | reserved. No other session can be created with it | |

Talking through a character: [stage](stage.en.md) (the main page `/`).

The web UI shows an `admin` badge, `GET /api/health` has `admin: {name, state, alive}`, and session rows have `admin: true`.

## Admin tools (only on `/mcp/admin`)

| Tool | What it does |
| --- | --- |
| `session_restart` | bring an ended session back. SDK: `resume=true` (default) continues the conversation; tmux: only when tmux is gone, same conversation (`cardinal revive`) |
| `route_list` | channel routes (only one session's with `session`), each with its session name |
| `route_add` | add a route (`session`, `platform`, `channel`, `trigger`, `match`, `auto_reply`, `allow_bots`, `history`, `history_source`, `allow_send`) |
| `route_delete` | delete a route (`route_id`) |
| `server_status` | server URL, SDK mode, channel connection states, session counts |
| `event_list` | recent channel events with delivery and reply results |

The master tools (create/send/wait/report/kill sessions, screen/keys, answer questions) and drive tools are there as usual.

`/mcp/admin` checks that the caller is the admin (name + `admin` option + SDK + master) and returns 403 otherwise.

## Because it lives long

- Long conversations get compacted by Claude Code. The prompt tells it to keep things worth remembering in the drive at `/sessions/cardinal/NOTES.md` and to reread them when starting work
- The prompt says to stop/restart the server (`launchctl`, `autostart.sh`) and to change, commit or push Cardinal's source **only when a human asks** (stopping the server stops itself too, and the server runs the checked-out code)
- Before killing other sessions or deleting routes it should check that a human asked for it

## Files

| File | |
| --- | --- |
| `server/cardinal_server/admin_home.py`, `admin_profile/` | seeds and updates the admin folder, rule file templates |
| `server/cardinal_server/sdk.py` | `ADMIN_PROMPT`, `SdkManager.ensure_admin`, same-ID start when the conversation file is gone, blocks delete / new conversation |
| `server/cardinal_server/mcp_server.py` | `/mcp/admin`, admin tools, blocks `session_kill` on the admin |
| `server/cardinal_server/sessions.py` | reserved name, `restart` (shared by sdk/tmux) |
| `server/cardinal_server/config.py` | `CARDINAL_ADMIN`, `CARDINAL_ADMIN_HOME` |
| `server/cardinal_server/app.py` | `admin` in `/api/health`, `admin` on session rows |

## Tested

With a server on a scratch home and port 7889:

- First start creates the `cardinal` row and starts it (`idle`); health shows `admin`
- `purge`, creating a session with the same name, restart with `resume=false` → all 400 with the reason
- Had the admin call `server_status`, `route_list`, `session_list` → all fine (`admin: true` in `session_list`)
- Server stop and start → same row ID and claude conversation ID, remembers the previous exchange
- A regular master's key: `/mcp/master` 200, `/mcp/admin` 403. With the admin's key, `tools/list` has the 6 extra admin tools
- Moved the conversation file away and restarted → "new conversation with the same ID" warning, came up with the same claude conversation ID and answered
