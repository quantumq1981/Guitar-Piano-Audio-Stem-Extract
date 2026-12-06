import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  BEAT_GRID_VERSION,
  BeatAggregator,
  CLICK_SECONDS,
  ENDLESS_EPOCH_FRAMES,
  beatChunkInput,
  beatChunkStarts,
  beatsPerBar,
  clickTrack,
  deduplicatePeaks,
  epochFrames,
  logitPeaks,
  loopForBars,
  loopFramesOf,
  minimalPostprocess,
  parseBeatGrid,
  predictBeatLogits,
  renderClick,
  songFrameAt,
  songRunAt,
  tempoBpm,
  analyseBeats,
  barNumberAt,
  beatSummary,
  loopLabel,
  type BeatGrid,
} from '../src/dsp/beats.ts';
import { decimateBy2, logMelSpectrogram } from '../src/dsp/log-mel.ts';

const fx = JSON.parse(readFileSync(new URL('./fixtures/beats-fixture.json', import.meta.url), 'utf8')) as {
  beatLogits: number[];
  downbeatLogits: number[];
  beats: number[];
  downbeats: number[];
};

describe('minimalPostprocess vs upstream (licence-free 120 BPM fixture)', () => {
  it('reproduces upstream beat and downbeat times exactly', () => {
    const got = minimalPostprocess(Float32Array.from(fx.beatLogits), Float32Array.from(fx.downbeatLogits));
    expect(got.beats).toEqual(fx.beats);
    expect(got.downbeats).toEqual(fx.downbeats);
    expect(fx.beats.length).toBe(16);
  });
});

describe('peak picking', () => {
  it('keeps only window maxima above 0 and merges adjacent ties by their running mean', () => {
    const l = Float32Array.from([-1, 2, 2, -1, -1, -1, -1, -1, 5, 1, -3, -3, -3, 0.5]);
    expect(logitPeaks(l)).toEqual([1, 2, 8, 13]);
    expect(deduplicatePeaks([1, 2, 8, 13])).toEqual([1.5, 8, 13]);
    // A run of three: 4, 5, 6 -> 5 (upstream's incremental mean).
    expect(deduplicatePeaks([4, 5, 6])).toEqual([5]);
  });

  it('a window max at -1000 padding never counts', () => {
    expect(logitPeaks(new Float32Array(10).fill(-1000))).toEqual([]);
  });
});

describe('chunking (upstream split_piece / aggregate keep_first)', () => {
  it('starts at -border, hops 1488, and pulls the last chunk back to the end', () => {
    expect(beatChunkStarts(100)).toEqual([-6]);
    expect(beatChunkStarts(1488)).toEqual([-6]);
    expect(beatChunkStarts(3000)).toEqual([-6, 1482, 3000 - 1494]);
    expect(beatChunkStarts(0)).toEqual([]);
  });

  it('pads like upstream: short song is padded both sides, the last chunk is full length', () => {
    const spect = new Float32Array(100 * 128).fill(1);
    const a = beatChunkInput(spect, 100, -6);
    expect(a.frames).toBe(112);
    expect(a.data[0]).toBe(0);
    expect(a.data[6 * 128]).toBe(1);
    const big = new Float32Array(3000 * 128);
    expect(beatChunkInput(big, 3000, 1506).frames).toBe(1500);
  });

  it('every frame is covered once, by the earliest chunk', async () => {
    const frames = 4000;
    const spect = new Float32Array(frames * 128);
    for (let t = 0; t < frames; t++) spect[t * 128] = t; // carry the frame index through
    let chunk = 0;
    const agg = await predictBeatLogits(spect, frames, async (input, n) => {
      const out = new Float32Array(n * 2);
      for (let i = 0; i < n; i++) {
        out[i * 2] = input[i * 128]!; // echoes the frame index
        out[i * 2 + 1] = chunk;
      }
      chunk++;
      return out;
    });
    for (let t = 0; t < frames; t++) expect(agg.beat[t]).toBe(t);
    // Regular chunks tile without overlap; only the pulled-back last chunk
    // (start 2506, frames 2512..3999) overlaps chunk 1 (1488..2975): chunk 1 wins.
    expect(agg.downbeat[1487]).toBe(0);
    expect(agg.downbeat[1488]).toBe(1);
    expect(agg.downbeat[2600]).toBe(1);
    expect(agg.downbeat[2976]).toBe(2);
    expect(agg.downbeat[frames - 1]).toBe(2);
  });

  it('refuses logits shorter than the chunk', () => {
    expect(() => new BeatAggregator(10).add(0, new Float32Array(4), 10)).toThrow(RangeError);
  });
});

