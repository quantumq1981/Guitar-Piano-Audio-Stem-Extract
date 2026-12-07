/**
 * Plays several stems straight off disk, sample-locked on one clock, with live
 * faders, solo and mute.
 *
 * Why it exists: `StemPlayer` decodes every stem into an AudioBuffer, which is
 * ~508 MB [E] for six 4-minute stereo stems and therefore cannot run on a phone
 * whose inference heap already measures 616 MiB. This streams the same stems
 * through a 2-second shared ring (4.9 MB for seven stems) and mixes them on the
 * audio thread, so cost is set by the ring and not by the length of the song.
 *
 * The interface deliberately mirrors `StemPlayer` — duration, position, playing,
 * play, pause, seek, applyMix, close — so a component can hold either one.
 *
 * Unavailable in three cases, each reported rather than worked around:
 *   - no SharedArrayBuffer (the page is not cross-origin isolated),
 *   - the device will not give an AudioContext at the stems' sample rate,
 *   - the stems disagree about their sample rate.
 * The last two matter because an AudioWorklet does NOT resample: playing a
 * 44.1 kHz stem through a 48 kHz context would run it 8.8% fast and sharp.
 * Callers fall back to the one-stem-at-a-time path instead.
 */
import type { BeatTimes, CountIn, LoopFrames, LoopSeconds, StemName, StretchSettings } from '@stemsplit/core';
import {
  MixRing,
  STRETCH_PARAMS_BYTES,
  STRETCH_STATUS_FAILED,
  STRETCH_STATUS_READY,
  StretchParams,
  UNITY_STRETCH,
  countInFor,
  epochSongFrame,
  loopApplies,
  loopFramesOf,
  mixRingLayout,
  normaliseStretch,
  stretchBusOf,
  stretchEngaged,
} from '@stemsplit/core';
import mixerWorkletUrl from './mixer.worklet.ts?worker&url';
import type { FeederCommand, FeederEvent, FeederLive } from './disk-feeder.worker.ts';
import type { StemChannelState } from './mix-logic.ts';
import { resolveGains } from './mix-logic.ts';
import { type WavFileSource, WavSourceError, liveWavSource, wavFileSource } from '../platform/wav-source.ts';

/** Seconds of audio held in the ring: the margin against a slow disk read. */
const RING_SECONDS = 2;
/**
 * Audio the ring must hold before the audio thread takes its first frames of an
 * epoch. It is not the dropout margin — the 2-second ring is that — only a
 * guard against consuming a ring the feeder has not reached yet, which would be
 * counted and shown as a dropout. One feeder chunk is ~186 ms, so the first
 * block always clears this, and 50 ms of delay on a play or a seek is below
 * what anyone notices.
 */
const PREROLL_SECONDS = 0.05;
const CHANNELS = 2;
/**
 * How long `play()` waits for the audio hardware before returning anyway.
 *
 * `resume()` does NOT reject when the browser will not let the page start
 * audio: the spec appends its promise to the context's pending resume promises
 * and leaves it unsettled until playback becomes allowed, which may be never.
 * Awaiting that unbounded hangs the caller and whatever cleanup the caller
 * owns. Callers read `context.state` afterwards to see what happened.
 */
const RESUME_TIMEOUT_MS = 2_000;

export type DiskMixerBlocker = 'no-shared-memory' | 'no-worklet' | 'no-stems' | 'mixed-rates' | 'context-rate' | 'unreadable';

/** Thrown when this path cannot be used; `reason` says which fallback applies. */
export class DiskMixerUnavailable extends Error {
  readonly reason: DiskMixerBlocker;
  constructor(reason: DiskMixerBlocker, message: string) {
    super(message);
    this.name = 'DiskMixerUnavailable';
    this.reason = reason;
  }
}

export interface DiskStemSource {
  readonly stem: StemName;
  readonly file: Blob;
}

/** True when this browser/page could run the from-disk mixer at all. */
export function diskMixerSupported(): boolean {
  return typeof SharedArrayBuffer === 'function' && typeof AudioWorkletNode === 'function' && globalThis.crossOriginIsolated === true;
}

