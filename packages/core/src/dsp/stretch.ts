/**
 * Tempo and key change for the from-disk mixer: the pure half.
 *
 * The stretcher itself (Signalsmith Stretch, MIT, WASM) runs inside the mixer
 * worklet. Everything that decides WHAT it does and WHERE the playhead is lives
 * here, so it is unit-tested headlessly and exists in exactly one place: the
 * review's warning was that a stretch stage's latency must be accounted for once
 * or the playhead drifts.
 *
 * Model of the stretcher, measured rather than assumed [M, 2026-12-04, Node,
 * the vendored 1.3.2 build, default preset at 44.1 kHz, impulse test at rates
 * 0.5-1.5 and -5..+3 semitones]:
 *
 *   input frame heard now = input frames fed - (inputLatency + outputLatency * rate)
 *
 * within +-15 frames (0.3 ms) at every rate. Both latencies are 2646 frames
 * (60 ms) at 44.1 kHz, so the lag is 3969 frames at 0.5x and 6615 at 1.5x.
 * Transposition does not change the lag, which is what keeps a transposed bus
 * and an untransposed one sample-aligned when they share a rate.
 *
 * Two buses, not one per stem: gains are applied BEFORE the stretcher (a fader
 * therefore answers ~0.1 s later while stretching), and drums go to their own
 * bus that is never transposed. Resampling a snare up a third does not put it
 * in another key, it makes it a different drum (the reasoning StemDeck documents).
 */
import type { StemName } from '../models/registry.ts';

export const STRETCH_RATE_MIN = 0.5;
export const STRETCH_RATE_MAX = 1.5;
/** Rate step offered to people; finer steps are inaudible and make the UI fiddly. */
export const STRETCH_RATE_STEP = 0.05;
export const STRETCH_SEMITONES_MIN = -12;
export const STRETCH_SEMITONES_MAX = 12;

export interface StretchSettings {
  /** Playback speed: 0.75 plays a 4-minute song in 5:20. */
  readonly rate: number;
  /** Transposition of every pitched stem, in whole semitones. Drums never move. */
  readonly semitones: number;
}

export const UNITY_STRETCH: StretchSettings = { rate: 1, semitones: 0 };

/**
 * Clamps to the supported range and snaps to the offered steps.
 *
 * A non-finite value falls back to unity rather than throwing: these come from a
 * slider, and the safe reading of nonsense is "unchanged".
 */
export function normaliseStretch(settings: StretchSettings): StretchSettings {
  const rawRate = Number.isFinite(settings.rate) ? settings.rate : 1;
  const steps = Math.round(rawRate / STRETCH_RATE_STEP);
  // Rounded through the step count and back, then to 2 dp, so 0.75 is exactly
  // 0.75 and `stretchEngaged` sees a clean 1 rather than 1.0000000000000002.
  const rate = Math.round(Math.min(STRETCH_RATE_MAX, Math.max(STRETCH_RATE_MIN, steps * STRETCH_RATE_STEP)) * 100) / 100;
  const rawSemis = Number.isFinite(settings.semitones) ? Math.round(settings.semitones) : 0;
  const semitones = Math.min(STRETCH_SEMITONES_MAX, Math.max(STRETCH_SEMITONES_MIN, rawSemis));
  // -0 would print as "0" but compare unequal under Object.is; normalise it away.
  return { rate, semitones: semitones === 0 ? 0 : semitones };
}

/**
 * Whether the stretcher runs at all. At unity the mixer takes its original
 * path, sample for sample: no latency, no CPU, and the bypass output stays
 * bit-identical to what shipped before this feature.
 */
export function stretchEngaged(settings: StretchSettings): boolean {
  const s = normaliseStretch(settings);
  return s.rate !== 1 || s.semitones !== 0;
}

/** Bus 0 is transposed with the song; bus 1 only follows the tempo. */
export const STRETCH_BUS_TONAL = 0;
export const STRETCH_BUS_UNPITCHED = 1;
export const STRETCH_BUSES = 2;
export type StretchBus = typeof STRETCH_BUS_TONAL | typeof STRETCH_BUS_UNPITCHED;

