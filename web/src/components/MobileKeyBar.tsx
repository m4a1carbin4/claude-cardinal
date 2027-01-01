// 모바일 브라우저 / PWA 용 터미널 하단 키 바인딩 메뉴 (가상 키보드 바로 위).
// 일반 모바일 키보드에 없는 Esc, Tab, Shift+Tab, Ctrl/Alt 조합키, 방향키, tmux 단축키, 기호를 제공.
// 버튼 탭 시 mousedown 기본 동작을 막아 xterm 포커스(모바일 키보드)가 닫히지 않도록 유지.
import { useEffect, useRef, useState } from 'react';
import type { ArrowDir, CopyModeInfo } from '../mobile';

interface KeyDef {
  label: string;
  data: string;
  title: string;
  repeat?: boolean;
  cls?: string;
}

const EXTRA_CTRL_KEYS: KeyDef[] = [
  { label: '^D', data: '\x04', title: 'Ctrl+D (EOF / 종료)' },
  { label: '^Z', data: '\x1a', title: 'Ctrl+Z (일시 정지)' },
  { label: '^L', data: '\x0c', title: 'Ctrl+L (화면 정리)' },
  { label: '^R', data: '\x12', title: 'Ctrl+R (히스토리 검색)' },
  { label: '^O', data: '\x0f', title: 'Ctrl+O (기록 펼치기)' },
  { label: '^U', data: '\x15', title: 'Ctrl+U (줄 앞 삭제)' },
  { label: '^W', data: '\x17', title: 'Ctrl+W (단어 삭제)' },
  { label: '^A', data: '\x01', title: 'Ctrl+A (줄 처음)' },
  { label: '^E', data: '\x05', title: 'Ctrl+E (줄 끝)' },
];

const EXTRA_NAV_KEYS: KeyDef[] = [
  { label: 'Home', data: '\x1b[H', title: 'Home' },
  { label: 'End', data: '\x1b[F', title: 'End' },
  { label: 'PgUp', data: '\x1b[5~', title: 'Page Up (길게 눌러 반복)', repeat: true },
  { label: 'PgDn', data: '\x1b[6~', title: 'Page Down (길게 눌러 반복)', repeat: true },
  { label: '^B', data: '\x02', title: 'Ctrl+B (tmux 접두키)' },
];

const EXTRA_SYMBOLS: KeyDef[] = [
  { label: '/', data: '/', title: '슬래시 (명령어)' },
  { label: '-', data: '-', title: '하이픈 / 옵션' },
  { label: '|', data: '|', title: '파이프' },
  { label: '~', data: '~', title: '물결표 (홈 경로)' },
  { label: '`', data: '`', title: '백틱' },
  { label: '\\', data: '\\', title: '역슬래시' },
  { label: '[', data: '[', title: '여는 대괄호' },
  { label: ']', data: ']', title: '닫는 대괄호' },
  { label: '{', data: '{', title: '여는 중괄호' },
  { label: '}', data: '}', title: '닫는 중괄호' },
];

export interface MobileKeyBarProps {
  onSend: (data: string) => void;
  onArrow: (dir: ArrowDir) => void;
  ctrl: boolean;
  alt: boolean;
  onToggleCtrl: () => void;
  onToggleAlt: () => void;
  onCopy: () => void;
  onPaste: () => void;
  onToggleKeyboard: () => void;
  keyboardFocused: boolean;
  copyMode: CopyModeInfo | null;
  onToggleCopyMode: () => void;
  fontSize: number;
  onFontSize: (delta: number) => void;
  disabled?: boolean;
}

