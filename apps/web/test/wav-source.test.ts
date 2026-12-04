import { describe, expect, it } from 'vitest';
import type { WavFormat } from '@stemsplit/core';
import { WAV_HEADER_BYTES, encodeWav, peakEnvelope } from '@stemsplit/core';
import { WavSourceError, wavFileSource } from '../src/platform/wav-source.ts';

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
