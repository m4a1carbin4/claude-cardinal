// 카디널 콘솔(/console)을 스테이지 위에 전체 화면으로 덮어 보여 준다. 페이지를 옮기지 않으므로 /ws/stage·음성 재생·
// 음성 인식 워커·마이크가 그대로 이어진다. iframe 은 처음 열 때 한 번만 만들고, 닫으면 숨기기만 한다.
import { OVERLAY_CLOSE } from '../embed';

const KEYBOARD_MIN = 110; // 이만큼 넘게 줄면 화면 키보드로 봄 (mobile.ts 와 같은 값)
const srcOf = (session: string | null) => `/console?embed=1${session ? `#s=${encodeURIComponent(session)}` : ''}`;

interface OverlayState {
  console?: { session: string | null };
}
const marked = () => (history.state as OverlayState | null)?.console;

export function mountConsole(root: HTMLElement, onClose?: () => void) {
  const vv = window.visualViewport;
  let frame: HTMLIFrameElement | null = null;
  let session: string | null = null; // iframe 에 마지막으로 열라고 한 세션
  let shown = false;
  let leaving = false; // 닫으려고 history.back() 을 부르고 popstate 를 기다리는 중
  let restore: Element | null = null;

  // iOS 는 키보드가 떠도 창 높이가 그대로라, 보이는 영역(visualViewport)에 직접 맞춘다. 확대 중이면 화면 전체로.
  function fit() {
    if (!shown) return;
    const zoomed = !vv || vv.scale !== 1;
    root.style.width = '';
    root.style.top = zoomed ? '' : `${Math.max(0, vv.offsetTop)}px`;
    root.style.height = zoomed ? '' : `${vv.height}px`;
    root.classList.toggle('kb', !zoomed && window.innerHeight - vv.height > KEYBOARD_MIN);
  }
  vv?.addEventListener('resize', fit);
  vv?.addEventListener('scroll', fit);
  window.addEventListener('resize', fit);

  // 해시만 바꾸면 콘솔이 다시 불러오지 않고 그 세션으로 옮겨 감. replace 라 뒤로 가기 기록도 안 늘어남
  function load(next: string | null) {
    if (!frame) {
      frame = document.createElement('iframe');
      frame.title = '카디널 콘솔';
      frame.allow = 'microphone; autoplay; clipboard-read; clipboard-write; fullscreen';
      frame.src = srcOf(next);
      root.append(frame);
    } else if (next) frame.contentWindow?.location.replace(srcOf(next));
    session = next;
  }

  function show() {
    if (!shown) {
      shown = true;
      restore = document.activeElement;
      for (const el of document.body.children) if (el !== root) (el as HTMLElement).inert = true;
      root.classList.add('open');
      root.inert = false;
    }
    fit();
    frame?.focus();
  }

  function hide() {
    if (!shown) return;
    shown = false;
    // 숨은 동안 크기를 묶어 둔다. 스테이지에서 키보드를 여닫을 때마다 안 보이는 터미널이 tmux 크기를 바꾸지 않게
    const { width, height } = root.getBoundingClientRect();
    root.style.width = `${width}px`;
    root.style.height = `${height}px`;
    root.classList.remove('open');
    // 초점이 숨은 터미널에 남으면 친 글자가 그 세션으로 들어간다
    frame?.blur();
    root.inert = true;
    for (const el of document.body.children) if (el !== root) (el as HTMLElement).inert = false;
    if (restore instanceof HTMLElement && restore.tagName !== 'TEXTAREA') restore.focus({ preventScroll: true });
  }

  function open(next: string | null) {
    const state = { ...history.state, console: { session: next } };
    if (marked()) history.replaceState(state, '');
    else history.pushState(state, '');
    load(next);
    show();
  }

  function close() {
    if (!shown) return;
    hide();
    if (!marked() || leaving) return;
    leaving = true;
    history.back(); // 열 때 쌓은 기록을 지움 → popstate
  }

  window.addEventListener('popstate', () => {
    const wasLeaving = leaving;
    leaving = false;
    const state = marked();
    if (state) {
      // 앞으로 가기
      if (!frame) load(state.session);
      show();
    } else if (wasLeaving && shown) {
      // 닫자마자 다시 연 경우: 방금 지워진 기록을 다시 쌓음
      history.pushState({ ...history.state, console: { session } }, '');
    } else {
      hide();
      onClose?.();
    }
  });
  window.addEventListener('message', (e) => {
    if (e.origin === location.origin && frame && e.source === frame.contentWindow && e.data?.type === OVERLAY_CLOSE) close();
  });
  root.querySelector('button')!.addEventListener('click', close);
  // 닫기 버튼에 초점이 있을 때 스테이지 단축키(H·D·M·Space)가 뒤에서 눌리지 않게
  root.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Escape') close();
  });

  // 연 채로 새로고침하면 다시 연다
  const kept = marked();
  if (kept) {
    load(kept.session);
    show();
  }
  return { open, close };
}
