/// <reference lib="webworker" />
/**
 * Plays the separation's part for scripts/e2e/listen.mjs: writes three synthetic
 * stems into an OPFS run directory through sync access handles and the real
 * `wavStemSink` (header first, then PCM in order), `headSec` at once and then
 * `stepSec` every `everyMs` — a run slower than real time, so playback reaches
 * the frontier. 'finish' writes the rest at once.
 */
import { type WavFormat, wavStemSink } from '@stemsplit/core';
import { runStemFile } from '../src/inference/device-run-protocol.ts';

type Start = { type: 'start'; directory: string; stems: readonly string[]; rate: number; seconds: number; headSec: number; stepSec: number; everyMs: number };
type Msg = Start | { type: 'finish' };

let finishNow = false;
self.onmessage = async (event: MessageEvent<Msg>) => {
  const m = event.data;
  if (m.type === 'finish') {
    finishNow = true;
    return;
  }
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle(m.directory, { create: true });
  const handles = await Promise.all(m.stems.map(async (stem) => {
    const file = await dir.getFileHandle(runStemFile(stem), { create: true });
    return file.createSyncAccessHandle();
  }));
  const total = m.rate * m.seconds;
  const format: WavFormat = { sampleRate: m.rate, channels: 2, sampleFormat: 'pcm24' };
  const sink = wavStemSink(m.stems.length, total, format, (stem, offset, bytes) => {
    handles[stem]!.write(bytes, { at: offset });
    handles[stem]!.flush();
  });
  const tone = (stem: number, k: number) => 0.2 * Math.sin((2 * Math.PI * (110 * (stem + 1)) * k) / m.rate);
  const block = async (start: number, frames: number) => {
    const planes = m.stems.map((_, s) => {
      const x = new Float32Array(frames);
      for (let i = 0; i < frames; i++) x[i] = tone(s, start + i);
      return [x, x.slice()];
    });
    await sink.write({ start, frames, planes });
  };
  let at = 0;
  const step = async (sec: number) => {
    const n = Math.min(total - at, Math.round(sec * m.rate));
    if (n > 0) await block(at, n);
    at += n;
    self.postMessage({ type: 'progress', frames: at, total });
  };
  await step(m.headSec);
  while (at < total) {
    if (finishNow) await step(m.seconds);
    else {
      await new Promise((r) => setTimeout(r, m.everyMs));
      await step(m.stepSec);
    }
  }
  sink.finish();
  for (const h of handles) h.close();
  self.postMessage({ type: 'done' });
};
