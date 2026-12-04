/**
 * FFmpeg/ffprobe adapters. The server always decodes the *original upload* with
 * FFmpeg, so MP3/AAC encoder-delay handling is identical for every job — a
 * browser's decodeAudioData trims priming samples differently per engine, which
 * is a real (sample-offset) source of client/server drift.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MODEL_SAMPLE_RATE } from '@stemsplit/core';

export interface ProbeResult {
  readonly durationSec: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly codec: string;
}

export class FfmpegError extends Error {
  readonly stderr: string;
  constructor(message: string, stderr: string) {
    super(message);
    this.name = 'FfmpegError';
    this.stderr = stderr;
  }
}

function run(cmd: string, args: readonly string[], opts: { collectStdout: boolean }): Promise<{ stdout: Buffer; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const chunks: Buffer[] = [];
    let stderr = '';
    child.stdout.on('data', (d: Buffer) => {
      if (opts.collectStdout) chunks.push(d);
    });
    child.stderr.on('data', (d: Buffer) => {
      stderr = (stderr + d.toString('utf8')).slice(-8000);
    });
    child.on('error', (e) => reject(new FfmpegError(`${cmd} failed to start: ${e.message}`, stderr)));
    child.on('close', (code) => {
      if (code === 0) resolve({ stdout: Buffer.concat(chunks), stderr });
      else reject(new FfmpegError(`${cmd} exited with code ${code}`, stderr));
    });
  });
}

export async function probe(path: string): Promise<ProbeResult> {
  const { stdout } = await run(
    'ffprobe',
    ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=sample_rate,channels,codec_name:format=duration', '-of', 'json', path],
    { collectStdout: true },
  );
  const parsed: unknown = JSON.parse(stdout.toString('utf8'));
  const root = parsed as { streams?: Array<Record<string, unknown>>; format?: Record<string, unknown> };
  const stream = root.streams?.[0];
  if (!stream) throw new FfmpegError('No audio stream found', '');
  const durationSec = Number(root.format?.duration);
  const sampleRate = Number(stream.sample_rate);
  const channels = Number(stream.channels);
  if (!(durationSec > 0) || !(sampleRate > 0) || !(channels > 0)) {
    throw new FfmpegError(`Unusable probe result: ${JSON.stringify(stream)}`, '');
  }
  return { durationSec, sampleRate, channels, codec: String(stream.codec_name) };
}

/**
 * Decode any supported input to planar stereo float32 at the model rate.
 * Resampling uses SoX (libsoxr) at very-high quality when needed; mono is
 * duplicated and multichannel is folded down by FFmpeg's default matrix.
 */
export async function decodeToModelPcm(path: string): Promise<[Float32Array, Float32Array]> {
  const { stdout } = await run(
    'ffmpeg',
    ['-v', 'error', '-nostdin', '-i', path, '-vn', '-af', 'aresample=resampler=soxr:precision=28', '-ac', '2', '-ar', String(MODEL_SAMPLE_RATE), '-f', 'f32le', '-'],
    { collectStdout: true },
  );
  if (stdout.byteLength % 8 !== 0) throw new FfmpegError(`Decoded byte length ${stdout.byteLength} is not frame-aligned`, '');
  // Copy into an aligned buffer: Buffer pooling can yield unaligned byteOffsets.
  const aligned = new Float32Array(stdout.byteLength / 4);
  new Uint8Array(aligned.buffer).set(stdout);
  const frames = aligned.length / 2;
  const left = new Float32Array(frames);
  const right = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    left[i] = aligned[2 * i]!;
    right[i] = aligned[2 * i + 1]!;
  }
  return [left, right];
}

export type EncodeFormat = 'flac' | 'mp3' | 'wav16' | 'wav24';

const CODEC_ARGS: Readonly<Record<EncodeFormat, readonly string[]>> = {
  flac: ['-c:a', 'flac', '-sample_fmt', 's32', '-bits_per_raw_sample', '24'],
  mp3: ['-c:a', 'libmp3lame', '-b:a', '320k'],
  // TPDF dither when truncating float masters to 16-bit.
  wav16: ['-c:a', 'pcm_s16le'],
  wav24: ['-c:a', 'pcm_s24le'],
};

/** Encode a float32 master to `format`, resampling with SoX when `sampleRate` differs. */
export async function transcode(inputWav: string, output: string, format: EncodeFormat, sampleRate: number): Promise<void> {
  const filter = encodeFilter(format);
  await run('ffmpeg', ['-v', 'error', '-nostdin', '-y', '-i', inputWav, '-af', filter, '-ar', String(sampleRate), ...CODEC_ARGS[format], output], {
    collectStdout: false,
  });
}

// ── what this FFmpeg can actually write ──────────────────────────────────
//
// Encoding is the LAST pipeline stage, so a binary without libmp3lame fails a job
// after the whole separation has run — minutes of compute for an error that was
// knowable at submit. `libmp3lame` and the `soxr` resampler are both optional at
// build time, and soxr is in the filter for EVERY format, not just MP3.
//
// The check is a dry run rather than parsing `-encoders` and the configuration
// line, because the dry run proves the whole chain: the filter graph, the encoder,
// the muxer, AND our own argument set (flac's `-sample_fmt s32`, say). A string
// match proves only that a library was linked.

