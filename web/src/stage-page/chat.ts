// 스테이지 오른쪽 대화 패널의 대화 목록 (ChatGPT 식). DOM 을 직접 만들고 innerHTML 은 안 씀.
// 내 말 = 오른쪽 말풍선, 관리자 답 = 왼쪽 글 (코드 블록·`코드`·**굵게** 정도만 서식), 알림 = 가운데 작은 줄.

const MAX_ROWS = 200; // 오래된 것부터 지워 DOM 을 가볍게
const STICK_PX = 80; // 이만큼 이내로 바닥에 붙어 있으면 새 글에 따라 내려감

export type Who = 'me' | 'admin' | 'sys' | 'failover';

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

/** 관리자 글: ``` 블록은 <pre>, 나머지는 빈 줄 기준 문단 */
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

export interface Chat {
  add(who: Who, text: string, agent?: string): void;
  /** 관리자가 일하는 중 점 셋 */
  typing(on: boolean): void;
  /** 내가 보낸 직후: 무조건 바닥으로 */
  toBottom(): void;
}

export function createChat(list: HTMLElement): Chat {
  const dots = document.createElement('div');
  dots.className = 'typing';
  dots.hidden = true;
  dots.innerHTML = '<i></i><i></i><i></i>';
  list.append(dots);
  let lastAgent: string | null = null; // 바로 앞이 같은 관리자의 글이면 이름 줄을 생략

  const nearBottom = () => list.scrollHeight - list.scrollTop - list.clientHeight < STICK_PX;
  const toBottom = () => {
    list.scrollTop = list.scrollHeight;
  };

  return {
    add(who, text, agent) {
      const stick = nearBottom() || who === 'me';
      const row = document.createElement('div');
      if (who === 'admin') {
        const name = agent ?? '관리자';
        row.className = `msg admin${lastAgent === name ? ' cont' : ''}`;
        const head = document.createElement('div');
        head.className = 'who';
        head.textContent = name;
        row.append(head, renderBody(text));
        lastAgent = name;
      } else if (who === 'me') {
        row.className = 'msg me';
        row.textContent = text;
        lastAgent = null;
      } else {
        row.className = `note ${who}`;
        row.textContent = text;
        lastAgent = null;
      }
      list.insertBefore(row, dots);
      // 점 셋(마지막 자식) 빼고 센다
      while (list.children.length - 1 > MAX_ROWS) list.firstElementChild?.remove();
      if (stick) toBottom();
    },
    typing(on) {
      if (dots.hidden === !on) return;
      const stick = nearBottom();
      dots.hidden = !on;
      if (on && stick) toBottom();
    },
    toBottom,
  };
}
