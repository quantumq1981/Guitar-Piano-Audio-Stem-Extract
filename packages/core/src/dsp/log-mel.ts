/**
 * The input side of the beat tracker: mono 22 050 Hz audio -> the log-mel
 * spectrogram Beat This! was trained on, reproduced from upstream's
 * `LogMelSpect` (torchaudio `MelSpectrogram`) so the ONNX graph sees the same
 * numbers it would in PyTorch.
 *
 * Upstream's parameters, every one of which matters:
 *   n_fft 1024, hop 441 (50 frames/s), periodic Hann, center=True with REFLECT
 *   padding, one-sided magnitude (power 1), normalized="frame_length" (the STFT
 *   is scaled by 1/sqrt(n_fft)), 128 Slaney-scale mel bands from 30 to 11 000 Hz
 *   with NO area normalisation, then log1p(1000 * mel).
 *
 * Checked against torchaudio on the licence-free fixture
 * (test/fixtures/logmel-fixture.json, written by scripts/beat_this_onnx.py).
 */
import { FFT, hannWindow } from './fft.ts';

export const BEAT_SAMPLE_RATE = 22_050;
export const LOGMEL_N_FFT = 1_024;
export const LOGMEL_HOP = 441;
export const LOGMEL_MELS = 128;
export const LOGMEL_F_MIN = 30;
export const LOGMEL_F_MAX = 11_000;
export const LOGMEL_FPS = BEAT_SAMPLE_RATE / LOGMEL_HOP; // 50

// --- Slaney mel scale (librosa / torchaudio mel_scale="slaney") ---------------

const F_SP = 200 / 3;
const MIN_LOG_HZ = 1_000;
const MIN_LOG_MEL = MIN_LOG_HZ / F_SP;
const LOG_STEP = Math.log(6.4) / 27;

export function hzToMelSlaney(hz: number): number {
  return hz >= MIN_LOG_HZ ? MIN_LOG_MEL + Math.log(hz / MIN_LOG_HZ) / LOG_STEP : hz / F_SP;
}

export function melToHzSlaney(mel: number): number {
  return mel >= MIN_LOG_MEL ? MIN_LOG_HZ * Math.exp(LOG_STEP * (mel - MIN_LOG_MEL)) : F_SP * mel;
}

/**
 * Triangular filterbank, `[bin * nMels + mel]`, as torchaudio `melscale_fbanks`
 * builds it (bin centres `linspace(0, sr // 2, nFreqs)`, no normalisation).
 */
export function melFilterbank(nFreqs: number, fMin: number, fMax: number, nMels: number, sampleRate: number): Float64Array {
  const nyquist = Math.floor(sampleRate / 2);
  const melMin = hzToMelSlaney(fMin);
  const melMax = hzToMelSlaney(fMax);
  const fPts = new Float64Array(nMels + 2);
  for (let i = 0; i < nMels + 2; i++) fPts[i] = melToHzSlaney(melMin + ((melMax - melMin) * i) / (nMels + 1));
  const fb = new Float64Array(nFreqs * nMels);
  for (let k = 0; k < nFreqs; k++) {
    const f = (nyquist * k) / (nFreqs - 1);
    for (let m = 0; m < nMels; m++) {
      const down = (f - fPts[m]!) / (fPts[m + 1]! - fPts[m]!);
      const up = (fPts[m + 2]! - f) / (fPts[m + 2]! - fPts[m + 1]!);
      fb[k * nMels + m] = Math.max(0, Math.min(down, up));
    }
  }
  return fb;
}

/** Frames upstream produces for `samples` input samples (center=True). */
export function logMelFrames(samples: number): number {
  return Math.floor(samples / LOGMEL_HOP) + 1;
}

/** Reflect index into [0, n): torch's `reflect` pad, which does not repeat the edge sample. */
function reflect(i: number, n: number): number {
  if (n === 1) return 0;
  const period = 2 * (n - 1);
  let j = i % period;
  if (j < 0) j += period;
  return j < n ? j : period - j;
}

