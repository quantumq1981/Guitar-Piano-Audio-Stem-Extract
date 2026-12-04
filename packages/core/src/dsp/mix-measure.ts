/**
 * Measures a mix without keeping it: one streaming pass over the same `FrameSource`s
 * `mixdown` would sum, feeding the loudness and true-peak meters instead of a file.
 *
 * This is what makes a loudness-targeted export possible on a phone. The alternative
 * — build the file, measure it, then rebuild it — needs the whole mix in memory or on
 * disk twice. Here the cost is a second read of the stems (a few MB of block buffers,
 * whatever the song's length) plus about 60 ms of metering per four minutes [M].
 *
 * Two passes are unavoidable: the gain depends on the loudness of the whole mix, so
 * nothing can be written until the last block has been read. What IS avoidable is
 * materialising the mix twice, and that is what this avoids.
 */
import { LoudnessMeter } from './loudness.ts';
import type { MixTrack, MixdownOptions } from './mixdown.ts';
import { mixdown } from './mixdown.ts';
import { TruePeakMeter } from './true-peak.ts';

export interface MixMeasurement {
  readonly frames: number;
  readonly channels: number;
  readonly sampleRate: number;
  /** Integrated loudness, LUFS, or null when nothing passed the gates. */
  readonly integratedLufs: number | null;
  /** Loudness range, LU, or null with too little audio. */
  readonly rangeLu: number | null;
  /** Largest inter-sample value, linear. 1 is 0 dBFS. */
  readonly truePeak: number;
  /** Largest stored sample, linear — what `mixdown` alone reports. */
  readonly samplePeak: number;
  readonly hadNonFiniteInput: boolean;
}

/**
 * Mixes `tracks` into the meters and throws the audio away.
 *
 * The gains are the ones the mix will actually use, so the measurement describes the
 * file the user is about to get — not the stems at unity.
 */
export async function measureMix(tracks: readonly MixTrack[], opts: MixdownOptions = {}): Promise<MixMeasurement> {
  const channels = opts.channels ?? 2;
  const sampleRate = tracks[0]?.source.sampleRate ?? 0;
  if (!Number.isFinite(sampleRate) || sampleRate <= 0) {
    throw new RangeError(`Tracks must carry a positive sample rate, got ${sampleRate}`);
  }
  const loudness = new LoudnessMeter(sampleRate, channels);
  const peak = new TruePeakMeter(channels);

  const result = await mixdown(
    tracks,
    (planar, _startFrame) => {
      const frames = planar[0]?.length ?? 0;
      loudness.push(planar, frames);
      peak.push(planar, frames);
    },
    opts,
  );

  const l = loudness.result();
  const p = peak.result();
  return {
    frames: result.frames,
    channels: result.channels,
    sampleRate,
    integratedLufs: l.integratedLufs,
    rangeLu: l.rangeLu,
    truePeak: p.truePeak,
    samplePeak: p.samplePeak,
    hadNonFiniteInput: result.hadNonFiniteInput || l.hadNonFiniteInput || p.hadNonFiniteInput,
  };
}

/**
 * Folds a master gain into per-track gains.
 *
 * Distributing the master into each track is exactly equivalent to scaling the sum —
 * multiplication distributes over addition — and it means `mixdown` needs no master
 * parameter and no second multiply per sample. A track at exactly 0 stays at 0, so
 * the "gain 0 skips the read" optimisation survives.
 */
export function withMasterGain(tracks: readonly MixTrack[], gain: number): MixTrack[] {
  if (!Number.isFinite(gain)) throw new RangeError(`Master gain must be finite, got ${gain}`);
  if (gain === 1) return [...tracks];
  return tracks.map((t) => ({ source: t.source, gain: t.gain * gain }));
}
