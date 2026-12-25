import { describe, expect, it } from 'vitest';
import { ENHANCE_BOUNDS, HUM, analyzeRecording, applyCascade, detectHum, highpass, peaking, planTreatment, renderEnhancement } from '../src/index.ts';
import type { Recording } from '../src/index.ts';
import { rng } from './helpers.ts';

const SR = 44100;
const sine = (n: number, f: number, amp: number, sr = SR): Float32Array => Float32Array.from({ length: n }, (_, i) => amp * Math.sin((2 * Math.PI * f * i) / sr));
const add = (...xs: Float32Array[]): Float32Array => xs[0]!.map((_, i) => xs.reduce((s, x) => s + x[i]!, 0));
const noise = (n: number, amp: number, seed: number): Float32Array => {
  const r = rng(seed);
  return Float32Array.from({ length: n }, () => amp * (r() * 2 - 1));
};
const mono = (x: Float32Array, sampleRate = SR): Recording => ({ channels: [x], sampleRate });

/** Level of a sinusoid at `freq`, dB, away from the ends of the take. */
function toneDb(x: Float32Array, freq: number): number {
  let re = 0;
  let im = 0;
  for (let i = SR; i < x.length - SR; i++) {
    re += x[i]! * Math.cos((2 * Math.PI * freq * i) / SR);
    im += x[i]! * Math.sin((2 * Math.PI * freq * i) / SR);
  }
  return 20 * Math.log10((2 * Math.hypot(re, im)) / (x.length - 2 * SR) + 1e-12);
}

/**
 * Plucked notes (decaying, five partials) from `freqs`, about every `every` seconds. Timing, level and order are
 * uneven on purpose: a perfectly periodic pattern IS a comb of exact lines, 50 and 60 Hz among them.
 */
function plucks(n: number, freqs: readonly number[], amp: number, every = 0.4, sr = SR): Float32Array {
  const out = new Float32Array(n);
  const r = rng(31);
  for (let s = 0; s < n; s += Math.round(every * sr * (0.8 + 0.4 * r()))) {
    const f = freqs[Math.floor(r() * freqs.length)]!;
    const a = amp * (0.6 + 0.8 * r());
    for (let i = s; i < Math.min(n, s + Math.round(1.5 * sr)); i++) {
      const t = (i - s) / sr;
      for (let h = 1; h <= 5; h++) out[i]! += (a / h) * Math.exp(-3 * h * t) * Math.sin(2 * Math.PI * f * h * t);
    }
  }
  return out;
}

/** What a microphone in front of an acoustic guitar hears: notes plus noise rung by the ~100 and ~200 Hz body modes. */
function acousticGuitar(n: number): Float32Array {
  const x = add(plucks(n, [164.8, 207.7, 246.9, 311.1], 0.1), noise(n, 0.02, 5));
  applyCascade([x], [peaking(100, 6, 18, SR), peaking(200, 8, 18, SR)]);
  return x;
}

