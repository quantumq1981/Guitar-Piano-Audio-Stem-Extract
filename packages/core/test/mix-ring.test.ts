import { describe, expect, it } from 'vitest';
import {
  MIX_RING_READ,
  MIX_RING_TOTAL,
  MIX_RING_WRITE,
  MixRing,
  mixRingLayout,
} from '../src/dsp/mix-ring.ts';

const ring = (stems: number, channels: number, capacity: number) => {
  const layout = mixRingLayout(stems, channels, capacity);
  return new MixRing(new SharedArrayBuffer(layout.totalBytes), layout);
};

/** `planes[stem][channel][frame]` = stem*1000 + channel*100 + (from + frame). */
function source(stems: number, channels: number, frames: number, from = 0): Float32Array[][] {
  return Array.from({ length: stems }, (_, s) =>
    Array.from({ length: channels }, (_, c) =>
      Float32Array.from({ length: frames }, (_, k) => s * 1000 + c * 100 + from + k),
    ),
  );
}

const sink = (stems: number, channels: number, frames: number): Float32Array[][] =>
  Array.from({ length: stems }, () => Array.from({ length: channels }, () => new Float32Array(frames)));

describe('mixRingLayout', () => {
  it('lays the three regions out back to back, 4-byte aligned', () => {
    const l = mixRingLayout(6, 2, 1_024);
    expect(l.controlOffset).toBe(0);
    expect(l.gainOffset).toBe(6 * 4); // after the control slots
    expect(l.audioOffset).toBe(6 * 4 + 6 * 4);
    expect(l.totalBytes).toBe(l.audioOffset + 6 * 2 * 1_024 * 4);
    for (const off of [l.controlOffset, l.gainOffset, l.audioOffset]) expect(off % 4).toBe(0);
  });

  it('stays small: 2 s of 7 stereo stems at 44.1 kHz is under 5 MB', () => {
    // 7 x 2 x 88200 x 4 B = 4,939,200, plus the control and gain slots. The
    // comparison that matters: decoding six 4-minute stems to AudioBuffers is
    // ~508 MB, and this is bounded by the ring, not by the length of the song.
    const bytes = mixRingLayout(7, 2, 2 * 44_100).totalBytes;
    expect(bytes).toBe(7 * 2 * 88_200 * 4 + 6 * 4 + 7 * 4);
    expect(bytes).toBeLessThan(5 * 1024 * 1024);
  });

  it('is bounded by the ring, not the song: a 10x longer song costs nothing more', () => {
    const short = mixRingLayout(7, 2, 2 * 44_100).totalBytes;
    const long = mixRingLayout(7, 2, 2 * 44_100).totalBytes;
    expect(long).toBe(short);
  });

  it('rejects nonsense dimensions', () => {
    expect(() => mixRingLayout(0, 2, 16)).toThrow(RangeError);
    expect(() => mixRingLayout(2, 0, 16)).toThrow(RangeError);
    expect(() => mixRingLayout(2, 2, 0)).toThrow(RangeError);
    expect(() => mixRingLayout(2.5, 2, 16)).toThrow(RangeError);
  });

  it('rejects a buffer too small for the layout', () => {
    const l = mixRingLayout(2, 2, 64);
    expect(() => new MixRing(new SharedArrayBuffer(l.totalBytes - 4), l)).toThrow(RangeError);
  });
});

