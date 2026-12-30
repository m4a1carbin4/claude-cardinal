// 안드로이드 앱(mobile/)에 음성을 쓰는 중인지 알린다. 앱은 그동안 화면이 꺼져도 페이지와 마이크를 살려 둔다.
// 브라우저에는 CardinalApp 이 없어서 아무 일도 하지 않는다.
type Use = 'mic' | 'reply' | 'playback';

const uses = new Set<Use>();

export function appVoice(use: Use, on: boolean) {
  const app = (window as Window & { CardinalApp?: { postMessage(message: string): void } }).CardinalApp;
  if (!app) return;
  if (on) uses.add(use);
  else if (!uses.delete(use)) return;
  // 마이크 권한을 받기 전의 신호는 앱이 넘기므로, 쓰기 시작할 때마다 다시 알린다
  if (on || !uses.size) app.postMessage(on ? 'active' : 'idle');
}