/** Drums are never transposed; everything else follows the key. */
export function stretchBusOf(stem: StemName | 'click'): StretchBus {
  return stem === 'drums' || stem === 'click' ? STRETCH_BUS_UNPITCHED : STRETCH_BUS_TONAL;
}

/** Input frames between what has been fed to the stretcher and what is being heard. */
export function stretchLatencyFrames(inputLatency: number, outputLatency: number, rate: number): number {
  if (!(inputLatency >= 0) || !(outputLatency >= 0)) {
    throw new RangeError(`latencies must be non-negative, got ${inputLatency} and ${outputLatency}`);
  }
  if (!(rate > 0) || !Number.isFinite(rate)) throw new RangeError(`rate must be positive, got ${rate}`);
  return inputLatency + outputLatency * rate;
}

/** The input frame being heard, never negative (the first ~0.1 s after a reset is the stretcher filling). */
export function heardInputFrames(fedFrames: number, latencyFrames: number): number {
  return Math.max(0, Math.floor(fedFrames - latencyFrames));
}

/**
 * Quanta to run, output discarded, right after a reset so that the first
 * AUDIBLE quantum already plays the seek target rather than 0.1 s of the
 * stretcher filling up. Rounded down: starting up to one quantum early (a few
 * ms of nothing) is better than skipping audio.
 */
export function prerunQuanta(latencyFrames: number, rate: number, quantumFrames: number): number {
  if (!(quantumFrames > 0)) throw new RangeError(`quantumFrames must be positive, got ${quantumFrames}`);
  if (!(rate > 0)) throw new RangeError(`rate must be positive, got ${rate}`);
  return Math.max(0, Math.floor(latencyFrames / (rate * quantumFrames)));
}

/**
 * Input frames to take per output quantum at a fractional rate, without drift.
 *
 * `rate * 128` is rarely an integer (0.75 * 128 = 96 is, 0.65 * 128 = 83.2 is
 * not). Rounding each quantum independently drifts by up to half a frame per
 * quantum, ~170 frames a second; carrying the fraction keeps the long-run
 * consumption exact. Mutable and allocation-free, for the audio thread.
 */
export class InputAdvance {
  #carry = 0;

  reset(): void {
    this.#carry = 0;
  }

  next(rate: number, quantumFrames: number): number {
    const exact = this.#carry + rate * quantumFrames;
    const whole = Math.floor(exact);
    this.#carry = exact - whole;
    return whole;
  }
}

// --- Shared parameters between the UI thread and the worklet -------------------

/** Int32 slots. */
/** 1 when the stretcher is wanted. Latched by the worklet at the start of each epoch. */
export const STRETCH_ENGAGED = 0;
/** Ring epoch the two report slots below describe. Written last. */
export const STRETCH_REPORT_EPOCH = 1;
/** Input frames heard within that epoch (song frames past the epoch's start frame). */
export const STRETCH_REPORT_HEARD = 2;
/** 0 loading, 1 ready, -1 the WASM would not instantiate. */
export const STRETCH_STATUS = 3;
/** 1 while the epoch's audio has been fully heard (end of song reached). */
export const STRETCH_REPORT_DONE = 4;
export const STRETCH_INT_SLOTS = 5;
/** Float32 slots, after the Int32 region. */
export const STRETCH_RATE = 0;
export const STRETCH_SEMITONES = 1;
export const STRETCH_FLOAT_SLOTS = 2;

export const STRETCH_PARAMS_BYTES = (STRETCH_INT_SLOTS + STRETCH_FLOAT_SLOTS) * 4;

export const STRETCH_STATUS_LOADING = 0;
export const STRETCH_STATUS_READY = 1;
export const STRETCH_STATUS_FAILED = -1;

/**
 * A view over the stretch parameter block. Kept apart from `MixRing` on
 * purpose: the ring's layout is pinned by an end-to-end test that recomputes
 * it independently, and nothing here needs to be in the same buffer.
 */
