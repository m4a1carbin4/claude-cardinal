// 관리자 답(마크다운) → 말풍선 대사 덩어리. [emo:NN] 은 그 문단부터 표정 번호
export interface Line {
  text: string;
  emotion: number | null;
}

const EMO = /\[emo:(\d{1,2})\]/g;

function plain(line: string): string {
  return line
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '') // 이미지
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1') // 링크 → 글자만
    .replace(/^\s{0,3}#{1,6}\s+/, '') // 제목
    .replace(/^\s*>\s?/, '') // 인용
    .replace(/^\s*[-*+]\s+/, '· ') // 목록
    .replace(/(\*\*|__)(.+?)\1/g, '$2')
    .replace(/(^|[^*\w])[*_]([^*_\n]+)[*_](?=[^*\w]|$)/g, '$1$2')
    .replace(/`([^`]+)`/g, '$1')
    .trim();
}

// 너무 긴 문단은 문장 끝에서 잘라 max 글자 안쪽으로
function pack(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let cur = '';
  for (const s of text.split(/(?<=[.!?。…~])\s+|\n/)) {
    if (cur && cur.length + s.length + 1 > max) {
      out.push(cur);
      cur = '';
    }
    cur = cur ? `${cur} ${s}` : s;
    while (cur.length > max) {
      out.push(cur.slice(0, max));
      cur = cur.slice(max);
    }
  }
  if (cur) out.push(cur);
  return out;
}

function parseLines(md: string, emotion: number | null, max = 160) {
  const lines: Line[] = [];
  const body = md.replace(/```[\s\S]*?(```|$)/g, '\n\n(코드는 대화 탭에서 봐 주세요)\n\n');
  for (const para of body.split(/\n\s*\n/)) {
    let text = para.replace(EMO, (_, n: string) => {
      emotion = Number(n);
      return '';
    });
    text = text
      .split('\n')
      .filter((l) => !/^\s*\|/.test(l) && !/^\s*([-*_])\1{2,}\s*$/.test(l)) // 표, 가로줄
      .map(plain)
      .filter(Boolean)
      .join('\n');
    if (!text) continue;
    for (const t of pack(text, max)) lines.push({ text: t, emotion });
  }
  return { lines, emotion };
}

export function toLines(md: string, emotion: number | null = null, max = 160): Line[] {
  return parseLines(md, emotion, max).lines;
}

// 한 답변이 여러 message 로 올 수 있다. 재생을 중단해도 나머지 대사는 다시 듣기에 포함한다.
export class ReplyHistory {
  last: Line[] = [];
  private current?: Line[];
  private emotion: number | null = null;
  private muted = false;

  begin() {
    this.current = [];
    this.emotion = null;
    this.muted = false;
  }

  append(text: string) {
    const reply = this.current ?? [];
    const { lines, emotion } = parseLines(text, this.emotion);
    // 표정 태그 하나만 먼저 도착할 수 있다. 새 대사를 받기 전에는 마지막 답변을 덮지 않는다.
    if (this.current) this.emotion = emotion;
    if (lines.length) {
      reply.push(...lines);
      this.last = reply;
    }
    return this.muted ? [] : lines;
  }

  stop() {
    // 직전 답변을 듣는 동안 다음 요청이 시작됐으면 그 요청의 첫 대사까지 막지 않는다.
    if (this.current?.length) this.muted = true;
  }

  finish() {
    this.current = undefined;
    this.emotion = null;
    this.muted = false;
  }
}
