/**
 * Peak envelopes for waveform display.
 *
 * One pass over a `FrameSource`, one value per bin: max |x| across every channel
 * in that bin. Memory is bounded by the read block, not by the song, so this runs
 * off an OPFS WAV on a phone as happily as off an AudioBuffer.
 *
 * Bin `i` covers frames [floor(i·F/B), floor((i+1)·F/B)). Every frame lands in
 * exactly one bin and no bin is skipped; with B > F the surplus bins read zero.
 * (Computing bin size as F/B by integer division and patching the result with a
 * resample afterwards — the obvious shortcut — loses up to B−1 frames at the end.)
 *
 * The envelope returned here is RAW: the peaks are in sample units, not normalised.
 * Normalising each stem to its own peak is wrong for a mixer — a near-silent piano
 * then draws as tall as the drums, which inverts what the user is looking for.
 * `scaleEnvelopes` divides a whole set by one shared peak instead.
 *
 * Non-finite samples are ignored rather than propagated: one NaN in a stem would
 * otherwise set the shared scale and flatten every waveform on screen.
 */
import type { FrameSource } from '../separation/engine.ts';

export interface PeakEnvelope {
  /** Raw max |x| per bin, in sample units. Length is the requested bin count. */
  readonly bins: Float32Array;
  /** Largest value in `bins` (0 for silence or an empty source). */
  readonly peak: number;
  /** Frames the envelope was computed over. */
  readonly frames: number;
}

export interface EnvelopeOptions {
  /** Channels to read from the source; the peak is taken across all of them. Default 2. */
  readonly channels?: number;
  /** Upper bound on frames held in memory at once. Default 65536 (512 KiB for stereo float32). */
  readonly maxFramesPerRead?: number;
}

const DEFAULT_MAX_READ = 1 << 16;

/** Reads `source` once and reduces it to `bins` peak values. */
export async function peakEnvelope(source: FrameSource, bins: number, opts: EnvelopeOptions = {}): Promise<PeakEnvelope> {
  if (!Number.isSafeInteger(bins) || bins < 1) {
    throw new RangeError(`bins must be a positive integer, got ${bins}`);
  }
  const channels = opts.channels ?? 2;
  if (!Number.isSafeInteger(channels) || channels < 1) {
    throw new RangeError(`channels must be a positive integer, got ${channels}`);
  }
  const maxFramesPerRead = opts.maxFramesPerRead ?? DEFAULT_MAX_READ;
  if (!Number.isSafeInteger(maxFramesPerRead) || maxFramesPerRead < 1) {
    throw new RangeError(`maxFramesPerRead must be a positive integer, got ${maxFramesPerRead}`);
  }

  const frames = source.totalFrames;
  if (!Number.isSafeInteger(frames) || frames < 0) {
    throw new RangeError(`source.totalFrames must be a non-negative integer, got ${frames}`);
  }
  const out = new Float32Array(bins);
  if (frames === 0) return { bins: out, peak: 0, frames: 0 };

  const scratch: Float32Array[] = Array.from({ length: channels }, () => new Float32Array(maxFramesPerRead));
  let peak = 0;

  for (let i = 0; i < bins; i++) {
    const binStart = Math.floor((i * frames) / bins);
    const binEnd = Math.floor(((i + 1) * frames) / bins);
    let binMax = 0;
    for (let start = binStart; start < binEnd; start += maxFramesPerRead) {
      const n = Math.min(maxFramesPerRead, binEnd - start);
      await source.read(start, n, scratch);
      for (let c = 0; c < channels; c++) {
        const plane = scratch[c]!;
        for (let k = 0; k < n; k++) {
          const a = Math.abs(plane[k]!);
          // Also excludes NaN: every comparison with NaN is false.
          if (a > binMax && a !== Infinity) binMax = a;
        }
      }
    }
    out[i] = binMax;
    if (binMax > peak) peak = binMax;
  }

  return { bins: out, peak, frames };
}

/**
 * Divides a set of envelopes by one shared peak, so their heights stay comparable:
 * the loudest bin of the loudest stem reaches 1 and a quiet stem looks quiet.
 *
 * @param referencePeak scale to divide by — pass the mixture's peak to draw stems
 * against the mix. Defaults to the largest peak among `envelopes`.
 * @returns new arrays in [0, 1]; the inputs are not mutated. A reference peak of 0
 * (or a set that is entirely silent) yields all zeros rather than NaN.
 */
export function scaleEnvelopes<K extends string>(
  envelopes: Readonly<Record<K, PeakEnvelope>>,
  referencePeak?: number,
): Record<K, Float32Array> {
  const keys = Object.keys(envelopes) as K[];
  let scale = referencePeak ?? 0;
  if (referencePeak === undefined) {
    for (const k of keys) scale = Math.max(scale, envelopes[k].peak);
  } else if (!Number.isFinite(referencePeak) || referencePeak < 0) {
    throw new RangeError(`referencePeak must be a non-negative finite number, got ${referencePeak}`);
  }

  const inv = scale > 0 ? 1 / scale : 0;
  const out = {} as Record<K, Float32Array>;
  for (const k of keys) {
    const src = envelopes[k].bins;
    const dst = new Float32Array(src.length);
    for (let i = 0; i < src.length; i++) dst[i] = Math.min(1, src[i]! * inv);
    out[k] = dst;
  }
  return out;
}
