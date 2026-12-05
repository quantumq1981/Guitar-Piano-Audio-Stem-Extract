import { describe, expect, it } from 'vitest';
import {
  InputAdvance,
  STRETCH_BUS_TONAL,
  STRETCH_BUS_UNPITCHED,
  STRETCH_PARAMS_BYTES,
  StretchParams,
  heardInputFrames,
  normaliseStretch,
  playheadFrame,
  prerunQuanta,
  rateLabel,
  semitoneLabel,
  stretchBusOf,
  stretchEngaged,
  stretchLatencyFrames,
  stretchedSecondsRemaining,
} from '../src/dsp/stretch.ts';

describe('normaliseStretch', () => {
  it('snaps rate to 5% steps and clamps both ranges', () => {
    expect(normaliseStretch({ rate: 0.77, semitones: 0 }).rate).toBe(0.75);
    expect(normaliseStretch({ rate: 0.1, semitones: 0 }).rate).toBe(0.5);
    expect(normaliseStretch({ rate: 9, semitones: 0 }).rate).toBe(1.5);
    expect(normaliseStretch({ rate: 1, semitones: 3.4 }).semitones).toBe(3);
    expect(normaliseStretch({ rate: 1, semitones: -40 }).semitones).toBe(-12);
  });

  it('reads nonsense as unity rather than throwing', () => {
    expect(normaliseStretch({ rate: Number.NaN, semitones: Number.POSITIVE_INFINITY })).toEqual({ rate: 1, semitones: 0 });
  });

  it('never yields -0 or a float that misses unity', () => {
    const s = normaliseStretch({ rate: 0.95 + 0.05, semitones: -0.2 });
    expect(Object.is(s.semitones, 0)).toBe(true);
    expect(s.rate).toBe(1);
  });
});

describe('stretchEngaged', () => {
  it('is off exactly at unity, so the original mixer path runs', () => {
    expect(stretchEngaged({ rate: 1, semitones: 0 })).toBe(false);
    expect(stretchEngaged({ rate: 1.01, semitones: 0 })).toBe(false); // snaps to 1
    expect(stretchEngaged({ rate: 0.75, semitones: 0 })).toBe(true);
    expect(stretchEngaged({ rate: 1, semitones: -2 })).toBe(true);
  });
});

describe('stretchBusOf', () => {
  it('keeps drums and the click out of the transposed bus', () => {
    expect(stretchBusOf('drums')).toBe(STRETCH_BUS_UNPITCHED);
    expect(stretchBusOf('click')).toBe(STRETCH_BUS_UNPITCHED);
    for (const s of ['bass', 'other', 'vocals', 'guitar', 'piano'] as const) expect(stretchBusOf(s)).toBe(STRETCH_BUS_TONAL);
  });
});

describe('latency arithmetic (measured model: in + out * rate)', () => {
  it('matches the measured lags of the vendored build at 44.1 kHz', () => {
    // Impulse test, 2026-12-04: 3974 / 4615 / 5292 / 5959 / 6617 frames.
    const measured: [number, number][] = [
      [0.5, 3974],
      [0.75, 4615],
      [1, 5292],
      [1.25, 5959],
      [1.5, 6617],
    ];
    for (const [rate, lag] of measured) expect(Math.abs(stretchLatencyFrames(2646, 2646, rate) - lag)).toBeLessThanOrEqual(16);
  });

  it('never reports a negative playhead while the stretcher fills', () => {
    expect(heardInputFrames(100, 5292)).toBe(0);
    expect(heardInputFrames(6000, 5292)).toBe(708);
  });

  it('prerun leaves the playhead within one quantum before the target, never after', () => {
    for (const rate of [0.5, 0.65, 1, 1.35, 1.5]) {
      const lat = stretchLatencyFrames(2646, 2646, rate);
      const q = prerunQuanta(lat, rate, 128);
      const fed = q * rate * 128;
      expect(fed).toBeLessThanOrEqual(lat);
      expect(lat - fed).toBeLessThan(rate * 128);
    }
  });

  it('rejects nonsense', () => {
    expect(() => stretchLatencyFrames(-1, 0, 1)).toThrow(RangeError);
    expect(() => stretchLatencyFrames(0, 0, 0)).toThrow(RangeError);
    expect(() => prerunQuanta(10, 1, 0)).toThrow(RangeError);
  });
});

describe('InputAdvance', () => {
  it('consumes exactly rate * frames over a long run, at a rate that is not a whole number per quantum', () => {
    const adv = new InputAdvance();
    let total = 0;
    const quanta = 100_000;
    for (let i = 0; i < quanta; i++) total += adv.next(0.65, 128);
    expect(Math.abs(total - 0.65 * 128 * quanta)).toBeLessThan(1);
  });

  it('starts clean after reset', () => {
    const adv = new InputAdvance();
    adv.next(0.65, 128);
    adv.reset();
    expect(adv.next(0.65, 128)).toBe(83);
  });
});

describe('StretchParams', () => {
  it('round-trips settings, normalised', () => {
    const p = new StretchParams(new ArrayBuffer(STRETCH_PARAMS_BYTES));
    p.set({ rate: 0.77, semitones: 2.6 });
    expect(p.rate).toBeCloseTo(0.75, 6);
    expect(p.semitones).toBe(3);
    p.engaged = true;
    expect(p.engaged).toBe(true);
  });

  it('only returns a report for the epoch asked about', () => {
    const p = new StretchParams(new ArrayBuffer(STRETCH_PARAMS_BYTES));
    p.report(3, 4410, false);
    expect(p.heardFor(3)).toEqual({ heard: 4410, done: false });
    expect(p.heardFor(4)).toBeNull();
  });

  it('refuses a buffer that is too small', () => {
    expect(() => new StretchParams(new ArrayBuffer(4))).toThrow(RangeError);
  });
});

describe('playheadFrame', () => {
  it('holds at the seek target until the audio thread reports, then follows it, capped at the end', () => {
    expect(playheadFrame(44_100, null, 1_000_000)).toBe(44_100);
    expect(playheadFrame(44_100, { heard: 441 }, 1_000_000)).toBe(44_541);
    expect(playheadFrame(999_000, { heard: 5_000 }, 1_000_000)).toBe(1_000_000);
  });
});

describe('labels and time', () => {
  it('speaks plainly', () => {
    expect(rateLabel(0.75)).toBe('75%');
    expect(semitoneLabel(0)).toBe('Original key');
    expect(semitoneLabel(-1)).toBe('−1 semitone');
    expect(semitoneLabel(3)).toBe('+3 semitones');
  });

  it('a minute of song at 0.5x takes two', () => {
    expect(stretchedSecondsRemaining(60, 0.5)).toBe(120);
  });
});
