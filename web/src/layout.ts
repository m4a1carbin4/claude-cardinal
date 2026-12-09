// 타일 배치 모델 (VS Code 에디터 그룹처럼 화면을 가로/세로로 쪼개서 세션을 나란히 둠).
// 트리: 잎(leaf) = 세션 하나를 보여주는 칸, 가름(split) = 가로(row)/세로(col)로 나란히 놓인 자식들 + 크기 비율
import { useCallback, useState } from 'react';

// 칸에 세션 대신 스테이지 페이지(캐릭터 + 관리자 대화)를 띄우는 표시. 세션 이름과 겹치지 않음 (@ 는 세션 이름에 못 씀)
export const STAGE = '@stage';
export const SESSION_DRAG = 'application/x-cardinal-session';

export type Leaf = { t: 'leaf'; id: string; session: string | null };
export type Split = { t: 'split'; id: string; dir: 'row' | 'col'; sizes: number[]; children: Node[] };
export type Node = Leaf | Split;
export type Dir = 'row' | 'col';
export type Side = 'left' | 'right' | 'top' | 'bottom';

const KEY = 'cardinal.tiles';
export const MAX_LEAVES = 12;

let seq = 0;
const uid = () => `n${Date.now().toString(36)}${(seq++).toString(36)}`;
export const newLeaf = (session: string | null = null): Leaf => ({ t: 'leaf', id: uid(), session });

export function leaves(n: Node): Leaf[] {
  return n.t === 'leaf' ? [n] : n.children.flatMap(leaves);
}

const equalSizes = (k: number) => Array.from({ length: k }, () => 1 / k);

// 한 칸을 바꿔 끼움. fn 이 null 을 주면 그 칸을 없앰 (자식이 하나 남은 가름은 풀어 줌)
function mapLeaf(n: Node, id: string, fn: (l: Leaf) => Node | null): Node | null {
  if (n.t === 'leaf') return n.id === id ? fn(n) : n;
  const kids: Node[] = [];
  const sizes: number[] = [];
  n.children.forEach((c, i) => {
    const r = mapLeaf(c, id, fn);
    if (r) {
      kids.push(r);
      sizes.push(n.sizes[i]);
    }
  });
  if (kids.length === 0) return null;
  if (kids.length === 1) return kids[0];
  const sum = sizes.reduce((a, b) => a + b, 0) || 1;
  return { ...n, children: kids, sizes: sizes.map((x) => x / sum) };
}

// 같은 방향 가름 안에 가름이 또 들어가면 합쳐서 트리가 깊어지지 않게
function flatten(n: Node): Node {
  if (n.t === 'leaf') return n;
  const kids: Node[] = [];
  const sizes: number[] = [];
  n.children.map(flatten).forEach((c, i) => {
    if (c.t === 'split' && c.dir === n.dir) {
      c.children.forEach((g, j) => {
        kids.push(g);
        sizes.push(n.sizes[i] * c.sizes[j]);
      });
    } else {
      kids.push(c);
      sizes.push(n.sizes[i]);
    }
  });
  return { ...n, children: kids, sizes };
}

export function setSession(root: Node, leafId: string, session: string | null): Node {
  return mapLeaf(root, leafId, (l) => ({ ...l, session })) ?? newLeaf();
}

export function closeLeaf(root: Node, leafId: string): Node {
  return mapLeaf(root, leafId, () => null) ?? newLeaf();
}

// 칸 옆(left/right/top/bottom)에 새 칸을 붙임. 새 칸의 id 도 돌려줌
export function splitLeaf(root: Node, leafId: string, side: Side, session: string | null = null): { root: Node; id: string } {
  if (leaves(root).length >= MAX_LEAVES) return { root, id: leafId };
  const add = newLeaf(session);
  const dir: Dir = side === 'left' || side === 'right' ? 'row' : 'col';
  const before = side === 'left' || side === 'top';
  const next = mapLeaf(root, leafId, (l) => ({
    t: 'split',
    id: uid(),
    dir,
    sizes: [0.5, 0.5],
    children: before ? [add, l] : [l, add],
  }));
  return { root: flatten(next ?? root), id: add.id };
}

// 가름 안 i 번째와 i+1 번째 사이 경계를 옮김 (delta = 가름 전체 대비 비율)
export function resize(root: Node, splitId: string, i: number, delta: number): Node {
  const MIN = 0.08;
  const go = (n: Node): Node => {
    if (n.t === 'leaf') return n;
    if (n.id !== splitId) return { ...n, children: n.children.map(go) };
    const s = [...n.sizes];
    const d = Math.max(-(s[i] - MIN), Math.min(s[i + 1] - MIN, delta));
    s[i] += d;
    s[i + 1] -= d;
    return { ...n, sizes: s };
  };
  return go(root);
}

