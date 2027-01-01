# How the web terminal works

[한국어](web-terminal.md) · Related: [session system](session-system.en.md), [server](server.en.md)

> This started as a Node server (node-pty) and now runs in the Python server (`ptyprocess`). The mechanism is exactly the same.

The question: the server only relays bytes over a WebSocket, so how does the web page turn that into a live tmux screen?

> The web UI started as a single `index.html` and is now `web/` (Vite + React + TypeScript). The terminal part is `web/src/components/TerminalView.tsx`. Same mechanism.

Short answer: **the server never builds a screen.** It hands tmux a pseudo-terminal (pty) so tmux believes it's attached to a real terminal, then forwards the raw bytes coming out of it (text + ANSI control codes) straight to the browser. Interpreting those bytes and drawing the screen is done in the browser by **xterm.js**, a terminal emulator written in JS. It does the same job iTerm or Terminal.app would do, just inside a web page.

## Big picture

```
 browser (web UI)                         cardinal-server (python)                tmux
┌───────────────────────┐   WebSocket   ┌────────────────────────┐   pty    ┌──────────────────────────┐
│ xterm.js              │◀── binary ────│ ptyprocess             │◀────────│ tmux client              │
│  · parse bytes        │   (output)    │  └ tmux attach-session │         │ (attach-session process) │
│  · draw screen        │               │                        │         │        ▲ unix socket     │
│  · keys → bytes       │── JSON ──────▶│ os.write / setwinsize  │────────▶│ tmux server              │
└───────────────────────┘ (input/resize)└────────────────────────┘         │  └ pane (pty) ─ claude    │
                                                                            └──────────────────────────┘
```

The key is that there are two ptys:

1. **pane pty**: created by the tmux server when it launched claude. claude draws into it. It exists regardless of any browser.
2. **attach pty**: created by the server with `ptyprocess` for every WebSocket connection. `tmux attach-session` runs inside it.

So the browser isn't seeing claude's output directly. It's seeing **what a tmux client draws**. It's exactly like running `tmux attach` in a terminal app, with "pty + WebSocket + xterm.js" standing in for the terminal app.

## The pieces

### pty (pseudo-terminal)

A pair of kernel-provided file handles (master / slave).

- The program given the slave side (here, the tmux client) thinks it's on a real terminal, so it draws colors, cursor movement and full-screen UI normally.
- The program holding the master side (the server, via `ptyprocess`) reads that output and writes keystrokes in.
- The pty also holds the window size (cols/rows). Changing it sends `SIGWINCH` to the program on the slave side.

A plain `spawn` with pipes won't work: tmux sees "not a terminal" and refuses to attach. That's why a pty library (`ptyprocess`) is needed.

### tmux client / server

tmux is client-server by design.

- **tmux server**: owns sessions, windows and panes; claude runs here. Keeps running with nobody attached.
- **tmux client**: the process you get from `tmux attach`. It connects to the server over a unix socket and renders the server's screen state **onto its own terminal**.

The client sees `TERM=xterm-256color` and draws using xterm-style control codes. xterm.js is an emulator that understands exactly those codes, so the two fit together.

### xterm.js

A browser terminal emulator library, bundled by the web UI from npm (`@xterm/xterm`, `@xterm/addon-fit`) and loaded only when the terminal tab opens (`lazy` in `web/src/components/SessionView.tsx`).

- Parses ANSI/VT control codes from incoming bytes, keeps an internal character grid (rows × cols, with color/attributes per cell) and renders it.
- Turns keyboard input into the bytes a terminal would send (`↑` → `ESC [ A`, `Enter` → `\r`, `Ctrl+C` → `0x03`).
- Automatically answers queries tmux sends (terminal type, colors, …). Those answers go out on the input channel too.

**FitAddon** computes cols/rows from the container's pixel size ÷ one character cell, and sizes the terminal to fit.

## The actual bytes

First bytes received when attaching through a pty to a tiny tmux session (40×5, printing `hello world`). Captured with node-pty back then; the bytes come from tmux, so they're the same:

```
\e[?1049h               switch to alternate (full-screen) buffer
\e[H\e[2J               cursor home, clear screen
\e[?2004h               enable bracketed paste
\e[c  \e[>c  \e[>q      "what terminal are you?" queries
\e]10;?\e\\ \e]11;?\e\\  "what are your fg/bg colors?" queries
\e[32m\e[1m\e[Hhello    green + bold, "hello" at (1,1)
\e(B\e[m world\e[K      reset attributes, " world", clear to end of line
\e[30m\e[42m ... [demo-raw] ... 22:36 24-Sep-26
                        status line at the bottom, black on green
```

