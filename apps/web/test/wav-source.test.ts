import { describe, expect, it } from 'vitest';
import type { WavFormat } from '@stemsplit/core';
import { WAV_HEADER_BYTES, encodeWav, peakEnvelope } from '@stemsplit/core';
import { WavSourceError, liveWavSource, wavFileSource } from '../src/platform/wav-source.ts';

const RATE = 44_100;
const stereo24: WavFormat = { sampleRate: RATE, channels: 2, sampleFormat: 'pcm24' };

function ramp(frames: number, scale = 1): Float32Array {
  return Float32Array.from({ length: frames }, (_, i) => (scale * i) / frames);
}

function wavBlob(planar: readonly Float32Array[], format: WavFormat): Blob {
  return new Blob([encodeWav(planar, format) as Uint8Array<ArrayBuffer>], { type: 'audio/wav' });
}

/** 24-bit quantisation step. */
const Q24 = 1 / 8_388_608;

describe('wavFileSource', () => {
  it('reports the header fields', async () => {
    const src = await wavFileSource(wavBlob([ramp(1_000), ramp(1_000)], stereo24));
    expect(src.totalFrames).toBe(1_000);
    expect(src.sampleRate).toBe(RATE);
    expect(src.channels).toBe(2);
    expect(src.sampleFormat).toBe('pcm24');
  });

  it('reads a block from the middle, at the right offset', async () => {
    const left = ramp(512);
    const right = ramp(512, -1);
    const src = await wavFileSource(wavBlob([left, right], stereo24));
    const out = [new Float32Array(8), new Float32Array(8)];
    await src.read(100, 8, out);

    for (let k = 0; k < 8; k++) {
      expect(out[0]![k]).toBeCloseTo(left[100 + k]!, 5);
      expect(out[1]![k]).toBeCloseTo(right[100 + k]!, 5);
    }
  });

  it('reads the whole file back, sample for sample', async () => {
    const frames = 300;
    const left = ramp(frames);
    const right = ramp(frames, -0.5);
    const src = await wavFileSource(wavBlob([left, right], stereo24));
    const out = [new Float32Array(frames), new Float32Array(frames)];
    await src.read(0, frames, out);

    for (let k = 0; k < frames; k++) {
      expect(Math.abs(out[0]![k]! - left[k]!)).toBeLessThanOrEqual(Q24);
      expect(Math.abs(out[1]![k]! - right[k]!)).toBeLessThanOrEqual(Q24);
    }
  });

  it('reads in blocks identically to one big read', async () => {
    const frames = 1_001; // not a multiple of the block size
    const data = ramp(frames);
    const src = await wavFileSource(wavBlob([data, data], stereo24));

    const whole = [new Float32Array(frames), new Float32Array(frames)];
    await src.read(0, frames, whole);

    const pieced = new Float32Array(frames);
    const block = [new Float32Array(97), new Float32Array(97)];
    for (let start = 0; start < frames; start += 97) {
      const n = Math.min(97, frames - start);
      await src.read(start, n, block);
      pieced.set(block[0]!.subarray(0, n), start);
    }
    expect([...pieced]).toEqual([...whole[0]!]);
  });

  it('pads past the end with silence rather than stale buffer contents', async () => {
    const src = await wavFileSource(wavBlob([ramp(10, 1), ramp(10, 1)], stereo24));
    const out = [new Float32Array(16).fill(0.42), new Float32Array(16).fill(0.42)];
    await src.read(6, 16, out); // only 4 frames remain

    expect(out[0]![3]).toBeGreaterThan(0); // real audio
    for (let k = 4; k < 16; k++) expect(out[0]![k]).toBe(0);
  });

  it('reads silence when the start is past the end', async () => {
    const src = await wavFileSource(wavBlob([ramp(10), ramp(10)], stereo24));
    const out = [new Float32Array(4).fill(1), new Float32Array(4).fill(1)];
    await src.read(99, 4, out);
    expect([...out[0]!]).toEqual([0, 0, 0, 0]);
  });

  it('feeds both channels from a mono file', async () => {
    const mono: WavFormat = { sampleRate: RATE, channels: 1, sampleFormat: 'pcm24' };
    const src = await wavFileSource(wavBlob([ramp(64, 0.8)], mono));
    const out = [new Float32Array(8), new Float32Array(8)];
    await src.read(16, 8, out);
    expect([...out[1]!]).toEqual([...out[0]!]);
    expect(out[0]![7]).toBeGreaterThan(0);
  });

  it('serves a single-channel request from a stereo file', async () => {
    const left = ramp(64, 1);
    const right = ramp(64, -1);
    const src = await wavFileSource(wavBlob([left, right], stereo24));
    const out = [new Float32Array(8)];
    await src.read(0, 8, out);
    for (let k = 0; k < 8; k++) expect(out[0]![k]).toBeCloseTo(left[k]!, 5);
  });

  it('drives peakEnvelope straight off the file', async () => {
    const frames = 4_096;
    const left = new Float32Array(frames);
    left[frames - 1] = 0.75;
    const src = await wavFileSource(wavBlob([left, left], stereo24));
    const env = await peakEnvelope(src, 8, { maxFramesPerRead: 256 });

    expect(env.frames).toBe(frames);
    expect(env.peak).toBeCloseTo(0.75, 4);
    expect(env.bins[7]).toBeCloseTo(0.75, 4);
    expect(env.bins[0]).toBe(0);
  });

  it('rejects a truncated file — its header still claims the full length', async () => {
    const full = encodeWav([ramp(100), ramp(100)], stereo24);
    const cut = new Blob([full.subarray(0, full.length - 60) as Uint8Array<ArrayBuffer>]);
    await expect(wavFileSource(cut)).rejects.toThrow(WavSourceError);
  });

  it('rejects something that is not a WAV', async () => {
    await expect(wavFileSource(new Blob([new Uint8Array(WAV_HEADER_BYTES + 8)]))).rejects.toThrow(WavSourceError);
    await expect(wavFileSource(new Blob([new Uint8Array(4)]))).rejects.toThrow(WavSourceError);
  });

  it('rejects a negative or fractional start frame', async () => {
    const src = await wavFileSource(wavBlob([ramp(10), ramp(10)], stereo24));
    const out = [new Float32Array(4), new Float32Array(4)];
    await expect(src.read(-1, 4, out)).rejects.toThrow(RangeError);
    await expect(src.read(1.5, 4, out)).rejects.toThrow(RangeError);
    await expect(src.read(0, -4, out)).rejects.toThrow(RangeError);
  });
});

