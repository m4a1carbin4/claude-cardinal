// 웹 터미널: /ws/term/<이름> 웹소켓 ↔ xterm.js (원리는 docs/web-terminal.md)
//   보내기: {"t":"i","d":입력} / {"t":"r","c":cols,"r":rows}
//   받기: 바이너리 = 터미널 출력 그대로
//   모바일/PWA 감지 시: 하단 키 바인딩 메뉴(MobileKeyBar) + tmux 터치 스크롤 동기화 활성화
import { FitAddon } from '@xterm/addon-fit';
import { Terminal } from '@xterm/xterm';
import '@xterm/xterm/css/xterm.css';
import { useCallback, useEffect, useRef, useState } from 'react';
import { PASTE_MAX_BYTES, wsUrl } from '../api';
import { copyText, encodePaste, parseOsc52, readClipboard, screenText, splitByBytes } from '../clipboard';
import { usePersistedBool } from '../hooks';
import {
  type ArrowDir,
  type CopyModeInfo,
  applyTerminalModifiers,
  encodeArrowKey,
  parseTmuxCopyMode,
  useMobileEnv,
} from '../mobile';
import { MobileKeyBar } from './MobileKeyBar';
import { CopyDialog, PasteDialog } from './TerminalClipboard';

const FONT_SIZE_KEY = 'cardinal.term.fontSize';
const KEYBAR_KEY = 'cardinal.term.keybar';

function readInitialFontSize(isMobile: boolean): number {
  try {
    const raw = Number(localStorage.getItem(FONT_SIZE_KEY));
    if (Number.isFinite(raw) && raw >= 10 && raw <= 18) return Math.round(raw);
  } catch {
    // 무시
  }
  return isMobile && typeof window !== 'undefined' && window.innerWidth <= 500 ? 12 : 13;
}

