import { describe, expect, it } from 'vitest';
import { WAV_HEADER_BYTES } from '../src/codec/wav.ts';
import { atFrontier, canListen, catchUpSec, commonFrontier, framesOnDisk, liveListenLine, liveListenStatus, productionRate, waitBeforePlaySec } from '../src/dsp/progressive.ts';

const FB = 6; // stereo 24-bit

describe('frontier', () => {
  it('counts whole frames after the header and clamps to the song', () => {
    expect(framesOnDisk(WAV_HEADER_BYTES, FB, 100)).toBe(0);
    expect(framesOnDisk(WAV_HEADER_BYTES + 6 * 10 + 5, FB, 100)).toBe(10);
    expect(framesOnDisk(WAV_HEADER_BYTES + 6 * 1000, FB, 100)).toBe(100);
  });
  it('reads an untrusted size as nothing, never as everything', () => {
    expect(framesOnDisk(Number.NaN, FB, 100)).toBe(0);
    expect(framesOnDisk(Infinity, FB, 100)).toBe(0);
    expect(framesOnDisk(-1, FB, 100)).toBe(0);
    expect(() => framesOnDisk(100, 0, 100)).toThrow(RangeError);
  });
  it('is the slowest stem (stems are written one after another within a block)', () => {
    const sizes = [WAV_HEADER_BYTES + 6 * 50, WAV_HEADER_BYTES + 6 * 30, WAV_HEADER_BYTES + 6 * 50];
    expect(commonFrontier(sizes, FB, 100)).toBe(30);
    expect(commonFrontier([], FB, 100)).toBe(0);
  });
});

describe('productionRate', () => {
  it('is the slope over the window, null without progress', () => {
    expect(productionRate([])).toBeNull();
    expect(productionRate([{ atSec: 0, frames: 0 }])).toBeNull();
    expect(productionRate([{ atSec: 0, frames: 10 }, { atSec: 5, frames: 10 }])).toBeNull();
    expect(productionRate([{ atSec: 0, frames: 0 }, { atSec: 10, frames: 441_000 }])).toBe(44_100);
    // Old samples outside the window are ignored: a slow start does not hold the estimate down.
    const s = [{ atSec: 0, frames: 0 }, { atSec: 100, frames: 100 }, { atSec: 110, frames: 100 + 44_100 * 10 }];
    expect(productionRate(s, 30)).toBeCloseTo(44_100, 6);
    expect(productionRate([{ atSec: Number.NaN, frames: 0 }, { atSec: 1, frames: 5 }])).toBeNull();
  });
});

describe('waitBeforePlaySec', () => {
  const sr = 44_100;
  const T = 240 * sr;
  it('matches the head-start formula D·(RTF − 1) from the start', () => {
    // RTF 1.6: separation makes 1/1.6 s of song per second.
    const w = waitBeforePlaySec({ availableFrames: 0, totalFrames: T, positionFrames: 0, produceFps: sr / 1.6, playFps: sr });
    expect(w).toBeCloseTo(240 * 0.6, 6);
  });
  it('after waiting that long, the wait is zero (and the frontier is where the formula says)', () => {
    const p = sr / 1.6;
    const a = p * 144;
    expect(waitBeforePlaySec({ availableFrames: a, totalFrames: T, positionFrames: 0, produceFps: p, playFps: sr })).toBeCloseTo(0, 9);
  });
  it('is zero for a finished song, and for a separation faster than playback once ahead', () => {
    expect(waitBeforePlaySec({ availableFrames: T, totalFrames: T, positionFrames: 0, produceFps: null, playFps: sr })).toBe(0);
    expect(waitBeforePlaySec({ availableFrames: 10 * sr, totalFrames: T, positionFrames: 0, produceFps: 2 * sr, playFps: sr })).toBe(0);
    // Past the frontier: only the gap has to fill.
    expect(waitBeforePlaySec({ availableFrames: 10 * sr, totalFrames: T, positionFrames: 20 * sr, produceFps: 2 * sr, playFps: sr })).toBeCloseTo(5, 9);
  });
  it('slower playback (practice tempo) shortens the wait', () => {
    const base = { availableFrames: 0, totalFrames: T, positionFrames: 0, produceFps: sr / 1.6 };
    expect(waitBeforePlaySec({ ...base, playFps: sr * 0.5 })!).toBeLessThan(waitBeforePlaySec({ ...base, playFps: sr })!);
  });
  it('cannot tell without a measured speed, and never turns NaN into a confident 0', () => {
    expect(waitBeforePlaySec({ availableFrames: 0, totalFrames: T, positionFrames: 0, produceFps: null, playFps: sr })).toBeNull();
    expect(waitBeforePlaySec({ availableFrames: Number.NaN, totalFrames: T, positionFrames: 0, produceFps: sr, playFps: sr })).toBeNull();
    expect(waitBeforePlaySec({ availableFrames: 0, totalFrames: T, positionFrames: 0, produceFps: Number.NaN, playFps: sr })).toBeNull();
    expect(waitBeforePlaySec({ availableFrames: 0, totalFrames: T, positionFrames: 0, produceFps: sr, playFps: 0 })).toBeNull();
  });
});

