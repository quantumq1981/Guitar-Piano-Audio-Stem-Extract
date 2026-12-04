import { describe, expect, it } from 'vitest';
import { gainStepFor, primedForPlayback, stepGains, sumStems } from '../src/dsp/mix-quantum.ts';

const f32 = (...v: number[]) => Float32Array.from(v);
const planes = (...channels: number[][]) => channels.map((c) => Float32Array.from(c));

describe('gainStepFor', () => {
  it('spreads a full-scale move over the ramp: 10 ms at 44.1 kHz is four quanta', () => {
    const step = gainStepFor(0.01, 44_100, 128);
    expect(step).toBeCloseTo(128 / 441, 6);
    expect(Math.ceil(1 / step)).toBe(4);
  });

  it('allows an immediate jump when the ramp is shorter than one quantum', () => {
    expect(gainStepFor(0.0001, 44_100, 128)).toBe(1);
  });

  it('rejects nonsense', () => {
    expect(() => gainStepFor(0, 44_100, 128)).toThrow(RangeError);
    expect(() => gainStepFor(0.01, 0, 128)).toThrow(RangeError);
    expect(() => gainStepFor(0.01, 44_100, 0)).toThrow(RangeError);
    expect(() => gainStepFor(Number.NaN, 44_100, 128)).toThrow(RangeError);
  });
});

describe('stepGains', () => {
  it('moves toward the target by at most one step', () => {
    const end = new Float32Array(2);
    stepGains(f32(0, 1), f32(1, 0), 0.25, end);
    expect([...end]).toEqual([0.25, 0.75]);
  });

  it('lands exactly on the target once it is within a step', () => {
    const end = new Float32Array(1);
    stepGains(f32(0.9), f32(1), 0.25, end);
    expect(end[0]).toBe(1); // not 1.15
  });

  it('reaches a slammed fader in four steps and never overshoots', () => {
    const step = gainStepFor(0.01, 44_100, 128);
    let current = f32(0);
    const end = new Float32Array(1);
    const seen: number[] = [];
    for (let i = 0; i < 6; i++) {
      stepGains(current, f32(1), step, end);
      seen.push(end[0]!);
      current = Float32Array.from(end);
    }
    expect(seen.every((v) => v <= 1)).toBe(true);
    expect(seen[3]).toBe(1);
    expect(seen.at(-1)).toBe(1); // stays put
  });

  it('holds the current gain when a target is NaN, rather than poisoning the mix', () => {
    const end = new Float32Array(2);
    stepGains(f32(0.5, 0.5), f32(Number.NaN, Number.POSITIVE_INFINITY), 0.25, end);
    expect([...end]).toEqual([0.5, 0.5]);
  });

  it('rejects mismatched array lengths', () => {
    expect(() => stepGains(f32(0, 0), f32(1), 0.1, new Float32Array(2))).toThrow(RangeError);
    expect(() => stepGains(f32(0, 0), f32(1, 1), 0.1, new Float32Array(1))).toThrow(RangeError);
  });
});

