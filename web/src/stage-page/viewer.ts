// 파일 미리보기 창: 대화 첨부와 드라이브 파일을 새 탭 대신 스테이지 위에 띄운다. 페이지를 떠나지 않으므로
// /ws/stage·음성 재생·계속 듣기가 이어진다. 뒤로 가기로도 닫히게 콘솔 오버레이(console.ts)처럼 기록을 하나 쌓는다.
import { fmtSize } from '../format';
import { setModal } from './modal';

export interface ViewFile {
  name: string;
  url: string;
  download: string; // 받기 주소
  size?: number | null;
  /** 드라이브 경로. 보는 중에 내용이 바뀌면 updateViewer 로 새로 그린다 */
  path?: string;
}

export type Kind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'none';

const TEXT_BYTES = 2 * 1024 * 1024;
const TEXT_SHOWN = 200_000; // 화면에 그리는 글자 수
const RELEASE_MS = 500; // 탐색 막대를 끌거나 잠깐 멈춘 사이 마이크·답변 음성이 끼어들지 않게
const SWIPE_PX = 50;

const KINDS: [Kind, RegExp][] = [
  ['image', /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg|heic|heif|tiff?)$/i],
  ['video', /\.(mp4|m4v|webm|mov|mkv|ogv)$/i],
  ['audio', /\.(mp3|m4a|aac|wav|ogg|oga|opus|flac|weba)$/i],
  ['pdf', /\.pdf$/i],
];

export function kindOf(name: string, size?: number | null): Kind {
  const kind = KINDS.find(([, re]) => re.test(name))?.[0];
  // PDF 를 못 그리는 브라우저(안드로이드)는 미리보기를 여는 순간 파일을 받아 버림
  if (kind === 'pdf' && navigator.pdfViewerEnabled === false) return 'none';
  // 나머지는 글로 읽어 보고, UTF-8 이 아니면 정보만 보여 줌
  return kind ?? ((size ?? 0) <= TEXT_BYTES ? 'text' : 'none');
}

async function readText(url: string, signal: AbortSignal): Promise<string | null> {
  const res = await fetch(url, { signal });
  if (!res.ok) throw new Error(res.status === 404 ? '파일이 없음 (지우거나 옮김)' : `HTTP ${res.status}`);
  if (Number(res.headers.get('content-length') ?? 0) > TEXT_BYTES) {
    void res.body?.cancel();
    return null;
  }
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(await res.arrayBuffer());
    return text.includes('\0') ? null : text;
  } catch (e) {
    if (signal.aborted) throw e;
    return null;
  }
}

/** 새 탭·새 창으로 여는 클릭이 아닌 보통 클릭 */
export const plainClick = (e: { button: number; ctrlKey: boolean; metaKey: boolean; shiftKey: boolean; altKey: boolean }) =>
  e.button === 0 && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey;

/**
 * 영상·음성 소리가 나기 시작하면 true, 멈추면 false. 음소거면 소리로 치지 않는다.
 * true 에서 Promise 를 돌려주면 그동안 재생을 미룬다 (마이크를 닫고 미디어 출력으로 바꾸는 동안).
 */
export type SoundHook = (on: boolean) => Promise<void> | undefined;

interface ViewState {
  files: ViewFile[];
  index: number;
}
const marked = () => (history.state as { viewer?: ViewState } | null)?.viewer;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text = ''): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function button(className: string, text: string, label: string) {
  const b = el('button', className, text);
  b.type = 'button';
  b.title = label;
  b.setAttribute('aria-label', label);
  return b;
}

