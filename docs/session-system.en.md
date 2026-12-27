# tmux-based Claude session system

[한국어](session-system.md)

Groundwork before Cardinal proper. One Claude Code session = one tmux session (Antigravity CLI with `--agent agy`, OpenAI Codex CLI with `--agent codex` — [below](#codex-sessions-codex) — [below](#antigravity-sessions-agy)), driven from the CLI, a WebSocket server, or another Claude session.

## Overview

```
 human (terminal)      browser / external         another claude session (master)
      │                      │                              │ mcp__cardinal__* (/mcp)
      │                      ▼                              │  (sessions started without a server: CLI via Bash)
      │            cardinal-server (Python) ◀───────────────┘
  cardinal CLI               │ calls the cardinal CLI
      └──────────┬───────────┘
                 ▼
          src/session.ts   ← shared create / query / control logic
            │         │
      tmux commands   ~/.cardinal/sessions/<name>/meta.json   (name ↔ instanceId)
            │         ~/.cardinal/hooks/<instanceId>/        (state.json · events.jsonl)
            ▼         ▲
   tmux session cardinal-<name>
     └─ claude (--session-id, --settings hooks) ── hooks → dist/hook.js <hook dir> ─┘
```

The CLI talks to tmux and the state files directly; no server needed. The server (`server/`, Python) calls the CLI and collects the files into a DB → [server.en.md](server.en.md).

## Files

| File | Role |
| --- | --- |
| `src/paths.ts` | Path constants. `CARDINAL_HOME` (default `~/.cardinal`), tmux prefix `cardinal-` |
| `src/tmux.ts` | Thin tmux wrapper (has/list/kill, capture-pane, send-keys, paste) |
| `src/store.ts` | Read/write session record files |
| `src/hook.ts` | Claude Code hook. Turns hook events into session state |
| `src/session.ts` | Create, status, send/keys/wait, report, kill |
| `src/transcript.ts` | Parses the transcript (jsonl) into turns (agy files go to `agy.ts`, codex rollouts to `codex.ts`) |
| `src/agy.ts` | [Antigravity sessions](#antigravity-sessions-agy): Cardinal plugin, `--settings`, screen checks, transcript parser |
| `src/agy-hook.ts` | agy hook (called by the plugin). Updates state from events, injects the Cardinal instructions at the first input |
| `src/agy-mcp.ts` | Cardinal MCP bridge for agy (stdio ⇄ server Streamable HTTP) |
| `src/codex.ts` | [Codex sessions](#codex-sessions-codex): `-c` overrides (hooks, MCP, instructions, trust), screen checks, rollout parser (hooks reuse `hook.ts`) |
| `src/reply.ts` | `cardinal reply` (reply to a channel event via the server) |
| `src/cli.ts` | The `cardinal` command |
| `bin/cardinal` | CLI wrapper script |

## Creating a session

`cardinal new <name>` does roughly this:

0. Working directory: `--cwd <path>` > **the working dir of the Cardinal session (master) that called this CLI** > the fixed workspace `$CARDINAL_WORKSPACE` (default `~/.cardinal/workspace`, created if missing). When a master runs `cardinal new`, the parent is identified from `CARDINAL_SESSION`/`CARDINAL_INSTANCE` in the master's environment (accepted only if that session's `meta.json` instanceId matches), and the worker's `meta.json` records `parent: {name, instanceId}`. With `--cwd <path>`, that folder (must be an existing directory; relative paths resolve from the caller's location). Either way its realpath is recorded as `cwd` in `meta.json`. The path is validated **before** step 3 removes old records, so a bad path leaves the old records of that name intact.
1. Validate the name (`[A-Za-z0-9][A-Za-z0-9_-]{0,47}`).
   Every later step runs inside a **per-name create lock** (`sessions/.create-<name>.lock`, waits up to 30s), so creations of the same name go one at a time.
   - Inside the lock, check the current session list: a live session with that name → `이미 있는 세션: <name> (<state>)`; a tmux session of that name without Cardinal records → `이미 있는 tmux 세션`. A name with only a dead session's records is re-created.
   - The lock is released after tmux is up, so a waiting request for the same name sees the first session in the list and is rejected.
   - Without the lock, two concurrent requests both passed the check and `meta.json` could be left pointing at the instance whose tmux launch failed (session stuck at `starting` forever).
2. Mint two UUIDs: the **instanceId** (session identity, also the hook dir name) and the initial claude session ID (passed as `--session-id`).
3. Remove leftover records for that name (the name dir and the hook dir it pointed to),
   create `hooks/<instanceId>/` with `state.json (starting)`, and write `sessions/<name>/meta.json` last.
4. Launch tmux:
   ```
   tmux new-session -d -s cardinal-<name> -c <workspace> -x 200 -y 50 \
     "exec env CARDINAL_SESSION=<name> CARDINAL_INSTANCE=<instanceId> CARDINAL_ROLE=<role> CARDINAL_HOME=... \
        MCP_TOOL_TIMEOUT=3700000 PATH=<repo>/bin:\$PATH \
        'claude' ['--mcp-config' '<Cardinal MCP JSON>' '--allowedTools' 'mcp__cardinal'] \
        '--session-id' '<uuid>' '--name' '<name>' '--settings' '<hooks JSON>' \
        '--append-system-prompt' '<role prompt>' [claude args...] [initial prompt]"
   ```
   The `[...]` part is only there when the Cardinal server is running ([Cardinal MCP](mcp.en.md#attaching-it-to-sessions)). The command is a single string that tmux's default shell runs with `-c`. Every argument is single-quoted, so quotes, `$`, backticks and newlines pass through unchanged. Environment variables go through `env` rather than `new-session -e` because `-e` only exists in tmux 3.2+ (older versions fail with `unknown option -- e`). With `exec`, the pane process is claude itself.
5. Set `window-size latest` so the most recently active client decides the window size.

If the tmux launch in step 4 fails, the `meta.json` and hook dir from step 3 are removed and it ends with `tmux 세션 생성 실패: <tmux error>` (no record left pointing at an instance that never started).

When claude exits, the tmux session goes away with it.

### Working directory and record locations

- **Record locations are always fixed**: `meta.json` (`$CARDINAL_HOME/sessions/<name>/`) and the hook dir (`$CARDINAL_HOME/hooks/<instanceId>/`) don't depend on the working directory, and they're all the server looks at. No Cardinal files are created in the working directory.
- **The working directory is per session**: the fixed workspace by default, changeable with `--cwd` (API: `cwd`, absolute paths only). Workers created by a master use the master's folder when `--cwd` isn't given (already trusted, so no trust dialog).
- When the server calls the CLI it removes `CARDINAL_SESSION`/`CARDINAL_INSTANCE`/`CARDINAL_ROLE`, so sessions created via the web/API don't inherit a folder even if the server was started inside a Cardinal session.
- When created from a master tool (`session_new`), the server passes `CARDINAL_PARENT_NAME`/`CARDINAL_PARENT_ID` and the CLI writes them to `meta.parent` (the working dir is passed separately with `--cwd`).
- claude writes transcripts to `~/.claude/projects/<working dir path with every non-alphanumeric char replaced by '-'>/<session ID>.jsonl` (under `CLAUDE_CONFIG_DIR` if set). Cardinal computes this from `meta.json`'s `cwd` (realpath) and the current session ID reported by hooks (`transcriptPath()` in `src/paths.ts`), so it works with per-session folders, symlinked paths like `/tmp`, and after the session is gone.

### Trust dialog (first use of a working directory)

claude shows a "do you trust this folder" dialog in a folder it hasn't seen. Until it's accepted the session stays `starting`.

- **Detection**: when the state is `starting`, the screen is checked for that dialog → `trustPrompt: true` + detail `작업 폴더 신뢰 다이얼로그 대기 (<path>) — cardinal keys <name> Down Enter`.
- **No waiting**: only a human (or `--trust`) can clear it, so `new --wait`/`wait` return right away (`new --wait` exits 1 with a hint) and `send` is rejected immediately. Server deliveries fail at once with the reason instead of sitting `pending` for 600s.
- **`--trust`** (API `trust: true`): if the dialog appears during creation, choose "Yes, I trust this folder" (waits up to 20s, inside the create lock). Only when explicitly given.
  - `Enter` is pressed only after the screen shows the cursor (`❯`) on the "Yes" line; otherwise `Down` is pressed again. Right after the dialog is drawn it doesn't take keys yet, so the old way of sending `Down` and `Enter` immediately could lose `Down` and pick the default "No, exit", which quit claude (3 out of 3 times on Claude Code 2.1.309).
  - The **"Adding a new directory"** dialog (`No, exit` / `Yes, add it`) is handled the same way. The server starts workers with `--add-dir=<web drive>`, and since Claude Code 2.1.327 that dialog appears in every new session where the folder hasn't been used yet (it can follow the trust dialog). `Down` wraps around in it (pressed on "Yes" it goes back to "No"), so `Down` is only sent while the cursor is on "No".
- Once trusted, claude remembers the folder. The default workspace also shows it once on first use.

### Hook injection

Hooks are injected via `--settings`, so the user's settings files are untouched (they merge with existing hooks). Registered events:
`SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `Notification`, `Stop`, `SessionEnd`.
Command is `node <repo>/dist/hook.js <hook dir>`, 10s timeout. **The hook dir path is baked into the command as an argument.**

The hook **never writes to stdout** (SessionStart/UserPromptSubmit output gets injected into claude's context) and always exits 0, even on error.

### Session identity and hook dirs

Every session (= one claude process) has **its own hook dir**. The hook writes only there and doesn't know the session name.

```
~/.cardinal/
  sessions/<name>/meta.json         written by Cardinal only; the only place name → instanceId is linked
  hooks/<instanceId>/state.json     written only by that instance's hooks
  hooks/<instanceId>/events.jsonl
```

- **The hook dir is baked into the hook command at launch.** The hook never locates its dir by env var or name; that claude process uses that dir for its whole life.
- **Name reuse**: `new` right after `kill` with the same name gets a new instanceId → new dir. The old process's late `SessionEnd` goes to its old dir, which `new` already removed, so nothing is written. Previously this overwrote the new session's state with `ended`.
- **`/clear`**: the claude session ID changes, but it's the same process, so the same hook dir. The hook records each `session_id` it receives as `claudeSessionId` in `state.json`, and transcripts are looked up by the latest ID. `meta.json`'s `claudeSessionId` keeps the initial value (`status` shows the current one as `currentClaudeSessionId`).
- **Late hooks after purge**: neither the hook nor the store creates directories. If the dir is gone, the hook just exits. Previously a dir without meta was resurrected.
- The server DB also keys sessions by instanceId (`sessions.id`); the current claude session ID is the `claude_session_id` column.
- Sessions created the old way (no `instanceId` in meta) share the name dir. A hook called without an argument falls back to the old dir via `CARDINAL_SESSION`.

### Role prompts

The model drives Cardinal through exactly one of two paths.

- **Server running (default)**: Cardinal MCP (`mcp__cardinal__*`) only. The prompt says "drive Cardinal only via MCP tools; the CLI is for humans, don't call it through Bash", and external events are answered via `mcp__cardinal__reply`. Masters handle workers with `session_new`/`session_send`/`session_wait`/`session_report`/…; workers don't see master tools at all. Details in [Cardinal MCP](mcp.en.md).
- **Started without a server, or `--no-mcp`**: the old CLI way.
  - Common: "you are session `<name>` launched by Cardinal, level `<role>`", plus the absolute CLI path.
  - Master only: when splitting work, spawn workers with `cardinal new ... --wait` instead of built-in subagents/workflows, unless the user asks otherwise. Includes send/ls/status/report/screen/keys/kill usage.
  - Why the absolute CLI path: claude's Bash tool rebuilds PATH from the user's shell profile, so tmux `-e PATH` doesn't survive. In testing, the master couldn't find `cardinal` until this was fixed.

Which one a session uses is `mcp` in `meta.json` (DB `sessions.mcp`, "카디널 도구" in the web UI session info).

## State

| State | Meaning | Set by |
| --- | --- | --- |
| `starting` | tmux is up, claude not ready yet (e.g. trust dialog) | Cardinal on create |
| `idle` | waiting for input | `SessionStart`, `Stop`, `Notification(idle_prompt)`, a human Esc interrupt (event `Interrupted`, below) |
| `busy` | working | `UserPromptSubmit`, `PreToolUse`, `PostToolUse` |
| `waiting` | needs a human (e.g. permission prompt) | any other `Notification` |
| `ended` | gone | `SessionEnd`, `cardinal kill`, or tmux session missing |

`PostToolUse` also sets `busy` so a session goes back from `waiting` to `busy` after approval.
Tool events only count when already inside a turn (`busy`/`waiting`), though. Occasionally a `PreToolUse` with no matching `PostToolUse`
fires after `Stop`, with no trace in the main transcript (probably background work). Accepting it would leave a finished session stuck at `busy`.
Turns always start with `UserPromptSubmit`, so ignoring tool events while idle is safe.
If tmux is dead but no hook fired, status queries report `ended` anyway.

### Esc interrupt = human intervention

When a human presses Esc, no `Stop` hook fires and the state stays at `busy`. That turn now belongs to the human, so Cardinal steps back and **leaves it to the human**.

- Detection: look at the end of the transcript (last 512KB). If `[Request interrupted by user]` (or `… for tool use]` during a tool) comes after the last human input and is later than the hook state, the turn was interrupted.
- **Interrupt before any response**: pressing Esc before a single token of reply leaves **no** interrupt marker in the transcript, and Claude Code puts the prompt back into the input box (measured). So the screen is checked too: while working, the bottom line shows `esc to interrupt` (`esc to…` when narrow). If the state has been `busy` for over 3s, the bottom 3 lines lack it, and 0.8s later no new hook has fired and it's still missing, the turn was interrupted. Below 60 columns the hint can be cut off, so the screen check is skipped (better to skip than misjudge). Polling 12 times during a normal 10s task gave 0 false positives.
- **Clearing the restored prompt**: an interrupt found via the screen also records `restoredInput: true`. The next `send` clears the input box before pasting (`C-u` clears only one line, so it repeats with `BSpace` to join the line above). Without this, the restored prompt and the new message merge into one prompt.
- Handling: the state is treated as `idle` + event `Interrupted` + "사람이 중단함 (Esc)". The CLI also writes it to `state.json` when it looks (not if a hook wrote something newer meanwhile). The server's collector applies the same rule to the DB, so the web UI shows it even if nobody runs the CLI.
- Effect: a waiting `send --wait` ends right away with `interrupted: true` plus the reply up to the interrupt (measured: within 1s of Esc). The next `send` goes straight in (previously the idle wait blocked it up to 600s). `auto_reply` is not sent and the delivery records "사람이 중단함 (Esc) → 자동 답장 안 함". `report` shows phase `interrupted`.

### Record files

- `sessions/<name>/meta.json`: written once on create (name, **instanceId**, tmux name, role, cwd, initial claude session ID, claude args, created time)
- `hooks/<instanceId>/state.json`: overwritten by hooks (state, time, event, detail, last tool, transcript path, current claude session ID)
- `hooks/<instanceId>/events.jsonl`: every hook event appended as a line (prompts clipped to 2000 chars, tool input to 300, includes `prompt_id` and the claude session ID)

Meta and hook files have different writers (Cardinal vs hooks), so they live in separate directories. Writes go to a tmp file and are renamed into place.

## Control

### send

All `send`s into the same session **line up one at a time** (multiple CLIs, the server and master sessions alike). See `send` in `src/session.ts`; the lock is `src/lock.ts`.

0. **Size check**: text over 16,000 bytes is rejected right away (tmux limit, see [notes](#known-issues--todo)).
1. **Take the session lock**: `send.lock` in the hook dir. If another `send` is between paste and Enter, wait.
   - The lock file holds `<pid> <acquired ms>`. If that process is dead or has held it **over 30 minutes**, it's treated as stale and cleared (so a pid reused by another process eventually releases too).
   - Right before clearing, the content is re-read so a lock someone just took isn't removed. On release, only our own lock is removed.
   - The content is written to a tmp file first and the lock is created with `link`, so an empty lock file is never visible.
   - The old format (pid only) is still read.
2. **Wait for idle**: if the session is `busy`/`starting`, wait until idle (default max 600s, `--queue-timeout`).
   - Why: a message sent while busy doesn't queue; it **gets injected into the running turn**. Measured: 2 messages sent while busy → 3 `UserPromptSubmit`s, 1 `Stop`. Then one message ≠ one turn, and `--wait`/`auto_reply` pick up someone else's answer.
   - `--now`: don't wait, inject immediately (when you mean to).
3. Refuse if the target is `waiting` (the text would land in the dialog). `--force` overrides.
4. **Settle a just-started session**: if the state became idle via `SessionStart` less than 1.5s ago, wait until 1.5s. Right after the `SessionStart` hook the claude UI can't take input yet and Enter is swallowed (measured: with 4 sessions started at once and events sent immediately, text was left sitting in the input box).
5. Remember the transcript's turn count right before sending (= where this message's turn will be).
6. `tmux set-buffer` → `paste-buffer -p` (bracketed paste). Plain `send-keys` would submit at every newline.
7. Sleep 200ms, then `Enter`; sending it immediately sometimes gets swallowed by the TUI. `--no-enter` pastes only (and releases the lock right away).
8. **Confirm receipt + retry Enter**: watch for 3s whether the hook state changes after the send time (polled every 50ms). If not, press Enter again and wait another 3s, **up to 3 times** (a swallowed Enter leaves the text in the input box). If it was received and only the hook is late, Enter on an empty input does nothing. Still nothing → `accepted: false`.
   - With `--wait` and `accepted: false`, fail right away instead of waiting for the turn (exit 1; with `--json` the result JSON is printed first). Previously it waited until `--timeout` for the turn of a message that never went in.

Concurrent `send`s go in the order they acquire the lock.

### keys

Straight `tmux send-keys`. For the trust dialog (`Down Enter`), permission choices, `Escape`, `C-c`, etc.

### wait

Polls the state file every 0.5s. By default returns on `idle`/`waiting`/`ended`.
`send --wait` only accepts states recorded after the send time, so it doesn't mistake the pre-send `idle` for completion.
When done it prints the reply of **the turn at the position remembered in step 5** (= its own turn), not the last turn, so a `send` that starts the next turn right after can't steal it. If the transcript changed (e.g. `/clear`), it falls back to the last turn.
- **Waiting for the transcript after Stop**: the `Stop` hook arrives **before** the final reply line is written to the transcript file (measured: it shows up 80–130ms after `Stop`). Reading right away missed the final answer and `auto_reply` sent nothing. So it keeps checking for up to 5s until the turn is recorded as ending with `end_turn`. A turn stopped at `waiting` isn't waited for; what's there so far is returned.
- **Timeout**: not finishing within `--timeout` isn't a failure but "delivered, not done yet". With `--json`: `timedOut: true` plus the partial reply, exit 0. In text mode: prints the partial reply, then exit 1.
`new --prompt --wait` waits for an `idle` whose event is `Stop` (skips the SessionStart idle).

### report

`cardinal report <name> [--tools] [--json]`. For checking what another session did.

1. **Alive?** Checks the tmux session exists.
2. **Working or done?** Phase from the hook state.

   | phase | condition |
   | --- | --- |
   | `dead` | no tmux session, or `ended` |
   | `starting` | not ready yet |
   | `working` | `busy` |
   | `waiting` | waiting for approval |
   | `done` | `idle` (turn finished, waiting for input) |
   | `interrupted` | `idle`, but a human interrupted with Esc (turn not finished) |

3. **Last reply**: parses the last turn from the transcript.

In the transcript, one turn is split across many lines, one per block:

```
user       text          ← instruction (turn start)
assistant  text          ← interim update
assistant  tool_use
user       tool_result
...
assistant  text          ← final answer (stop_reason: end_turn)
```

`src/transcript.ts` groups these into turns. Not every `user` line is human input, so lines are classified (all confirmed on real transcripts):

| `user` line | Marker | Handling |
| --- | --- | --- |
| Human input, text pasted by `send` | `origin.kind: "human"` | **turn start** |
| Background task completion `<task-notification>…` | `origin.kind: "task-notification"` | a turn claude started itself; not counted as a human turn, and its replies don't leak into the previous human turn |
| `[Request interrupted by user]` (`… for tool use]`) | no origin | ends the running human turn as `interrupted` |
| `/clear`·`/compact` command lines, command output, compaction summary | no origin | ignored (doesn't break the turn either; replies continuing after a mid-turn auto-compact stay in the same turn) |
| `tool_result`, `isMeta`, `isSidechain` | | ignored |

- Older transcripts without the `origin` field are classified by content patterns (`<command-name>`, `<local-command-`, `<task-notification>`, `This session is being continued`, …).
- After a turn start, all text blocks of `assistant` lines → `texts` (interim updates included); tool_use → `tools`
- `complete` if the last `assistant` line has `stop_reason: end_turn`
- Previously every non-human line counted as a turn start, so `last` came out empty after `/clear`/`/compact`, or the answer to a background notification showed up as the "last turn". Checked on real transcripts: a file mixing command/summary/notification lines went from 9 turns to 1 human turn. When a background notification turn occurs, `last`/`report` still show the human turn's answer and the next `send --wait` picks its own turn correctly.

Reporting mid-turn gives the partial reply so far, marked as still in progress. Transcripts outlive the session, so dead sessions can be reported too.
`last` prints just the last turn's text from the same parse. `send --wait` uses the same parser to pick its own turn.

### revive

When the tmux session disappears (reboot, tmux server exit), claude ends with it (`SessionEnd`). The records (meta, hook folder) are still there, so the same session is brought back:

- **Same session**: same name, instance key (hook folder), working folder, claude args and role. So the DB record, routes, web drive folder and Cardinal MCP key carry over
- **Same claude conversation ID**: the last ID the hooks saw (the new one after `/clear`). If the transcript exists, `claude --resume <ID>` continues the conversation. If it died before the first message (no transcript), it starts fresh with `--session-id <same ID>`
- The Cardinal MCP is reattached against the server that's up now (CLI mode if revived without a server). The prompt is the current version too (new rules if they changed)
- A folder trust dialog gets accepted (the folder was trusted before)
- Uses the same lock as creating that name

**`--all` doesn't revive sessions ended with `cardinal kill`** (a human ended them). The kill mark lives in `meta.json` as `killedAt`: writing `Kill` into `state.json` gets overwritten by the dying claude's late `SessionEnd` hook (measured). Older killed sessions are skipped too if their state event is still `Kill`. `cardinal revive <name>` by name revives even a killed one and clears the mark.

**The Cardinal server runs `cardinal revive --all` on startup** (after it starts serving, since the Cardinal MCP has to attach). So with the server auto-started (macOS launchd [autostart.sh](../autostart.sh), Linux systemd/cron [autostart-linux.sh](../autostart-linux.sh)), sessions come back with their conversations after a reboot + login. Turn off with `CARDINAL_TMUX_REVIVE=0`. The web UI's "다시 시작" (restart) button on a tmux session / `POST /api/sessions/<name>/restart` do the same.

A tmux server started under launchd detaches (parent PID 1, its own process group), so it survives server restarts (checked).

## Antigravity sessions (agy)

`cardinal new <name> --agent agy` runs **Google Antigravity CLI (`agy`)** inside tmux instead of Claude Code. The default is `--agent claude`, so nothing changes unless you pass it. The server, web UI and MCP `session_new` accept `agent` too (tmux backend only; SDK stays claude). Tested with agy 1.5.19. agy must already be logged in; if it asks for OAuth, handle it with `cardinal attach`.

```
cardinal new a1 --agent agy --trust --prompt "..." --wait   # args after -- go to agy (e.g. -- --model gemini-4-neon-high)
cardinal send a1 "..." --wait / report / last / keys / screen / kill / revive   # same as claude sessions
```

agy offers few per-session knobs: hooks and MCP only come from config files, and you can't choose the conversation ID up front. So Cardinal adapts as described below. Code: `src/agy.ts` (plugin, settings, transcript), `src/agy-hook.ts` (hook), `src/agy-mcp.ts` (MCP bridge).

### Launch

```
tmux … "exec env CARDINAL_SESSION=… CARDINAL_INSTANCE=… CARDINAL_HOME=… PATH=… \
   CARDINAL_AGY_HOOK=<repo>/dist/agy-hook.js CARDINAL_NODE=<node> CARDINAL_HOOK_DIR=<hook dir> \
   [CARDINAL_MCP_URL=<server>/mcp/<worker|master> CARDINAL_MCP_KEY=<HMAC>] \
   'agy' ['--settings' '<JSON>'] ['--conversation' '<conversation id>'] [agy args… (server adds --add-dir=<drive>)] ['-i' '<first prompt>']"
```

- The working directory is tmux `-c` (agy has no `--cwd`). The web drive is passed with the same `--add-dir=<drive>` as claude.
- `--settings` applies to that session only and is never saved. It replaces whole keys, so Cardinal passes **the user's own lists (`~/.gemini/antigravity-cli/settings.json`) plus Cardinal's entries**:
  - `permissions.allow` + `mcp(cardinal_cardinal/*)`: Cardinal MCP tools run without approval.
  - with `--trust` (and on revive), `trustedWorkspaces` + the working dir: no trust dialog, and nothing is written to the user's settings.
- The first prompt (`--prompt`) goes through `-i` (agy takes no positional prompt).
- agy fires no hook at startup. When the bottom line of the screen shows `? for shortcuts`, Cardinal records `idle` (event `Ready`). `new` waits up to 60s for that, and later status reads check again.

### Hooks: the Cardinal plugin

agy reads hooks only from `~/.gemini/config/hooks.json`, `<project>/.agents/hooks.json` and plugin `hooks.json` files. Hooks in `settings.json` or `--settings` are ignored, and no flag or env var moves the config dir. To avoid overwriting the user's global config or creating `.agents/` in the user's repo (the working dir), Cardinal uses **its own plugin**, `~/.gemini/config/plugins/cardinal/`. It is rewritten whenever an agy session starts and the content differs.

- The content is fixed, whatever the install location. The hook command is `[ -n "$CARDINAL_AGY_HOOK" ] && exec "$CARDINAL_NODE" "$CARDINAL_AGY_HOOK"; exit 0`. **Only processes Cardinal started (with the tmux env) call the Cardinal hook.** An agy the user starts directly gets no output and exit 0, so it runs normally. Plugin hook processes inherit agy's environment (verified).
- Other Cardinal installs (worktrees etc.) write identical content, so they don't clash. Each session calls the `CARDINAL_AGY_HOOK` path from its own env.
- To remove it, delete the folder. It is recreated by the next agy session.

Hook → state (measured, `src/agy-hook.ts`):

| Event | State | Notes |
| --- | --- | --- |
| `SessionStart` | busy | Fires at the **first input of a new conversation**, not at launch (again after `/clear`). Records `conversationId` as `claudeSessionId` in state. Not fired when resuming with `--conversation` |
| `PreInvocation` | busy | every model call; a turn starts at `invocationNum` 0 |
| `PreToolUse` / `PostToolUse` | busy | ignored outside a turn (same rule as claude) |
| `PostInvocation` | - | logged only |
| `Stop` | idle | fires **once per turn** (`fullyIdle: true`, `terminationReason: NO_TOOL_CALL`); left alone when `fullyIdle: false` |

- If a `PreToolUse` hook prints `{}`, **the tool call is denied**, because `decision` is required (measured). So the Cardinal hook prints nothing except on `SessionStart`.
- **There is no approval-notification hook** (nothing like claude's `Notification`). Cardinal reads `waiting` from the screen instead. While busy, if the last 4 lines show the selection dialog hint (`↑/↓ Navigate`), the state becomes `waiting` (event `Dialog`, detail `승인 대기: <command>`, "awaiting approval"). If the dialog closes and no hook follows, it goes back to `busy`. The CLI writes this to state.json on read, and the server ingestor (`ingest.py agy_screen`) applies the same rule to the DB. agy's default auto mode auto-approves most commands, so these dialogs are rare. Verified with a command approval in accept-edits mode.
- **Esc interrupt leaves no `Stop` and no transcript marker** (measured). While busy, the bottom line reads `esc to cancel`, so claude's screen rule works unchanged: if `esc to` is missing for over 3s, the turn counts as interrupted (`idle`/`Interrupted`). agy clears the input box on interrupt, so `restoredInput` isn't used.

### Cardinal instructions (system prompt)

agy has no `--append-system-prompt`, and rule files (`AGENTS.md`/`GEMINI.md`) only live in the working dir or globally under `~/.gemini/…`, so they can't differ per session. Instead, Cardinal writes `agy-prompt.md` into the hook dir at launch, and **the `SessionStart` hook injects it as an `injectSteps` system message**. It stays in the conversation history, so it survives a `--conversation` resume. After `/clear` it is injected again at the first input of the new conversation (verified). The text is claude's role prompt with the tool names adapted for agy.

### Cardinal MCP: a stdio bridge

agy also reads MCP only from config files (global, project or plugin). `mcpServers` in `--settings` fails with `unknown setting`, and `${VAR}` in a plugin MCP config is not expanded from the environment (measured: it requested the literal `${CARDINAL_MCP_URL}`). Per-session URLs and keys (`X-Cardinal-Instance`/`X-Cardinal-Key`) can't be set directly, so the plugin registers a **stdio MCP server `cardinal`**: a bridge (`bridge.mjs`, a copy of `dist/agy-mcp.js`).

- The bridge forwards JSON-RPC to the Cardinal server's Streamable HTTP endpoint, using `CARDINAL_MCP_URL`/`CARDINAL_INSTANCE`/`CARDINAL_MCP_KEY` from the tmux env. It handles both JSON and SSE responses.
- Without that env (agy outside Cardinal), it answers as an empty server with zero tools.
- Cardinal MCP is stateless, so **after a server restart the next call simply works**. There's no need for `/mcp reconnect` as with claude; `mcp-reconnect` succeeds immediately for agy sessions. If the given URL can't be reached, the bridge retries once with the URL in `server.json`.
- agy names the server `<plugin>_<server>` = `cardinal_cardinal`. The model calls `call_mcp_tool(ServerName=cardinal_cardinal, ToolName=…)`. `timeoutSeconds: 3700` covers the long-waiting tools.

### Transcript

`~/.gemini/antigravity-cli/brain/<conversation id>/.system_generated/logs/transcript.jsonl`, one line per step. The format is undocumented; the following was measured:

```
{"step_index":0,"source":"USER_EXPLICIT","type":"USER_INPUT","created_at":"…","content":"<USER_REQUEST>\nprompt\n</USER_REQUEST>\n<ADDITIONAL_METADATA>…"}
{"type":"SYSTEM_MESSAGE","source":"SYSTEM_SDK",…}                 ← e.g. the hook-injected instructions
{"type":"PLANNER_RESPONSE","source":"MODEL","status":"DONE","content":"answer","tool_calls":[{"name":"run_command","args":{…}}]}
{"type":"GENERIC","source":"MODEL","content":"tool output…"}
```

- A turn runs from a `USER_INPUT` (source `USER_EXPLICIT`) to the next human input.
- The response is the `content` of the `PLANNER_RESPONSE` steps.
- Tools come from `tool_calls`. The arg values are JSON strings wrapped once more, and are unwrapped for display.
- A turn is complete when it ends with a `DONE` response that has no tool calls.

`transcript.ts readTurns` recognises agy files by the first line (`step_index`) and hands them to `agy.ts parseTurns`, so `report`/`last`/`send --wait` work unchanged. The hook's `transcriptPath` is `transcript_full.jsonl`, and that is what ends up in state. Cardinal itself locates `transcript.jsonl` by conversation ID.

### Revive

`revive` runs `agy --conversation <id>` (same conversation) if the transcript of the last conversation ID seen by the hooks exists. If agy died before the first input, it starts fresh. The working dir is added to the trusted list, since it was trusted before.

### Verified / limitations

Verified (agy 1.5.19, temporary server with a separate `CARDINAL_HOME`, port 17878):
- CLI `new --agent agy --trust` → `idle` (Ready); `send --wait` → `busy` → `idle`, with the answer and tool list in `report`/`last`; `new --prompt --wait` (`-i`).
- The Cardinal instructions arrive (the model knows its session name and role), and Cardinal MCP tools run without approval (`session_list`, `drive_read`).
- An agy master created via the API used `session_new` to make a worker. The worker inherited agy without `agent` being passed, and the master got its answer with `wait=true`.
- MCP calls work after a server restart without reconnecting.
- Esc interrupt → `Interrupted` (in both the CLI and the server ingestor). Command approval dialog → `waiting`, then `idle` after approval (both).
- Trust dialog: in a new folder without `--trust` → `starting` + `trustPrompt`, and `new --wait` fails immediately with the hint.
- Killing tmux, then `revive` → same conversation via `--conversation` (the model remembered the first question). `/clear` → a new conversation ID, and the instructions are injected again. `kill`/`kill --purge`.

Limitations / differences:
- There is no conversation ID before the first input (`claudeSessionId` is an empty string). If agy dies before then, revive starts a new conversation.
- `waiting` comes from the screen, so changed dialog text could break it. Questions to the human that show the same hint would also count as `waiting` (unverified).
- Slash commands such as `/clear` fire no hooks, so `send` warns it saw no acceptance signal (the command does go through).
- Pressing Ctrl+C twice while idle quits agy. Use `cardinal keys <name> Escape` to interrupt.
- Whether agy uses the Cardinal MCP server's `instructions` is unverified. The instructions are injected separately through the SessionStart system message.
- Conversations created during testing stay in agy's `/resume` list (clean up with `agy conversations`).

## Codex sessions (codex)

`cardinal new <name> --agent codex` runs **OpenAI Codex CLI (`codex`)** inside tmux instead of Claude Code. The server, web UI and the MCP `session_new` accept `agent: codex` too (tmux backend only). Verified versions: codex-cli 0.160 – 0.177 (`codex login` must already be done). The code is one file, `src/codex.ts`, plus `hook.ts` reused as is (same hook script as claude).

```
cardinal new c1 --agent codex --trust --prompt "..." --wait   # args after -- go to codex (e.g. -- --model gpt-5 --sandbox workspace-write)
cardinal send c1 "..." --wait / report / last / keys / screen / kill / revive   # same as claude sessions
```

Unlike agy, **Cardinal touches no global user config or plugin files**. Codex applies `-c key=value` (TOML) overrides to that process only, so hooks, MCP, instructions and trust all go on the command line (measured):

```
tmux … "exec env CARDINAL_SESSION=… CARDINAL_INSTANCE=… CARDINAL_ROLE=… CARDINAL_HOME=… PATH=… \
   [CARDINAL_MCP_KEY=<HMAC>] \
   codex --dangerously-bypass-hook-trust -c check_for_update_on_startup=false \
     -c 'hooks.<event>=[{hooks=[{type="command",command="node hook.js <hook dir>",timeout=10}]}]' …(7 events) \
     [-c 'projects={"<working dir>"={trust_level="trusted"}}'] -c 'developer_instructions="<Cardinal instructions>"' \
     [-c 'mcp_servers.cardinal.url="<server>/mcp/<level>"' -c 'mcp_servers.cardinal.env_http_headers={…}' …] \
     --ask-for-approval on-request [codex args… (server adds --add-dir=<drive>)] [resume <session id>] ['<first prompt>']"
```

- The working directory is tmux `-c`. The first prompt (`--prompt`) is a positional argument.
- **Hooks**: `hooks.<event>` overrides plus `--dangerously-bypass-hook-trust`. Non-managed hooks normally need a human to trust them in `/hooks`; this flag skips that **for this process only**. The hook input JSON is the same snake_case as claude's (`session_id`, `transcript_path`, `hook_event_name`, `prompt`, `tool_name`, …), so **`hook.ts` is used as is**. Events used: `SessionStart` `UserPromptSubmit` `PreToolUse` `PermissionRequest` `PostToolUse` `Stop` `Interrupt`.
- **MCP**: codex speaks Streamable HTTP MCP natively, so there is no stdio bridge like agy's. Header values are read from environment variables (`CARDINAL_INSTANCE`, `CARDINAL_MCP_KEY`) through `env_http_headers`, so the key never shows in the command line (`ps`). `tool_timeout_sec=3700` (long-waiting tools) and `default_tools_approval_mode="approve"` (no approval prompts for Cardinal tools). **Tool names are the same `mcp__cardinal__*` as claude**, so the role prompts keep them. The server is stateless, so after a restart the next call just works (`mcp-reconnect` succeeds immediately for codex sessions).
- **Instructions (system prompt)**: `developer_instructions` (instead of claude's `--append-system-prompt`). The role prompts only change `tmux-Claude Code session` → `tmux-Codex CLI (codex) session` and `Bash` → `shell commands`.
- **Trust**: with `--trust` (and on revive) `projects={"<dir>"={trust_level="trusted"}}` trusts the folder for this process only — no dialog, nothing written to `config.toml`. For paths containing dots (`~/.cardinal/…`), `-c projects."<path>".trust_level=…` fails because the dotted-key parser ignores the quotes and splits the path, so an **inline table** is used (measured). Without `--trust`, a new folder shows the `Trust this folder?` dialog (default `1. Trust and continue`); Cardinal reports `trustPrompt` and you pass it with `cardinal keys <name> Enter`.
- **Update prompt off**: `-c check_for_update_on_startup=false`. Otherwise an `Update now` dialog appears at startup whose default runs the installer, so a stray Enter updates codex (measured).
- **Approval policy**: unless the user args contain `-a/--ask-for-approval`, `--dangerously-bypass-approvals-and-sandbox` or `--approve-for-me`, `--ask-for-approval on-request` is added. Left unset it once came up as `granular` (auto-deny outside the sandbox) depending on the environment (measured).

### State (hook → state, measured)

- **`SessionStart` fires at the first input, not at startup** (`source: startup`; after a revive it doesn't fire before the first input either — same as agy). So right after launch, when the bottom of the screen shows `? for shortcuts`, Cardinal records `idle` (event `Ready`) (`new` waits up to 60 s, and later queries check again; on the server side `ingest.py codex_screen` follows the same rule).
- Per turn: `UserPromptSubmit` → (`PreToolUse` → [`PermissionRequest`] → `PostToolUse`)\* → `Stop`. `Stop.last_assistant_message` is the last answer.
- **Approval wait = the `PermissionRequest` hook** (unlike agy, there is a hook) → `waiting` (detail `승인 대기: <command>`). No hook announces the approval or denial right away (approval: `PostToolUse` only after the command finishes; denial: `Interrupt`), so **when the dialog hint (`Press enter to confirm or esc to cancel`) disappears from the screen**, the state returns to `busy` (event `DialogClosed`). Choices: `1. Yes` / `2. Yes, and don't ask again…` / `3. No` (`cardinal keys <name> Enter` or `Escape`).
- **Esc interrupt = the `Interrupt` hook** (no `Stop`) → hook.ts records `idle` + event `Interrupted`. The rollout also gets a `turn_aborted` record, which `interruptedAt` uses as a backup. While busy the `Working (10s • esc to interrupt)` line sits above the input box (not in the bottom 3 lines), so the screen check looks for `esc to interrupt` in the bottom 12 lines. The input box is empty after an interrupt (codex doesn't put the prompt back, unlike claude).
- `send` is the same as for claude: paste → Enter → confirm `UserPromptSubmit`. Multi-line input works.

### Transcript (rollout)

`~/.codex/sessions/YYYY/MM/DD/rollout-<time>-<session id>.jsonl`. It sits under a date folder, so the path can't be derived from the ID — Cardinal **stores the hook's `transcript_path` in the state** (revive carries it over). One line = one record; the same content is duplicated as `response_item`, so only `event_msg` is used:

```
task_started → item_completed(UserMessage) → item_completed(AgentMessage: commentary…) → item_completed(McpToolCall | CommandExecution)… → AgentMessage(final_answer) → task_complete
                                                                                                                      (turn_aborted on Esc interrupt)
```

`transcript.ts readTurns` recognises a codex file by its first line (`session_meta`) and hands it to `codex.ts parseTurns`. The answer is all `AgentMessage` items (progress notes included), tools are `McpToolCall` (`mcp__<server>__<tool>`) / `CommandExecution` (`Bash`), done = `task_complete`, interrupted = `turn_aborted`. On the Python side: `admin.py _parse_codex_turns` and `ingest.py interrupted_at`.

### Reviving

`revive` runs `codex … resume <session id>` (same conversation) if the last session ID seen by the hooks has a rollout file; if it died before the first input, it starts fresh. Trust is passed (the folder was trusted before). The `-c` overrides go before `resume`.

### Admins and the stage

With `CARDINAL_ADMIN_BACKEND=tmux` (default) the admin is **claude + agy + codex**: a `<base>-codex` session starts too (skipped alone if the `codex` CLI isn't on PATH). The stage has a `codex · 코덱스` button. It connects to the stage through a channel route. There is no automatic usage-limit failover (switch channels yourself). See [admin-session.en.md](admin-session.en.md) and [stage.en.md](stage.en.md).

### Verified / not working

Verified (codex-cli 0.160 → 0.177.4, temporary `CARDINAL_HOME`, ports 7889/7890):
- CLI `new --agent codex --trust --prompt --wait` → `idle`; a Cardinal MCP tool (`ping_card` on a fake server) call succeeded (the `X-Cardinal-Instance`/`X-Cardinal-Key` headers came from the environment); `send --wait` (including multi-line) → the answer and tool list through `report`/`last`; the instructions (`developer_instructions`) took effect.
- Approval wait → `waiting` + detail; `keys Escape` → `idle`/`Interrupted`; `keys Escape` while busy interrupts. `kill` then `revive` → same conversation via `resume`, `idle` (Ready).
- Server: the 3-way admin starts; talking to `agent: codex` over the stage websocket got an answer. Both rollout parsers (Python/TS) were checked against real files.

Not working / unverified:
- There is no dedicated Spine asset for the stage character: codex uses the Arona model with a different name and lines.
- There is no automatic failover on a usage limit (see [Stage](stage.en.md#removed-automatic-failover-and-shared-history)).
- When an MCP tool asks for approval through `PermissionRequest` (tools not set to `approve`), the screen check has no command line (`$ …`), so the detail may be short.
- Model and account limits follow the user's codex setup (Cardinal only passes `--model` etc. through `-- …`).
- Conversations created during testing stay in `~/.codex/sessions` and the `codex resume` list (clean up with `codex delete <ID>`).

## CLI

```
cardinal new <name> [--role worker|master] [--agent claude|agy|codex] [--cwd DIR] [--trust] [--prompt TEXT] [--wait] [--no-mcp] [-- claude/agy/codex args...]
cardinal ls [--json]
cardinal status <name> [--json]
cardinal send <name> <text|-> [--wait] [--timeout SEC] [--no-enter] [--force]
cardinal keys <name> <key...>
cardinal mcp-reconnect <name>               # reattach the Cardinal MCP (the server calls this when it restarts)
cardinal wait <name> [--timeout SEC]
cardinal screen <name> [--lines N]          # Claude Code uses the alternate screen, so tmux keeps almost no scrollback
cardinal report <name> [--tools] [--json]
cardinal last <name>
cardinal attach <name>
cardinal kill <name> [--purge]
cardinal revive <name> | --all [--json]     # bring back sessions whose tmux is gone, same session + same claude conversation (server runs --all on startup)
cardinal reply <event id> <text|-> [--file path]...
```

`new`/`send`/`kill` print JSON with `--json` (the server uses this).

## Server

HTTP/WebSocket, the DB and the message channel moved to a Python service → [server.en.md](server.en.md).

## Tested

- Worker create → file-writing task → reply via `send --wait`. Events `SessionStart → UserPromptSubmit → PreToolUse(Bash) → PostToolUse → Stop` recorded.
- Multi-line messages (bracketed paste).
- A master spawning a worker on its own → getting the answer → killing it.
- `report`: `working` + partial reply mid-turn, `done` + full reply (interim updates included) after, `dead` + history after kill. A master used `report` to fetch a worker's full reply.
- Computed transcript path matches the one reported by hooks.

## Known issues / TODO

- First use of a working directory stops at `starting` on the trust dialog → detected and reported right away. Create with `--trust` or run `cardinal keys <name> Down Enter` ([trust dialog](#trust-dialog-first-use-of-a-working-directory)).
- `waiting` hasn't been observed for real (test sessions ran in auto mode, so no permission prompts).
- The stray `PreToolUse` after `Stop` is now ignored, but its source is still unknown. Trace it via `promptId` in `events.jsonl`.
- `cardinal kill` only kills tmux and returns immediately; the `SessionEnd` hook (reason `other`) fires later. Cardinal also writes `ended` itself.

Confirmed by the concurrency / hook analysis (actually reproduced):

- **Concurrent hooks in the same session overwrite `state.json`.** With parallel tool calls the hook processes start in the same millisecond (3 simultaneous `PreToolUse` observed). Which of two near-simultaneous hooks wins is not determined, so a session waiting for approval can show `busy` (mechanism reproduced; not observed with a real approval prompt).
- **About 50ms of `ended` right after `/clear`**, because `SessionEnd(clear)` arrives before `SessionStart(clear)`.
- **claude starts turns by itself when a background task finishes** (`<task-notification>` input). Meanwhile the state is `busy` (correct, it's actually working). That turn's reply isn't shown by `report`/`last` (human turns only).
- Inferred (unverified): auto-compaction mid-turn would show `idle` until the turn ends because of `SessionStart(compact)`. Notification types like `auth_success` would be wrongly recorded as `waiting`.

Notes (not issues):

- **A single send is limited to 16,000 bytes.** It's the size tmux accepts in one command, so we follow it (measured limit 16,343 bytes, tmux 3.6a). Larger text is rejected before reaching tmux with `보낼 텍스트가 tmux 한 번 전달 한도를 넘음: N바이트 > 16000바이트 (tmux 제약)`. Korean is 3 bytes per character, so about 5,300 characters. Save long content to a file and send the path.

Fixed:
- Old-session hooks corrupting a re-created name, reading the old transcript after `/clear`, dirs resurrected after purge → per-session hook dirs ([Session identity and hook dirs](#session-identity-and-hook-dirs)).
- Concurrent `send`s merging into one input (always merged like `firstsecond` within 0.2s), messages sent while busy being injected into the running turn → session lock + idle wait ([send](#send)). With real claude, two events 0.1s apart now become two separate turns and each auto reply is correct.
- Stuck at `busy` after an Esc interrupt, blocking `wait`/`send` → handled as human intervention ([Esc interrupt](#esc-interrupt--human-intervention)).
- The transcript parser treated command lines, compaction summaries and background notifications as turns → human input only ([report](#report)).
