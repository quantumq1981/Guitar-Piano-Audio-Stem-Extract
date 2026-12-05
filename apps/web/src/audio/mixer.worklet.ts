/**
 * The audio-thread half of the from-disk mixer.
 *
 * Every render quantum it takes one frame range from the shared ring — the same
 * range for every stem, so they cannot drift apart — applies each stem's gain
 * and sums them into the output. All of the arithmetic lives in
 * `packages/core/src/dsp/mix-quantum.ts`, which is why it is unit-tested rather
 * than only heard.
 *
 * Rules this file obeys, because breaking any of them causes audible dropouts:
 *   - no allocation in `process` (every buffer is made once, at init),
 *   - no I/O and no blocking,
 *   - no `postMessage` per quantum — the UI reads position, underruns and the
 *     transport flag straight out of the shared buffer instead.
 *
 * There is deliberately no resampling here. An AudioWorklet runs at the
 * context's sample rate and, unlike AudioBufferSourceNode, nothing resamples
 * for it; the player refuses to start unless the context rate already equals
 * the stems' rate, so a 44.1 kHz stem can never be played out at 48 kHz.
 */
import {
  MixRing,
  STRETCH_BUSES,
  STRETCH_STATUS_FAILED,
  STRETCH_STATUS_READY,
  StretchParams,
  gainStepFor,
  mixRingLayout,
  primedForPlayback,
  stepGains,
  sumStems,
} from '@stemsplit/core';
import createSignalsmithModule from './vendor/signalsmith-stretch.js';
import { StretchEngine } from './stretch-engine.ts';
import { StretchedMix } from './stretched-mix.ts';

// AudioWorkletGlobalScope is not in TypeScript's DOM lib. Declared module-local
// rather than with `declare global`, so these names do not leak into the app.
declare const sampleRate: number;
declare class AudioWorkletProcessorBase {
  readonly port: MessagePort;
}
declare const AudioWorkletProcessor: typeof AudioWorkletProcessorBase;
declare function registerProcessor(name: string, processor: unknown): void;

/** Frames of scratch allocated up front; the quantum is 128 today. */
const SCRATCH_FRAMES = 1_024;
/** Matches the GainNode ramp the AudioBuffer-based player uses. */
const RAMP_SECONDS = 0.01;

export interface MixerInit {
  readonly buffer: SharedArrayBuffer;
  readonly stems: number;
  readonly channels: number;
  readonly capacityFrames: number;
  /** Frames to wait for before the first read of an epoch; see `primedForPlayback`. */
  readonly prerollFrames: number;
  /**
   * Tempo/key: the shared parameter block (`StretchParams`) and each stem's bus.
   * Absent means no stretcher at all; the mixer is then exactly the unity path.
   */
  readonly stretchBuffer?: SharedArrayBuffer;
  readonly buses?: readonly number[];
}

class StemMixerProcessor extends AudioWorkletProcessor {
  #ring: MixRing | null = null;
  /** `#scratch[stem][channel]`, read out of the ring each quantum. */
  #scratch: Float32Array[][] = [];
  #current = new Float32Array(0);
  #end = new Float32Array(0);
  #step = 1;
  #preroll = 0;
  /** Epoch this processor has prerolled for; -1 until the first quantum. */
  #epoch = -1;
  #primed = false;
  #params: StretchParams | null = null;
  /** Built once both WASM instances are ready; null until then (or for ever, on failure). */
  #stretch: StretchedMix | null = null;
  /** Whether THIS epoch runs through the stretcher. Latched at the epoch's start. */
  #engaged = false;

  /**
   * Configured through `processorOptions`, which the constructor receives
   * synchronously when the node is created. A `postMessage` would race the
   * first `process()` call — harmless in realtime (one silent quantum) but
   * wrong under OfflineAudioContext, where rendering can begin before the
   * message is delivered and the first blocks would come out silent.
   */
  constructor(options?: { processorOptions?: MixerInit }) {
    super();
    const init = options?.processorOptions;
    if (!init) return;
    const { buffer, stems, channels, capacityFrames, prerollFrames } = init;
    const layout = mixRingLayout(stems, channels, capacityFrames);
    this.#ring = new MixRing(buffer, layout);
    this.#scratch = Array.from({ length: stems }, () =>
      Array.from({ length: channels }, () => new Float32Array(SCRATCH_FRAMES)),
    );
    this.#current = new Float32Array(stems);
    this.#end = new Float32Array(stems);
    this.#step = gainStepFor(RAMP_SECONDS, sampleRate, 128);
    // A missing or nonsense preroll must not deadlock the gate into silence.
    this.#preroll = Number.isFinite(prerollFrames) ? Math.max(0, Math.min(prerollFrames, capacityFrames)) : 0;
    // Start from the gains the UI has already set, so the first quantum does
    // not fade up from silence after a seek.
    this.#current.set(this.#ring.gains.subarray(0, stems));

