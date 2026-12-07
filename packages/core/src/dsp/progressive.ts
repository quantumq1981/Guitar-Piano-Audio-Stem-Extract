/**
 * Progressive playback: listening to a song's stems while the separation is
 * still writing them.
 *
 * The run writes every stem as a canonical WAV whose header already claims the
 * whole song, then appends PCM block by block (`wavStemSink`). So:
 *
 * - **The frontier** — frames playable in EVERY stem — follows from the file
 *   sizes alone: `min over stems of floor((size − 44) / frameBytes)`. It counts
 *   what is on disk, never what the run says it requested, so playback cannot
 *   read a frame that is not there yet. (The stems are written one after the
 *   other within a block, so they are briefly unequal; the minimum covers it.)
 * - **Will it play through?** Separation produces `p` frames a second, playback
 *   consumes `q` (the sample rate times the speed). Starting at position `x`
 *   with `a` frames available out of `T`, playback reaches the end at
 *   `t = (T − x) / q`; the frontier is then `a + p·t`. When `p ≥ q` it never
 *   catches up once ahead; otherwise it does not catch up iff
 *   `a + p·(T − x)/q ≥ T`. Waiting `w` seconds adds `p·w` to `a`, so the wait
 *   before an uninterrupted play is
 *
 *       w = max(0, (T − a − p·(T − x)/q) / p)
 *
 *   (In the head-start form used in the review: from the start with nothing
 *   done, w = T·(RTF − 1) for RTF = q/p > 1.)
 *
 * Every function here is pure; the browser side only measures sizes and time.
 */
import { WAV_HEADER_BYTES } from '../codec/wav.ts';

/** Frames fully on disk in one stem file of `fileBytes`, clamped to `[0, totalFrames]`. */
export function framesOnDisk(fileBytes: number, frameBytes: number, totalFrames: number): number {
  if (!Number.isSafeInteger(frameBytes) || frameBytes < 1) throw new RangeError(`frameBytes must be a positive integer, got ${frameBytes}`);
  if (!Number.isSafeInteger(totalFrames) || totalFrames < 0) throw new RangeError(`totalFrames must be a non-negative integer, got ${totalFrames}`);
  // A size we cannot trust is "nothing yet", never "everything".
  if (!Number.isFinite(fileBytes) || fileBytes <= WAV_HEADER_BYTES) return 0;
  return Math.min(totalFrames, Math.floor((fileBytes - WAV_HEADER_BYTES) / frameBytes));
}

/** Frames playable in every stem: the smallest per-stem count. 0 with no stems. */
export function commonFrontier(fileSizes: readonly number[], frameBytes: number, totalFrames: number): number {
  if (fileSizes.length === 0) return 0;
  let min = totalFrames;
  for (const size of fileSizes) min = Math.min(min, framesOnDisk(size, frameBytes, totalFrames));
  return min;
}

export interface FrontierSample {
  /** Seconds, any monotonic clock. */
  readonly atSec: number;
  readonly frames: number;
}

/**
 * Separation speed in frames per second, from recent frontier samples: the
 * slope between the oldest and newest sample inside `windowSec`. Null until
 * there are two samples that span time and show progress (a paused or stalled
 * run has no speed, which the wait below reads as "unknown").
 */
export function productionRate(samples: readonly FrontierSample[], windowSec = 30): number | null {
  const valid = samples.filter((s) => Number.isFinite(s.atSec) && Number.isFinite(s.frames));
  if (valid.length < 2) return null;
  const last = valid[valid.length - 1]!;
  const first = valid.find((s) => last.atSec - s.atSec <= windowSec) ?? valid[0]!;
  const dt = last.atSec - first.atSec;
  const df = last.frames - first.frames;
  return dt > 0 && df > 0 ? df / dt : null;
}

export interface PlayThrough {
  /** Frames available now (the frontier). */
  readonly availableFrames: number;
  /** The song's length in frames. */
  readonly totalFrames: number;
  /** Where playback would start, in frames. */
  readonly positionFrames: number;
  /** Separation speed, frames a second; null when not known. */
  readonly produceFps: number | null;
  /** Playback speed, frames a second (sample rate × tempo). */
  readonly playFps: number;
}

/**
 * Seconds to wait before playing from `positionFrames` runs to the end without
 * reaching the frontier. 0 = play now. `null` = cannot tell (no speed measured
 * yet and the song is not finished). Non-finite inputs read as "cannot tell"
 * rather than as a confident 0.
 */
