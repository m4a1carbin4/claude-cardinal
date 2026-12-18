// Parakeet TDT 0.6B v3. 모델이 유럽 언어를 직접 판별한다. 음향 프레임마다 토큰과
// 그 토큰이 차지하는 시간(0..4 프레임)을 함께 고르는 greedy TDT 디코딩.
import { clips } from './clips';
import { modelOf } from './models';
import { argmax, type InferenceSession, modelFiles, type Progress, Tensor } from './runtime';

const BLANK = 8192;
const HIDDEN = 1024;
const blankState = () => new Tensor('float32', new Float32Array(2 * 640), [2, 1, 640]);

export async function loadTdt(progress: Progress) {
  const files = modelFiles(modelOf('tdt').id, '12905fe4f1766394867ef901b8ef4673a1f4fe2b', {
    'vocab.txt': 93939,
    'nemo128.onnx': 138778,
    'decoder_joint-model.int8.onnx': 30045854,
    'encoder-model.int8.onnx': 636386400,
  }, progress);
  const pieces = (await files.text('vocab.txt')).trimEnd().split(/\r?\n/).map((s) => s.replace(/ \d+$/, ''));
  const sessions: InferenceSession[] = [];
  const dispose = async () => { await Promise.all(sessions.map((s) => s.release())); };
  const open = async (name: string) => {
    const session = await files.session(name).catch(async (err) => {
      await dispose();
      throw err;
    });
    sessions.push(session);
    return session;
  };
  const frontend = await open('nemo128.onnx');
  const decoder = await open('decoder_joint-model.int8.onnx');
  const encoder = await open('encoder-model.int8.onnx');

  async function decode(audio: Float32Array) {
    const { features, features_lens } = await frontend.run({
      waveforms: new Tensor('float32', audio, [1, audio.length]),
      waveforms_lens: new Tensor('int64', BigInt64Array.of(BigInt(audio.length)), [1]),
    });
    const { outputs, encoded_lengths } = await encoder.run({ audio_signal: features, length: features_lens });
    const steps = Number(encoded_lengths.data[0]);
    const frames = outputs.data as Float32Array;
    const frame = new Float32Array(HIDDEN);
    const encoder_outputs = new Tensor('float32', frame, [1, HIDDEN, 1]);
    const target_length = new Tensor('int32', Int32Array.of(1), [1]);
    let h = blankState();
    let c = blankState();
    let previous = BLANK;
    let text = '';
    let symbols = 0;
    for (let t = 0; t < steps;) {
      for (let j = 0; j < HIDDEN; j++) frame[j] = frames[j * outputs.dims[2] + t];
      const out = await decoder.run({
        encoder_outputs, target_length,
        targets: new Tensor('int32', Int32Array.of(previous), [1, 1]),
        input_states_1: h, input_states_2: c,
      });
      const logits = out.outputs.data as Float32Array;
      const token = argmax(logits.subarray(0, BLANK + 1));
      let duration = argmax(logits.subarray(BLANK + 1));
      if (token !== BLANK) {
        previous = token;
        h = out.output_states_1 as typeof h;
        c = out.output_states_2 as typeof c;
        text += pieces[token];
        symbols++;
      }
      if (!duration && (token === BLANK || symbols >= 10)) duration = 1;
      if (duration) symbols = 0;
      t += duration;
    }
    return text.replace(/<\|.+?\|>|<unk>|<pad>/g, '').replaceAll('▁', ' ').trim();
  }

  return {
    async transcribe(audio: Float32Array) {
      const texts: string[] = [];
      for (const chunk of clips(audio)) texts.push(await decode(chunk));
      return texts.filter(Boolean).join(' ');
    },
    dispose,
  };
}
