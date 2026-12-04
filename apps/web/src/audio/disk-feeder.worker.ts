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
import { MixRing, mixRingLayout } from '@stemsplit/core';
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
}
export interface FeederSeek {
  readonly type: 'seek';
  readonly frame: number;
}
export interface FeederStop {
  readonly type: 'stop';
}
export type FeederCommand = FeederStart | FeederSeek | FeederStop;

export type FeederEvent =
  | { readonly type: 'ready'; readonly totalFrames: number; readonly sampleRate: number }
  | { readonly type: 'seeked'; readonly frame: number; readonly epoch: number }
  | { readonly type: 'error'; readonly message: string };

let ring: MixRing | null = null;
let sources: WavFileSource[] = [];
/** `staging[stem][channel]`, reused every pass so the loop allocates nothing. */
let staging: Float32Array[][] = [];
let cursor = 0;
let totalFrames = 0;
let stopped = false;
/** Bumped by every seek so an in-flight pass knows its reads are stale. */
let generation = 0;

const post = (event: FeederEvent) => self.postMessage(event);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function start(command: FeederStart): Promise<void> {
  const { buffer, files, channels, capacityFrames, startFrame } = command;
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

  ring = new MixRing(buffer, mixRingLayout(files.length, channels, capacityFrames));
  staging = Array.from({ length: files.length }, () =>
    Array.from({ length: channels }, () => new Float32Array(CHUNK_FRAMES)),
  );
  cursor = Math.max(0, Math.min(startFrame, totalFrames));
  // Frames THIS epoch will deliver, which is what the consumer stops at and
  // prerolls against: the read cursor restarts at zero on every reset, so the
  // song's own length would be wrong for any epoch that does not start at 0.
  // Written before `reset()`, whose epoch store publishes it.
  ring.totalFrames = totalFrames - cursor;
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
    if (space <= 0 || cursor >= totalFrames) {
      await sleep(IDLE_MS);
      continue;
    }

    const mine = generation;
    const frames = Math.min(CHUNK_FRAMES, space, totalFrames - cursor);
    const at = cursor;
    try {
      await Promise.all(sources.map((source, s) => source.read(at, frames, staging[s]!)));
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
    cursor += r.write(staging, frames);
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
    cursor = Math.max(0, Math.min(Math.trunc(command.frame), totalFrames));
    r.totalFrames = totalFrames - cursor;
    // Safe because the player stops the consumer before seeking.
    const epoch = r.reset();
    post({ type: 'seeked', frame: cursor, epoch });
    return;
  }
  stopped = true;
};