const grid = (beats: number[], downbeats: number[], durationSec = 60): BeatGrid => ({
  version: BEAT_GRID_VERSION,
  modelSha256: 'abc',
  durationSec,
  beats,
  downbeats,
});

describe('grid', () => {
  const b = Array.from({ length: 32 }, (_, i) => 0.5 + i * 0.5); // 120 BPM
  const d = b.filter((_, i) => i % 4 === 0);
  const g = grid(b, d);

  it('reads tempo and meter off the times', () => {
    expect(tempoBpm(g)).toBeCloseTo(120, 9);
    expect(beatsPerBar(g)).toBe(4);
    expect(tempoBpm(grid([1], []))).toBeNull();
    expect(beatsPerBar(grid(b, [0.5]))).toBeNull();
  });

  it('parses only a well-formed grid for the expected model', () => {
    expect(parseBeatGrid(JSON.parse(JSON.stringify(g)), 'abc')).toEqual(g);
    expect(parseBeatGrid({ ...g, modelSha256: 'other' }, 'abc')).toBeNull();
    expect(parseBeatGrid({ ...g, beats: [2, 1] }, 'abc')).toBeNull();
    expect(parseBeatGrid({ ...g, beats: [Number.NaN] }, 'abc')).toBeNull();
    expect(parseBeatGrid({ ...g, version: 2 }, 'abc')).toBeNull();
    expect(parseBeatGrid(null, 'abc')).toBeNull();
  });

  it('loops whole tracked bars from the bar under the playhead', () => {
    expect(loopForBars(g, 3.1, 2)).toEqual({ startSec: 2.5, endSec: 6.5 });
    // Before the first downbeat: starts at the first bar.
    expect(loopForBars(g, 0.1, 1)).toEqual({ startSec: 0.5, endSec: 2.5 });
    // Past the last downbeat: the last bar's length is repeated, clamped to the song.
    expect(loopForBars(grid(b, d, 16.8), 15, 4)).toEqual({ startSec: 14.5, endSec: 16.8 });
    expect(loopForBars(grid(b, [1]), 3, 2)).toBeNull();
  });
});

describe('loop mapping', () => {
  const loop = { start: 100, end: 150 };

  it('plays straight to the loop end, then wraps forever', () => {
    expect(songFrameAt(80, 10, loop)).toBe(90);
    expect(songFrameAt(80, 70, loop)).toBe(100);
    expect(songFrameAt(80, 70 + 50 * 7 + 3, loop)).toBe(103);
    expect(songFrameAt(200, 10, loop)).toBe(210); // epoch started past the loop
    expect(songFrameAt(80, 70, null)).toBe(150);
  });

  it('plans feeder reads that never cross the wrap', () => {
    expect(songRunAt(80, 0, loop, 8192)).toEqual({ songFrame: 80, frames: 70 });
    expect(songRunAt(80, 70, loop, 8192)).toEqual({ songFrame: 100, frames: 50 });
    expect(songRunAt(80, 75, loop, 10)).toEqual({ songFrame: 105, frames: 10 });
    expect(songRunAt(80, 0, null, 8192)).toEqual({ songFrame: 80, frames: 8192 });
  });

  it('a looping epoch never ends; others end with the song', () => {
    expect(epochFrames(80, 1000, loop)).toBe(ENDLESS_EPOCH_FRAMES);
    expect(epochFrames(200, 1000, loop)).toBe(800);
    expect(loopFramesOf({ startSec: 1, endSec: 1 }, 44_100, 1e6)).toBeNull();
    expect(loopFramesOf({ startSec: 1, endSec: 2 }, 100, 150)).toEqual({ start: 100, end: 150 });
  });
});

describe('click', () => {
  const sr = 8_000;
  const track = clickTrack({ beats: [0.5, 1, 1.5], downbeats: [0.5] }, sr);

  it('places clicks on the beat frames, accented on downbeats', () => {
    expect(Array.from(track.frames)).toEqual([4000, 8000, 12000]);
    expect(Array.from(track.accent)).toEqual([1, 0, 0]);
    const out = new Float32Array(16_000);
    renderClick(track, sr, 0, 16_000, out);
    expect(out[3999]).toBe(0);
    expect(Math.max(...out.subarray(4000, 4000 + CLICK_SECONDS * sr).map(Math.abs))).toBeGreaterThan(0.3);
    expect(out.subarray(4000 + CLICK_SECONDS * sr, 8000).every((v) => v === 0)).toBe(true);
  });

  it('is identical however the range is cut into blocks', () => {
    const whole = new Float32Array(14_000);
    renderClick(track, sr, 1_000, 14_000, whole);
    const parts = new Float32Array(14_000);
    for (let at = 0; at < 14_000; at += 77) renderClick(track, sr, 1_000 + at, Math.min(77, 14_000 - at), parts, at);
    expect(Array.from(parts)).toEqual(Array.from(whole));
  });
});

