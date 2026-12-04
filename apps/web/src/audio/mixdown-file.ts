/**
 * Builds a WAV file from the mix the user has set up — the faders, solos and mutes
 * as they stand, summed into one stereo file.
 *
 * The PCM is assembled as a list of block-sized byte arrays and handed to `Blob`,
 * so nothing holds the whole file as one contiguous buffer; the browser is free to
 * spill the blob to disk. That matters on a phone, where a 4-minute 24-bit stereo
 * mix is ~63 MB.
 */
import type { FrameSource, MixTrack, StemName, WavFormat } from '@stemsplit/core';
import { MODEL_SAMPLE_RATE, encodePcmBlock, encodeWavHeader, mixdown } from '@stemsplit/core';
import type { StemChannelState } from './mix-logic.ts';
import { resolveGains } from './mix-logic.ts';

export interface MixdownFile {
  readonly blob: Blob;
  readonly frames: number;
  /** Largest |sample| in the mix; > 1 means the integer encoding clamped. */
  readonly peak: number;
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
): Promise<MixdownFile | null> {
  const gains = resolveGains(states as Record<StemName, StemChannelState>);
  const tracks: MixTrack[] = [];
  for (const [stem, gain] of Object.entries(gains) as [StemName, number][]) {
    const source = sources[stem];
    if (source && source.totalFrames > 0) tracks.push({ source, gain });
  }
  if (tracks.length === 0 || tracks.every((t) => t.gain === 0)) return null;

  const format: WavFormat = { sampleRate: tracks[0]!.source.sampleRate || MODEL_SAMPLE_RATE, channels: 2, sampleFormat: bits === 16 ? 'pcm16' : 'pcm24' };
  const parts: Uint8Array[] = [];
  const result = await mixdown(
    tracks,
    (planar) => {
      parts.push(encodePcmBlock(planar, format.sampleFormat));
    },
    { channels: format.channels },
  );
  if (result.frames === 0) return null;

  const header = encodeWavHeader(result.frames, format);
  const blob = new Blob([header as Uint8Array<ArrayBuffer>, ...parts.map((p) => p as Uint8Array<ArrayBuffer>)], { type: 'audio/wav' });
  return { blob, frames: result.frames, peak: result.peak };
}

export function mixdownFilename(base: string, bits: 16 | 24): string {
  return `${base} - mix${bits === 24 ? ' (24-bit)' : ''}.wav`;
}
