// 안 보는 사이(다른 탭·앱) 온 메시지를 탭 제목·앱 배지·알림음으로 알림. 보통 메신저와 같음

export function createNotifier({ sound, baseTitle }: { sound: () => boolean; baseTitle: string }) {
  let unread = 0;

  function show() {
    document.title = unread ? `(${unread}) ${baseTitle}` : baseTitle;
    const nav = navigator as Navigator & { setAppBadge?: (n?: number) => Promise<void>; clearAppBadge?: () => Promise<void> };
    try {
      void (unread ? nav.setAppBadge?.(unread) : nav.clearAppBadge?.())?.catch(() => {});
    } catch {
      // 지원 안 하는 환경
    }
  }
  const clear = () => {
    if (!unread || document.hidden) return;
    unread = 0;
    show();
  };
  document.addEventListener('visibilitychange', clear);
  window.addEventListener('focus', clear);

  // 알림음은 사용자가 한 번 만진 뒤에야 낼 수 있어서 (브라우저 자동재생 제한) 첫 입력에 오디오를 깨워 둠
  let ctx: AudioContext | null = null;
  const wake = () => {
    try {
      ctx ??= new AudioContext();
      void ctx.resume();
    } catch {
      // 오디오 없음
    }
  };
  window.addEventListener('pointerdown', wake, { once: true });
  window.addEventListener('keydown', wake, { once: true });

  function chime() {
    if (!sound() || !ctx || ctx.state !== 'running') return;
    const t = ctx.currentTime;
    [660, 880].forEach((f, i) => {
      const osc = ctx!.createOscillator();
      const gain = ctx!.createGain();
      osc.frequency.value = f;
      gain.gain.setValueAtTime(0.0001, t + i * 0.14);
      gain.gain.exponentialRampToValueAtTime(0.12, t + i * 0.14 + 0.02);
      gain.gain.exponentialRampToValueAtTime(0.0001, t + i * 0.14 + 0.18);
      osc.connect(gain).connect(ctx!.destination);
      osc.start(t + i * 0.14);
      osc.stop(t + i * 0.14 + 0.2);
    });
  }

  return {
    message() {
      if (!document.hidden) return;
      unread += 1;
      show();
      chime();
    },
  };
}