export function waitBeforePlaySec(s: PlayThrough): number | null {
  const { availableFrames: a, totalFrames: T, positionFrames: x, produceFps: p, playFps: q } = s;
  if (![a, T, x, q].every(Number.isFinite) || q <= 0 || T <= 0) return null;
  if (a >= T) return 0;
  if (p === null || !Number.isFinite(p) || p <= 0) return null;
  const from = Math.max(0, Math.min(x, T));
  // Faster than playback: only the gap to the frontier (if starting past it) has to fill.
  if (p >= q) return Math.max(0, (from - a) / p);
  return Math.max(0, (T - a - (p * (T - from)) / q) / p);
}

/** Seconds of margin kept between the playhead and the frontier before calling it "waiting". */
export const FRONTIER_MARGIN_SEC = 0.25;

/** True when playback at `positionFrames` has reached what is on disk (it is waiting, not dropping out). */
export function atFrontier(positionFrames: number, availableFrames: number, totalFrames: number, sampleRate: number): boolean {
  if (availableFrames >= totalFrames) return false;
  return positionFrames >= availableFrames - FRONTIER_MARGIN_SEC * sampleRate;
}

/** Seconds that must be on disk before listening is offered (or the whole song, if shorter). */
export const LISTEN_MIN_SEC = 10;

/** True once enough of every stem is on disk to start listening. */
export function canListen(availableFrames: number, totalFrames: number, sampleRate: number): boolean {
  if (![availableFrames, totalFrames, sampleRate].every(Number.isFinite) || totalFrames <= 0 || sampleRate <= 0) return false;
  return availableFrames > 0 && availableFrames >= Math.min(totalFrames, LISTEN_MIN_SEC * sampleRate);
}

/**
 * Seconds of playing until the playhead reaches the frontier, if it keeps
 * moving. `null` = never (the song is all there, or separation is at least as
 * fast as playback and the playhead is behind the frontier). With no measured
 * speed the separation is assumed stopped, which gives the shortest — honest —
 * answer.
 */
export function catchUpSec(s: PlayThrough): number | null {
  const { availableFrames: a, totalFrames: T, positionFrames: x, produceFps: p, playFps: q } = s;
  if (![a, T, x, q].every(Number.isFinite) || q <= 0) return null;
  if (a >= T) return null;
  const gap = Math.max(0, a - x);
  const speed = p !== null && Number.isFinite(p) && p > 0 ? p : 0;
  if (speed >= q) return gap === 0 ? 0 : null;
  return gap / (q - speed);
}

/** What the listen card says about the frontier. */
export type LiveListenStatus =
  | { readonly kind: 'complete' }
  | { readonly kind: 'waiting' }
  | { readonly kind: 'plays-through' }
  | { readonly kind: 'catches-up'; readonly inSec: number }
  | { readonly kind: 'unknown' };

/**
 * One status line for progressive playback. `waiting` when the playhead is at
 * the frontier (silence is the separation, not a dropout); `plays-through` when
 * it will never get there; `catches-up` with the seconds of playing left
 * before it does.
 */
export function liveListenStatus(s: PlayThrough & { readonly sampleRate: number }): LiveListenStatus {
  if (s.availableFrames >= s.totalFrames) return { kind: 'complete' };
  if (atFrontier(s.positionFrames, s.availableFrames, s.totalFrames, s.sampleRate)) return { kind: 'waiting' };
  const wait = waitBeforePlaySec(s);
  if (wait === 0) return { kind: 'plays-through' };
  const t = catchUpSec(s);
  if (t === null) return wait === null ? { kind: 'unknown' } : { kind: 'plays-through' };
  return { kind: 'catches-up', inSec: t };
}

/** The listen card's status line. */
export function liveListenLine(status: LiveListenStatus): string {
  switch (status.kind) {
    case 'complete':
      return 'Every part is ready.';
    case 'waiting':
      return 'Waiting for the next part…';
    case 'plays-through':
      return 'Plays to the end without stopping.';
    case 'catches-up': {
      const s = Math.max(1, Math.round(status.inSec));
      const span = s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${(s % 60).toString().padStart(2, '0')} s`;
      return `Catches up with the separation in about ${span}, then waits for each part.`;
    }
    case 'unknown':
      return 'Measuring how fast it is going…';
  }
}