describe('analyseBeats', () => {
  const sr = 44_100;
  const source = (f: (i: number) => number, frames: number) => ({
    totalFrames: frames,
    sampleRate: sr,
    read(start: number, n: number, out: readonly Float32Array[]) {
      for (let i = 0; i < n; i++) {
        const v = start + i < frames ? f(start + i) : 0;
        out[0]![i] = v;
        out[1]![i] = v * 0.5;
      }
    },
  });

  it('feeds the model the log-mel of the decimated mono SUM of the stems, and returns a grid', async () => {
    const frames = 3 * sr + 17;
    const a = source((i) => Math.sin(i * 0.05), frames);
    const b = source((i) => (i % 22_050 < 200 ? 0.8 : 0), 2 * sr);
    const mix = new Float32Array(frames);
    for (let i = 0; i < frames; i++) mix[i] = 0.75 * (Math.sin(i * 0.05) + (i < 2 * sr && i % 22_050 < 200 ? 0.8 : 0));
    const want = logMelSpectrogram(decimateBy2(mix));
    let seen: Float32Array | null = null;
    const grid = await analyseBeats([a, b], async (input, n) => {
      seen ??= input;
      return new Float32Array(n * 2).fill(-5);
    }, 'sha');
    expect(seen).not.toBeNull();
    let err = 0;
    for (let i = 0; i < want.length; i++) err = Math.max(err, Math.abs(seen![6 * 128 + i]! - want[i]!));
    expect(err).toBeLessThan(1e-4);
    expect(grid).toMatchObject({ version: BEAT_GRID_VERSION, modelSha256: 'sha', beats: [], downbeats: [] });
    expect(grid.durationSec).toBeCloseTo(frames / sr, 9);
  });

  it('refuses anything but 44.1 kHz rather than resampling badly', async () => {
    await expect(analyseBeats([{ ...source(() => 0, 100), sampleRate: 48_000 }], async () => new Float32Array(0), 'x')).rejects.toThrow(RangeError);
    await expect(analyseBeats([], async () => new Float32Array(0), 'x')).rejects.toThrow(RangeError);
  });
});

describe('copy', () => {
  const b = Array.from({ length: 32 }, (_, i) => 0.5 + i * 0.5);
  const g = grid(b, b.filter((_, i) => i % 4 === 0));

  it('speaks in BPM, beats a bar and bar numbers', () => {
    expect(beatSummary(g)).toBe('120 BPM · 4 beats a bar');
    expect(beatSummary(grid([], []))).toBe('No steady beat found in this song.');
    expect(barNumberAt(g, 0.2)).toBeNull();
    expect(barNumberAt(g, 2.5)).toBe(2);
    expect(loopLabel(g, { startSec: 2.5, endSec: 6.5 })).toBe('Looping bars 2–3');
    expect(loopLabel(g, { startSec: 2.5, endSec: 4.5 })).toBe('Looping bar 2');
  });
});

describe('beatAnalysisThreads', () => {
  it('leaves one core free and caps at the model maximum', async () => {
    const { beatAnalysisThreads } = await import('../src/models/beat-model.ts');
    expect(beatAnalysisThreads({ crossOriginIsolated: true, hardwareConcurrency: 8 })).toBe(4);
    expect(beatAnalysisThreads({ crossOriginIsolated: true, hardwareConcurrency: 4 })).toBe(3);
    expect(beatAnalysisThreads({ crossOriginIsolated: true, hardwareConcurrency: 2 })).toBe(1);
    expect(beatAnalysisThreads({ crossOriginIsolated: true, hardwareConcurrency: 1 })).toBe(1);
  });
  it('is one thread without isolation or with a meaningless core count', async () => {
    const { beatAnalysisThreads } = await import('../src/models/beat-model.ts');
    expect(beatAnalysisThreads({ crossOriginIsolated: false, hardwareConcurrency: 16 })).toBe(1);
    expect(beatAnalysisThreads({ crossOriginIsolated: true })).toBe(1);
    expect(beatAnalysisThreads({ crossOriginIsolated: true, hardwareConcurrency: Number.NaN })).toBe(1);
    expect(beatAnalysisThreads({ crossOriginIsolated: true, hardwareConcurrency: 0 })).toBe(1);
  });
});

