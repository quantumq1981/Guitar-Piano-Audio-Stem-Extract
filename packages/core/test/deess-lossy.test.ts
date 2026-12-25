import { describe, expect, it } from 'vitest';
import { FFT } from '../src/dsp/fft.ts';
import {
  ENHANCE_BOUNDS,
  analyzeRecording,
  applyCascade,
  bandpass,
  clampSettings,
  deess,
  detectLossyClipping,
  neutralSettings,
  planTreatment,
} from '../src/index.ts';
import { bandOf, sibilantExcess, sibilantShare } from '../src/enhance/deess.ts';
import { rng } from './helpers.ts';

const SR = 44100;

// ── de-esser ────────────────────────────────────────────────────────────────

/** A steady "vowel" (harmonics of 150 Hz, falling 6 dB/oct) with 60 ms bursts of 7 kHz band noise ("s") every 2 s. */
function sibilantTake(seconds: number, level = 1) {
  const n = seconds * SR;
  const r = rng(5);
  const vowel = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let v = 0;
    for (let h = 1; h <= 12; h++) v += (0.25 / h) * Math.sin((2 * Math.PI * 150 * h * i) / SR + h);
    vowel[i] = v * level;
  }
  const hiss = Float32Array.from({ length: n }, () => r() * 2 - 1);
  applyCascade([hiss], [bandpass(7000, 2, SR), bandpass(7000, 2, SR)]);
  const bursts: Array<[number, number]> = [];
  const x = vowel.slice();
  for (let s = 0.5 * SR; s + 0.06 * SR < n; s += 2 * SR) {
    const e = s + Math.round(0.06 * SR);
    bursts.push([s, e]);
    for (let i = s; i < e; i++) x[i]! += 2.5 * hiss[i]! * level;
  }
  return { x, vowel, bursts };
}

const bandDb = (x: Float32Array, from: number, to: number): number => {
  const b = x.slice(from, to);
  applyCascade([b], [bandpass(7000, 2, SR)]);
  let s = 0;
  for (const v of b) s += v * v;
  return 10 * Math.log10(s / b.length);
};

/** Amplitude of a sinusoid at `freq` over [from, to). */
function toneAmp(x: Float32Array, freq: number, from: number, to: number): number {
  let re = 0, im = 0;
  for (let i = from; i < to; i++) {
    const a = (2 * Math.PI * freq * i) / SR;
    re += x[i]! * Math.cos(a);
    im -= x[i]! * Math.sin(a);
  }
  return (2 * Math.hypot(re, im)) / (to - from);
}

const P = { freqHz: 6500, thresholdDb: -6, maxReductionDb: 6 };

