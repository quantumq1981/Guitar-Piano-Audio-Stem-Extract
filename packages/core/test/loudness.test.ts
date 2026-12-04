/**
 * Three independent checks, so the meter is not merely self-consistent:
 *
 * 1. The derived coefficients must reproduce BS.1770's own published 48 kHz table.
 * 2. A pure tone's loudness is predicted analytically from the biquad transfer
 *    functions evaluated on the unit circle, and compared with what the meter
 *    measures. That exercises the filter, the accumulation and the offset together
 *    without any external reference.
 * 3. The gating claims are tested behaviourally: silence appended to a tone must not
 *    change the figure, where plain RMS drops by 3 dB.
 *
 * Cross-checked once against ffmpeg's `ebur128` (libebur128) on four real songs,
 * 90 s each at 44.1 kHz [M]: integrated agreed within 0.05 LU
 * (−19.9/−19.4/−24.4/−13.2) and LRA within 0.08 LU (13.4/13.6/7.1/1.8). That needs
 * the owner's audio and a binary, so it is not reproduced here; these tests stand on
 * their own.
 */
import { describe, expect, it } from 'vitest';
import type { Biquad } from '../src/index.ts';
import {
  ABSOLUTE_GATE_LUFS,
  LoudnessMeter,
  kWeighting,
  measureLoudness,
  memorySource,
  percentile,
  rmsDbfs,
} from '../src/index.ts';

const RATE = 44_100;

/** |H(e^{jw})| of a direct-form biquad — the analytic magnitude response. */
function magnitude(f: Biquad, hz: number, sampleRate: number): number {
  const w = (2 * Math.PI * hz) / sampleRate;
  const [c1, s1] = [Math.cos(w), Math.sin(w)];
  const [c2, s2] = [Math.cos(2 * w), Math.sin(2 * w)];
  const numRe = f.b0 + f.b1 * c1 + f.b2 * c2;
  const numIm = -(f.b1 * s1 + f.b2 * s2);
  const denRe = 1 + f.a1 * c1 + f.a2 * c2;
  const denIm = -(f.a1 * s1 + f.a2 * s2);
  return Math.hypot(numRe, numIm) / Math.hypot(denRe, denIm);
}

/** A stereo sine of peak amplitude `amp`. */
function tone(seconds: number, hz: number, amp: number, rate = RATE): Float32Array[] {
  const n = Math.round(seconds * rate);
  const ch = new Float32Array(n);
  for (let i = 0; i < n; i++) ch[i] = amp * Math.sin((2 * Math.PI * hz * i) / rate);
  return [ch, Float32Array.from(ch)];
}

const join = (...parts: Float32Array[][]): Float32Array[] =>
  [0, 1].map((c) => {
    const total = parts.reduce((n, p) => n + p[c]!.length, 0);
    const out = new Float32Array(total);
    let o = 0;
    for (const p of parts) {
      out.set(p[c]!, o);
      o += p[c]!.length;
    }
    return out;
  });

const silence = (seconds: number, rate = RATE): Float32Array[] => {
  const n = Math.round(seconds * rate);
  return [new Float32Array(n), new Float32Array(n)];
};

function meter(channels: Float32Array[], rate = RATE, chans = 2): LoudnessMeter {
  const m = new LoudnessMeter(rate, chans);
  m.push(channels, channels[0]!.length);
  return m;
}

