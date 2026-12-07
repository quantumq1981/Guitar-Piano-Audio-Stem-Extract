/**
 * The song-key estimate, run off the main thread: reading five stems and ~600
 * FFTs of 16384 points is 0.5–0.7 s of CPU per song [M, Node, 1 core], which is
 * a visible stall on a phone's UI thread.
 */
import type { KeyAnalysis } from '@stemsplit/core';

export interface ToKeyAnalysis {
  readonly type: 'start';
  /** The tonal stems' WAVs (everything but drums); their sum is analysed. */
  readonly files: readonly Blob[];
}

export type FromKeyAnalysis =
  | { readonly type: 'progress'; readonly fraction: number }
  | { readonly type: 'done'; readonly analysis: KeyAnalysis | null }
  | { readonly type: 'error'; readonly message: string };

/** Stems that carry no key: summing them in only adds broadband peaks. */
const UNPITCHED = new Set(['drums']);

/** The files to analyse: every pitched stem, or all of them if nothing else is left. */
export function tonalFiles<T extends { readonly stem: string; readonly file: Blob }>(stems: readonly T[]): Blob[] {
  const pitched = stems.filter((s) => !UNPITCHED.has(s.stem));
  return (pitched.length > 0 ? pitched : stems).map((s) => s.file);
}

/** One analysis in a fresh worker; `cancel` terminates it and rejects with 'cancelled'. */
export function runKeyAnalysis(
  files: readonly Blob[],
  onProgress: (fraction: number) => void = () => {},
  makeWorker: () => Worker = () => new Worker(new URL('./key-analysis.worker.ts', import.meta.url), { type: 'module', name: 'stemsplit-key' }),
): { readonly result: Promise<KeyAnalysis | null>; cancel(): void } {
  const worker = makeWorker();
  let settled = false;
  let reject: (e: Error) => void = () => {};
  const result = new Promise<KeyAnalysis | null>((resolve, rej) => {
    reject = rej;
    worker.onmessage = (e: MessageEvent<FromKeyAnalysis>) => {
      const m = e.data;
      if (m.type === 'progress') {
        if (!settled) onProgress(m.fraction);
        return;
      }
      settled = true;
      worker.terminate();
      if (m.type === 'done') resolve(m.analysis);
      else rej(new Error(m.message));
    };
    worker.onerror = (e) => {
      settled = true;
      worker.terminate();
      rej(new Error(e.message || 'The key analysis worker failed'));
    };
  });
  const start: ToKeyAnalysis = { type: 'start', files };
  worker.postMessage(start);
  return {
    result,
    cancel() {
      if (settled) return;
      settled = true;
      worker.terminate();
      reject(new Error('cancelled'));
    },
  };
}
