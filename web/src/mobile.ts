// 모바일 브라우저 / PWA 설치 환경 감지, 가상 키보드(VisualViewport) 동기화,
// 터미널 조합키(Ctrl/Alt)·방향키 인코딩, tmux copy-mode 표시 파싱.
import { useEffect, useState } from 'react';

const PWA_QUERIES = [
  '(display-mode: standalone)',
  '(display-mode: fullscreen)',
  '(display-mode: minimal-ui)',
] as const;

const MOBILE_UA_RE = /Android|iPhone|iPad|iPod|Mobile|webOS|BlackBerry|IEMobile|Opera Mini/i;

export interface MobileEnv {
  isPwa: boolean;
  isMobile: boolean;
  active: boolean;
}

export function detectPwaDisplayMode(): boolean {
  if (typeof window === 'undefined') return false;
  const nav = navigator as Navigator & { standalone?: boolean };
  if (nav.standalone === true) return true;
  if (typeof window.matchMedia !== 'function') return false;
  return PWA_QUERIES.some((q) => window.matchMedia(q).matches);
}

export function detectMobileBrowser(): boolean {
  if (typeof window === 'undefined') return false;
  if (typeof window.matchMedia === 'function') {
    if (window.matchMedia('(pointer: coarse)').matches) return true;
    if (window.matchMedia('(hover: none)').matches && (navigator.maxTouchPoints ?? 0) > 0) return true;
  }
  const ua = navigator.userAgent ?? '';
  if (MOBILE_UA_RE.test(ua)) return true;
  // iPadOS Safari 는 데스크톱 모드로 Macintosh/MacIntel 을 보고하지만 멀티터치가 있음
  if (navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1) return true;
  return false;
}

function readMobileEnv(): MobileEnv {
  const isPwa = detectPwaDisplayMode();
  const isMobile = detectMobileBrowser();
  return { isPwa, isMobile, active: isPwa || isMobile };
}

// PWA 설치(standalone/fullscreen/minimal-ui, iOS 홈 화면) 또는 모바일/터치 브라우저 감지
export function useMobileEnv(): MobileEnv {
  const [env, setEnv] = useState<MobileEnv>(readMobileEnv);

  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const queries = [...PWA_QUERIES, '(pointer: coarse)', '(hover: none)'];
    const mqs = queries.map((q) => window.matchMedia(q));
    const update = () => {
      const next = readMobileEnv();
      setEnv((prev) =>
        prev.isPwa === next.isPwa && prev.isMobile === next.isMobile && prev.active === next.active ? prev : next,
      );
    };
    update();
    for (const mq of mqs) mq.addEventListener('change', update);
    return () => {
      for (const mq of mqs) mq.removeEventListener('change', update);
    };
  }, []);

  return env;
}

// 모바일 가상 키보드가 열릴 때 visualViewport 높이와 offsetTop 을 CSS 변수(--vv-height, --vv-top)로 동기화.
// Android Chrome(interactive-widget=resizes-content)과 iOS Safari/PWA(visualViewport 만 축소) 모두 대응.
export function useVisualViewportSync(enabled: boolean): boolean {
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    const root = document.documentElement;
    if (!enabled) {
      root.classList.remove('mobile-env', 'kb-open');
      root.style.removeProperty('--vv-height');
      root.style.removeProperty('--vv-top');
      setKeyboardOpen(false);
      return;
    }

    root.classList.add('mobile-env');
    const vv = window.visualViewport;
    let baselineHeight = Math.max(window.innerHeight, vv?.height ?? 0);

    const sync = () => {
      const innerH = window.innerHeight;
      const height = vv ? vv.height : innerH;
      const top = vv ? Math.max(0, vv.offsetTop) : 0;

      // 가로/세로 회전 등으로 기본 높이가 커지면 갱신
      if (height > baselineHeight || Math.abs(innerH - height) < 40 && height > baselineHeight * 0.85) {
        baselineHeight = Math.max(innerH, height);
      }

      // iOS: innerHeight 는 유지되고 vv.height 만 줄어듦.
      // Android resizes-content: innerHeight 와 vv.height 가 함께 baseline 대비 크게 줄어듦.
      const inset = Math.max(innerH - height - top, baselineHeight - height);
      const kb = inset > 110;

      root.style.setProperty('--vv-height', `${Math.round(height)}px`);
      root.style.setProperty('--vv-top', `${Math.round(top)}px`);
      root.classList.toggle('kb-open', kb);
      setKeyboardOpen(kb);
    };

    const onOrient = () => {
      baselineHeight = Math.max(window.innerHeight, vv?.height ?? 0);
      sync();
    };

    sync();
    vv?.addEventListener('resize', sync);
    vv?.addEventListener('scroll', sync);
    window.addEventListener('resize', sync);
    window.addEventListener('orientationchange', onOrient);

    return () => {
      vv?.removeEventListener('resize', sync);
      vv?.removeEventListener('scroll', sync);
      window.removeEventListener('resize', sync);
      window.removeEventListener('orientationchange', onOrient);
      root.classList.remove('mobile-env', 'kb-open');
      root.style.removeProperty('--vv-height');
      root.style.removeProperty('--vv-top');
    };
  }, [enabled]);

  return keyboardOpen;
}

