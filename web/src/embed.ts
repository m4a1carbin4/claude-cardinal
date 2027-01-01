// 카디널 콘솔(/console)이 스테이지 오버레이 안 iframe 으로 열린 경우 (/console?embed=1, stage-page/console.ts)
export const OVERLAY_CLOSE = 'cardinal-overlay-close';

/** 주소만 ?embed=1 이고 맨 위 창이면 (새 탭에 붙여 넣기) 보통 콘솔로 동작 */
export const embedded = new URLSearchParams(location.search).has('embed') && window.parent !== window;

/** 스테이지로 돌아가기: 콘솔은 그대로 두고 오버레이만 닫아 달라고 함 */
export const closeOverlay = () => window.parent.postMessage({ type: OVERLAY_CLOSE }, location.origin);

// 콘솔 안 #링크가 방문 기록을 쌓으면 스테이지의 뒤로 가기(= 오버레이 닫기)가 그 기록부터 되돌리므로 바꿔치기로
if (embedded) {
  document.addEventListener('click', (e) => {
    if (e.defaultPrevented || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
    const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>('a[href^="#"]') : null;
    if (!link) return;
    e.preventDefault();
    location.replace(link.href);
  });
}
