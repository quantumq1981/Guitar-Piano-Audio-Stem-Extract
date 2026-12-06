---
name: model-artifact-change
description: "Change, add, re-export, re-quantise or roll back an ONNX model artifact in this repo (the separation graph in packages/core/src/models/registry.ts, the beat model in beat-model.ts, or the experimental mobile graphs), or change anything that alters separation output bits (input scaling, overlap, stem order, session options). Use for \"new model\", \"swap the model\", \"fp16\", \"fold the graph\", \"update the sha\", \"parity\", \"re-export beat model\", \"rollback model\". Encodes the registry + sha256 + parity + all-tiers rule."
---

# Changing a model artifact

**Invariant:** one separation artifact on every tier (server, desktop browser, phone). Since
2026-11-25 that is `HTDEMUCS_6S_STAGE4` (graph + external data). A change is a **new registry
entry**, proven by parity, switched on all tiers in one commit — never an edit in place.

## Procedure

1. **New entry, never an edit.** Add a `ModelArtifact` in `packages/core/src/models/registry.ts`
   with sha256 for **both** the graph and `.onnx.data`, sizes, `browserHeapBytes` only if
   measured, and session options per tier via `graphOptimizationFor` (never hard-coded in a
   runner). Input scaling via `inputScalingFor`. Keep the old entry: rollback is pointing
   `PRIMARY_SEPARATION_MODEL` back, and every loader handles both.
2. **Build reproducibly.** Pinned tool versions (see the `pages.yml` steps). Re-export twice and
   compare sha256: the beat model is byte-deterministic here; a graph that is not must say why.
3. **Parity, measured, against the current primary:**
   ```bash
   node packages/server/scripts/compare-models.ts <reference.onnx> <candidate.onnx> <song> [segments=3] [--candidate-graph-opt disabled]
   ```
   Contract (`stemParity`): each stem ≥ 40 dB SNR **or** error ≤ −90 dB re mix. Read the
   error-re-mix column: a stem ≤ −50 dB re mix measures quietness, not model error. Gate on real
   music and the licence-free fixture (`scripts/mobile_fixture.py`); tone/noise fixtures fail even
   native-vs-native on near-silent stems. The script exits non-zero on failure — never edit the
   threshold to pass. A NaN on any window must fail the stem (Codex #22).
4. **WASM-specific rules.** Anything run by onnxruntime-web needs two-level ReduceMean/GroupNorm
   (`--accurate-reductions`); WASM sums long float32 reductions at 77–81 dB vs 101–107 native.
   Keep `opaque_shapes`, graph optimisation `disabled`, and **never ship `--static-shapes` for
   WASM** (+1.3 GiB buffer reuse). Measure WASM memory as touched pages, not `buffer.byteLength`.
   Session options: `enableCpuMemArena: false`, `enableMemPattern: false`.
5. **Stored runs.** If output bits change for the same input (scaling, overlap, stem order,
   graph), bump `RUN_MANIFEST_VERSION` in `separation/resume.ts` so unfinished runs read
   `unusable` — but **completed** older runs must still open and play (Codex #36,
   `parseStoredManifest`).
6. **Pins elsewhere.** `MOBILE_STAGE4_CANDIDATE` in `mobile-experimental.ts` must match what
   `pages.yml` rebuilds (the deploy fails on mismatch). The beat model pin is `BEAT_MODEL` in
   `beat-model.ts`, separate from the separation registry.
7. **Switch all tiers at once**, then re-run: `npm run pr:check`, the server CLI on a real song
   (`node packages/server/src/cli.ts separate <file> --scope guitar --format wav24`), the resume
   E2E (`scripts/e2e/stage4-resume.mjs`), and `mobile-graph.yml` for parity in CI.
8. **Document** in `CLAUDE.md` and `docs/ARCHITECTURE.md`: sha, sizes, parity table, RTF, peak
   memory, all tagged [M]/[E].

## Do not

- Stamp provenance metadata into an ONNX file: it changes the bytes and breaks every sha pin and
  every stored run's `graphSha256`.
- Copy upstream demucs's `sources + ref.mean()` DC handling: it puts the mixture's DC on all six
  stems (−67 dB re mix), larger than the error it fixes.
- Read a peak memory figure as a residency (the "idle model unload" refusal).
- Change the artifact on one tier only.

## Rollback

Point `PRIMARY_SEPARATION_MODEL` at the previous entry. One line, no data migration: stored runs
carry `graphSha256` and the decision code reads them as `unusable` rather than resuming wrong.
