import { describe, expect, it } from 'vitest';
import { decodeWav } from '@stemsplit/core';
import { stemFilename, stemToWavBlob } from '../src/audio/export.ts';

async function header(blob: Blob) {
  return decodeWav(new Uint8Array(await blob.arrayBuffer())).format;
}

const ramp = (frames: number) => Float32Array.from({ length: frames }, (_, i) => i / frames);

describe('stemToWavBlob', () => {
  it('writes the rate it is given, not a model constant', async () => {
    // The device path produces 44.1 kHz samples whatever the AudioContext runs at.
    expect((await header(stemToWavBlob(ramp(64), ramp(64), 24, 44_100))).sampleRate).toBe(44_100);
    // A server stem has been resampled by decodeAudioData to the context rate;
    // labelling those samples 44.1 kHz would play the file ~8.8% slow.
    expect((await header(stemToWavBlob(ramp(64), ramp(64), 24, 48_000))).sampleRate).toBe(48_000);
  });

  it('round-trips the samples at either rate', async () => {
    const left = ramp(128);
    const right = Float32Array.from(left, (v) => -v);
    for (const rate of [44_100, 48_000]) {
      const decoded = decodeWav(new Uint8Array(await stemToWavBlob(left, right, 24, rate).arrayBuffer()));
      expect(decoded.format).toMatchObject({ sampleRate: rate, channels: 2, sampleFormat: 'pcm24' });
      expect(decoded.channels[0]![64]).toBeCloseTo(left[64]!, 5);
      expect(decoded.channels[1]![64]).toBeCloseTo(right[64]!, 5);
    }
  });

  it('writes 16-bit when asked', async () => {
    expect((await header(stemToWavBlob(ramp(32), ramp(32), 16, 44_100))).sampleRate).toBe(44_100);
    expect((await header(stemToWavBlob(ramp(32), ramp(32), 16, 44_100))).sampleFormat).toBe('pcm16');
  });

  it('rejects a rate no WAV header can carry', () => {
    expect(() => stemToWavBlob(ramp(32), ramp(32), 24, 0)).toThrow(RangeError);
    expect(() => stemToWavBlob(ramp(32), ramp(32), 24, 44_100.5)).toThrow(RangeError);
  });
});

describe('stemFilename', () => {
  it('names the file after the song and stem', () => {
    expect(stemFilename('Belong to the City', 'guitar', 24)).toBe('Belong to the City - guitar (24-bit).wav');
    expect(stemFilename('Belong to the City', 'piano', 16)).toBe('Belong to the City - piano.wav');
  });
});