export class StretchParams {
  readonly ints: Int32Array;
  readonly floats: Float32Array;

  constructor(buffer: ArrayBufferLike) {
    if (buffer.byteLength < STRETCH_PARAMS_BYTES) {
      throw new RangeError(`Buffer holds ${buffer.byteLength} bytes, stretch params need ${STRETCH_PARAMS_BYTES}`);
    }
    this.ints = new Int32Array(buffer, 0, STRETCH_INT_SLOTS);
    this.floats = new Float32Array(buffer, STRETCH_INT_SLOTS * 4, STRETCH_FLOAT_SLOTS);
  }

  get engaged(): boolean {
    return Atomics.load(this.ints, STRETCH_ENGAGED) === 1;
  }

  set engaged(value: boolean) {
    Atomics.store(this.ints, STRETCH_ENGAGED, value ? 1 : 0);
  }

  get status(): number {
    return Atomics.load(this.ints, STRETCH_STATUS);
  }

  set status(value: number) {
    Atomics.store(this.ints, STRETCH_STATUS, value);
  }

  get rate(): number {
    return this.floats[STRETCH_RATE]!;
  }

  get semitones(): number {
    return this.floats[STRETCH_SEMITONES]!;
  }

  /** Writes rate and key. Values are normalised so the audio thread never sees nonsense. */
  set(settings: StretchSettings): void {
    const s = normaliseStretch(settings);
    this.floats[STRETCH_RATE] = s.rate;
    this.floats[STRETCH_SEMITONES] = s.semitones;
  }

  /** Audio thread: publishes the playhead for an epoch. The epoch is stored last. */
  report(epoch: number, heardFrames: number, done: boolean): void {
    Atomics.store(this.ints, STRETCH_REPORT_HEARD, heardFrames);
    Atomics.store(this.ints, STRETCH_REPORT_DONE, done ? 1 : 0);
    Atomics.store(this.ints, STRETCH_REPORT_EPOCH, epoch);
  }

  /**
   * UI thread: the heard frames for `epoch`, or null when the audio thread has
   * not yet reported for it (the few ms after a seek). Read epoch, value,
   * epoch: a report that changed in between is discarded rather than mixed.
   */
  heardFor(epoch: number): { readonly heard: number; readonly done: boolean } | null {
    const before = Atomics.load(this.ints, STRETCH_REPORT_EPOCH);
    const heard = Atomics.load(this.ints, STRETCH_REPORT_HEARD);
    const done = Atomics.load(this.ints, STRETCH_REPORT_DONE) === 1;
    const after = Atomics.load(this.ints, STRETCH_REPORT_EPOCH);
    if (before !== epoch || after !== epoch) return null;
    return { heard, done };
  }
}

/**
 * The song frame being heard. `baseFrame` is where the current epoch started;
 * `report` is the audio thread's heard count for that epoch, or null before its
 * first report (then the playhead holds at the seek target, which is also
 * where the audio will start).
 */
export function playheadFrame(baseFrame: number, report: { readonly heard: number } | null, totalFrames: number): number {
  const heard = report ? Math.max(0, report.heard) : 0;
  return Math.min(totalFrames, baseFrame + heard);
}

/** Seconds of the ORIGINAL song left, in wall-clock seconds at `rate`. */
export function stretchedSecondsRemaining(songSecondsRemaining: number, rate: number): number {
  return songSecondsRemaining / normaliseStretch({ rate, semitones: 0 }).rate;
}

/** Plain-language labels for the controls. */
export function rateLabel(rate: number): string {
  const r = normaliseStretch({ rate, semitones: 0 }).rate;
  return `${Math.round(r * 100)}%`;
}

export function semitoneLabel(semitones: number): string {
  const s = normaliseStretch({ rate: 1, semitones }).semitones;
  if (s === 0) return 'Original key';
  const sign = s > 0 ? '+' : '−';
  const n = Math.abs(s);
  return `${sign}${n} semitone${n === 1 ? '' : 's'}`;
}