describe('waveformMarks', () => {
  const bars = (n: number, every: number, from = 0) => Array.from({ length: n }, (_, i) => from + i * every);
  const grid = (downbeats: number[]) => ({ beats: [], downbeats });

  it('draws every bar when they are far enough apart, at bin positions', async () => {
    const { waveformMarks } = await import('../src/dsp/beats.ts');
    // 10 bars of 2 s over 20 s and 160 bins: 16 bins apart (>= 8).
    const m = waveformMarks(grid(bars(10, 2)), 20, 160);
    expect(m.everyBars).toBe(1);
    expect(m.bars).toEqual(bars(10, 16));
    expect(m.loop).toBeNull();
  });

  it('thins dense bars to phrases (2, 4, 8 …), always starting on the first bar', async () => {
    const { waveformMarks } = await import('../src/dsp/beats.ts');
    // 120 bars of 2 s over 240 s and 160 bins: 1.33 bins apart -> every 8th (10.7 bins, >= 8).
    const m = waveformMarks(grid(bars(120, 2, 0.5)), 240, 160);
    expect(m.everyBars).toBe(8);
    expect(m.bars).toHaveLength(15);
    expect(m.bars[0]).toBeCloseTo((0.5 * 160) / 240, 9);
    for (let i = 1; i < m.bars.length; i++) expect(m.bars[i]! - m.bars[i - 1]!).toBeGreaterThanOrEqual(8);
    // An explicit, smaller spacing keeps more lines: every 4th at >= 4 bins.
    expect(waveformMarks(grid(bars(120, 2, 0.5)), 240, 160, null, 4).everyBars).toBe(4);
  });

  it('skips bars outside the song or non-finite, and survives degenerate input', async () => {
    const { waveformMarks } = await import('../src/dsp/beats.ts');
    expect(waveformMarks(grid([-1, 2, Number.NaN, 4, 25]), 20, 160).bars).toEqual([16, 32]);
    expect(waveformMarks(grid([1, 3]), 0, 160)).toEqual({ bars: [], everyBars: 1, loop: null });
    expect(waveformMarks(grid([1, 3]), 20, 0).bars).toEqual([]);
    expect(waveformMarks(grid([1]), 20, 160)).toEqual({ bars: [8], everyBars: 1, loop: null });
    expect(waveformMarks(grid([]), 20, 160).bars).toEqual([]);
  });

  it('places the loop and clamps it to the waveform', async () => {
    const { waveformMarks } = await import('../src/dsp/beats.ts');
    expect(waveformMarks(grid([]), 20, 160, { startSec: 2, endSec: 4 }).loop).toEqual({ x: 16, width: 16 });
    expect(waveformMarks(grid([]), 20, 160, { startSec: 18, endSec: 30 }).loop).toEqual({ x: 144, width: 16 });
    expect(waveformMarks(grid([]), 20, 160, { startSec: 25, endSec: 30 }).loop).toBeNull();
    expect(waveformMarks(grid([]), 20, 160, { startSec: 4, endSec: 4 }).loop).toBeNull();
  });
});

