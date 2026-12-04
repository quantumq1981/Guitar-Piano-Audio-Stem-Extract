import { describe, expect, it } from 'vitest';
import { LoudnessMeter } from '../src/dsp/loudness.ts';
import { measureMix, withMasterGain } from '../src/dsp/mix-measure.ts';
import type { MixTrack } from '../src/dsp/mixdown.ts';
import { TruePeakMeter, fromDb, planLoudnessExport, toDb } from '../src/dsp/true-peak.ts';
import type { FrameSource } from '../src/separation/engine.ts';

const SR = 48000;

function source(channels: readonly Float32Array[], sampleRate = SR): FrameSource {
  return {
    totalFrames: channels[0]!.length,
    sampleRate,
    read(start, frames, out) {
      for (let c = 0; c < out.length; c++) {
        const s = channels[Math.min(c, channels.length - 1)]!;
        const take = Math.max(0, Math.min(frames, s.length - start));
        out[c]!.set(s.subarray(start, start + take), 0);
        if (take < frames) out[c]!.fill(0, take, frames);
      }
    },
  };
}

/**
 * Short bursts with silence between: peaky but quiet. This is the shape that makes a
 * loudness target unreachable — sparse transient material has a low integrated
 * loudness and a high peak, so there is no gain that hits a loud target without
 * clipping. Measured: −13.2 LUFS at −0.45 dBTP.
 */
function bursts(seconds: number, freq: number, amp: number): Float32Array {
  const n = Math.round(SR * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const on = i % (SR / 2) < SR / 40;
    out[i] = on ? amp * Math.sin((2 * Math.PI * freq * i) / SR) : 0;
  }
  return out;
}

/** A tone with a little level variety, long enough for the gates to have something to do. */
function tone(seconds: number, freq: number, amp: number): Float32Array {
  const n = Math.round(SR * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    // Modulated so the 400 ms blocks differ and the relative gate actually bites.
    const env = 0.6 + 0.4 * Math.sin((2 * Math.PI * i) / (SR * 1.7));
    out[i] = amp * env * Math.sin((2 * Math.PI * freq * i) / SR);
  }
  return out;
}

describe('measureMix', () => {
  it('agrees with metering the same audio directly', async () => {
    const left = tone(4, 440, 0.3);
    const right = tone(4, 550, 0.25);
    const tracks: MixTrack[] = [{ source: source([left, right]), gain: 1 }];

    const mixed = await measureMix(tracks, { channels: 2 });

    const lm = new LoudnessMeter(SR, 2);
    lm.push([left, right], left.length);
    const tp = new TruePeakMeter(2);
    tp.push([left, right], left.length);

    expect(mixed.integratedLufs).toBeCloseTo(lm.result().integratedLufs!, 6);
    expect(mixed.truePeak).toBeCloseTo(tp.result().truePeak, 10);
    expect(mixed.samplePeak).toBeCloseTo(tp.result().samplePeak, 10);
    expect(mixed.frames).toBe(left.length);
    expect(mixed.sampleRate).toBe(SR);
  });

  it('measures the mix the user will get, gains and all', async () => {
    const a = tone(3, 440, 0.4);
    const b = tone(3, 660, 0.4);
    const full = await measureMix([
      { source: source([a, a]), gain: 1 },
      { source: source([b, b]), gain: 1 },
    ], { channels: 2 });
    const muted = await measureMix([
      { source: source([a, a]), gain: 1 },
      { source: source([b, b]), gain: 0 },
    ], { channels: 2 });
    // Dropping a stem must change the figure; measuring the stems at unity would not.
    expect(full.integratedLufs!).toBeGreaterThan(muted.integratedLufs! + 1);
  });

  it('moves by exactly the gain, because loudness is scale-equivariant', async () => {
    const x = tone(3, 440, 0.4);
    const base: MixTrack[] = [{ source: source([x, x]), gain: 1 }];
    const quiet = await measureMix(withMasterGain(base, fromDb(-6)), { channels: 2 });
    const loud = await measureMix(base, { channels: 2 });
    expect(quiet.integratedLufs!).toBeCloseTo(loud.integratedLufs! - 6, 3);
    // 7 digits, not more: the gain is folded into a float32 accumulation, so the
    // result differs from an exact float64 multiply by a float32 ulp.
    expect(quiet.truePeak).toBeCloseTo(loud.truePeak * fromDb(-6), 7);
  });

  it('reports no loudness for silence but still measures a peak of zero', async () => {
    const z = new Float32Array(SR);
    const m = await measureMix([{ source: source([z, z]), gain: 1 }], { channels: 2 });
    expect(m.integratedLufs).toBeNull();
    expect(m.truePeak).toBe(0);
  });

  it('passes a non-finite sample through as a flag, not as NaN', async () => {
    const x = tone(1, 440, 0.3);
    x[1000] = Number.NaN;
    const m = await measureMix([{ source: source([x, x]), gain: 1 }], { channels: 2 });
    expect(m.hadNonFiniteInput).toBe(true);
    expect(Number.isFinite(m.truePeak)).toBe(true);
  });

  it('refuses tracks with no usable sample rate', async () => {
    const x = new Float32Array(100);
    await expect(measureMix([{ source: source([x], 0), gain: 1 }], { channels: 2 })).rejects.toThrow(RangeError);
  });
});