describe('kWeighting', () => {
  // The single most important assertion here: the derivation is anchored to the standard.
  it('reproduces the BS.1770 48 kHz table to machine precision', () => {
    const [shelf, highpass] = kWeighting(48_000);
    expect(shelf.b0).toBeCloseTo(1.53512485958697, 12);
    expect(shelf.b1).toBeCloseTo(-2.69169618940638, 12);
    expect(shelf.b2).toBeCloseTo(1.19839281085285, 12);
    expect(shelf.a1).toBeCloseTo(-1.69065929318241, 12);
    expect(shelf.a2).toBeCloseTo(0.73248077421585, 12);
    expect(highpass.b0).toBe(1);
    expect(highpass.b1).toBe(-2);
    expect(highpass.b2).toBe(1);
    expect(highpass.a1).toBeCloseTo(-1.99004745483398, 12);
    expect(highpass.a2).toBeCloseTo(0.99007225036621, 12);
  });

  // If anyone ever pastes the 48 kHz table in as constants, this fails.
  it('gives different coefficients at 44.1 kHz, which is why they are derived', () => {
    const [a] = kWeighting(44_100);
    const [b] = kWeighting(48_000);
    expect(a.a1).not.toBeCloseTo(b.a1, 4);
    expect(Math.abs(a.a1 - b.a1)).toBeGreaterThan(0.02);
  });

  it('is a +4 dB shelf above 1.7 kHz', () => {
    const [shelf] = kWeighting(RATE);
    expect(20 * Math.log10(magnitude(shelf, 10_000, RATE))).toBeCloseTo(4, 1);
    expect(20 * Math.log10(magnitude(shelf, 100, RATE))).toBeCloseTo(0, 1);
  });

  /**
   * The RLB stage's f0 is 38.135 Hz but its −3 dB point is NOT there: for a
   * second-order high-pass |H(w0)| = Q, and this Q is 0.50033, so f0 sits at −6.0 dB
   * and the half-power point is up at 58.8 Hz [M]. Asserting −6 dB at f0 is what pins
   * Q; asserting −3 dB there would have been wrong about the filter, not the code.
   */
  it('is a high-pass whose f0 sits at -6 dB because Q is 1/2', () => {
    const [, highpass] = kWeighting(RATE);
    const db = (hz: number) => 20 * Math.log10(magnitude(highpass, hz, RATE));
    expect(db(38.13547087602444)).toBeCloseTo(20 * Math.log10(0.5003270373238773), 1);
    expect(db(58.775)).toBeCloseTo(-3, 1);
    expect(db(5000)).toBeCloseTo(0, 1);
    expect(db(10)).toBeLessThan(-20);
    // monotonic across the transition, so it is a high-pass and not a resonance
    const sweep = [5, 10, 20, 40, 80, 160, 320, 1000].map(db);
    for (let i = 1; i < sweep.length; i++) expect(sweep[i]!).toBeGreaterThan(sweep[i - 1]!);
  });

  it('refuses a rate it cannot filter at', () => {
    expect(() => kWeighting(0)).toThrow(/positive/);
    expect(() => kWeighting(Number.NaN)).toThrow(/positive/);
  });
});