describe('liveWavSource (a stem still being written)', () => {
  const full = encodeWav([ramp(1_000), ramp(1_000, -1)], stereo24);
  const stride = 6;
  /** The file as it stands with `frames` frames written: header (claiming 1000) plus those frames. */
  const upTo = (frames: number) => new Blob([full.slice(0, WAV_HEADER_BYTES + frames * stride) as Uint8Array<ArrayBuffer>]);

  it('reports what is on disk now, from a fresh File every time', async () => {
    let written = 100;
    let opens = 0;
    const src = await liveWavSource(async () => {
      opens++;
      return upTo(written);
    });
    expect(src.totalFrames).toBe(1_000);
    expect(await src.available()).toBe(100);
    written = 640;
    expect(await src.available()).toBe(640);
    const out = [new Float32Array(4), new Float32Array(4)];
    await src.read(600, 4, out);
    expect(out[0]![0]).toBeCloseTo(600 / 1_000, 5);
    expect(out[1]![3]).toBeCloseTo(-603 / 1_000, 5);
    expect(opens).toBe(4); // create, available ×2, read: never a cached File
  });

  it('fails loudly when asked past what is on disk, rather than playing silence', async () => {
    const src = await liveWavSource(async () => upTo(100));
    await expect(src.read(90, 20, [new Float32Array(20), new Float32Array(20)])).rejects.toThrow(WavSourceError);
  });

  it('re-opens a snapshot that went stale under a write, and gives up on anything else', async () => {
    const stale = (name: string) => Object.assign(new Error('snapshot changed'), { name });
    /** Open 1 serves the header; open 2 hands out a snapshot a write has made stale; later opens are fresh. */
    const flaky = (name: string) => {
      let opens = 0;
      return async () => {
        const b = upTo(1_000);
        if (++opens !== 2) return b;
        return { size: b.size, slice: () => ({ arrayBuffer: () => Promise.reject(stale(name)) }) } as unknown as Blob;
      };
    };
    const out = [new Float32Array(4), new Float32Array(4)];
    for (const name of ['NotReadableError', 'NotFoundError']) {
      const src = await liveWavSource(flaky(name));
      await src.read(10, 4, out);
      expect(out[0]![0]).toBeCloseTo(10 / 1_000, 5);
    }
    // The first open serves the header; every later one is stale: retries run out, the error surfaces.
    let opens = 0;
    const never = await liveWavSource(async () => {
      opens++;
      if (opens === 1) return upTo(1_000);
      return { size: 0, slice: () => ({ arrayBuffer: () => Promise.reject(stale('NotReadableError')) }) } as unknown as Blob;
    });
    await expect(never.read(0, 4, out)).rejects.toMatchObject({ name: 'NotReadableError' });
    // Other errors are not retried.
    let other = 0;
    const broken = await liveWavSource(async () => {
      other++;
      if (other === 1) return upTo(1_000);
      return { size: 0, slice: () => ({ arrayBuffer: () => Promise.reject(new TypeError('boom')) }) } as unknown as Blob;
    });
    await expect(broken.read(0, 4, out)).rejects.toThrow('boom');
    expect(other).toBe(2);
  });

  it('accepts a finished file, and refuses a file with no header yet or a foreign one', async () => {
    expect(await (await liveWavSource(async () => upTo(1_000))).available()).toBe(1_000);
    await expect(liveWavSource(async () => new Blob([full.slice(0, 20) as Uint8Array<ArrayBuffer>]))).rejects.toThrow(/not started/);
    const bad = full.slice(0, 200);
    bad[0] = 0x58;
    await expect(liveWavSource(async () => new Blob([bad as Uint8Array<ArrayBuffer>]))).rejects.toThrow(/invalid/);
  });
});
