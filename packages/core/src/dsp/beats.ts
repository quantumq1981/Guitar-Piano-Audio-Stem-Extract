/**
 * Beat grid: the pure half of beat tracking, looping and the click.
 *
 * Beat This! (Foscarin, Schlueter, Widmer, ISMIR 2024; MIT code and weights)
 * produces one beat logit and one downbeat logit per 20 ms frame. The graph is
 * the only part that needs a runtime; everything around it — how a song is cut
 * into 1500-frame chunks, how the chunks are put back together, and how logits
 * become beat times — is reproduced here from upstream's `split_predict_aggregate`
 * and `Postprocessor("minimal")`, and pinned to upstream's output on the
 * licence-free fixture (test/fixtures/beats-fixture.json).
 *
 * What is persisted is the beat TIMES, not one tempo: real music drifts, and a
 * click or a loop built from one BPM walks off the band within a few bars.
 * The click and the loop below are both driven by the times themselves.
 */
import type { FrameSource } from '../separation/engine.ts';
import { BEAT_SAMPLE_RATE, Decimator2, LOGMEL_FPS, LOGMEL_MELS, logMelFrames, logMelSpectrogram } from './log-mel.ts';

export const BEAT_CHUNK_FRAMES = 1_500;
export const BEAT_BORDER_FRAMES = 6;

// --- chunking, as upstream's split_piece(avoid_short_end=True) ----------------

/** Start frame of every chunk; may be negative (the first chunk is zero-padded on the left). */
export function beatChunkStarts(frames: number, chunk = BEAT_CHUNK_FRAMES, border = BEAT_BORDER_FRAMES): number[] {
  if (!(frames > 0)) return [];
  const hop = chunk - 2 * border;
  const starts: number[] = [];
  for (let s = -border; s < frames - border; s += hop) starts.push(s);
  // Never end on a short chunk: the last one is pulled back to end at the song's end.
  if (frames > hop) starts[starts.length - 1] = frames - (chunk - border);
  return starts;
}

/**
 * The model input for the chunk starting at `start`: `[frame * 128 + mel]`,
 * zero-padded on the left before the song starts and by up to `border` frames
 * on the right past its end, exactly as upstream's `zeropad`.
 */
export function beatChunkInput(
  spect: Float32Array,
  frames: number,
  start: number,
  chunk = BEAT_CHUNK_FRAMES,
  border = BEAT_BORDER_FRAMES,
): { readonly data: Float32Array; readonly frames: number } {
  const from = Math.max(start, 0);
  const to = Math.min(start + chunk, frames);
  const left = Math.max(0, -start);
  const right = Math.max(0, Math.min(border, start + chunk - frames));
  const length = left + (to - from) + right;
  const data = new Float32Array(length * LOGMEL_MELS);
  data.set(spect.subarray(from * LOGMEL_MELS, to * LOGMEL_MELS), left * LOGMEL_MELS);
  return { data, frames: length };
}

/**
 * Puts chunk predictions back together with upstream's `keep_first` rule: each
 * chunk's borders are dropped, and where two chunks overlap the EARLIER one
 * wins. Chunks must be added in start order; then "write only what is not yet
 * written" is exactly upstream's "write in reverse order, overwriting".
 */
export class BeatAggregator {
  readonly beat: Float32Array;
  readonly downbeat: Float32Array;
  readonly #written: Uint8Array;
  readonly #border: number;
  readonly frames: number;

  constructor(frames: number, border = BEAT_BORDER_FRAMES) {
    this.frames = frames;
    this.beat = new Float32Array(frames).fill(-1000);
    this.downbeat = new Float32Array(frames).fill(-1000);
    this.#written = new Uint8Array(frames);
    this.#border = border;
  }