    if (init.stretchBuffer && init.buses) {
      const params = new StretchParams(init.stretchBuffer);
      this.#params = params;
      const ring = this.#ring;
      const buses = init.buses;
      const step = this.#step;
      // Instantiated eagerly, off the render path: the module is ~100 KB of
      // base64 WASM and takes a few ms, long before anyone touches a slider.
      // One instance per bus, because the C API holds one global stretcher.
      Promise.all(Array.from({ length: STRETCH_BUSES }, () => createSignalsmithModule()))
        .then((modules) => {
          const engines = modules.map((m) => new StretchEngine(m, channels, sampleRate));
          this.#stretch = new StretchedMix({
            ring,
            params,
            engines,
            buses,
            channels,
            maxQuantum: SCRATCH_FRAMES,
            gainStep: step,
            initialGains: this.#current,
          });
          params.status = STRETCH_STATUS_READY;
        })
        .catch(() => {
          params.status = STRETCH_STATUS_FAILED;
        });
    }
  }

  process(_inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const out = outputs[0];
    if (!out || out.length === 0) return true;
    const frames = out[0]!.length;
    const ring = this.#ring;

    if (!ring || !ring.playing) {
      for (const plane of out) plane.fill(0);
      return true;
    }

    // Frames this epoch will deliver: the whole song from a start, what is
    // left of it from a seek. Stop exactly there rather than reading past it,
    // which would be counted as underrun for the rest of the session.
    const total = ring.totalFrames;

    // A start or a seek resets the ring, so wait for the producer to get ahead
    // before the first read. Without this the first few quanta read an empty
    // ring and are counted as a dropout that never happened. `reset()`
    // publishes the epoch last, so seeing it means the cursors are zeroed and
    // the new `total` is visible.
    const epoch = ring.epoch;
    const params = this.#params;
    if (epoch !== this.#epoch) {
      // Whether to stretch is decided once per epoch: switching mid-epoch would
      // jump the playhead by the stretcher's latency. The player seeks to the
      // current position to switch, which makes a new epoch.
      const wanted = params !== null && params.engaged;
      if (wanted && params.status !== STRETCH_STATUS_READY && params.status !== STRETCH_STATUS_FAILED) {
        // Still instantiating: wait, without consuming, rather than playing
        // this epoch at the wrong speed.
        for (const plane of out) plane.fill(0);
        return true;
      }
      const stretch = wanted ? this.#stretch : null;
      if (stretch) {
        stretch.setGains(this.#current);
        stretch.startEpoch();
      } else if (this.#engaged && this.#stretch) {
        this.#current.set(this.#stretch.gains);
      }
      this.#engaged = stretch !== null;
      this.#epoch = epoch;
      this.#primed = false;
    }
    if (!this.#primed) {
      const preroll = this.#engaged ? Math.max(this.#preroll, this.#stretch!.prerollFrames(frames)) : this.#preroll;
      if (!primedForPlayback(ring.readableFrames, preroll, total)) {
        for (const plane of out) plane.fill(0);
        return true;
      }
      this.#primed = true;
    }

    if (this.#engaged) {
      const stretch = this.#stretch!;
      const n = Math.min(frames, SCRATCH_FRAMES);
      const heard = stretch.render(out, n, total);
      if (n < frames) for (const plane of out) plane.fill(0, n, frames);
      params!.report(epoch, heard, total >= 0 && heard >= total);
      return true;
    }

    const remaining = total >= 0 ? total - ring.framesRead : Number.POSITIVE_INFINITY;
    const want = Math.min(frames, SCRATCH_FRAMES, remaining);
    if (want <= 0) {
      for (const plane of out) plane.fill(0);
      params?.report(epoch, ring.framesRead, true);
      return true;
    }

    const got = ring.read(this.#scratch, want);
    stepGains(this.#current, ring.gains, this.#step, this.#end);
    sumStems(out, this.#scratch, this.#current, this.#end, got);
    this.#current.set(this.#end);

    // Frames the producer could not supply, and any tail past the song's end,
    // are silence. Without this the output would repeat the previous quantum.
    if (got < frames) for (const plane of out) plane.fill(0, got, frames);
    params?.report(epoch, ring.framesRead, total >= 0 && ring.framesRead >= total);
    return true;
  }
}

registerProcessor('stem-mixer', StemMixerProcessor);