describe('sumStems', () => {
  const out = () => [new Float32Array(4), new Float32Array(4)];

  it('sums stems at steady gain', () => {
    const o = out();
    sumStems(o, [planes([1, 1, 1, 1], [2, 2, 2, 2]), planes([10, 10, 10, 10], [20, 20, 20, 20])], f32(1, 0.5), f32(1, 0.5), 4);
    expect([...o[0]!]).toEqual([6, 6, 6, 6]); // 1 + 10*0.5
    expect([...o[1]!]).toEqual([12, 12, 12, 12]); // 2 + 20*0.5
  });

  it('interpolates the gain across the quantum, so a fader move cannot click', () => {
    const o = out();
    sumStems(o, [planes([1, 1, 1, 1], [1, 1, 1, 1])], f32(0), f32(1), 4);
    // Starts at the previous gain and walks to the new one.
    expect([...o[0]!]).toEqual([0, 0.25, 0.5, 0.75]);
  });

  it('is continuous across quanta: each quantum starts where the last ended', () => {
    const step = gainStepFor(0.01, 44_100, 4);
    let current = f32(0);
    const end = new Float32Array(1);
    const src = [planes([1, 1, 1, 1], [1, 1, 1, 1])];
    const rendered: number[] = [];
    // A 10 ms ramp at 44.1 kHz is 441 frames, so 4-frame quanta need ~111 of
    // them to complete. Running only a handful proves nothing about the end.
    const quanta = Math.ceil((0.01 * 44_100) / 4) + 10;
    for (let q = 0; q < quanta; q++) {
      stepGains(current, f32(1), step, end);
      const o = out();
      sumStems(o, src, current, end, 4);
      rendered.push(...o[0]!);
      current = Float32Array.from(end);
    }
    // A monotonic, step-free rise: no jump larger than one interpolation step.
    for (let i = 1; i < rendered.length; i++) {
      expect(rendered[i]!).toBeGreaterThanOrEqual(rendered[i - 1]!);
      expect(rendered[i]! - rendered[i - 1]!).toBeLessThanOrEqual(step + 1e-6);
    }
    expect(rendered.at(-1)).toBeCloseTo(1, 6);
  });

  it('writes rather than accumulates, so the previous quantum never leaks through', () => {
    const o = out();
    o[0]!.fill(99);
    o[1]!.fill(99);
    sumStems(o, [planes([1, 1, 1, 1], [1, 1, 1, 1])], f32(1), f32(1), 4);
    expect([...o[0]!]).toEqual([1, 1, 1, 1]);
  });

  it('feeds a mono stem to every output channel', () => {
    const o = out();
    sumStems(o, [planes([0.5, 0.5, 0.5, 0.5])], f32(1), f32(1), 4);
    expect([...o[1]!]).toEqual([0.5, 0.5, 0.5, 0.5]);
  });

  it('skips a stem that is muted at both ends of the quantum', () => {
    const o = out();
    const touched = planes([7, 7, 7, 7], [7, 7, 7, 7]);
    sumStems(o, [planes([1, 1, 1, 1], [1, 1, 1, 1]), touched], f32(1, 0), f32(1, 0), 4);
    expect([...o[0]!]).toEqual([1, 1, 1, 1]);
  });

  it('still fades a stem that is on its way to muted', () => {
    const o = out();
    sumStems(o, [planes([0, 0, 0, 0], [0, 0, 0, 0]), planes([1, 1, 1, 1], [1, 1, 1, 1])], f32(1, 1), f32(1, 0), 4);
    expect([...o[0]!]).toEqual([1, 0.75, 0.5, 0.25]); // not silenced abruptly
  });

  it('outputs silence for no stems', () => {
    const o = out();
    o[0]!.fill(5);
    sumStems(o, [], f32(), f32(), 4);
    expect([...o[0]!]).toEqual([0, 0, 0, 0]);
  });

  it('outputs silence when every stem carries no channels', () => {
    const o = out();
    o[0]!.fill(5);
    sumStems(o, [[], []], f32(1, 1), f32(1, 1), 4);
    expect([...o[0]!]).toEqual([0, 0, 0, 0]);
  });

  it('does not clamp: the mix may exceed full scale and the sink decides', () => {
    const o = out();
    sumStems(o, [planes([0.8, 0.8, 0.8, 0.8], [0, 0, 0, 0]), planes([0.8, 0.8, 0.8, 0.8], [0, 0, 0, 0])], f32(1, 1), f32(1, 1), 4);
    expect(o[0]![0]).toBeCloseTo(1.6, 6);
  });

  it('renders only the frames asked for', () => {
    const o = out();
    o[0]!.fill(99);
    sumStems(o, [planes([1, 1, 1, 1], [1, 1, 1, 1])], f32(1), f32(1), 2);
    expect([...o[0]!]).toEqual([1, 1, 99, 99]);
  });

  it('rejects a gain array shorter than the stem list', () => {
    expect(() => sumStems(out(), [planes([1]), planes([1])], f32(1), f32(1, 1), 1)).toThrow(RangeError);
  });
});

describe('primedForPlayback', () => {
  it('holds the consumer back until the producer is ahead', () => {
    expect(primedForPlayback(0, 2_205, 441_000)).toBe(false);
    expect(primedForPlayback(2_204, 2_205, 441_000)).toBe(false);
    expect(primedForPlayback(2_205, 2_205, 441_000)).toBe(true);
    expect(primedForPlayback(8_192, 2_205, 441_000)).toBe(true);
  });

  it('never waits for more than the epoch will deliver', () => {
    // Seeking to 20 ms before the end: the full preroll will never arrive, and
    // waiting for it would hang instead of playing the tail.
    expect(primedForPlayback(882, 2_205, 882)).toBe(true);
    expect(primedForPlayback(441, 2_205, 882)).toBe(false);
  });

  it('starts immediately at the very end of a song, so the run can finish', () => {
    expect(primedForPlayback(0, 2_205, 0)).toBe(true);
  });

  it('falls back to the preroll when the length is unknown', () => {
    expect(primedForPlayback(2_205, 2_205, -1)).toBe(true);
    expect(primedForPlayback(100, 2_205, -1)).toBe(false);
  });

  it('is open with no preroll asked for', () => {
    expect(primedForPlayback(0, 0, 441_000)).toBe(true);
  });
});