That's all it is: text like "hello" interleaved with `\e[...` control codes. The server doesn't interpret a single byte; it puts them in WebSocket binary frames. xterm.js parses them and you get a green "hello" and a status line.

The queries in the middle (`\e[c` etc.) are answered by xterm.js immediately via `onData`. So the input channel carries not only keystrokes but also these replies back to tmux.

## Following the flow

### 1. Opening the page

1. `GET /` → the server returns the web UI build `web/dist/index.html` (`index` in `server/cardinal_server/app.py`); JS/CSS under `/assets/…`.
2. The browser fetches xterm.js and FitAddon from the CDN.
3. It connects to the `/ws/events` WebSocket for the session list (`web/src/App.tsx`; reconnects via `useJsonSocket` in `web/src/hooks.ts`). That's a separate status channel, unrelated to the terminal.

### 2. Clicking a session → attaching

Browser (`web/src/components/TerminalView.tsx:19-38`):

```ts
const term = new Terminal({ ... });
const fit = new FitAddon(); term.loadAddon(fit);
term.open(el);                 // mount the terminal in the DOM
fit.fit();                     // compute size → term.cols / term.rows
const ws = new WebSocket(wsUrl(`/ws/term/${name}`, { cols: term.cols, rows: term.rows }));
ws.binaryType = 'arraybuffer';
```

cols/rows go in the query string so the pty is created at the right size and tmux draws the first screen at that size.

Server (`server/cardinal_server/terminal.py:51-81`, WebSocket route is `ws_term` in `app.py`):

```python
args = ["tmux", "attach-session", "-t", f"={tmux_name}"]
proc = PtyProcess.spawn(args, dimensions=(rows, cols), env={**os.environ, "TERM": "xterm-256color"})
loop.add_reader(proc.fd, on_readable)       # when the pty has output
...
data = os.read(proc.fd, 65536)              # read the bytes
await ws.send_bytes(data)                   # send them as-is
```

`tmux attach` **redraws the whole current screen** as soon as it attaches. So the browser sees the current screen immediately, with no separate snapshot (`capture-pane`) needed.

### 3. Output: claude → browser

```
claude writes to the pane pty
 → tmux server updates the pane's screen state
 → tmux client redraws only what changed, as control codes (into the attach pty)
 → server os.read(pty fd)
 → ws.send(binary)
 → browser ws.onmessage → term.write(new Uint8Array(e.data))
 → xterm.js parses and updates the screen
```

The tmux client redraws only changed cells, not the whole screen, so a spinner in claude produces only a trickle of bytes.

### 4. Input: keyboard → claude

```
key pressed in the browser
 → xterm.js onData(d)  (d = terminal-style bytes, e.g. "\x1b[A")
 → ws.send(JSON {t:'i', d})
 → server _write_all(pty fd, d)  (into the attach pty master)
 → tmux client stdin
 → tmux server routes it to the pane
 → claude stdin
```

tmux key bindings (`Ctrl+B` etc.) flow the same way, so tmux itself is usable from the web.

### 5. Resize

```
browser window resized
 → ResizeObserver → fit.fit() → new cols/rows
 → term.onResize → ws.send({t:'r', c, r})
 → server proc.setwinsize(r, c)  (changes the pty window size)
 → tmux client gets SIGWINCH and tells the server its new size
 → with window-size latest, the window follows the most recently active client
 → pane pty is resized too → claude gets SIGWINCH and redraws
```

### 6. Disconnecting

- Closing the tab / clicking another session → WebSocket closes → server `proc.terminate()` (`terminal.py:108`) → tmux client exits = **detach**. The tmux server and claude keep running.
- If tmux goes away first (session killed, etc.) → pty read hits EOF → WebSocket closes (`terminal.py:81`) → the browser shows "disconnected".

## Clipboard

tmux runs on the server machine while the browser may be on another device (a phone, say), so their clipboards are separate. OSC 52, the terminal standard, plus the browser clipboard API connect them (`web/src/clipboard.ts`).

### Copy: tmux → this device

```
tmux copy-mode copy / tmux load-buffer -w / OSC 52 from an app
 → tmux client emits ESC ] 52 ; c ; <base64> → WebSocket → xterm.js OSC handler
 → navigator.clipboard.writeText → otherwise textarea + execCommand('copy')
 → still blocked: a "눌러서 복사" (tap to copy) button in the status row
```

