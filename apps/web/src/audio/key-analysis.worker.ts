/// <reference lib="webworker" />
/** Estimates the song's key from the tonal stems (core `analyseKey`), reading them off disk by slices. */
import { analyseKey } from '@stemsplit/core';
import { wavFileSource } from '../platform/wav-source.ts';
import type { FromKeyAnalysis, ToKeyAnalysis } from './key-analysis-protocol.ts';

declare const self: DedicatedWorkerGlobalScope;

const post = (msg: FromKeyAnalysis) => self.postMessage(msg);

self.onmessage = (e: MessageEvent<ToKeyAnalysis>) => {
  void (async () => {
    const sources = await Promise.all(e.data.files.map((f) => wavFileSource(f)));
    let last = 0;
    const analysis = await analyseKey(sources, {
      onProgress: (fraction) => {
        // ~600 frames: report every 5 % rather than flooding the main thread.
        if (fraction - last >= 0.05 || fraction === 1) {
          last = fraction;
          post({ type: 'progress', fraction });
        }
      },
    });
    post({ type: 'done', analysis });
  })().catch((error: unknown) => post({ type: 'error', message: error instanceof Error ? error.message : String(error) }));
};
