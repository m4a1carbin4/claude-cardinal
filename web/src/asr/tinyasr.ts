// TinyASR (INT4 Zapformer, WASM SIMD) 연결부. 공개 C API(include/tinyasr.h, tinylid.h)만 호출한다.
// 단일 스레드 빌드를 쓰므로 SharedArrayBuffer(COOP/COEP) 가 필요 없다.
//  실시간  발화 중에는 스트리밍 세션으로 표시하고, 끝나면 전체 문맥 패스로 한 번 더 읽어 확정
//  일반    끝난 녹음을 전체 문맥 패스로 한 번에
import { downloadVerified } from './download.ts';
import {
  fallbackLanguage,
  languageOfCode,
  type PackFile,
  TINYASR_LANGUAGES,
  TINYASR_PACKS,
  TINYASR_VAD,
  TINYASR_WASM,
  TINYASR_WASM_RELAXED,
  type TinyLanguage,
  type TinyPack,
  TINYLID,
  TINYLID_CANDIDATES,
} from './tinyasr-packs.ts';

type Progress = (loaded: number, total: number, temporary?: boolean) => void;

export interface Word {
  text: string;
  join?: boolean; // 앞 단어와 붙여 씀 (한국어·중국어의 글자 단위)
}
export type TinyEvent =
  | { type: 'commit' | 'replace'; words: Word[] }
  | { type: 'partial'; open: Word[]; tail: Word[] }
  | { type: 'eou' };

export const wordsToText = (words: Word[]) =>
  words.reduce((text, w) => text + (text && !w.join ? ' ' : '') + w.text, '').trim();

// 세션 이벤트 → 지금 화면에 보일 글. commit 은 쌓이고 partial 은 매번 바뀐다
export class LiveTranscript {
  private committed: Word[] = [];
  private open: Word[] = [];

  apply(events: TinyEvent[]) {
    for (const e of events) {
      if (e.type === 'commit') this.committed.push(...e.words);
      else if (e.type === 'replace') this.committed = e.words;
      else if (e.type === 'partial') this.open = [...e.open, ...e.tail];
    }
  }

  get text() {
    return wordsToText([...this.committed, ...this.open]);
  }
}

interface Exports {
  memory: WebAssembly.Memory;
  tinyasr_alloc(n: number): number;
  tinyasr_dealloc(p: number, n: number): void;
  tinyasr_clock(): number;
  tinyasr_load(asr: number, asrLen: number, vad: number, vadLen: number, err: number, errLen: number): number;
  tinyasr_free(m: number): void;
  tinyasr_session_new(m: number, lang: number, clock: number, beam: number, lowCpu: number, err: number, errLen: number): number;
  tinyasr_session_push(s: number, pcm: number, n: number): number;
  tinyasr_session_finish(s: number): number;
  tinyasr_session_free(s: number): void;
  tinyasr_file_new(m: number, lang: number, beam: number, err: number, errLen: number): number;
  tinyasr_file_push(f: number, pcm: number, n: number): void;
  tinyasr_file_finish(f: number): void;
  tinyasr_file_next(f: number): number;
  tinyasr_file_free(f: number): void;
  tinylid_load(p: number, n: number): number;
  tinylid_set_vad(m: number, p: number, n: number): number;
  tinylid_detect(m: number, pcm: number, n: number, candidates: number, out: number, outLen: number, p: number): number;
}

const SR = 16_000;
const BEAM = 0; // 라이브러리 기본값 (전체 문맥 패스 beam 4)
const FILE_CHUNK = 5 * SR;
// 세션을 마무리하는 것보다 전체 문맥 패스로 다시 읽는 편이 짧은 발화에서 훨씬 빠르다 (3.5초: 0.9초 → 0.3초).
// 길면 반대이므로 세션이 이미 확정한 결과를 쓴다.
const REREAD_MAX = 30 * SR;
const MAX_LAG_MS = 1500; // 기기가 실시간을 못 따라가면 이번 마디는 표시를 멈추고 끝에서만 인식

