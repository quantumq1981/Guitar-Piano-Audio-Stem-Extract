import { describe, expect, it } from 'vitest';
import type { FrameSource, StemName } from '@stemsplit/core';
import { DEFAULT_CEILING_DBTP, LoudnessMeter, TruePeakMeter, decodeWav, memorySource, toDb } from '@stemsplit/core';
import type { StemChannelState } from '../src/audio/mix-logic.ts';
import { buildMixdown, mixdownFilename } from '../src/audio/mixdown-file.ts';

const RATE = 44_100;
const open = (over: Partial<StemChannelState> = {}): StemChannelState => ({ muted: false, soloed: false, gain: 1, ...over });

function tone(frames: number, value: number): FrameSource {
  const plane = new Float32Array(frames).fill(value);
  return memorySource([plane, plane], RATE);
}

/**
 * Real audio content, two seconds of it. DC will not do for the loudness path: the
 * K-weighting high-pass removes it, so a DC "tone" measures as silence and the
 * integrated figure comes back null.
 */
function sine(seconds: number, freq: number, amp: number): FrameSource {
  const n = Math.round(RATE * seconds);
  const plane = new Float32Array(n);
  for (let i = 0; i < n; i++) plane[i] = amp * Math.sin((2 * Math.PI * freq * i) / RATE);
  return memorySource([plane, plane], RATE);
}

/**
 * Peaky but quiet: short bursts with silence between. A sustained sine cannot test
 * the ceiling-bound case, because its loudness and its peak move together — at
 * amplitude 0.9 a stereo sine already measures about −1.6 LUFS, so almost any target
 * is reached by attenuation and the ceiling never bites.
 */
function bursts(seconds: number, freq: number, amp: number): FrameSource {
  const n = Math.round(RATE * seconds);
  const plane = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const on = i % Math.round(RATE / 2) < Math.round(RATE / 40);
    plane[i] = on ? amp * Math.sin((2 * Math.PI * freq * i) / RATE) : 0;
  }
  return memorySource([plane, plane], RATE);
}

/** Measures a finished blob, so the assertions are about the FILE, not the plan. */
async function measureBlob(blob: Blob) {
  const { channels, format } = await decode(blob);
  const loudness = new LoudnessMeter(format.sampleRate, 2);
  loudness.push([channels[0]!, channels[1]!], channels[0]!.length);
  const peak = new TruePeakMeter(2);
  peak.push([channels[0]!, channels[1]!], channels[0]!.length);
  return { lufs: loudness.result().integratedLufs, truePeak: peak.result().truePeak };
}

async function decode(blob: Blob) {
  return decodeWav(new Uint8Array(await blob.arrayBuffer()));
}

describe('buildMixdown', () => {
  it('writes a playable 24-bit stereo WAV of the summed stems', async () => {
    const mix = await buildMixdown(
      { drums: tone(2_000, 0.25), bass: tone(2_000, 0.125) },
      { drums: open(), bass: open() },
    );
    expect(mix).not.toBeNull();
    expect(mix!.frames).toBe(2_000);

    const decoded = await decode(mix!.blob);
    expect(decoded.format).toMatchObject({ sampleRate: RATE, channels: 2, sampleFormat: 'pcm24' });
    expect(decoded.channels[0]!.length).toBe(2_000);
    expect(decoded.channels[0]![0]).toBeCloseTo(0.375, 5);
    expect(decoded.channels[1]![1_999]).toBeCloseTo(0.375, 5);
  });

  it('honours the faders', async () => {
    const mix = await buildMixdown(
      { drums: tone(64, 0.5), bass: tone(64, 0.5) },
      { drums: open({ gain: 0.5 }), bass: open({ gain: 0.25 }) },
    );
    const decoded = await decode(mix!.blob);
    expect(decoded.channels[0]![0]).toBeCloseTo(0.375, 5); // 0.25 + 0.125
  });

  it('drops a muted stem', async () => {
    const mix = await buildMixdown(
      { drums: tone(64, 0.4), bass: tone(64, 0.4) },
      { drums: open(), bass: open({ muted: true }) },
    );
    const decoded = await decode(mix!.blob);
    expect(decoded.channels[0]![0]).toBeCloseTo(0.4, 5);
  });

  it('keeps only soloed stems, matching what the mixer plays', async () => {
    const mix = await buildMixdown(
      { drums: tone(64, 0.4), bass: tone(64, 0.2), vocals: tone(64, 0.1) },
      { drums: open(), bass: open({ soloed: true }), vocals: open() },
    );
    const decoded = await decode(mix!.blob);
    expect(decoded.channels[0]![0]).toBeCloseTo(0.2, 5);
  });

  it('reports a peak over full scale instead of normalising', async () => {
    const mix = await buildMixdown({ drums: tone(64, 0.8) }, { drums: open({ gain: 2 }) });
    expect(mix!.peak).toBeCloseTo(1.6, 5);
    const decoded = await decode(mix!.blob);
    // The encoder clamps, which is why the caller is told to warn.
    expect(decoded.channels[0]![0]).toBeCloseTo(1, 3);
  });

  it('returns null when everything is muted, rather than an empty file', async () => {
    const mix = await buildMixdown({ drums: tone(64, 0.5) }, { drums: open({ muted: true }) });
    expect(mix).toBeNull();
  });

  it('returns null when a soloed stem has no audio', async () => {
    const mix = await buildMixdown(
      { drums: tone(64, 0.5), bass: tone(0, 0) },
      { drums: open(), bass: open({ soloed: true }) },
    );
    expect(mix).toBeNull();
  });

  it('returns null with no stems at all', async () => {
    expect(await buildMixdown({}, {})).toBeNull();
  });

  it('ignores a state with no matching source', async () => {
    const states: Partial<Record<StemName, StemChannelState>> = { drums: open(), piano: open() };
    const mix = await buildMixdown({ drums: tone(64, 0.5) }, states);
    const decoded = await decode(mix!.blob);
    expect(decoded.channels[0]![0]).toBeCloseTo(0.5, 5);
  });

  it('carries the source sample rate into the header, not a fixed rate', async () => {
    // A server-routed mix is at the AudioContext rate; a device mix is at 44.1 kHz.
    const at48 = (frames: number, value: number) => {
      const plane = new Float32Array(frames).fill(value);
      return memorySource([plane, plane], 48_000);
    };
    const mix = await buildMixdown({ drums: at48(64, 0.5) }, { drums: open() });
    expect((await decode(mix!.blob)).format.sampleRate).toBe(48_000);
  });

  it('writes 16-bit when asked', async () => {
    const mix = await buildMixdown({ drums: tone(64, 0.5) }, { drums: open() }, 16);
    const decoded = await decode(mix!.blob);
    expect(decoded.format.sampleFormat).toBe('pcm16');
  });
});