export function TerminalView({ name, readonly }: { name: string; readonly: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const mobileEnv = useMobileEnv();
  const [status, setStatus] = useState<'connecting' | 'open' | 'closed'>('connecting');
  const [reason, setReason] = useState('');
  const [keybarOpen, setKeybarOpen] = usePersistedBool(KEYBAR_KEY, true);
  const [ctrl, setCtrl] = useState(false);
  const [alt, setAlt] = useState(false);
  const [termFocused, setTermFocused] = useState(false);
  const [copyMode, setCopyMode] = useState<CopyModeInfo | null>(null);
  const [notice, setNotice] = useState('');
  // 브라우저가 자동 복사를 막았을 때 "눌러서 복사" 버튼으로 다시 시도할 텍스트
  const [pendingCopy, setPendingCopy] = useState<string | null>(null);
  const [copyDialog, setCopyDialog] = useState<string | null>(null);
  const [pasteDialog, setPasteDialog] = useState(false);
  const [fontSize, setFontSize] = useState<number>(() => readInitialFontSize(mobileEnv.active));

  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const sendInputRef = useRef<(d: string) => void>(() => {});
  const ctrlRef = useRef(false);
  const altRef = useRef(false);
  const autoEnteredCopyRef = useRef(false);
  const copyPendingUntilRef = useRef(0);
  const fontSizeInitRef = useRef(fontSize);

  ctrlRef.current = ctrl;
  altRef.current = alt;

  const clearModifiers = useCallback(() => {
    ctrlRef.current = false;
    altRef.current = false;
    setCtrl(false);
    setAlt(false);
  }, []);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice((prev) => (prev === msg ? '' : prev)), 2200);
  }, []);

  const copyToDevice = useCallback(
    async (text: string): Promise<boolean> => {
      const ok = await copyText(text);
      setPendingCopy(ok ? null : text);
      if (ok) showNotice(`복사됨 (${[...text].length.toLocaleString()}자)`);
      return ok;
    },
    [showNotice],
  );

  // 터미널 글자 크기 변경 시 재연결 없이 즉시 반영
  useEffect(() => {
    const term = termRef.current;
    const fit = fitRef.current;
    if (!term || !fit) return;
    if (term.options.fontSize === fontSize) return;
    term.options.fontSize = fontSize;
    try {
      fit.fit();
    } catch {
      // 숨겨진 상태면 무시
    }
  }, [fontSize]);

  const adjustFontSize = useCallback((delta: number) => {
    setFontSize((prev) => {
      const next = Math.max(10, Math.min(18, prev + delta));
      try {
        localStorage.setItem(FONT_SIZE_KEY, String(next));
      } catch {
        // 무시
      }
      return next;
    });
  }, []);

  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const css = getComputedStyle(document.documentElement);
    const term = new Terminal({
      fontSize: fontSizeInitRef.current,
      // 한글은 터미널 칸 2개를 씀. 고정폭 폰트에 한글이 없으면 자간이 벌어져 보여서 한글 폰트를 대체로 붙임
      fontFamily: 'ui-monospace, "SF Mono", Menlo, Consolas, "D2Coding", "Nanum Gothic Coding", "Apple SD Gothic Neo", "Noto Sans Mono CJK KR", monospace',
      cursorBlink: !readonly,
      disableStdin: readonly,
      theme: { background: css.getPropertyValue('--term-bg').trim() || '#15131a' },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();
    termRef.current = term;
    fitRef.current = fit;

    setStatus('connecting');
    setCopyMode(null);
    setPendingCopy(null);
    setCopyDialog(null);
    setPasteDialog(false);
    autoEnteredCopyRef.current = false;
    copyPendingUntilRef.current = 0;

    const params: Record<string, string | number> = { cols: term.cols, rows: term.rows };
    if (readonly) params.readonly = 1;
    const ws = new WebSocket(wsUrl(`/ws/term/${encodeURIComponent(name)}`, params));
    ws.binaryType = 'arraybuffer';
    ws.onopen = () => setStatus('open');
    ws.onmessage = (e) => term.write(new Uint8Array(e.data as ArrayBuffer));
    ws.onclose = (e) => {
      setStatus('closed');
      setReason(e.reason || String(e.code));
      term.write(`\r\n\x1b[2m[연결 끊김: ${e.reason || e.code}]\x1b[0m\r\n`);
    };

    const send = (msg: object) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(msg));
    const sendInput = (d: string) => {
      if (readonly) return;
      // 큰 붙여넣기는 나눠 보냄. 서버가 한 번에 pty 에 쓰는 양을 작게 유지
      for (const part of splitByBytes(d, PASTE_MAX_BYTES)) send({ t: 'i', d: part });
    };
    sendInputRef.current = sendInput;

    const onData = term.onData((d) => {
      if (readonly) return;
      if (ctrlRef.current || altRef.current) {
        const res = applyTerminalModifiers(d, { ctrl: ctrlRef.current, alt: altRef.current });
        if (res.consumed) {
          ctrlRef.current = false;
          altRef.current = false;
          setCtrl(false);
          setAlt(false);
        }
        sendInput(res.output);
        return;
      }
      sendInput(d);
    });

    // tmux 복사(copy-mode, load-buffer -w)와 앱의 OSC 52 → 이 기기 클립보드.
    // tmux 는 붙어 있는 모든 클라이언트에 보내므로, 관전 중인 기기의 클립보드는 건드리지 않음
    const onOsc52 = term.parser.registerOscHandler(52, (data) => {
      if (readonly) return true;
      const res = parseOsc52(data);
      if (res.kind === 'copy') void copyToDevice(res.text);
      else if (res.kind === 'too-big') showNotice('너무 커서 복사하지 않음 (1MB 초과)');
      return true;
    });

    // tmux copy-mode 상단 배지 `[offset/total]` 감지 (모바일 스크롤 동기화 및 종료 버튼 표시용)
    const readCopyMode = (): CopyModeInfo | null => {
      if (term.buffer.active.type !== 'alternate') return null;
      const line = term.buffer.active.getLine(0)?.translateToString(true) ?? '';
      return parseTmuxCopyMode(line);
    };
    const onWriteParsed = term.onWriteParsed(() => {
      const info = readCopyMode();
      if (!info && performance.now() >= copyPendingUntilRef.current) {
        autoEnteredCopyRef.current = false;
      }
      setCopyMode((prev) => {
        if (!prev && !info) return prev;
        if (prev && info && prev.offset === info.offset && prev.total === info.total) return prev;
        return info;
      });
    });

    // 칸/줄 수가 실제로 바뀔 때만 서버에 알림. 바뀔 때마다 tmux 가 화면 전체를 다시 그려서 깜빡이니까
    let last = `${term.cols}x${term.rows}`;
    const onResize = term.onResize(({ cols, rows }) => {
      const key = `${cols}x${rows}`;
      if (key === last) return;
      last = key;
      send({ t: 'r', c: cols, r: rows });
    });

    // 크기 맞추기는 한 프레임에 한 번만 (연달아 오는 크기 변화를 모아서)
    let frame = 0;
    const ro = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        try {
          fit.fit();
        } catch {
          // 숨겨진 상태면 무시
        }
      });
    });
    ro.observe(el);

    // 포커스 상태 추적 (키바의 모바일 키보드 열기/닫기 버튼 표시용)
    const ta = term.textarea;
    const onFocus = () => setTermFocused(true);
    const onBlur = () => setTermFocused(false);
    ta?.addEventListener('focus', onFocus);
    ta?.addEventListener('blur', onBlur);

    // ---------- 모바일 터치 스크롤 → tmux/터미널 스크롤 이벤트 동기화 ----------
    // 1) 마우스 추적 활성 (tmux mouse on 또는 Claude/agy/codex/vim 등 TUI):
    //    합성 WheelEvent 를 term.element 에 전달 → xterm.js 가 SGR/X10 휠 시퀀스로 인코딩해 tmux 로 전송
    // 2) 일반 버퍼: term.scrollLines(dir)
    // 3) 대체 화면 + 마우스 추적 없음 (tmux mouse off 기본 상태):
    //    위로 스크롤 시 tmux copy-mode (Ctrl+B [) 자동 진입 후 C-Up/C-Down 으로 1줄씩 즉시 스크롤,
    //    바닥([0/N])까지 내려오면 q 로 자동 복귀 (tmux copy-mode -e 와 동일)
    let touchActive = false;
    let dragging = false;
    let startX = 0;
    let startY = 0;
    let lastY = 0;
    let lastX = 0;
    let lastTime = 0;
    let accPx = 0;
    let velocity = 0; // px / ms (양수 = 아래로 스크롤, 음수 = 위로 스크롤)
    let momentumRaf = 0;

    const stopMomentum = () => {
      if (momentumRaf) {
        cancelAnimationFrame(momentumRaf);
        momentumRaf = 0;
      }
    };

    const cellLineHeight = (): number => {
      const h = term.element?.clientHeight ?? el.clientHeight;
      const rows = Math.max(1, term.rows);
      return Math.max(14, Math.min(36, h / rows || 18));
    };

    // dir: -1 = 위로 스크롤(과거 출력 보기, 손가락 아래로 드래그), +1 = 아래로 스크롤(최신 출력 보기)
    // 반환값: false 면 관성 스크롤 중단 (예: copy-mode 바닥 자동 종료)
    const dispatchScrollStep = (dir: -1 | 1, clientX: number, clientY: number): boolean => {
      if (term.modes.mouseTrackingMode !== 'none') {
        term.element?.dispatchEvent(
          new WheelEvent('wheel', {
            deltaY: dir,
            deltaMode: WheelEvent.DOM_DELTA_LINE,
            clientX,
            clientY,
            bubbles: true,
            cancelable: true,
          }),
        );
        return true;
      }
      if (term.buffer.active.type === 'normal') {
        term.scrollLines(dir);
        return true;
      }
      // 대체 화면 + 마우스 추적 꺼짐 (기본 tmux attach)
      if (readonly) return false;
      const now = performance.now();
      const info = readCopyMode();
      const inCopy = Boolean(info) || now < copyPendingUntilRef.current;

      if (inCopy) {
        if (dir < 0) {
          sendInput('\x1b[1;5A'); // tmux copy-mode: C-Up → scroll-up
          return true;
        }
        if (autoEnteredCopyRef.current && info && info.offset === 0 && now >= copyPendingUntilRef.current) {
          // 자동 진입한 copy-mode 에서 맨 아래([0/N])에 도달해 더 내리면 빠져나옴
          autoEnteredCopyRef.current = false;
          copyPendingUntilRef.current = 0;
          sendInput('q');
          return false;
        }
        sendInput('\x1b[1;5B'); // tmux copy-mode: C-Down → scroll-down
        return true;
      }

      if (dir < 0) {
        // 위로 스크롤 시작 → tmux copy-mode 진입 + 즉시 1줄 위로
        autoEnteredCopyRef.current = true;
        copyPendingUntilRef.current = now + 260;
        sendInput('\x02[');
        sendInput('\x1b[1;5A');
        return true;
      }
      return false;
    };

    const drainAccumulated = (clientX: number, clientY: number): boolean => {
      const step = cellLineHeight();
      let steps = 0;
      const MAX_STEPS_PER_TICK = 12;
      while (Math.abs(accPx) >= step && steps < MAX_STEPS_PER_TICK) {
        const dir: -1 | 1 = accPx > 0 ? 1 : -1;
        accPx -= dir * step;
        steps++;
        if (!dispatchScrollStep(dir, clientX, clientY)) {
          accPx = 0;
          return false;
        }
      }
      return true;
    };

    const onTouchStart = (e: TouchEvent) => {
      stopMomentum();
      if (e.touches.length !== 1) {
        touchActive = false;
        dragging = false;
        return;
      }
      const t = e.touches[0];
      touchActive = true;
      dragging = false;
      startX = t.clientX;
      startY = t.clientY;
      lastX = t.clientX;
      lastY = t.clientY;
      lastTime = performance.now();
      accPx = 0;
      velocity = 0;
    };

    const onTouchMove = (e: TouchEvent) => {
      if (!touchActive || e.touches.length !== 1) return;
      const t = e.touches[0];
      const dx = t.clientX - startX;
      const dy = t.clientY - startY;

      if (!dragging) {
        if (Math.abs(dy) < 8 && Math.abs(dx) < 8) return;
        if (Math.abs(dy) < Math.abs(dx)) {
          // 가로 스와이프는 스크롤로 가로채지 않음
          touchActive = false;
          return;
        }
        dragging = true;
        lastY = t.clientY;
        lastX = t.clientX;
        lastTime = performance.now();
      }

      e.preventDefault();
      const now = performance.now();
      const dt = Math.max(1, now - lastTime);
      // 자연 스크롤: 손가락을 아래로(clientY 증가) → 위로 스크롤(음수 delta)
      const delta = lastY - t.clientY;
      accPx += delta;
      velocity = velocity * 0.4 + (delta / dt) * 0.6;
      lastY = t.clientY;
      lastX = t.clientX;
      lastTime = now;

      drainAccumulated(t.clientX, t.clientY);
    };

    const onTouchEnd = () => {
      const wasDragging = dragging;
      touchActive = false;
      dragging = false;
      if (!wasDragging) return;

      // 손을 뗀 직후 마지막 움직임이 오래전이면 관성 생략
      if (performance.now() - lastTime > 90 || Math.abs(velocity) < 0.25) return;

      let v = Math.max(-2.6, Math.min(2.6, velocity)); // px/ms 상한
      let prevTs = performance.now();
      const tick = (ts: number) => {
        const dt = Math.min(32, Math.max(1, ts - prevTs));
        prevTs = ts;
        accPx += v * dt;
        const keepGoing = drainAccumulated(lastX, lastY);
        v *= Math.pow(0.91, dt / 16);
        if (keepGoing && Math.abs(v) >= 0.06) {
          momentumRaf = requestAnimationFrame(tick);
        } else {
          momentumRaf = 0;
        }
      };
      momentumRaf = requestAnimationFrame(tick);
    };

    el.addEventListener('touchstart', onTouchStart, { passive: true });
    el.addEventListener('touchmove', onTouchMove, { passive: false });
    el.addEventListener('touchend', onTouchEnd, { passive: true });
    el.addEventListener('touchcancel', onTouchEnd, { passive: true });

    // 데스크톱에서는 열자마자 바로 타이핑 가능하도록 포커스.
    // 모바일에서는 탭하거나 ⌨ 버튼을 누를 때 가상 키보드가 올라오게 자동 포커스를 생략.
    if (!readonly && !mobileEnv.active) term.focus();

    return () => {
      stopMomentum();
      el.removeEventListener('touchstart', onTouchStart);
      el.removeEventListener('touchmove', onTouchMove);
      el.removeEventListener('touchend', onTouchEnd);
      el.removeEventListener('touchcancel', onTouchEnd);
      ta?.removeEventListener('focus', onFocus);
      ta?.removeEventListener('blur', onBlur);
      cancelAnimationFrame(frame);
      ro.disconnect();
      onData.dispose();
      onOsc52.dispose();
      onWriteParsed.dispose();
      onResize.dispose();
      ws.close();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
      sendInputRef.current = () => {};
    };
  }, [name, readonly, copyToDevice, showNotice]);

  const handleKeySend = useCallback(
    (data: string) => {
      if (readonly) return;
      if (ctrlRef.current || altRef.current) {
        if (data === '\t' && altRef.current) {
          sendInputRef.current('\x1b\t');
          clearModifiers();
          return;
        }
        const res = applyTerminalModifiers(data, { ctrl: ctrlRef.current, alt: altRef.current });
        clearModifiers();
        sendInputRef.current(res.output);
        return;
      }
      sendInputRef.current(data);
    },
    [readonly, clearModifiers],
  );

  const handleArrow = useCallback(
    (dir: ArrowDir) => {
      if (readonly) return;
      const appCursor = termRef.current?.modes.applicationCursorKeysMode ?? false;
      const seq = encodeArrowKey(dir, { ctrl: ctrlRef.current, alt: altRef.current, appCursor });
      if (ctrlRef.current || altRef.current) clearModifiers();
      sendInputRef.current(seq);
    },
    [readonly, clearModifiers],
  );

  const pasteToTerminal = useCallback((text: string) => {
    sendInputRef.current(encodePaste(text, termRef.current?.modes.bracketedPasteMode ?? false));
  }, []);

  const handlePaste = useCallback(async () => {
    if (readonly) return;
    const text = await readClipboard();
    if (text === null) setPasteDialog(true);
    else if (text) pasteToTerminal(text);
    else showNotice('클립보드에 텍스트가 없음');
  }, [readonly, pasteToTerminal, showNotice]);

  // 선택 영역이 있으면 바로 복사, 없으면 지금 화면(스크롤 모드면 스크롤된 화면)을 창에 띄워 고르게 함
  const handleCopy = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    const selected = term.getSelection();
    if (selected) {
      void copyToDevice(selected);
      return;
    }
    const text = screenText(term.buffer.active, term.rows);
    if (text) setCopyDialog(text);
    else showNotice('복사할 텍스트가 없음');
  }, [copyToDevice, showNotice]);

  const handleToggleKeyboard = useCallback(() => {
    const term = termRef.current;
    if (!term) return;
    if (document.activeElement === term.textarea) {
      term.blur();
    } else {
      term.focus();
    }
  }, []);

  const handleToggleCopyMode = useCallback(() => {
    if (readonly) return;
    if (copyMode) {
      autoEnteredCopyRef.current = false;
      copyPendingUntilRef.current = 0;
      sendInputRef.current('q');
    } else {
      autoEnteredCopyRef.current = false;
      copyPendingUntilRef.current = performance.now() + 260;
      sendInputRef.current('\x02[');
    }
  }, [readonly, copyMode]);

  const showMobileUi = mobileEnv.active;

  return (
    <div className={`term-wrap${showMobileUi ? ' mobile-term' : ''}`}>
      <div className="term-status">
        <span className={`dot ${status === 'open' ? 'ok' : status === 'connecting' ? 'info' : 'muted'}`} />
        <span>
          {status === 'open' ? (readonly ? '관전 중 (입력 안 됨)' : '연결됨') : status === 'connecting' ? '연결 중…' : `끊김 (${reason})`}
        </span>
        {notice && <span className="term-notice">{notice}</span>}
        {pendingCopy !== null && (
          <button
            type="button"
            tabIndex={-1}
            className="term-tool-btn active"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void copyToDevice(pendingCopy).then((ok) => !ok && showNotice('복사 실패'))}
            title="브라우저가 자동 복사를 막음. 누르면 이 기기 클립보드에 복사"
          >
            눌러서 복사
          </button>
        )}
        <span className="spacer" />
        {showMobileUi && !readonly && status === 'open' && (
          <div className="term-mobile-tools">
            {copyMode ? (
              <button
                type="button"
                tabIndex={-1}
                className="term-tool-btn active"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleToggleCopyMode}
                title="tmux 스크롤 모드 종료 (q)"
              >
                스크롤 [{copyMode.offset}/{copyMode.total}] ✕
              </button>
            ) : (
              <button
                type="button"
                tabIndex={-1}
                className="term-tool-btn"
                onMouseDown={(e) => e.preventDefault()}
                onClick={handleToggleCopyMode}
                title="tmux 스크롤 모드 진입 (Ctrl+B [)"
              >
                스크롤
              </button>
            )}
            <button
              type="button"
              tabIndex={-1}
              className={`term-tool-btn ${keybarOpen ? 'active' : ''}`}
              aria-pressed={keybarOpen}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setKeybarOpen((v) => !v)}
              title={keybarOpen ? '하단 키 바인딩 메뉴 숨기기' : '하단 키 바인딩 메뉴 보이기'}
            >
              키바
            </button>
          </div>
        )}
      </div>
      <div className="term" ref={box} />
      {showMobileUi && !readonly && keybarOpen && (
        <MobileKeyBar
          onSend={handleKeySend}
          onArrow={handleArrow}
          ctrl={ctrl}
          alt={alt}
          onToggleCtrl={() => setCtrl((v) => !v)}
          onToggleAlt={() => setAlt((v) => !v)}
          onCopy={handleCopy}
          onPaste={handlePaste}
          onToggleKeyboard={handleToggleKeyboard}
          keyboardFocused={termFocused}
          copyMode={copyMode}
          onToggleCopyMode={handleToggleCopyMode}
          fontSize={fontSize}
          onFontSize={adjustFontSize}
          disabled={status !== 'open'}
        />
      )}
      {copyDialog !== null && (
        <CopyDialog
          text={copyDialog}
          onCopy={(text) => {
            setCopyDialog(null);
            void copyToDevice(text);
          }}
          onClose={() => setCopyDialog(null)}
        />
      )}
      {pasteDialog && (
        <PasteDialog
          onSend={(text) => {
            setPasteDialog(false);
            pasteToTerminal(text);
          }}
          onClose={() => setPasteDialog(false)}
        />
      )}
    </div>
  );
}
