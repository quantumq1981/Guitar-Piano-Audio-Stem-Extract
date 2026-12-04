/**
 * A single-producer / single-consumer ring buffer holding several stems' audio,
 * laid out in one shared buffer so a feeder thread can stream stems off disk
 * while an audio thread mixes them.
 *
 * The point of the design: **one read cursor and one write cursor for ALL stems**,
 * not a pair per stem. The producer writes frame F of every stem before it
 * publishes the write cursor, and the consumer reads the same frame range from
 * every stem. Sample-lock is therefore a property of the structure rather than
 * something a scheduler has to keep true, and a stem whose disk read is late
 * stalls every stem together instead of drifting out of alignment.
 *
 * Memory is bounded by `capacityFrames`, not by the song: 2 s of 7 stereo stems
 * at 44.1 kHz is 4.9 MB, against ~508 MB [E] to decode six 4-minute stems into
 * AudioBuffers. A song ten times longer costs exactly the same.
 *
 * Synchronisation is the textbook SPSC pair: the producer stores the write
 * cursor with `Atomics.store` AFTER writing samples, and the consumer loads it
 * with `Atomics.load` BEFORE reading them (and vice versa for the read cursor).
 * Both are sequentially consistent in the JS memory model, which gives the
 * release/acquire ordering this needs. No lock, and the consumer never blocks.
 *
 * Cursors are monotonic frame counts in an Int32, so they are valid for
 * 2^31 frames — 13.5 hours at 44.1 kHz — and are reset by `reset()` on seek.
 */

/** Control slots, as indices into the Int32Array control region. */
export const MIX_RING_EPOCH = 0;
/** 0 = stopped, 1 = playing. Owned by whoever drives transport. */
export const MIX_RING_STATE = 1;
/** Monotonic frames written by the producer. */
export const MIX_RING_WRITE = 2;
/** Monotonic frames consumed by the consumer. */
export const MIX_RING_READ = 3;
/** Frames the consumer wanted but the producer had not supplied. */
export const MIX_RING_UNDERRUN = 4;
/** Total frames in the song, or -1 while not yet known. */
export const MIX_RING_TOTAL = 5;
export const MIX_RING_CONTROL_SLOTS = 6;

export interface MixRingLayout {
  readonly stems: number;
  readonly channels: number;
  readonly capacityFrames: number;
  /** Byte offset of the Int32 control region (always 0). */
  readonly controlOffset: number;
  /** Byte offset of the Float32 target-gain region, one per stem. */
  readonly gainOffset: number;
  /** Byte offset of the Float32 audio region. */
  readonly audioOffset: number;
  readonly totalBytes: number;
}

/**
 * Byte offsets for a ring holding `stems` stems of `channels` channels.
 *
 * Every region is 4-byte aligned by construction because all three are made of
 * 4-byte elements and the control and gain counts are whole numbers.
 */
export function mixRingLayout(stems: number, channels: number, capacityFrames: number): MixRingLayout {
  if (!Number.isInteger(stems) || stems < 1) throw new RangeError(`stems must be a positive integer, got ${stems}`);
  if (!Number.isInteger(channels) || channels < 1) throw new RangeError(`channels must be a positive integer, got ${channels}`);
  if (!Number.isInteger(capacityFrames) || capacityFrames < 1) {
    throw new RangeError(`capacityFrames must be a positive integer, got ${capacityFrames}`);
  }

  const controlBytes = MIX_RING_CONTROL_SLOTS * 4;
  const gainBytes = stems * 4;
  const audioBytes = stems * channels * capacityFrames * 4;
  return {
    stems,
    channels,
    capacityFrames,
    controlOffset: 0,
    gainOffset: controlBytes,
    audioOffset: controlBytes + gainBytes,
    totalBytes: controlBytes + gainBytes + audioBytes,
  };
}

/** Planar audio for several stems: `planes[stem][channel]`. */
export type StemPlanes = readonly (readonly Float32Array[])[];
/** Writable planar audio for several stems. */
export type MutableStemPlanes = readonly (readonly Float32Array[])[];

/**
 * A view over a buffer laid out by `mixRingLayout`.
 *
 * Construct one on each thread over the same `SharedArrayBuffer`. A plain
 * `ArrayBuffer` also works (useful in tests) as long as only one thread uses it.
 */
export class MixRing {
  readonly layout: MixRingLayout;
  readonly control: Int32Array;
  /** Target gain per stem, written by the UI thread and read by the consumer. */
  readonly gains: Float32Array;
  readonly #audio: Float32Array;

  constructor(buffer: ArrayBufferLike, layout: MixRingLayout) {
    if (buffer.byteLength < layout.totalBytes) {
      throw new RangeError(`Buffer holds ${buffer.byteLength} bytes, layout needs ${layout.totalBytes}`);
    }
    this.layout = layout;
    this.control = new Int32Array(buffer, layout.controlOffset, MIX_RING_CONTROL_SLOTS);
    this.gains = new Float32Array(buffer, layout.gainOffset, layout.stems);
    this.#audio = new Float32Array(buffer, layout.audioOffset, layout.stems * layout.channels * layout.capacityFrames);
  }

