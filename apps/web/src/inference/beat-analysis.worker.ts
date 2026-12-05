/// <reference lib="webworker" />
/**
 * Finds the beats of the stored stems: reads them off OPFS (blob slices, so no
 * file locks), sums them back to the mixture, and runs the core analysis with
 * the pinned Beat This! graph in onnxruntime-web (WASM).
 *
 * Threads (beatAnalysisThreads, core): up to 4, one core left for the audio
 * thread. Measured 40.3 / 19.2 / 11.6 s of model time at 1 / 2 / 4 threads for a
 * 267 s song, same beats. The protocol retries once on one thread if a threaded
 * start fails (Safari can refuse the shared memory).
 */
import { BEAT_MODEL, LOGMEL_MELS, analyseBeats } from '@stemsplit/core';
import { loadPinnedGraph } from '../platform/model-cache.ts';
import { wavFileSource } from '../platform/wav-source.ts';
import type { FromBeatAnalysis, ToBeatAnalysis } from './beat-analysis-protocol.ts';
import { installWasmMemoryCap } from './wasm-memory.ts';

declare const self: DedicatedWorkerGlobalScope;

const post = (msg: FromBeatAnalysis) => self.postMessage(msg);

// Installed before ORT is imported: ORT creates its memory while initialising.
installWasmMemoryCap(BEAT_MODEL.wasmMemoryCapPages);

async function analyse(msg: ToBeatAnalysis): Promise<void> {
  let graph: Uint8Array | null = await loadPinnedGraph(BEAT_MODEL, (loaded, total) => post({ type: 'model-progress', loaded, total }));
  const ort = await import('onnxruntime-web/wasm');
  ort.env.wasm.numThreads = msg.threads;
  const session = await ort.InferenceSession.create(graph, {
    executionProviders: ['wasm'],
    graphOptimizationLevel: 'all',
    enableCpuMemArena: false,
    enableMemPattern: false,
  });
  graph = null; // the session holds its own copy
  post({ type: 'session', threads: msg.threads });
  try {
    const sources = await Promise.all(msg.files.map((f) => wavFileSource(f)));
    const grid = await analyseBeats(
      sources,
      async (input, frames) => {
        const tensor = new ort.Tensor('float32', input, [1, frames, LOGMEL_MELS]);
        const outputs = await session.run({ [BEAT_MODEL.inputName]: tensor });
        tensor.dispose();
        const logits = outputs[BEAT_MODEL.outputName];
        const data = logits ? new Float32Array((await logits.getData()) as Float32Array) : null;
        for (const t of Object.values(outputs)) t.dispose();
        if (!data || data.length !== frames * 2) throw new Error('The beat model returned a misshapen result');
        return data;
      },
      BEAT_MODEL.sha256,
      (p) => post({ type: 'progress', phase: p.phase, fraction: p.fraction }),
    );
    post({ type: 'done', grid });
  } finally {
    await session.release();
  }
}

// ORT's pthreads re-execute a bundled module; they must leave messaging to ORT (CLAUDE.md, em-pthread guard).
if (!self.name.startsWith('em-pthread')) {
  self.onmessage = (e: MessageEvent<ToBeatAnalysis>) => {
    analyse(e.data).catch((error: unknown) => post({ type: 'error', message: error instanceof Error ? error.message : String(error) }));
  };
}
