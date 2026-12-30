// 웹 터미널의 복사·붙여넣기 창 (클립보드 API 를 못 쓰거나 터치로 선택할 수 없을 때)
import { useRef, useState } from 'react';

// 화면 텍스트를 기기의 기본 선택 기능(길게 누르기)으로 골라 복사
export function CopyDialog({ text, onCopy, onClose }: { text: string; onCopy: (text: string) => void; onClose: () => void }) {
  const area = useRef<HTMLTextAreaElement>(null);
  const copy = () => {
    const ta = area.current;
    const picked = ta ? ta.value.slice(ta.selectionStart, ta.selectionEnd) : '';
    onCopy(picked || text);
  };
  return (
    <div
      className="modal-back term-clip"
      onMouseDown={(e) => e.target === e.currentTarget && onClose()}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-label="화면 텍스트 복사">
        <div className="modal-head">
          <h2>화면 텍스트 복사</h2>
          <button type="button" className="ghost" onClick={onClose}>닫기</button>
        </div>
        <p className="muted">필요한 부분을 선택하고 복사. 선택하지 않으면 전체를 복사함. 지난 출력은 먼저 스크롤해서 띄우면 됨.</p>
        <textarea ref={area} className="term-clip-text" readOnly rows={12} defaultValue={text} spellCheck={false} />
        <div className="modal-foot">
          {/* 누를 때 텍스트 선택이 풀리지 않게 */}
          <button type="button" className="primary" onMouseDown={(e) => e.preventDefault()} onClick={copy}>복사</button>
        </div>
      </div>
    </div>
  );
}

// 클립보드를 직접 읽을 수 없을 때: 사용자가 여기에 붙여넣고 보냄
export function PasteDialog({ onSend, onClose }: { onSend: (text: string) => void; onClose: () => void }) {
  const [text, setText] = useState('');
  return (
    <div
      className="modal-back term-clip"
      onMouseDown={(e) => e.target === e.currentTarget && !text && onClose()}
      onKeyDown={(e) => e.key === 'Escape' && onClose()}
    >
      <div className="modal" role="dialog" aria-modal="true" aria-label="터미널에 붙여넣기">
        <div className="modal-head">
          <h2>터미널에 붙여넣기</h2>
          <button type="button" className="ghost" onClick={onClose}>닫기</button>
        </div>
        <p className="muted">이 접속에서는 클립보드를 바로 읽을 수 없음 (HTTPS 가 아니거나 권한 거부). 아래에 붙여넣고 보내기.</p>
        <textarea
          className="term-clip-text"
          autoFocus
          rows={8}
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder="여기를 길게 눌러 붙여넣기"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
        />
        <div className="modal-foot">
          <button type="button" className="primary" disabled={!text} onClick={() => onSend(text)}>터미널로 보내기</button>
        </div>
      </div>
    </div>
  );
}
