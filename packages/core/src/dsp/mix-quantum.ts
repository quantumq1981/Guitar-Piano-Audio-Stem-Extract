/**
 * The arithmetic an audio thread runs for one render quantum: move each stem's
 * gain toward its target, then sum the stems into the output.
 *
 * Pure and allocation-free, so it is unit-testable headlessly and safe to call
 * from an AudioWorkletProcessor, where allocating or blocking causes dropouts.
 *
 * Gains are ramped rather than applied as steps. A fader slammed from 0 to 1
 * between two quanta is a discontinuity, which is audible as a click; spreading
 * the change over ~10 ms removes it. That matches what the AudioBuffer-based
 * player gets from `GainNode.setTargetAtTime(value, t, 0.01)`.
 */

/**
 * The largest gain change allowed per quantum so that a full-scale move takes
 * `rampSeconds`.
 *
 * At 44.1 kHz with the standard 128-frame quantum and a 10 ms ramp this is
 * about 0.29, i.e. a 0 -> 1 move completes in four quanta.
 */
export function gainStepFor(rampSeconds: number, sampleRate: number, quantumFrames: number): number {
  if (!(rampSeconds > 0) || !Number.isFinite(rampSeconds)) throw new RangeError(`rampSeconds must be positive, got ${rampSeconds}`);
  if (!(sampleRate > 0) || !Number.isFinite(sampleRate)) throw new RangeError(`sampleRate must be positive, got ${sampleRate}`);
  if (!(quantumFrames > 0) || !Number.isFinite(quantumFrames)) throw new RangeError(`quantumFrames must be positive, got ${quantumFrames}`);
  const quanta = (rampSeconds * sampleRate) / quantumFrames;
  return quanta <= 1 ? 1 : 1 / quanta;
}

/**
 * Writes into `end` the gain each stem should hold at the END of this quantum:
 * `current` moved toward `target` by at most `maxStep`.
 *
 * A non-finite target is ignored, leaving that stem's gain where it is: a NaN
 * reaching the audio thread would otherwise silence the output permanently,
 * since NaN propagates through every later sum.
 */
export function stepGains(current: Float32Array, target: Float32Array, maxStep: number, end: Float32Array): void {
  const n = current.length;
  if (target.length < n || end.length < n) {
    throw new RangeError(`target and end must hold at least ${n} gains, got ${target.length} and ${end.length}`);
  }
  for (let s = 0; s < n; s++) {
    const from = current[s]!;
    const to = target[s]!;
    if (!Number.isFinite(to)) {
      end[s] = from;
      continue;
    }
    const delta = to - from;
    end[s] = Math.abs(delta) <= maxStep ? to : from + Math.sign(delta) * maxStep;
  }
}

/**
 * Sums `stems` into `out`, interpolating each stem's gain linearly from
 * `gainStart[s]` to `gainEnd[s]` across the quantum.
 *
 * `out[c]` is written, not added to, so the caller needs no clearing pass. A
 * stem with fewer channels than `out` feeds its last channel to the rest, so a
 * mono stem is heard in both ears rather than only the left.
 *
 * Samples are not clamped: the mix can exceed full scale, and it is the sink's
 * job to clamp or the UI's to warn — the same rule the offline `mixdown` and
 * the server pipeline follow, which is what keeps stems summing to the mixture.
 */
export function sumStems(
  out: readonly Float32Array[],
  stems: readonly (readonly Float32Array[])[],
  gainStart: Float32Array,
  gainEnd: Float32Array,
  frames: number,
): void {
  if (stems.length === 0) {
    for (const plane of out) plane.fill(0, 0, frames);
    return;
  }
  if (gainStart.length < stems.length || gainEnd.length < stems.length) {
    throw new RangeError(`Need a gain per stem (${stems.length}), got ${gainStart.length} and ${gainEnd.length}`);
  }
  // Reciprocal of the ramp length, so the inner loop multiplies instead of dividing.
  const perFrame = frames > 0 ? 1 / frames : 0;

  for (let c = 0; c < out.length; c++) {
    const dst = out[c]!;
    // Tracked rather than assumed from `s === 0`: a stem carrying no channels
    // is skipped, so without this the first frames of `dst` could keep the
    // previous quantum's samples and the output would stutter.
    let written = false;
    for (let s = 0; s < stems.length; s++) {
      const planes = stems[s]!;
      if (planes.length === 0) continue;
      const src = planes[c < planes.length ? c : planes.length - 1]!;
      const g0 = gainStart[s]!;
      const slope = (gainEnd[s]! - g0) * perFrame;
      if (!written) {
        for (let k = 0; k < frames; k++) dst[k] = src[k]! * (g0 + slope * k);
        written = true;
      } else if (g0 === 0 && slope === 0) {
        // A muted stem contributes nothing; skip the multiply-add entirely.
        continue;
      } else {
        for (let k = 0; k < frames; k++) dst[k] = dst[k]! + src[k]! * (g0 + slope * k);
      }
    }
    if (!written) dst.fill(0, 0, frames);
  }
}

/**
 * Whether the consumer may start taking frames out of a freshly reset ring.
 *
 * Reading an empty ring is not harmless: every starved frame is counted as an
 * underrun, so a run that simply started before the first disk read landed
 * reports a dropout it never had, and the UI warns about nothing. The consumer
 * therefore waits for `prerollFrames` of audio before its first read of an
 * epoch (a start or a seek).
 *
 * `epochFrames` is how many frames the producer will deliver for this epoch,
 * which is what makes the tail safe: seeking to half a second before the end of
 * a song leaves less than the preroll to come, and waiting for the full preroll
 * would hang. Waiting for whichever is smaller always terminates.
 */
export function primedForPlayback(readableFrames: number, prerollFrames: number, epochFrames: number): boolean {
  const need = epochFrames >= 0 ? Math.min(prerollFrames, epochFrames) : prerollFrames;
  return readableFrames >= need;
}