describe('LoudnessMeter', () => {
  // Independent of the meter's own arithmetic: predicted from the transfer functions.
  it('matches the loudness predicted analytically for a pure tone', () => {
    for (const hz of [100, 1000, 4000]) {
      const amp = 0.25;
      const [s1, s2] = kWeighting(RATE);
      const gain = magnitude(s1, hz, RATE) * magnitude(s2, hz, RATE);
      // Two channels at weight 1; a sine's mean square is amp^2/2 each.
      const predicted = -0.691 + 10 * Math.log10(2 * ((amp * gain) ** 2 / 2));
      expect(meter(tone(5, hz, amp)).result().integratedLufs!).toBeCloseTo(predicted, 1);
    }
  });

  it('halving the amplitude costs exactly 6.02 LU', () => {
    const loud = meter(tone(4, 1000, 0.5)).result().integratedLufs!;
    const quiet = meter(tone(4, 1000, 0.25)).result().integratedLufs!;
    expect(loud - quiet).toBeCloseTo(20 * Math.log10(2), 3);
  });

  /**
   * The whole reason this module exists.
   *
   * The residue is 0.08 LU, not 0: the three 400 ms blocks straddling the tone-to-
   * silence edge are part tone, so they land above the relative gate and pull the
   * mean down a little. That is the standard's behaviour, not slack — ffmpeg's
   * ebur128 shows the same thing. Plain RMS, by contrast, is out by the full 3 dB.
   */
  it('ignores appended silence, where plain RMS reads 3 dB quieter', () => {
    const t = tone(8, 1000, 0.2);
    const padded = join(t, silence(8));
    const gated = meter(padded).result().integratedLufs!;
    expect(gated).toBeCloseTo(meter(t).result().integratedLufs!, 0);
    expect(Math.abs(gated - meter(t).result().integratedLufs!)).toBeLessThan(0.15);
    // ...and this is what today's figure does instead
    expect(rmsDbfs(padded[0]!)).toBeLessThan(rmsDbfs(t[0]!) - 2.5);
  });

  it('ignores a quiet tail below the relative gate', () => {
    // A body 15 LU above a tail: the tail is above the absolute gate but below the
    // relative one, so it must not drag the figure down.
    const body = tone(8, 1000, 0.5);
    const tail = tone(8, 1000, 0.5 * Math.pow(10, -15 / 20));
    const whole = meter(join(body, tail)).result();
    expect(whole.integratedLufs!).toBeCloseTo(meter(body).result().integratedLufs!, 0);
    expect(whole.gatedBlocks).toBeLessThan(meter(join(body, tail)).result().measuredSeconds * 10);
  });

  it('reports the loudest moment separately from the average', () => {
    const r = meter(join(tone(4, 1000, 0.1), tone(1, 1000, 0.5))).result();
    expect(r.momentaryMaxLufs!).toBeGreaterThan(r.integratedLufs!);
    expect(r.momentaryMaxLufs!).toBeCloseTo(meter(tone(4, 1000, 0.5)).result().integratedLufs!, 0);
  });

  it('is undefined, not a number, when there is nothing to measure', () => {
    expect(meter(silence(5)).result().integratedLufs).toBeNull(); // below the absolute gate
    expect(meter(tone(0.3, 1000, 0.5)).result().integratedLufs).toBeNull(); // under one 400 ms block
    expect(meter(silence(5)).result().momentaryMaxLufs).toBeNull();
    expect(meter(silence(5)).result().gatedBlocks).toBe(0);
  });

  it('puts the absolute gate where the standard puts it', () => {
    expect(ABSOLUTE_GATE_LUFS).toBe(-70);
    // A tone just above −70 LUFS survives; well below it does not.
    const ampFor = (lufs: number) => Math.sqrt(2 * Math.pow(10, (lufs + 0.691) / 10) / 2);
    expect(meter(tone(3, 1000, ampFor(-60))).result().integratedLufs).not.toBeNull();
    expect(meter(tone(3, 1000, ampFor(-85))).result().integratedLufs).toBeNull();
  });

  // A NaN in a recursive filter would otherwise make every later sample NaN.
  it('survives a non-finite sample without losing the measurement', () => {
    const t = tone(5, 1000, 0.3);
    const clean = meter(t).result().integratedLufs!;
    const dirty = tone(5, 1000, 0.3);
    dirty[0]![1000] = Number.NaN;
    dirty[1]![2000] = Number.POSITIVE_INFINITY;
    const r = meter(dirty).result();
    expect(r.hadNonFiniteInput).toBe(true);
    expect(Number.isFinite(r.integratedLufs!)).toBe(true);
    expect(r.integratedLufs!).toBeCloseTo(clean, 2);
    expect(meter(t).result().hadNonFiniteInput).toBe(false);
  });

  it('does not depend on how the audio is fed in', () => {
    const t = tone(6, 440, 0.3);
    const whole = meter(t).result().integratedLufs!;
    for (const chunk of [1, 7, 999, 4410, 100_000]) {
      const m = new LoudnessMeter(RATE, 2);
      for (let o = 0; o < t[0]!.length; o += chunk) {
        const take = Math.min(chunk, t[0]!.length - o);
        m.push([t[0]!.subarray(o, o + take), t[1]!.subarray(o, o + take)], take);
      }
      expect(m.result().integratedLufs!).toBeCloseTo(whole, 9);
    }
  });

  it('weights surround channels 1.5 dB higher, as the standard does', () => {
    const t = tone(4, 1000, 0.3);
    const front = new LoudnessMeter(RATE, 2);
    front.push(t, t[0]!.length);
    const withSurround = new LoudnessMeter(RATE, 5);
    withSurround.push([t[0]!, t[1]!, new Float32Array(t[0]!.length), t[0]!, t[1]!], t[0]!.length);
    // Adding the same signal at 1.41 weight on both surrounds adds 10log10(1+1.41).
    expect(withSurround.result().integratedLufs! - front.result().integratedLufs!)
      .toBeCloseTo(10 * Math.log10(2.41), 2);
  });

  it('refuses a channel count it has no weights for', () => {
    expect(() => new LoudnessMeter(RATE, 0)).toThrow(/channels/);
    expect(() => new LoudnessMeter(RATE, 6)).toThrow(/channels/);
    expect(() => new LoudnessMeter(RATE, 2.5)).toThrow(/channels/);
  });

  it('refuses a block with fewer planes than it was built for', () => {
    const m = new LoudnessMeter(RATE, 2);
    expect(() => m.push([new Float32Array(10)], 10)).toThrow(/planes/);
    expect(() => m.push([new Float32Array(10), new Float32Array(10)], -1)).toThrow(/non-negative/);
  });

  it('ignores planes beyond the channel count, so a wide scratch buffer is fine', () => {
    const t = tone(3, 1000, 0.3);
    const m = new LoudnessMeter(RATE, 2);
    m.push([t[0]!, t[1]!, new Float32Array(t[0]!.length).fill(0.9)], t[0]!.length);
    expect(m.result().integratedLufs!).toBeCloseTo(meter(t).result().integratedLufs!, 9);
  });

  it('measures only whole 100 ms steps and says how much that was', () => {
    const r = meter(tone(2.37, 1000, 0.3)).result();
    expect(r.measuredSeconds).toBeCloseTo(2.3, 9);
  });

  describe('loudness range', () => {
    it('is zero for a steady tone and large for a dynamic signal', () => {
      expect(meter(tone(10, 1000, 0.3)).result().rangeLu!).toBeCloseTo(0, 2);
      const dynamic = join(tone(6, 1000, 0.5), tone(6, 1000, 0.05), tone(6, 1000, 0.5));
      expect(meter(dynamic).result().rangeLu!).toBeGreaterThan(5);
    });

    it('is undefined with fewer than two 3 s blocks', () => {
      expect(meter(tone(2, 1000, 0.3)).result().rangeLu).toBeNull();
      expect(meter(silence(10)).result().rangeLu).toBeNull();
    });
  });
});