// 자동 감지: 들은 길이별로 이만큼 확신해야 언어를 정한다
const DETECT_AT = [
  { samples: 1.5 * SR, p: 0.8 },
  { samples: 3 * SR, p: 0.6 },
];
const DETECT_FINAL_P = 0.4;
// 이보다 불확실해도 이 정도면, 쓰던 언어로 아무 말도 안 나왔을 때 다시 읽어 볼 만하다 (후보 15개, 맞는 감지가 0.32 였던 실측)
const DETECT_RETRY_P = 0.2;

// i8x16.relaxed_swizzle 하나만 있는 모듈: 받기 전에 어느 WASM 을 쓸지 정한다
const RELAXED_PROBE = Uint8Array.of(
  0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0,
  10, 15, 1, 13, 0, 65, 1, 253, 15, 65, 2, 253, 15, 253, 128, 2, 11,
);

async function gunzip(bytes: Uint8Array<ArrayBuffer>) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

// WASM 메모리와 JS 사이의 복사만 맡는다. 메모리가 커지면 buffer 가 바뀌므로 매번 새로 읽는다
class Native {
  readonly x: Exports;
  constructor(module: WebAssembly.Module) {
    this.x = new WebAssembly.Instance(module, { env: { now: () => performance.now() / 1000 } }).exports as unknown as Exports;
  }

  private with<T>(bytes: Uint8Array, use: (p: number) => T): T {
    const p = this.x.tinyasr_alloc(bytes.byteLength);
    if (!p) throw new Error('TinyASR 메모리 부족');
    new Uint8Array(this.x.memory.buffer).set(bytes, p);
    try {
      return use(p);
    } finally {
      this.x.tinyasr_dealloc(p, bytes.byteLength);
    }
  }

  string(p: number) {
    if (!p) return '';
    const bytes = new Uint8Array(this.x.memory.buffer);
    return new TextDecoder().decode(bytes.subarray(p, bytes.indexOf(0, p)));
  }

  pcm<T>(audio: Float32Array, use: (p: number, n: number) => T) {
    return this.with(new Uint8Array(audio.buffer, audio.byteOffset, audio.byteLength), (p) => use(p, audio.length));
  }

  private named<T>(s: string, use: (p: number) => T) {
    return this.with(new TextEncoder().encode(s + '\0'), use);
  }

  // 실패하면 0 을 돌려주고 이유를 err 에 쓰는 함수들
  private checked(make: (err: number, n: number) => number) {
    return this.with(new Uint8Array(512), (err) => {
      const p = make(err, 512);
      if (!p) throw new Error('TinyASR: ' + (this.string(err) || '시작 실패'));
      return p;
    });
  }

  load(asr: Uint8Array, vad: Uint8Array) {
    return this.with(asr, (a) => this.with(vad, (v) =>
      this.checked((err, n) => this.x.tinyasr_load(a, asr.length, v, vad.length, err, n))));
  }

  loadLid(lid: Uint8Array, vad: Uint8Array) {
    const m = this.with(lid, (p) => this.x.tinylid_load(p, lid.length));
    if (!m) throw new Error('언어 감지 모델을 읽지 못함');
    this.with(vad, (p) => this.x.tinylid_set_vad(m, p, vad.length));
    return m;
  }

  session(models: number, code: string) {
    return this.named(code, (lang) =>
      this.checked((err, n) => this.x.tinyasr_session_new(models, lang, this.x.tinyasr_clock(), BEAM, 1, err, n)));
  }