export class DiskStemPlayer {
  readonly stems: readonly StemName[];
  readonly sampleRate: number;
  readonly #ctx: AudioContext;
  readonly #node: AudioWorkletNode;
  readonly #worker: Worker;
  readonly #ring: MixRing;
  readonly #totalFrames: number;
  readonly #params: StretchParams;
  /** Frame the current epoch started at: the ring's cursor resets on seek. */
  #baseFrame = 0;
  /**
   * The ring epoch the current position belongs to. The feeder bumps the ring's
   * epoch once per seek, asynchronously; counting seeks here means a report
   * from the epoch BEFORE a seek is never added to the new base frame.
   */
  #epoch: number;
  #stretch: StretchSettings = UNITY_STRETCH;
  /** The loop in force, or null. An epoch plays it only when it starts before the loop's end. */
  #loop: LoopFrames | null = null;
  /** Ring lane of the click: the one after the last stem. */
  readonly #clickLane: number;
  /** Beat times for the click and the count-in; null until a grid is found. */
  #grid: BeatTimes | null = null;
  /** Level of the song's click; 0 when it is off. */
  #clickGain = 0;
  /** Whether `play()` counts in, and at what level. */
  #countIn = { on: false, gain: 0 };
  /** Count-in frames at the head of the CURRENT epoch (0 for none). */
  #lead = 0;
  #closed = false;
  /**
   * Frames on disk in every stem. The song's length for finished stems; in live
   * mode (stems still being written) the frontier the feeder last reported.
   */
  #available: number;
  readonly #live: boolean;
  /** Why the feeder stopped after starting (a read failed), or null. Playback stops with it. */
  #failure: string | null = null;

