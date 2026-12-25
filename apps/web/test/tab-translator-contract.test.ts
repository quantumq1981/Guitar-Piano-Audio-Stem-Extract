/**
 * What Tab Translator Pro (same origin, `app-stems.js`) reads of a finished on-device run. It has no build link to this
 * repo, so a rename here would only show up as "no finished split" there: these pins make it fail here first.
 */
import { describe, expect, it } from 'vitest';
import { RUN_MANIFEST_FILE, STEM_NAMES, WAV_HEADER_BYTES, encodeWavHeader } from '@stemsplit/core';
import { DEVICE_RUN_DIRECTORY, DEVICE_RUN_SAMPLE_FORMAT, runStemFile } from '../src/inference/device-run-protocol.ts';

describe('Tab Translator Pro reads finished runs', () => {
  it('finds them where it looks', () => {
    expect(DEVICE_RUN_DIRECTORY).toBe('device-run');
    expect(RUN_MANIFEST_FILE).toBe('run.json');
    expect(runStemFile('guitar')).toBe('guitar.wav');
  });

  it('knows every stem name', () => {
    // It files a stem by its name: the six of a device run, and anything with "guitar" in it as a guitar.
    const known = ['vocals', 'drums', 'bass', 'guitar', 'piano', 'other', 'guitar_lead', 'guitar_rhythm'];
    expect([...STEM_NAMES].filter((s) => !known.includes(s))).toEqual([]);
  });

  it('can read the WAV header: 44 bytes, PCM 24-bit, `data` at 36', () => {
    expect(DEVICE_RUN_SAMPLE_FORMAT).toBe('pcm24');
    const h = encodeWavHeader(100, { sampleRate: 44100, channels: 2, sampleFormat: DEVICE_RUN_SAMPLE_FORMAT });
    const v = new DataView(h.buffer, h.byteOffset, h.byteLength);
    const tag = (at: number) => String.fromCharCode(...h.subarray(at, at + 4));
    expect([h.length, WAV_HEADER_BYTES, tag(0), tag(8), tag(36)]).toEqual([44, 44, 'RIFF', 'WAVE', 'data']);
    expect([v.getUint16(20, true), v.getUint16(22, true), v.getUint32(24, true), v.getUint16(32, true), v.getUint16(34, true), v.getUint32(40, true)])
      .toEqual([1, 2, 44100, 6, 24, 600]);
  });
});