describe('withMasterGain', () => {
  it('distributes over the per-track gains', () => {
    const s = source([new Float32Array(10)]);
    const out = withMasterGain([{ source: s, gain: 0.5 }, { source: s, gain: 2 }], 0.25);
    expect(out.map((t) => t.gain)).toEqual([0.125, 0.5]);
  });

  it('keeps a silenced track silent, so the skip-the-read path survives', () => {
    const s = source([new Float32Array(10)]);
    expect(withMasterGain([{ source: s, gain: 0 }], 4)[0]!.gain).toBe(0);
  });

  it('is a copy, not the same array, even at unity', () => {
    const s = source([new Float32Array(10)]);
    const input: MixTrack[] = [{ source: s, gain: 1 }];
    const out = withMasterGain(input, 1);
    expect(out).not.toBe(input);
    expect(out[0]!.gain).toBe(1);
  });

  it('refuses a non-finite master gain', () => {
    const s = source([new Float32Array(10)]);
    expect(() => withMasterGain([{ source: s, gain: 1 }], Number.NaN)).toThrow(RangeError);
  });
});

describe('the loudness-targeted export, measured end to end', () => {
  /**
   * The closed loop: measure, plan, apply, measure again. This checks the OUTPUT
   * rather than trusting the plan, which is the only way to catch a planner that is
   * self-consistently wrong.
   *
   * It also pins something easy to get wrong: BS.1770's absolute gate sits at a fixed
   * −70 LUFS, so gating is NOT scale-invariant and a big gain can in principle lift
   * blocks over it and move the figure. On real material the effect is ≤ 0.007 LU [M],
   * which is why no correction pass is needed here — a pure scalar moves loudness by
   * exactly its own dB. A limiter would not, and would need one.
   */
  it('lands on the target when the ceiling allows it', async () => {
    const x = tone(5, 440, 0.2);
    const base: MixTrack[] = [{ source: source([x, x]), gain: 1 }];
    const before = await measureMix(base, { channels: 2 });

    const plan = planLoudnessExport({
      integratedLufs: before.integratedLufs,
      truePeak: before.truePeak,
      targetLufs: -23,
    });
    expect(plan.limitedBy).toBe('target');

    const after = await measureMix(withMasterGain(base, plan.gain), { channels: 2 });
    // EBU Tech 3341 allows ±0.1 LU; this is an order tighter.
    expect(after.integratedLufs!).toBeCloseTo(-23, 2);
    expect(after.integratedLufs!).toBeCloseTo(plan.achievedLufs!, 2);
  });

  it('respects the ceiling and reports how far short it fell', async () => {
    // Quiet but peaky, so no gain reaches −6 LUFS without going over the ceiling.
    // A sustained tone would NOT test this: at amplitude 0.9 it already measures
    // −5.07 LUFS, so a −6 target attenuates and the target binds, not the ceiling.
    const x = bursts(6, 440, 0.95);
    const base: MixTrack[] = [{ source: source([x, x]), gain: 1 }];
    const before = await measureMix(base, { channels: 2 });

    const plan = planLoudnessExport({
      integratedLufs: before.integratedLufs,
      truePeak: before.truePeak,
      targetLufs: -6,
    });
    expect(plan.limitedBy).toBe('ceiling');
    expect(plan.shortfallLu).toBeGreaterThan(0);

    const after = await measureMix(withMasterGain(base, plan.gain), { channels: 2 });
    // The promise that matters: the file does not exceed the ceiling.
    expect(toDb(after.truePeak)).toBeCloseTo(-1, 2);
    expect(after.integratedLufs!).toBeCloseTo(plan.achievedLufs!, 2);
    expect(after.integratedLufs!).toBeLessThan(-6);
  });

  it('turns a clipping mix down instead of clamping it', async () => {
    // Two stems at unity that sum past full scale — the case the default path warns
    // about and this path fixes.
    const x = tone(4, 330, 0.7);
    const y = tone(4, 495, 0.7);
    const base: MixTrack[] = [
      { source: source([x, x]), gain: 1 },
      { source: source([y, y]), gain: 1 },
    ];
    const before = await measureMix(base, { channels: 2 });
    expect(before.truePeak).toBeGreaterThan(1);

    const plan = planLoudnessExport({
      integratedLufs: before.integratedLufs,
      truePeak: before.truePeak,
      targetLufs: null,
    });
    expect(plan.limitedBy).toBe('ceiling');
    expect(plan.gain).toBeLessThan(1);

    const after = await measureMix(withMasterGain(base, plan.gain), { channels: 2 });
    expect(after.truePeak).toBeLessThanOrEqual(fromDb(-1) * 1.0001);
    expect(after.samplePeak).toBeLessThan(1);
  });
});
