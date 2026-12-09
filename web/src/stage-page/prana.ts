import type { CharacterDef, SpineModel } from '../stage';

// 게임(Blue Archive NP0035_spr)에서 추출한 프라나 리소스. 저장소엔 없고 서버가 CARDINAL_STAGE_ASSETS/prana_spr 에서 내려줌. 재배포 금지
const BASE = '/stage-assets/prana_spr';

// 셋업 포즈 범위 x -620..534, y -848..1368 → 아로나와 같은 허벅지 위 구도
const FRAME = { x: -620, y: -200, width: 1200, height: 1620 };

const PRANA_EXPR_IDS = [...Array.from({ length: 21 }, (_, i) => String(i).padStart(2, '0')), '99'];
const PRANA_EXPR_SET = new Set(PRANA_EXPR_IDS);

// 아로나 전용 표정 번호(21~32)가 와도 프라나의 가까운 표정(00~20, 99)으로 자연스럽게 매핑
const PRANA_EMOTION_FALLBACK: Record<number, string> = {
  21: '15', // 설렘 → 온화한 미소
  22: '19', // 결의 → 진지함
  23: '99', // 졸음 → 눈 감음
  24: '14', // 하품 → 나른/눈 감음
  25: '08', // 깨달음 → 반짝임
  26: '04', // 시큰둥 → 무표정/반눈
  27: '05', // 투덜 → 뾰로통
  28: '07', // 경악 → 크게 놀람
  29: '12', // 어지러움+홍조
  30: '10', // 어지러움+땀
  31: '18', // 밝게 말하기
  32: '16', // 활짝 웃음 → 눈웃음
};

export function pranaEmotion(emotion: number): string {
  const padded = String(emotion).padStart(2, '0');
  if (PRANA_EXPR_SET.has(padded)) return padded;
  return PRANA_EMOTION_FALLBACK[emotion] ?? '00';
}

export const pranaModel: SpineModel = {
  skeleton: `${BASE}/NP0035_spr.skel`,
  atlas: `${BASE}/NP0035_spr.atlas`,
  frame: FRAME,
  defaultMix: 0.2,
  // 번들 클립 설정(NP0035_spr-NN): 표정(00~20, 99)은 트랙 1 에서 크로스페이드 없이 반복, 깜빡임은 트랙 2
  clips: {
    Idle_01: { track: 0 },
    ...Object.fromEntries(PRANA_EXPR_IDS.map((n) => [n, { track: 1, mix: 0 }])),
    Eye_Close_01: { track: 2, mix: 0 },
  },
  baseExpression: '00',
  reactionMs: 2400,
  blink: { clip: 'Eye_Close_01', track: 2, delay: [2.8, 5.0], extraLoops: [0, 1] },
  // NP0035_spr 번들의 표정별 nameSetting (슬롯: Mouth_01)
  mouth: {
    slot: 'Mouth_01',
    closed: 'Mouth_01',
    open: 'Mouth_02',
    byExpression: {
      '03': { closed: 'Mouth_03', open: 'Mouth_12' },
      '12': { closed: 'Mouth_10', open: 'Mouth_05' },
      '13': { closed: 'Mouth_10', open: 'Mouth_11' },
      '15': { closed: 'Mouth_03', open: 'Mouth_12' },
      '16': { closed: 'Mouth_03', open: 'Mouth_12' },
      '17': { closed: 'Mouth_03', open: 'Mouth_12' },
      '18': { closed: 'Mouth_03', open: 'Mouth_12' },
      '20': { closed: 'Mouth_03', open: 'Mouth_12' },
    },
  },
  gestures: {
    // NP0035_spr 에는 Look_01_A 가 없어 Look_01_M / LookEnd_01_M 단일 트랙 사용
    look: { bone: 'Touch_Eye_Key', hold: ['Look_01_M'], release: ['LookEnd_01_M'], radius: 140 },
    pat: {
      bone: 'Touch_Point_Key',
      hold: ['Pat_01_M', 'Pat_01_A'],
      release: ['PatEnd_01_M', 'PatEnd_01_A'],
      radius: 90,
      follow: 'relative',
      axis: 'xy',
    },
  },
};

// 영역은 프레임 기준 0–1 좌표: Halo_root(67,1161) → (0.57, 0.16), Head_Rot(-11,890) → (0.51, 0.33)
export const pranaCharacter: CharacterDef = {
  id: 'prana',
  name: '프라나',
  reactionCooldownMs: 800,
  zones: [
    { id: 'halo', priority: 3, shape: { type: 'ellipse', cx: 0.57, cy: 0.16, rx: 0.13, ry: 0.05 } },
    { id: 'head', priority: 2, shape: { type: 'ellipse', cx: 0.5, cy: 0.31, rx: 0.2, ry: 0.135 } },
    { id: 'body', shape: { type: 'rect', x: 0.27, y: 0.45, w: 0.46, h: 0.55 } },
  ],
  gestures: [
    { zone: 'head', gesture: 'pat', dialogue: [{ text: '…감사합니다, 선생님. 시스템 효율이 안정되었습니다.' }] },
    { zone: null, gesture: 'look' },
  ],
  reactions: [
    { id: 'halo-tap', zone: 'halo', clip: '04', cooldownMs: 2500, dialogue: [{ text: '선생님, 헤일로 접촉은 권장하지 않습니다.' }] },
    { id: 'body-tap', zone: 'body', clip: '02', dialogue: [{ text: '부르셨습니까, 선생님?' }] },
  ],
  idle: { cap: 1, clips: [{ clip: 'Idle_01' }] },
  look: {
    mode: 'hover',
    anchor: { x: 0.5, y: 0.33 },
    head: { factor: 2, speed: 4, min: { x: -1, y: -1 }, max: { x: 1, y: 1 } },
    eye: { factor: 2.5, speed: 8, min: { x: -1, y: -1 }, max: { x: 1, y: 1 } },
    body: { factor: 1, speed: 2, min: { x: -1, y: -1 }, max: { x: 1, y: 1 } },
  },
  greeting: [{ text: '프라나, 대기 중입니다. 지시를 말씀해 주세요, 선생님.' }],
};
