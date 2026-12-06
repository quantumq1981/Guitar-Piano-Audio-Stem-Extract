import type { BeatGrid } from '@stemsplit/core';
import { beatAnalysisThreads } from '@stemsplit/core';

export interface ToBeatAnalysis {
  readonly type: 'start';
  /** The stored stem WAVs; their sum is the song. */
  readonly files: readonly Blob[];
  /** WASM threads for the session (beatAnalysisThreads). */
  readonly threads: number;
}

export type FromBeatAnalysis =
  | { readonly type: 'model-progress'; readonly loaded: number; readonly total: number }
  /** The session exists: from here on a failure is not about starting threads. */
  | { readonly type: 'session'; readonly threads: number }
  | { readonly type: 'progress'; readonly phase: 'reading' | 'tracking'; readonly fraction: number }
  | { readonly type: 'done'; readonly grid: BeatGrid }
  | { readonly type: 'error'; readonly message: string };

export type BeatProgress = Exclude<FromBeatAnalysis, { type: 'done' | 'error' }>;

interface Attempt {
  readonly result: Promise<BeatGrid>;
  /** True once the worker reported a working session. */
  started(): boolean;
  cancel(): void;
}

/** One analysis in a fresh worker, terminated afterwards (its WASM heap goes with it). */
function attempt(files: readonly Blob[], threads: number, onProgress: (msg: BeatProgress) => void): Attempt {
  const worker = new Worker(new URL('./beat-analysis.worker.ts', import.meta.url), { type: 'module', name: 'stemsplit-beats' });
  let sessionStarted = false;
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
      } else {
        if (m.type === 'session') sessionStarted = true;
        onProgress(m);
      }
    };
    worker.onerror = (e) => {
      worker.terminate();
      rej(new Error(e.message || 'The beat analysis worker failed'));
    };
  });
  const start: ToBeatAnalysis = { type: 'start', files, threads };
  worker.postMessage(start);
  return {
    result,
    started: () => sessionStarted,
    cancel() {
      worker.terminate();
      reject(new Error('cancelled'));
    },
  };
}

/**
 * Finds the beats with as many threads as `beatAnalysisThreads` allows. If a
 * threaded run fails BEFORE its session exists (Safari can refuse a shared
 * memory, and ORT fixes the thread count once per module instance), it is
 * retried once, on one thread, in a new worker. A failure after that point is
 * the analysis's own and is reported as it is.
 */
export function runBeatAnalysis(
  files: readonly Blob[],
  onProgress: (msg: BeatProgress) => void,
  env: { readonly crossOriginIsolated: boolean; readonly hardwareConcurrency?: number } = {
    crossOriginIsolated: globalThis.crossOriginIsolated === true,
    hardwareConcurrency: globalThis.navigator?.hardwareConcurrency,
  },
): { readonly result: Promise<BeatGrid>; cancel(): void } {
  const threads = beatAnalysisThreads(env);
  let current = attempt(files, threads, onProgress);
  let cancelled = false;
  const result = current.result.catch((error: unknown) => {
    if (cancelled || threads === 1 || current.started()) throw error;
    current = attempt(files, 1, onProgress);
    return current.result;
  });
  return {
    result,
    cancel() {
      cancelled = true;
      current.cancel();
    },
  };
}
