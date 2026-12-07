/**
 * Song key estimation: a pitch-class profile of the song, matched against the
 * Krumhansl–Kessler key profiles (24 keys, Pearson correlation).
 *
 * Pipeline, one pass over the sources (memory bounded by one analysis frame):
 *
 *   sources ──sum to mono──▶ Hann frame (≈0.34–0.37 s) ──FFT──▶ spectral peaks
 *     ──parabolic interpolation──▶ 10-cent histogram (120 bins, C = 0)
 *     ──tuning offset (circular mean)──▶ fold to 12 pitch classes (cos² weight)
 *     ──per-frame L1 normalise, sum──▶ chroma ──correlate × 24──▶ ranked keys
 *
 * Choices, and why:
 * - **Peaks, not every bin.** A bin between two partials carries leakage, and the
 *   noise floor is spread over every pitch class alike; only the strongest
 *   `PEAKS_PER_FRAME` local maxima vote.
 * - **Tuning is estimated, not assumed.** A recording a quarter-tone off A440
 *   would otherwise put half of every note in the neighbouring pitch class. The
 *   histogram's phase within one semitone is that offset.
 * - **Each frame votes once** (L1 normalised), so a loud chorus does not outvote
 *   the verses; frames below −80 dBFS RMS do not vote at all, nor frames whose
 *   pitched content in range is more than 30 dB below their strongest line
 *   (`IN_RANGE_GATE`: otherwise a sub-bass votes with its window leakage).
 * - **Frames are spread over the whole song** (at most `maxFrames`), so a long
 *   song costs the same as a short one.
 *
 * The caller decides what goes in: the app passes the tonal stems (everything
 * but drums), because drums have no key and their broadband peaks only add noise.
 *
 * Known limits (stated, not hidden): one key per song (a modulation reads as
 * whichever key holds longer); relative major/minor pairs share their notes and
 * are the usual confusion, which is why `margin` and the runner-up are returned
 * for the UI to show; modal music (Dorian, Mixolydian) is reported as the
 * nearest major or minor.
 */
import type { FrameSource } from '../separation/engine.ts';
import { FFT } from './fft.ts';

export type KeyMode = 'major' | 'minor';

export interface SongKey {
  /** Pitch class of the tonic, C = 0 … B = 11. */
  readonly tonic: number;
  readonly mode: KeyMode;
}

export interface KeyScore extends SongKey {
  /** Pearson correlation of the chroma with this key's profile, −1 … 1. */
  readonly correlation: number;
}

export interface KeyAnalysis {
  /** The best key; `ranked[0]` restated. */
  readonly key: SongKey;
  /** All 24 keys, best first. */
  readonly ranked: readonly KeyScore[];
  /** Best minus second-best correlation: small means "could be either". */
  readonly margin: number;
  /** `margin < AMBIGUOUS_MARGIN`: the UI should name the runner-up too. */
  readonly ambiguous: boolean;
  /** The 12-bin chroma (sums to 1), C first. */
  readonly chroma: readonly number[];
  /** Estimated deviation from A440, in cents (−50 … 50). */
  readonly tuningCents: number;
  /** Frames that voted (above the silence gate). */
  readonly frames: number;
}

/** Krumhansl & Kessler (1982) probe-tone ratings, tonic first. */
export const KK_MAJOR = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88] as const;
export const KK_MINOR = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17] as const;

/** Below this best-vs-runner-up margin the estimate is shown as uncertain. */
export const AMBIGUOUS_MARGIN = 0.05;

const BINS_PER_SEMITONE = 10;
const FINE_BINS = 12 * BINS_PER_SEMITONE;
const PEAKS_PER_FRAME = 40;
const F_MIN = 65; // C2: below this a 16384-point frame cannot separate semitones
const F_MAX = 4200;
/** −80 dBFS RMS. */
const SILENCE_RMS = 1e-4;
/**
 * A frame votes only if its strongest in-range peak is within 30 dB of the
 * strongest line anywhere in its spectrum. Without it, a stem whose energy is
 * all below `F_MIN` (a sub-bass) votes with its own window leakage: a Hann
 * window leaks a 60 Hz tone into the range at −36 dB [M], 55 Hz at −48 dB —
 * found by the stored-stems E2E, where a lone 55 Hz bass read as "E♭ major".
 */
const IN_RANGE_GATE = Math.pow(10, -30 / 20);
/** C0 in Hz with A4 = 440. */
const C0 = 440 * Math.pow(2, -57 / 12);

export interface KeyOptions {
  /** At most this many analysis frames, spread evenly over the song. Default 600. */
  readonly maxFrames?: number;
  /** Channels read from each source. Default 2. */
  readonly channels?: number;
  /** Reports 0 … 1 as frames are read. */
  readonly onProgress?: (fraction: number) => void;
  /** Checked between frames; an aborted signal rejects with its reason. */
  readonly signal?: AbortSignal;
}

