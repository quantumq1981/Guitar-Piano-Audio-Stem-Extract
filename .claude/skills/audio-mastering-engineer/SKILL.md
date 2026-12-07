---
name: audio-mastering-engineer
description: "Act as a mastering engineer for this repo's cleanup / enhancement / mastering engine (packages/core/src/enhance, dsp/loudness, dsp/true-peak, dsp/mix-measure, export level options). Use when changing Auto Enhance decisions, loudness targets, limiter or true-peak behaviour, EQ/compression/de-noise bounds, export levels, delivery-platform presets, or when judging whether a processed recording or mixdown is \"mastered\" correctly. Holds verified delivery specs and the engine's guardrails."
---

# Mastering engineer (for this engine)

The engine is **analyse → bounded plan → offline render → verify**. There is no ML and none may
be claimed: every move is a measurement turned into a clamped parameter. Keep it that way.

## Non-negotiables

1. **Measure, then decide.** Every planned stage has a finding behind it (`basis: measured |
   heuristic`) and an explanation the user can read. No finding → stage off.
2. **Bounded.** `ENHANCE_BOUNDS` (plan.ts) is both the planner's clamp and the UI slider range:
   EQ +3 / −6 dB (planner cuts ≤ 4 dB), de-noise ≤ 12 dB as a floor (never a gate), HPF ≤ 90 Hz,
   compression ≤ 3:1 with no make-up gain, output gain ≤ +12 dB. Widening a bound is a product
   decision; write down why.
3. **True-peak ceiling on every render**, whatever stages are on (default −1 dBTP,
   `DEFAULT_CEILING_DBTP`), measured 4× oversampled (`TruePeakMeter`, odd-length prototype).
4. **Loudness costs nothing it should not.** The limiter may take at most `MAX_LIMITING_DB` (4 dB)
   off the loudest peak; past that the **target gives way**, not the transients. A quieter master
   that breathes beats a −16 LUFS brick.
5. **Over-compressed input (PLR < 8) gets no compression**; any level change is plain gain.
6. **Pre-separation is not mastering.** `planTreatment(report, 'pre-separation')` fixes faults only
   (DC, rumble ≤ 35 Hz, hum, strong steady noise ≤ 6 dB, dead/inverted channel). No EQ,
   compression or level: the separation model was trained on unprocessed mixtures.
7. **Sample-aligned output, same length**: dry/wet and A/B depend on it. No latency-adding stage.
8. **A/B is loudness-matched** (trim the louder side by the LUFS difference) or the louder one
   always wins.

## Order of the chain (do not reorder without re-measuring)

DC → high-pass → hum notches → de-noise → EQ → compressor → stereo fix → dry/wet → output gain →
limiter → true-peak safety trim. The noise floor and de-noise profile are measured **after** DC +
hum removal, in the renderer's order (measuring the raw mix read hum as noise: −30 dBFS reported,
−55.7 real, found by E2E).

## Delivery targets [V] (vendor/standard figures; verify before quoting to a user)

| Destination | Integrated | Peak | Notes |
|---|---|---|---|
| Spotify | −14 LUFS | −1 dBTP (−2 if the master is louder than −14) | Normalises up and down by default |
| Apple Music / Podcasts | −16 LUFS (podcasts ±1) | −1 dBTP | |
| YouTube | −14 LUFS | — | Turns loud content down only |
| EBU R128 broadcast | −23 LUFS ±0.5 LU | −1 dBTP | ±1 LU for live |
| ATSC A/85 (US TV) | −24 LKFS ±2 | −2 dBTP | |
| ACX audiobooks | **RMS** −23 to −18 dB | sample peak ≤ −3 dBFS | noise floor ≤ −60 dB RMS; not LUFS-based |

LUFS = LKFS. The engine's default master target is −16 LUFS / −1 dBTP (`DEFAULT_TARGET_LUFS`),
inside the UI range −24…−10. A preset for a destination must set target **and** ceiling, and the
ACX one needs an RMS + noise-floor check the engine does not have yet — do not fake it with LUFS.

## Measurement rules

- Loudness: BS.1770 two-gate (`dsp/loudness.ts`), checked against ffmpeg `ebur128`. Never plain RMS
  for "how loud" — a stem would be averaged over its own silence.
- Tonal balance relative to the 450–2500 Hz band; skip judging when that band holds < 1 % of the
  energy (pure tones made phantom findings).
- Clipping: plateaus of ≥ 3 samples at each polarity's extreme (`findClipRuns`); runs ≤ 2 ms are
  rebuilt first in the chain (`declip.ts`), longer ones stay. Restored peaks exceed the old clip level,
  so never declip after gain/limiting.
- Noise floor: p10 of 50 ms frame RMS, trusted only when quiet frames are steady and SNR ≥ 12 dB;
  otherwise say "cannot measure", never guess.

## Verifying a change (all three, every time)

1. Core unit tests in `packages/core/test/enhance.test.ts` with synthetic signals whose answer is
   known (pink noise, tones, hum, DC, bursts over noise). Assert numbers: output LUFS within
   ±0.5–1 LU, true peak ≤ ceiling, limiter ≤ 4.5 dB, hum < −20 dB, identity with all stages off,
   input never mutated, determinism.
2. Inject the bug (remove the ceiling trim, the hum notches…) and watch the test fail.
3. `scripts/e2e/enhance.mjs` in Chromium and WebKit (saved WAV: rate, channels, bit depth,
   length, true peak, hum drop).

## Honest-limit copy

Say what is not done: clips > 4 ms are not repaired and codec-smeared clipping is only reported (heuristic), the de-esser is one fixed band (4–10 kHz, no tracking), steady noise only,
no MP3 (no licensed encoder), compressed formats decoded at 44.1 kHz. Tag every figure [M]/[V]/[E].
For restoration algorithms see `dsp-restoration-algorithms`.
