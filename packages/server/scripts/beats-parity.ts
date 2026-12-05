/**
 * The whole TypeScript beat pipeline — 2:1 decimator, log-mel, chunking, the
 * ONNX graph (onnxruntime-node), minimal postprocessing — on a real song,
 * against upstream Beat This! (PyTorch, soxr, torchaudio) on the same song.
 *
 * The decimator is not soxr and float64 log-mel is not float32 torchaudio, so
 * the comparison is on what matters: beat times, scored with the standard
 * 70 ms F-measure, plus the largest logit difference.
 *
 *   node packages/server/scripts/beats-parity.ts <beat.onnx> <reference.json> <song> [...] [--wasm [--threads N]]
 *
 * --wasm runs the graph in onnxruntime-web's WASM backend (what the browser
 * runs) instead of onnxruntime-node: WASM sums long float32 reductions less
 * accurately than native (CLAUDE.md), and this model is full of LayerNorms.
 * --threads N sets onnxruntime-web's WASM thread count (default 1, as the
 * browser worker ran before it was measured).
 *
 * reference.json: { "<song path>": { "beats": [...], "downbeats": [...], "beatLogits": [...] } }
 * written by `python scripts/beat_this_onnx.py ... --reference-out reference.json <songs>`.
 */
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import * as ort from 'onnxruntime-node';
import { LOGMEL_MELS, decimateBy2, logMelFrames, logMelSpectrogram, minimalPostprocess, predictBeatLogits } from '@stemsplit/core';

function decodeMono44k(path: string): Float32Array {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', path, '-f', 'f32le', '-ac', '2', '-ar', '44100', '-'], { maxBuffer: 1 << 30 });
  if (r.status !== 0) throw new Error(`ffmpeg failed on ${path}: ${r.stderr}`);
  const st = new Float32Array(r.stdout.buffer, r.stdout.byteOffset, r.stdout.byteLength / 4);
  const mono = new Float32Array(st.length / 2);
  for (let i = 0; i < mono.length; i++) mono[i] = (st[2 * i]! + st[2 * i + 1]!) / 2;
  return mono;
}

/** mir_eval-style F-measure: greedy one-to-one matching within ±70 ms. */
export function fMeasure(ref: readonly number[], est: readonly number[], tol = 0.07): number {
  if (ref.length === 0 && est.length === 0) return 1;
  if (ref.length === 0 || est.length === 0) return 0;
  let i = 0;
  let j = 0;
  let hits = 0;
  while (i < ref.length && j < est.length) {
    const d = est[j]! - ref[i]!;
    if (Math.abs(d) <= tol) {
      hits++;
      i++;
      j++;
    } else if (d < 0) j++;
    else i++;
  }
  const p = hits / est.length;
  const r = hits / ref.length;
  return p + r === 0 ? 0 : (2 * p * r) / (p + r);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const wasm = args.includes('--wasm');
  const threadsAt = args.indexOf('--threads');
  const threads = threadsAt >= 0 ? Number(args[threadsAt + 1]) : 1;
  if (!Number.isInteger(threads) || threads < 1) throw new Error('--threads needs a positive integer');
  const [modelPath, refPath, ...songs] = args.filter((a, i) => a !== '--wasm' && (threadsAt < 0 || (i !== threadsAt && i !== threadsAt + 1)));
  if (!modelPath || !refPath || songs.length === 0) {
    console.error('usage: beats-parity.ts <beat.onnx> <reference.json> <song> [...]');
    process.exit(2);
  }
  const refs = JSON.parse(readFileSync(refPath, 'utf8')) as Record<string, { beats: number[]; downbeats: number[]; beatLogits: number[] }>;
  type Runner = (input: Float32Array, n: number) => Promise<Float32Array>;
  let runChunk: Runner;
  if (wasm) {
    const web = await import('onnxruntime-web');
    web.env.wasm.numThreads = threads;
    const s = await web.InferenceSession.create(readFileSync(modelPath), { executionProviders: ['wasm'], graphOptimizationLevel: 'all' });
    runChunk = async (input, n) => (await s.run({ spect: new web.Tensor('float32', input, [1, n, LOGMEL_MELS]) })).logits!.data as Float32Array;
  } else {
    const s = await ort.InferenceSession.create(modelPath, { executionProviders: ['cpu'], graphOptimizationLevel: 'all' });
    runChunk = async (input, n) => (await s.run({ spect: new ort.Tensor('float32', input, [1, n, LOGMEL_MELS]) })).logits!.data as Float32Array;
  }
  let worst = 1;
  for (const song of songs) {
    const ref = refs[song];
    if (!ref) throw new Error(`no reference for ${song}`);
    const x44 = decodeMono44k(song);
    const t0 = performance.now();
    const x22 = decimateBy2(x44);
    const t1 = performance.now();
    const spect = logMelSpectrogram(x22);
    const frames = logMelFrames(x22.length);
    const t2 = performance.now();
    const agg = await predictBeatLogits(spect, frames, runChunk);
    const t3 = performance.now();
    const got = minimalPostprocess(agg.beat, agg.downbeat);
    let logitErr = 0;
    const n = Math.min(frames, ref.beatLogits.length);
    for (let t = 0; t < n; t++) logitErr = Math.max(logitErr, Math.abs(agg.beat[t]! - ref.beatLogits[t]!));
    const fb = fMeasure(ref.beats, got.beats);
    const fd = fMeasure(ref.downbeats, got.downbeats);
    worst = Math.min(worst, fb);
    console.log(
      JSON.stringify({
        song: song.split('/').at(-1),
        runtime: wasm ? `onnxruntime-web (wasm, ${threads} thread${threads === 1 ? '' : 's'})` : 'onnxruntime-node',
        seconds: +(x22.length / 22_050).toFixed(1),
        frames: { ts: frames, upstream: ref.beatLogits.length },
        beats: { ts: got.beats.length, upstream: ref.beats.length, F: +fb.toFixed(4) },
        downbeats: { ts: got.downbeats.length, upstream: ref.downbeats.length, F: +fd.toFixed(4) },
        maxBeatLogitError: +logitErr.toFixed(4),
        ms: { decimate: Math.round(t1 - t0), logmel: Math.round(t2 - t1), model: Math.round(t3 - t2) },
      }),
    );
  }
  if (worst < 0.99) {
    console.error(`beat F-measure ${worst} < 0.99`);
    process.exit(1);
  }
}

await main();
