import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BEAT_SAMPLE_RATE,
  Decimator2,
  LOGMEL_MELS,
  decimateBy2,
  hzToMelSlaney,
  logMelFrames,
  logMelSpectrogram,
  melToHzSlaney,
} from '../src/dsp/log-mel.ts';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/logmel-fixture.json', import.meta.url), 'utf8')) as {
  samples: number[];
  frames: number;
  mels: number;
  logmel: number[];
};

describe('Slaney mel scale', () => {
  it('round-trips and matches librosa reference points', () => {
    for (const hz of [0, 30, 500, 1000, 4000, 11_000]) expect(melToHzSlaney(hzToMelSlaney(hz))).toBeCloseTo(hz, 6);
    expect(hzToMelSlaney(1000)).toBeCloseTo(15, 10);
    expect(hzToMelSlaney(200)).toBeCloseTo(3, 10);
  });
});

describe('logMelSpectrogram vs torchaudio (licence-free fixture)', () => {
  it('has upstream frame count and matches every bin', () => {
    const x = Float32Array.from(fixture.samples);
    const got = logMelSpectrogram(x);
    expect(logMelFrames(x.length)).toBe(fixture.frames);
    expect(got.length).toBe(fixture.frames * LOGMEL_MELS);
    expect(fixture.mels).toBe(LOGMEL_MELS);
    let maxErr = 0;
    for (let i = 0; i < got.length; i++) maxErr = Math.max(maxErr, Math.abs(got[i]! - fixture.logmel[i]!));
    // Values span 0..~8; torchaudio runs float32, we run float64.
    expect(maxErr).toBeLessThan(1e-4); // measured 3.4e-5 (the fixture is rounded to 1e-6)
  });

  it('is silent for silence and empty for nothing', () => {
    expect(logMelSpectrogram(new Float32Array(0)).length).toBe(0);
    const z = logMelSpectrogram(new Float32Array(2000));
    expect(z.every((v) => v === 0)).toBe(true);
  });
});

describe('Decimator2', () => {
  const tone = (hz: number, n: number, sr: number) => Float32Array.from({ length: n }, (_, i) => Math.sin((2 * Math.PI * hz * i) / sr));
  const rms = (x: Float32Array, from: number, to: number) => {
    let s = 0;
    for (let i = from; i < to; i++) s += x[i]! * x[i]!;
    return Math.sqrt(s / (to - from));
  };

  it('keeps ceil(N/2) samples and passes 1 kHz unchanged in phase and level', () => {
    const x = tone(1000, 44_101, 44_100);
    const y = decimateBy2(x);
    expect(y.length).toBe(22_051);
    const ref = tone(1000, y.length, BEAT_SAMPLE_RATE);
    let err = 0;
    for (let i = 1000; i < y.length - 1000; i++) err = Math.max(err, Math.abs(y[i]! - ref[i]!));
    expect(err).toBeLessThan(1e-3);
  });

  it('rejects what would alias (>= 90 dB down above the new Nyquist)', () => {
    const y = decimateBy2(tone(14_000, 44_100, 44_100));
    expect(20 * Math.log10(rms(y, 1000, y.length - 1000) / Math.SQRT1_2)).toBeLessThan(-90);
  });

  it('streams in arbitrary blocks to exactly the whole-buffer result', () => {
    const x = tone(3000, 10_007, 44_100).map((v, i) => v + 0.1 * Math.sin(i * 0.37));
    const whole = decimateBy2(x);
    const d = new Decimator2();
    const out = new Float32Array(whole.length);
    let at = 0;
    for (let i = 0, step = 1; i < x.length; i += step, step = (step * 7) % 513 + 1) at += d.push(x.subarray(i, Math.min(x.length, i + step)), out, at);
    at += d.finish(out, at);
    expect(at).toBe(whole.length);
    expect(Array.from(out)).toEqual(Array.from(whole));
  });
});
