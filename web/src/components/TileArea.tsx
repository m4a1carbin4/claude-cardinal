// 타일 화면: 세션 칸들을 가로/세로로 쪼개서 나란히 보여줌 (layout.ts 가 트리, 여기는 그리기)
import { type DragEvent, type PointerEvent, useRef, useState } from 'react';
import { closeOverlay, embedded } from '../embed';
import { type Node, type Side, SESSION_DRAG, STAGE, type useTiles } from '../layout';
import type { Session } from '../types';
import { SessionView } from './SessionView';

type Tiles = ReturnType<typeof useTiles>;

export function TileArea({
  sessions,
  tiles,
  version,
  ideHost,
  onFocusSession,
}: {
  sessions: Session[];
  tiles: Tiles;
  version: number;
  ideHost?: string | null;
  onFocusSession: (name: string | null) => void;
}) {
  const alive = sessions.filter((s) => !s.deleted_at);
  const shown = new Set<string>();
  const walk = (n: Node) => (n.t === 'leaf' ? n.session && shown.add(n.session) : n.children.forEach(walk));
  walk(tiles.root);
  const only = tiles.root.t === 'leaf';

  const render = (n: Node): React.ReactNode =>
    n.t === 'leaf' ? (
      <Pane
        key={n.id}
        id={n.id}
        session={alive.find((s) => s.name === n.session) ?? null}
        missing={n.session}
        focused={tiles.focus === n.id}
        only={only}
        alive={alive}
        shown={shown}
        tiles={tiles}
        version={version}
        ideHost={ideHost}
        onFocusSession={onFocusSession}
      />
    ) : (
      <SplitBox key={n.id} node={n} tiles={tiles} render={render} />
    );

  return <div className="tiles">{render(tiles.root)}</div>;
}

function SplitBox({ node, tiles, render }: { node: Extract<Node, { t: 'split' }>; tiles: Tiles; render: (n: Node) => React.ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  const row = node.dir === 'row';

  const startDrag = (i: number) => (e: PointerEvent<HTMLDivElement>) => {
    e.preventDefault();
    const el = box.current;
    if (!el) return;
    const total = row ? el.clientWidth : el.clientHeight;
    if (!total) return;
    const handle = e.currentTarget;
    handle.setPointerCapture(e.pointerId);
    let last = row ? e.clientX : e.clientY;
    const move = (ev: globalThis.PointerEvent) => {
      const cur = row ? ev.clientX : ev.clientY;
      const d = (cur - last) / total;
      if (d) {
        tiles.resize(node.id, i, d);
        last = cur;
      }
    };
    const up = () => {
      handle.removeEventListener('pointermove', move);
      handle.removeEventListener('pointerup', up);
      handle.removeEventListener('pointercancel', up);
    };
    handle.addEventListener('pointermove', move);
    handle.addEventListener('pointerup', up);
    handle.addEventListener('pointercancel', up);
  };

  return (
    <div ref={box} className={`tile-split ${row ? 'h' : 'v'}`}>
      {node.children.flatMap((c, i) => [
        i > 0 && (
          <div key={`g${c.id}`} className={`tile-gutter ${row ? 'h' : 'v'}`} onPointerDown={startDrag(i - 1)} role="separator" aria-orientation={row ? 'vertical' : 'horizontal'} />
        ),
        <div key={c.id} className="tile-cell" style={{ flex: `${node.sizes[i]} 1 0` }}>
          {render(c)}
        </div>,
      ])}
    </div>
  );
}

function Pane({
  id,
  session,
  missing,
  focused,
  only,
  alive,
  shown,
  tiles,
  version,
  ideHost,
  onFocusSession,
}: {
  id: string;
  session: Session | null;
  missing: string | null;
  focused: boolean;
  only: boolean;
  alive: Session[];
  shown: Set<string>;
  tiles: Tiles;
  version: number;
  ideHost?: string | null;
  onFocusSession: (name: string | null) => void;
}) {
  const [zone, setZone] = useState<Side | 'center' | null>(null);
  const el = useRef<HTMLDivElement>(null);

  const zoneAt = (e: DragEvent): Side | 'center' => {
    const r = el.current!.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    const y = (e.clientY - r.top) / r.height;
    if (x < 0.25) return 'left';
    if (x > 0.75) return 'right';
    if (y < 0.25) return 'top';
    if (y > 0.75) return 'bottom';
    return 'center';
  };

  const focus = () => {
    if (!focused) tiles.setFocus(id);
    onFocusSession(session?.name ?? null);
  };
  const isStage = missing === STAGE;

  return (
    <div
      ref={el}
      className={`pane ${focused ? 'focused' : ''}`}
      onPointerDownCapture={focus}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes(SESSION_DRAG)) return;
        e.preventDefault();
        setZone(zoneAt(e));
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as globalThis.Node | null)) setZone(null);
      }}
      onDrop={(e) => {
        const name = e.dataTransfer.getData(SESSION_DRAG);
        const z = zoneAt(e);
        setZone(null);
        if (!name) return;
        e.preventDefault();
        tiles.drop(id, z, name);
        onFocusSession(name);
      }}
    >
      <div className="pane-head">
        <select
          className="pane-pick"
          value={isStage ? STAGE : (session?.name ?? '')}
          onChange={(e) => {
            tiles.setSession(id, e.target.value || null);
            onFocusSession(e.target.value && e.target.value !== STAGE ? e.target.value : null);
          }}
          title="이 칸에 보여줄 세션"
        >
          <option value="">{missing && !isStage ? `${missing} (없음)` : '세션 고르기…'}</option>
          <option value={STAGE} disabled={!isStage && (embedded || shown.has(STAGE))}>
            🎭 스테이지{shown.has(STAGE) && !isStage ? ' (다른 칸에 열림)' : ''}
          </option>
          {alive.map((s) => (
            <option key={s.id} value={s.name} disabled={shown.has(s.name) && s.name !== session?.name}>
              {s.name}
              {shown.has(s.name) && s.name !== session?.name ? ' (다른 칸에 열림)' : ''}
            </option>
          ))}
        </select>
        <span className="spacer" />
        <button className="pane-btn" onClick={() => tiles.split(id, 'right')} title="오른쪽에 칸 추가">
          ⇥
        </button>
        <button className="pane-btn" onClick={() => tiles.split(id, 'bottom')} title="아래에 칸 추가">
          ⤓
        </button>
        {!only && (
          <button className="pane-btn" onClick={() => tiles.close(id)} title="이 칸 닫기 (세션은 그대로)">
            ✕
          </button>
        )}
      </div>
      <div className="pane-body">
        {isStage && embedded ? (
          // 스테이지 안에서 스테이지를 또 띄우면 연결·마이크가 둘이 됨
          <div className="empty">
            <button onClick={closeOverlay}>🎭 스테이지로 돌아가기</button>
          </div>
        ) : isStage ? (
          <iframe className="pane-stage" src="/stage?embed=1" title="스테이지" allow="microphone; autoplay; clipboard-write" />
        ) : session ? (
          <SessionView key={session.id} session={session} version={version} ideHost={ideHost} tile onGone={() => tiles.setSession(id, null)} />
        ) : (
          <div className="empty">위에서 세션을 고르거나 왼쪽 목록에서 끌어다 놓으세요</div>
        )}
      </div>
      {zone && <div className={`drop-zone ${zone}`} />}
    </div>
  );
}
