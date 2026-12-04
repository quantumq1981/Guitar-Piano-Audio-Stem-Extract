/**
 * Mixdown: sum stems with per-stem gains into one interleaved-ready planar block
 * stream, so the user can save the mix they just built, not only its parts.
 *
 * Block by block over `FrameSource`s, so the sources may be OPFS files and peak
 * memory is one block per channel regardless of song length.
 *
 * Gains arrive already resolved — solo and mute are the UI's business
 * (`resolveGains` in the web app), not core's. A gain of exactly 0 means the
 * source is never read, which on the disk path saves the I/O outright.
 *
 * Samples are NOT altered to avoid clipping. A sum of stems at unity reproduces
 * the mixture; a boosted fader can exceed full scale, and silently normalising
 * would break that identity. The measured `peak` comes back so the caller can warn
 * (`StoredStems` already has that notice), and the integer WAV encoders clamp —
 * the same contract as the server pipeline, which leaves float masters unnormalised
 * "to preserve the mixture sum".
 */
import type { FrameSource } from '../separation/engine.ts';

export interface MixTrack {
  readonly source: FrameSource;
  /** Linear gain, already resolved for solo/mute. 0 skips the source entirely. */
  readonly gain: number;
}

/**
 * Receives each finalised block in ascending frame order. The arrays are views into
 * reused scratch buffers, valid only until the next call — copy what you keep.
 * An async sink is awaited before the next block is mixed.
 */
export type MixBlockSink = (planar: readonly Float32Array[], startFrame: number) => Promise<void> | void;

export interface MixdownOptions {
  /** Output channels. Default 2. */
  readonly channels?: number;
  /** Frames per block. Default 32768 (256 KiB for stereo float32). */
  readonly blockFrames?: number;
}

export interface MixdownResult {
  readonly frames: number;
  readonly channels: number;
  /** Largest |sample| in the mix. > 1 means integer formats will clamp. */
  readonly peak: number;
  /** True when a source produced a NaN or Infinity, which was treated as 0. */
  readonly hadNonFiniteInput: boolean;
}

const DEFAULT_BLOCK_FRAMES = 1 << 15;

/**
 * Mixes `tracks` and hands the result to `sink` one block at a time.
 *
 * Length is the longest source; a source that ends early contributes silence after
 * its end, so stems of unequal length mix without an error. `sink` is not called
 * at all when the mix is empty.
 */
export async function mixdown(
  tracks: readonly MixTrack[],
  sink: MixBlockSink,
  opts: MixdownOptions = {},
): Promise<MixdownResult> {
  if (tracks.length === 0) throw new RangeError('At least one track is required');
  const channels = opts.channels ?? 2;
  if (!Number.isSafeInteger(channels) || channels < 1) {
    throw new RangeError(`channels must be a positive integer, got ${channels}`);
  }
  const blockFrames = opts.blockFrames ?? DEFAULT_BLOCK_FRAMES;
  if (!Number.isSafeInteger(blockFrames) || blockFrames < 1) {
    throw new RangeError(`blockFrames must be a positive integer, got ${blockFrames}`);
  }

  let frames = 0;
  const rate = tracks[0]!.source.sampleRate;
  for (const t of tracks) {
    if (!Number.isFinite(t.gain)) throw new RangeError(`Track gain must be finite, got ${t.gain}`);
    const n = t.source.totalFrames;
    if (!Number.isSafeInteger(n) || n < 0) throw new RangeError(`source.totalFrames must be a non-negative integer, got ${n}`);
    // Resampling is the decoder's job; mixing unequal rates would silently pitch-shift a stem.
    if (t.source.sampleRate !== rate) {
      throw new RangeError(`All tracks must share a sample rate; got ${rate} and ${t.source.sampleRate}`);
    }
    frames = Math.max(frames, n);
  }
  if (frames === 0) return { frames: 0, channels, peak: 0, hadNonFiniteInput: false };

  const acc: Float32Array[] = Array.from({ length: channels }, () => new Float32Array(blockFrames));
  const scratch: Float32Array[] = Array.from({ length: channels }, () => new Float32Array(blockFrames));
  const view: Float32Array[] = new Array<Float32Array>(channels);
  const audible = tracks.filter((t) => t.gain !== 0);
  let peak = 0;
  let hadNonFiniteInput = false;

  for (let start = 0; start < frames; start += blockFrames) {
    const n = Math.min(blockFrames, frames - start);
    for (const plane of acc) plane.fill(0, 0, n);

    for (const track of audible) {
      const available = track.source.totalFrames - start;
      if (available <= 0) continue;
      const take = Math.min(n, available);
      await track.source.read(start, take, scratch);
      const g = track.gain;
      for (let c = 0; c < channels; c++) {
        const dst = acc[c]!;
        const src = scratch[c]!;
        for (let k = 0; k < take; k++) {
          const v = src[k]! * g;
          if (Number.isFinite(v)) dst[k]! += v;
          else hadNonFiniteInput = true;
        }
      }
    }

    for (let c = 0; c < channels; c++) {
      const plane = acc[c]!;
      for (let k = 0; k < n; k++) {
        const a = Math.abs(plane[k]!);
        if (a > peak) peak = a;
      }
      view[c] = n === blockFrames ? plane : plane.subarray(0, n);
    }
    await sink(view, start);
  }

  return { frames, channels, peak, hadNonFiniteInput };
}
