// TinyASR 배포물 목록. 코드·모델 모두 GPL-3.0-or-later 라 저장소·빌드·서버에 넣지 않고,
// 사용자가 고르면 브라우저가 공식 배포처의 고정된 리비전에서 직접 받는다. 크기와 SHA-256 이 맞아야만 실행한다.
export interface PackFile {
  url: string;
  size: number;
  sha256: string;
}

const HF = 'https://huggingface.co/TelegramMessenger/TinyASR/resolve/7a22af6ecb5b28aab96afb92be6b528b079a4d7d/models/';
const GITHUB = 'https://raw.githubusercontent.com/dkaraush/tinyasr/39021c5372df3d311c9968583c60331e03ab097b/web/';

const model = (name: string, size: number, sha256: string): PackFile => ({ url: HF + name + '.gz', size, sha256 });

export const TINYASR_WASM: PackFile = {
  url: GITHUB + 'tinyasr.wasm', size: 885977,
  sha256: 'feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7',
};
export const TINYASR_WASM_RELAXED: PackFile = {
  url: GITHUB + 'tinyasr-relaxed.wasm', size: 881201,
  sha256: '02f5b68c069a71596817992adfdfeb1657e979b39fdb9463c48ecbef7acf1e1d',
};
export const TINYASR_VAD = model('silero_vad.onnx', 1936861, '4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13');
export const TINYLID = model('tinylid.bin', 3877996, '40237963d6012b31ac8a62a3efe887f0a1a1a07ed6dd99bf0b3e48b739029876');

export const TINYASR_PACKS = {
  ko: model('ko.tzf', 37771646, '90628502ceb88b0d06f7d47a0d01f2a2c5be7ff5df940050c8a58837396a24f0'),
  'en-ru-uk': model('en-ru-uk.tzf', 33400935, '5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53'),
  ja: model('ja.tzf', 38764152, 'a45ae9ceefd835f445129186d305162ee40a2c7603b2c8bd762e4a51cbb303d7'),
  zh: model('zh.tzf', 37248428, '533cd1ccf30fc6f4e0308dfa81f80f0323bacc51a927c1850a24e7a8e176bb59'),
  'en-es-it-pt': model('en-es-it-pt.tzf', 32201841, '7f2dcfcf16abd076769291aff538afa48ae08697c1ec69b90c7b9896f28b2e20'),
  'fr-de': model('fr-de.tzf', 32274593, 'bad824503ae2250abab9004e36e863746e540209e01200a2294314e185a6b226'),
  vi: model('vi.tzf', 36794068, '57435cb0ccc03aabd571b15fe550dcb5474f7abc75d4e7f541aaa7d5cf6d25fe'),
  ar: model('ar.tzf', 31288180, 'ab77dcb6a17fd2b4b0d0ecf1534f6b1147ab28dbabcd6e5a4c4340bdd5eeb4e3'),
  el: model('el.tzf', 35845004, 'd3f8672c1908d2bcc34c92ee33b32ea89deea0c0e94559b923d5b4a7f3cc2361'),
  'nl-sv-no-da-is-af': model('nl-sv-no-da-is-af.tzf', 38278216, 'f3953e13b986071c11fc333ae6d9ca973fc0a67e9364fb5203e4ac7082e8d234'),
  'pl-cs-sk': model('pl-cs-sk.tzf', 31813763, '66ecf9a7b787e9dc77e8b1eb56357e38f309101ea8c531825b34961f8da891fd'),
} satisfies Record<string, PackFile>;

export type TinyPack = keyof typeof TINYASR_PACKS;

export interface TinyLanguage {
  code: string; // 언어팩 안의 언어 코드. 인식 한 번에 하나만 줄 수 있다
  pack: TinyPack;
}

// 설정의 언어 이름(ASR_LANGUAGES) → TinyASR 언어
export const TINYASR_LANGUAGES: Record<string, TinyLanguage> = {
  korean: { code: 'ko', pack: 'ko' },
  english: { code: 'en', pack: 'en-ru-uk' },
  japanese: { code: 'ja', pack: 'ja' },
  chinese: { code: 'zh-Hans', pack: 'zh' },
  spanish: { code: 'es', pack: 'en-es-it-pt' },
  french: { code: 'fr', pack: 'fr-de' },
  german: { code: 'de', pack: 'fr-de' },
  russian: { code: 'ru', pack: 'en-ru-uk' },
  vietnamese: { code: 'vi', pack: 'vi' },
  arabic: { code: 'ar', pack: 'ar' },
  greek: { code: 'el', pack: 'el' },
  italian: { code: 'it', pack: 'en-es-it-pt' },
  dutch: { code: 'nl', pack: 'nl-sv-no-da-is-af' },
  polish: { code: 'pl', pack: 'pl-cs-sk' },
  portuguese: { code: 'pt', pack: 'en-es-it-pt' },
};

export const TINYLID_CANDIDATES = Object.values(TINYASR_LANGUAGES).map((l) => l.code).join(',');
export const languageOfCode = (code: string) => Object.values(TINYASR_LANGUAGES).find((l) => l.code === code);

// 자동 감지가 아직 확신이 없을 때 쓰는 언어: 브라우저 언어, 없으면 한국어
export function fallbackLanguage(locale: string): TinyLanguage {
  const base = locale.slice(0, 2).toLowerCase();
  return Object.values(TINYASR_LANGUAGES).find((l) => l.code.split('-')[0] === base) ?? TINYASR_LANGUAGES.korean;
}

// 준비 상태를 구분하는 이름. 같은 팩을 쓰는 언어끼리(영어·러시아어)는 다시 받지 않는다
export const tinyPackOf = (language: string): TinyPack | 'auto' => TINYASR_LANGUAGES[language]?.pack ?? 'auto';

export function tinyDownloadMB(language: string, locale: string): number {
  const pack = (TINYASR_LANGUAGES[language] ?? fallbackLanguage(locale)).pack;
  const auto = tinyPackOf(language) === 'auto' ? TINYLID.size : 0;
  return Math.round((TINYASR_WASM_RELAXED.size + TINYASR_VAD.size + TINYASR_PACKS[pack].size + auto) / 1e6);
}
