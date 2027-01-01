// 끌어다 놓거나 붙여 넣은 파일 꺼내기 (입력창 첨부와 드라이브 패널이 같이 씀)
export const hasFiles = (dt: DataTransfer | null) => !!dt?.types.includes('Files');

/** 놓은 것 중 파일만. 폴더는 브라우저가 내용 없는 파일처럼 줘서 올리면 실패하므로 개수만 셈 */
export function droppedFiles(dt: DataTransfer): { files: File[]; folders: number } {
  const files: File[] = [];
  let folders = 0;
  for (const item of dt.items) {
    if (item.kind !== 'file') continue;
    if (item.webkitGetAsEntry?.()?.isDirectory) {
      folders++;
      continue;
    }
    const f = item.getAsFile();
    if (f) files.push(f);
  }
  return { files, folders };
}

/** 붙여 넣은 파일. 문서·표에서 복사하면 글과 함께 그 그림도 오는데, 그때는 글을 붙이려는 것이므로 넘김 */
export function pastedFiles(dt: DataTransfer | null): File[] {
  if (!dt || (dt.types.includes('text/plain') && dt.types.includes('text/html'))) return [];
  return [...dt.files];
}
