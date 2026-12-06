/**
 * File ⇄ `Recording` for the enhancement screen. Local only: nothing here uploads.
 *
 * A WAV is parsed by core's codec at its own sample rate, so a lossless source keeps
 * every sample (and its rate) through analysis and export. Anything else goes
 * through `decodeAudioData` in an OfflineAudioContext at 44.1 kHz — Web Audio does not
 * expose a compressed file's native rate, and 44.1 kHz is what most MP3/AAC music is.
 */
import type { Recording } from '@stemsplit/core';
import { decodeWav, encodeWav, sourceLimitProblem, toStereoPlanar } from '@stemsplit/core';

export const COMPRESSED_DECODE_RATE = 44100;

export interface LoadedRecording {
  readonly recording: Recording;
  readonly name: string;
  /** How it was decoded, for the source line ("WAV, 48 kHz, kept as recorded"). */
  readonly how: string;
}

export class EnhanceInputError extends Error {}

const deviceMemoryGiB = (): number | null => (navigator as Navigator & { deviceMemory?: number }).deviceMemory ?? null;

function isWav(bytes: Uint8Array): boolean {
  return bytes.length >= 12 && String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' && String.fromCharCode(...bytes.subarray(8, 12)) === 'WAVE';
}

/** Up to two channels; more are folded to stereo. */
function fitChannels(channels: Float32Array[]): Float32Array[] {
  if (channels.length <= 2) return channels;
  return toStereoPlanar(channels);
}

export async function loadRecording(file: Blob, name: string): Promise<LoadedRecording> {
  const sizeProblem = sourceLimitProblem({ bytes: file.size });
  if (sizeProblem) throw new EnhanceInputError(sizeProblem);
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch {
    throw new EnhanceInputError('The file could not be read (out of memory, or it was moved). Try a shorter file.');
  }

  if (isWav(bytes)) {
    try {
      const wav = decodeWav(bytes);
      const channels = fitChannels(wav.channels);
      const problem = sourceLimitProblem({ durationSec: (channels[0]?.length ?? 0) / wav.format.sampleRate, deviceMemoryGiB: deviceMemoryGiB() });
      if (problem) throw new EnhanceInputError(problem);
      return { recording: { channels, sampleRate: wav.format.sampleRate }, name, how: `WAV, ${wav.format.sampleRate / 1000} kHz, ${channels.length === 1 ? 'mono' : 'stereo'}, kept as recorded` };
    } catch (e) {
      if (e instanceof EnhanceInputError) throw e;
      // An unusual WAV flavour (ADPCM, 8-bit, …): let the browser try.
    }
  }

  let buffer: AudioBuffer;
  try {
    const ctx = new OfflineAudioContext({ numberOfChannels: 2, length: 1, sampleRate: COMPRESSED_DECODE_RATE });
    buffer = await ctx.decodeAudioData(bytes.buffer as ArrayBuffer);
  } catch {
    throw new EnhanceInputError('This file could not be decoded. Use WAV, MP3, M4A/AAC or FLAC (Safari cannot open Ogg/Opus on every version).');
  }
  const problem = sourceLimitProblem({ durationSec: buffer.duration, deviceMemoryGiB: deviceMemoryGiB() });
  if (problem) throw new EnhanceInputError(problem);
  const channels = fitChannels(Array.from({ length: buffer.numberOfChannels }, (_, c) => buffer.getChannelData(c)));
  return {
    recording: { channels, sampleRate: buffer.sampleRate },
    name,
    how: `decoded at ${buffer.sampleRate / 1000} kHz, ${channels.length === 1 ? 'mono' : 'stereo'}`,
  };
}

/** WAV at the recording's own rate (see the sample-rate invariant in CLAUDE.md). */
export function recordingToWav(channels: readonly Float32Array[], sampleRate: number, bits: 16 | 24): Blob {
  const bytes = encodeWav(channels as Float32Array[], { sampleRate, channels: channels.length, sampleFormat: bits === 16 ? 'pcm16' : 'pcm24' });
  return new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'audio/wav' });
}

export function toAudioBuffer(ctx: BaseAudioContext, channels: readonly Float32Array[], sampleRate: number): AudioBuffer {
  const buf = ctx.createBuffer(channels.length, Math.max(1, channels[0]?.length ?? 1), sampleRate);
  channels.forEach((c, i) => buf.copyToChannel(c as Float32Array<ArrayBuffer>, i));
  return buf;
}

export const baseName = (name: string): string => name.replace(/\.[^.]+$/, '') || 'recording';
