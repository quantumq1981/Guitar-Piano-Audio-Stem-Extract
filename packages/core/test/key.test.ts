import { describe, expect, it } from 'vitest';
import {
  ALL_KEYS,
  AMBIGUOUS_MARGIN,
  KK_MAJOR,
  PitchHistogram,
  analyseKey,
  foldChroma,
  isRelative,
  keyFrameSize,
  keyFrameStarts,
  keyId,
  keyLabel,
  keyReadout,
  parseKeyId,
  rankKeys,
  transposeKey,
  tuningOffset,
  type SongKey,
} from '../src/dsp/key.ts';
import type { FrameSource } from '../src/separation/engine.ts';
import { noise } from './helpers.ts';

const SR = 44_100;

/** A note with 6 harmonics (1/h amplitude), MIDI number `midi`, `cents` detuned. */
function addNote(out: Float32Array, start: number, frames: number, midi: number, amp: number, cents = 0): void {
  const f0 = 440 * Math.pow(2, (midi - 69 + cents / 100) / 12);
  for (let h = 1; h <= 6; h++) {
    const f = f0 * h;
    if (f > SR / 2 - 1000) break;
    const w = (2 * Math.PI * f) / SR;
    for (let i = 0; i < frames; i++) out[start + i]! += (amp / h) * Math.sin(w * i);
  }
}

/**
 * A cadence in `key`: major I–IV–V–I, minor i–iv–V–i (harmonic minor V, with
 * its leading tone, as songs in minor use it). Root-position triads, bass note
 * an octave below, one second each.
 */
function cadence(key: SongKey, cents = 0, seconds = 1): Float32Array {
  const root = 48 + key.tonic; // C3 upward
  const third = key.mode === 'major' ? 4 : 3;
  const chords: number[][] =
    key.mode === 'major'
      ? [[0, 4, 7], [5, 9, 12], [7, 11, 14], [0, 4, 7]]
      : [[0, third, 7], [5, 8, 12], [7, 11, 14], [0, third, 7]];
  const per = Math.round(SR * seconds);
  const out = new Float32Array(per * chords.length);
  chords.forEach((chord, c) => {
    for (const iv of chord) addNote(out, c * per, per, root + iv, 0.08, cents);
    addNote(out, c * per, per, root + chord[0]! - 12, 0.1, cents);
  });
  return out;
}

/** A stereo source over a mono signal (both channels equal). */
function source(signal: Float32Array, sampleRate = SR): FrameSource {
  return {
    totalFrames: signal.length,
    sampleRate,
    read(start, frames, out) {
      for (const plane of out) {
        for (let i = 0; i < frames; i++) plane[i] = signal[start + i] ?? 0;
      }
    },
  };
}

describe('key estimation on synthetic cadences', () => {
  it('finds all 24 keys', async () => {
    for (const key of ALL_KEYS) {
      const result = await analyseKey([source(cadence(key))]);
      expect(result, keyLabel(key)).not.toBeNull();
      expect(keyLabel(result!.key), keyLabel(key)).toBe(keyLabel(key));
    }
  });

  it('estimates detuning and still finds the key a third of a semitone off A440', async () => {
    const key: SongKey = { tonic: 2, mode: 'major' };
    const result = await analyseKey([source(cadence(key, 35))]);
    expect(keyLabel(result!.key)).toBe('D major');
    expect(result!.tuningCents).toBeGreaterThan(25);
    expect(result!.tuningCents).toBeLessThan(45);
    // Without the tuning estimate the same histogram folds around A440 and the pitch classes smear.
    const hist = new PitchHistogram(SR);
    const sig = cadence(key, 35);
    for (const start of keyFrameStarts(sig.length, hist.frameSize, 600)) hist.add(sig.subarray(start, start + hist.frameSize));
    const tuned = foldChroma(hist.fine, tuningOffset(hist.fine));
    const untuned = foldChroma(hist.fine, 0);
    const peak = (c: number[]) => Math.max(...c);
    expect(peak(tuned)).toBeGreaterThan(peak(untuned));
  });

  it('sums the sources: a key split across stems is found as a whole', async () => {
    const key: SongKey = { tonic: 9, mode: 'minor' };
    const sig = cadence(key);
    const half = sig.map((v) => v / 2);
    const result = await analyseKey([source(half), source(half)]);
    expect(keyLabel(result!.key)).toBe('A minor');
  });

  it('is not moved by added noise at −20 dB', async () => {
    const sig = cadence({ tonic: 7, mode: 'major' });
    const n = noise(sig.length, 7, 0.02);
    const mixed = sig.map((v, i) => v + n[i]!);
    expect(keyLabel((await analyseKey([source(mixed)]))!.key)).toBe('G major');
  });

  it('returns null for silence and treats NaN samples as silence', async () => {
    expect(await analyseKey([source(new Float32Array(SR * 2))])).toBeNull();
    expect(await analyseKey([source(new Float32Array(SR * 2).fill(Number.NaN))])).toBeNull();
  });

  it('returns null for a sub-bass below the range instead of reading its window leakage', async () => {
    for (const hz of [41, 55, 60]) {
      const sig = new Float32Array(SR * 4);
      for (let i = 0; i < sig.length; i++) sig[i] = 0.4 * Math.sin((2 * Math.PI * hz * i) / SR);
      expect(await analyseKey([source(sig)]), `${hz} Hz`).toBeNull();
    }
  });

  it('still finds the key under a loud sub-bass, as long as the harmony is within 30 dB of it', async () => {
    const sig = cadence({ tonic: 5, mode: 'major' });
    for (let i = 0; i < sig.length; i++) sig[i]! += 0.4 * Math.sin((2 * Math.PI * 43.65 * i) / SR);
    expect(keyLabel((await analyseKey([source(sig)]))!.key)).toBe('F major');
  });

  it('marks noise alone as ambiguous', async () => {
    const result = await analyseKey([source(noise(SR * 4, 3, 0.3))]);
    expect(result).not.toBeNull();
    expect(result!.margin).toBeLessThan(AMBIGUOUS_MARGIN * 4);
  });

  it('handles a song shorter than one frame', async () => {
    const short = cadence({ tonic: 0, mode: 'major' }, 0, 0.08);
    expect(short.length).toBeLessThan(keyFrameSize(SR));
    const result = await analyseKey([source(short)]);
    expect(result).not.toBeNull();
  });

  it('rejects mismatched rates and no sources, reports progress, honours abort', async () => {
    await expect(analyseKey([])).rejects.toThrow(RangeError);
    await expect(analyseKey([source(new Float32Array(100), 44_100), source(new Float32Array(100), 48_000)])).rejects.toThrow(/sample rate/);
    const seen: number[] = [];
    await analyseKey([source(cadence({ tonic: 0, mode: 'major' }))], { onProgress: (f) => seen.push(f) });
    expect(seen.at(-1)).toBe(1);
    expect(seen.every((f, i) => i === 0 || f >= seen[i - 1]!)).toBe(true);
    const ac = new AbortController();
    ac.abort(new Error('stop'));
    await expect(analyseKey([source(cadence({ tonic: 0, mode: 'major' }))], { signal: ac.signal })).rejects.toThrow('stop');
  });
});

