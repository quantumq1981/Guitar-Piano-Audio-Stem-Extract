import type { BeatGrid } from '@stemsplit/core';

export interface ToBeatAnalysis {
  readonly type: 'start';
  /** The stored stem WAVs; their sum is the song. */
  readonly files: readonly Blob[];
}

export type FromBeatAnalysis =
  | { readonly type: 'model-progress'; readonly loaded: number; readonly total: number }
  | { readonly type: 'progress'; readonly phase: 'reading' | 'tracking'; readonly fraction: number }
  | { readonly type: 'done'; readonly grid: BeatGrid }
  | { readonly type: 'error'; readonly message: string };

/** Runs one analysis in a fresh worker and terminates it afterwards (its WASM heap goes with it). */
export function runBeatAnalysis(files: readonly Blob[], onProgress: (msg: Exclude<FromBeatAnalysis, { type: 'done' | 'error' }>) => void): {
  readonly result: Promise<BeatGrid>;
  cancel(): void;
} {
  const worker = new Worker(new URL('./beat-analysis.worker.ts', import.meta.url), { type: 'module', name: 'stemsplit-beats' });
  let reject: (e: Error) => void = () => {};
  const result = new Promise<BeatGrid>((resolve, rej) => {
    reject = rej;
    worker.onmessage = (e: MessageEvent<FromBeatAnalysis>) => {
      const m = e.data;
      if (m.type === 'done') {
        worker.terminate();
        resolve(m.grid);
      } else if (m.type === 'error') {
        worker.terminate();
        rej(new Error(m.message));
      } else onProgress(m);
    };
    worker.onerror = (e) => {
      worker.terminate();
      rej(new Error(e.message || 'The beat analysis worker failed'));
    };
  });
  const start: ToBeatAnalysis = { type: 'start', files };
  worker.postMessage(start);
  return {
    result,
    cancel() {
      worker.terminate();
      reject(new Error('cancelled'));
    },
  };
}