/**
 * Log-mel spectrogram of mono audio at 22 050 Hz, row-major `[frame * 128 + mel]`.
 * Float32 out, float64 inside (upstream runs float32; the difference is ~1e-6).
 */
export function logMelSpectrogram(x: Float32Array): Float32Array {
  const n = x.length;
  if (n === 0) return new Float32Array(0);
  const frames = logMelFrames(n);
  const nFreqs = LOGMEL_N_FFT / 2 + 1;
  const fb = melFilterbank(nFreqs, LOGMEL_F_MIN, LOGMEL_F_MAX, LOGMEL_MELS, BEAT_SAMPLE_RATE);
  // Rows of the filterbank are mostly zero: keep each mel band's [first, last] bin.
  const lo = new Int32Array(LOGMEL_MELS).fill(nFreqs);
  const hi = new Int32Array(LOGMEL_MELS).fill(-1);
  for (let k = 0; k < nFreqs; k++) {
    for (let m = 0; m < LOGMEL_MELS; m++) {
      if (fb[k * LOGMEL_MELS + m]! > 0) {
        if (k < lo[m]!) lo[m] = k;
        if (k > hi[m]!) hi[m] = k;
      }
    }
  }
  const window = hannWindow(LOGMEL_N_FFT);
  const fft = new FFT(LOGMEL_N_FFT);
  const re = new Float64Array(LOGMEL_N_FFT);
  const im = new Float64Array(LOGMEL_N_FFT);
  const mag = new Float64Array(nFreqs);
  const scale = 1 / Math.sqrt(LOGMEL_N_FFT);
  const half = LOGMEL_N_FFT / 2;
  const out = new Float32Array(frames * LOGMEL_MELS);

  for (let t = 0; t < frames; t++) {
    const start = t * LOGMEL_HOP - half;
    for (let i = 0; i < LOGMEL_N_FFT; i++) {
      const at = start + i;
      const sample = at >= 0 && at < n ? x[at]! : x[reflect(at, n)]!;
      re[i] = sample * window[i]!;
      im[i] = 0;
    }
    fft.forward(re, im);
    for (let k = 0; k < nFreqs; k++) mag[k] = Math.sqrt(re[k]! * re[k]! + im[k]! * im[k]!) * scale;
    const row = t * LOGMEL_MELS;
    for (let m = 0; m < LOGMEL_MELS; m++) {
      let acc = 0;
      for (let k = lo[m]!; k <= hi[m]!; k++) acc += mag[k]! * fb[k * LOGMEL_MELS + m]!;
      out[row + m] = Math.log1p(1000 * acc);
    }
  }
  return out;
}

// --- 44.1 kHz -> 22.05 kHz -------------------------------------------------------

/**
 * Linear-phase low-pass for exact 2:1 decimation: a Kaiser-windowed sinc,
 * passband to ~10 kHz and >= 90 dB down by the 11.025 kHz output Nyquist.
 * Upstream uses soxr; this is not bit-identical to it, which is why the parity
 * check is on beat TIMES of real songs (scripts/beats-parity.ts), not on samples.
 */
export const DECIMATOR_TAPS = 255;

function besselI0(x: number): number {
  let sum = 1;
  let term = 1;
  for (let k = 1; k < 50; k++) {
    term *= (x / (2 * k)) ** 2;
    sum += term;
    if (term < 1e-12 * sum) break;
  }
  return sum;
}

export function decimatorKernel(taps = DECIMATOR_TAPS, cutoff = 0.2390, beta = 9.0): Float64Array {
  if (taps % 2 !== 1) throw new RangeError('taps must be odd, so the kernel has a centre sample');
  const h = new Float64Array(taps);
  const mid = (taps - 1) / 2;
  const i0b = besselI0(beta);
  let sum = 0;
  for (let i = 0; i < taps; i++) {
    const t = i - mid;
    // cutoff is a fraction of the INPUT rate: 0.239 * 44 100 = 10.54 kHz.
    const sinc = t === 0 ? 2 * cutoff : Math.sin(2 * Math.PI * cutoff * t) / (Math.PI * t);
    const r = t / mid;
    const w = besselI0(beta * Math.sqrt(Math.max(0, 1 - r * r))) / i0b;
    h[i] = sinc * w;
    sum += h[i]!;
  }
  for (let i = 0; i < taps; i++) h[i]! /= sum; // unity gain at DC
  return h;
}