// 길게 누르면 반복 입력되는 버튼 (방향키, PgUp/PgDn). 가로 스크롤 스와이프와 충돌하지 않도록 8px 이상 움직이면 취소.
function RepeatButton({
  label,
  title,
  className,
  disabled,
  onTrigger,
}: {
  label: string;
  title: string;
  className?: string;
  disabled?: boolean;
  onTrigger: () => void;
}) {
  const triggerRef = useRef(onTrigger);
  triggerRef.current = onTrigger;
  const state = useRef<{
    timer: ReturnType<typeof setTimeout> | null;
    interval: ReturnType<typeof setInterval> | null;
    repeated: boolean;
    x: number;
    y: number;
  }>({ timer: null, interval: null, repeated: false, x: 0, y: 0 });

  const stop = () => {
    if (state.current.timer) {
      clearTimeout(state.current.timer);
      state.current.timer = null;
    }
    if (state.current.interval) {
      clearInterval(state.current.interval);
      state.current.interval = null;
    }
  };

  useEffect(() => stop, []);

  return (
    <button
      type="button"
      tabIndex={-1}
      className={className}
      title={title}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onPointerDown={(e) => {
        if (disabled) return;
        stop();
        state.current.repeated = false;
        state.current.x = e.clientX;
        state.current.y = e.clientY;
        state.current.timer = setTimeout(() => {
          state.current.repeated = true;
          triggerRef.current();
          state.current.interval = setInterval(() => triggerRef.current(), 75);
        }, 380);
      }}
      onPointerMove={(e) => {
        if (!state.current.timer && !state.current.interval) return;
        if (Math.abs(e.clientX - state.current.x) > 8 || Math.abs(e.clientY - state.current.y) > 8) {
          stop();
        }
      }}
      onPointerUp={stop}
      onPointerCancel={stop}
      onPointerLeave={stop}
      onClick={() => {
        if (disabled) return;
        if (state.current.repeated) {
          state.current.repeated = false;
          return;
        }
        triggerRef.current();
      }}
    >
      {label}
    </button>
  );
}

