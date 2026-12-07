---
name: dsp-restoration-algorithms
description: "Design and implement audio restoration DSP for this repo's enhance engine — declipping, a dynamic de-esser, transient/click repair, better broadband de-noising — as pure, headless-testable TypeScript in packages/core/src/enhance. Use when adding a restoration stage, when a finding is \"report-only\" and should become treatable, or when asked how to repair clipping, sibilance, clicks or noise. Gives the algorithm, its parameters and bounds, and the test oracle for each."
---

# Restoration algorithms (offline, float64 state, zero added latency)

Constraints from the engine: offline whole-file processing (look-ahead is free), output
sample-aligned and same length, pure functions in `packages/core/src/enhance/`, no runtime
dependencies, NaN/Inf in → zeros out, bounded parameters added to `ENHANCE_BOUNDS`, a finding with
`treatable: true` only once a stage exists. Every new stage: an explanation string, a bypass, and
the three-step verification of `audio-mastering-engineer`.

## Test oracle pattern (use for every stage)

Make clean audio → damage it in a known way → repair → compare with the clean original:
`improvementDb = errDb(damaged vs clean) − errDb(repaired vs clean)`. Assert the improvement AND
that undamaged regions are untouched (bit-identical or < −90 dB change). A repair that also
"improves" clean audio is changing the music.

## 1. Declipping — BUILT 2026-12-07 (`enhance/declip.ts`; what follows is what shipped)

- **Detect**: runs of ≥ 3 samples within 1e-6 of the run's peak magnitude (the analyser's rule);
  mark them as unknown. Skip runs > ~2 ms at 44.1 kHz (≈ 90 samples) — beyond that no method
  restores real signal; say so in the explanation.
- **Repair**: least-squares AR interpolation (Janssen-style). Fit an AR model (order ~32–64,
  Burg or autocorrelation on ~20–40 ms of reliable context on both sides), solve for the missing
  samples minimising prediction error, then **enforce the constraint** |x̂| ≥ clip level with the
  clipped sample's sign (re-solve with those samples fixed at the level if violated).
- **Bound**: max run length, and peak gain of the repaired region ≤ +6 dB above the clip level;
  after repair the true-peak trim still applies (the restored peaks exceed the old ceiling — the
  output stage must leave headroom for them, i.e. declip BEFORE gain/limiting).
- **Oracle**: sine mixtures and pink noise clipped at 0.5 FS; expect ≥ 10 dB error improvement on
  short runs; unclipped regions unchanged.
- **As built [M]**: AR order 64 (32 gave 9.2 dB on coloured noise, 64 gives 15.5, 96 adds < 1 dB),
  3 refits, 10 ms context, runs within one context solved jointly (≤ 40 ms clusters), banded Cholesky
  (O(m·p²)). Detection per polarity, shared with the analyser. 41.7 dB on tones in the browser E2E.
  The repair is cached per Recording in `render.ts` as a patch of the clipped samples (3.4 s for a
  badly clipped stereo minute; a full copy would cost a second buffer of the whole take).

## 2. Dynamic de-esser — BUILT 2026-12-07 (`enhance/deess.ts`)

- **Detector**: band-pass the sidechain at 5–9 kHz (two RBJ sections), compare its envelope with
  the full-band envelope (ratio, not absolute level, so it is level-independent).
- **Gain**: when the band/full ratio exceeds threshold, reduce **only the band** (split with a
  complementary filter pair: band = BP, rest = x − BP, so the sum is exact at 0 dB reduction).
  Attack ~1 ms, release ~40–80 ms, look-ahead ~2 ms (free offline). Max reduction ≤ 8 dB.
- **Oracle** (corrected when built): a vowel with 60 ms bursts of 7 kHz noise. "≥ 4 dB on the
  bursts" and "ratio down to threshold" were both wrong as written: during an "s" the band IS most of
  the signal, so the ratio cannot reach the threshold. Assert instead the band drop ≈ min(max, excess)
  (within 2 dB, never over max), < 0.1 dB on the vowel's harmonic, < −90 dB change between bursts,
  identity at max 0 and on a take without bursts, and level independence.
- **As built [M]**: one RBJ band-pass (Q 1) and the complement x − BP; threshold −6 dB, max 6 dB
  (planner ≤ 8); the finding uses −3 dB and 1–30 % of active time, so bright masters are not flagged.
  E2E saved WAV: 4.2 dB per burst, −132.2 dB between bursts.

## 2b. Clipping smeared by a lossy codec — DETECTED, NOT REPAIRED (`detectLossyClipping`)

- The encoder's low-pass rings around a plateau, so no exact run survives; what survives is a pile-up
  in the |x| histogram just under the near-peak level. Detect that bump (see ARCHITECTURE §2.6 for
  the three conditions); a sine's arcsine distribution also rises toward its peak, which is what the
  "decaying below the bump" condition rejects. Leave out samples at an exact plateau's level so a
  decoder that clamps the overshoot does not hide it. Report only (`treatable: false`): the codec
  discarded the band a repair would need.
- **Oracle**: music clipped ×2/×3, then a 16 kHz brick wall (and real MP3/AAC in the E2E); negatives
  must include clean, limited and pure-sine material, which is where the first two feature ideas
  (peak width, mass above) failed.

## 3. Clicks and crackle

- **Detect**: residual of an AR predictor (order ~20); a sample whose residual exceeds k·MAD
  (k ≈ 6–8) over a local window is a click candidate; group into ≤ 2 ms bursts.
- **Repair**: same AR interpolation as declipping without the magnitude constraint.
- **Oracle**: inject single-sample and 0.5 ms impulses into music; ≥ 15 dB improvement at the
  clicks; no change on a clean snare transient (the false-positive check matters most here).

## 4. Broadband de-noise beyond "steady noise"

Current: STFT N=2048, hop N/4, √Hann, floored Wiener-like gain with a measured profile. Upgrades
in order of value/risk:
1. **Decision-directed a-priori SNR** (Ephraim–Malah style smoothing, α ≈ 0.98) — fewer musical
   noise artefacts at the same reduction.
2. **Minimum-statistics noise tracking** for slowly changing noise (no quiet gap needed) — gate
   the finding on it rather than guessing.
3. Keep the floor (never below −12 dB) and the 3-bin smoothing.
**Oracle**: tone/burst music + pink noise at known SNR; gaps drop ≥ 3 dB but ≤ reduction + 1 dB;
bursts change < 1.5 dB (the existing test, extend it).

## 5. Not here

ML separation/denoise models are a model-artifact change (`model-artifact-change`), with parity
and licence checks — not a DSP stage. MP3 export needs a licensed encoder decision by the owner.

Tag every figure you report [M]/[E]; do not present an algorithm's paper results as this build's.