/**
 * Streaming 2:1 decimator: push any number of input samples, get every second
 * filtered sample, aligned so output m sits at input 2m (the filter's delay is
 * compensated, as soxr's is). `finish()` flushes the tail as if zeros followed.
 * Output length for N input samples is ceil(N / 2), soxr's length for 2:1.
 *
 * Works a block at a time over a linear buffer (no ring arithmetic in the inner
 * loop), and sums the taps in the same order whatever the block sizes, so
 * streamed output is bit-identical to whole-buffer output.
 */
export class Decimator2 {
  readonly #h: Float64Array;
  readonly #mid: number;
  /** Pending input; `#buf[0]` is absolute input sample `#bufStart`. Starts with `mid` zeros of left padding. */
  #buf: Float64Array;
  #bufLen: number;
  #bufStart: number;
  #written = 0;
  #emitted = 0;

  constructor(kernel: Float64Array = decimatorKernel()) {
    this.#h = kernel;
    this.#mid = (kernel.length - 1) / 2;
    this.#buf = new Float64Array(4 * kernel.length);
    this.#bufLen = this.#mid;
    this.#bufStart = -this.#mid;
  }

  /** Appends the outputs that `input` makes available to `out`, returns how many. */
  push(input: Float32Array, out: Float32Array, outOffset = 0): number {
    this.#append(input.length, (dst, at) => {
      for (let i = 0; i < input.length; i++) dst[at + i] = input[i]!;
    });
    this.#written += input.length;
    return this.#emit(out, outOffset, this.#written);
  }

  /** Emits the remaining outputs (ceil(N/2) in total), treating what follows the input as silence. */
  finish(out: Float32Array, outOffset = 0): number {
    this.#append(this.#mid + 1, (dst, at) => dst.fill(0, at, at + this.#mid + 1));
    return this.#emit(out, outOffset, this.#written + this.#mid + 1);
  }

  #append(count: number, fill: (dst: Float64Array, at: number) => void): void {
    if (this.#bufLen + count > this.#buf.length) {
      const grown = new Float64Array(Math.max(2 * this.#buf.length, this.#bufLen + count));
      grown.set(this.#buf.subarray(0, this.#bufLen));
      this.#buf = grown;
    }
    fill(this.#buf, this.#bufLen);
    this.#bufLen += count;
  }

  /** Computes every output whose taps all lie before absolute sample `available`. */
  #emit(out: Float32Array, at: number, available: number): number {
    const h = this.#h;
    const mid = this.#mid;
    const buf = this.#buf;
    const total = Math.ceil(this.#written / 2);
    let made = 0;
    while (this.#emitted < total) {
      const centre = 2 * this.#emitted;
      if (centre + mid >= available) break;
      const c = centre - this.#bufStart;
      // Linear phase: h[mid - j] = h[mid + j], so fold the pairs and halve the multiplies.
      let acc = h[mid]! * buf[c]!;
      for (let j = 1; j <= mid; j++) acc += h[mid + j]! * (buf[c - j]! + buf[c + j]!);
      out[at + made] = acc;
      made++;
      this.#emitted++;
    }
    // Keep only what the next output can reach: from its centre - mid on.
    const keepFrom = 2 * this.#emitted - mid - this.#bufStart;
    if (keepFrom > 0) {
      const keep = Math.max(0, this.#bufLen - keepFrom);
      this.#buf.copyWithin(0, keepFrom, keepFrom + keep);
      this.#bufLen = keep;
      this.#bufStart += keepFrom;
    }
    return made;
  }
}

/** Whole-buffer convenience: ceil(N/2) samples at half the rate. */
export function decimateBy2(x: Float32Array): Float32Array {
  const d = new Decimator2();
  const out = new Float32Array(Math.ceil(x.length / 2));
  const made = d.push(x, out, 0);
  d.finish(out, made);
  return out;
}