describe('detectHum', () => {
  it.each([[50, 44100], [60, 44100], [60, 48000], [50, 16000], [60, 16000]] as const)('finds %d Hz at %d Hz sample rate, with its level', (f0, sr) => {
    const n = 15 * sr;
    const x = add(plucks(n, [110, 146.8, 196], 0.2, 0.4, sr), sine(n, f0, 0.02, sr), sine(n, 2 * f0, 0.01, sr));
    const hum = detectHum(x, sr)!;
    expect(hum.fundamentalHz).toBe(f0);
    expect(hum.harmonics).toEqual(expect.arrayContaining([1, 2]));
    // RMS of the two sines: 10·log10((0.02² + 0.01²)/2) = −36.0 dBFS
    expect(Math.abs(hum.levelDb - -36.0)).toBeLessThan(1.5);
  });

  it('does not mistake a guitar body for hum (broad 100 and 200 Hz resonances)', () => {
    expect(detectHum(acousticGuitar(20 * SR), SR)).toBeNull();
  });

  it.each([['G1 and G2 (49 / 98 Hz)', [49, 98]], ['B1 (61.7 Hz)', [61.74, 123.47]], ['A♯1 (58.3 Hz)', [58.27, 116.54]]] as const)('does not mistake a droning %s for hum', (_, freqs) => {
    const n = 20 * SR;
    expect(detectHum(add(sine(n, freqs[0], 0.1), sine(n, freqs[1], 0.05), noise(n, 0.005, 6)), SR)).toBeNull();
  });

  it.each([
    ['a note 2 s on, 2 s off', (t: number) => (Math.floor(t) % 4 < 2 ? 1 : 0)],
    ['an 808 kick tuned to 60 Hz, twice a second', (t: number) => Math.exp(-8 * (t % 0.5))],
  ] as const)('does not call %s at exactly 60 Hz hum', (_, envelope) => {
    const n = 20 * SR;
    const note = sine(n, 60, 0.1).map((v, i) => v * envelope(i / SR));
    expect(detectHum(add(note, noise(n, 0.005, 7)), SR)).toBeNull();
  });

  it('finds hum under music that covers its fundamental', () => {
    const n = 20 * SR;
    const buzz = add(sine(n, 180, 0.01), sine(n, 300, 0.008), sine(n, 420, 0.006));
    expect(detectHum(add(plucks(n, [82.4, 110, 164.8], 0.2), noise(n, 0.002, 8), buzz), SR)?.fundamentalHz).toBe(60);
  });

  it('corrupt samples cost their windows, not the answer', () => {
    const n = 24 * SR;
    const x = add(sine(n, 60, 0.02), noise(n, 0.002, 12));
    for (let t = 1; t <= 9; t++) x[t * SR] = Number.NaN; // over a third of the windows
    const hum = detectHum(x, SR)!;
    expect(hum.fundamentalHz).toBe(60);
    expect(Number.isFinite(hum.levelDb) && Number.isFinite(hum.prominenceDb)).toBe(true);
    expect(detectHum(new Float32Array(n).fill(Number.NaN), SR)).toBeNull();
  });

  it('survives silence, noise, very short takes and digital-silence gaps', () => {
    expect(detectHum(new Float32Array(10 * SR), SR)).toBeNull();
    expect(detectHum(noise(10 * SR, 0.1, 9), SR)).toBeNull();
    expect(detectHum(sine(SR, 60, 0.1), SR)).toBeNull();
    expect(detectHum(new Float32Array(0), SR)).toBeNull();
    // hum only while the take is running; the other half is digital zero
    const n = 24 * SR;
    const gated = add(sine(n, 60, 0.02), noise(n, 0.002, 10)).map((v, i) => (i < n / 2 ? v : 0));
    expect(detectHum(gated, SR)?.fundamentalHz).toBe(60);
  });
});

describe('the hum finding', () => {
  const guitar = plucks(20 * SR, [110, 146.8, 196], 0.2);
  const withHum = (amp: number) => analyzeRecording(mono(add(guitar, noise(20 * SR, 0.0005, 11), sine(20 * SR, 60, amp))));

  it('is raised by how loud the hum is against the music, not by how sharp its line is', () => {
    const loud = withHum(0.05).findings.find((f) => f.id === 'hum');
    const soft = withHum(0.004).findings.find((f) => f.id === 'hum');
    expect(loud?.severity).toBe('major');
    expect(soft?.severity).toBe('minor');
  });

  it('is only raised for lines the notches remove, and they remove every one it lists (Codex, PR #49)', () => {
    const n = 20 * SR;
    // 420 and 480 Hz are the 7th and 8th overtones of 60: past the last notch, so not something to promise to fix.
    expect(analyzeRecording(mono(add(sine(n, 420, 0.02), sine(n, 480, 0.02), noise(n, 0.002, 13)))).hum).toBeNull();
    const rec = mono(add(noise(n, 0.002, 14), ...[1, 2, 3, 4, 5, 6, 7, 8].map((h) => sine(n, 60 * h, 0.01))));
    const rep = analyzeRecording(rec);
    const plan = planTreatment(rep, 'pre-separation');
    const after = renderEnhancement(rec, plan.settings, rep.noiseProfile).channels[0]!;
    expect(rep.hum!.harmonics).toEqual([1, 2, 3, 4, 5, 6]);
    expect(ENHANCE_BOUNDS.humHarmonics.max).toBe(HUM.maxHarmonic);
    for (const h of rep.hum!.harmonics) expect(toneDb(after, 60 * h)).toBeLessThan(toneDb(rec.channels[0]!, 60 * h) - 20);
  });

  it('is not raised for a line too quiet to hear, and nothing is notched', () => {
    // The line is there and found (a studio's own 60 Hz, 55 dB down), it just doesn't matter.
    const treble = guitar.slice();
    applyCascade([treble], [highpass(400, 0.54, SR), highpass(400, 1.31, SR), highpass(400, 0.7, SR)]);
    const quiet = add(treble, noise(20 * SR, 0.00002, 11), sine(20 * SR, 60, 0.0001));
    expect(detectHum(quiet, SR)?.fundamentalHz).toBe(60);
    const rep = analyzeRecording(mono(quiet));
    expect(rep.findings.some((f) => f.id === 'hum')).toBe(false);
    expect(planTreatment(rep, 'pre-separation').settings.hum.enabled).toBe(false);
    expect(HUM.audibleDb).toBeLessThan(HUM.majorDb);
  });
});