describe('countInFor', () => {
  const sr = 1_000; // 1 frame per ms keeps the arithmetic readable
  // 120 BPM, 4/4, beats from 1.0 s: downbeats at 1, 3, 5 …
  const beats = Array.from({ length: 40 }, (_, i) => 1 + i * 0.5);
  const grid = { beats, downbeats: beats.filter((_, i) => i % 4 === 0) };

  it('starting on a downbeat: one full bar, accent first, landing on the start', async () => {
    const { countInFor } = await import('../src/dsp/beats.ts');
    const c = countInFor(grid, 3_000, sr)!;
    expect(c.frames).toBe(2_000);
    expect([...c.track.frames]).toEqual([0, 500, 1_000, 1_500]);
    expect([...c.track.accent]).toEqual([1, 0, 0, 0]);
  });

  it('starting on beat 3: the count keeps the song bar lines, so the accent falls on its third click', async () => {
    const { countInFor } = await import('../src/dsp/beats.ts');
    // 4.0 s is beat 3 of the bar starting at 3.0 s; the count's clicks are song beats 2.0 2.5 3.0 3.5 -> 3.0 is a one.
    const c = countInFor(grid, 4_000, sr)!;
    expect(c.frames).toBe(2_000);
    expect([...c.track.accent]).toEqual([0, 0, 1, 0]);
  });

  it('starting between beats: the lead-in is shortened so the next beat lands on time', async () => {
    const { countInFor } = await import('../src/dsp/beats.ts');
    // Start 3.2 s; next beat 3.5 s (beat 2 of its bar). Lead = 2000 - 300 = 1700; the song's 3.5 s beat
    // is heard at epoch frame 1700 + 300 = 2000 = one beat after the last click (1500).
    const c = countInFor(grid, 3_200, sr)!;
    expect(c.frames).toBe(1_700);
    expect([...c.track.frames]).toEqual([0, 500, 1_000, 1_500]);
    expect([...c.track.accent]).toEqual([0, 0, 0, 1]);
  });

  it('from an intro far from the first beat: a plain bar ending at the start', async () => {
    const { countInFor } = await import('../src/dsp/beats.ts');
    const c = countInFor(grid, 0, sr)!; // first beat 1.0 s away, two beats
    expect(c.frames).toBe(2_000);
    expect([...c.track.accent]).toEqual([1, 0, 0, 0]);
  });

  it('uses the meter and the local tempo', async () => {
    const { countInFor } = await import('../src/dsp/beats.ts');
    // 3/4 at 0.6 s a beat for 12 beats, then 0.4 s a beat.
    const waltz = [...Array.from({ length: 12 }, (_, i) => i * 0.6), ...Array.from({ length: 12 }, (_, i) => 7.2 + i * 0.4)];
    const w = { beats: waltz, downbeats: waltz.filter((_, i) => i % 3 === 0) };
    const early = countInFor(w, 1_800, sr)!;
    expect(early.track.frames).toHaveLength(3);
    expect(early.frames).toBe(1_800);
    const late = countInFor(w, 8_400, sr)!;
    expect([...late.track.frames]).toEqual([0, 400, 800]);
  });

  it('is null without a usable tempo', async () => {
    const { countInFor } = await import('../src/dsp/beats.ts');
    expect(countInFor({ beats: [1], downbeats: [1] }, 0, sr)).toBeNull();
    expect(countInFor(grid, 30_000, sr)).toBeNull(); // past the last beat
    expect(countInFor({ beats: [0, 0.05, 0.1, 0.15], downbeats: [0] }, 0, sr)).toBeNull(); // 1200 BPM
    expect(countInFor({ beats: [0, 3, 6, 9], downbeats: [0] }, 0, sr)).toBeNull(); // 20 BPM
    expect(countInFor(grid, 0, 0)).toBeNull();
  });
});

describe('epochSongFrame / epochFramesWithLead', () => {
  it('holds the start through the count-in, then follows the song', async () => {
    const { epochSongFrame } = await import('../src/dsp/beats.ts');
    expect(epochSongFrame(1_000, 0, null, 500, 10_000)).toBe(1_000);
    expect(epochSongFrame(1_000, 499, null, 500, 10_000)).toBe(1_000);
    expect(epochSongFrame(1_000, 700, null, 500, 10_000)).toBe(1_200);
    expect(epochSongFrame(1_000, 99_999, null, 500, 10_000)).toBe(10_000);
    expect(epochSongFrame(1_000, 700, null, 0, 10_000)).toBe(1_700);
  });
  it('wraps a loop after the count-in', async () => {
    const { epochSongFrame } = await import('../src/dsp/beats.ts');
    const loop = { start: 1_000, end: 2_000 };
    expect(epochSongFrame(1_000, 500 + 1_000, loop, 500, 10_000)).toBe(1_000);
    expect(epochSongFrame(1_000, 500 + 1_250, loop, 500, 10_000)).toBe(1_250);
  });
  it('adds the lead to a finite epoch and leaves an endless one endless', async () => {
    const { epochFramesWithLead, ENDLESS_EPOCH_FRAMES } = await import('../src/dsp/beats.ts');
    expect(epochFramesWithLead(1_000, 10_000, null, 500)).toBe(9_500);
    expect(epochFramesWithLead(1_000, 10_000, { start: 1_000, end: 2_000 }, 500)).toBe(ENDLESS_EPOCH_FRAMES);
    expect(epochFramesWithLead(1_000, 10_000, null, -5)).toBe(9_000);
  });
});