  file(models: number, code: string, audio: Float32Array) {
    const f = this.named(code, (lang) => this.checked((err, n) => this.x.tinyasr_file_new(models, lang, BEAM, err, n)));
    const words: Word[] = [];
    const drain = () => {
      for (let p; (p = this.x.tinyasr_file_next(f)); ) words.push(...(JSON.parse(this.string(p)) as Word[]));
    };
    for (let i = 0; i < audio.length; i += FILE_CHUNK) {
      this.pcm(audio.subarray(i, i + FILE_CHUNK), (p, n) => this.x.tinyasr_file_push(f, p, n));
      drain();
    }
    this.x.tinyasr_file_finish(f);
    drain();
    this.x.tinyasr_file_free(f);
    return wordsToText(words);
  }

  detect(lid: number, audio: Float32Array) {
    return this.pcm(audio, (pcm, n) => this.named(TINYLID_CANDIDATES, (names) => this.with(new Uint8Array(36), (out) => {
      if (this.x.tinylid_detect(lid, pcm, n, names, out, 32, out + 32) !== 1) return;
      const p = new Float32Array(this.x.memory.buffer, out + 32, 1)[0];
      const language = languageOfCode(this.string(out));
      return language && { language, p };
    })));
  }
}

export type TinyNative = Pick<Native, 'x' | 'string' | 'pcm' | 'load' | 'loadLid' | 'session' | 'file' | 'detect'>;