  private constructor(args: {
    stems: readonly StemName[];
    sampleRate: number;
    ctx: AudioContext;
    node: AudioWorkletNode;
    worker: Worker;
    ring: MixRing;
    totalFrames: number;
    params: StretchParams;
    available: number;
    live: boolean;
  }) {
    this.stems = args.stems;
    this.sampleRate = args.sampleRate;
    this.#ctx = args.ctx;
    this.#node = args.node;
    this.#worker = args.worker;
    this.#ring = args.ring;
    this.#totalFrames = args.totalFrames;
    this.#params = args.params;
    this.#epoch = args.ring.epoch;
    this.#clickLane = args.stems.length;
    this.#ring.gains[this.#clickLane] = 0;
    this.#available = args.available;
    this.#live = args.live;
    this.#worker.onmessage = (event: MessageEvent<FeederEvent>) => {
      const m = event.data;
      if (m.type === 'available') this.#available = Math.max(this.#available, m.frames);
      else if (m.type === 'error' && this.#failure === null) {
        // The feeder has stopped: without this the ring runs dry and the
        // playhead just freezes, which reads as "waiting" rather than broken.
        this.#failure = m.message;
        this.#ring.playing = false;
      }
    };
  }

  /** Rejects when the page cannot run this path at all. */
  static #checkSupport(count: number): void {
    if (count === 0) throw new DiskMixerUnavailable('no-stems', 'No stems to play');
    if (typeof SharedArrayBuffer !== 'function' || globalThis.crossOriginIsolated !== true) {
      throw new DiskMixerUnavailable('no-shared-memory', 'This page is not cross-origin isolated, so shared memory is unavailable');
    }
    if (typeof AudioWorkletNode !== 'function') {
      throw new DiskMixerUnavailable('no-worklet', 'This browser has no AudioWorklet');
    }
  }

  static async #heads(open: () => Promise<WavFileSource[]>): Promise<WavFileSource[]> {
    try {
      return await open();
    } catch (error) {
      const why = error instanceof WavSourceError ? error.message : String(error);
      throw new DiskMixerUnavailable('unreadable', `A stored stem could not be read: ${why}`);
    }
  }

  /** Plays finished stems. */
  static async create(sources: readonly DiskStemSource[]): Promise<DiskStemPlayer> {
    DiskStemPlayer.#checkSupport(sources.length);
    // Headers only (44 bytes each) to learn the rate and length before anything
    // expensive is built.
    const heads = await DiskStemPlayer.#heads(() => Promise.all(sources.map((s) => wavFileSource(s.file))));
    return DiskStemPlayer.#assemble(sources.map((s) => s.stem), heads, { files: sources.map((s) => s.file) });
  }

  /**
   * Plays stems that are STILL BEING WRITTEN (progressive playback): `names[i]`
   * is stem `stems[i]`'s file in OPFS directory `directory`. Every header must
   * already be on disk (the separation writes it with the first block). The
   * feeder never reads past the frontier and waits there; `availableFrames`
   * says how far that is, so the caller can tell "waiting for the separation"
   * from a dropout.
   */
  static async createLive(directory: string, stems: readonly StemName[], names: readonly string[]): Promise<DiskStemPlayer> {
    if (names.length !== stems.length) throw new RangeError(`${stems.length} stems but ${names.length} file names`);
    DiskStemPlayer.#checkSupport(stems.length);
    const heads = await DiskStemPlayer.#heads(async () => {
      const root = await navigator.storage.getDirectory();
      const dir = await root.getDirectoryHandle(directory);
      return Promise.all(names.map(async (name) => {
        const handle = await dir.getFileHandle(name);
        return liveWavSource(() => handle.getFile());
      }));
    });
    return DiskStemPlayer.#assemble(stems, heads, { files: [], live: { directory, names } });
  }

  static async #assemble(
    stems: readonly StemName[],
    heads: readonly WavFileSource[],
    input: { readonly files: readonly Blob[]; readonly live?: FeederLive },
  ): Promise<DiskStemPlayer> {
    const sampleRate = heads[0]!.sampleRate;
    const odd = heads.findIndex((h) => h.sampleRate !== sampleRate);
    if (odd >= 0) {
      throw new DiskMixerUnavailable('mixed-rates', `Stems disagree on sample rate: ${sampleRate} Hz and ${heads[odd]!.sampleRate} Hz`);
    }
    const totalFrames = heads.reduce((max, h) => Math.max(max, h.totalFrames), 0);
    if (totalFrames === 0) throw new DiskMixerUnavailable('no-stems', 'The stored stems hold no audio');

    // The worklet does not resample, so the context must already run at the
    // stems' rate. Asking for it usually works; a device that refuses sends us
    // back to the AudioBuffer path rather than playing everything 8.8% sharp.
    let ctx: AudioContext;
    try {
      ctx = new AudioContext({ sampleRate, latencyHint: 'playback' });
    } catch (error) {
      throw new DiskMixerUnavailable('context-rate', `This device will not provide audio at ${sampleRate} Hz: ${String(error)}`);
    }
    if (ctx.sampleRate !== sampleRate) {
      const actual = ctx.sampleRate;
      await ctx.close();
      throw new DiskMixerUnavailable('context-rate', `Audio runs at ${actual} Hz but the stems are ${sampleRate} Hz, and this path does not resample`);
    }

    const capacityFrames = Math.ceil(RING_SECONDS * sampleRate);
    // One lane per stem plus the click, which is silent until a beat grid and
    // a click volume are set. 0.7 MB more ring for a lane that costs nothing
    // when unused, against re-creating the whole player to add it later.
    const lanes = stems.length + 1;
    const layout = mixRingLayout(lanes, CHANNELS, capacityFrames);
    const buffer = new SharedArrayBuffer(layout.totalBytes);
    const ring = new MixRing(buffer, layout);
    ring.gains.fill(1);
    const stretchBuffer = new SharedArrayBuffer(STRETCH_PARAMS_BYTES);
    const params = new StretchParams(stretchBuffer);
    params.set(UNITY_STRETCH);

    try {
      await ctx.audioWorklet.addModule(mixerWorkletUrl);
    } catch (error) {
      await ctx.close();
      throw new DiskMixerUnavailable('no-worklet', `The mixer worklet would not load: ${String(error)}`);
    }

    const node = new AudioWorkletNode(ctx, 'stem-mixer', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [CHANNELS],
      // Delivered to the processor's constructor, so it is configured before
      // its first render quantum rather than one message later.
      processorOptions: {
        buffer,
        stems: lanes,
        channels: CHANNELS,
        capacityFrames,
        prerollFrames: Math.ceil(PREROLL_SECONDS * sampleRate),
        stretchBuffer,
        buses: [...stems.map((stem) => stretchBusOf(stem)), stretchBusOf('click')],
      },
    });
    node.connect(ctx.destination);

    const worker = new Worker(new URL('./disk-feeder.worker.ts', import.meta.url), { type: 'module', name: 'stemsplit-disk-feeder' });
    // Finished stems are all available; a live feeder reports its frontier
    // before 'ready'.
    let available = input.live ? 0 : totalFrames;
    const ready = new Promise<void>((resolve, reject) => {
      worker.onmessage = (event: MessageEvent<FeederEvent>) => {
        if (event.data.type === 'ready') resolve();
        else if (event.data.type === 'available') available = Math.max(available, event.data.frames);
        else if (event.data.type === 'error') reject(new DiskMixerUnavailable('unreadable', event.data.message));
      };
      worker.onerror = () => reject(new DiskMixerUnavailable('unreadable', 'The feeder worker failed to start'));
    });
    const start: FeederCommand = {
      type: 'start',
      buffer,
      files: input.files,
      ...(input.live ? { live: input.live } : {}),
      channels: CHANNELS,
      capacityFrames,
      startFrame: 0,
      clickLane: true,
    };
    worker.postMessage(start);

    try {
      await ready;
    } catch (error) {
      worker.terminate();
      node.disconnect();
      await ctx.close();
      throw error;
    }

    return new DiskStemPlayer({
      stems,
      sampleRate,
      ctx,
      node,
      worker,
      ring,
      totalFrames,
      params,
      available,
      live: input.live !== undefined,
    });
  }

  get duration(): number {
    return this.#totalFrames / this.sampleRate;
  }

  /** Why playback stopped for good (a stem could not be read), or null. */
  get failure(): string | null {
    return this.#failure;
  }

  /** True when the stems are still being written (`createLive`). */
  get live(): boolean {
    return this.#live;
  }

  /** Frames playable in every stem: the whole song unless `live`. */
  get availableFrames(): number {
    return this.#available;
  }

  /** Frames in the song (what the headers promise). */
  get totalFrames(): number {
    return this.#totalFrames;
  }

  /**
   * Song seconds being HEARD, read from the audio thread's report for the
   * current epoch. With tempo or key changed the stretcher holds ~0.1 s of
   * audio, so the frames taken out of the ring are not what is playing; the
   * worklet subtracts that latency (core `heardInputFrames`) and this is the
   * only place the result is turned into a position.
   */
  get position(): number {
    return this.#positionFrame() / this.sampleRate;
  }

  #positionFrame(): number {
    const report = this.#params.heardFor(this.#epoch);
    return epochSongFrame(this.#baseFrame, Math.max(0, report?.heard ?? 0), this.#loop, this.#lead, this.#totalFrames);
  }

  /** True while the count-in of the current epoch is being heard. */
  get countingIn(): boolean {
    if (this.#lead === 0 || !this.#ring.playing) return false;
    const heard = this.#params.heardFor(this.#epoch)?.heard ?? 0;
    return heard < this.#lead;
  }

  get playing(): boolean {
    return this.#ring.playing && !this.ended;
  }

  get ended(): boolean {
    if (loopApplies(this.#baseFrame, this.#loop)) return false;
    if (this.#baseFrame >= this.#totalFrames) return true;
    return this.#params.heardFor(this.#epoch)?.done ?? false;
  }

  /** Current tempo and key. */
  get stretch(): StretchSettings {
    return this.#stretch;
  }

  /** 'ready' once the stretcher has loaded; 'failed' if this device would not run it. */
  get stretchStatus(): 'loading' | 'ready' | 'failed' {
    const s = this.#params.status;
    return s === STRETCH_STATUS_READY ? 'ready' : s === STRETCH_STATUS_FAILED ? 'failed' : 'loading';
  }

  /**
   * Changes tempo and/or key. Moving between unity and anything else switches
   * the audio thread between its two paths, which is done as a seek to the
   * current position (a new epoch, ~50-150 ms of refill) so the playhead never
   * jumps by the stretcher's latency. Changes while already stretching are live.
   */
  setStretch(settings: StretchSettings): void {
    if (this.#closed) return;
    const next = normaliseStretch(settings);
    const wasEngaged = stretchEngaged(this.#stretch);
    const engaged = stretchEngaged(next) && this.stretchStatus !== 'failed';
    this.#stretch = engaged ? next : UNITY_STRETCH;
    this.#params.set(this.#stretch);
    if (engaged !== wasEngaged) {
      const at = this.position;
      this.#params.engaged = engaged;
      this.seek(at);
    }
  }

  /** Frames the audio thread asked for and did not get. 0 is a clean run. */
  get underrunFrames(): number {
    return this.#ring.underrunFrames;
  }

  get context(): AudioContext {
    return this.#ctx;
  }

  async play(): Promise<void> {
    if (this.#closed || this.#failure !== null) return;
    if (this.ended) this.seek(0);
    // A count-in is a new epoch with clicks ahead of the song: re-seek to where
    // playback resumes, which also drops what the ring held (a refill of a few
    // tens of ms, inaudible before a bar of clicks).
    if (this.#countIn.on && this.#grid && !this.#ring.playing) {
      const plan = countInFor(this.#grid, this.#positionFrame(), this.sampleRate);
      if (plan) this.#seekFrame(this.#positionFrame(), plan);
    }
    await this.#resumeBounded();
    // Only claim to be playing once audio has actually started. A browser that
    // refused would otherwise leave a running transport over silence; the next
    // tap is a fresh user gesture and is normally allowed.
    if (this.#ctx.state === 'running') this.#ring.playing = true;
  }

  /** Resumes the context, giving up after `RESUME_TIMEOUT_MS` rather than hanging. */
  async #resumeBounded(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    // A context that will not start says so through `context.state`; the
    // abandoned promise must not surface later as an unhandled rejection.
    const resumed = this.#ctx.resume().catch(() => undefined);
    try {
      await Promise.race([
        resumed,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, RESUME_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  pause(): void {
    if (this.#closed) return;
    // Stops the consumer without tearing anything down, so position holds.
    this.#ring.playing = false;
  }

  /**
   * Moves to `seconds`. The consumer is stopped first, then the feeder resets
   * the ring and refills from the new frame: a handful of milliseconds of
   * silence rather than a lock-free protocol for a slider drag.
   */
  seek(seconds: number): void {
    if (this.#closed) return;
    this.#seekFrame(Math.round(seconds * this.sampleRate), null);
  }

  #seekFrame(target: number, countIn: CountIn | null): void {
    const wasPlaying = this.#ring.playing;
    this.#ring.playing = false;
    // Live: never past the frontier, where there is nothing to play yet.
    const frame = Math.max(0, Math.min(this.#live ? this.#available : this.#totalFrames, target));
    this.#baseFrame = frame;
    this.#lead = countIn?.frames ?? 0;
    this.#applyClickGain();
    // The feeder resets the ring exactly once per seek command.
    this.#epoch += 1;
    const command: FeederCommand = { type: 'seek', frame, loop: this.#loop, countIn };
    this.#worker.postMessage(command);
    if (wasPlaying) this.#ring.playing = true;
  }

  /** The loop in force, in seconds, or null. */
  get loop(): LoopSeconds | null {
    return this.#loop ? { startSec: this.#loop.start / this.sampleRate, endSec: this.#loop.end / this.sampleRate } : null;
  }

  /**
   * Loops [start, end) until cleared. The wrap itself is sample-accurate and
   * gapless (the feeder writes the loop into the ring endlessly, core
   * `songRunAt`); setting or clearing it is a seek, because the ring already
   * holds up to 2 s of what would have followed. Outside the loop the playhead
   * jumps to its start, inside it stays where it is.
   */
  setLoop(loop: LoopSeconds | null): void {
    if (this.#closed) return;
    const at = this.#positionFrame();
    this.#loop = loop ? loopFramesOf(loop, this.sampleRate, this.#totalFrames) : null;
    const l = this.#loop;
    const target = l && (at < l.start || at >= l.end) ? l.start : at;
    this.seek(target / this.sampleRate);
  }

  /**
   * The click: beat times to place it, and its level (0 silences it). The
   * click follows the tracked beats, so it drifts with the band; it is on the
   * unpitched bus, so it follows tempo changes and is never transposed.
   */
  setClick(grid: BeatTimes | null, gain: number): void {
    if (this.#closed) return;
    this.#grid = grid;
    this.#clickGain = grid && Number.isFinite(gain) ? Math.max(0, Math.min(1, gain)) : 0;
    const command: FeederCommand = { type: 'grid', grid, songClick: this.#clickGain > 0 };
    this.#worker.postMessage(command);
    this.#applyClickGain();
  }

  /**
   * Counts in one bar (core `countInFor`: the song's tempo and meter, landing on
   * its next beat) every time playback starts, at `gain`. Needs a grid
   * (`setClick`); without a usable tempo at the start position, playback
   * starts without one.
   */
  setCountIn(on: boolean, gain: number): void {
    if (this.#closed) return;
    this.#countIn = { on, gain: Number.isFinite(gain) ? Math.max(0, Math.min(1, gain)) : 0 };
    this.#applyClickGain();
  }

  /**
   * One lane carries both the song's click and the count-in. Its gain is the
   * click's level when that is on, else the count-in's while this epoch has
   * one; the feeder writes the song part as silence when the click is off.
   */
  #applyClickGain(): void {
    const gain = this.#clickGain > 0 ? this.#clickGain : this.#lead > 0 && this.#countIn.on ? this.#countIn.gain : 0;
    this.#ring.gains[this.#clickLane] = this.#grid ? gain : 0;
  }

  /** Applies faders, solo and mute, resolved by the same pure logic as the UI. */
  applyMix(states: Readonly<Partial<Record<StemName, StemChannelState>>>): void {
    if (this.#closed) return;
    const gains = resolveGains(states as Record<StemName, StemChannelState>);
    this.stems.forEach((stem, i) => {
      const gain = gains[stem];
      // The worklet ramps toward whatever lands here, so a non-finite value
      // would be ignored there; keep it out of shared memory regardless.
      this.#ring.gains[i] = Number.isFinite(gain) ? gain : 0;
    });
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    this.#closed = true;
    this.#ring.playing = false;
    const stop: FeederCommand = { type: 'stop' };
    this.#worker.postMessage(stop);
    this.#worker.terminate();
    this.#node.port.onmessage = null;
    this.#node.disconnect();
    await this.#ctx.close();
  }
}
