// 입력창에 붙인 파일: 고르기·끌어다 놓기·붙여 넣기 → 칩으로 보여 주고, 보낼 때 올림 (드라이브 stage-uploads/in/…)
import { uploadStageFiles, type StageUpload } from '../api';
import { fmtSize } from '../format';
import { droppedFiles, hasFiles, pastedFiles } from './files';

interface Item {
  file: File;
  preview: string | null; // 그림이면 object URL
  sent?: { channel: string; upload: StageUpload }; // 올렸는데 말을 못 보냈으면 다시 올리지 않음
}

export interface Attach {
  /** 보낼 파일 수. 올리는 중이면 0 (그 사이 한 말은 글만 먼저 감) */
  readonly ready: number;
  setLimits(limits: { max_files: number; max_bytes: number }): void;
  /** 올리고 경로를 돌려줌. 말까지 보낸 뒤 done() 을 부르면 칩을 비움. 실패하면 칩은 그대로 */
  upload(channel: string): Promise<{ files: StageUpload[]; done(): void }>;
}

export function mountAttach(list: HTMLElement, button: HTMLElement, picker: HTMLInputElement, input: HTMLElement): Attach {
  let items: Item[] = [];
  let limits = { max_files: 10, max_bytes: 10 * 1024 * 1024 };
  let problem = '';
  let bar: HTMLProgressElement | null = null; // 올리는 중이면 있음

  function drop(gone: Item[]) {
    for (const i of gone) if (i.preview) URL.revokeObjectURL(i.preview);
    items = items.filter((i) => !gone.includes(i));
  }

  function render() {
    list.replaceChildren(
      ...items.map((item) => {
        const li = document.createElement('li');
        if (item.preview) {
          const img = document.createElement('img');
          img.src = item.preview;
          img.alt = '';
          li.append(img);
        } else li.append('📄');
        const name = document.createElement('span');
        name.className = 'name';
        name.textContent = name.title = item.file.name;
        const size = document.createElement('small');
        size.textContent = fmtSize(item.file.size);
        const x = document.createElement('button');
        x.type = 'button';
        x.textContent = '✕';
        x.disabled = !!bar;
        x.setAttribute('aria-label', `${item.file.name} 빼기`);
        x.addEventListener('click', () => {
          drop([item]);
          problem = '';
          render();
        });
        li.append(name, size, x);
        return li;
      }),
    );
    // 칩이 많으면 목록이 스크롤되므로 진행·이유는 맨 위에
    if (bar) {
      const li = document.createElement('li');
      li.className = 'wide';
      li.append(bar);
      list.prepend(li);
    }
    if (problem) {
      const li = document.createElement('li');
      li.className = 'wide err';
      li.setAttribute('role', 'alert');
      li.textContent = problem;
      list.prepend(li);
    }
    list.hidden = !list.children.length;
  }

  function add(files: File[], folders = 0) {
    const big = files.filter((f) => f.size > limits.max_bytes);
    const fit = files.filter((f) => f.size <= limits.max_bytes);
    const room = Math.max(0, limits.max_files - items.length);
    for (const file of fit.slice(0, room)) {
      items.push({ file, preview: file.type.startsWith('image/') ? URL.createObjectURL(file) : null });
    }
    problem = [
      big.length && `${fmtSize(limits.max_bytes)} 보다 커서 못 붙임: ${big.map((f) => f.name).join(', ')} (드라이브에 올려 주세요)`,
      fit.length > room && `한 번에 ${limits.max_files}개까지 붙일 수 있음`,
      folders && '폴더는 못 붙임. 안의 파일을 골라 주세요',
    ].filter(Boolean).join(' · ');
    render();
  }

  button.addEventListener('click', () => picker.click());
  picker.addEventListener('change', () => {
    add([...(picker.files ?? [])]);
    picker.value = ''; // 같은 파일을 다시 골라도 되게
    input.focus();
  });

  document.addEventListener('paste', (e) => {
    const t = e.target;
    if (t !== input && t instanceof Element && t.closest('input, textarea, [contenteditable]')) return;
    const files = pastedFiles(e.clipboardData);
    if (!files.length) return;
    e.preventDefault();
    add(files);
  });

  // 드라이브 패널 위에 놓은 것은 그 폴더에 올라감 (drive.tsx 가 먼저 받음). 나머지는 어디에 놓아도 첨부
  const overDrive = (e: DragEvent) => e.target instanceof Element && !!e.target.closest('#drive-panel');
  let leave: number | undefined;
  window.addEventListener('dragover', (e) => {
    if (e.defaultPrevented || !hasFiles(e.dataTransfer)) return;
    e.preventDefault(); // 안 막으면 놓았을 때 브라우저가 그 파일을 열어 페이지가 사라짐
    if (overDrive(e)) {
      e.dataTransfer!.dropEffect = 'none';
      return;
    }
    document.body.classList.add('dropping');
    clearTimeout(leave); // 끄는 동안 dragover 가 계속 오므로, 끊기면 나간 것
    leave = window.setTimeout(() => document.body.classList.remove('dropping'), 300);
  });
  window.addEventListener('drop', (e) => {
    document.body.classList.remove('dropping');
    if (e.defaultPrevented || !hasFiles(e.dataTransfer)) return;
    e.preventDefault();
    if (overDrive(e)) return;
    const { files, folders } = droppedFiles(e.dataTransfer!);
    add(files, folders);
  });

  return {
    get ready() {
      return bar ? 0 : items.length;
    },
    setLimits(next) {
      limits = next;
    },
    async upload(channel) {
      const batch = [...items];
      const todo = batch.filter((i) => i.sent?.channel !== channel);
      const progress = document.createElement('progress');
      progress.setAttribute('aria-label', '파일 올리는 중');
      bar = progress;
      problem = '';
      render();
      try {
        if (todo.length) {
          const saved = await uploadStageFiles(channel, todo.map((i) => i.file), (ratio) => (progress.value = ratio));
          todo.forEach((i, n) => (i.sent = { channel, upload: saved[n] }));
        }
      } catch (e) {
        problem = `못 올림: ${(e as Error).message}`;
        throw e;
      } finally {
        bar = null;
        render();
      }
      return {
        files: batch.map((i) => i.sent!.upload),
        done() {
          drop(batch);
          render();
        },
      };
    },
  };
}