export function MobileKeyBar({
  onSend,
  onArrow,
  ctrl,
  alt,
  onToggleCtrl,
  onToggleAlt,
  onCopy,
  onPaste,
  onToggleKeyboard,
  keyboardFocused,
  copyMode,
  onToggleCopyMode,
  fontSize,
  onFontSize,
  disabled,
}: MobileKeyBarProps) {
  const [expanded, setExpanded] = useState(false);

  const keepFocus = (e: React.MouseEvent) => e.preventDefault();

  return (
    <div className="term-keybar" role="toolbar" aria-label="모바일 터미널 키 바인딩 메뉴">
      {expanded && (
        <div className="kb-drawer">
          <div className="kb-row">
            {EXTRA_CTRL_KEYS.map((k) => (
              <button
                key={k.label}
                type="button"
                tabIndex={-1}
                className="kb-btn"
                title={k.title}
                disabled={disabled}
                onMouseDown={keepFocus}
                onClick={() => onSend(k.data)}
              >
                {k.label}
              </button>
            ))}
            <span className="kb-sep" aria-hidden="true" />
            {EXTRA_NAV_KEYS.map((k) =>
              k.repeat ? (
                <RepeatButton
                  key={k.label}
                  label={k.label}
                  title={k.title}
                  className="kb-btn"
                  disabled={disabled}
                  onTrigger={() => onSend(k.data)}
                />
              ) : (
                <button
                  key={k.label}
                  type="button"
                  tabIndex={-1}
                  className="kb-btn"
                  title={k.title}
                  disabled={disabled}
                  onMouseDown={keepFocus}
                  onClick={() => onSend(k.data)}
                >
                  {k.label}
                </button>
              ),
            )}
            <button
              type="button"
              tabIndex={-1}
              className={`kb-btn ${copyMode ? 'on' : ''}`}
              aria-pressed={Boolean(copyMode)}
              title={copyMode ? 'tmux 스크롤 모드 종료 (q)' : 'tmux 스크롤 모드 진입 (Ctrl+B [)'}
              disabled={disabled}
              onMouseDown={keepFocus}
              onClick={onToggleCopyMode}
            >
              {copyMode ? '스크롤 종료' : 'tmux 스크롤'}
            </button>
          </div>
          <div className="kb-row">
            {EXTRA_SYMBOLS.map((k) => (
              <button
                key={k.label}
                type="button"
                tabIndex={-1}
                className="kb-btn sym"
                title={k.title}
                disabled={disabled}
                onMouseDown={keepFocus}
                onClick={() => onSend(k.data)}
              >
                {k.label}
              </button>
            ))}
            <span className="kb-sep" aria-hidden="true" />
            <button
              type="button"
              tabIndex={-1}
              className="kb-btn"
              title="복사 (선택 영역, 없으면 화면 텍스트에서 고르기)"
              disabled={disabled}
              onMouseDown={keepFocus}
              onClick={onCopy}
            >
              복사
            </button>
            <button
              type="button"
              tabIndex={-1}
              className="kb-btn"
              title="클립보드 붙여넣기"
              disabled={disabled}
              onMouseDown={keepFocus}
              onClick={onPaste}
            >
              붙여넣기
            </button>
            <button
              type="button"
              tabIndex={-1}
              className="kb-btn"
              title="글자 작게"
              disabled={fontSize <= 10}
              onMouseDown={keepFocus}
              onClick={() => onFontSize(-1)}
            >
              A-
            </button>
            <span className="kb-size" title="터미널 글자 크기">
              {fontSize}
            </span>
            <button
              type="button"
              tabIndex={-1}
              className="kb-btn"
              title="글자 크게"
              disabled={fontSize >= 18}
              onMouseDown={keepFocus}
              onClick={() => onFontSize(1)}
            >
              A+
            </button>
          </div>
        </div>
      )}

      <div className="kb-primary-wrap">
        <div className="kb-row primary">
          <button
            type="button"
            tabIndex={-1}
            className="kb-btn accent"
            title="Esc (작업 중단 / 모드 종료)"
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => onSend('\x1b')}
          >
            Esc
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="kb-btn"
            title="Tab (자동 완성)"
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => onSend('\t')}
          >
            Tab
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`kb-btn mod ${ctrl ? 'on' : ''}`}
            aria-pressed={ctrl}
            title="Ctrl 조합키 (누른 뒤 키보드나 키바에서 키 입력)"
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={onToggleCtrl}
          >
            Ctrl
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`kb-btn mod ${alt ? 'on' : ''}`}
            aria-pressed={alt}
            title="Alt 조합키 (누른 뒤 키보드나 키바에서 키 입력)"
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={onToggleAlt}
          >
            Alt
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="kb-btn danger"
            title="Ctrl+C (입력 지우기 / 중단)"
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => onSend('\x03')}
          >
            ^C
          </button>
          <RepeatButton label="↑" title="위 (길게 눌러 반복)" className="kb-btn arrow" disabled={disabled} onTrigger={() => onArrow('up')} />
          <RepeatButton label="↓" title="아래 (길게 눌러 반복)" className="kb-btn arrow" disabled={disabled} onTrigger={() => onArrow('down')} />
          <RepeatButton label="←" title="왼쪽 (길게 눌러 반복)" className="kb-btn arrow" disabled={disabled} onTrigger={() => onArrow('left')} />
          <RepeatButton label="→" title="오른쪽 (길게 눌러 반복)" className="kb-btn arrow" disabled={disabled} onTrigger={() => onArrow('right')} />
          <button
            type="button"
            tabIndex={-1}
            className="kb-btn"
            title="Shift+Tab (모드 전환)"
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => onSend('\x1b[Z')}
          >
            S-Tab
          </button>
          <button
            type="button"
            tabIndex={-1}
            className="kb-btn"
            title="Enter"
            disabled={disabled}
            onMouseDown={keepFocus}
            onClick={() => onSend('\r')}
          >
            ↵
          </button>
        </div>
        <div className="kb-pinned">
          <button
            type="button"
            tabIndex={-1}
            className={`kb-btn ${expanded ? 'on' : ''}`}
            aria-expanded={expanded}
            title={expanded ? '추가 키 접기' : '추가 단축키·tmux·기호 펼치기'}
            onMouseDown={keepFocus}
            onClick={() => setExpanded((v) => !v)}
          >
            ⋯
          </button>
          <button
            type="button"
            tabIndex={-1}
            className={`kb-btn ${keyboardFocused ? 'on' : ''}`}
            aria-pressed={keyboardFocused}
            title={keyboardFocused ? '모바일 키보드 닫기' : '모바일 키보드 열기'}
            onMouseDown={keepFocus}
            onClick={onToggleKeyboard}
          >
            ⌨
          </button>
        </div>
      </div>
    </div>
  );
}
