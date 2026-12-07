import { describe, expect, it } from 'vitest';
import {
  ENHANCE_BOUNDS,
  LoudnessMeter,
  MAX_LIMITING_DB,
  TruePeakMeter,
  analyzeRecording,
  applyCascade,
  clampSettings,
  highpass,
  magnitudeAt,
  neutralSettings,
  notch,
  peakBins,
  peaking,
  planTreatment,
  pushSettings,
  redoSettings,
  renderEnhancement,
  startHistory,
  toDb,
  undoSettings,
} from '../src/index.ts';
import type { AnalysisReport, EnhanceSettings, Recording } from '../src/index.ts';
import { rng } from './helpers.ts';

const SR = 44100;

/** Pink noise (Paul Kellet's filter), high-passed at 60 Hz: a broadband "balanced" reference. */
function pink(frames: number, seed: number, amp: number, sr = SR): Float32Array {
  const r = rng(seed);
  const out = new Float32Array(frames);
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
  for (let i = 0; i < frames; i++) {
    const w = r() * 2 - 1;
    b0 = 0.99886 * b0 + w * 0.0555179;
    b1 = 0.99332 * b1 + w * 0.0750759;
    b2 = 0.969 * b2 + w * 0.153852;
    b3 = 0.8665 * b3 + w * 0.3104856;
    b4 = 0.55 * b4 + w * 0.5329522;
    b5 = -0.7616 * b5 - w * 0.016898;
    out[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
    b6 = w * 0.115926;
  }
  applyCascade([out], [highpass(60, 0.5412, sr), highpass(60, 1.3066, sr)]);
  let p = 0;
  for (const v of out) p = Math.max(p, Math.abs(v));
  for (let i = 0; i < frames; i++) out[i] = (out[i]! / p) * amp;
  return out;
}

const sine = (frames: number, freq: number, amp: number, sr = SR, phase = 0): Float32Array =>
  Float32Array.from({ length: frames }, (_, i) => amp * Math.sin((2 * Math.PI * freq * i) / sr + phase));

const add = (...xs: Float32Array[]): Float32Array => {
  const out = new Float32Array(xs[0]!.length);
  for (const x of xs) for (let i = 0; i < out.length; i++) out[i]! += x[i]!;
  return out;
};

const stereo = (l: Float32Array, r: Float32Array = l.slice()): Recording => ({ channels: [l, r], sampleRate: SR });
const ids = (rep: AnalysisReport) => rep.findings.map((f) => f.id);

/** Amplitude of a sinusoid at `freq` (single-bin DFT over the whole signal). */
function toneAmp(x: Float32Array, freq: number, sr = SR, from = 0, to = x.length): number {
  let re = 0, im = 0;
  for (let i = from; i < to; i++) {
    const a = (2 * Math.PI * freq * i) / sr;
    re += x[i]! * Math.cos(a);
    im -= x[i]! * Math.sin(a);
  }
  return (2 * Math.hypot(re, im)) / (to - from);
}

const rmsDb = (x: Float32Array, from: number, to: number): number => {
  let s = 0;
  for (let i = from; i < to; i++) s += x[i]! * x[i]!;
  return 10 * Math.log10(s / (to - from));
};

function truePeakDb(ch: readonly Float32Array[]): number {
  const m = new TruePeakMeter(ch.length);
  m.push(ch as Float32Array[], ch[0]!.length);
  return toDb(m.result().truePeak);
}

function lufs(ch: readonly Float32Array[]): number | null {
  const m = new LoudnessMeter(SR, ch.length);
  m.push(ch as Float32Array[], ch[0]!.length);
  return m.result().integratedLufs;
}

function expectWithinBounds(s: EnhanceSettings): void {
  const B = ENHANCE_BOUNDS;
  expect(s.highpass.freqHz).toBeLessThanOrEqual(B.highpassHz.max);
  expect(s.denoise.reductionDb).toBeLessThanOrEqual(B.denoiseDb.max);
  for (const b of s.eq.bands) {
    expect(b.gainDb).toBeLessThanOrEqual(B.eqGainDb.max);
    expect(b.gainDb).toBeGreaterThanOrEqual(-4); // the planner itself never cuts more than 4 dB
  }
  expect(s.compressor.ratio).toBeLessThanOrEqual(B.compRatio.max);
  expect(s.output.maxGainDb).toBeLessThanOrEqual(B.maxGainDb.max);
  expect(clampSettings(s)).toEqual(s);
}

/** Bursts of material separated by gaps, over a steady white-noise floor. */
function burstsOverNoise(seconds: number, noiseAmp: number): { rec: Recording; gaps: [number, number][]; bursts: [number, number][] } {
  const n = seconds * SR;
  const music = pink(n, 7, 0.5);
  const r = rng(99);
  const gaps: [number, number][] = [];
  const bursts: [number, number][] = [];
  for (let s = 0; s < n; s += SR) {
    const isGap = Math.floor(s / SR) % 2 === 1;
    const e = Math.min(n, s + SR);
    (isGap ? gaps : bursts).push([s + 4410, e - 4410]);
    if (isGap) music.fill(0, s, e);
  }
  for (let i = 0; i < n; i++) music[i]! += (r() * 2 - 1) * noiseAmp;
  return { rec: stereo(music), gaps, bursts };
}

describe('biquad designs', () => {
  it('match their definitions at the defining frequency', () => {
    expect(toDb(magnitudeAt(highpass(100, Math.SQRT1_2, SR), 100, SR))).toBeCloseTo(-3.01, 1);
    expect(toDb(magnitudeAt(peaking(1000, 1, -4, SR), 1000, SR))).toBeCloseTo(-4, 5);
    expect(toDb(magnitudeAt(notch(60, 30, SR), 60, SR))).toBeLessThan(-60);
    expect(toDb(magnitudeAt(notch(60, 30, SR), 1000, SR))).toBeGreaterThan(-0.01);
  });
});

describe('analysis', () => {
  it('reports silence and nothing else, and the plan does nothing', () => {
    const rec = stereo(new Float32Array(2 * SR));
    const rep = analyzeRecording(rec);
    expect(rep.silent).toBe(true);
    expect(ids(rep)).toEqual(['silent']);
    const plan = planTreatment(rep);
    expect(plan.settings).toEqual(neutralSettings());
    const out = renderEnhancement(rec, plan.settings, rep.noiseProfile);
    expect(out.channels.every((c) => c.every((v) => v === 0))).toBe(true);
    expect(out.report.outputLufs).toBeNull();
    expect(out.report.safetyTrimDb).toBe(0);
  });

  it('raises no tonal, hum, DC, rumble or clipping findings on a balanced reference', () => {
    const rep = analyzeRecording(stereo(pink(6 * SR, 1, 0.5), pink(6 * SR, 2, 0.5)));
    const found = ids(rep);
    for (const id of ['mud', 'harsh', 'sibilance', 'thin', 'dull', 'hum', 'dc-offset', 'rumble', 'clipping', 'polarity', 'one-sided'] as const) {
      expect(found).not.toContain(id);
    }
    const plan = planTreatment(rep);
    expect(plan.settings.eq.bands).toEqual([]);
    expect(plan.settings.hum.enabled).toBe(false);
    expect(plan.settings.highpass.enabled).toBe(false);
    expect(plan.settings.denoise.enabled).toBe(false);
    expectWithinBounds(plan.settings);
  });

  it('detects clipping plateaus but not a clean full-scale low-frequency sine', () => {
    const clipped = sine(3 * SR, 220, 2).map((v) => Math.max(-1, Math.min(1, v)));
    const rep = analyzeRecording(stereo(clipped));
    const f = rep.findings.find((x) => x.id === 'clipping');
    expect(f?.severity).toBe('major');
    expect(f?.treatable).toBe(true);
    expect(rep.longestClipMs).toBeGreaterThan(0);
    // A fault fix: both plans repair it, and the old "not implemented" copy is gone.
    for (const purpose of ['master', 'pre-separation'] as const) {
      const plan = planTreatment(rep, purpose);
      expect(plan.settings.declip.enabled).toBe(true);
      expect(plan.explanations.some((e) => e.stage === 'declip')).toBe(true);
      expect(plan.untreated.some((e) => /declip/i.test(e.text))).toBe(false);
    }
    expect(ids(analyzeRecording(stereo(sine(3 * SR, 20, 1))))).not.toContain('clipping');
  });

  it('measures DC offset', () => {
    const x = pink(4 * SR, 3, 0.4).map((v) => v + 0.1);
    const rep = analyzeRecording(stereo(x));
    expect(ids(rep)).toContain('dc-offset');
    expect(rep.dcOffset[0]).toBeCloseTo(0.1, 2);
  });

  it.each([50, 60] as const)('finds %d Hz mains hum by persistence', (f0) => {
    const n = 6 * SR;
    const rep = analyzeRecording(stereo(add(pink(n, 4, 0.3), sine(n, f0, 0.05), sine(n, 2 * f0, 0.02))));
    expect(rep.hum?.fundamentalHz).toBe(f0);
    expect(rep.hum?.harmonics).toContain(1);
  });

  it('does not judge tonal balance when the reference band is empty', () => {
    const rep = analyzeRecording(stereo(sine(4 * SR, 110, 0.3)));
    expect(rep.tonal.mud).toBeNull();
    expect(ids(rep).filter((id) => ['mud', 'harsh', 'sibilance', 'thin', 'dull', 'band-limited'].includes(id))).toEqual([]);
  });

  it('finds rumble below 40 Hz', () => {
    const n = 5 * SR;
    const rep = analyzeRecording(stereo(add(pink(n, 5, 0.3), sine(n, 15, 0.3))));
    expect(ids(rep)).toContain('rumble');
  });

  it('measures a steady noise floor between bursts, and says when it cannot', () => {
    const { rec } = burstsOverNoise(8, 0.01);
    const rep = analyzeRecording(rec);
    expect(rep.noiseFloorReliable).toBe(true);
    expect(rep.noiseProfile).not.toBeNull();
    expect(ids(rep)).toContain('noise');
    expect(rep.noiseFloorDb!).toBeGreaterThan(-50);
    expect(rep.noiseFloorDb!).toBeLessThan(-40);

    const continuous = analyzeRecording(stereo(pink(6 * SR, 6, 0.5)));
    expect(ids(continuous)).not.toContain('noise');
    expect(continuous.noiseProfile).toBeNull();
  });

  it('reports a dead channel and an inverted one', () => {
    const l = pink(4 * SR, 8, 0.5);
    const one = analyzeRecording(stereo(l, new Float32Array(l.length)));
    expect(ids(one)).toContain('one-sided');
    expect(planTreatment(one).settings.stereo.mode).toBe('left-to-both');
    const inv = analyzeRecording(stereo(l, l.map((v) => -v)));
    expect(ids(inv)).toContain('polarity');
    expect(planTreatment(inv).settings.stereo.mode).toBe('invert-right');
  });

  it('flags non-finite samples and renders finite output', () => {
    const x = pink(3 * SR, 9, 0.5);
    x[1000] = Number.NaN;
    x[2000] = Number.POSITIVE_INFINITY;
    const rec = stereo(x);
    const rep = analyzeRecording(rec);
    expect(ids(rep)).toContain('non-finite');
    const out = renderEnhancement(rec, planTreatment(rep).settings, rep.noiseProfile);
    expect(out.channels.every((c) => c.every(Number.isFinite))).toBe(true);
  });

  it('rejects malformed input instead of crashing later', () => {
    expect(() => analyzeRecording({ channels: [], sampleRate: SR })).toThrow(RangeError);
    expect(() => analyzeRecording({ channels: [new Float32Array(10), new Float32Array(11)], sampleRate: SR })).toThrow(RangeError);
    expect(() => analyzeRecording({ channels: [new Float32Array(10)], sampleRate: 0 })).toThrow(RangeError);
  });
});

describe('render', () => {
  it('is the identity with every stage off (peak below the ceiling)', () => {
    const rec = stereo(pink(2 * SR, 10, 0.5), pink(2 * SR, 11, 0.5));
    const out = renderEnhancement(rec, neutralSettings(), null);
    expect(out.channels[0]).toEqual(rec.channels[0]);
    expect(out.channels[1]).toEqual(rec.channels[1]);
    expect(out.report.safetyTrimDb).toBe(0);
  });

  it('wet 0 returns the original even with every treatment on (output stage off)', () => {
    const { rec } = burstsOverNoise(4, 0.01);
    const rep = analyzeRecording(rec);
    const plan = planTreatment(rep);
    const s: EnhanceSettings = { ...plan.settings, mix: { wet: 0 }, output: { ...plan.settings.output, enabled: false } };
    const out = renderEnhancement(rec, s, rep.noiseProfile);
    for (let c = 0; c < 2; c++) for (let i = 0; i < out.channels[c]!.length; i += 97) expect(out.channels[c]![i]).toBeCloseTo(rec.channels[c]![i]!, 6);
  });

  it('never leaves its input modified', () => {
    const x = pink(2 * SR, 12, 0.9);
    const copy = x.slice();
    const rec = stereo(x);
    const rep = analyzeRecording(rec);
    renderEnhancement(rec, planTreatment(rep).settings, rep.noiseProfile);
    expect(x).toEqual(copy);
  });

  it('keeps the auto master under the true-peak ceiling, with bounded limiting', () => {
    const clipped = add(pink(5 * SR, 13, 1.2), sine(5 * SR, 220, 0.6)).map((v) => Math.max(-1, Math.min(1, v)));
    for (const rec of [stereo(clipped), stereo(pink(5 * SR, 14, 0.05))]) {
      const rep = analyzeRecording(rec);
      const plan = planTreatment(rep);
      expectWithinBounds(plan.settings);
      const out = renderEnhancement(rec, plan.settings, rep.noiseProfile);
      expect(truePeakDb(out.channels)).toBeLessThanOrEqual(plan.settings.output.ceilingDbtp + 0.02);
      expect(out.report.outputTruePeakDb).toBeLessThanOrEqual(plan.settings.output.ceilingDbtp + 0.02);
      expect(out.report.limiterMaxReductionDb).toBeLessThanOrEqual(MAX_LIMITING_DB + 0.5);
      expect(out.report.outputGainDb).toBeLessThanOrEqual(12);
    }
  });

  it('reaches the loudness target when the headroom allows it', () => {
    const rec = stereo(pink(6 * SR, 15, 0.1), pink(6 * SR, 16, 0.1));
    const rep = analyzeRecording(rec);
    const out = renderEnhancement(rec, planTreatment(rep).settings, rep.noiseProfile);
    expect(lufs(out.channels)!).toBeGreaterThan(-17.5);
    expect(lufs(out.channels)!).toBeLessThan(-14.5);
  });

  it('enforces the ceiling even with the output stage off', () => {
    const rec = stereo(sine(SR, 11025, 1, SR, Math.PI / 4)); // true peak above sample peak
    const s = neutralSettings();
    const out = renderEnhancement(rec, s, null);
    expect(out.report.safetyTrimDb).toBeLessThan(0);
    expect(truePeakDb(out.channels)).toBeLessThanOrEqual(s.output.ceilingDbtp + 0.02);
  });

  it('removes hum by at least 20 dB', () => {
    const n = 6 * SR;
    const rec = stereo(add(pink(n, 17, 0.3), sine(n, 60, 0.05), sine(n, 120, 0.02)));
    const rep = analyzeRecording(rec);
    const plan = planTreatment(rep);
    expect(plan.settings.hum.enabled).toBe(true);
    const s = { ...plan.settings, output: { ...plan.settings.output, enabled: false } };
    const out = renderEnhancement(rec, s, rep.noiseProfile);
    const before = toneAmp(rec.channels[0]!, 60, SR, SR, n - SR);
    const after = toneAmp(out.channels[0]!, 60, SR, SR, n - SR);
    expect(20 * Math.log10(after / before)).toBeLessThan(-20);
  });

  it('rebuilds clipped peaks first in the chain, and only when the stage is on', () => {
    const clean = add(sine(3 * SR, 220, 0.5), sine(3 * SR, 331, 0.3), sine(3 * SR, 497, 0.2));
    const damaged = clean.map((v) => Math.max(-0.55, Math.min(0.55, v)));
    const rec = stereo(damaged);
    const rep = analyzeRecording(rec);
    const plan = planTreatment(rep, 'pre-separation');
    expect(plan.settings.declip.enabled).toBe(true);
    const on = renderEnhancement(rec, plan.settings, rep.noiseProfile);
    const off = renderEnhancement(rec, { ...plan.settings, declip: { ...plan.settings.declip, enabled: false } }, rep.noiseProfile);
    expect(on.report.declipRepairedRuns).toBeGreaterThan(0);
    expect(off.report.declipRepairedRuns).toBe(0);
    // Undo the ceiling trim (one scalar), then compare with the clean signal where it was clipped.
    const k = Math.pow(10, -on.report.safetyTrimDb / 20);
    let eOn = 0, eOff = 0;
    for (let i = 0; i < clean.length; i++) {
      if (Math.abs(damaged[i]!) < 0.55 - 1e-6) continue;
      eOn += (on.channels[0]![i]! * k - clean[i]!) ** 2;
      eOff += (damaged[i]! - clean[i]!) ** 2;
    }
    expect(10 * Math.log10(eOff / eOn)).toBeGreaterThan(10);
    expect(truePeakDb(on.channels)).toBeLessThanOrEqual(plan.settings.output.ceilingDbtp + 0.02);
    // A second render of the same take reuses the repair (only the clipped samples are cached, per
    // Recording) and is identical, also after a render whose later stages differ.
    // (Compared as one number: a diff of two 132 300-sample arrays takes minutes to print.)
    const maxDiff = (a: readonly Float32Array[], b: readonly Float32Array[]) =>
      a.reduce((m, ch, k) => ch.reduce((mm, v, i) => Math.max(mm, Math.abs(v - b[k]![i]!)), m), 0);
    const again = renderEnhancement(rec, plan.settings, rep.noiseProfile);
    expect(maxDiff(again.channels, on.channels)).toBe(0);
    expect(again.channels[0]).not.toBe(on.channels[0]);
    const wetHalf = renderEnhancement(rec, { ...plan.settings, mix: { wet: 0.5 } }, rep.noiseProfile);
    expect(maxDiff(renderEnhancement(rec, plan.settings, rep.noiseProfile).channels, on.channels)).toBe(0);
    expect(maxDiff(wetHalf.channels, on.channels)).toBeGreaterThan(0);
    // A different limit is a different repair, not the cached one.
    const shorter = renderEnhancement(rec, { ...plan.settings, declip: { enabled: true, maxRunMs: 0.5 } }, rep.noiseProfile);
    expect(shorter.report.declipRepairedRuns).toBeLessThanOrEqual(on.report.declipRepairedRuns);
    expect(shorter.report.declipSkippedRuns).toBeGreaterThanOrEqual(on.report.declipSkippedRuns);
  });

  it('removes DC', () => {
    const rec = stereo(pink(4 * SR, 18, 0.4).map((v) => v + 0.1));
    const rep = analyzeRecording(rec);
    const out = renderEnhancement(rec, { ...planTreatment(rep).settings, output: { ...neutralSettings().output } }, null);
    const tail = out.channels[0]!.subarray(SR);
    const mean = tail.reduce((a, b) => a + b, 0) / tail.length;
    expect(Math.abs(mean)).toBeLessThan(0.002);
  });

  it('de-noises the gaps by a bounded amount and leaves the bursts nearly alone', () => {
    const { rec, gaps, bursts } = burstsOverNoise(8, 0.01);
    const rep = analyzeRecording(rec);
    const plan = planTreatment(rep);
    expect(plan.settings.denoise.enabled).toBe(true);
    const red = plan.settings.denoise.reductionDb;
    const s: EnhanceSettings = { ...neutralSettings(), denoise: plan.settings.denoise };
    const out = renderEnhancement(rec, s, rep.noiseProfile);
    for (const [a, b] of gaps) {
      const drop = rmsDb(rec.channels[0]!, a, b) - rmsDb(out.channels[0]!, a, b);
      expect(drop).toBeGreaterThan(3);
      expect(drop).toBeLessThan(red + 1);
    }
    for (const [a, b] of bursts) {
      expect(Math.abs(rmsDb(rec.channels[0]!, a, b) - rmsDb(out.channels[0]!, a, b))).toBeLessThan(1.5);
    }
  });

  it('handles mono and other sample rates, preserving the channel count', () => {
    for (const sr of [22050, 48000, 96000]) {
      const n = 3 * sr;
      const x = add(pink(n, 19, 0.3, sr), sine(n, 50, 0.05, sr));
      const rec: Recording = { channels: [x], sampleRate: sr };
      const rep = analyzeRecording(rec);
      const out = renderEnhancement(rec, planTreatment(rep).settings, rep.noiseProfile);
      expect(out.channels).toHaveLength(1);
      expect(out.channels[0]).toHaveLength(n);
      expect(out.channels[0]!.every(Number.isFinite)).toBe(true);
    }
  });

  it('copies the live channel over a dead one', () => {
    const l = pink(3 * SR, 20, 0.5);
    const rec = stereo(l, new Float32Array(l.length));
    const rep = analyzeRecording(rec);
    const out = renderEnhancement(rec, planTreatment(rep).settings, rep.noiseProfile);
    expect(out.channels[1]).toEqual(out.channels[0]);
  });

  it('is deterministic', () => {
    const { rec } = burstsOverNoise(4, 0.01);
    const rep = analyzeRecording(rec);
    const s = planTreatment(rep).settings;
    expect(renderEnhancement(rec, s, rep.noiseProfile).channels).toEqual(renderEnhancement(rec, s, rep.noiseProfile).channels);
  });
});

describe('plan', () => {
  it('pre-separation only corrects faults: no EQ, compression or loudness change', () => {
    const n = 6 * SR;
    const content = pink(n, 21, 0.05);
    const rec = stereo(add(content, sine(n, 60, 0.02), sine(n, 15, 0.1)));
    const rep = analyzeRecording(rec);
    const plan = planTreatment(rep, 'pre-separation');
    expect(plan.settings.hum.enabled).toBe(true);
    expect(plan.settings.highpass.freqHz).toBeLessThanOrEqual(35);
    expect(plan.settings.eq.enabled).toBe(false);
    expect(plan.settings.compressor.enabled).toBe(false);
    expect(plan.settings.output.enabled).toBe(false);
    const out = renderEnhancement(rec, plan.settings, rep.noiseProfile);
    // The faults are gone and the content's level is what it was: no gain was added or taken.
    expect(Math.abs(lufs(out.channels)! - lufs([content, content])!)).toBeLessThan(1);
  });

  it('every treatment it enables comes with an explanation', () => {
    const n = 6 * SR;
    const clip = (x: Float32Array) => x.map((v) => Math.max(-0.6, Math.min(0.6, 2 * v)));
    const rep = analyzeRecording(stereo(clip(add(pink(n, 22, 0.3), sine(n, 60, 0.05), sine(n, 15, 0.3)))));
    const plan = planTreatment(rep);
    expect(plan.settings.declip.enabled).toBe(true);
    const explained = new Set(plan.explanations.map((e) => e.stage));
    for (const stage of ['declip', 'dc', 'highpass', 'hum', 'denoise', 'eq', 'compressor', 'stereo', 'output'] as const) {
      if (plan.settings[stage].enabled) expect(explained.has(stage)).toBe(true);
    }
  });

  it('levels an already-squashed recording with gain alone: no compressor, an idle limiter', () => {
    // A steady tone has a peak-to-loudness ratio of a few dB: "over-compressed" by definition.
    const rec = stereo(sine(6 * SR, 440, 0.1));
    const rep = analyzeRecording(rec);
    expect(ids(rep)).toContain('over-compressed');
    const plan = planTreatment(rep);
    expect(plan.settings.compressor.enabled).toBe(false);
    const out = renderEnhancement(rec, plan.settings, rep.noiseProfile);
    expect(out.report.outputLufs!).toBeCloseTo(-16, 0);
    expect(out.report.limiterMaxReductionDb).toBeLessThan(0.5);
    expect(out.report.outputTruePeakDb).toBeLessThanOrEqual(-0.99);
  });

  it('clamps hand-edited values into the safe range', () => {
    const wild = clampSettings({
      ...neutralSettings(),
      declip: { enabled: true, maxRunMs: 99 },
      highpass: { enabled: true, freqHz: 500, order: 4 },
      denoise: { enabled: true, reductionDb: 60 },
      eq: { enabled: true, bands: [{ kind: 'peak', freqHz: 1000, gainDb: 24, q: 100, purpose: 'x' }] },
      compressor: { enabled: true, thresholdDb: Number.NaN, ratio: 20, attackMs: 0, releaseMs: 1e6 },
      mix: { wet: 7 },
      output: { enabled: true, targetLufs: 0, ceilingDbtp: 3, maxGainDb: 40 },
    });
    expect(wild.declip.maxRunMs).toBe(ENHANCE_BOUNDS.declipMaxRunMs.max);
    expect(clampSettings({ ...wild, declip: { enabled: true, maxRunMs: Number.NaN } }).declip.maxRunMs).toBe(ENHANCE_BOUNDS.declipMaxRunMs.min);
    expect(wild.highpass.freqHz).toBe(90);
    expect(wild.denoise.reductionDb).toBe(12);
    expect(wild.eq.bands[0]!.gainDb).toBe(3);
    expect(wild.eq.bands[0]!.q).toBe(4);
    expect(wild.compressor.thresholdDb).toBe(ENHANCE_BOUNDS.compThresholdDb.min);
    expect(wild.compressor.ratio).toBe(3);
    expect(wild.mix.wet).toBe(1);
    expect(wild.output.ceilingDbtp).toBe(-0.5);
    expect(wild.output.targetLufs).toBe(-10);
    expect(clampSettings(wild)).toEqual(wild);
  });
});

describe('history', () => {
  it('undoes and redoes, and ignores no-op edits', () => {
    const a = neutralSettings();
    const b = { ...a, dc: { enabled: true } };
    const c = { ...b, mix: { wet: 0.5 } };
    let h = startHistory(a);
    h = pushSettings(h, b);
    h = pushSettings(h, b);
    h = pushSettings(h, c);
    expect(h.past).toHaveLength(2);
    h = undoSettings(h);
    expect(h.present).toEqual(b);
    h = redoSettings(h);
    expect(h.present).toEqual(c);
    h = undoSettings(undoSettings(undoSettings(h)));
    expect(h.present).toEqual(a);
  });
});

describe('peakBins', () => {
  it('covers every frame and handles empty input', () => {
    const x = new Float32Array(1000);
    x[999] = 0.5;
    const bins = peakBins([x], 10);
    expect(bins[9]).toBe(0.5);
    expect(peakBins([new Float32Array(0)], 10).every((v) => v === 0)).toBe(true);
  });
});

describe('limits and copy', () => {
  it('accepts ordinary input and explains what it refuses', async () => {
    const { sourceLimitProblem, micErrorMessage, enhanceMemoryBytes, MAX_ENHANCE_SECONDS } = await import('../src/index.ts');
    expect(sourceLimitProblem({ bytes: 5e6, durationSec: 180 })).toBeNull();
    expect(sourceLimitProblem({ bytes: 0 })).toMatch(/empty/);
    expect(sourceLimitProblem({ bytes: 2e9 })).toMatch(/limit/);
    expect(sourceLimitProblem({ durationSec: MAX_ENHANCE_SECONDS + 1 })).toMatch(/minutes/);
    expect(sourceLimitProblem({ durationSec: 0 })).toMatch(/no audio/);
    expect(sourceLimitProblem({ durationSec: 9 * 60, deviceMemoryGiB: 2 })).toMatch(/memory/);
    expect(micErrorMessage('NotAllowedError')).toMatch(/refused/);
    expect(micErrorMessage('NotFoundError')).toMatch(/No microphone/);
    expect(micErrorMessage('whatever')).toMatch(/could not start/);
    expect(enhanceMemoryBytes(48000 * 60, 2)).toBe(48000 * 60 * 4 * 11);
  });
});