/** Analysis frame: the smallest power of two covering ≈ 0.33 s (16384 at 44.1 and 48 kHz). */
export function keyFrameSize(sampleRate: number): number {
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) throw new RangeError(`sampleRate must be positive, got ${sampleRate}`);
  let n = 2048;
  while (n < sampleRate * 0.33) n *= 2;
  return n;
}

/** Frame start positions: evenly spread, at most `maxFrames`, never overlapping more than needed. */
export function keyFrameStarts(totalFrames: number, frameSize: number, maxFrames: number): number[] {
  if (!Number.isSafeInteger(maxFrames) || maxFrames < 1) throw new RangeError(`maxFrames must be a positive integer, got ${maxFrames}`);
  if (totalFrames <= frameSize) return [0];
  const span = totalFrames - frameSize;
  const count = Math.min(maxFrames, Math.floor(span / frameSize) + 1);
  if (count === 1) return [0];
  const out: number[] = [];
  for (let i = 0; i < count; i++) out.push(Math.round((i * span) / (count - 1)));
  return out;
}

/**
 * Accumulates the 10-cent pitch histogram frame by frame. Kept separate from the
 * reading so it can be fed synthetic frames in tests.
 */
export class PitchHistogram {
  readonly frameSize: number;
  readonly sampleRate: number;
  readonly #fft: FFT;
  readonly #window: Float64Array;
  readonly #re: Float64Array;
  readonly #im: Float64Array;
  readonly #mag: Float64Array;
  readonly #kMin: number;
  readonly #kMax: number;
  readonly #fine = new Float64Array(FINE_BINS);
  #frames = 0;

  constructor(sampleRate: number, frameSize = keyFrameSize(sampleRate)) {
    this.sampleRate = sampleRate;
    this.frameSize = frameSize;
    this.#fft = new FFT(frameSize);
    this.#window = new Float64Array(frameSize);
    for (let i = 0; i < frameSize; i++) this.#window[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / frameSize);
    this.#re = new Float64Array(frameSize);
    this.#im = new Float64Array(frameSize);
    this.#mag = new Float64Array(frameSize / 2 + 1);
    this.#kMin = Math.max(2, Math.ceil((F_MIN * frameSize) / sampleRate));
    this.#kMax = Math.min(frameSize / 2 - 2, Math.floor((F_MAX * frameSize) / sampleRate));
  }

  /** Frames that voted so far. */
  get frames(): number {
    return this.#frames;
  }

  /** The raw 120-bin histogram (a copy). Bin 0 is C, 10 cents wide. */
  get fine(): Float64Array {
    return this.#fine.slice();
  }

  /**
   * Adds one mono frame (`frame.length === frameSize`). Non-finite samples count
   * as silence. Returns whether the frame voted.
   */
  add(frame: Float32Array | Float64Array): boolean {
    const n = this.frameSize;
    if (frame.length !== n) throw new RangeError(`frame must have ${n} samples, got ${frame.length}`);
    const re = this.#re;
    const im = this.#im;
    let energy = 0;
    for (let i = 0; i < n; i++) {
      const x = frame[i]!;
      const v = Number.isFinite(x) ? x : 0;
      energy += v * v;
      re[i] = v * this.#window[i]!;
      im[i] = 0;
    }
    if (Math.sqrt(energy / n) < SILENCE_RMS) return false;
    this.#fft.forward(re, im);
    const mag = this.#mag;
    let strongest = 0;
    for (let k = 1; k <= n / 2; k++) {
      const m = Math.hypot(re[k]!, im[k]!);
      mag[k] = m;
      if (m > strongest) strongest = m;
    }

    // The strongest local maxima in range.
    const peaks: { k: number; m: number }[] = [];
    for (let k = this.#kMin; k <= this.#kMax; k++) {
      const m = mag[k]!;
      if (m > 0 && m > mag[k - 1]! && m >= mag[k + 1]!) peaks.push({ k, m });
    }
    if (peaks.length === 0) return false;
    peaks.sort((a, b) => b.m - a.m);
    if (peaks[0]!.m < strongest * IN_RANGE_GATE) return false;
    const used = peaks.length > PEAKS_PER_FRAME ? peaks.slice(0, PEAKS_PER_FRAME) : peaks;

    const local = new Float64Array(FINE_BINS);
    let total = 0;
    for (const { k, m } of used) {
      // Parabolic interpolation on log magnitude: the partial's true frequency.
      const a = Math.log(mag[k - 1]! + 1e-30);
      const b = Math.log(m);
      const c = Math.log(mag[k + 1]! + 1e-30);
      const den = a - 2 * b + c;
      const delta = den < 0 ? Math.max(-0.5, Math.min(0.5, (0.5 * (a - c)) / den)) : 0;
      const freq = ((k + delta) * this.sampleRate) / n;
      // Position in 10-cent bins above C, folded into one octave; split linearly between two bins.
      const pos = ((((1200 * Math.log2(freq / C0)) / 10) % FINE_BINS) + FINE_BINS) % FINE_BINS;
      const lo = Math.floor(pos);
      const frac = pos - lo;
      local[lo % FINE_BINS]! += m * (1 - frac);
      local[(lo + 1) % FINE_BINS]! += m * frac;
      total += m;
    }
    if (!(total > 0)) return false;
    for (let i = 0; i < FINE_BINS; i++) this.#fine[i]! += local[i]! / total;
    this.#frames++;
    return true;
  }
}

