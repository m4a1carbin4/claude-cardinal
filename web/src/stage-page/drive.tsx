// 스테이지 왼쪽 드라이브 패널: 모든 세션 폴더(/sessions/*)와 공용(/shared)을 보고, 올리고, 새 폴더를 만듦 (고치기·지우기는 콘솔 드라이브 탭에서).
// 경로 검사(드라이브 밖으로 못 나감)는 서버 /api/drive 가 그대로 함
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { api, driveFileUrl, uploadFiles } from '../api';
import { fmtSize } from '../format';
import type { DriveDir, DriveEntry } from '../types';
import { droppedFiles, hasFiles } from './files';
import { openViewer, plainClick, updateViewer, type ViewFile } from './viewer';

const CHANGED = 'stage-drive-changed';

const viewOf = (e: DriveEntry): ViewFile => ({
  name: e.name,
  path: e.path,
  size: e.size,
  url: `${driveFileUrl(e.path)}&v=${e.mtime}`, // 같은 경로를 덮어써도 새 내용이 보이게
  download: driveFileUrl(e.path, true),
});

interface Upload {
  id: number;
  name: string;
  ratio: number;
  error?: string;
}
let uploadSeq = 0;

function StageDrive() {
  const [path, setPath] = useState('/');
  const [dir, setDir] = useState<DriveDir | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [tick, setTick] = useState(0);
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [newDir, setNewDir] = useState<string | null>(null);
  const [drag, setDrag] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const queue = useRef(Promise.resolve()); // 한 번에 하나씩 올림

  useEffect(() => {
    let off = false;
    api.driveList(path).then(
      (d) => {
        if (off) return;
        setDir(d);
        setError('');
        // 보고 있는 파일이 바뀌었으면 새 내용으로
        updateViewer(d.entries.filter((e) => e.type === 'file').map(viewOf));
      },
      (e) => !off && setError((e as Error).message),
    );
    return () => {
      off = true;
    };
  }, [path, tick]);

  // 세션이 파일을 올리거나 바꾸면 (서버 drive 알림) 지금 폴더일 때 다시 읽음
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined;
    const onChange = (ev: Event) => {
      const p = (ev as CustomEvent<string>).detail;
      if (p !== path && p.replace(/\/[^/]+$/, '') !== (path === '/' ? '' : path)) return;
      clearTimeout(t);
      t = setTimeout(() => setTick((n) => n + 1), 200);
    };
    window.addEventListener(CHANGED, onChange);
    return () => {
      clearTimeout(t);
      window.removeEventListener(CHANGED, onChange);
    };
  }, [path]);

  const go = (p: string) => {
    if (p === path) return;
    setDir(null);
    setFilter('');
    setNewDir(null);
    setPath(p);
  };

  /** 지금 폴더에 올림. 파일마다 따로 보내서 하나가 실패해도 나머지는 올라가고, 실패한 것만 이유와 함께 남음 */
  function upload(files: File[]) {
    setError('');
    for (const file of files) {
      const id = ++uploadSeq;
      const patch = (p: Partial<Upload>) => setUploads((l) => l.map((u) => (u.id === id ? { ...u, ...p } : u)));
      setUploads((l) => [...l, { id, name: file.name, ratio: 0 }]);
      queue.current = queue.current.then(async () => {
        try {
          await uploadFiles({ dir: path }, [file], (ratio) => patch({ ratio }));
          setUploads((l) => l.filter((u) => u.id !== id));
          setTick((n) => n + 1);
        } catch (e) {
          patch({ error: (e as Error).message });
        }
      });
    }
  }

  async function makeDir(e: FormEvent) {
    e.preventDefault();
    const name = newDir?.trim() ?? '';
    if (!name) return setNewDir(null);
    if (name.includes('/') || name === '.' || name === '..') return setError('폴더 이름에 / 나 . .. 은 못 씀');
    if (dir?.entries.some((x) => x.name === name)) return setError(`이미 있음: ${name}`);
    try {
      await api.driveMkdir(`${path === '/' ? '' : path}/${name}`);
      setNewDir(null);
      setError('');
      setTick((n) => n + 1);
    } catch (err) {
      setError((err as Error).message);
    }
  }
  const crumbs = path.split('/').filter(Boolean);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return dir?.entries.filter((e) => !q || e.name.toLowerCase().includes(q)) ?? [];
  }, [dir, filter]);

  function view(file: DriveEntry) {
    const files = shown.filter((e) => e.type === 'file');
    const views = files.map(viewOf);
    openViewer(views, views[files.indexOf(file)]);
  }

  return (
    <div
      className={`dr-browse${drag ? ' drag' : ''}`}
      onDragOver={(e) => {
        if (!hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        setDrag(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDrag(false);
      }}
      onDrop={(e) => {
        if (!hasFiles(e.dataTransfer)) return;
        e.preventDefault();
        setDrag(false);
        const { files, folders } = droppedFiles(e.dataTransfer);
        upload(files);
        if (folders) setUploads((l) => [...l, { id: ++uploadSeq, name: '폴더', ratio: 0, error: '폴더는 못 올림. 안의 파일을 골라 주세요' }]);
      }}
    >
      <nav className="dr-crumbs" aria-label="드라이브 경로">
        <button type="button" onClick={() => go('/')} disabled={path === '/'}>
          드라이브
        </button>
        {crumbs.map((c, i) => {
          const p = '/' + crumbs.slice(0, i + 1).join('/');
          return (
            <span key={p}>
              /
              <button type="button" onClick={() => go(p)} disabled={p === path}>
                {c}
              </button>
            </span>
          );
        })}
      </nav>
      <div className="dr-bar">
        <input value={filter} onChange={(e) => setFilter(e.target.value)} placeholder="이 폴더에서 이름 찾기" aria-label="이름 찾기" />
        <button type="button" className="st-mini" onClick={() => setTick((n) => n + 1)} title="다시 읽기" aria-label="다시 읽기">
          ↻
        </button>
        <button type="button" className="st-mini" onClick={() => setNewDir(newDir === null ? '' : null)} title="지금 폴더 안에 새 폴더">
          + 폴더
        </button>
        <button type="button" className="st-mini" onClick={() => fileInput.current?.click()} title="지금 폴더에 파일 올리기 (끌어다 놓아도 됨)">
          ⬆ 올리기
        </button>
        <input
          ref={fileInput}
          type="file"
          multiple
          hidden
          aria-label="올릴 파일"
          onChange={(e) => {
            upload([...(e.target.files ?? [])]);
            e.target.value = ''; // 같은 파일을 다시 골라도 되게
          }}
        />
      </div>
      {newDir !== null && (
        <form className="dr-bar" onSubmit={makeDir}>
          <input
            autoFocus
            value={newDir}
            onChange={(e) => setNewDir(e.target.value)}
            onKeyDown={(e) => e.key === 'Escape' && setNewDir(null)}
            placeholder="새 폴더 이름"
            aria-label="새 폴더 이름"
          />
          <button type="submit" className="st-mini">
            만들기
          </button>
        </form>
      )}
      {uploads.length > 0 && (
        <ul className="dr-uploads" aria-label="올리는 중">
          {uploads.map((u) => (
            <li key={u.id} className={u.error ? 'err' : ''}>
              <span className="dr-name" title={u.name}>
                {u.name}
              </span>
              {u.error ? (
                <>
                  <span>{u.error}</span>
                  <button
                    type="button"
                    className="st-mini"
                    onClick={() => setUploads((l) => l.filter((x) => x.id !== u.id))}
                    aria-label="실패 알림 지우기"
                  >
                    ✕
                  </button>
                </>
              ) : (
                <progress value={u.ratio} max={1} aria-label={`${u.name} 올리는 중`} />
              )}
            </li>
          ))}
        </ul>
      )}
      {error && <p className="dr-empty err">{error}</p>}
      <ul className="dr-list">
        {shown.map((e) => (
          <li key={e.path}>
            {e.type === 'dir' ? (
              <button type="button" onClick={() => go(e.path)} title={e.path}>
                <span aria-hidden>📁</span>
                <span className="dr-name">{e.name}</span>
              </button>
            ) : (
              <a
                href={driveFileUrl(e.path)}
                target="_blank"
                rel="noreferrer"
                title={e.path}
                onClick={(ev) => {
                  if (!plainClick(ev)) return;
                  ev.preventDefault();
                  view(e);
                }}
              >
                <span aria-hidden>📄</span>
                <span className="dr-name">{e.name}</span>
                <span className="dr-size">{fmtSize(e.size)}</span>
              </a>
            )}
          </li>
        ))}
        {dir && !shown.length && <li className="dr-empty">{filter ? '찾는 이름 없음' : '비어 있음'}</li>}
        {!dir && !error && <li className="dr-empty">읽는 중…</li>}
      </ul>
    </div>
  );
}

/** 처음 열 때 한 번만 부르면 됨 (안 여는 동안은 서버에 안 물어봄) */
export function mountDrive(el: HTMLElement) {
  createRoot(el).render(<StageDrive />);
}

export function driveChanged(path: string) {
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: path }));
}