  /** `logits` is the graph's output for that chunk, `[frame * 2 + (0 beat | 1 downbeat)]`. */
  add(start: number, logits: Float32Array, chunkFrames: number): void {
    if (logits.length < chunkFrames * 2) throw new RangeError(`logits hold ${logits.length / 2} frames, chunk has ${chunkFrames}`);
    for (let i = this.#border; i < chunkFrames - this.#border; i++) {
      const at = start + i;
      if (at < 0 || at >= this.frames || this.#written[at]) continue;
      this.beat[at] = logits[i * 2]!;
      this.downbeat[at] = logits[i * 2 + 1]!;
      this.#written[at] = 1;
    }
  }
}

/** Runs the whole chunk loop through an injected model call (onnxruntime in the app, a stub in tests). */
export async function predictBeatLogits(
  spect: Float32Array,
  frames: number,
  run: (input: Float32Array, frames: number) => Promise<Float32Array>,
  onChunk?: (done: number, total: number) => void,
): Promise<BeatAggregator> {
  const agg = new BeatAggregator(frames);
  const starts = beatChunkStarts(frames);
  for (let i = 0; i < starts.length; i++) {
    const input = beatChunkInput(spect, frames, starts[i]!);
    agg.add(starts[i]!, await run(input.data, input.frames), input.frames);
    onChunk?.(i + 1, starts.length);
  }
  return agg;
}

// --- minimal postprocessing ----------------------------------------------------

/** Frames that are the maximum of their ±3-frame window (±60 ms) and above 0.5 probability. */
export function logitPeaks(logits: Float32Array): number[] {
  const n = logits.length;
  const peaks: number[] = [];
  for (let t = 0; t < n; t++) {
    const v = logits[t]!;
    if (!(v > 0)) continue;
    let max = v;
    for (let k = Math.max(0, t - 3); k <= Math.min(n - 1, t + 3); k++) if (logits[k]! > max) max = logits[k]!;
    if (v === max) peaks.push(t);
  }
  return peaks;
}

/** Upstream `deduplicate_peaks(width=1)`: a run of adjacent peaks becomes their running mean. */
export function deduplicatePeaks(peaks: readonly number[], width = 1): number[] {
  const out: number[] = [];
  if (peaks.length === 0) return out;
  let p = peaks[0]!;
  let c = 1;
  for (let i = 1; i < peaks.length; i++) {
    const p2 = peaks[i]!;
    if (p2 - p <= c * width) {
      c += 1;
      p += (p2 - p) / c;
    } else {
      out.push(p);
      p = p2;
      c = 1;
    }
  }
  out.push(p);
  return out;
}

export interface BeatTimes {
  /** Seconds, ascending. */
  readonly beats: readonly number[];
  /** Seconds, ascending, each one also a beat (when there are at least two beats). */
  readonly downbeats: readonly number[];
}

/** Upstream `Postprocessor("minimal")`, bit for bit in float64. */
export function minimalPostprocess(beatLogits: Float32Array, downbeatLogits: Float32Array, fps = LOGMEL_FPS): BeatTimes {
  const beats = deduplicatePeaks(logitPeaks(beatLogits)).map((f) => f / fps);
  let downbeats = deduplicatePeaks(logitPeaks(downbeatLogits)).map((f) => f / fps);
  if (beats.length > 1) {
    downbeats = downbeats.map((d) => {
      // np.argmin: the first of equal distances wins.
      let best = 0;
      for (let i = 1; i < beats.length; i++) if (Math.abs(beats[i]! - d) < Math.abs(beats[best]! - d)) best = i;
      return beats[best]!;
    });
  }
  // np.unique: sorted, duplicates removed.
  downbeats = [...new Set(downbeats)].sort((a, b) => a - b);
  return { beats, downbeats };
}

// --- the persisted grid --------------------------------------------------------

export const BEAT_GRID_VERSION = 1;

export interface BeatGrid extends BeatTimes {
  readonly version: typeof BEAT_GRID_VERSION;
  /** sha256 of the beat model that produced it, so a different model never passes as this one. */
  readonly modelSha256: string;
  /** Song length in seconds the grid was computed for. */
  readonly durationSec: number;
}

function ascendingFinite(xs: unknown, max: number): xs is number[] {
  if (!Array.isArray(xs)) return false;
  let prev = -Infinity;
  for (const x of xs) {
    if (typeof x !== 'number' || !Number.isFinite(x) || x < 0 || x > max + 1 || x <= prev) return false;
    prev = x;
  }
  return true;
}

/** Validates a stored `beats.json`; anything malformed reads as no grid rather than a wrong one. */
export function parseBeatGrid(json: unknown, expectedModelSha256: string): BeatGrid | null {
  if (typeof json !== 'object' || json === null) return null;
  const o = json as Record<string, unknown>;
  if (o.version !== BEAT_GRID_VERSION || o.modelSha256 !== expectedModelSha256) return null;
  const duration = o.durationSec;
  if (typeof duration !== 'number' || !(duration > 0) || !Number.isFinite(duration)) return null;
  if (!ascendingFinite(o.beats, duration) || !ascendingFinite(o.downbeats, duration)) return null;
  return { version: BEAT_GRID_VERSION, modelSha256: expectedModelSha256, durationSec: duration, beats: o.beats, downbeats: o.downbeats };
}

function median(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/** Overall tempo for display: 60 / median inter-beat interval. Null with fewer than two beats. */
export function tempoBpm(grid: BeatTimes): number | null {
  if (grid.beats.length < 2) return null;
  const ibis: number[] = [];
  for (let i = 1; i < grid.beats.length; i++) ibis.push(grid.beats[i]! - grid.beats[i - 1]!);
  return 60 / median(ibis);
}

/** The most common number of beats between consecutive downbeats (the meter), or null. */
export function beatsPerBar(grid: BeatTimes): number | null {
  if (grid.downbeats.length < 2) return null;
  const counts = new Map<number, number>();
  let bi = 0;
  for (let d = 0; d + 1 < grid.downbeats.length; d++) {
    const a = grid.downbeats[d]!;
    const b = grid.downbeats[d + 1]!;
    while (bi < grid.beats.length && grid.beats[bi]! < a) bi++;
    let n = 0;
    for (let j = bi; j < grid.beats.length && grid.beats[j]! < b; j++) n++;
    if (n > 0) counts.set(n, (counts.get(n) ?? 0) + 1);
  }
  let best: number | null = null;
  let bestCount = 0;
  for (const [n, c] of counts) if (c > bestCount || (c === bestCount && best !== null && n < best)) [best, bestCount] = [n, c];
  return best;
}

/** Index of the last element <= x, or -1. */
function floorIndex(xs: readonly number[], x: number): number {
  let lo = 0;
  let hi = xs.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (xs[mid]! <= x) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

export interface LoopSeconds {
  readonly startSec: number;
  readonly endSec: number;
}

/**
 * `bars` bars starting at the bar that contains `atSec`, on the tracked
 * downbeats (so each bar is as long as the band played it). Past the last
 * tracked downbeat the final bar's length is repeated, clamped to the song.
 * Before the first downbeat the loop starts at the first downbeat. Null
 * without at least two downbeats: there is no bar to loop.
 */
export function loopForBars(grid: BeatGrid, atSec: number, bars: number): LoopSeconds | null {
  const d = grid.downbeats;
  if (d.length < 2 || !(bars >= 1)) return null;
  const n = Math.round(bars);
  const i = Math.max(0, floorIndex(d, atSec));
  const lastBar = d[d.length - 1]! - d[d.length - 2]!;
  const at = (k: number) => (k < d.length ? d[k]! : d[d.length - 1]! + (k - (d.length - 1)) * lastBar);
  const startSec = at(i);
  const endSec = Math.min(grid.durationSec, at(i + n));
  if (!(endSec - startSec > 0.05)) return null;
  return { startSec, endSec };
}

// --- loop playback: one epoch that wraps --------------------------------------

export interface LoopFrames {
  /** First frame of the loop. */
  readonly start: number;
  /** One past its last frame; end > start. */
  readonly end: number;
}

export function loopFramesOf(loop: LoopSeconds, sampleRate: number, totalFrames: number): LoopFrames | null {
  const start = Math.max(0, Math.min(totalFrames, Math.round(loop.startSec * sampleRate)));
  const end = Math.max(0, Math.min(totalFrames, Math.round(loop.endSec * sampleRate)));
  return end > start ? { start, end } : null;
}

/**
 * Whether an epoch that begins at `baseFrame` plays the loop. A start past the
 * loop's end plays on to the end of the song; the player moves the playhead
 * into the loop when one is set, so in practice that is only a seek past it.
 */
export function loopApplies(baseFrame: number, loop: LoopFrames | null): loop is LoopFrames {
  return loop !== null && baseFrame < loop.end;
}

/**
 * The song frame heard `epochFrame` frames into an epoch that began at
 * `baseFrame`. Without a loop that is base + epochFrame; with one, everything
 * past its end wraps back to its start, so the ring carries an endless stream
 * and the wrap is sample-accurate and gapless (no seek, no refill).
 */
export function songFrameAt(baseFrame: number, epochFrame: number, loop: LoopFrames | null): number {
  const pos = baseFrame + epochFrame;
  if (!loopApplies(baseFrame, loop) || pos < loop.end) return pos;
  return loop.start + ((pos - loop.end) % (loop.end - loop.start));
}

/**
 * The feeder's read plan: from epoch frame `epochFrame`, which song frame to
 * read and how many frames can be read before the loop wraps (at most `max`).
 */
export function songRunAt(baseFrame: number, epochFrame: number, loop: LoopFrames | null, max: number): { readonly songFrame: number; readonly frames: number } {
  const songFrame = songFrameAt(baseFrame, epochFrame, loop);
  if (!loopApplies(baseFrame, loop)) return { songFrame, frames: max };
  return { songFrame, frames: Math.max(0, Math.min(max, loop.end - songFrame)) };
}

/** Frames an epoch delivers: the rest of the song, or "for ever" (int32 max, 13.5 h at 44.1 kHz) when it loops. */
export const ENDLESS_EPOCH_FRAMES = 0x7fff_ffff;

export function epochFrames(baseFrame: number, totalFrames: number, loop: LoopFrames | null): number {
  return loopApplies(baseFrame, loop) ? ENDLESS_EPOCH_FRAMES : Math.max(0, totalFrames - baseFrame);
}

// --- the click ------------------------------------------------------------------

export interface ClickTrack {
  /** Sample frame of each click, ascending. */
  readonly frames: Float64Array;
  /** 1 on a downbeat. */
  readonly accent: Uint8Array;
}

export function clickTrack(grid: BeatTimes, sampleRate: number): ClickTrack {
  const frames = new Float64Array(grid.beats.length);
  const accent = new Uint8Array(grid.beats.length);
  const down = new Set(grid.downbeats);
  grid.beats.forEach((b, i) => {
    frames[i] = Math.round(b * sampleRate);
    accent[i] = down.has(b) ? 1 : 0;
  });
  return { frames, accent };
}

/** Click shape: a 25 ms decaying sine, higher on the downbeat. Peak 0.5 so it sits under a fader. */
export const CLICK_SECONDS = 0.025;
export const CLICK_HZ = 1_000;
export const CLICK_ACCENT_HZ = 1_600;
export const CLICK_PEAK = 0.5;

/**
 * Writes the click for song frames [startFrame, startFrame + frames) into
 * `out` (overwrites; silence between clicks). Allocation-free, and identical
 * however the range is split into blocks, so the feeder can render it a block
 * at a time alongside the stems.
 */
export function renderClick(track: ClickTrack, sampleRate: number, startFrame: number, frames: number, out: Float32Array, outOffset = 0): void {
  out.fill(0, outOffset, outOffset + frames);
  const len = Math.round(CLICK_SECONDS * sampleRate);
  const end = startFrame + frames;
  // First click whose tail can still reach the block.
  let lo = 0;
  let hi = track.frames.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (track.frames[mid]! + len <= startFrame) lo = mid + 1;
    else hi = mid;
  }
  for (let i = lo; i < track.frames.length && track.frames[i]! < end; i++) {
    const at = track.frames[i]!;
    const w = (2 * Math.PI * (track.accent[i] ? CLICK_ACCENT_HZ : CLICK_HZ)) / sampleRate;
    const from = Math.max(startFrame, at);
    const to = Math.min(end, at + len);
    for (let f = from; f < to; f++) {
      const n = f - at;
      // Exponential decay to ~-60 dB at the end of the click.
      out[outOffset + f - startFrame]! += CLICK_PEAK * Math.exp((-6.9 * n) / len) * Math.sin(w * n);
    }
  }
}

// --- the count-in ------------------------------------------------------------------

/**
 * A count-in: `frames` of lead-in the feeder writes at the head of an epoch,
 * before the song's first frame, holding only clicks (`track`, frame offsets
 * within the lead-in). Being in the ring with the song, it is sample-locked to
 * it, and being on the unpitched bus it follows a tempo change like the song.
 */
export interface CountIn {
  readonly frames: number;
  readonly track: ClickTrack;
}

/** Slowest and fastest beat a count-in will use: outside 30-300 BPM the grid is not a tempo. */
const COUNT_IN_MIN_PERIOD_SEC = 0.2;
const COUNT_IN_MAX_PERIOD_SEC = 2;

/**
 * One bar of clicks before playback from `startFrame`, at the local tempo
 * (median of up to four beat intervals from the first beat at or after the
 * start) and the song's meter (`beatsPerBar`, else 4).
 *
 * Phase-aligned when the first beat is within one beat of the start: the count's
 * last click is one beat before that beat, so the count runs straight into the
 * song, and accents fall where the song's bar lines are (the "one" is high even
 * when playback starts mid-bar). When the start is further from a beat (an
 * intro, a gap), it is a plain bar ending at the start, accent first.
 *
 * Null without a usable tempo: fewer than two beats, past the last beat, or a
 * beat interval outside 30-300 BPM.
 */
export function countInFor(grid: BeatTimes, startFrame: number, sampleRate: number): CountIn | null {
  if (!(sampleRate > 0) || !Number.isFinite(startFrame)) return null;
  const beatFrames = grid.beats.filter(Number.isFinite).map((b) => Math.round(b * sampleRate));
  const first = beatFrames.findIndex((f) => f >= startFrame);
  if (first < 0 || beatFrames.length < 2) return null;
  const from = Math.max(0, Math.min(first, beatFrames.length - 5));
  const intervals: number[] = [];
  for (let i = from + 1; i < Math.min(beatFrames.length, from + 5); i++) intervals.push(beatFrames[i]! - beatFrames[i - 1]!);
  const period = Math.round(median(intervals));
  if (!(period >= COUNT_IN_MIN_PERIOD_SEC * sampleRate && period <= COUNT_IN_MAX_PERIOD_SEC * sampleRate)) return null;
  const metre = beatsPerBar(grid);
  const beatsInBar = metre !== null && metre >= 1 && metre <= 12 ? metre : 4;

  const gap = beatFrames[first]! - startFrame;
  if (gap >= period) {
    const frames = new Float64Array(beatsInBar);
    const accent = new Uint8Array(beatsInBar);
    for (let j = 0; j < beatsInBar; j++) frames[j] = j * period;
    accent[0] = 1;
    return { frames: beatsInBar * period, track: { frames, accent } };
  }

  // Where the first beat sits in its bar: beats since the last downbeat at or before it.
  const downFrames = grid.downbeats.filter(Number.isFinite).map((d) => Math.round(d * sampleRate));
  const b0 = beatFrames[first]!;
  const lastDown = downFrames.filter((d) => d <= b0).at(-1);
  let inBar: number;
  if (lastDown !== undefined) inBar = beatFrames.filter((b) => b >= lastDown && b < b0).length % beatsInBar;
  else {
    const nextDown = downFrames.find((d) => d > b0);
    const until = nextDown === undefined ? 0 : beatFrames.filter((b) => b >= b0 && b < nextDown).length;
    inBar = (((beatsInBar - until) % beatsInBar) + beatsInBar) % beatsInBar;
  }
  const lead = beatsInBar * period - gap;
  const frames = new Float64Array(beatsInBar);
  const accent = new Uint8Array(beatsInBar);
  for (let j = beatsInBar; j >= 1; j--) {
    const k = beatsInBar - j;
    frames[k] = k * period; // = lead + (b0 - j*period - start)
    accent[k] = (((inBar - j) % beatsInBar) + beatsInBar) % beatsInBar === 0 ? 1 : 0;
  }
  return { frames: lead, track: { frames, accent } };
}

/**
 * The song frame being heard `heard` frames into an epoch that began at
 * `baseFrame` with `lead` frames of count-in: the start frame throughout the
 * count-in, then the song (wrapping in a loop, stopping at the song's end).
 */
export function epochSongFrame(baseFrame: number, heard: number, loop: LoopFrames | null, lead: number, totalFrames: number): number {
  const into = Math.max(0, heard - Math.max(0, lead));
  if (loopApplies(baseFrame, loop)) return songFrameAt(baseFrame, into, loop);
  return Math.min(totalFrames, baseFrame + into);
}

/** Frames an epoch with `lead` frames of count-in delivers (endless when it loops). */
export function epochFramesWithLead(baseFrame: number, totalFrames: number, loop: LoopFrames | null, lead: number): number {
  const song = epochFrames(baseFrame, totalFrames, loop);
  return song === ENDLESS_EPOCH_FRAMES ? song : Math.min(ENDLESS_EPOCH_FRAMES, song + Math.max(0, lead));
}

// --- the whole analysis, from stored stems ---------------------------------------

/** Frames read from every source per block: ~0.74 s at 44.1 kHz. */
const ANALYSIS_BLOCK = 32_768;

export interface BeatAnalysisProgress {
  readonly phase: 'reading' | 'tracking';
  /** 0..1 within the phase. */
  readonly fraction: number;
}

/**
 * Beat times of the song the stems add up to. The stems sum to the mixture
 * (the separation's own identity), so the stored stems are enough: the song
 * itself is not kept after a disk run. Channels are averaged to mono, as
 * upstream does, and decimated 2:1 a block at a time, so memory is the 22 kHz
 * mono copy (~21 MB for 4 minutes) plus the spectrogram, never the stereo stems.
 *
 * Only 44.1 kHz input is supported: that is the separation model's rate, and
 * the 2:1 decimator is the only resampler here.
 */
export async function analyseBeats(
  sources: readonly FrameSource[],
  run: (input: Float32Array, frames: number) => Promise<Float32Array>,
  modelSha256: string,
  onProgress?: (p: BeatAnalysisProgress) => void,
): Promise<BeatGrid> {
  if (sources.length === 0) throw new RangeError('No stems to analyse');
  const rate = sources[0]!.sampleRate;
  if (rate !== 2 * BEAT_SAMPLE_RATE || sources.some((s) => s.sampleRate !== rate)) {
    throw new RangeError(`Beat tracking needs ${2 * BEAT_SAMPLE_RATE} Hz stems, got ${sources.map((s) => s.sampleRate).join(', ')} Hz`);
  }
  const total = sources.reduce((max, s) => Math.max(max, s.totalFrames), 0);
  if (total === 0) throw new RangeError('The stems hold no audio');

  const stereo = [new Float32Array(ANALYSIS_BLOCK), new Float32Array(ANALYSIS_BLOCK)];
  const mono = new Float32Array(ANALYSIS_BLOCK);
  const x22 = new Float32Array(Math.ceil(total / 2));
  const decimator = new Decimator2();
  let made = 0;
  for (let at = 0; at < total; at += ANALYSIS_BLOCK) {
    const n = Math.min(ANALYSIS_BLOCK, total - at);
    mono.fill(0, 0, n);
    for (const s of sources) {
      await s.read(at, n, stereo);
      for (let i = 0; i < n; i++) mono[i]! += 0.5 * (stereo[0]![i]! + stereo[1]![i]!);
    }
    made += decimator.push(mono.subarray(0, n), x22, made);
    onProgress?.({ phase: 'reading', fraction: (at + n) / total });
  }
  made += decimator.finish(x22, made);

  const frames = logMelFrames(made);
  const spect = logMelSpectrogram(x22.subarray(0, made));
  const agg = await predictBeatLogits(spect, frames, run, (done, of) => onProgress?.({ phase: 'tracking', fraction: done / of }));
  const times = minimalPostprocess(agg.beat, agg.downbeat);
  return { version: BEAT_GRID_VERSION, modelSha256, durationSec: total / rate, beats: times.beats, downbeats: times.downbeats };
}

// --- plain-language copy ----------------------------------------------------------

/** 1-based bar number at `sec` (bar 1 starts at the first tracked downbeat), or null before it / without downbeats. */
export function barNumberAt(grid: BeatTimes, sec: number): number | null {
  const i = floorIndex(grid.downbeats, sec);
  return i < 0 ? null : i + 1;
}

/** "92 BPM · 4 beats a bar", or what can be said with less. */
export function beatSummary(grid: BeatTimes): string {
  const bpm = tempoBpm(grid);
  if (bpm === null) return 'No steady beat found in this song.';
  const meter = beatsPerBar(grid);
  return `${Math.round(bpm)} BPM${meter ? ` · ${meter} beats a bar` : ''}`;
}

/** "Looping bars 12–13" for a loop that starts at a downbeat. */
export function loopLabel(grid: BeatTimes, loop: LoopSeconds): string {
  const first = barNumberAt(grid, loop.startSec + 1e-6);
  const last = barNumberAt(grid, loop.endSec - 1e-6);
  if (first === null || last === null) return 'Looping';
  return first === last ? `Looping bar ${first}` : `Looping bars ${first}–${last}`;
}

// --- Marks on a waveform -----------------------------------------------------------

/** Where bar lines and the loop sit on a waveform of `bins` columns spanning `durationSec`. */
export interface WaveformMarks {
  /** x positions in bin units (0 … bins), one per marked bar line. */
  readonly bars: readonly number[];
  /** Every how many bars a line is drawn: 1, 2, 4, 8 … (phrases when bars are too dense to tell apart). */
  readonly everyBars: number;
  /** The loop's span in bin units, clamped to the waveform; null without a loop or when it is off the waveform. */
  readonly loop: { readonly x: number; readonly width: number } | null;
}

/**
 * Bar lines for a waveform: every bar when they are at least `minSpacingBins`
 * apart on average, else every 2nd, 4th, 8th … bar (counting from bar 1, so a
 * line always opens a phrase). The default, 8 of the 160 bins the app draws, is
 * ~7 px on the narrowest phone row (~140 px): denser lines read as a texture,
 * not as bars (checked by screenshot, scripts/e2e/waveform-marks.mjs). Upbeat/pickup beats before the first downbeat
 * get no line. Non-finite or out-of-range times are skipped, never drawn at
 * an edge.
 */
export function waveformMarks(
  grid: BeatTimes,
  durationSec: number,
  bins: number,
  loop: LoopSeconds | null = null,
  minSpacingBins = 8,
): WaveformMarks {
  if (!(durationSec > 0) || !(bins > 0) || !Number.isFinite(durationSec)) return { bars: [], everyBars: 1, loop: null };
  const scale = bins / durationSec;
  const inside = grid.downbeats.filter((t) => Number.isFinite(t) && t >= 0 && t < durationSec);
  let everyBars = 1;
  if (inside.length >= 2) {
    const spacing = ((inside.at(-1)! - inside[0]!) / (inside.length - 1)) * scale;
    while (spacing * everyBars < minSpacingBins && everyBars < inside.length) everyBars *= 2;
  }
  const bars = inside.filter((_, i) => i % everyBars === 0).map((t) => t * scale);
  let span: WaveformMarks['loop'] = null;
  if (loop && Number.isFinite(loop.startSec) && Number.isFinite(loop.endSec) && loop.endSec > loop.startSec) {
    const x0 = Math.max(0, loop.startSec * scale);
    const x1 = Math.min(bins, loop.endSec * scale);
    if (x1 > x0) span = { x: x0, width: x1 - x0 };
  }
  return { bars, everyBars, loop: span };
}
