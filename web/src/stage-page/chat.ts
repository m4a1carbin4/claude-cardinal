// 스테이지 오른쪽 대화 패널의 대화 목록 (ChatGPT 식). DOM 을 직접 만들고 innerHTML 은 안 씀.
// 내 말 = 오른쪽 말풍선, 세션 답 = 왼쪽 글 (코드 블록·`코드`·**굵게** 정도만 서식), 알림 = 가운데 작은 줄.

import { fmtSize } from '../format';
import { openViewer, plainClick, type ViewFile } from './viewer';

const MAX_ROWS = 200; // 오래된 것부터 지워 DOM 을 가볍게
const STICK_PX = 80; // 이만큼 이내로 바닥에 붙어 있으면 새 글에 따라 내려감

export type Who = 'me' | 'admin' | 'sys';

/** 인라인 서식: `code`, **bold**. 나머지는 글자 그대로 */
function inline(parent: HTMLElement, text: string) {
  const re = /`([^`\n]+)`|\*\*([^*\n]+)\*\*/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    if (m.index > last) parent.append(text.slice(last, m.index));
    const el = document.createElement(m[1] !== undefined ? 'code' : 'strong');
    el.textContent = m[1] ?? m[2];
    parent.append(el);
    last = m.index + m[0].length;
  }
  if (last < text.length) parent.append(text.slice(last));
}

/** 세션 글: ``` 블록은 <pre>, 나머지는 빈 줄 기준 문단 */
export function renderBody(text: string): HTMLElement {
  const body = document.createElement('div');
  body.className = 'body';
  const parts = text.split(/```[^\n]*\n?/);
  parts.forEach((part, i) => {
    if (i % 2 === 1) {
      const pre = document.createElement('pre');
      const code = document.createElement('code');
      code.textContent = part.replace(/\n$/, '');
      pre.append(code);
      body.append(pre);
      return;
    }
    for (const para of part.split(/\n{2,}/)) {
      const t = para.trim();
      if (!t) continue;
      const p = document.createElement('p');
      inline(p, t);
      body.append(p);
    }
  });
  return body;
}

export interface ChatFile {
  filename: string;
  size?: number | null;
  url: string;
}

export interface Row {
  /** 내 말 아래 작은 글씨 (전달 중 / 실패 이유). 빈 글이면 지움 */
  state(text: string, failed?: boolean): void;
}

export interface Chat {
  add(who: Who, text: string, agent?: string, files?: ChatFile[]): Row;
  clear(): void;
  /** 내가 보낸 직후: 무조건 바닥으로 */
  toBottom(): void;
}

const label = (f: ChatFile) => `📎 ${f.filename}${f.size == null ? '' : ` (${fmtSize(f.size)})`}`;

function renderFiles(files: ChatFile[]): HTMLElement {
  const box = document.createElement('div');
  box.className = 'files';
  const views = files.map((f): ViewFile => ({
    name: f.filename, size: f.size, url: f.url, download: `${f.url}${f.url.includes('?') ? '&' : '?'}download=true`,
  }));
  files.forEach((f, i) => {
    const a = document.createElement('a');
    a.href = f.url;
    a.target = '_blank';
    a.rel = 'noreferrer';
    // 페이지 안에서 미리보기. 새 탭·새 창으로 여는 클릭은 링크 그대로
    a.addEventListener('click', (e) => {
      if (!plainClick(e)) return;
      e.preventDefault();
      openViewer(views, views[i]);
    });
    if (/\.(png|jpe?g|gif|webp|avif)$/i.test(f.filename)) {
      const img = document.createElement('img');
      img.src = f.url;
      img.alt = f.filename;
      img.loading = 'lazy';
      // 드라이브에서 지우거나 옮긴 파일
      img.onerror = () => a.replaceChildren(label(f));
      a.append(img);
    } else a.append(label(f));
    a.title = f.filename;
    box.append(a);
  });
  return box;
}

export function createChat(list: HTMLElement): Chat {
  let lastAgent: string | null = null; // 바로 앞이 같은 캐릭터의 글이면 이름 줄을 생략

  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < STICK_PX;
  const toBottom = () => {
    list.scrollTop = list.scrollHeight;
  };

  return {
    add(who, text, agent, files) {
      const stick = nearBottom() || who === 'me';
      const row = document.createElement('div');
      if (who === 'admin') {
        const name = agent ?? '세션';
        row.className = `msg admin${lastAgent === name ? ' cont' : ''}`;
        const head = document.createElement('div');
        head.className = 'who';
        head.textContent = name;
        row.append(head, renderBody(text));
        if (files?.length) row.append(renderFiles(files));
        lastAgent = name;
      } else if (who === 'me') {
        row.className = 'msg me';
        row.textContent = text;
        if (files?.length) row.append(renderFiles(files));
        lastAgent = null;
      } else {
        row.className = `note ${who}`;
        row.textContent = text;
        lastAgent = null;
      }
      list.append(row);
      while (list.children.length > MAX_ROWS) list.firstElementChild?.remove();
      if (stick) toBottom();
      let small: HTMLElement | null = null;
      return {
        state(t, failed = false) {
          const atEnd = nearBottom();
          if (!t) {
            small?.remove();
            small = null;
            return;
          }
          if (!small) {
            small = document.createElement('small');
            row.append(small);
          }
          small.className = failed ? 'state failed' : 'state';
          small.textContent = t;
          if (atEnd) toBottom();
        },
      };
    },
    clear() {
      list.replaceChildren();
      lastAgent = null;
    },
    toBottom,
  };
}