describe('de-esser', () => {
  it('pulls the "s" bursts down to the threshold, leaves the vowel under them alone, and is exact between them', () => {
    const { x, bursts } = sibilantTake(6);
    const y = x.slice();
    const maxRed = deess([y], SR, P);
    expect(maxRed).toBeGreaterThan(4);
    expect(maxRed).toBeLessThanOrEqual(P.maxReductionDb + 1e-9);
    const fullDb = (v: Float32Array, s: number, e: number) => { let p = 0; for (let i = s; i < e; i++) p += v[i]! ** 2; return 10 * Math.log10(p / (e - s)); };
    for (const [s, e] of bursts) {
      // The band drops by the input's excess over the threshold (band vs whole), capped at the maximum.
      // (Not "down to the threshold": during an "s" the band IS most of the signal, so the ratio barely moves.)
      const excess = bandDb(x, s, e) - fullDb(x, s, e) - P.thresholdDb;
      expect(excess).toBeGreaterThan(2); // the fixture really is sibilant
      const drop = bandDb(x, s, e) - bandDb(y, s, e);
      expect(drop).toBeGreaterThanOrEqual(Math.min(P.maxReductionDb, excess) - 2); // edges ramp in over the attack/release
      expect(drop).toBeLessThanOrEqual(P.maxReductionDb + 0.1);
      // Only the band: the vowel's 300 Hz harmonic inside the burst moves < 0.1 dB.
      expect(Math.abs(20 * Math.log10(toneAmp(y, 300, s, e) / toneAmp(x, 300, s, e)))).toBeLessThan(0.1);
      // Between bursts (0.85 s after one ends) the output is the input, to well under −90 dB.
      const q0 = e + Math.round(0.85 * SR), q1 = Math.min(x.length, s + Math.round(1.9 * SR));
      if (q1 <= q0) continue;
      let err = 0, sig = 0;
      for (let i = q0; i < q1; i++) { err += (y[i]! - x[i]!) ** 2; sig += x[i]! ** 2; }
      expect(10 * Math.log10(err / sig + 1e-30)).toBeLessThan(-90);
    }
  });

  it('judges a ratio, not a level: a take 20 dB quieter gets the same reduction', () => {
    const loud = sibilantTake(3).x;
    const quiet = sibilantTake(3, 0.1).x;
    expect(Math.abs(deess([loud], SR, P) - deess([quiet], SR, P))).toBeLessThan(0.25);
  });

  it('is the identity at 0 dB maximum reduction and on a take with no sibilance', () => {
    const { x, vowel } = sibilantTake(2);
    const a = x.slice();
    expect(deess([a], SR, { ...P, maxReductionDb: 0 })).toBe(0);
    expect(Array.from(a)).toEqual(Array.from(x));
    const b = vowel.slice();
    expect(deess([b], SR, P)).toBe(0);
    expect(Array.from(b)).toEqual(Array.from(vowel));
  });

  it('is planned for a sibilant master, replaces the old EQ bell, and is off before separation', () => {
    const { x } = sibilantTake(6);
    const rep = analyzeRecording({ channels: [x, x.slice()], sampleRate: SR });
    expect(rep.findings.some((f) => f.id === 'sibilance')).toBe(true);
    const plan = planTreatment(rep);
    expect(plan.settings.deess.enabled).toBe(true);
    expect(plan.settings.deess.maxReductionDb).toBeLessThanOrEqual(8);
    expect(plan.settings.eq.bands.some((b) => /sibil/i.test(b.purpose))).toBe(false);
    expect(plan.explanations.some((e) => e.stage === 'deess')).toBe(true);
    expect(planTreatment(rep, 'pre-separation').settings.deess.enabled).toBe(false);
  });

  it('clamps hand-edited values', () => {
    const c = clampSettings({ ...neutralSettings(), deess: { enabled: true, freqHz: 50, thresholdDb: 12, maxReductionDb: Number.NaN } });
    expect(c.deess).toEqual({ enabled: true, freqHz: ENHANCE_BOUNDS.deessFreqHz.min, thresholdDb: 0, maxReductionDb: ENHANCE_BOUNDS.deessMaxReductionDb.min });
  });
});

describe('the sibilance share in blocks', () => {
  // The whole take through the detector at once, as before: the oracle.
  const whole = (chs: Float32Array[]): number => {
    const { excess, active } = sibilantExcess(chs, bandOf(chs, 6500, SR), SR, -3);
    return active === 0 ? 0 : excess.reduce((k, v) => k + (v > 0 ? 1 : 0), 0) / active;
  };

  it.each([1, 19.99, 20, 20.01, 47])('reads the same share as the whole take, %d s', (sec) => {
    // "s" bursts every 0.4 s: one starts exactly at the block edges (20 and 40 s), where the detector must see what comes next
    const r = rng(41);
    const x = Float32Array.from({ length: Math.round(sec * SR) }, (_, i) => {
      const t = i / SR;
      if (t % 13 > 11) return 0;
      const s = t % 0.4 < 0.05 ? 0.3 * (0.7 + 0.6 * r()) * Math.sin(2 * Math.PI * 6500 * t) : 0;
      return 0.1 * Math.sin(2 * Math.PI * 220 * t) + s;
    });
    const share = sibilantShare([x, x], SR, 6500, -3);
    expect(share).toBeGreaterThan(0.02);
    expect(share).toBe(whole([x, x])); // to the sample: the margin is long enough for the filters to settle
  });

  it('counts nothing in silence', () => {
    expect(sibilantShare([new Float32Array(25 * SR)], SR, 6500, -3)).toBe(0);
  });
});

// ── clipping after a lossy codec ────────────────────────────────────────────

const N = 1 << 19; // 11.9 s

/** Broadband "music": pink-ish noise with a beat envelope over two bass tones, peak 0.95. */
function music(): Float32Array {
  const r = rng(11);
  const x = new Float32Array(N);
  let b0 = 0, b1 = 0, b2 = 0;
  for (let i = 0; i < N; i++) {
    const w = r() * 2 - 1;
    b0 = 0.99765 * b0 + w * 0.099; b1 = 0.963 * b1 + w * 0.2965; b2 = 0.57 * b2 + w * 1.0527;
    const env = 0.4 + 0.6 * Math.abs(Math.sin((2 * Math.PI * 2 * i) / SR));
    x[i] = env * ((b0 + b1 + b2 + w * 0.1848) * 0.08 + 0.3 * Math.sin((2 * Math.PI * 110 * i) / SR) + 0.2 * Math.sin((2 * Math.PI * 165 * i) / SR));
  }
  let p = 0;
  for (const v of x) p = Math.max(p, Math.abs(v));
  return x.map((v) => (v / p) * 0.95);
}

