/**
 * Builds a WAV file from the mix the user has set up — the faders, solos and mutes
 * as they stand, summed into one stereo file.
 *
 * The PCM is assembled as a list of block-sized byte arrays and handed to `Blob`,
 * so nothing holds the whole file as one contiguous buffer; the browser is free to
 * spill the blob to disk. That matters on a phone, where a 4-minute 24-bit stereo
 * mix is ~63 MB.
 *
 * ## Levels
 *
 * With no `target`, this is unchanged and always will be: the samples are the sum of
 * the stems at the gains shown, unaltered, and a mix over full scale comes back with
 * its `peak` so the caller can warn. That is the same contract as the server
 * pipeline, which leaves float masters unnormalised "to preserve the mixture sum".
 *
 * With a `target`, the mix is measured first (`measureMix`, one streaming pass, no
 * file) and then written through a single master gain from `planLoudnessExport`. One
 * scalar, applied to every sample: the stems still sum to the mix, and nothing is
 * compressed or limited. When the peak ceiling binds before the loudness target, the
 * file comes out quieter than asked and `plan` says so — see `exportLevelResult`.
 */
import type { FrameSource, LoudnessExportPlan, MixMeasurement, MixTrack, StemName, WavFormat } from '@stemsplit/core';
import {
  DEFAULT_CEILING_DBTP,
  MODEL_SAMPLE_RATE,
  encodePcmBlock,
  encodeWavHeader,
  measureMix,
  mixdown,
  planLoudnessExport,
  withMasterGain,
} from '@stemsplit/core';
import type { StemChannelState } from './mix-logic.ts';
import { resolveGains } from './mix-logic.ts';

export interface MixdownTarget {
  /** Integrated loudness to aim for, LUFS. null leaves the loudness alone. */
  readonly targetLufs: number | null;
  /** True-peak ceiling, dBTP. Defaults to the core default (−1 dBTP). */
  readonly ceilingDbtp?: number;
}

export interface MixdownFile {
  readonly blob: Blob;
  readonly frames: number;
  /** Largest |sample| actually written; > 1 means the integer encoding clamped. */
  readonly peak: number;
  /** What the mix measured before any gain. Only present when a target was asked for. */
  readonly measured?: MixMeasurement;
  /** The gain that was applied and why. Only present when a target was asked for. */
  readonly plan?: LoudnessExportPlan;
}

/**
 * Mixes `sources` with the gains implied by `states` (solo and mute resolved) and
 * returns a WAV blob.
 *
 * A stem with no source is skipped. Returns null when nothing is audible — every
 * stem muted, or soloed stems that have no audio — so the caller can say so rather
 * than hand the user an empty file.
 */
export async function buildMixdown(
  sources: Readonly<Partial<Record<StemName, FrameSource>>>,
  states: Readonly<Partial<Record<StemName, StemChannelState>>>,
  bits: 16 | 24 = 24,
  target?: MixdownTarget,
): Promise<MixdownFile | null> {
  const gains = resolveGains(states as Record<StemName, StemChannelState>);
  const tracks: MixTrack[] = [];
  for (const [stem, gain] of Object.entries(gains) as [StemName, number][]) {
    const source = sources[stem];
    if (source && source.totalFrames > 0) tracks.push({ source, gain });
  }
  if (tracks.length === 0 || tracks.every((t) => t.gain === 0)) return null;

  const format: WavFormat = {
    sampleRate: tracks[0]!.source.sampleRate || MODEL_SAMPLE_RATE,
    channels: 2,
    sampleFormat: bits === 16 ? 'pcm16' : 'pcm24',
  };

  let toWrite = tracks;
  let measured: MixMeasurement | undefined;
  let plan: LoudnessExportPlan | undefined;
  if (target) {
    measured = await measureMix(tracks, { channels: format.channels });
    if (measured.frames === 0) return null;
    plan = planLoudnessExport({
      integratedLufs: measured.integratedLufs,
      truePeak: measured.truePeak,
      targetLufs: target.targetLufs,
      ceilingDbtp: target.ceilingDbtp ?? DEFAULT_CEILING_DBTP,
    });
    toWrite = withMasterGain(tracks, plan.gain);
  }

  const parts: Uint8Array[] = [];
  const result = await mixdown(
    toWrite,
    (planar) => {
      parts.push(encodePcmBlock(planar, format.sampleFormat));
    },
    { channels: format.channels },
  );
  if (result.frames === 0) return null;

  const header = encodeWavHeader(result.frames, format);
  const blob = new Blob([header as Uint8Array<ArrayBuffer>, ...parts.map((p) => p as Uint8Array<ArrayBuffer>)], { type: 'audio/wav' });
  return {
    blob,
    frames: result.frames,
    peak: result.peak,
    ...(measured === undefined ? {} : { measured }),
    ...(plan === undefined ? {} : { plan }),
  };
}

export function mixdownFilename(base: string, bits: 16 | 24): string {
  return `${base} - mix${bits === 24 ? ' (24-bit)' : ''}.wav`;
}
