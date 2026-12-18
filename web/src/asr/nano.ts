// Cohere Transcribe 2.0 Nano. transformers.js 4.3 의 음향 전처리·토크나이저와
// v2 전용 6토큰 프롬프트, KV 캐시를 쓰는 ONNX 인코더/디코더를 연결한다.
import { CohereAsrFeatureExtractor, CohereAsrTokenizer } from '@huggingface/transformers';
import { clips } from './clips';
import { modelOf, NANO_LANGUAGE } from './models';
import { argmax, modelFiles, type Progress, Tensor } from './runtime';

export async function loadNano(progress: Progress) {
  const files = modelFiles(modelOf('nano').id, '4f0c2cb4675c62e3d7b23bd0e306baef62fdff20', {
    'tokenizer.json': 1816684,
    'encoder.int8.onnx': 2576543,
    'encoder.int8.onnx.data': 371791872,
    'decoder.int8.onnx': 416093,
    'decoder.int8.onnx.data': 143052800,
  }, progress);
  const tokenizer = new CohereAsrTokenizer(JSON.parse(await files.text('tokenizer.json')), {});
  const features = new CohereAsrFeatureExtractor({
    sampling_rate: 16000, feature_size: 128, n_fft: 512, win_length: 400, hop_length: 160,
    preemphasis: 0.97, dither: 1e-5,
  });
  const encoder = await files.session('encoder.int8.onnx', 'encoder.int8.onnx.data');
  const decoder = await files.session('decoder.int8.onnx', 'decoder.int8.onnx.data').catch(async (e) => {
    await encoder.release();
    throw e;
  });
  const past = decoder.inputNames.filter((n) => n.startsWith('past.'));

  async function decode(audio: Float32Array, code: string) {
    const { input_features } = await features(audio);
    // 전처리기의 마지막 패딩 프레임은 정규화/인코딩에 쓰지 않는다.
    const frames = Math.floor(audio.length / 160);
    const feeds: Record<string, Tensor> = await encoder.run({
      input_features: new Tensor('float32', input_features.data.subarray(0, frames * 128), [1, frames, 128]),
    });
    for (const name of past) feeds[name] = new Tensor('float32', new Float32Array(0), [1, 4, 0, 128]);
    let ids = tokenizer.convert_tokens_to_ids(['▁', '<|startofcontext|>', '<|startoftranscript|>', '<|pnc|>', '<|verbatim|>', '<|' + code + '|>']);
    const tokens: number[] = [];
    for (let i = 0; i < 512; i++) {
      feeds.input_ids = new Tensor('int64', BigInt64Array.from(ids, BigInt), [1, ids.length]);
      const result = await decoder.run(feeds);
      const token = argmax(result.logits.data as Float32Array);
      if (token === 3 || token === 1) break; // endoftext / nospeech
      tokens.push(token);
      ids = [token];
      for (const name of past) feeds[name] = result[name.replace('past.', 'present.')];
    }
    return tokens.length ? tokenizer.decode(tokens, { skip_special_tokens: true }).trim() : '';
  }

  return {
    async transcribe(audio: Float32Array, language: string) {
      const code = language ? NANO_LANGUAGE[language] : 'unklang';
      if (!code) throw new Error('Nano 미지원 언어입니다. Whisper를 선택하세요.');
      const texts: string[] = [];
      for (const chunk of clips(audio)) texts.push(await decode(chunk, code));
      return texts.filter(Boolean).join(code === 'zh' || code === 'ja' ? '' : ' ');
    },
    async dispose() {
      await Promise.all([encoder.release(), decoder.release()]);
    },
  };
}