function join(parts: Float32Array[]) {
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

// 테스트에서 네트워크와 WASM 을 바꿔 끼울 수 있게 나눠 둔다
export interface TinyDeps {
  fetchFile: typeof downloadVerified;
  open: (wasm: Uint8Array<ArrayBuffer>) => Promise<TinyNative>;
  unpack: (bytes: Uint8Array<ArrayBuffer>) => Promise<Uint8Array>;
  locale: string;
}

const defaults = (): TinyDeps => ({
  fetchFile: downloadVerified,
  open: async (wasm) => new Native(await WebAssembly.compile(wasm)),
  unpack: gunzip,
  locale: navigator.language || 'ko',
});

export async function loadTinyAsr(language: string, progress: Progress, deps: TinyDeps = defaults()) {
  const { fetchFile, open, unpack, locale } = deps;
  let native: TinyNative | undefined;
  let vad: Uint8Array | undefined;
  let lid = 0;
  let loaded: { pack: TinyPack; models: number } | undefined;
  let live: { session: number } | undefined; // 언어팩을 바꾸거나 끝낼 때 먼저 닫아야 하는 스트리밍 세션
  let guess: TinyLanguage = fallbackLanguage(locale); // 자동 감지가 마지막으로 정한 언어

  function closeLive() {
    if (live) native?.x.tinyasr_session_free(live.session);
    live = undefined;
  }

  async function ensure(target: TinyLanguage, auto: boolean) {
    if (native && loaded?.pack === target.pack && (!auto || lid)) return;
    const wasmFile = WebAssembly.validate(RELAXED_PROBE) ? TINYASR_WASM_RELAXED : TINYASR_WASM;
    const pack = loaded?.pack === target.pack ? undefined : TINYASR_PACKS[target.pack];
    const needed = [!native && wasmFile, !vad && TINYASR_VAD, auto && !lid && TINYLID, pack].filter(Boolean) as PackFile[];
    const total = needed.reduce((n, f) => n + f.size, 0);
    let done = 0;
    let temporary = false;
    progress(0, total);
    const get = async (file: PackFile) => {
      const bytes = await fetchFile(file, (n) => progress(done + n, total, temporary), () => { temporary = true; });
      done += file.size;
      progress(done, total, temporary);
      return bytes;
    };
    native ??= await open(await get(wasmFile));
    vad ??= await unpack(await get(TINYASR_VAD));
    if (auto && !lid) lid = native.loadLid(await unpack(await get(TINYLID)), vad);
    if (pack) {
      // 새 팩이 준비된 다음에 이전 팩을 버린다. 받다가 실패해도 쓰던 언어는 계속 된다
      const models = native.load(await unpack(await get(pack)), vad);
      closeLive();
      if (loaded) native.x.tinyasr_free(loaded.models);
      loaded = { pack: target.pack, models };
    }
  }

  const prepare = (name: string) => ensure(TINYASR_LANGUAGES[name] ?? guess, !TINYASR_LANGUAGES[name]);

  async function read(audio: Float32Array, target: TinyLanguage) {
    await ensure(target, false);
    return native!.file(loaded!.models, target.code, audio);
  }

  // 끝난 음성의 언어를 골라 읽는다. 확신이 낮으면 마지막으로 쓰던 언어를 먼저 쓴다
  async function detectAndRead(audio: Float32Array) {
    const hit = native!.detect(lid, audio);
    if (hit && hit.p >= DETECT_FINAL_P) guess = hit.language;
    const text = await read(audio, guess);
    if (text || !hit || hit.p < DETECT_RETRY_P || hit.language === guess) return text;
    return read(audio, hit.language);
  }

  async function transcribe(audio: Float32Array, name: string, known?: TinyLanguage) {
    if (!audio.length) return '';
    await prepare(name);
    const target = TINYASR_LANGUAGES[name] ?? known;
    return target ? read(audio, target) : detectAndRead(audio);
  }

  function createStream(name: string) {
    let target: TinyLanguage | undefined = TINYASR_LANGUAGES[name];
    let own: { session: number } | undefined;
    let behind = false;
    let samples = 0;
    let checked = 0;
    const parts: Float32Array[] = [];
    const transcript = new LiveTranscript();
    const t0 = performance.now();

    const feed = (audio: Float32Array) => {
      const json = native!.pcm(audio, (p, n) => native!.string(native!.x.tinyasr_session_push(own!.session, p, n)));
      transcript.apply(JSON.parse(json || '[]') as TinyEvent[]);
    };
    const dispose = () => {
      if (own && live === own) closeLive();
      own = undefined;
    };

    return {
      async push(audio: Float32Array): Promise<string | null> {
        parts.push(audio);
        samples += audio.length;
        if (behind) return null;
        if (performance.now() - t0 - (samples / SR) * 1000 > MAX_LAG_MS) {
          behind = true;
          dispose();
          return null;
        }
        if (!target) {
          const stage = DETECT_AT.findLast((s) => samples >= s.samples);
          if (!stage || samples - checked < SR / 2) return null;
          checked = samples;
          const hit = native!.detect(lid, join(parts));
          if (!hit || hit.p < stage.p) return null;
          target = guess = hit.language;
        }
        if (own && live !== own) {
          behind = true; // 다른 요청이 언어팩을 바꿨음. 확정은 전체 음성으로 한다
          return null;
        }
        if (!own) {
          await ensure(target, false).catch((e) => {
            behind = true; // 청크마다 다시 받지 않는다. 확정할 때 한 번만 더 시도
            throw e;
          });
          closeLive();
          own = live = { session: native!.session(loaded!.models, target.code) };
          feed(join(parts)); // 언어를 정하는 동안 모인 앞부분까지
        } else feed(audio);
        return transcript.text;
      },
      async finish(tail?: Float32Array): Promise<string> {
        if (tail?.length) {
          parts.push(tail);
          samples += tail.length;
        }
        if (own && live === own && samples > REREAD_MAX) {
          if (tail?.length) feed(tail);
          transcript.apply(JSON.parse(native!.string(native!.x.tinyasr_session_finish(own.session)) || '[]') as TinyEvent[]);
          dispose();
          return transcript.text;
        }
        dispose();
        return transcribe(join(parts), name, target);
      },
      dispose,
    };
  }

  await prepare(language);
  return {
    prepare,
    createStream,
    transcribe: (audio: Float32Array, name: string) => transcribe(audio, name),
    async dispose() {
      // 인스턴스를 놓으면 WASM 메모리가 통째로 해제된다
      closeLive();
      native = vad = loaded = undefined;
      lid = 0;
    },
  };
}
