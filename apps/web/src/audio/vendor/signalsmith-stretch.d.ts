/**
 * Types for the part of the vendored emscripten module we drive. The C API is
 * a single global stretcher per module instance, so one instance = one bus.
 */
export interface SignalsmithModule {
  readonly HEAP8: Int8Array;
  _presetDefault(channels: number, sampleRate: number): void;
  _presetCheaper(channels: number, sampleRate: number): void;
  _configure(channels: number, blockSamples: number, intervalSamples: number, splitComputation: boolean): void;
  _reset(): void;
  _inputLatency(): number;
  _outputLatency(): number;
  /** Allocates `channels` input then `channels` output buffers of `length` floats; returns the byte pointer. */
  _setBuffers(channels: number, length: number): number;
  _setTransposeSemitones(semitones: number, tonalityLimit: number): void;
  _seek(inputSamples: number, rate: number): void;
  _process(inputSamples: number, outputSamples: number): void;
  _flush(outputSamples: number): void;
}

declare const createSignalsmithModule: (moduleArg?: object) => Promise<SignalsmithModule>;
export default createSignalsmithModule;