- On success the status row shows `복사됨 (N자)` (copied, N characters).
- **Tap to copy** appears when the window isn't focused or the browser demands a user gesture (plain http, iOS Safari, etc.). Tapping it copies that text.
- OSC 52 **read requests (`?`) are never answered**, so programs in the terminal can't peek at the device clipboard. Copies over 1MB are dropped with a notice.
- tmux sends OSC 52 to every client viewing the pane. Spectator mode ignores it.
- Conversely, in a non-spectator tab **programs in the terminal can overwrite the device clipboard** (as in any terminal app with OSC 52 enabled).
- tmux option `set-clipboard`: the default `external` only emits tmux's own copies and drops OSC 52 from apps. So when a web terminal attaches (except spectators), `external` is raised to `on` (`_enable_clipboard` in `terminal.py`). There is no per-session option, so it **applies to other sessions on the same tmux server** and lasts until that server exits. An explicit `off` is left alone, and `~/.tmux.conf` is never touched.
- Selecting with the mouse and pressing `Cmd+C` on desktop is built into xterm.js.

### Copy: mobile

Touch can't select text in xterm, so use `⋯` → `복사` (copy) on the key bar. It copies the selection if there is one; otherwise it opens the current screen as text. Long-press to pick a part and press `복사`, or copy everything by selecting nothing.

Limits: only the visible screen (scroll older output into view first, or use the Screen tab). Long lines may come out broken where tmux drew them as separate rows, and with split panes the neighbouring pane and the status line are mixed in.

### Paste: this device → tmux

- Desktop `Cmd/Ctrl+V` is handled by xterm.js and works over http too.
- The key bar's `붙여넣기` (paste) uses `navigator.clipboard.readText`. If that isn't possible (plain http, permission denied), a text box opens: paste there and press `터미널로 보내기` (send to terminal).
- Text is wrapped when the app enabled bracketed paste. ESC is stripped from the body so pasted text can't fake the end marker (`ESC[201~`) and run commands.
- Large input is sent in 16,000-byte parts split on character boundaries. The server waits for the pty and writes everything (`_write_all`; the pty buffer is about 1KB on macOS, and the tail of long pastes used to be lost).
- Text only. For images use the Send tab or the drive.

### What needs HTTPS

The clipboard API only exists on HTTPS or localhost.

| | HTTPS / localhost | plain http (LAN IP etc.) |
| --- | --- | --- |
| tmux → device copy | automatic (button if blocked) | automatic right after a key press, otherwise "tap to copy" |
| key bar copy | works | works (execCommand) |
| key bar paste | direct (asks permission first) | paste into the text box, then send |
| desktop `Cmd/Ctrl+V` | works | works |

To open it over HTTPS on a phone, put something like `tailscale serve` in front. Cardinal does not set that up.

## Common questions

**Why is input JSON but output binary?**
Output is high-volume and needs no interpretation, so it's sent raw. Input has two kinds of messages (keystrokes and resize), so JSON distinguishes them.

**What if a multi-byte character (e.g. Korean) gets split?**
The server doesn't decode what it reads from the pty; it forwards raw bytes. If a character is split across chunks, xterm.js's UTF-8 decoder joins it with the next chunk.

**What happens with several browsers attached at once?**
Each connection gets its own tmux client. They all show the same session, and anyone's typing goes to the same claude. With `window-size latest`, the window size follows whoever typed or resized last.

**What about spectator mode (`readonly=1`)?**
It attaches with `tmux attach -r -f ignore-size`. tmux ignores that client's input and leaves its size out of the window-size calculation. The server also drops its input messages.

**Why is there no scrollback?**
The browser only gets the "current screen" the tmux client draws. Past output lives in the tmux server's pane history. You can scroll it with tmux copy mode (`Ctrl+B [`) from the web, or pull it as text with `GET /api/sessions/<name>/screen?lines=N`. In mobile/PWA views, vertical touch dragging on the terminal automatically syncs scrolling: dispatching synthetic `WheelEvent`s (SGR/X10 wheel sequences) when mouse tracking is active, or entering tmux copy-mode (`Ctrl+B [` + `C-Up`/`C-Down`, auto-exiting with `q` at the bottom) when mouse tracking is off.

**Why not just use ttyd?**
ttyd works on the same principle (pty + WebSocket + xterm.js). Building it ourselves puts the session list, status events, auth and spectator mode in the one Cardinal server.
