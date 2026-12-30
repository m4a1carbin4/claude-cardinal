// 스테이지 왼쪽 드라이브 패널: 모든 세션 폴더(/sessions/*)와 공용(/shared)을 보고 미리보기만 함 (고치기는 카디널 드라이브 탭에서).
// 경로 검사(드라이브 밖으로 못 나감)는 서버 /api/drive 가 그대로 함
import { useEffect, useMemo, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { api, driveFileUrl } from '../api';
import { fmtSize } from '../format';
import type { DriveDir, DriveEntry } from '../types';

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

function StageDrive() {
  const [path, setPath] = useState('/');
  const [dir, setDir] = useState<DriveDir | null>(null);
  const [error, setError] = useState('');
  const [filter, setFilter] = useState('');
  const [open, setOpen] = useState<DriveEntry | null>(null);
  const [tick, setTick] = useState(0);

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
    setPath(p);
  };
  const crumbs = path.split('/').filter(Boolean);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return dir?.entries.filter((e) => !q || e.name.toLowerCase().includes(q)) ?? [];
  }, [dir, filter]);

  if (open) return <Preview entry={open} onClose={() => setOpen(null)} />;
  return (
    <>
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
      </div>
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
    </>
  );
}

/** 처음 열 때 한 번만 부르면 됨 (안 여는 동안은 서버에 안 물어봄) */
export function mountDrive(el: HTMLElement) {
  createRoot(el).render(<StageDrive />);
}

export function driveChanged(path: string) {
  window.dispatchEvent(new CustomEvent(CHANGED, { detail: path }));
}