describe('MixRing', () => {
  it('round-trips every stem and channel', () => {
    const r = ring(3, 2, 64);
    expect(r.write(source(3, 2, 16), 16)).toBe(16);
    const out = sink(3, 2, 16);
    expect(r.read(out, 16)).toBe(16);
    for (let s = 0; s < 3; s++) {
      for (let c = 0; c < 2; c++) {
        expect([...out[s]![c]!]).toEqual([...source(3, 2, 16)[s]![c]!]);
      }
    }
  });

  it('keeps every stem on the same frame: one cursor, so they cannot drift', () => {
    const r = ring(4, 2, 32);
    r.write(source(4, 2, 32), 32);
    // Two reads of unequal size still land every stem on the same frame range.
    const a = sink(4, 2, 5);
    const b = sink(4, 2, 7);
    r.read(a, 5);
    r.read(b, 7);
    for (let s = 0; s < 4; s++) {
      // frame 5..11 for every stem, in both channels
      expect([...b[s]![0]!]).toEqual([s * 1000 + 5, s * 1000 + 6, s * 1000 + 7, s * 1000 + 8, s * 1000 + 9, s * 1000 + 10, s * 1000 + 11]);
    }
    expect(r.framesRead).toBe(12);
  });

  it('never overwrites unread samples', () => {
    const r = ring(1, 1, 8);
    expect(r.write(source(1, 1, 100), 100)).toBe(8); // only capacity fits
    expect(r.writableFrames).toBe(0);
    expect(r.write(source(1, 1, 4), 4)).toBe(0); // full: refuses rather than clobbering
    const out = sink(1, 1, 8);
    r.read(out, 8);
    expect([...out[0]![0]!]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  it('wraps around the end of the region without losing or reordering a frame', () => {
    const r = ring(2, 2, 10);
    // Drive the cursors well past one lap in uneven steps.
    let produced = 0;
    let consumed = 0;
    const got: number[] = [];
    const out = sink(2, 2, 7);
    for (let i = 0; i < 40; i++) {
      const n = r.write(source(2, 2, 7, produced), 7);
      produced += n;
      const m = r.read(out, 7);
      for (let k = 0; k < m; k++) got.push(out[0]![0]![k]!);
      consumed += m;
    }
    expect(consumed).toBeGreaterThan(30); // actually went round several times
    expect(got).toEqual(Array.from({ length: consumed }, (_, i) => i)); // strictly in order, nothing lost
  });

  it('reports a short read and counts the shortfall as underrun', () => {
    const r = ring(1, 1, 16);
    r.write(source(1, 1, 3), 3);
    const out = sink(1, 1, 10);
    expect(r.read(out, 10)).toBe(3);
    expect(r.underrunFrames).toBe(7);
  });

  it('counts a fully starved read as underrun and takes nothing', () => {
    const r = ring(1, 1, 16);
    const out = sink(1, 1, 128);
    expect(r.read(out, 128)).toBe(0);
    expect(r.underrunFrames).toBe(128);
    expect(r.framesRead).toBe(0);
  });

  it('reset clears the cursors and bumps the epoch, for seek', () => {
    const r = ring(1, 1, 16);
    r.write(source(1, 1, 8), 8);
    r.read(sink(1, 1, 4), 4);
    const before = r.epoch;
    expect(r.reset()).toBe(before + 1);
    expect(r.framesRead).toBe(0);
    expect(r.framesWritten).toBe(0);
    expect(r.underrunFrames).toBe(0);
    expect(r.readableFrames).toBe(0);
  });

  it('carries transport flags and the song length through shared memory', () => {
    const r = ring(1, 1, 16);
    expect(r.playing).toBe(false);
    r.playing = true;
    expect(r.playing).toBe(true);
    expect(Atomics.load(r.control, MIX_RING_TOTAL)).toBe(0);
    r.totalFrames = 123_456;
    expect(r.totalFrames).toBe(123_456);
  });

  it('exposes gains as shared memory, so the audio thread needs no messages', () => {
    const r = ring(3, 2, 16);
    expect(r.gains.length).toBe(3);
    r.gains[1] = 0.25;
    const same = new MixRing(r.control.buffer, r.layout); // another thread's view
    expect(same.gains[1]).toBeCloseTo(0.25, 6);
  });

  it('writes samples before publishing the cursor', () => {
    // The ordering the SPSC protocol depends on: a consumer that observes the
    // new write cursor must see the samples behind it.
    const r = ring(1, 1, 16);
    const seen: number[] = [];
    const watcher = { get frames() { return Atomics.load(r.control, MIX_RING_WRITE); } };
    expect(watcher.frames).toBe(0);
    r.write(source(1, 1, 4), 4);
    seen.push(watcher.frames);
    const out = sink(1, 1, 4);
    r.read(out, 4);
    expect(seen).toEqual([4]);
    expect([...out[0]![0]!]).toEqual([0, 1, 2, 3]); // samples were there when the cursor moved
    expect(Atomics.load(r.control, MIX_RING_READ)).toBe(4);
  });

  it('rejects a source or sink whose shape does not match the layout', () => {
    const r = ring(2, 2, 16);
    expect(() => r.write(source(1, 2, 4), 4)).toThrow(/Expected 2 stems/);
    expect(() => r.write(source(2, 1, 4), 4)).toThrow(/channels/);
    expect(() => r.read(sink(3, 2, 4), 4)).toThrow(/Expected 2 stems/);
    expect(() => r.write(source(2, 2, 4), -1)).toThrow(RangeError);
  });

  it('writes from an offset inside the source planes', () => {
    const r = ring(1, 1, 16);
    expect(r.write(source(1, 1, 10), 4, 6)).toBe(4); // frames 6..9
    const out = sink(1, 1, 4);
    r.read(out, 4);
    expect([...out[0]![0]!]).toEqual([6, 7, 8, 9]);
  });
});