describe('measureLoudness', () => {
  it('streams a FrameSource to the same answer as one push', async () => {
    const t = tone(6, 440, 0.3);
    const direct = meter(t).result().integratedLufs!;
    for (const blockFrames of [512, 7777, 1 << 15]) {
      const r = await measureLoudness(memorySource(t, RATE), { channels: 2, blockFrames });
      expect(r.integratedLufs!).toBeCloseTo(direct, 9);
    }
  });

  it('uses the source’s own rate', async () => {
    const at48 = tone(4, 1000, 0.3, 48_000);
    const r = await measureLoudness(memorySource(at48, 48_000), { channels: 2 });
    // Same tone, same level, whatever the rate it was sampled at.
    expect(r.integratedLufs!).toBeCloseTo(meter(tone(4, 1000, 0.3)).result().integratedLufs!, 1);
  });

  it('refuses a nonsense block size', async () => {
    await expect(measureLoudness(memorySource(tone(1, 1000, 0.3), RATE), { blockFrames: 0 })).rejects.toThrow(/blockFrames/);
  });
});

describe('percentile', () => {
  it('interpolates between neighbours', () => {
    expect(percentile([0, 10], 0.5)).toBe(5);
    expect(percentile([0, 10, 20, 30], 0.1)).toBeCloseTo(3, 9);
    expect(percentile([5], 0.9)).toBe(5);
    expect(percentile([0, 1, 2], 0)).toBe(0);
    expect(percentile([0, 1, 2], 1)).toBe(2);
  });
  it('refuses an empty set', () => {
    expect(() => percentile([], 0.5)).toThrow(/empty/);
  });
});
