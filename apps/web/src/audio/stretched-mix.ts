/**
 * The audio-thread mix when tempo or key is changed: pull `rate × quantum`
 * frames of every stem out of the shared ring (one cursor, so still
 * sample-locked), apply faders, sum into two buses — tonal and unpitched —
 * stretch each bus, and sum the buses into the output.
 *
 * Kept out of the worklet file so it runs headlessly in tests against the real
 * WASM and a plain-ArrayBuffer ring. The arithmetic that decides rates,
 * latency and the playhead is in core (`dsp/stretch.ts`); this class only
 * moves samples.
 *
 * Allocation-free per quantum. Every buffer is sized at construction for the
 * largest quantum and the fastest rate.
 */
import type { MixRing, StretchParams } from '@stemsplit/core';
import {
  InputAdvance,
  STRETCH_BUSES,
  STRETCH_BUS_UNPITCHED,
  STRETCH_RATE_MAX,
  heardInputFrames,
  normaliseStretch,
  prerunQuanta,
  stepGains,
  stretchLatencyFrames,
  sumStems,
} from '@stemsplit/core';
import type { StretchEngine } from './stretch-engine.ts';

export class StretchedMix {
  readonly #ring: MixRing;
  readonly #params: StretchParams;
  readonly #engines: readonly StretchEngine[];
  readonly #gainStep: number;
  readonly #advance = new InputAdvance();
  /** `#stems[stem][channel]`: frames taken out of the ring this quantum. */
  readonly #stems: Float32Array[][];
  /** Per bus: the stems routed to it, and their gains at the start/end of the quantum. */
  readonly #busStems: Float32Array[][][];
  readonly #busIndex: number[][];
  readonly #busG0: Float32Array[];
  readonly #busG1: Float32Array[];
  /** Per bus: its input planes (mixed stems) and its stretched output planes. */
  readonly #busIn: Float32Array[][];
  readonly #busOut: Float32Array[][];
  readonly #current: Float32Array;
  readonly #end: Float32Array;
  #fed = 0;
  #rate = 1;
  #prerunPending = false;

  constructor(args: {
    ring: MixRing;
    params: StretchParams;
    /** One engine per bus, index = bus. */
    engines: readonly StretchEngine[];
    /** Bus of each stem in ring order. */
    buses: readonly number[];
    channels: number;
    maxQuantum: number;
    gainStep: number;
    /** Gains to start from, one per stem. */
    initialGains: Float32Array;
  }) {
    const { ring, params, engines, buses, channels, maxQuantum } = args;
    if (engines.length !== STRETCH_BUSES) throw new RangeError(`Need ${STRETCH_BUSES} engines, got ${engines.length}`);
    if (buses.length !== ring.layout.stems) throw new RangeError(`Need a bus per stem (${ring.layout.stems}), got ${buses.length}`);
    this.#ring = ring;
    this.#params = params;
    this.#engines = engines;
    this.#gainStep = args.gainStep;
    const maxIn = Math.ceil(maxQuantum * STRETCH_RATE_MAX) + 1;
    this.#stems = Array.from({ length: ring.layout.stems }, () => Array.from({ length: channels }, () => new Float32Array(maxIn)));
    this.#busIndex = Array.from({ length: STRETCH_BUSES }, (_, b) => buses.flatMap((bus, s) => (bus === b ? [s] : [])));
    this.#busStems = this.#busIndex.map((idx) => idx.map((s) => this.#stems[s]!));
    this.#busG0 = this.#busIndex.map((idx) => new Float32Array(idx.length));
    this.#busG1 = this.#busIndex.map((idx) => new Float32Array(idx.length));
    this.#busIn = this.#busIndex.map(() => Array.from({ length: channels }, () => new Float32Array(maxIn)));
    this.#busOut = this.#busIndex.map(() => Array.from({ length: channels }, () => new Float32Array(maxQuantum)));
    this.#current = new Float32Array(ring.layout.stems);
    this.#current.set(args.initialGains.subarray(0, ring.layout.stems));
    this.#end = new Float32Array(ring.layout.stems);
  }