// 한 줄로 늘어놓기: 칸 수에 맞춰 격자(열 수는 √칸수 올림)로 다시 배치
export function grid(sessions: (string | null)[]): Node {
  const n = Math.max(sessions.length, 1);
  if (n === 1) return newLeaf(sessions[0] ?? null);
  const cols = Math.ceil(Math.sqrt(n));
  const rows: Node[] = [];
  for (let i = 0; i < n; i += cols) {
    const row = sessions.slice(i, i + cols).map((s) => newLeaf(s));
    rows.push(row.length === 1 ? row[0] : { t: 'split', id: uid(), dir: 'row', sizes: equalSizes(row.length), children: row });
  }
  return rows.length === 1 ? rows[0] : { t: 'split', id: uid(), dir: 'col', sizes: equalSizes(rows.length), children: rows };
}

const valid = (n: any): n is Node =>
  n &&
  (n.t === 'leaf'
    ? typeof n.id === 'string' && (n.session === null || typeof n.session === 'string')
    : n.t === 'split' &&
      typeof n.id === 'string' &&
      (n.dir === 'row' || n.dir === 'col') &&
      Array.isArray(n.children) &&
      n.children.length >= 2 &&
      Array.isArray(n.sizes) &&
      n.sizes.length === n.children.length &&
      n.sizes.every((x: unknown) => typeof x === 'number') &&
      n.children.every(valid));

function load(first: string | null): { root: Node; focus: string } {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? 'null');
    if (raw && valid(raw.root) && leaves(raw.root).length <= MAX_LEAVES) {
      const ls = leaves(raw.root);
      return { root: raw.root, focus: ls.some((l) => l.id === raw.focus) ? raw.focus : ls[0].id };
    }
  } catch {
    // 무시
  }
  const l = newLeaf(first);
  return { root: l, focus: l.id };
}

// 타일 상태 (이 브라우저에만 저장)
export function useTiles(initialSession: string | null) {
  const [st, setSt] = useState(() => load(initialSession));
  const commit = useCallback((fn: (s: { root: Node; focus: string }) => { root: Node; focus: string }) => {
    setSt((p) => {
      const n = fn(p);
      try {
        localStorage.setItem(KEY, JSON.stringify(n));
      } catch {
        // 무시
      }
      return n;
    });
  }, []);
  return {
    root: st.root,
    focus: st.focus,
    setFocus: (id: string) => commit((p) => ({ ...p, focus: id })),
    setSession: (id: string, s: string | null) => commit((p) => ({ ...p, root: setSession(p.root, id, s) })),
    // 포커스 칸에 세션을 띄움 (사이드바에서 고를 때). 이미 다른 칸에 떠 있으면 그 칸으로 포커스만 옮김
    open: (s: string) =>
      commit((p) => {
        const hit = leaves(p.root).find((l) => l.session === s);
        if (hit) return { ...p, focus: hit.id };
        return { ...p, root: setSession(p.root, p.focus, s) };
      }),
    // 스테이지 칸: 이미 있으면 그 칸으로 포커스, 없으면 포커스 칸 오른쪽에 새 칸
    openStage: () =>
      commit((p) => {
        const hit = leaves(p.root).find((l) => l.session === STAGE);
        if (hit) return { ...p, focus: hit.id };
        const r = splitLeaf(p.root, p.focus, 'right', STAGE);
        return { root: r.root, focus: r.id };
      }),
    split: (id: string, side: Side, session: string | null = null) =>
      commit((p) => {
        const r = splitLeaf(p.root, id, side, session);
        return { root: r.root, focus: r.id };
      }),
    close: (id: string) =>
      commit((p) => {
        const root = closeLeaf(p.root, id);
        const ls = leaves(root);
        return { root, focus: ls.some((l) => l.id === p.focus) ? p.focus : ls[0].id };
      }),
    resize: (splitId: string, i: number, delta: number) => commit((p) => ({ ...p, root: resize(p.root, splitId, i, delta) })),
    // 이미 떠 있는 세션을 놓으면 그 칸을 옮김 (복제하지 않음)
    drop: (leafId: string, side: Side | 'center', session: string) =>
      commit((p) => {
        let root = p.root;
        const old = leaves(root).find((l) => l.session === session && l.id !== leafId);
        if (side === 'center') {
          root = setSession(root, leafId, session);
          if (old) root = closeLeaf(root, old.id);
          return { root, focus: leafId };
        }
        if (old && leaves(root).length > 1) root = closeLeaf(root, old.id);
        // 위에서 칸이 사라졌어도 leafId 가 남아 있어야 함 (old 가 leafId 가 아니므로 남음)
        const r = splitLeaf(root, leafId, side, session);
        return { root: r.root, focus: r.id };
      }),
    arrange: (names: string[]) => {
      const root = grid(names.length ? names : [null as unknown as string]);
      commit(() => ({ root, focus: leaves(root)[0].id }));
    },
    reset: () => {
      const l = newLeaf(null);
      commit(() => ({ root: l, focus: l.id }));
    },
  };
}
