/**
 * A core `FrameSource` over a WAV file (an OPFS `File`, or any `Blob`).
 *
 * Reads only the frames asked for, so a waveform or a mixdown can run off the
 * stems on disk without decoding a song into memory: a 4-minute stereo stem is
 * ~42 MB on disk and costs one block here, not 42 MB of heap.
 *
 * Our own stems are canonical 44-byte-header WAVs from `wavStemSink`, which is
 * what `storedStem` validates; anything else (a foreign WAV with extra chunks,
 * or a truncated file) is rejected rather than guessed at.
 */
import type { FrameSource } from '@stemsplit/core';
import { WAV_HEADER_BYTES, bytesPerSample, decodePcmBlock, framesOnDisk, storedStem, type WavSampleFormat } from '@stemsplit/core';

export interface WavFileSource extends FrameSource {
  readonly channels: number;
  readonly sampleFormat: WavSampleFormat;
}

/** Thrown when the file is not a complete canonical WAV we wrote. */
export class WavSourceError extends Error {}

function formatOf(bits: number, audioFormat: number): WavSampleFormat {
  if (audioFormat === 1 && bits === 16) return 'pcm16';
  if (audioFormat === 1 && bits === 24) return 'pcm24';
  if (audioFormat === 3 && bits === 32) return 'float32';
  throw new WavSourceError(`Unsupported WAV encoding: format=${audioFormat} bits=${bits}`);
}

/**
 * Parses `file`'s header and returns a reader over its frames.
 *
 * `read` may be called concurrently for different ranges; each call slices the
 * blob independently. A partially written file (a stopped run) is rejected — its
 * header still claims the full length, so reading past the end would return silence.
 */
export async function wavFileSource(file: Blob): Promise<WavFileSource> {
  const header = new Uint8Array(await file.slice(0, WAV_HEADER_BYTES).arrayBuffer());
  const stored = storedStem(header, file.size);
  if (stored.state !== 'complete') {
    throw new WavSourceError(`WAV file is ${stored.state}, not a complete canonical WAV`);
  }
  return sourceOver(header, stored.frames, async () => file);
}

/** A `WavFileSource` over a stem that is still being written, plus how much of it is on disk. */
export interface LiveWavSource extends WavFileSource {
  /** Frames fully on disk now (core `framesOnDisk`), from a fresh look at the file. */
  available(): Promise<number>;
}

/**
 * A source over a stem the separation is still writing (progressive playback).
 *
 * `open` must return a FRESH `File` each call: measured 2026-12-07, a `File`
 * taken from OPFS goes stale at the writer's next write (Chromium:
 * `NotReadableError`, WebKit: `NotFoundError`), while `getFile()` itself keeps
 * working under the writer's sync access handle and reports the current size.
 * So every read and every `available()` opens anew.
 *
 * The header (written with the first block, already claiming the whole song)
 * must be on disk; a partial file is accepted, an invalid one is not. Reads past
 * what is on disk are the caller's error (the feeder reads only below the
 * frontier) and fail loudly as a short read rather than returning silence.
 */
export async function liveWavSource(open: () => Promise<Blob>): Promise<LiveWavSource> {
  const first = await open();
  const header = new Uint8Array(await first.slice(0, WAV_HEADER_BYTES).arrayBuffer());
  const stored = storedStem(header, first.size);
  if (stored.state === 'invalid' || first.size < WAV_HEADER_BYTES) {
    throw new WavSourceError(`WAV file is ${first.size < WAV_HEADER_BYTES ? 'not started' : 'invalid'}`);
  }
  const source = sourceOver(header, stored.frames, open, STALE_READ_RETRY_MS);
  const stride = bytesPerSample(source.sampleFormat) * source.channels;
  return {
    ...source,
    read: source.read,
    async available() {
      return framesOnDisk((await open()).size, stride, source.totalFrames);
    },
  };
}

/**
 * A `File` from OPFS `getFile()` is a snapshot: once the file is written again,
 * reading it fails — Chromium `NotReadableError`, WebKit `NotFoundError` [M].
 * A file still being written can change between `getFile()` and the read, so a
 * live read retries with a fresh snapshot. Waits in ms between attempts.
 */
export const STALE_READ_RETRY_MS: readonly number[] = [5, 20, 50, 100, 200, 400];

/** True for the errors a stale OPFS snapshot raises. */
export function isStaleSnapshot(error: unknown): boolean {
  const name = (error as { name?: unknown } | null)?.name;
  return name === 'NotReadableError' || name === 'NotFoundError';
}

async function readRange(open: () => Promise<Blob>, from: number, to: number, retryMs: readonly number[]): Promise<ArrayBuffer> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await (await open()).slice(from, to).arrayBuffer();
    } catch (error) {
      const wait = retryMs[attempt];
      if (wait === undefined || !isStaleSnapshot(error)) throw error;
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}

function sourceOver(header: Uint8Array, totalFrames: number, blob: () => Promise<Blob>, retryMs: readonly number[] = []): WavFileSource {
  const v = new DataView(header.buffer, header.byteOffset, header.byteLength);
  const channels = v.getUint16(22, true);
  const sampleRate = v.getUint32(24, true);
  const sampleFormat = formatOf(v.getUint16(34, true), v.getUint16(20, true));
  const stride = bytesPerSample(sampleFormat) * channels;

  // Used only when the caller wants fewer channels than the file holds: the
  // de-interleaver needs somewhere to put the ones being discarded.
  let spare: Float32Array[] = [];
  const planesFor = (out: readonly Float32Array[], take: number): readonly Float32Array[] => {
    if (out.length >= channels) return out;
    const missing = channels - out.length;
    if (spare.length < missing || spare[0]!.length < take) {
      spare = Array.from({ length: missing }, () => new Float32Array(take));
    }
    return [...out, ...spare];
  };

  return {
    totalFrames,
    sampleRate,
    channels,
    sampleFormat,
    async read(start, frames, out) {
      if (!Number.isSafeInteger(start) || start < 0) throw new RangeError(`Invalid start frame ${start}`);
      if (!Number.isSafeInteger(frames) || frames < 0) throw new RangeError(`Invalid frame count ${frames}`);
      const take = Math.max(0, Math.min(frames, totalFrames - start));
      if (take === 0) {
        for (const plane of out) plane.fill(0, 0, frames);
        return;
      }
      const from = WAV_HEADER_BYTES + start * stride;
      const bytes = new Uint8Array(await readRange(blob, from, from + take * stride, retryMs));
      if (bytes.byteLength !== take * stride) {
        throw new WavSourceError(`Short read at frame ${start}: wanted ${take * stride} bytes, got ${bytes.byteLength}`);
      }
      decodePcmBlock(bytes, sampleFormat, channels, planesFor(out, take));
      // A mono file feeds every channel the caller asked for, so a stereo reader
      // gets centred audio rather than silence on the right.
      for (let c = channels; c < out.length; c++) out[c]!.set(out[0]!.subarray(0, take), 0);
      // Frames past the end of the file read as silence, so a caller asking for a
      // fixed block at the tail gets a clean fade rather than stale buffer contents.
      for (const plane of out) plane.fill(0, take, frames);
    },
  };
}