  /** Input frames between what has been fed and what is heard, at the current rate. */
  get latencyFrames(): number {
    const e = this.#engines[0]!;
    return stretchLatencyFrames(e.inputLatency, e.outputLatency, this.#rate);
  }

  /** Frames of ring audio needed before the first quantum of an epoch: the prerun plus one quantum. */
  prerollFrames(quantum: number): number {
    const rate = normaliseStretch({ rate: this.#params.rate, semitones: 0 }).rate;
    const e = this.#engines[0]!;
    return Math.ceil(stretchLatencyFrames(e.inputLatency, e.outputLatency, rate) + rate * quantum) + 1;
  }

  /** A start or a seek: forget everything the stretchers hold. */
  startEpoch(): void {
    for (const e of this.#engines) e.reset();
    this.#advance.reset();
    this.#fed = 0;
    this.#prerunPending = true;
  }

  /** Sets the current gains, e.g. when switching from the bypass path. */
  setGains(gains: Float32Array): void {
    this.#current.set(gains.subarray(0, this.#current.length));
  }

  get gains(): Float32Array {
    return this.#current;
  }

  /**
   * Renders one quantum into `out` and returns the input frames heard so far
   * this epoch. `epochFrames` is how many frames the ring will deliver this
   * epoch; past that the stretchers are fed silence so their tail drains.
   */
  render(out: readonly Float32Array[], frames: number, epochFrames: number): number {
    const s = normaliseStretch({ rate: this.#params.rate, semitones: this.#params.semitones });
    this.#rate = s.rate;
    this.#engines[0]!.setSemitones(s.semitones);
    this.#engines[STRETCH_BUS_UNPITCHED]!.setSemitones(0);

    if (this.#prerunPending) {
      this.#prerunPending = false;
      const quanta = prerunQuanta(this.latencyFrames, s.rate, frames);
      for (let i = 0; i < quanta; i++) this.#step(frames, epochFrames, s.rate);
    }
    this.#step(frames, epochFrames, s.rate);

    for (let c = 0; c < out.length; c++) {
      const dst = out[c]!;
      for (let b = 0; b < STRETCH_BUSES; b++) {
        const src = this.#busOut[b]![c < this.#busOut[b]!.length ? c : this.#busOut[b]!.length - 1]!;
        if (b === 0) for (let k = 0; k < frames; k++) dst[k] = src[k]!;
        else for (let k = 0; k < frames; k++) dst[k] = dst[k]! + src[k]!;
      }
    }
    return heardInputFrames(this.#fed, this.latencyFrames);
  }

  /** Feeds one quantum's worth of input through both buses; output lands in `#busOut`. */
  #step(frames: number, epochFrames: number, rate: number): void {
    const adv = this.#advance.next(rate, frames);
    const remaining = epochFrames >= 0 ? Math.max(0, epochFrames - this.#ring.framesRead) : adv;
    const want = Math.min(adv, remaining);
    // Past the end of the epoch the ring is not read at all: that is the
    // stretchers' tail, not a dropout, so it must not count as underrun.
    const got = want > 0 ? this.#ring.read(this.#stems, want) : 0;
    if (got < adv) for (const planes of this.#stems) for (const p of planes) p.fill(0, got, adv);

    stepGains(this.#current, this.#ring.gains, this.#gainStep, this.#end);
    for (let b = 0; b < STRETCH_BUSES; b++) {
      const idx = this.#busIndex[b]!;
      const g0 = this.#busG0[b]!;
      const g1 = this.#busG1[b]!;
      for (let i = 0; i < idx.length; i++) {
        g0[i] = this.#current[idx[i]!]!;
        g1[i] = this.#end[idx[i]!]!;
      }
      sumStems(this.#busIn[b]!, this.#busStems[b]!, g0, g1, adv);
      this.#engines[b]!.process(this.#busIn[b]!, adv, this.#busOut[b]!, frames);
    }
    this.#current.set(this.#end);
    // Song progress is what the ring actually delivered plus the deliberate
    // drain padding past the epoch's end (adv - want). Silence substituted for
    // a storage underrun (want - got) is NOT progress: the ring still holds
    // that audio, so counting it would run the playhead ahead and report the
    // epoch done before its last frames were heard.
    this.#fed += got + (adv - want);
  }
}