/** What an encoder's low-pass does to a flat top: a 16 kHz brick wall, so the plateau rings (Gibbs). */
function codecLowpass(x: Float32Array): Float32Array {
  const re = Float64Array.from(x);
  const im = new Float64Array(N);
  const fft = new FFT(N);
  fft.forward(re, im);
  const cut = Math.round((16000 / SR) * N);
  for (let k = cut; k <= N - cut; k++) { re[k] = 0; im[k] = 0; }
  fft.inverse(re, im);
  return Float32Array.from(re);
}

const clip = (x: Float32Array, gain: number) => x.map((v) => Math.max(-0.9, Math.min(0.9, v * gain)));

describe('clipping after a lossy codec', () => {
  it('finds clipping ×2 and ×3 once the plateaus have rung, and reports it as heuristic and untreatable', () => {
    const clean = music();
    for (const gain of [2, 3]) {
      const smeared = codecLowpass(clip(clean, gain));
      expect(detectLossyClipping([smeared])).not.toBeNull();
    const rep = analyzeRecording({ channels: [smeared], sampleRate: SR });
      expect(rep.clipEvents).toBe(0); // the exact detector sees nothing: that is the case this covers
      const f = rep.findings.find((x) => x.id === 'clipping-encoded');
      expect(f?.basis).toBe('heuristic');
      expect(f?.treatable).toBe(false);
      expect(planTreatment(rep).untreated.some((u) => /MP3\/AAC/.test(u.text))).toBe(true);
    }
  });

  it('does not flag clean audio, a limited master, or pure tones (with the same low-pass)', () => {
    const clean = music();
    // A limiter lowers the gain smoothly instead of flattening the waveform.
    const limited = clean.map((v) => v * 3);
    const g = new Float32Array(N);
    for (let i = 0; i < N; i++) g[i] = Math.min(1, 0.9 / Math.max(1e-9, Math.abs(limited[i]!)));
    for (let i = N - 2; i >= 0; i--) g[i] = Math.min(g[i]!, 1 - (1 - g[i + 1]!) * 0.99);
    let gg = 1;
    for (let i = 0; i < N; i++) { gg = Math.min(g[i]!, gg + (1 - gg) * 0.0005); limited[i]! *= gg; }
    const sine = Float32Array.from({ length: N }, (_, i) => 0.9 * Math.sin((2 * Math.PI * 100 * i) / SR));
    const lowSine = Float32Array.from({ length: N }, (_, i) => 0.99 * Math.sin((2 * Math.PI * 20 * i) / SR));
    for (const x of [clean, limited, sine, lowSine]) {
      expect(detectLossyClipping([codecLowpass(x)])).toBeNull();
      expect(detectLossyClipping([x])).toBeNull();
    }
  });

  it('leaves exact plateaus to the exact detector (one finding, the repairable one)', () => {
    const rep = analyzeRecording({ channels: [clip(music(), 3)], sampleRate: SR });
    const ids = rep.findings.map((f) => f.id);
    expect(ids).toContain('clipping');
    expect(ids).not.toContain('clipping-encoded');
  });

  it('reports both when exact plateaus sit on top of smeared clipping (a decoder clamping at full scale)', () => {
    // The brick-wall stand-in rings for only 1–2 samples above any clamp level, too short for an
    // exact run, so the clamp's plateaus are written in directly: 4 samples at the peak, every 0.1 s.
    const smeared = codecLowpass(clip(music(), 3));
    let peak = 0;
    for (const v of smeared) peak = Math.max(peak, Math.abs(v));
    for (let i = 2000; i + 4 < smeared.length; i += 4410) smeared.fill(peak, i, i + 4);
    const rep = analyzeRecording({ channels: [smeared], sampleRate: SR });
    const ids = rep.findings.map((f) => f.id);
    expect(rep.clipEvents).toBeGreaterThan(0);
    expect(ids).toContain('clipping');
    expect(ids).toContain('clipping-encoded');
  });

  it('ignores non-finite samples and short or quiet input', () => {
    const x = codecLowpass(clip(music(), 3));
    x.fill(Number.NaN, 1000, 2000);
    expect(detectLossyClipping([x])).not.toBeNull();
    expect(detectLossyClipping([x.subarray(0, 1000)])).toBeNull();
    expect(detectLossyClipping([x.map((v) => v * 0.3)])).toBeNull();
  });
});
