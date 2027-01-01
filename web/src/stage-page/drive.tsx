// 스테이지 왼쪽 드라이브 패널: 모든 세션 폴더(/sessions/*)와 공용(/shared)을 보고, 올리고, 새 폴더를 만듦 (고치기·지우기는 콘솔 드라이브 탭에서).
// 경로 검사(드라이브 밖으로 못 나감)는 서버 /api/drive 가 그대로 함
import { useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { createRoot } from 'react-dom/client';
import { api, driveFileUrl, uploadFiles } from '../api';
import { fmtSize } from '../format';
import type { DriveDir, DriveEntry } from '../types';
import { droppedFiles, hasFiles } from './files';

const TEXT_BYTES = 2 * 1024 * 1024; // 서버 MAX_TEXT_BYTES
const TEXT_SHOWN = 200_000; // 화면에 그리는 글자 수
const CHANGED = 'stage-drive-changed';

type Kind = 'image' | 'video' | 'audio' | 'pdf' | 'text' | 'none';

function kindOf(e: DriveEntry): Kind {
  const t = e.content_type ?? '';
  if (t.startsWith('image/')) return 'image';
  if (t.startsWith('video/') && !/\.ts$/i.test(e.name)) return 'video'; // .ts 는 타입스크립트로 봄
  if (t.startsWith('audio/')) return 'audio';
  // PDF 를 못 그리는 브라우저(안드로이드)는 미리보기를 여는 순간 파일을 받아 버림
  if (t === 'application/pdf') return navigator.pdfViewerEnabled === false ? 'none' : 'pdf';
  // 나머지는 글로 읽어 보고, UTF-8 이 아니면 서버가 거절함
  return (e.size ?? 0) <= TEXT_BYTES ? 'text' : 'none';
}

function TextPreview({ entry }: { entry: DriveEntry }) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    let off = false;
    api.driveReadText(entry.path).then(
      (r) => !off && setText(r.content),
      (e) => !off && setError((e as Error).message),
    );
    return () => {
      off = true;
    };
  }, [entry.path, entry.mtime]);
  if (error) return <p className="dr-empty">미리보기 안 됨: {error}</p>;
  if (text === null) return <p className="dr-empty">읽는 중…</p>;
  return (
    <>
      <pre className="dr-text">{text.slice(0, TEXT_SHOWN)}</pre>
      {text.length > TEXT_SHOWN && <p className="dr-empty">앞부분만 보여 줌. 전체는 새 탭으로 열기</p>}
    </>
  );
}

function Preview({ entry, onClose }: { entry: DriveEntry; onClose: () => void }) {
  const kind = kindOf(entry);
  // 같은 경로를 덮어써도 새 내용이 보이게
  const src = `${driveFileUrl(entry.path)}&v=${entry.mtime}`;
  return (
    <div className="dr-preview">
      <div className="dr-bar">
        <button type="button" className="st-mini" onClick={onClose}>
          ← 목록
        </button>
        <span className="dr-name" title={entry.path}>
          {entry.name}
        </span>
        <a className="st-mini" href={driveFileUrl(entry.path)} target="_blank" rel="noreferrer" title="새 탭으로 열기">
          ↗
        </a>
        <a className="st-mini" href={driveFileUrl(entry.path, true)} title="받기">
          ⬇
        </a>
      </div>
      <div className="dr-view" data-kind={kind}>
        {kind === 'image' && <img src={src} alt={entry.name} />}
        {kind === 'video' && <video src={src} controls playsInline />}
        {kind === 'audio' && <audio src={src} controls />}
        {kind === 'pdf' && <iframe src={src} title={entry.name} />}
        {kind === 'text' && <TextPreview entry={entry} />}
        {kind === 'none' && <p className="dr-empty">미리보기 없음 ({fmtSize(entry.size)}). 받아서 보세요</p>}
      </div>
    </div>
  );
}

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
  const [open, setOpen] = useState<DriveEntry | null>(null);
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
        setOpen((o) => (o ? (d.entries.find((e) => e.path === o.path) ?? o) : o));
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

  if (open) return <Preview entry={open} onClose={() => setOpen(null)} />;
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
            <button type="button" onClick={() => (e.type === 'dir' ? go(e.path) : setOpen(e))} title={e.path}>
              <span aria-hidden>{e.type === 'dir' ? '📁' : '📄'}</span>
              <span className="dr-name">{e.name}</span>
              {e.type === 'file' && <span className="dr-size">{fmtSize(e.size)}</span>}
            </button>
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
