/**
 * The beat tracker: Beat This! "small0" (Foscarin, Schlueter, Widmer, ISMIR 2024),
 * MIT code AND MIT weights (https://github.com/CPJKU/beat_this), exported to ONNX
 * by scripts/beat_this_onnx.py from a sha256-pinned checkpoint.
 *
 * Why small0 and not final0 [M, 2026-12-04, the owner's eight songs]: 10.5 MB
 * against 83.1 MB, 2.4 s against 4.05 s per 162 s song in native ORT, and the
 * same median tempo on every song; beat F 0.906-1.000 and downbeat F
 * 0.817-0.993 of small0 against final0. For a click and a loop, an eighth of the
 * download wins.
 *
 * Export parity [M]: ONNX vs PyTorch logits within 7.5e-5, beat and downbeat
 * times identical on all eight songs. Whole TS pipeline (core decimator +
 * log-mel + chunking + postprocess) vs upstream (soxr + torchaudio): beat F
 * >= 0.996, downbeat F >= 0.9925 (packages/server/scripts/beats-parity.ts),
 * identical with the graph in onnxruntime-web WASM (18-40 s per song, 1 thread).
 *
 * Served from Pages, rebuilt in pages.yml; the client verifies the sha256
 * before the first cache write (apps/web/src/platform/model-cache.ts).
 */
export interface BeatModelArtifact {
  readonly id: string;
  readonly url: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly license: string;
  /** Input `spect` [1, frames, 128] float32; output `logits` [1, frames, 2] (beat, downbeat). */
  readonly inputName: 'spect';
  readonly outputName: 'logits';
}

export const BEAT_MODEL: BeatModelArtifact = {
  id: 'beat-this-small0',
  url: 'https://quantumq1981.github.io/Guitar-Piano-Audio-Stem-Extract/models/beat_this-small0.onnx',
  bytes: 10_499_466,
  sha256: 'f51d84d4926200d86ae62e88263f108cba95fef5fbb45dfea0a6b43b873d73f0',
  license: 'MIT (code and weights), Copyright (c) 2024 Institute of Computational Perception, JKU Linz',
  inputName: 'spect',
  outputName: 'logits',
};
