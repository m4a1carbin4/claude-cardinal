// 스테이지 위를 덮는 창(콘솔·미리보기). 겹치면 나중에 연 것만 만질 수 있고, 닫으면 그 아래 창, 다 닫으면 스테이지로 돌아간다.
const opened: HTMLElement[] = [];

export function setModal(root: HTMLElement, on: boolean) {
  const at = opened.indexOf(root);
  if (at >= 0) opened.splice(at, 1);
  if (on) opened.push(root);
  const top = opened.at(-1);
  for (const el of document.body.children) (el as HTMLElement).inert = top ? el !== top : el.matches('.st-console, .st-viewer');
}
