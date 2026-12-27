import type { RouteInput } from '../types';

export const emptyRoute = (): RouteInput => ({ platform: '*', channel: null, trigger: null, match: 'prefix', auto_reply: false, allow_bots: false, history: 0, history_source: 'slack', allow_send: false });

// 라우트 하나 입력 (채널명 + 트리거 + 매칭 방식 + 자동 답장 + 봇 메시지)
export function RouteFields({ value, onChange }: { value: RouteInput; onChange: (r: RouteInput) => void }) {
  const set = (patch: Partial<RouteInput>) => onChange({ ...value, ...patch });
  // 직접 보내기는 플랫폼과 채널이 정해진 라우트에서만
  const canSend = value.platform !== '*' && !!value.channel?.replace(/^[#\s]+/, '');
  return (
    <div className="route-fields">
      <label>
        플랫폼
        <select value={value.platform} onChange={(e) => set({ platform: e.target.value as RouteInput['platform'] })}>
          <option value="*">모든 채널 (스테이지 빼고)</option>
          <option value="discord">discord</option>
          <option value="slack">slack</option>
          <option value="stage">stage (스테이지)</option>
          <option value="local">local</option>
        </select>
      </label>
      <label>
        채널 (이름/ID)
        <input value={value.channel ?? ''} placeholder={value.platform === 'stage' ? 'claude | agy | codex' : '비우면 아무 채널'} onChange={(e) => set({ channel: e.target.value || null })} />
      </label>
      <label>
        매칭
        <select value={value.match} onChange={(e) => set({ match: e.target.value as RouteInput['match'] })}>
          <option value="prefix">prefix (트리거로 시작)</option>
          <option value="contains">contains (포함)</option>
          <option value="regex">regex</option>
          <option value="mention">@봇 멘션</option>
        </select>
      </label>
      <label>
        트리거
        <input
          value={value.trigger ?? ''}
          placeholder={value.match === 'mention' ? '멘션은 트리거 안 씀' : '예: !ask (비우면 모든 메시지)'}
          disabled={value.match === 'mention'}
          onChange={(e) => set({ trigger: e.target.value || null })}
        />
      </label>
      <label className="check">
        <input type="checkbox" checked={value.auto_reply} onChange={(e) => set({ auto_reply: e.target.checked })} />
        턴 끝나면 자동 답장
      </label>
      <label className="check" title="웹훅·알림 연동 같은 다른 봇·앱 메시지. 이 봇 자신은 항상 빼고 받음">
        <input type="checkbox" checked={value.allow_bots} onChange={(e) => set({ allow_bots: e.target.checked })} />
        다른 봇 메시지도 받기
      </label>
      <label title="에이전트가 이벤트가 온 채널의 지난 대화를 한 번에 이만큼까지 직접 불러올 수 있음 (0 = 못 불러옴, 최대 100). 자동으로 붙지는 않음">
        이전 대화 불러오기 (최대 개수)
        <input
          type="number"
          min={0}
          max={100}
          value={value.history}
          onChange={(e) => set({ history: Math.max(0, Math.min(100, Math.floor(Number(e.target.value) || 0))) })}
        />
      </label>
      <label className="check" title="이 세션이 이벤트 답장과 별개로, 이 라우트에 적힌 채널로 직접 새 메시지를 보낼 수 있음 (router_send). 플랫폼과 채널을 정해야 켤 수 있음">
        <input
          type="checkbox"
          checked={value.allow_send && canSend}
          disabled={!canSend}
          onChange={(e) => set({ allow_send: e.target.checked })}
        />
        이 채널로 직접 보내기 허용
      </label>
      <label title="슬랙: 슬랙에서 직접 가져옴 (연결 전 대화·스레드 포함, 앱에 history 읽기 권한 필요, 안 되면 카디널 기록으로). 카디널 기록: 서버가 받아 둔 것만">
        이전 대화 출처
        <select
          value={value.history_source}
          disabled={value.history === 0}
          onChange={(e) => set({ history_source: e.target.value as RouteInput['history_source'] })}
        >
          <option value="slack">플랫폼에서 직접 (슬랙)</option>
          <option value="db">카디널 기록만</option>
        </select>
      </label>
    </div>
  );
}
