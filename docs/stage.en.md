# Stage (a channel where you talk to a character)

[한국어](stage.md) · Related: [admin session](admin-session.en.md), [server channels and routes](server.en.md), [Cardinal MCP](mcp.en.md)

Cardinal's main page (`/`). A character and a background fill the screen, and what you type in the input box under the character reaches a session **as a routed event**, just like a Slack or Discord message. What the session sends with `reply` or `router_send` comes out as the character's speech bubbles and voice, with the expression changing per paragraph. The character module comes from BA-REA (Character Stage).

The [console](web-ui.en.md), where you work with sessions directly, is at `/console`; the link at the top of the chat panel opens it over the Stage (see "Cardinal console overlay" below). If a token is needed and missing, that link becomes `콘솔에서 토큰 입력` (enter the token in the console).

| Address | |
| --- | --- |
| `/` | the Stage. `?channel=<channel>` opens that channel, `?embed=1` hides the console link |
| `/console` | the console. `#s=<session>`, `#channel`, `#bus`, `#drive` pick the view |
| `/stage` | the Stage's old address. Redirects to `/` with the query intact (for installed Android apps and bookmarks) |
| `/#s=<session>` etc. | bookmarks from when the console was at `/`. The page forwards them to `/console#…` |

## Assets (not in the repo)

The character and background are extracted from the Blue Archive client, so they are **not in the repo and must not be redistributed**. The server serves them at `/stage-assets/…` from `CARDINAL_STAGE_ASSETS` (default `~/.cardinal/stage-assets`).

```
~/.cardinal/stage-assets/
  arona_spr/arona_spr.skel, arona_spr.atlas, arona_spr.png   # Spine 4.2
  bg/BG_AronaRoom.jpg
```

Same layout as BA-REA's `public/game-assets`, so a link is enough:

```
ln -s ~/BA-REA/public/game-assets ~/.cardinal/stage-assets
```

