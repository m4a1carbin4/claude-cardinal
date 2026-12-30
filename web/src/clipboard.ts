// 웹 터미널 ↔ 이 기기 클립보드 (docs/web-terminal.md "클립보드").
//   tmux → 기기: OSC 52 해석 + 클립보드 쓰기 (HTTPS 가 아니면 textarea + execCommand 로 대신)
//   기기 → tmux: 붙여넣기 텍스트를 터미널 입력으로 바꾸고 나누기

// 이보다 큰 OSC 52 는 복사하지 않음 (디코딩한 바이트 기준)
export const OSC52_MAX_BYTES = 1024 * 1024;

export type Osc52 = { kind: 'copy'; text: string } | { kind: 'too-big' } | { kind: 'ignore' };

// OSC 52 본문 `<선택 종류>;<base64>` 해석.
// `?` 는 "클립보드 내용을 알려줘" 라는 읽기 요청이라 절대 대답하지 않음 (터미널 안 프로그램이 기기 클립보드를 훔쳐볼 수 있음).
export function parseOsc52(data: string, maxBytes = OSC52_MAX_BYTES): Osc52 {
  const sep = data.indexOf(';');
  if (sep < 0) return { kind: 'ignore' };
  const b64 = data.slice(sep + 1).replace(/\s+/g, '');
  if (!b64 || b64 === '?') return { kind: 'ignore' };
  const padding = /=*$/.exec(b64)![0].length;
  if (Math.floor(((b64.length - padding) * 3) / 4) > maxBytes) return { kind: 'too-big' };
  try {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const text = new TextDecoder().decode(bytes);
    return text ? { kind: 'copy', text } : { kind: 'ignore' };
  } catch {
    return { kind: 'ignore' }; // 깨진 base64
  }
}

// 보안 컨텍스트가 아닌 http 접속용. 포커스를 잠깐 옮겼다가 돌려놓음 (모바일 키보드가 닫히지 않게)
function copyWithTextarea(text: string): boolean {
  const before = document.activeElement as HTMLElement | null;
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.readOnly = true;
  ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;font-size:16px';
  document.body.appendChild(ta);
  try {
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(0, text.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta.remove();
    before?.focus?.({ preventScroll: true });
  }
}

// 성공하면 true. 창에 포커스가 없거나 브라우저가 사용자 동작을 요구하면 false → 부르는 쪽에서 버튼으로 다시 시도
export async function copyText(text: string): Promise<boolean> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // 거부됨 → 아래 방법으로
    }
  }
  return document.hasFocus() && copyWithTextarea(text);
}

// null = 읽을 수 없음 (http 접속, 권한 거부) → 붙여넣기 창을 띄움
export async function readClipboard(): Promise<string | null> {
  if (!navigator.clipboard?.readText) return null;
  try {
    return await navigator.clipboard.readText();
  } catch {
    return null;
  }
}

// 붙여넣을 텍스트 → 터미널 입력. 줄바꿈은 실제 터미널처럼 CR 로 바꾸고,
// bracketed paste 안에서는 ESC 를 빼서 본문이 끝 표시(ESC[201~)를 흉내 내 명령을 실행시키지 못하게 함
export function encodePaste(text: string, bracketed: boolean): string {
  const body = text.replace(/\r?\n/g, '\r');
  return bracketed ? `\x1b[200~${body.replaceAll('\x1b', '')}\x1b[201~` : body;
}

// UTF-8 로 maxBytes 이하씩 나눔. 글자(코드 포인트) 중간은 자르지 않음
export function splitByBytes(text: string, maxBytes: number): string[] {
  if (text.length * 3 <= maxBytes) return text ? [text] : [];
  const out: string[] = [];
  let start = 0;
  let bytes = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const size = cp < 0x80 ? 1 : cp < 0x800 ? 2 : cp < 0x10000 ? 3 : 4;
    if (bytes + size > maxBytes && i > start) {
      out.push(text.slice(start, i));
      start = i;
      bytes = 0;
    }
    bytes += size;
    i += cp > 0xffff ? 2 : 1;
  }
  out.push(text.slice(start));
  return out;
}

interface ScreenBuffer {
  viewportY: number;
  getLine(y: number): { isWrapped: boolean; translateToString(trimRight?: boolean): string } | undefined;
}

// 지금 보이는 화면을 텍스트로. 자동 줄바꿈된 줄은 이어 붙이고 아래쪽 빈 줄은 버림
export function screenText(buffer: ScreenBuffer, rows: number): string {
  const lines: string[] = [];
  for (let y = 0; y < rows; y++) {
    const line = buffer.getLine(buffer.viewportY + y);
    if (!line) break;
    const wrapsOn = buffer.getLine(buffer.viewportY + y + 1)?.isWrapped && y + 1 < rows;
    const s = line.translateToString(!wrapsOn);
    if (line.isWrapped && lines.length) lines[lines.length - 1] += s;
    else lines.push(s);
  }
  return lines.join('\n').trimEnd();
}
