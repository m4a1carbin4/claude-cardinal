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

interface ChannelPort {
  postMessage(channel: string): void;
  onmessage: ((e: { data: string }) => void) | null;
}
const port = () => (window as Window & { CardinalChannel?: ChannelPort }).CardinalChannel;

/** 보고 있는 채널을 앱에 알린다. 앱은 그 채널의 답변 알림을 띄우지 않는다. */
export const appChannel = (channel: string) => port()?.postMessage(channel);

/** 앱에서 답변 알림을 누르면 그 채널을 연다 */
export function onAppChannel(open: (channel: string) => void) {
  const p = port();
  if (p) p.onmessage = (e) => open(e.data);
}

/** 주소의 ?channel= (앱이 꺼진 채 알림을 눌렀을 때). 새로고침하면 다시 쓰지 않게 지운다. */
export function takeUrlChannel(): string | null {
  const url = new URL(location.href);
  const channel = url.searchParams.get('channel');
  if (channel === null) return null;
  url.searchParams.delete('channel');
  history.replaceState(null, '', url);
  return channel;
}