const DRY_RUN_EXT: Readonly<Record<EncodeFormat, string>> = { flac: 'flac', mp3: 'mp3', wav16: 'wav', wav24: 'wav' };
export const ENCODE_FORMATS: readonly EncodeFormat[] = ['flac', 'mp3', 'wav16', 'wav24'];

/** The filter `transcode` uses — one definition, so the dry run cannot test something else. */
function encodeFilter(format: EncodeFormat): string {
  return `aresample=resampler=soxr:precision=28${format === 'wav16' ? ':dither_method=triangular' : ''}`;
}

/** Write a 50 ms file with these arguments; false when FFmpeg refuses them. */
async function dryRun(ext: string, args: readonly string[]): Promise<boolean> {
  const out = join(tmpdir(), `stemsplit-probe-${randomBytes(8).toString('hex')}.${ext}`);
  try {
    await run(
      'ffmpeg',
      ['-v', 'error', '-nostdin', '-y', '-f', 'lavfi', '-i', `anullsrc=channel_layout=stereo:sample_rate=${MODEL_SAMPLE_RATE}`, '-t', '0.05', ...args, out],
      { collectStdout: false },
    );
    return true;
  } catch {
    return false;
  } finally {
    await rm(out, { force: true }).catch(() => {});
  }
}

/** Exactly what the pipeline would ask for this format: filter, rate, codec args, muxer. */
const canEncode = (format: EncodeFormat): Promise<boolean> =>
  dryRun(DRY_RUN_EXT[format], ['-af', encodeFilter(format), '-ar', String(MODEL_SAMPLE_RATE), ...CODEC_ARGS[format]]);

/**
 * The simplest thing FFmpeg can do: no filter, a built-in encoder, a built-in muxer.
 * It separates "this binary is broken or absent" from "this binary lacks something we
 * ask for" — without it, an FFmpeg built without soxr (which is in the filter for every
 * format) is indistinguishable from no FFmpeg at all, and the two want opposite answers.
 */
const canRunAtAll = (): Promise<boolean> => dryRun('wav', ['-c:a', 'pcm_s24le']);

let probed: Promise<ReadonlySet<EncodeFormat>> | null = null;

/**
 * Which of `ENCODE_FORMATS` this FFmpeg can write. Probed once per process and
 * shared by concurrent callers: the binary does not change under a running server,
 * and re-probing per job would spawn four processes a time for a constant answer.
 *
 * When the control run fails too, the probe is reporting on the environment rather
 * than on FFmpeg — a missing binary, an unwritable temp dir, a locked-down sandbox.
 * Then this returns EVERY format and logs: a broken probe must not refuse jobs the
 * server could have run, and the pipeline fails as it does today, no worse.
 */
export async function encodableFormats(log: (msg: string) => void = () => {}): Promise<ReadonlySet<EncodeFormat>> {
  probed ??= (async () => {
    const [usable, ...results] = await Promise.all([canRunAtAll(), ...ENCODE_FORMATS.map(async (f) => [f, await canEncode(f)] as const)]);
    if (!usable) {
      log('ffmpeg could not write even a plain WAV, so its capabilities are unknown; treating every format as available (is ffmpeg installed?)');
      return new Set(ENCODE_FORMATS);
    }
    const ok = new Set(results.filter(([, v]) => v).map(([f]) => f));
    const missing = ENCODE_FORMATS.filter((f) => !ok.has(f));
    log(missing.length === 0 ? 'ffmpeg can write every export format' : `ffmpeg cannot write: ${missing.join(', ')} — jobs asking for them will be refused at submit`);
    return ok;
  })();
  return probed;
}

/** Tests only: forget the cached probe. */
export function resetEncodableFormats(): void {
  probed = null;
}

/**
 * Pure: the refusal for a create that asks for formats this binary cannot write, or
 * null when every one of them can be. Names the formats and what is missing, because
 * "encoding failed" four minutes in tells the user nothing they can act on.
 */
export function unsupportedFormatMessage(wanted: readonly string[], supported: ReadonlySet<EncodeFormat>): string | null {
  const missing = wanted.filter((f) => (ENCODE_FORMATS as readonly string[]).includes(f) && !supported.has(f as EncodeFormat));
  if (missing.length === 0) return null;
  const usable = ENCODE_FORMATS.filter((f) => supported.has(f));
  // PCM and the WAV muxer are built into every FFmpeg, so if even those are refused the
  // common factor is the one optional piece they share: the soxr resampler in the filter.
  const why = !supported.has('wav24')
    ? ' It was built without the soxr resampler, which every format here needs.'
    : missing.includes('mp3')
      ? ' This FFmpeg was built without libmp3lame.'
      : '';
  return `This server's FFmpeg cannot write ${missing.join(', ')}.${why} Ask for ${usable.length > 0 ? usable.join(', ') : 'nothing it can write'} instead.`;
}