// ---------- 터미널 키바 / 조합키 / tmux copy-mode 유틸 ----------

export interface Modifiers {
  ctrl: boolean;
  alt: boolean;
}

// 모바일 소프트 키보드 입력(xterm onData)에 무장된 Ctrl / Alt 조합키 적용.
// 멀티바이트 제어 시퀀스(터미널 응답 등)나 한글 등 비-ASCII 는 건드리지 않음.
export function applyTerminalModifiers(data: string, mods: Modifiers): { output: string; consumed: boolean } {
  if (!mods.ctrl && !mods.alt) return { output: data, consumed: false };
  if (data.length !== 1) return { output: data, consumed: false };
  const code = data.charCodeAt(0);
  if (code < 0x20 || code > 0x7e) return { output: data, consumed: false };

  let out = data;
  if (mods.ctrl) {
    if ((code >= 0x61 && code <= 0x7a) || (code >= 0x41 && code <= 0x5a)) {
      out = String.fromCharCode(code & 0x1f);
    } else if (data === ' ' || data === '@') {
      out = '\x00';
    } else if (data === '[') {
      out = '\x1b';
    } else if (data === '\\') {
      out = '\x1c';
    } else if (data === ']') {
      out = '\x1d';
    } else if (data === '^' || data === '6') {
      out = '\x1e';
    } else if (data === '_' || data === '-') {
      out = '\x1f';
    } else if (data === '?') {
      out = '\x7f';
    } else {
      // Ctrl 매핑이 없는 일반 기호는 Alt 만 있으면 Alt 적용, Ctrl 단독이면 그대로 통과
      if (!mods.alt) return { output: data, consumed: false };
    }
  }
  if (mods.alt) {
    out = `\x1b${out}`;
  }
  return { output: out, consumed: true };
}

export type ArrowDir = 'up' | 'down' | 'left' | 'right';
const ARROW_CODE: Record<ArrowDir, string> = { up: 'A', down: 'B', right: 'C', left: 'D' };

// 방향키 인코딩: Ctrl/Alt 조합 시 xterm CSI 1;<mod><dir>, 단독 시 applicationCursorKeysMode 반영
export function encodeArrowKey(dir: ArrowDir, opts: { ctrl: boolean; alt: boolean; appCursor: boolean }): string {
  const code = ARROW_CODE[dir];
  if (opts.ctrl || opts.alt) {
    const mod = 1 + (opts.alt ? 2 : 0) + (opts.ctrl ? 4 : 0);
    return `\x1b[1;${mod}${code}`;
  }
  return `${opts.appCursor ? '\x1bO' : '\x1b['}${code}`;
}

export interface CopyModeInfo {
  offset: number;
  total: number;
}

const COPY_MODE_RE = /\[(\d+)\/(\d+)\]\s*$/;

// tmux copy-mode 의 오른쪽 상단 표시 `[offset/total]` 파싱
export function parseTmuxCopyMode(topLine: string): CopyModeInfo | null {
  const m = COPY_MODE_RE.exec(topLine);
  if (!m) return null;
  return { offset: Number(m[1]), total: Number(m[2]) };
}
