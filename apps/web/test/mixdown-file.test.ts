import { describe, expect, it } from 'vitest';
import type { FrameSource, StemName } from '@stemsplit/core';
import { decodeWav, memorySource } from '@stemsplit/core';
import type { StemChannelState } from '../src/audio/mix-logic.ts';
import { buildMixdown, mixdownFilename } from '../src/audio/mixdown-file.ts';

const RATE = 44_100;
const open = (over: Partial<StemChannelState> = {}): StemChannelState => ({ muted: false, soloed: false, gain: 1, ...over });

function tone(frames: number, value: number): FrameSource {
  const plane = new Float32Array(frames).fill(value);
  return memorySource([plane, plane], RATE);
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