describe('mixdownFilename', () => {
  it('names the file after the song and marks the bit depth', () => {
    expect(mixdownFilename('Belong to the City', 24)).toBe('Belong to the City - mix (24-bit).wav');
    expect(mixdownFilename('Belong to the City', 16)).toBe('Belong to the City - mix.wav');
  });
});

describe('buildMixdown with a level target', () => {
  it('leaves the samples untouched when no target is given', async () => {
    // The long-standing contract. Two stems at unity that sum past full scale come
    // back clipped, with the peak reported, exactly as before this feature existed.
    const mix = await buildMixdown(
      { drums: tone(2_000, 0.7), bass: tone(2_000, 0.7) },
      { drums: open(), bass: open() },
    );
    expect(mix!.peak).toBeCloseTo(1.4, 6);
    expect(mix!.plan).toBeUndefined();
    expect(mix!.measured).toBeUndefined();
  });

  it('writes a file that actually measures at the target', async () => {
    const mix = await buildMixdown(
      { drums: sine(2, 440, 0.2) },
      { drums: open() },
      24,
      { targetLufs: -23 },
    );
    expect(mix!.plan!.limitedBy).toBe('target');
    const got = await measureBlob(mix!.blob);
    // Measured off the decoded PCM, so this covers the gain, the encoder and the
    // header together. EBU Tech 3341 allows ±0.1 LU.
    expect(got.lufs!).toBeCloseTo(-23, 1);
  });

  it('keeps a clipping mix under the ceiling instead of clamping it', async () => {
    const mix = await buildMixdown(
      { drums: sine(2, 330, 0.7), bass: sine(2, 495, 0.7) },
      { drums: open(), bass: open() },
      24,
      { targetLufs: null },
    );
    expect(mix!.measured!.truePeak).toBeGreaterThan(1);
    expect(mix!.plan!.limitedBy).toBe('ceiling');
    expect(mix!.peak).toBeLessThan(1);
    const got = await measureBlob(mix!.blob);
    expect(toDb(got.truePeak)).toBeLessThanOrEqual(DEFAULT_CEILING_DBTP + 0.1);
  });

  it('reports the shortfall when the ceiling bars the target', async () => {
    const mix = await buildMixdown(
      { drums: bursts(6, 440, 0.95) },
      { drums: open() },
      24,
      { targetLufs: -3 },
    );
    expect(mix!.plan!.limitedBy).toBe('ceiling');
    expect(mix!.plan!.shortfallLu).toBeGreaterThan(0);
    const got = await measureBlob(mix!.blob);
    expect(got.lufs!).toBeCloseTo(mix!.plan!.achievedLufs!, 1);
  });

  it('honours a ceiling other than the default', async () => {
    const mix = await buildMixdown(
      { drums: sine(2, 440, 0.9) },
      { drums: open() },
      24,
      { targetLufs: null, ceilingDbtp: -6 },
    );
    const got = await measureBlob(mix!.blob);
    expect(toDb(got.truePeak)).toBeCloseTo(-6, 1);
  });

  it('still returns null when nothing is audible, before measuring anything', async () => {
    expect(await buildMixdown({ drums: sine(1, 440, 0.5) }, { drums: open({ muted: true }) }, 24, { targetLufs: -14 })).toBeNull();
  });
});