describe('atFrontier', () => {
  it('is true within the margin of the frontier, never for a finished song', () => {
    expect(atFrontier(1000, 44_100, 441_000, 44_100)).toBe(false);
    expect(atFrontier(44_000, 44_100, 441_000, 44_100)).toBe(true);
    expect(atFrontier(441_000, 441_000, 441_000, 44_100)).toBe(false);
  });
});

describe('listening while it works', () => {
  const sr = 44_100;
  it('offers listening after 10 s, or the whole of a shorter song', () => {
    expect(canListen(9 * sr, 200 * sr, sr)).toBe(false);
    expect(canListen(10 * sr, 200 * sr, sr)).toBe(true);
    expect(canListen(5 * sr, 5 * sr, sr)).toBe(true);
    expect(canListen(0, 0, sr)).toBe(false);
    expect(canListen(Number.NaN, 200 * sr, sr)).toBe(false);
  });

  it('catch-up time: slower separation closes the gap, faster never does', () => {
    const base = { availableFrames: 60 * sr, totalFrames: 240 * sr, positionFrames: 0, playFps: sr };
    // Separation at RTF 1.6: p = q / 1.6. Gap 60 s closes at (q − p) = 0.375 q → 160 s.
    expect(catchUpSec({ ...base, produceFps: sr / 1.6 })).toBeCloseTo(160, 6);
    expect(catchUpSec({ ...base, produceFps: 2 * sr })).toBeNull();
    // Unknown speed: assume stopped, so the gap alone (60 s).
    expect(catchUpSec({ ...base, produceFps: null })).toBeCloseTo(60, 6);
    expect(catchUpSec({ ...base, availableFrames: 240 * sr, produceFps: null })).toBeNull();
  });

  it('status: waiting at the frontier, not a dropout', () => {
    const s = { availableFrames: 60 * sr, totalFrames: 240 * sr, produceFps: sr / 1.6, playFps: sr, sampleRate: sr };
    expect(liveListenStatus({ ...s, positionFrames: 60 * sr })).toEqual({ kind: 'waiting' });
    expect(liveListenStatus({ ...s, positionFrames: 0 }).kind).toBe('catches-up');
    expect(liveListenStatus({ ...s, positionFrames: 0, produceFps: 2 * sr })).toEqual({ kind: 'plays-through' });
    expect(liveListenStatus({ ...s, availableFrames: 240 * sr, positionFrames: 0 })).toEqual({ kind: 'complete' });
    // Enough head start for RTF 1.6 from 0: a ≥ T·(1 − 1/1.6) = 90 s.
    expect(liveListenStatus({ ...s, availableFrames: 90 * sr, positionFrames: 0 })).toEqual({ kind: 'plays-through' });
  });
});

describe('listen status copy', () => {
  it('names every state in plain words', () => {
    expect(liveListenLine({ kind: 'waiting' })).toBe('Waiting for the next part…');
    expect(liveListenLine({ kind: 'catches-up', inSec: 160.4 })).toBe('Catches up with the separation in about 2 min 40 s, then waits for each part.');
    expect(liveListenLine({ kind: 'catches-up', inSec: 0.2 })).toContain('about 1 s');
    expect(liveListenLine({ kind: 'plays-through' })).toBe('Plays to the end without stopping.');
  });
});