function createViewer(root: HTMLElement, sound: SoundHook) {
  const name = el('span', 'vw-name');
  const count = el('span', 'vw-count');
  const zoom = button('vw-btn', '', '');
  const tab = el('a', 'vw-btn', '↗');
  const save = el('a', 'vw-btn', '⬇');
  const quit = button('vw-btn', '✕', '미리보기 닫기');
  const body = el('div', 'vw-body');
  const prev = button('vw-nav prev', '‹', '이전 그림');
  const next = button('vw-nav next', '›', '다음 그림');
  const bar = el('div', 'vw-bar');
  tab.target = '_blank';
  tab.rel = 'noreferrer';
  tab.title = '새 탭으로 열기';
  save.title = '받기';
  for (const a of [tab, save]) a.setAttribute('aria-label', a.title);
  bar.append(name, count, zoom, tab, save, quit);
  root.append(bar, body, prev, next);

  let files: ViewFile[] = [];
  let index = 0;
  let shown = false;
  let leaving = false; // 닫으려고 history.back() 을 부르고 popstate 를 기다리는 중
  let restore: Element | null = null;
  let dispose = () => {}; // 지금 보는 내용 정리 (재생 정지, 읽기 취소)
  let image: HTMLImageElement | null = null;

  function info(file: ViewFile, why: string) {
    image = null;
    zoom.hidden = true;
    const box = el('div', 'vw-info');
    const get = el('a', 'vw-save', '⬇ 받기');
    get.href = file.download;
    box.append(el('strong', '', file.name), el('span', '', [fmtSize(file.size), why].filter(Boolean).join(' · ')), get);
    body.replaceChildren(box);
  }

  // ---- 그림 확대 ----
  const isFull = () => root.classList.contains('full');
  function label() {
    zoom.textContent = isFull() ? '⤡' : '⤢';
    zoom.title = isFull() ? '화면에 맞추기' : '원본 크기로 보기';
    zoom.setAttribute('aria-label', zoom.title);
  }
  function fit() {
    root.classList.remove('full');
    if (image) image.style.width = '';
    label();
  }
  /** 원본 크기 ↔ 화면 맞춤. 누른 곳이 화면에 남게 스크롤하고, 이미 원본 크기로 보이는 작은 그림은 두 배로 */
  function toggleZoom(x?: number, y?: number) {
    if (!image?.naturalWidth) return;
    if (isFull()) return fit();
    const r = image.getBoundingClientRect();
    const view = body.getBoundingClientRect();
    const px = x ?? view.x + view.width / 2;
    const py = y ?? view.y + view.height / 2;
    root.classList.add('full');
    image.style.width = `${image.naturalWidth > r.width * 1.05 ? image.naturalWidth : r.width * 2}px`;
    const big = image.getBoundingClientRect();
    body.scrollLeft += big.x + ((px - r.x) / r.width) * big.width - px;
    body.scrollTop += big.y + ((py - r.y) / r.height) * big.height - py;
    label();
  }

  // ---- 영상·음성 ----
  function media(file: ViewFile, kind: 'video' | 'audio') {
    const m = document.createElement(kind);
    m.controls = true;
    m.preload = 'metadata';
    if (m instanceof HTMLVideoElement) m.playsInline = true;
    let on = false;
    let holding = false; // 출력이 바뀌기를 기다리느라 잠깐 세워 둠
    let gone = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const release = () => {
      clearTimeout(timer);
      timer = undefined;
      if (on) void sound(false);
      on = false;
    };
    const sync = () => {
      if (gone) return;
      if (holding) return void (m.paused || m.pause());
      if (m.paused || m.ended || m.error || m.muted || !m.volume) {
        if (on) timer ??= setTimeout(release, RELEASE_MS);
        return;
      }
      clearTimeout(timer);
      timer = undefined;
      if (on) return;
      on = true;
      const ready = sound(true);
      if (!ready) return;
      holding = true;
      m.pause();
      void ready.catch(() => {}).then(() => {
        holding = false;
        if (!gone) m.play().catch(sync);
      });
    };
    for (const type of ['play', 'pause', 'ended', 'volumechange', 'error']) m.addEventListener(type, sync);
    dispose = () => {
      gone = true;
      m.pause();
      m.removeAttribute('src');
      m.load(); // 받던 것도 멈춤
      release();
    };
    m.addEventListener('error', () => {
      if (gone) return;
      dispose();
      info(file, '이 브라우저에서 재생하지 못함');
    });
    m.src = file.url;
    body.append(m);
  }

  function render() {
    dispose();
    dispose = () => {};
    const file = files[index];
    const kind = kindOf(file.name, file.size);
    root.dataset.kind = kind;
    name.textContent = name.title = file.name;
    tab.href = file.url;
    save.href = file.download;
    count.textContent = files.length > 1 ? `${index + 1} / ${files.length}` : '';
    prev.hidden = next.hidden = files.length < 2;
    zoom.hidden = kind !== 'image';
    image = null;
    fit();
    body.replaceChildren();
    body.scrollTop = 0;

    if (kind === 'image') {
      const img = (image = document.createElement('img'));
      img.alt = file.name;
      img.draggable = false;
      img.onerror = () => image === img && info(file, '그림을 못 엶 (지웠거나 못 여는 형식)');
      img.onclick = (e) => toggleZoom(e.clientX, e.clientY);
      img.src = file.url;
      body.append(img);
    } else if (kind === 'video' || kind === 'audio') media(file, kind);
    else if (kind === 'pdf') {
      const frame = document.createElement('iframe');
      frame.title = file.name;
      frame.src = file.url;
      body.append(frame);
    } else if (kind === 'text') {
      const abort = new AbortController();
      dispose = () => abort.abort();
      body.append(el('p', 'vw-info', '읽는 중…'));
      readText(file.url, abort.signal).then(
        (text) => {
          if (abort.signal.aborted) return;
          if (text === null) return info(file, '미리보기 없음');
          const pre = el('pre', 'vw-text', text.slice(0, TEXT_SHOWN));
          pre.tabIndex = 0;
          if (text.length > TEXT_SHOWN) pre.append(el('em', '', '\n\n… 앞부분만 보여 줌. 전체는 받아서 보세요'));
          body.replaceChildren(pre);
        },
        (e) => abort.signal.aborted || info(file, `미리보기 안 됨: ${(e as Error).message}`),
      );
    } else info(file, '미리보기 없음');
  }

  function step(by: number) {
    if (files.length < 2) return;
    index = (index + by + files.length) % files.length;
    render();
  }

  function show(state: ViewState) {
    ({ files, index } = state);
    render();
    if (!shown) {
      shown = true;
      restore = document.activeElement;
      setModal(root, true);
      root.classList.add('open');
    }
    root.focus({ preventScroll: true });
  }

  function hide() {
    if (!shown) return;
    shown = false;
    dispose();
    dispose = () => {};
    image = null;
    body.replaceChildren();
    root.classList.remove('open');
    setModal(root, false);
    if (restore instanceof HTMLElement && restore.tagName !== 'TEXTAREA') restore.focus({ preventScroll: true });
  }

  function open(list: ViewFile[], at: number) {
    const viewer: ViewState = { files: list, index: at };
    const state = { ...history.state, viewer };
    if (marked()) history.replaceState(state, '');
    else history.pushState(state, '');
    show(viewer);
  }

  function close() {
    if (!shown) return;
    hide();
    if (!marked() || leaving) return;
    leaving = true;
    history.back(); // 열 때 쌓은 기록을 지움 → popstate
  }

  window.addEventListener('popstate', () => {
    const state = marked();
    if (leaving && state && !shown) return; // 위에 겹쳐 있던 콘솔의 기록이 먼저 지워짐. 내 차례는 다음
    const wasLeaving = leaving;
    leaving = false;
    if (state) {
      if (!shown) show(state); // 앞으로 가기
    } else if (wasLeaving && shown) {
      // 닫자마자 다시 연 경우: 방금 지워진 기록을 다시 쌓음
      history.pushState({ ...history.state, viewer: { files, index } }, '');
    } else hide();
  });

  quit.addEventListener('click', close);
  prev.addEventListener('click', () => step(-1));
  next.addEventListener('click', () => step(1));
  zoom.addEventListener('click', () => toggleZoom());

  // 바깥을 누르면 닫힘. 안에서 누르기 시작해 바깥에서 뗀 것(글 선택 등)은 아님
  let pressed: EventTarget | null = null;
  root.addEventListener('pointerdown', (e) => (pressed = e.target));
  root.addEventListener('click', (e) => {
    if (e.target === pressed && (e.target === body || e.target === root)) close();
  });

  // 그림 좌우로 밀기 (확대했을 때는 스크롤)
  let touch: { x: number; y: number } | null = null;
  body.addEventListener('touchstart', (e) => {
    touch = image && !isFull() && e.touches.length === 1 ? { x: e.touches[0].clientX, y: e.touches[0].clientY } : null;
  }, { passive: true });
  body.addEventListener('touchend', (e) => {
    if (!touch) return;
    const dx = e.changedTouches[0].clientX - touch.x;
    const dy = e.changedTouches[0].clientY - touch.y;
    touch = null;
    if (Math.abs(dx) > SWIPE_PX && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx > 0 ? -1 : 1);
  });

  // 초점이 어디 있든 스테이지 단축키(H·D·M·Space)가 뒤에서 눌리지 않게 먼저 받는다
  window.addEventListener('keydown', (e) => {
    if (!shown || root.inert) return;
    e.stopPropagation();
    if (e.key === 'Escape' && !document.fullscreenElement) {
      e.preventDefault();
      close();
    } else if (image && !isFull() && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
      e.preventDefault();
      step(e.key === 'ArrowLeft' ? -1 : 1);
    }
  }, true);

  // 연 채로 새로고침하면 다시 연다
  const kept = marked();
  if (kept) show(kept);

  return {
    open,
    close,
    /** 보고 있는 파일이 바뀌었으면 새 내용으로. 재생 중인 영상·음성은 끊지 않는다 */
    update(list: ViewFile[]) {
      const now = shown ? files[index] : undefined;
      const fresh = now?.path && list.find((f) => f.path === now.path);
      if (!fresh || fresh.url === now.url) return;
      files = files.map((f, i) => (i === index ? fresh : f));
      if (!body.querySelector('video, audio')) render();
    },
  };
}

let viewer: ReturnType<typeof createViewer> | undefined;
export const mountViewer = (root: HTMLElement, sound: SoundHook) => (viewer = createViewer(root, sound));
export const updateViewer = (files: ViewFile[]) => viewer?.update(files);

/** 파일 하나를 연다. 그림이면 같은 묶음(글 하나·폴더)의 그림들을 좌우로 넘겨 볼 수 있다 */
export function openViewer(files: ViewFile[], file: ViewFile) {
  const isImage = (f: ViewFile) => kindOf(f.name, f.size) === 'image';
  const list = isImage(file) ? files.filter(isImage) : [file];
  viewer?.open(list, Math.max(0, list.indexOf(file)));
}
