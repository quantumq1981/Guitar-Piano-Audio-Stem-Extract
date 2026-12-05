/**
 * The disk half of the from-disk mixer: keeps the shared ring topped up by
 * reading blocks out of the stems stored in OPFS.
 *
 * Runs in a worker because the reads are async and must not compete with the UI
 * thread, and must never run on the audio thread. It writes frame N of every
 * stem before publishing the write cursor, which is what makes the stems
 * sample-locked by construction.
 *
 * It polls rather than waiting on the read cursor: with a 2-second ring and a
 * 20 ms poll there are two orders of magnitude of headroom, and polling avoids
 * `Atomics.wait` (forbidden on the main thread and pointless here) and the
 * subtleties of `waitAsync` for no measurable gain.
 *
 * `wavFileSource` reads through blob slices, not sync access handles, so none
 * of the OPFS locking rules apply here: terminating this worker cannot leave a
 * file locked.
 */
import type { BeatTimes, ClickTrack, CountIn, LoopFrames } from '@stemsplit/core';
import { MixRing, clickTrack, epochFramesWithLead, mixRingLayout, renderClick, songRunAt } from '@stemsplit/core';
import { type WavFileSource, wavFileSource } from '../platform/wav-source.ts';

/** Frames read from each stem per pass. 8192 frames is ~186 ms at 44.1 kHz. */
const CHUNK_FRAMES = 8_192;
/** How long to idle when the ring is full or the song is finished. */
const IDLE_MS = 20;

export interface FeederStart {
  readonly type: 'start';
  readonly buffer: SharedArrayBuffer;
  readonly files: readonly Blob[];
  readonly channels: number;
  readonly capacityFrames: number;
  readonly startFrame: number;
  /**
   * When true the ring has one lane more than there are files: the click,
   * rendered here from the beat times (silent until a grid arrives).
   */
  readonly clickLane: boolean;
}
export interface FeederSeek {
  readonly type: 'seek';
  readonly frame: number;
  /** The loop this epoch plays, or null. Only applies when `frame` is before its end. */
  readonly loop: LoopFrames | null;
  /** A count-in written ahead of `frame` in this epoch (core `countInFor`), or null. */
  readonly countIn: CountIn | null;
}
/** The beat times for the click lane; null silences it. */
export interface FeederGrid {
  readonly type: 'grid';
  readonly grid: BeatTimes | null;
  /**
   * Whether the song's own beats click. False keeps the lane for a count-in
   * only: the lane's gain is up for the count-in, so the song part must be
   * written as silence rather than relying on the gain.
   */
  readonly songClick: boolean;
}
export interface FeederStop {
  readonly type: 'stop';
}
export type FeederCommand = FeederStart | FeederSeek | FeederGrid | FeederStop;

export type FeederEvent =
  | { readonly type: 'ready'; readonly totalFrames: number; readonly sampleRate: number }
  | { readonly type: 'seeked'; readonly frame: number; readonly epoch: number }
  | { readonly type: 'error'; readonly message: string };

let ring: MixRing | null = null;
let sources: WavFileSource[] = [];
/** `staging[stem][channel]`, reused every pass so the loop allocates nothing. */
let staging: Float32Array[][] = [];
/** Song frame this epoch started at. */
let baseFrame = 0;
/** Frames written to the ring this epoch (the song frame follows from `songRunAt`). */
let epochCursor = 0;
let loop: LoopFrames | null = null;
/** This epoch's count-in, written before the song; null for none. */
let countIn: CountIn | null = null;
let totalFrames = 0;
let sampleRate = 0;
let clickLane = -1;
let click: ClickTrack | null = null;
let songClick = false;
let stopped = false;
/** Bumped by every seek so an in-flight pass knows its reads are stale. */
let generation = 0;

