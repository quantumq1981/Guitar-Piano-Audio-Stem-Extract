/**
 * Scaling a segment to unit standard deviation before inference, and back after.
 *
 * ## Why this is not a no-op, and not a tone control either
 *
 * The htdemucs graphs this project ships normalise every segment themselves — read
 * off the pinned file, not assumed:
 *
 * ```
 *   mean  = ReduceMean(mix)                        over channels × 343,980 samples
 *   std   = sqrt(mean((mix − mean)²) · N/(N−1))    the unbiased estimator, as torch.std
 *   x     = (mix − mean) / (std + 1e-5)
 *   stems = time_branch · std + mean + spectral_branch
 * ```
 *
 * So a scalar g applied before the model cancels on the way out — with one exception.
 * ε does not scale. Dividing the input by g is algebraically identical to running
 * with ε/g:
 *
 * ```
 *   (g·x − g·m) / (g·σ + ε)  ≡  (x − m) / (σ + ε/g)
 * ```
 *
 * and that is the entire mechanism. This pipeline fed raw audio, where σ ≈ 0.1, so ε
 * acted at 1e-4 of the signal. Upstream demucs scales to unit std first, where it acts
 * at 1e-5 — which is where the weights were trained.
 *
 * Measured against the ε → 0 limit on real music [M]: raw scores 50.1–75.3 dB SNR per
 * stem, this scaling scores 74.4–100.2 dB. About 25 dB, which is the 20 dB per decade
 * of ε/σ the algebra predicts.
 *
 * ## Per segment, not per track
 *
 * ε is relative to each segment's own σ, so only a per-segment gain puts it at 1e-5
 * everywhere. Both were measured. On a chunk 18.4 dB quieter than its track, a
 * whole-track gain scores 43.2–81.8 dB while a per-segment gain scores 61.4–100.3 —
 * better by the chunk's own level offset, as the algebra says it must be. Scaled down
 * another 60 dB, the whole-track gain collapses to −15.3 dB and the per-segment one is
 * unchanged to the digit: this is scale-invariant by construction, and that invariance
 * is what `separate()` gains. Per segment also needs no pre-pass over the source,
 * which the streaming and resume paths would both have to pay for.
 *
 * The obvious worry — two overlapping chunks seeing different gains, so the overlap-add
 * cross-fade smears two different operating points — was measured and is not real. In
 * the shared region two consecutive chunks agree to 19.4/21.8/−33.5/17.1/7.6/0.4 dB per
 * stem, and those figures are IDENTICAL for raw, per-chunk, whole-track and the ε → 0
 * limit. Chunk-boundary disagreement comes from the model seeing different context; the
 * input scale moves it by nothing at all. It is what the cross-fade is for.
 *
 * ## What is deliberately not copied
 *
 * Upstream also subtracts and re-adds the track's DC (`sources + ref.mean()`), which
 * puts the mixture's DC on all six stems: +4.0e-5 each, −67 dB re mix, and a sum-mean
 * residual going from −6.67e-5 to −3.09e-4 [M]. That is an error 15 dB larger than the
 * one being fixed. Only the scale is taken.
 */

/** Below this the segment is silence or denormals; scaling it would amplify nothing. */
const MIN_USABLE_STD = 1e-12;

export interface SegmentScale {
  /** Multiply the input by this before inference. Exactly 1 when scaling is skipped. */
  readonly gain: number;
  /** Multiply every output sample by this afterwards. Exactly 1 when gain is 1. */
  readonly inverse: number;
  /** The segment's own unbiased standard deviation, for logs and tests. */
  readonly std: number;
}

const IDENTITY: SegmentScale = { gain: 1, inverse: 1, std: 0 };

/**
 * The unbiased standard deviation of a whole segment, over every channel and every
 * sample — including the zero padding of a short final chunk, because the graph's own
 * normalisation includes it too, and the point is to make the graph's internal std
 * land on 1.
 *
 * Accumulated in float64 in a fixed order, so a resumed run computes the same value
 * from the same bytes and stays bit-identical.
 */
export function segmentStd(input: Float32Array): number {
  const n = input.length;
  if (n < 2) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += input[i]!;
  const mean = sum / n;
  let sq = 0;
  for (let i = 0; i < n; i++) {
    const d = input[i]! - mean;
    sq += d * d;
  }
  return Math.sqrt(sq / (n - 1));
}

/**
 * The gain to apply to `input`, and the one to undo it with.
 *
 * Returns the identity for silence, for a segment too short to have a standard
 * deviation, and for a non-finite one — a NaN in the source must not turn into a NaN
 * gain that silences the whole run. The caller is left feeding exactly what it read,
 * which is what this pipeline did before.
 */
export function segmentScale(input: Float32Array): SegmentScale {
  const std = segmentStd(input);
  if (!Number.isFinite(std) || std < MIN_USABLE_STD) return IDENTITY;
  return { gain: 1 / std, inverse: std, std };
}

/** Multiplies in place. A gain of exactly 1 is skipped, so no sample is touched. */
export function scaleInPlace(buffer: Float32Array, factor: number): void {
  if (factor === 1) return;
  for (let i = 0; i < buffer.length; i++) buffer[i]! *= factor;
}