  /** First sample index of one stem channel's region. */
  #base(stem: number, channel: number): number {
    return (stem * this.layout.channels + channel) * this.layout.capacityFrames;
  }

  get epoch(): number {
    return Atomics.load(this.control, MIX_RING_EPOCH);
  }

  get playing(): boolean {
    return Atomics.load(this.control, MIX_RING_STATE) === 1;
  }

  set playing(value: boolean) {
    Atomics.store(this.control, MIX_RING_STATE, value ? 1 : 0);
  }

  /** Total frames in the song, or -1 while the producer has not said. */
  get totalFrames(): number {
    return Atomics.load(this.control, MIX_RING_TOTAL);
  }

  set totalFrames(value: number) {
    Atomics.store(this.control, MIX_RING_TOTAL, value);
  }

  get underrunFrames(): number {
    return Atomics.load(this.control, MIX_RING_UNDERRUN);
  }

  /** Frames the consumer has taken: the playback position within this epoch. */
  get framesRead(): number {
    return Atomics.load(this.control, MIX_RING_READ);
  }

  get framesWritten(): number {
    return Atomics.load(this.control, MIX_RING_WRITE);
  }

  /** Frames the producer may write without overwriting unread samples. */
  get writableFrames(): number {
    const write = Atomics.load(this.control, MIX_RING_WRITE);
    const read = Atomics.load(this.control, MIX_RING_READ);
    return this.layout.capacityFrames - (write - read);
  }

  /** Frames the consumer may take. */
  get readableFrames(): number {
    return Atomics.load(this.control, MIX_RING_WRITE) - Atomics.load(this.control, MIX_RING_READ);
  }

  /**
   * Clears the ring for a seek or a fresh start and bumps the epoch.
   *
   * Only safe while the consumer is stopped: it moves both cursors at once.
   * Transport therefore stops the graph, resets, refills and restarts, rather
   * than running a lock-free protocol for an operation that happens when a
   * person drags a slider.
   */
  reset(): number {
    const epoch = Atomics.load(this.control, MIX_RING_EPOCH) + 1;
    Atomics.store(this.control, MIX_RING_WRITE, 0);
    Atomics.store(this.control, MIX_RING_READ, 0);
    Atomics.store(this.control, MIX_RING_UNDERRUN, 0);
    Atomics.store(this.control, MIX_RING_EPOCH, epoch);
    return epoch;
  }

  /**
   * Copies up to `frames` frames of every stem in, starting at `srcOffset` in
   * each source plane. Returns how many frames were taken, which is less than
   * asked for when the ring is full.
   *
   * `src` must hold exactly `layout.stems` stems of `layout.channels` channels.
   */
  write(src: StemPlanes, frames: number, srcOffset = 0): number {
    const { stems, channels, capacityFrames } = this.layout;
    if (src.length !== stems) throw new RangeError(`Expected ${stems} stems, got ${src.length}`);
    if (frames < 0) throw new RangeError(`frames must not be negative, got ${frames}`);

    const write = Atomics.load(this.control, MIX_RING_WRITE);
    const read = Atomics.load(this.control, MIX_RING_READ);
    const take = Math.min(frames, capacityFrames - (write - read));
    if (take <= 0) return 0;

    const start = write % capacityFrames;
    // A block that runs off the end of the region continues at its start.
    const head = Math.min(take, capacityFrames - start);
    for (let s = 0; s < stems; s++) {
      const planes = src[s]!;
      if (planes.length !== channels) throw new RangeError(`Stem ${s} has ${planes.length} channels, expected ${channels}`);
      for (let c = 0; c < channels; c++) {
        const plane = planes[c]!;
        const base = this.#base(s, c);
        this.#audio.set(plane.subarray(srcOffset, srcOffset + head), base + start);
        if (head < take) this.#audio.set(plane.subarray(srcOffset + head, srcOffset + take), base);
      }
    }
    // Published only after every sample is in place.
    Atomics.store(this.control, MIX_RING_WRITE, write + take);
    return take;
  }

  /**
   * Copies up to `frames` frames of every stem out into `dest`, starting at
   * `destOffset`. Returns how many frames were available; the caller fills the
   * remainder with silence and the shortfall is added to `underrunFrames`.
   *
   * Called on the audio thread: it allocates nothing.
   */
  read(dest: MutableStemPlanes, frames: number, destOffset = 0): number {
    const { stems, channels, capacityFrames } = this.layout;
    if (dest.length !== stems) throw new RangeError(`Expected ${stems} stems, got ${dest.length}`);
    if (frames < 0) throw new RangeError(`frames must not be negative, got ${frames}`);

    const write = Atomics.load(this.control, MIX_RING_WRITE);
    const read = Atomics.load(this.control, MIX_RING_READ);
    const take = Math.min(frames, write - read);
    if (take <= 0) {
      if (frames > 0) Atomics.add(this.control, MIX_RING_UNDERRUN, frames);
      return 0;
    }

    const start = read % capacityFrames;
    const head = Math.min(take, capacityFrames - start);
    for (let s = 0; s < stems; s++) {
      const planes = dest[s]!;
      if (planes.length !== channels) throw new RangeError(`Stem ${s} has ${planes.length} channels, expected ${channels}`);
      for (let c = 0; c < channels; c++) {
        const plane = planes[c] as Float32Array;
        const base = this.#base(s, c);
        plane.set(this.#audio.subarray(base + start, base + start + head), destOffset);
        if (head < take) plane.set(this.#audio.subarray(base, base + (take - head)), destOffset + head);
      }
    }
    Atomics.store(this.control, MIX_RING_READ, read + take);
    if (take < frames) Atomics.add(this.control, MIX_RING_UNDERRUN, frames - take);
    return take;
  }
}