describe('key helpers', () => {
  it('frame size is 16384 at 44.1 and 48 kHz', () => {
    expect(keyFrameSize(44_100)).toBe(16_384);
    expect(keyFrameSize(48_000)).toBe(16_384);
    expect(() => keyFrameSize(0)).toThrow(RangeError);
  });

  it('spreads frame starts and caps their count', () => {
    expect(keyFrameStarts(100, 1000, 10)).toEqual([0]);
    const starts = keyFrameStarts(1_000_000, 1000, 50);
    expect(starts).toHaveLength(50);
    expect(starts[0]).toBe(0);
    expect(starts.at(-1)).toBe(999_000);
    expect(keyFrameStarts(5000, 1000, 600)).toHaveLength(5);
    expect(() => keyFrameStarts(10, 1, 0)).toThrow(RangeError);
  });

  it('ranks the profile itself first and rejects a flat or non-finite chroma', () => {
    const ranked = rankKeys([...KK_MAJOR])!;
    expect(ranked[0]).toMatchObject({ tonic: 0, mode: 'major' });
    expect(ranked[0]!.correlation).toBeCloseTo(1, 10);
    expect(ranked).toHaveLength(24);
    expect(rankKeys(new Array(12).fill(1))).toBeNull();
    expect(rankKeys([Number.NaN, ...new Array(11).fill(1)])).toBeNull();
  });

  it('spells keys the way a key signature does', () => {
    expect(keyLabel({ tonic: 9, mode: 'minor' })).toBe('A minor');
    expect(keyLabel({ tonic: 3, mode: 'major' })).toBe('E♭ major');
    expect(keyLabel({ tonic: 1, mode: 'minor' })).toBe('C♯ minor');
    expect(keyLabel({ tonic: 1, mode: 'major' })).toBe('D♭ major');
  });

  it('transposes with wrap-around and only by whole semitones', () => {
    expect(transposeKey({ tonic: 9, mode: 'minor' }, 3)).toEqual({ tonic: 0, mode: 'minor' });
    expect(transposeKey({ tonic: 1, mode: 'major' }, -12 - 2)).toEqual({ tonic: 11, mode: 'major' });
    expect(() => transposeKey({ tonic: 0, mode: 'major' }, 0.5)).toThrow(RangeError);
  });

  it('round-trips key ids and refuses anything else', () => {
    for (const k of ALL_KEYS) expect(parseKeyId(keyId(k))).toEqual(k);
    expect(parseKeyId('12M')).toBeNull();
    expect(parseKeyId('C major')).toBeNull();
    expect(parseKeyId('')).toBeNull();
  });

  it('knows relative keys', () => {
    expect(isRelative({ tonic: 0, mode: 'major' }, { tonic: 9, mode: 'minor' })).toBe(true);
    expect(isRelative({ tonic: 9, mode: 'minor' }, { tonic: 0, mode: 'major' })).toBe(true);
    expect(isRelative({ tonic: 0, mode: 'major' }, { tonic: 0, mode: 'minor' })).toBe(false);
  });

  it('readout: override wins, the transposition is applied, the runner-up shows only when ambiguous', async () => {
    const est = (await analyseKey([source(cadence({ tonic: 9, mode: 'minor' }))]))!;
    expect(keyReadout(null, null, 0)).toBeNull();
    const r = keyReadout(est, null, 3)!;
    expect(keyLabel(r.song)).toBe('A minor');
    expect(keyLabel(r.heard)).toBe('C minor');
    expect(r.source).toBe('estimate');
    const o = keyReadout(est, { tonic: 0, mode: 'major' }, -2)!;
    expect(keyLabel(o.heard)).toBe('B♭ major');
    expect(o.source).toBe('override');
    expect(o.alternative).toBeNull();
    const ambiguous = { ...est, ambiguous: true };
    expect(keyReadout(ambiguous, null, 0)!.alternative).toEqual({ tonic: est.ranked[1]!.tonic, mode: est.ranked[1]!.mode });
  });
});
