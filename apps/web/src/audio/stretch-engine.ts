/**
 * One Signalsmith Stretch instance driven directly through its C API, so it can
 * run inside our own mixer worklet (the package's own node reads from its own
 * buffers, which would break the single-cursor sample-lock of the ring).
 *
 * Allocation-free after construction: `process` is called on the audio thread.
 * The WASM heap does not grow after `_setBuffers`, but the view is still
 * re-checked each call, because a detached view would read zeros silently.
 */
import type { SignalsmithModule } from './vendor/signalsmith-stretch.js';

/** Above this the stretcher leaves the spectrum alone (upstream's default). */
const TONALITY_LIMIT_HZ = 8_000;

export class StretchEngine {
  readonly inputLatency: number;
  readonly outputLatency: number;
  /** Largest input or output block one `process` call accepts. */
  readonly maxBlock: number;
  readonly #m: SignalsmithModule;
  readonly #channels: number;
  readonly #sampleRate: number;
  readonly #ptr: number;
  #heap: Float32Array;
  #semitones = Number.NaN;

  constructor(module: SignalsmithModule, channels: number, sampleRate: number) {
    if (!Number.isInteger(channels) || channels < 1) throw new RangeError(`channels must be a positive integer, got ${channels}`);
    this.#m = module;
    this.#channels = channels;
    this.#sampleRate = sampleRate;
    module._presetDefault(channels, sampleRate);
    this.inputLatency = module._inputLatency();
    this.outputLatency = module._outputLatency();
    this.maxBlock = this.inputLatency + this.outputLatency;
    this.#ptr = module._setBuffers(channels, this.maxBlock);
    this.#heap = new Float32Array(module.HEAP8.buffer);
    this.setSemitones(0);
  }

  reset(): void {
    this.#m._reset();
  }

  setSemitones(semitones: number): void {
    if (semitones === this.#semitones) return;
    this.#semitones = semitones;
    this.#m._setTransposeSemitones(semitones, TONALITY_LIMIT_HZ / this.#sampleRate);
  }

  #view(): Float32Array {
    const buffer = this.#m.HEAP8.buffer;
    if (this.#heap.buffer !== buffer) this.#heap = new Float32Array(buffer);
    return this.#heap;
  }

  /**
   * Feeds `inFrames` of `input` and writes `outFrames` into `output`. The ratio
   * of the two IS the playback rate. A channel missing from `input` reads as
   * its last channel (mono stems in both ears), one missing from `output` is skipped.
   */
  process(input: readonly Float32Array[], inFrames: number, output: readonly Float32Array[], outFrames: number): void {
    if (inFrames > this.maxBlock || outFrames > this.maxBlock) {
      throw new RangeError(`block too large: ${inFrames}/${outFrames} > ${this.maxBlock}`);
    }
    let heap = this.#view();
    const base = this.#ptr >> 2;
    for (let c = 0; c < this.#channels; c++) {
      const at = base + this.maxBlock * c;
      if (input.length === 0) {
        heap.fill(0, at, at + inFrames);
        continue;
      }
      const src = input[c < input.length ? c : input.length - 1]!;
      heap.set(src.subarray(0, inFrames), at);
    }
    this.#m._process(inFrames, outFrames);
    heap = this.#view();
    for (let c = 0; c < this.#channels && c < output.length; c++) {
      const at = base + this.maxBlock * (this.#channels + c);
      output[c]!.set(heap.subarray(at, at + outFrames));
    }
  }
}