/**
 * Tuning offset in semitones (−0.5 … 0.5): the circular mean of the histogram's
 * position within a semitone. 0 for an empty histogram.
 */
export function tuningOffset(fine: ArrayLike<number>): number {
  if (fine.length !== FINE_BINS) throw new RangeError(`histogram must have ${FINE_BINS} bins`);
  let s = 0;
  let c = 0;
  for (let i = 0; i < FINE_BINS; i++) {
    const phase = (2 * Math.PI * (i % BINS_PER_SEMITONE)) / BINS_PER_SEMITONE;
    s += fine[i]! * Math.sin(phase);
    c += fine[i]! * Math.cos(phase);
  }
  if (s === 0 && c === 0) return 0;
  return Math.atan2(s, c) / (2 * Math.PI);
}

/** Folds the 10-cent histogram into 12 pitch classes around `offset` semitones (sums to 1, or all 0). */
export function foldChroma(fine: ArrayLike<number>, offset: number): number[] {
  const chroma = new Array<number>(12).fill(0);
  for (let i = 0; i < FINE_BINS; i++) {
    const p = i / BINS_PER_SEMITONE - offset;
    const s = Math.round(p);
    const d = p - s;
    const w = Math.cos(Math.PI * d) ** 2;
    chroma[((s % 12) + 12) % 12]! += fine[i]! * w;
  }
  const sum = chroma.reduce((a, b) => a + b, 0);
  return sum > 0 ? chroma.map((v) => v / sum) : chroma;
}

function pearson(x: readonly number[], y: readonly number[]): number {
  const n = x.length;
  let mx = 0;
  let my = 0;
  for (let i = 0; i < n; i++) {
    mx += x[i]!;
    my += y[i]!;
  }
  mx /= n;
  my /= n;
  let sxy = 0;
  let sxx = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    const dx = x[i]! - mx;
    const dy = y[i]! - my;
    sxy += dx * dy;
    sxx += dx * dx;
    syy += dy * dy;
  }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
}

/** All 24 keys scored against `chroma`, best first. Null when the chroma is flat (no pitch content). */
export function rankKeys(chroma: readonly number[]): KeyScore[] | null {
  if (chroma.length !== 12) throw new RangeError('chroma must have 12 bins');
  if (chroma.some((v) => !Number.isFinite(v))) return null;
  const max = Math.max(...chroma);
  const min = Math.min(...chroma);
  if (!(max > min)) return null;
  const out: KeyScore[] = [];
  for (const mode of ['major', 'minor'] as const) {
    const profile = mode === 'major' ? KK_MAJOR : KK_MINOR;
    for (let tonic = 0; tonic < 12; tonic++) {
      // The profile rotated so its tonic sits on `tonic`.
      const rotated = Array.from({ length: 12 }, (_, pc) => profile[(pc - tonic + 12) % 12]!);
      out.push({ tonic, mode, correlation: pearson(chroma, rotated) });
    }
  }
  // Ties (exactly equal correlations) keep a fixed order: major before minor, C upward.
  return out.sort((a, b) => b.correlation - a.correlation);
}

/** Key from a finished histogram, or null when it holds no pitch content. */
export function keyFromHistogram(fine: ArrayLike<number>, frames: number): KeyAnalysis | null {
  const offset = tuningOffset(fine);
  const chroma = foldChroma(fine, offset);
  const ranked = rankKeys(chroma);
  if (!ranked) return null;
  const margin = ranked[0]!.correlation - ranked[1]!.correlation;
  return {
    key: { tonic: ranked[0]!.tonic, mode: ranked[0]!.mode },
    ranked,
    margin,
    ambiguous: margin < AMBIGUOUS_MARGIN,
    chroma,
    tuningCents: offset * 100,
    frames,
  };
}

