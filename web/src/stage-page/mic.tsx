import { createRoot } from 'react-dom/client';
import { StageVoice } from './voice';

export { setPlayback, setReplying } from './voice';

// 음성 입력. 최종 모델·언어·바로 보내기는 메인 화면 대화 탭과 같이 씀 (localStorage cardinal.asr),
// 듣는 방식(버튼 / 누르는 동안 / 계속 듣기, 호출어)은 스테이지만 (cardinal.stage.voice). onWake: 이름만 불렀을 때.
// onText 는 보냈으면 true (확인음, cue.ts)
export function mountMic(
  host: HTMLElement,
  onText: (text: string, send: boolean) => boolean,
  onWake?: () => void,
): void {
  createRoot(host).render(<StageVoice onText={onText} onWake={onWake} />);
}