const post = (event: FeederEvent) => self.postMessage(event);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(command: FeederStart): Promise<void> {
  const { buffer, files, channels, capacityFrames, startFrame } = command;
  const lanes = files.length + (command.clickLane ? 1 : 0);
  clickLane = command.clickLane ? files.length : -1;
  if (files.length === 0) throw new Error('No stems to play');

  sources = await Promise.all(files.map((file) => wavFileSource(file)));
  const rate = sources[0]!.sampleRate;
  // Stems from one run always share a rate; a mismatch would play one stem at
  // the wrong speed, so it is refused rather than silently resampled.
  const odd = sources.findIndex((s) => s.sampleRate !== rate);
  if (odd >= 0) throw new Error(`Stem ${odd} is ${sources[odd]!.sampleRate} Hz, expected ${rate} Hz`);

  // A short stem pads with silence (wavFileSource does that), so the longest
  // stem sets the length of the song.
  totalFrames = sources.reduce((max, s) => Math.max(max, s.totalFrames), 0);
  sampleRate = rate;

  ring = new MixRing(buffer, mixRingLayout(lanes, channels, capacityFrames));
  staging = Array.from({ length: lanes }, () =>
    Array.from({ length: channels }, () => new Float32Array(CHUNK_FRAMES)),
  );
  baseFrame = Math.max(0, Math.min(startFrame, totalFrames));
  epochCursor = 0;
  loop = null;
  countIn = null;
  // Frames THIS epoch will deliver, which is what the consumer stops at and
  // prerolls against: the read cursor restarts at zero on every reset, so the
  // song's own length would be wrong for any epoch that does not start at 0.
  // Written before `reset()`, whose epoch store publishes it.
  ring.totalFrames = epochFramesWithLead(baseFrame, totalFrames, loop, 0);
  ring.reset();

  post({ type: 'ready', totalFrames, sampleRate: rate });
  void pump();
}

/**
 * Fills the ring until stopped. One pass reads the same frame range from every
 * stem, then publishes it as a unit.
 */
async function pump(): Promise<void> {
  while (!stopped) {
    const r = ring;
    if (!r) return;

    const space = r.writableFrames;
    const lead = countIn?.frames ?? 0;
    const mine = generation;

    // The count-in: clicks only, the stems silent. Its blocks never cross into
    // the song, so every block is either all count-in or all song.
    if (epochCursor < lead) {
      const frames = Math.min(CHUNK_FRAMES, space, lead - epochCursor);
      if (frames <= 0) {
        await sleep(IDLE_MS);
        continue;
      }
      for (let s = 0; s < staging.length; s++) for (const ch of staging[s]!) ch.fill(0, 0, frames);
      if (clickLane >= 0) {
        const lane = staging[clickLane]!;
        renderClick(countIn!.track, sampleRate, epochCursor, frames, lane[0]!);
        for (let c = 1; c < lane.length; c++) lane[c]!.set(lane[0]!.subarray(0, frames));
      }
      epochCursor += r.write(staging, frames);
      continue;
    }

    // A loop never ends; otherwise the epoch ends with the song. Reads never
    // cross the loop's wrap, so each block is one contiguous run of the song.
    const plan = songRunAt(baseFrame, epochCursor - lead, loop, Math.min(CHUNK_FRAMES, space));
    const frames = Math.min(plan.frames, totalFrames - plan.songFrame);
    if (space <= 0 || frames <= 0) {
      await sleep(IDLE_MS);
      continue;
    }

    const at = plan.songFrame;
    try {
      await Promise.all(sources.map((source, s) => source.read(at, frames, staging[s]!)));
      if (clickLane >= 0) {
        const lane = staging[clickLane]!;
        if (click && songClick) renderClick(click, sampleRate, at, frames, lane[0]!);
        else lane[0]!.fill(0, 0, frames);
        for (let c = 1; c < lane.length; c++) lane[c]!.set(lane[0]!.subarray(0, frames));
      }
    } catch (error) {
      post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
      return;
    }
    // A seek while those reads were in flight makes this block the wrong audio;
    // drop it rather than publish samples from the old position.
    if (stopped) return;
    if (mine !== generation) continue;

    // Takes everything unless the consumer shrank the space, which it cannot:
    // reading only ever frees space. A partial write is still handled, by
    // leaving the cursor where the ring actually got to.
    epochCursor += r.write(staging, frames);
  }
}

self.onmessage = (event: MessageEvent<FeederCommand>) => {
  const command = event.data;
  if (command.type === 'start') {
    start(command).catch((error: unknown) => {
      post({ type: 'error', message: error instanceof Error ? error.message : String(error) });
    });
    return;
  }
  if (command.type === 'seek') {
    const r = ring;
    if (!r) return;
    generation++;
    baseFrame = Math.max(0, Math.min(Math.trunc(command.frame), totalFrames));
    epochCursor = 0;
    loop = command.loop;
    countIn = command.countIn;
    r.totalFrames = epochFramesWithLead(baseFrame, totalFrames, loop, countIn?.frames ?? 0);
    // Safe because the player stops the consumer before seeking.
    const epoch = r.reset();
    post({ type: 'seeked', frame: baseFrame, epoch });
    return;
  }
  if (command.type === 'grid') {
    // Takes effect from the next block: what is already in the ring (at most
    // 2 s) plays without the new clicks. Turning the click on is normally done
    // once per song, so a refill seek is not worth the gap it would cost.
    click = command.grid && sampleRate > 0 ? clickTrack(command.grid, sampleRate) : null;
    songClick = command.songClick;
    return;
  }
  stopped = true;
};