/**
 * Estimates the key of the sum of `sources` (the tonal stems). All sources must
 * share a sample rate; the longest sets the length and shorter ones read as
 * silence past their end. Resolves null when no frame is above the silence
 * gate. Noise still yields a key (its chroma is never exactly flat), with a
 * margin near zero, so the UI's "ambiguous" wording covers it.
 */
export async function analyseKey(sources: readonly FrameSource[], opts: KeyOptions = {}): Promise<KeyAnalysis | null> {
  if (sources.length === 0) throw new RangeError('analyseKey needs at least one source');
  const sampleRate = sources[0]!.sampleRate;
  for (const s of sources) {
    if (s.sampleRate !== sampleRate) throw new RangeError(`sources disagree on sample rate: ${s.sampleRate} vs ${sampleRate}`);
  }
  const channels = opts.channels ?? 2;
  if (!Number.isSafeInteger(channels) || channels < 1) throw new RangeError(`channels must be a positive integer, got ${channels}`);
  const histogram = new PitchHistogram(sampleRate);
  const n = histogram.frameSize;
  const total = Math.max(...sources.map((s) => s.totalFrames));
  const starts = keyFrameStarts(total, n, opts.maxFrames ?? 600);
  const scratch = Array.from({ length: channels }, () => new Float32Array(n));
  const mono = new Float32Array(n);

  for (let f = 0; f < starts.length; f++) {
    if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('aborted');
    const start = starts[f]!;
    mono.fill(0);
    for (const source of sources) {
      const avail = Math.max(0, Math.min(n, source.totalFrames - start));
      if (avail === 0) continue;
      await source.read(start, avail, scratch);
      for (let c = 0; c < channels; c++) {
        const plane = scratch[c]!;
        for (let i = 0; i < avail; i++) mono[i]! += plane[i]! / channels;
      }
    }
    histogram.add(mono);
    opts.onProgress?.((f + 1) / starts.length);
  }
  return keyFromHistogram(histogram.fine, histogram.frames);
}

const MAJOR_NAMES = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'A♭', 'A', 'B♭', 'B'] as const;
const MINOR_NAMES = ['C', 'C♯', 'D', 'E♭', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'B♭', 'B'] as const;

/** "A minor", "E♭ major": the spelling a key signature would use (at most 6 flats or sharps). */
export function keyLabel(key: SongKey): string {
  const names = key.mode === 'major' ? MAJOR_NAMES : MINOR_NAMES;
  return `${names[((key.tonic % 12) + 12) % 12]} ${key.mode}`;
}

/** The key after transposing by `semitones` (any integer, wraps the octave). */
export function transposeKey(key: SongKey, semitones: number): SongKey {
  if (!Number.isInteger(semitones)) throw new RangeError(`semitones must be an integer, got ${semitones}`);
  return { tonic: (((key.tonic + semitones) % 12) + 12) % 12, mode: key.mode };
}

/** Every key, majors then minors, C upward: the override list. */
export const ALL_KEYS: readonly SongKey[] = (['major', 'minor'] as const).flatMap((mode) =>
  Array.from({ length: 12 }, (_, tonic) => ({ tonic, mode })),
);

/** Stable string id for a key ("9m", "3M"), for `<select>` values and storage. */
export function keyId(key: SongKey): string {
  return `${key.tonic}${key.mode === 'major' ? 'M' : 'm'}`;
}

/** Inverse of `keyId`; null for anything else. */
export function parseKeyId(id: string): SongKey | null {
  const m = /^(1[01]|[0-9])([Mm])$/.exec(id);
  return m ? { tonic: Number(m[1]), mode: m[2] === 'M' ? 'major' : 'minor' } : null;
}

/** True when `a` and `b` are relative keys (same notes): C major / A minor. */
export function isRelative(a: SongKey, b: SongKey): boolean {
  if (a.mode === b.mode) return false;
  const major = a.mode === 'major' ? a : b;
  const minor = a.mode === 'major' ? b : a;
  return (major.tonic + 9) % 12 === minor.tonic;
}

/**
 * What the key control shows: the song's key, and the key it is heard in after
 * the transposition. `override` (the person's choice) wins over the estimate.
 */
export function keyReadout(
  estimate: KeyAnalysis | null,
  override: SongKey | null,
  semitones: number,
): { readonly song: SongKey; readonly heard: SongKey; readonly source: 'override' | 'estimate'; readonly alternative: SongKey | null } | null {
  const song = override ?? estimate?.key ?? null;
  if (!song) return null;
  const alternative = !override && estimate?.ambiguous ? { tonic: estimate.ranked[1]!.tonic, mode: estimate.ranked[1]!.mode } : null;
  return { song, heard: transposeKey(song, semitones), source: override ? 'override' : 'estimate', alternative };
}