Without them the page shows "캐릭터를 못 불러옴" (couldn't load the character) and chatting still works.

`/stage-assets` requires the same token as the API (`CARDINAL_TOKEN`). The spine loader can't add headers, so the stage page sets a `cardinal_token` cookie (path `/stage-assets` only).

## Channels

Stage is one platform on the router (`platform: stage`, `channel/stage_adapter.py`) with three channels, one per character.

| Channel | Character | Session connected by default |
| --- | --- | --- |
| `claude` | Arona | `cardinal-claude` (the SDK admin with `CARDINAL_ADMIN_BACKEND=sdk`) |
| `agy` | Prana | `cardinal-agy` |
| `codex` | Codex | `cardinal-codex` |

1. The page connects to `/ws/stage`; the server sends each channel's connected sessions and recent conversation
2. What you type enters `Router.handle` as a message on the selected channel, and the routed session receives `[cardinal:event <ID>] stage #claude · 사용자`. One line about tone and expressions follows the body; the record (`channel_events`) keeps exactly what you typed
3. The session's `reply` shows up in that channel at once. It can reply more than once (progress, then result). **Plain response text does not reach the stage**
4. A session can also speak first with `router_send(channel="claude", text=…)`. `router_send_targets` lists the `stage` channel
5. `event_history` returns past conversation per channel: what you said, replies, and messages the session sent first. Channels never mix
6. Reply → lines: code blocks become "(see the chat tab for code)", tables and rules are dropped, markdown symbols are stripped, one chunk per paragraph (split at sentence ends past 160 chars). `[emo:NN]` sets the expression from that paragraph on

Messages that arrive while the page is closed stay in the record and appear next time (not spoken). For attachments see [Files](#sending-and-receiving-files).

### Sending and receiving files

Every file sent either way stays in a fixed web drive folder, visible in the drive panel, the console and the sessions' `drive_*` tools.

```
/stage-uploads/                       change with CARDINAL_STAGE_UPLOADS (a drive path)
  in/<channel>/<YYYY-MM-DD>/<name>      person → session
  out/<channel>/<YYYY-MM-DD>/<name>     session → person
```

Dates use the server's clock. A name clash gets a number (`a (1).png`), and any path in the name is stripped. Nothing is deleted automatically.

**Sending (person → session)**: 📎 in the input box, drag and drop (anywhere outside the drive panel), or paste. Attached files appear as chips above the text; `✕` removes one. They upload when you send, and also go along with something you say by voice. A file without text is fine. If sending fails, the files and the text stay in the input box.

- 10 files at a time, 10 MB each (`CARDINAL_STAGE_MAX_FILE_MB`). Put larger files in the drive panel and tell the session the path
- The page first stores them with `POST /api/stage/uploads` (`channel`, `files[]`), then puts the returned `path`s in `attachments` of the `/ws/stage` `send`. Only files in that channel's `in/` folder are accepted
- The session's event has the same attachment line as Slack plus the drive path (the drive is already on this computer, so nothing is downloaded):

```
첨부 1개:
- /home/me/.cardinal/drive/stage-uploads/in/claude/2027-01-01/screen.png (image/png, 120KB) · 드라이브 /stage-uploads/in/claude/2027-01-01/screen.png
```

**Receiving (session → person)**: files sent with `files` on `reply` or `router_send` (the tools' limit: 10 files, 10 MB each). In the chat, images are thumbnails and the rest `📎 name (size)`; click to open the [preview window](#preview-window). In a new tab, files that could run scripts, such as HTML and SVG, only download.

- Links are `/api/stage/drive/<drive path>`. A file deleted or moved in the drive leaves just its name
- Attachments sent before this stay in `~/.cardinal/outbox/stage/` and still open at `/api/stage/files/<message>/<index>`
- `event_history` lists them too: what the person attached under `attachments`, what the session sent under `files` (with `drive_path`)

### Preview window

Chat attachments (sent and received) and drive panel files open in a window over the Stage, not a new tab (`viewer.ts`). The page stays, so `/ws/stage`, spoken replies and continuous listening carry on.

- Images: click or `⤢` toggles original size and fit. `‹` `›`, arrow keys or a swipe move between the images of the same message (or drive folder)
- Video and audio play when you press play and stop on close. PDFs show as they are, text up to 2 MB (HTML as source). Anything else shows its name, size and a download button
- `↗` opens a new tab, `⬇` downloads. `Ctrl`/`⌘`/`Shift`/middle click still open a new tab or window
- Close with `✕`, a click outside, `Esc` or Back. If the console is also open, the last one opened closes first
- **While a video or audio file is audible** it follows the same rules as a spoken reply (the output setting under the voice section)
  - Continuous listening stays on but rests, so the clip is not transcribed. It resumes when the clip is paused, ends, is muted or is closed. A pause or seek under 0.5 s counts as still playing
  - With media-first output (the phone default) the microphone closes before playback, so it starts about 0.5 s late
  - A reply being read stops (`↻` replays it). Replies that arrive meanwhile show as text at once and are read after the clip stops

**Routes**: when an admin session starts, the server adds a default route for its own channel (all messages, `history` 100, `history_source` db, `allow_send`). Change it like any other route, in the web UI or with `route_list` / `route_add` / `route_delete`.

- An ordinary worker can be attached too: `route_add(session="my-worker", platform="stage", channel="agy", history=100, history_source="db", allow_send=true)`. If two sessions are on a channel, both receive the message
- To move a channel to another session, add the new route first, then delete the default one. The default route is not recreated while any route covers that channel (if none does, it comes back on the next server start or revive)
- A `platform: "*"` route does **not** receive stage messages. Only routes that say `stage` do, so what you tell a character does not leak to an unrelated session

**Delivery status**: under your message you see `전달 중…` (delivering) → `전달됨` (delivered), or `전달 실패: <reason>` (failed). The stage knows only whether a session is connected and whether delivery worked; it does not show what the session is doing (busy, current tool). To stop running work or answer a permission prompt, open the session's terminal from the link at the top. If the connected admin session is down, a `복구` (revive) button appears.

### Removed: automatic failover and shared history

The old stage worked by watching the admin sessions' transcripts and screens. As an independent channel it no longer does, so the features built on that are gone.

- **Automatic failover from claude to agy on a usage limit**: gone. If claude is out of quota or silent, switch channels yourself with the `agy · 프라나` button and say it again
- **The `[인수인계]` (handover) summary added when switching agents**: gone. Sessions hand work over through `/sessions/cardinal/NOTES.md` and `channel_post`
- `stage-history.md` / `stage-history.jsonl`: no longer written. The files stay as an archive
- The `작업 중단` (cancel job) button, the activity badge, and `/api/stage/admin` (GET), `select`, `handover`, `reset-exhausted`

**Importing old history**: on start the server copies the turns in `/sessions/<admin name>/stage-history.jsonl` into the per-channel record. The original is only read. Only when there are new turns to copy, the DB is first backed up to `cardinal.db.bak-<date>`. IDs come from the line content, so restarting never duplicates anything. Failover entries are not conversation and are skipped.

## Screen

**Input box**: always floats at the bottom centre of the stage, so you can type and send without opening the panel (phones too). Its bottom row has 🎤 voice input, `■ 재생 중단` (stop playback) or `↻ 다시 재생` (replay) and `↑` send; `Enter` sends, `Shift+Enter` adds a line. The box grows with the text up to 160 px, and the speech bubble and the sent-message echo sit just above it.

**Right-hand chat panel** (ChatGPT style): connection status and the `Claude · 아로나` / `agy · 프라나` / `codex · 코덱스` channel switch (codex has no Spine asset of its own: it reuses the Arona model with a different name and lines) → that channel's conversation → a collapsed `설정 · 목소리` (settings · voice) section. Switching channels changes the character and the conversation together; a red dot marks a channel with new messages you have not seen. The top-right `☰ 대화` / `✕ 대화 닫기` button (or `H`) collapses and opens it.

- Your messages are rounded bubbles on the right with the delivery result below; session replies are plain text on the left under the character's name (code blocks, `inline code` and **bold** are formatted; the name line is skipped when it keeps talking).
- The list follows new messages only when you are near the bottom.
- Only the last 200 lines per channel stay in the DOM. On connect the page first fills in each channel's recent conversation.
- Wide screens (over 700 px): open from the start; while open, the stage (and the input box) shrink to the left to make room (34vw, 320–440 px).
- Narrow screens (700 px or less: phones, narrow windows, Cardinal tile panes): **collapsed at first**, so you see just the character and the input box. Opened, the panel covers the screen but leaves the input box visible at the bottom, so you can keep typing while reading.
- Resizing the window or rotating the phone across 700 px switches to that side's default (open when wide, collapsed when narrow).

**Left-hand drive panel**: browse every session folder (`/sessions/*`) and the shared one (`/shared`), upload files and create folders. Clicking a file opens the [preview window](#preview-window). When a session adds a file, the folder you are viewing updates. Edit and delete in the console's drive tab.

- **Upload**: pick files with `⬆ 올리기` (several at once) or drop them on the panel; they go to the folder you are viewing. Each file has its own progress bar, and only failed ones stay listed, with the reason. A name clash becomes `a (1).txt`. Whole folders can't be uploaded. The per-file limit is the web drive's (`CARDINAL_DRIVE_MAX_MB`, default 1024)
- **New folder**: press `+ 폴더` and type a name to create it inside the current folder

- Same width and collapsing behaviour as the chat panel. The top-left `📁 드라이브` / `✕ 드라이브 닫기` button (or `D`) toggles it
- 1100 px and up: both panels start open with the character between them. 700–1100 px: only the chat starts open, and opening one collapses the other (there is no room for the character otherwise). 700 px or less: both start collapsed; opened, a panel covers the screen but leaves the input box
- Path checks are the web drive API's own (`..` and links pointing outside are refused). See [web drive](drive.en.md)

**Cardinal console overlay**: `<session> 열기` at the top of the chat panel covers the Stage with the Cardinal console (`/console`). The page never navigates, so the `/ws/stage` connection, speech, microphone and recogniser workers carry on (it keeps listening and speaking while the console is open).

- Close with the top-right `✕`, Back (the Android app too) or `스테이지` in the console's status menu. `Ctrl`/`⌘`/`Shift`/middle click still open a new tab or window
- The console loads once, on first open, as an `iframe` of `/console?embed=1#s=<session>`; closing only hides it. The terminal you were viewing stays connected while hidden. Opening it from another channel changes just the hash
- Reloading while it is open reopens it. If you changed the server token in the console, closing it reloads the Stage once
- The covered console cannot open a Stage tile (a nested Stage would mean a second connection and microphone)

Also:

- 🎤 voice input: see [Voice input](#voice-input) below
- `재생 중단` stops playback only; the session keeps working
- If the session is waiting for confirmation in its terminal, your message shows `전달 실패`. Answer there and send it again
- When a message arrives while you are in another tab or app, the tab title shows `(count)` and the app badge is set (when installed as a PWA). `알림음` adds a short chime (after you have touched the page once; off by default)
- Touching the character (head pats, tapping the halo or body) reacts only on the page and is not sent to the session (saves tokens)
- `H` or the top-right button collapses / opens the chat panel (while collapsed, what you sent shows briefly above the input box, on the right)
- From devtools: `stage.agent.play({ text, emotion })`, `renderer.setExpression('05')`

## Voice input

Open ⚙ on the Stage and select a language and input mode. For Korean, use `Nemotron 3.5 Streaming 0.6B` (default single-pass streaming), `한국어`, `계속 듣기` (hands-free) and `말끝 자동 조절` (adaptive timing). For a small download or a slower device choose `TinyASR` (about 41 MB for Korean). `미리 받기` preloads the selected models without opening the microphone. Recording requires HTTPS or localhost.

| Mode | Capture | When the final transcript is ready |
| --- | --- | --- |
| 버튼 (button) | Tap 🎤 to start and again to finish | Append to the draft, or send if `인식되면 바로 보내기` is on |
| 누르는 동안 (push-to-talk) | Hold 🎤 or Space. The mic closes after one minute of inactivity | Send on release |
| 계속 듣기 (hands-free) | Toggle with 🎧 or M. Stage detects each utterance | Send once per utterance |

**During audio playback** Stage does not listen. On phones and tablets it closes the microphone and reopens it afterwards (see [Audio output](#audio-output-bluetooth)). Speech and noise cannot interrupt playback. **■ 재생 중단** stops audio, bubbles, pending lines and synthesis for this reply. Hands-free capture resumes after a 240 ms echo tail, whether playback finished or was stopped. Text-only bubbles leave the mic active.

**↻ 다시 재생** replays the last reply from the start, including expressions. Each message a session sends is one reply. It sends no prompt and creates no new log entry. Stage holds up to 16 MiB of completed synthesized audio for the last reply in memory. It can synthesize missing lines again, including after loading history. With speech disabled, replay shows bubbles only.

### On-device models

| Function | Previous Stage | Browser implementation |
| --- | --- | --- |
| **Unified real-time + final STT (default)** | Zipformer 72M (partial) + Cohere Nano (final) | [Nemotron 3.5 Streaming 0.6B INT8](https://huggingface.co/csukuangfj2/sherpa-onnx-nemotron-3.5-asr-streaming-0.6b-560ms-int8-2026-06-11) (from [nvidia/nemotron-3.5-asr-streaming-0.6b](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b)), about 651 MiB. 560 ms cache-aware FastConformer-RNNT **single-pass** streaming and final confirmation (40+ languages including Korean, English, Japanese, Chinese and auto, with punctuation) |
| Lightweight STT (optional) | None | [TinyASR](https://github.com/dkaraush/tinyasr) INT4 (GPL-3.0-or-later, [models](https://huggingface.co/TelegramMessenger/TinyASR)). One 31–39 MB pack per language group, about 41 MB in total for Korean. Choose **실시간** (live: text every 0.32 s, then a full-context reread at the end) or **일반** (final only). [Details](#tinyasr) |
| Alternative STT (optional) | Whisper / Nano / TDT | Whisper base/small/large-v3-turbo, Cohere Transcribe 2.0 Nano INT8 (520 MB), Parakeet TDT 0.6B v3 INT8 (667 MB, European languages only). Non-streaming choices can optionally enable Korean Zipformer 72M (73 MB) or English Parakeet EOU 120M (194 MB) partial captions |
| Voice activity | Level relative to background noise | [Silero v4](https://github.com/snakers4/silero-vad/tree/v4.0), 1.8 MB, 32 ms frames, speech probability and level |
| End of turn | Default 0.8 s pause | [Smart Turn v3.2](https://github.com/pipecat-ai/smart-turn), 9 MB |

ONNX Runtime Web runs in the PWA via WebAssembly. The default configuration downloads **Nemotron 3.5 Streaming 0.6B (~651 MiB) + Smart Turn (~9 MB)**, plus the bundled Silero VAD (1.8 MB) and shared WASM (~27 MB). On lower-memory devices try TinyASR, or Whisper base on CPU.

- AudioWorklet captures 16 kHz mono. Hands-free preserves up to 704 ms before speech, push-to-talk up to 320 ms when the mic is already open. Button mode supports MediaRecorder on browsers without AudioWorklet.
- Partial results appear live above the input box. The default `Nemotron 3.5 Streaming 0.6B` streams in 560 ms cache-aware chunks and flushes only the remaining tail at end-of-turn so the streamed text is sent directly without a second offline pass. Separate partial models (Zipformer / Parakeet EOU) are only used when selecting a non-streaming model.
- The base silence setting is 0.4–2 s, default 0.8 s. At 288 ms of silence Smart Turn checks up to the last eight seconds. Incomplete phrases get 600 ms more, and completed phrases may finish at 72% of the base time. Short utterances get extra time. A turn lasts at most 28 seconds. Late predictions for earlier pauses are ignored, and fixed timing remains available if the model fails.
- With `이름을 부를 때만 보내기` enabled, Stage waits for the name (default `아로나`), hides live captions while waiting, and strips the name before sending. The name alone triggers a local reply. Follow-ups can omit it while the admin is working and for an adjustable eight seconds after playback.
- Workers process microphone audio and partial text locally. Models download from Hugging Face (TinyASR's WASM from GitHub) and may need downloading again after cache eviction. Admin communication and host speech synthesis require a network connection. [Model and library credits](../web/public/speech-notices.txt)
- The chat tab shares final model, language, send-on-recognition and CPU settings (`cardinal.asr`). Input mode, timing and wake word are specific to Stage (`cardinal.stage.voice`).

### TinyASR

- **Selecting it**: ⚙ → model `TinyASR`, then `실시간` (live, default) or `일반` (final only), stored as `tinyLive` in `cardinal.stage.voice`. The chat tab's 🎤 always uses final only. Nemotron remains the default model.
- **Language packs**: the 15 listed languages use 11 packs. Changing language downloads only the missing pack, and one pack is in memory at a time. `자동` (auto) uses tinylid (3.9 MB more) to pick the language from at least 1.5 s of speech, so the first text appears later and a new language downloads its pack at that point. When unsure it keeps the previous language (initially the browser's), so fix the language if you only use one.
- **Final text**: up to 30 s, the whole utterance is read again with full context. Longer recordings use what the streaming session has already confirmed. If the device falls more than 1.5 s behind, live text stops for that utterance and only the final pass runs. End of turn is still Silero + Smart Turn.
- **Headers**: the single-threaded WASM build (SIMD, relaxed SIMD where available) needs neither SharedArrayBuffer nor COOP/COEP. The threaded build would require cross-origin isolation for both the web UI and the Stage `iframe`, so it is not used.
- **License**: code, WASM and models are all GPL-3.0-or-later, so **none of them are in this repository, the build output or the Cardinal server**. The browser of the person who selects it downloads pinned revisions from the official hosts and runs them only if size and SHA-256 match (`web/src/asr/tinyasr-packs.ts`). Do not cache and serve them from the server or add them to an installer: that is redistribution. Before distributing Cardinal, have the licensing reviewed, including this runtime link (the repository does not state a license yet).
- **Updating**: change the commit, revision, sizes and hashes in `tinyasr-packs.ts` together, and check the C API (`include/tinyasr.h`) for changes.

Compared with Nemotron (2026-12-28, i5-13600KF, headless Chromium, both single-threaded on CPU, four public Korean samples of 2.7–6.6 s):

| | TinyASR (Korean) | Nemotron 3.5 |
| --- | --- | --- |
| Download | 40.6 MB | 682 MB (651 MiB) |
| First load (with download, on this connection) | 3.1 s | 19.8 s |
| Load from cache | 0.35 s | 1.6 s |
| First live text (from the start of the audio) | 0.72–0.74 s | 0.90–2.06 s |
| End of speech → final (live) | 0.34–0.74 s | 0.66–0.95 s |
| Finished clip in one go | 0.18–0.66 s | 1.9–4.1 s |
| Transcripts | All four match (one spacing difference) | One wrong word (지하철 → 제아철), three spacing differences |

Four clean read-aloud clips are too few to rank accuracy. Real microphones, noise and phones were not measured.

### Voice tests

Run `pnpm test` in `web` for endpoint, capture, resampling, chunking and replay tests. Run `pnpm build`, install Chromium with `pnpm exec playwright-core install chromium` or set `CHROMIUM_PATH`, then run `pnpm run test:stage`. The browser test uses a simulated admin and synthesizer with real capture, Silero and playback. `STAGE_ASR_E2E=1 pnpm run test:stage` also downloads the models and [public Korean samples](https://huggingface.co/k2-fsa/sherpa-onnx-streaming-zipformer-korean-2024-06-16/tree/main/test_wavs) and checks playback boundaries and a mid-sentence pause. Add `STAGE_ASR_MODEL=tinyasr` to run the same checks with TinyASR (default nemotron). Set `STAGE_DIST` for a custom build directory.

### Channel tests

- `cd server && uv run python -m unittest discover -s tests`: route matching, events, replies, speaking first and history (through the MCP tools), files both ways, the import, path guards
- `cd web && pnpm build && pnpm test:stage-console`: on the same server, checks that the connection, microphone and recogniser survive opening and closing the console and the preview window (with a clip resting the microphone and delaying replies), plus Back and the key bar above a phone keyboard (speech models, synthesis and the terminal are mocked; the keyboard is simulated by shrinking the viewport)
- `cd web && pnpm build && pnpm test:stage-files`: drive panel uploads and folders, attachments both ways (pick, drop, paste, failure), a phone screen
- `cd web && pnpm build && pnpm test:stage-routes`: `/`, `/console`, `/stage` and old bookmarks, on both the Cardinal server and vite preview (launch.sh)
- `cd web && pnpm build && pnpm test:stage-channel`: starts a real server on a temporary home and random port (`server/tests/stage_server.py`, fake sessions) and checks the round trip, speech, the drive panel and screen widths in a browser. `PYTHON` (default `server/.venv/bin/python`), `CHROMIUM_PATH`, `SHOTS` (screenshot folder)

## Voice (TTS)

The character **reads its lines aloud** with [ZONOS3-Mini](https://huggingface.co/Zyphra/ZONOS3-Mini), streamed per line (first audio in ~0.15–0.3 s on the host CPU), with lip sync from the audio level. Open `설정 · 목소리` in the chat panel to reach the `🔊` row. Full details (Korean): [stage.md › 목소리](stage.md#목소리-tts).

- Two engines speaking the same v2 API: **device** (in-browser WebGPU, upstream `servers/web` `engine.js` in a worker, ~1 GB of model shards on first load, cached; served from `/stage-tts/engine` and `/stage-tts/models`) and **host** (Cardinal proxies `/api/stage/tts/v2/*` to a local CPU `zonos3-server`, chunks passed through unbuffered)
- Mode (per browser): **auto** (device if WebGPU is real hardware with enough buffer limits and a bench line runs at RTF ≤ 0.6, host meanwhile/otherwise), device, host, off. The panel shows the active engine, voice, TTFA and RTF
- Lines are generated in order while earlier lines play. Stopping playback or replacing the character cancels queued audio and in-flight generation. Speech, typed input and new turns leave playback running.
- Voice design dialog: default voices (preview), slerp blends, upload or record a reference (mono 44.1 kHz, ≤ 30 s), language, speaker mode, `condition_values` (speaking rate, loudness), temperature, speaker CFG, seed, steering controls when the engine has a bundle; "character speaks" test line; **save** to the server store (`~/.cardinal/stage-tts/voices/<id>/voice.json` + `reference.wav` + 192-d embedding), set as the current channel's character voice, edit, delete. Each channel can have its own voice: claude uses the default (`active`), agy and codex follow it unless set (`PUT /api/stage/voices/active/{agy|codex}`, stored as `by_channel` in `active.json`); a reply is always read in the voice of the channel it came from. Both engines use saved voices (default → same id; blend → embedding `.npy`; clip → the wav on host, the embedding on device), re-registering after an engine restart
- Config: `CARDINAL_STAGE_TTS_URL` (default `http://127.0.0.1:1919`, empty = off), `CARDINAL_STAGE_TTS_CMD` / `CARDINAL_STAGE_TTS_CWD` (Cardinal starts/stops zonos3-server), `CARDINAL_STAGE_TTS_ENGINE`, `CARDINAL_STAGE_TTS_MODELS`, `CARDINAL_STAGE_TTS_VOICES`
- Not verified on a real GPU yet (the test box only gave headless Chrome SwiftShader; the device path was checked functionally there)

### Audio output (Bluetooth)

While a microphone is open, mobile browsers play sound as a **call**, so a car or headset drops to call quality (HFP: quiet and muffled). Setting `track.enabled = false` does not release it; the microphone has to be closed to get **media** output (A2DP) back. Expand the `🔊` row to choose (saved per browser as `cardinal.stage.output`):

- `자동` (automatic, default): media first on phones and tablets, previous behaviour on desktops
- `미디어 우선` (media first): close the microphone while speaking, reopen it afterwards
- `기존` (previous): keep the microphone open but muted. Listening resumes faster
- `소리 크기` (volume): 1, 1.5, 2 or 3 times, through a limiter when above 1

Media first (`web/src/asr/route.ts`) stops the track and suspends the capture AudioContext, waits 0.5 s (in parallel with synthesis), sets `navigator.audioSession.type = 'playback'` (Safari 16.4+ only, absent in Chrome), then plays through a **separate** AudioContext (`latencyHint: 'playback'`) after 0.3 s of leading silence, so a waking Bluetooth link does not clip the first syllable. After the reply it suspends that context and reopens the microphone, retrying up to 4 times, or when the page is visible again. A denied permission is not asked again. The separate context matters because Android Chrome fixes call or media usage when it creates an output stream and reuses a closed stream with the same settings for 5 s.

In the Android app, the app connects the car or headset for calls before the microphone opens and releases it after the last one closes. The button shows `블루투스 연결 중…` meanwhile ([mobile/README.md](../mobile/README.md)).

Limits: a web page cannot choose A2DP or HFP directly. **While listening** the phone is still in call mode, so music from other apps may stop or sound muffled. Switching time depends on the car and phone, and words spoken before the button returns to `🎧 듣는 중` are lost. Not yet verified on a real phone or Bluetooth device.

### Send cue

A short two-note chime (0.24 s) plays **the moment voice input is sent**, so you know without looking. It is synthesized with Web Audio and follows `소리 크기`. Turn it off with `말이 전송되면 확인음` in the `🔊` row (on by default, `cue` in `cardinal.stage.output`).

| Situation | Sound |
| --- | --- |
| Final transcript sent to the server (any mode, any engine) | Two rising notes |
| Button or push-to-talk: too short, nothing recognised | One low note |
| Recognition error, server disconnected, microphone lost while listening | One low note |
| Hands-free: empty result, noise phrase, name not called | None (coughs and noise would keep triggering it) |
| Cancelled by you, button mode without auto-send, typed messages | None |

A later `전달 실패` (delivery to the session failed) is not signalled by sound.

**Not recognising itself** (`stage-page/cue.ts`): gate capture → sound → device latency (0.1–0.5 s) plus a 240 ms echo tail → resume. That is about 0.6 s, and words spoken in it are lost. The microphone stays open; the AudioWorklet just drops frames. If you are already speaking again when the result arrives, the cue waits for that utterance to end. Pressing 🎤 during the cue cuts it and listens at once.

**Which output** (`cueOutput` in `route.ts`): whatever route is already open, never a switch.

- Microphone open (hands-free, push-to-talk): the capture output, so call quality over Bluetooth. Media would require closing the microphone, losing nearly a second of listening and adding another call↔media switch before the reply
- Microphone closed (button mode): the reply's route. With media first that is the playback-only context with 0.3 s of leading silence
- During a reply: that reply's output. A cue still sounding when a reply starts or ends is dropped. Replies keep their own leading silence, so their first syllable is unaffected

## Expressions

Named by showing each one. The admin prompt has the same list.

| No. | Expression | No. | Expression |
| --- | --- | --- | --- |
| 00 | default smile | 17 | dizzy (swirl eyes) |
| 01 | smile (blinks) | 18 | embarrassed shout (> <, blush) |
| 02 | surprised (round mouth) | 19 | embarrassed fluster |
| 03 | eye smile (happy) | 20 | talking brightly |
| 04 | flustered (sweat) | 21 | excited (sparkle eyes, heart) |
| 05 | sulking (orange halo) | 22 | determined (sparkle eyes) |
| 06 | teary | 23 | sleepy (drool) |
| 07 | troubled (clenched teeth) | 24 | yawn |
| 08 | talking excitedly | 25 | realization (sparkle eyes, surprised) |
| 09 | awkward laugh | 26 | unimpressed |
| 10 | sigh (eyes closed) | 27 | grumbling |
| 11 | very happy (heart halo) | 28 | shocked (blank eyes) |
| 12 | ouch (> <) | 29 | dizzy + blush |
| 13 | proud (eyes closed, smile) | 30 | dizzy + sweat |
| 14 | pouting | 31 | talking with a bright smile |
| 15 | troubled | 32 | big smile |
| 16 | embarrassed fluster (sweat) | 99 | calm, eyes closed |

## Embedding in the Cardinal tile view

In the console's `⊞ 타일` (tile) view, pick `🎭 스테이지 칸` (or `🎭 스테이지` in a pane's dropdown) to show the Stage next to session panes. It embeds `/?embed=1` in an `iframe`, so it works the same; only the link to the console is hidden. See [Web UI](web-ui.en.md).

## Install as an app (PWA)

The Stage is a PWA (the console `/console` installs separately the same way: `web/public/cardinal.webmanifest`, same service worker): Android Chrome and others offer "Install app / Add to Home screen" (it then opens the Stage without the address bar).

- **Installs only over HTTPS or `localhost`** (browser rule). A plain-http address such as `http://wgnw.worker.ai:16050` works as a normal page only. To use it on a phone, serve it over HTTPS (e.g. Tailscale serve/funnel, Cloudflare Tunnel)
- Metadata: `web/public/stage.webmanifest` (name, `start_url=/`, `scope=/`, `display=standalone`, theme colour, 192/512/maskable icons); the iOS `apple-touch-icon.png` and meta tags are in `web/index.html`
- Apps installed before the move: the `id`s are unchanged (`/stage`, and `/` for the console), so they stay the same apps. A previously installed console app (Cardinal) starts at `/`, so it shows the Stage first; open the console once in it and the browser picks up the new start address (`/console`)
- `web/public/sw.js`: a service worker for installability. It caches only the hashed `/assets/*` and icons; pages, API, websockets and `/stage-assets` always go to the network (so server state and tokens are never stale). Rebuilt code gets new hashes and is fetched fresh
- It does not work offline (it needs the server); the worker only makes it installable

## Android app

[`mobile/`](../mobile/README.md) (Korean). Loads this same page, but keeps listening and speaking with the screen off while voice is in use. Browsers and the PWA may stop when the screen turns off. The page only tells the app whether the mic, a pending reply or playback is active, and which channel is on screen (`stage-page/app.ts`).

Replies and `router_send` messages also arrive as heads-up notifications while the app is closed. A service in the app connects to the same `/ws/stage` as this page; Google push is not used. Tapping one opens that channel, as `/?channel=<channel>` does (the app still opens `/stage?channel=…` and the server redirects it). [mobile/README.md](../mobile/README.md) lists when they do not arrive (for example after a force stop).

## Echo of what you sent

What you sent (typed or by voice) shows for a few seconds (4-15 s, by length) in a small box above the input box, on the right (while the chat panel is collapsed), so you can see that speech was transcribed correctly.

## Files

| File | |
| --- | --- |
| `web/index.html`, `web/src/stage-page/` | the page (`main.ts` connection, input, channel and character switching, `chat.ts` conversation list, `drive.tsx` drive panel, `attach.ts` input attachments, `files.ts` drop and paste, `viewer.ts` preview window, `modal.ts` stacked windows, `console.ts` console overlay (console side: `web/src/embed.ts`), `notify.ts` alerts while away, `mic.tsx` / `voice.tsx` voice input, `lines.ts` reply → lines, `arona.ts` / `prana.ts` character config, `stage.css`) |
| `web/src/stage-page/wake.ts` | wake word: does it start with the name (close matches via jamo) |
| `web/src/asr/` | `route.ts` opens and closes microphones and picks media or call output, `listen.ts` handles capture and playback pauses, `endpoint.ts` turn timing, `vad.worker.ts` voice detection, `live.worker.ts` captions and Smart Turn, `worker.ts` final transcripts |
| `web/src/stage/` | BA-REA character stage module (`src/` as is + `panelToggle.ts`). Keep it in step with BA-REA when changing it |
| `web/vite.config.ts` | `index.html` (Stage) and `console.html` (console) build inputs, `/stage` → `/` (with launch.sh vite serves the pages), dev server `/stage-assets` proxy |
| `server/cardinal_server/channel/stage_adapter.py` | the stage channel adapter: sending, attachments, connection state, history for the page |
| `server/cardinal_server/stage.py` | default routes, importing old history |
| `server/cardinal_server/app.py` | `/ws/stage`, `/api/stage`, `/api/stage/uploads`, `/api/stage/drive/…`, `/api/stage/files/…` (old attachments), `/api/stage/admin/revive`, `/`, `/console`, `/stage` (redirect), `/stage-assets/…` |
| `server/cardinal_server/sdk.py`, `src/session.ts` | stage rules and expression list in the admin prompt |
| `server/cardinal_server/config.py` | `CARDINAL_STAGE_ASSETS`, `CARDINAL_STAGE_UPLOADS`, `CARDINAL_STAGE_MAX_FILE_MB` |

## Tested

As a channel (isolated server + headless Chromium with fake sessions, so **a real model answering was not tested**):

- Speaking → event delivery → MCP `reply` → screen and speech request. A message sent first with `router_send` also reaches the screen, the speech request and `event_history`
- An ordinary worker routed to the `agy` channel, both ways. Messages on an unselected channel show a red dot and stay silent. A channel with no session shows `전달 실패`
- After a reload each channel's history is back and is not spoken again
- Drive panel: same width and height as the chat panel, text and image preview, files made by a session appear at once, collapsing at 1440, 900 and 390 px
- Import from a copy of a real `stage-history.jsonl` (254 lines): 253 events (claude 179, agy 74), 252 replies, 0 on the second run, original unchanged

From earlier versions (voice is unchanged, so these still apply):

- Send cue: headless Chromium with all output looped back into the fake microphone confirmed that it plays after sending and is not recognised (without the gate it is sent as another message). Deferral while speaking, overlap with replies, the low note, the switch and media output in button mode were also checked. Voice detection and recognition were simulated. **Loudness and latency on a real phone and Bluetooth need a listen.**
- Audio output: headless Chromium with a fake microphone and `audioSession` checked the media-first order, no reopening between lines, stop, retry, denied permission, push-to-talk and the previous mode. **Whether the sound really moves to A2DP needs a phone.**
- Headless Chromium with a simulated microphone preserved a roughly 0.95 s pause inside one Korean sentence and split two separate utterances. Playback ignored speech and noise. Local stop, delayed paragraphs, replay, mic resumption, push-to-talk and button mode were also exercised. Actual phones and noisy rooms still need hardware testing.
- Wake word: fed no-name sentence → name alone → no-name request → the first was dropped ("이름을 안 불러서 안 보냄"), the name alone made Arona answer "네, 선생님! 말씀하세요.", the following "지금 몇 시인지 알려줘" was sent without the name and the reply came out as bubbles. 8 s after the reply ended it went back to `💤 대기`. Name matching checked separately on 13 sentences ("아론아 …", "아로나야 …", "헤이 아로나, …", "아 로나 …" accepted; "아니야 …", "아라 …", "Corona …" rejected)
- Not yet tried on a real phone (touch, on-screen keyboard)
