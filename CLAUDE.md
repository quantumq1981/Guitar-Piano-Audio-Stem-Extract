# CLAUDE.md — working notes for this repository

## Layout
- `packages/core` — pure TS, zero runtime deps. Routing (`capability/routing.ts`), memory budgets (`memory/budget.ts`),
  chunked overlap-add engine (`dsp/chunking.ts`, `separation/engine.ts`), WAV codec, FFT + lead/rhythm heuristic,
  API contract + validators (`api/contract.ts`), job state machine, model registry (`models/registry.ts`).
  Beat grid: `dsp/log-mel.ts` + `dsp/beats.ts`, beat model pin `models/beat-model.ts` (separate from the separation registry).
- `packages/server` — Tier 1: onnxruntime-node runner, FFmpeg adapters, pipeline, file-backed JobStore, FIFO worker,
  node:http API, CLI (`src/cli.ts`). `scripts/` holds measurement tools (mem-probe, compare-models, segment-consistency).
- `apps/web` — Tier 2 React PWA: capability probe, inference worker (onnxruntime-web), server client, stem player, SW.
- Song key: `dsp/key.ts` (core) + `audio/key-analysis.worker.ts`; mix presets in `audio/mix-logic.ts`.
- Progressive playback: `dsp/progressive.ts` (core), `liveWavSource`, feeder live mode, `components/ListenWhileWorking.tsx`.
- Tab Translator Pro (same origin) opens a finished device run straight from OPFS (`device-run/`: `run.json` + `<stem>.wav`, read-only;
  its `app-stems.js`, 2026-12-25). `apps/web/test/tab-translator-contract.test.ts` pins what it reads. No link to it here yet: the
  owner keeps it for own use until the htdemucs weights' licence label and public hosting are settled (Tab-Translator-Pro
  `docs/STEM-SPLITTER-COMPARISON-2026-12-25.md`).
- `packages/core/src/enhance/` — adaptive cleanup/enhance/master engine (analysis → bounded plan → offline render), UI `#enhance`.
- `docs/ARCHITECTURE.md` (design + measured numbers), `docs/API.md` (contract). `scripts/fold_webgpu.py`, `scripts/e2e/`.
- Mobile inference: on-device separation runs in the main app (phones/tablets on the disk path since 2026-11-26); the experimental
  card stays for device tests. `docs/MOBILE-INFERENCE-DEVELOPMENT.md` is the handoff ("Stage V"); read it first.
  `scripts/mobile_graph.py` (PR #12 folding), `scripts/mobile_memory.py` (Stage IV exact memory passes, two-level reductions,
  live-memory simulator; tests `python -m unittest scripts/test_mobile_memory.py`), `scripts/mobile_fixture.py` (licence-free
  six-stem music fixture), `scripts/mobile-webgpu-check.mjs` (Chromium WASM/WebGPU gate), `scripts/measure_input_scale.py` (what a scalar before inference changes, and why), `.github/workflows/mobile-graph.yml`.

## Before opening or updating a pull request (every time)
Codex reviews every PR here, and its 15 findings so far (PRs #16–#42) were all of four kinds that tests
and typecheck had passed: async work outliving its screen (9), one value with two sources (3), NaN
vanishing in a comparison (1), and strings/argv another program parses (2). None was a DSP error. So:
1. `git fetch origin main && npm run pr:check` — typecheck, whole suite, production build, then
   `scripts/ci/pr-risk.mjs`, which names the checklist sections the diff touches (a pointer, not a gate).
2. Work `.claude/skills/pre-pr-review/SKILL.md` for those sections — and §1 for ANY `apps/web/src` change.
   Each real case gets a fix and a test shown to FAIL with the fix stashed.
3. Fill the PR template's "Pre-PR review" lines. Push every commit before opening the PR (they merge in minutes).
Project skills in `.claude/skills/`: `pre-pr-review`, `browser-audio-e2e`, `model-artifact-change`,
`audio-mastering-engineer`, `dsp-restoration-algorithms`, `ios-device-check`. Each cites only code and
measurements that exist in this repo; keep them true when the code moves (they are reviewed like code).

## Commands
- `npm run pr:check` (pre-PR gate, see above) · `npm run pr:risk [base]` (risk scan only)
- `npm test` (vitest, all workspaces) · `npm run typecheck` (tsc 7 strict, per package) · `npm run build:web`
- `npm run models:fetch` → `models/htdemucs_6s-stage4.onnx` + `models/candidate-memory.onnx.data` (gitignored, both sha256-pinned)
- Real separation: `node packages/server/src/cli.ts separate <file> --scope guitar --format wav24`
- Resume E2E: copy the Stage IV pair into `apps/web/dist/models/`, `vite preview --port 4173`, then
  `NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/stage4-resume.mjs http://localhost:4173 <clip.wav> --threads 4`
- Re-vendor / verify the tempo stretcher: `node scripts/vendor-signalsmith.mjs [--check]` (sha-pinned npm release)
- Beat model (export + parity + fixtures): `python scripts/beat_this_onnx.py --model small0 --out <file> [--audio <songs>…] [--fixtures packages/core/test/fixtures] [--reference-out <ref.json>]`
  (pinned versions are in `pages.yml`'s beat step). TS pipeline vs upstream on real songs:
  `node packages/server/scripts/beats-parity.ts <beat.onnx> <ref.json> <songs>… [--wasm [--threads N]]`. Browser E2E:
  `scripts/e2e/beat-grid.mjs` (needs `VITE_MODEL_MIRROR=/__models` and the graph at `dist/__models/<sha256>.onnx`)
- Server-side bench of any ONNX file: `node packages/server/scripts/bench-artifact.ts <model.onnx> <audio> [secs] [threads] [all|disabled]`
- Browser E2E: build web with `VITE_MODEL_MIRROR=/__models VITE_API_BASE=http://localhost:8787`, hard-link the graph to
  `apps/web/dist/__models/<graph sha256>.onnx` and the data to `apps/web/dist/__models/<data sha256>.onnx.data`,
  `vite preview --port 4173`, `stemsplit serve`, then `node scripts/e2e/browser-smoke.mjs http://localhost:4173 <clip.wav> <server-vocals.wav> --server`

## Deploy
- Every pull request runs `.github/workflows/checks.yml`: `npm run typecheck`, `npm test` (the whole suite, so
  `packages/server` and `scripts/ci` too, unlike `pages.yml`'s subset) and `npm run build:web` with the production
  `VITE_BASE`. No path filter but `inbox/**`, and no model artifact is fetched, so it finishes in a couple of
  minutes. Model parity stays in `mobile-graph.yml`, which is slow by nature.
- The workflow installs **ffmpeg** before the tests: `packages/server/test/api.test.ts` drives the real FFmpeg
  adapter end to end, and `ubuntu-latest` (24.04) ships neither `ffmpeg` nor `ffprobe`, so without it that one test
  fails with `ffprobe failed to start: spawn ffprobe ENOENT`. Reproduce locally with
  `PATH=$(dirname $(readlink -f $(command -v node))) node ./node_modules/.bin/vitest run packages/server/test/api.test.ts`.
  This is also why `pages.yml`'s test step covers core + web only.
- Phone-only, free (primary): `.github/workflows/separate.yml` — push audio to `inbox/` (or workflow_dispatch with a path) → matrix job per file
  (`scripts/ci/pick-audio.mjs`, unit-tested) → `cli.ts separate --no-limit` → artifact `stems - <name>` (7 days). Pages workflow ignores `inbox/**`.
- Server origins: `STEMSPLIT_CORS_ORIGIN` is a comma-separated allow-list of the browser origins that may
  call the API (default: the published PWA plus `http://localhost:4173` and `:5173`; `'*'` means any and
  also turns the write guard off — tests and unreachable hosts only). An unsafe method from an origin not
  on the list is `403 origin_not_allowed`. There is no authentication: signed URLs and 128-bit job ids
  carry it, and job creation has nothing to guess, which is what the guard is for. See `docs/API.md`.
- GitHub Pages: `.github/workflows/pages.yml` (Source must be "GitHub Actions"). Build env `VITE_BASE=/<repo>/`, optional repo variable `VITE_API_BASE` (https).
- All web paths must be base-relative (`import.meta.env.BASE_URL`, SW uses registration scope). Never hard-code `/`.
- Pages cannot set headers: `public/sw.js` injects COOP/COEP (`require-corp`) and `main.tsx` reloads once for isolation.
- Phone-only hosting: `deploy/oracle/` (primary; free Ampere A1 VM). `setup.sh` is idempotent: Node 22 (sha256-verified tarball), ffmpeg, Caddy + sslip.io TLS, systemd `stemsplit` on 127.0.0.1:8787 (`serve --host`), iptables 80/443. Users paste `cloud-init.sh` (curl | bash of main). Tested in an Ubuntu 24.04 container (x64, no systemd); not yet on real OCI/arm64.
- `deploy/huggingface-space/` needs a PAID HF plan since July 2026 (free accounts: ZeroGPU Gradio only). PWA `create()` retries 502/503/504 while a sleeping host wakes.
- Production builds without `VITE_API_BASE` have no server (`API_BASE === null`); server-routed jobs are disabled with an explanation.
- Pages also serves experimental `models/mobile.onnx` and the Stage IV `models/candidate-memory.onnx` + `.data` (rebuilt in pages.yml,
  deploy fails unless SHA-256 matches `MOBILE_STAGE4_CANDIDATE` in `packages/core/src/models/mobile-experimental.ts`). Device test:
  experimental card (home → "Device check & diagnostics", or `#diagnostics`) → "Stage IV: load + N windows" (`apps/web/src/inference/mobile-stage4.worker.ts`). The same card has
  "Separate a song on this device": core `separate()` + Stage IV session, stems streamed to OPFS as 24-bit WAV via `wavStemSink`
  (`packages/core/src/codec/stem-wav-sink.ts`); main-app routing is unchanged (phones still go to the server). The page scans
  OPFS on load and after every run (`storedStem` = complete / partial / invalid from the header + size), so a stopped run's
  files can be deleted. It frees old stems BEFORE the quota check: otherwise a phone near its quota fails every retry.
  A run stores the song as `input.f32` + `run.json` first, so a stopped/killed run can **Resume** (core `decideResume`,
  bit-identical; changing the overlap, stem order or graph makes stored runs `unusable`, never wrong).
  Safari Private Browsing (WebKit ephemeral session) rejects `navigator.storage.getDirectory()` with UnknownError
  "unknown transient reason (e.g. out of memory)" while `estimate()` still reports a 1 GiB quota. The card probes
  `getDirectory()` on load and disables the song path with an explanation (measured in Playwright WebKit).
- The card's WASM threads selector (1/2/4, `STAGE4_THREAD_OPTIONS`, default 1; `stage4Threads()` drops to 1 without
  cross-origin isolation and caps at `hardwareConcurrency`). Measured: identical parity at every count; window time on
  4 vCPU 18.0 / 10.1 / 5.7 s (Chromium app) and 17.5 / 9.0 / 5.7 s (WebKit app), touched heap 476-539 MiB.

## Conventions / invariants
- Node runs `.ts` directly (type stripping): **erasable syntax only** (no enums, namespaces, parameter properties); import with `.ts` extensions.
- Business logic goes in `packages/core` and must stay headless-testable. UI/browser APIs only in `apps/web/src/platform|audio|inference`.
- One model artifact everywhere (since 2026-11-25: `htdemucs_6s-stage4`, graph + external data). Changing it = new registry entry
  with sha256 (both files) + parity (`stemParity`: ≥ 40 dB SNR or error ≤ −90 dB re mix; `compare-models.ts` exits non-zero) and
  switching all tiers at once. Session settings per tier come from the registry (`graphOptimizationFor`), never hard-coded.
- Do not abort local runs on Compute Pressure: Chromium's `critical` is CPU utilisation, i.e. our own threads (measured).
- Device runs on phones/tablets go through OPFS (disk path), never in-memory: decode → transfer → worker stores `input.f32` and
  drops it BEFORE creating the session (the two memory phases must not overlap). A new run's stored predecessor counts as free space.
- From-disk mixer E2E: `scripts/e2e/disk-mixer.mjs` (see the status below). The page must be cross-origin isolated or
  `SharedArrayBuffer` is absent and the mixer refuses to start; `vite preview` sets the headers, GitHub Pages needs the SW.
- Enhance E2E: `npm run build:web`, `vite preview --port 4173`, then
  `NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/enhance.mjs http://localhost:4173 [--webkit] [--shots <dir>]`.
- Disk-path E2E: `VITE_MODEL_MIRROR=/__models` build + model under `dist/__models/`, server-CLI references under `dist/__ref/<scope>/`,
  `vite preview`, then `node scripts/e2e/device-disk-run.mjs http://localhost:4173 <clip.wav> [--webkit]`.
- Every job status change goes through `transition()`; never assign `status` directly.
- A stem's sample rate for export is the AudioBuffer's own (`StemPlayer.channelData().sampleRate`), never
  `context.sampleRate` and never `MODEL_SAMPLE_RATE`: the device path builds buffers at the model rate whatever the
  context runs at, while `decodeAudioData` resamples a server stem to the context rate. Picking the wrong one detunes
  the saved file by the ratio (48k vs 44.1k = 8.8%) while in-app playback still sounds right, so it does not show up
  until someone opens the file.
- Tag numbers in docs as [M]easured / [V]endor / [E]stimate. Do not present estimates as facts.
- Per-stem SNR on a stem ≤ −50 dB re mix measures how quiet the stem is, not model error: read `compare-models.ts`'s
  error-re-mix column too (real music, 2026-11-25: fp16w vs fp32 is 39.3 dB at −63.5 dB re mix, error −103.6 dB re mix).
- ORT sessions: `enableCpuMemArena: false`, `enableMemPattern: false` (measured 2.4 GiB vs 4.7 GiB peak).
- Mobile graphs (Stage IV, measured): onnxruntime-web sums long float32 reductions less accurately than native (77-81 vs 101-107 dB
  vs float64); any graph run in WASM needs two-level ReduceMean/GroupNorm (`--accurate-reductions`) to meet the 40 dB contract.
  Gate per-stem parity on the music fixture: near-silent stems of tone/noise fixtures fail even native-vs-native rewrites.
- ORT plans same-size buffer reuse whenever shapes are static and holds dead encoder buffers for the decoder (+1.3 GiB with static
  shapes, +183 MiB even dynamic). Web/Node bindings cannot disable it: keep `opaque_shapes`, graph optimisation disabled, and never
  ship `--static-shapes` for WASM. Measure WASM memory as touched pages, not `buffer.byteLength` (geometric growth slack).
- Inference worker must not install `onmessage` when `self.name` starts with `em-pthread` (ORT thread re-entry deadlock).
- `Worker.terminate()` releases OPFS sync-access-handle locks asynchronously (Chromium, measured): retry
  `NoModificationAllowedError` when reopening a stopped run's files. In Chromium a reload is not a kill (visibilitychange
  fires first); E2E kills use CDP `Page.crash`.
- The MP3s in the repo root are the owner's test material; never commit derived stems (`out/` is gitignored).

## Status (2026-12-25) — hum detector rebuilt; the cleanup engine is also used by Tab Translator Pro

- **`enhance/hum.ts` `detectHum(mono, sampleRate)`** replaces the short-frame test in `analyze.ts`. The old one called 74 of 80
  clean GuitarSet acoustic-guitar takes "50 Hz hum" (the guitar's body modes at ~100/200 Hz) and the plan notched them. Now: narrow
  (0.25–0.5 Hz bins), exact (±0.3 %), steady (20th percentile over time + a 0.25 s sag check, so an 808 tuned to 60 Hz isn't hum).
  0/80 false findings, buzz found in 80/80 down to −40 dB. Severity goes by `levelDb` against p95, not by how sharp the line is;
  under `HUM.audibleDb` (−50) `report.hum` is null. `HumEstimate` gained `levelDb`. Detector, plan, slider bound and notches share `HUM.maxHarmonic` (Codex, PR #49:
  the detector looked further than the notches reach). Numbers: `docs/ARCHITECTURE.md` §2.6.
  Test signals must not be perfectly periodic: a pattern repeating every 1.6 s IS a comb with lines on 50 and 60 Hz.
- **`denoiseChannel` works in place** (one window of state instead of two float64 copies): bit-identical, `denoise-in-place.test.ts`. `sibilantShare` reads
  20 s blocks (280 → 30 MB for a 4-minute song). Don't bring whole-take working arrays back: phones run this.
- **Tab Translator Pro vendors this engine** (its `scripts/vendor_enhance.mjs` copies `enhance/{analyze,biquad,declip,deess,hum,plan,
  render}.ts` + `dsp/{fft,loudness,true-peak}.ts`, types stripped, pinned by commit + SHA-256). These files must keep importing only
  each other at run time; a change here reaches that app only when the script is run again there.

## Status (2026-12-08, latest) — a paused run must never vanish (owner's device report)

Owner, physical iPhone, live build: listening while it worked was fine; leaving the page paused the run as designed,
then "it timed out, and the whole session was lost". Cause, in code: after a stop `refreshStored` scanned OPFS while
the page could still be hidden, and turned a scan that THREW into `null`, and 10 `busy` scans (any non-NotFound
error; `getFile()` does NOT fail on a held lock, measured) into `null` too — so the paused screen said "It paused
before anything was saved", Home listed nothing, and starting again deletes the run. The exact iOS error was not
captured; any transient storage error around the hidden page produces this.

- `platform/stored-scan.ts` `settleStoredRun`: `busy` is never turned into "nothing stored"; a throwing scan counts
  as `busy`; no scans while hidden (`documentWhenVisible`); 10 × 500 ms then 2 s up to ~2 min of a VISIBLE page,
  after which it stays `busy`; a generation token drops superseded scans. Coming back to the page re-scans a busy run.
- `disk-store.ts` `runDirectory`: only NotFound/TypeMismatch (and a `getDirectory()` that rejects, i.e. Private
  Browsing) mean "nothing stored"; other errors are thrown → `busy`.
- Screens: `components/StillSaving.tsx` ("still finishing saving… Nothing is lost" + Check again) on Paused and
  Stems; Home gets a "A paused song · Check again" row instead of nothing.
- E2E `scripts/e2e/stored-scan.mjs` (seeded run; OPFS calls fail with an injected UnknownError for 8 s; a page
  emulated hidden): ALL PASS Chromium + WebKit; on the code before the fix 4 FAIL, incl. "the song is back once
  storage answers" — the old code never recovered it. Tests `stored-scan.test.ts` (6). 651 tests.
- Still open: the in-session "paused → still saving" screen is not driven by an E2E (needs a real run); a physical
  iPhone re-test of leave/return during a run.

## Status (2026-12-07) — listen while it works (progressive playback)

The Working screen of an on-device (disk-path) run offers **Listen while it works** once ≥ 10 s of every stem is on
disk (`canListen`): transport, quick mixes, and a status line — "Plays to the end without stopping", "Catches up with
the separation in about N", "Waiting for the next part…". Closing it, finishing or pausing the run unmounts the card
and closes its player.

- Core `dsp/progressive.ts` (pure): `framesOnDisk`/`commonFrontier` (frames in EVERY stem, from file sizes alone:
  the header already claims the whole song), `productionRate`, `waitBeforePlaySec`, `catchUpSec`, `liveListenStatus`,
  `liveListenLine`. Tests `progressive.test.ts`.
- `platform/wav-source.ts` `liveWavSource`: a fresh `getFile()` per read and per `available()`. **A `File` from OPFS
  is a snapshot that a later write makes unreadable** (Chromium `NotReadableError`, WebKit `NotFoundError`) — also
  BETWEEN `getFile()` and `arrayBuffer()`, so live reads retry with a new snapshot (`STALE_READ_RETRY_MS`). Without
  that the E2E stalled at the start in 2 of 4 runs and 3 of 3 with the retry removed; with it 5 of 5 + 2 of 2 WebKit.
- Feeder live mode (`FeederStart.live`): opens the stems itself, re-reads the frontier ≤ every 250 ms, never reads past
  it and WAITS there (the epoch still spans the song, so the ring underruns and the playhead holds — underrun frames
  do not advance it); posts `available`. `DiskStemPlayer.createLive(dir, stems, names)`, `availableFrames`, seeks
  clamped to the frontier, and `failure`: a feeder error after start now stops playback and is reported (before, the
  ring ran dry and the playhead froze silently — also on the stored-stems mixer).
- One spelling of a stem's file name: `runStemFile` (`inference/device-run-protocol.ts`), used by the run, the store,
  the benchmark card and the listen card. `useSeparation` exposes `diskOutputs` (the run's stems, file order).
- E2E `scripts/e2e/listen.mjs` (dev-server harness `apps/web/e2e/listen.html`: a worker writes 3 stems through sync
  access handles + the real `wavStemSink`, 12 s then 0.5 s/s): offered at 12 s, a double tap opens one player, real-time
  playback, a seek to 19.5 s lands at the frontier, "waiting" with the playhead never past what is written and moving
  at the run's pace, "every part is ready", plays to the end, unmount closes the player, a player that finishes opening
  after the screen left is closed — Chromium and WebKit. Injected bugs (no frontier cap, no unmount check, no double-tap
  guard, no stale retry) each fail it.
- Not measured: a real separation on a phone while listening (CPU contention with a 1-thread run, iOS OPFS reads under
  a writing worker). The card hands over to the stored-stems mixer only by the screen changing (playback stops there).

## Status (2026-12-07) — song key, one-tap mixes (from the StemKit Android-port review)

Source of the ideas: StemKit issue #61 (an Android port of a desktop stem app, by an outside contributor; owner
agreed 2026-12-07; no code public, so ideas only). Taken: key detection with an override, Karaoke/Acapella presets
(plus "No <part>" for players), progressive playback (the status above). Refused: YouTube download (ToS, impossible in a
PWA), a native background service (we have bit-identical resume instead). Their numbers for comparison [V]:
UVR MDX-Net 2-stem ~1.5× song length on a Dimensity 7025 vs our 6-stem Stage IV ~1.6× on an iPhone [M] —
so a 2-stem "quality" model buys nothing; only Spleeter's ~0.2× would, and that stays an owner decision
(one-artifact rule, no parity reference, audibly worse).

- **Key** (`packages/core/src/dsp/key.ts`, pure): tonal stems summed (drums left out, `tonalFiles`) → Hann
  frames of 16384 (≤ 600, spread over the song) → top 40 spectral peaks in 65 Hz–4.2 kHz, parabolic-interpolated
  → 10-cent histogram → tuning offset (circular mean) → 12-bin chroma (each frame votes once) → Pearson vs
  Krumhansl–Kessler, 24 keys. `margin < 0.05` = ambiguous: the UI names the runner-up ("A minor or C major").
  Gates: −80 dBFS RMS, and a frame votes only if its in-range peak is within 30 dB of its strongest line —
  without it a lone 55 Hz bass read as "E♭ major" from Hann leakage (−48 dB; 60 Hz −36 dB) [M]; the stored-stems
  E2E found it. [M] 0.5–0.9 s per song in Node (8 songs, full mixes); runs in `audio/key-analysis.worker.ts`
  automatically when a mixer opens (no download). All 24 synthetic cadences correct, ±35 cents detune found.
  Real songs: plausible and stable, but no independent ground truth was available here (relative/fifth-related
  confusions are the known failure; 3 of 8 owner songs read ambiguous).
- **UI**: `PracticeControls` key line "Song in A minor · you hear C minor" (follows the semitone stepper) and a
  picker (Detected / Most likely 3 / All 24). Override is per screen, NOT persisted (a stray file in an OPFS run
  directory reads as an unfinished run; a store like `beats.json` is the way if wanted). `use-song-key.ts` tags
  the estimate and override with the stems they belong to (`keyFor`), so a new song never shows the old key.
- **Presets** (`audio/mix-logic.ts` `presetsFor/applyPreset/activePreset`, `components/MixPresets.tsx`): solo/mute
  only, faders keep their levels; the lit preset follows hand-made changes. Both mixers.
- E2E: `stem-mixer.mjs` (harness now has a vocal stem; key A major, +3 st, override, presets; `--no-beats` skips the
  model parts) and `waveform-marks.mjs` (key worker over OPFS declines to guess; presets) — Chromium and WebKit.
  An injected "estimate beats override" bug fails the E2E. 627 tests.

## Status (2026-12-06) — adaptive cleanup / enhancement / mastering (`#enhance`)

A second, independent tool on the home screen: **Clean up & master a recording** (`#enhance`). One mono or stereo
take, recorded (MediaRecorder, voice processing off, meter, interruption keeps the take) or imported/dropped, then
analyse → Auto Enhance → A/B (loudness-matched, one clock) → per-stage bypass/adjust, undo/redo, dry/wet, reset →
WAV 16/24-bit at the processing rate. Nothing is uploaded. Design and guardrails: `docs/ARCHITECTURE.md` §2.6.

- Core `packages/core/src/enhance/`: `analyze.ts` (findings carry `basis: measured | heuristic` and `treatable`),
  `plan.ts` (`ENHANCE_BOUNDS` = the UI slider ranges; `planTreatment(report, 'master' | 'pre-separation')`),
  `render.ts` (offline, zero-latency chain; the true-peak ceiling is enforced on EVERY render), `history.ts`,
  `limits.ts` (input limits + mic error copy), `biquad.ts` (RBJ). Tests `packages/core/test/enhance.test.ts` (32).
- Web: `audio/enhance.worker.ts` + `enhance-client.ts` (worker holds the original; re-render sends settings only),
  `audio/enhance-io.ts` (WAV via core codec at its own rate; other formats via OfflineAudioContext at 44.1 kHz),
  `audio/mic-recorder.ts`, `audio/ab-player.ts`, `components/Enhance.tsx`. Core flow gained `Nav`/`Screen` `'enhance'`.
- **Pre-separation**: "Split the cleaned version into stems" renders the `pre-separation` plan (DC, rumble ≤ 35 Hz,
  hum, strong steady noise ≤ 6 dB, dead/inverted channel; no EQ/compression/level) and hands the WAV to `chooseFile`.
- Invariants: the noise floor and the de-noiser's profile are measured AFTER DC + hum removal (the renderer's order);
  measuring the raw mix read hum as "background noise" (found by the E2E: −30 dBFS reported, −55.7 real). Tonal
  balance is not judged when the 450–2500 Hz reference band holds < 1 % of the energy.
- Lifetime invariants (Codex, PR #42): a mic start is in `recorder` BEFORE the permission prompt and `MicRecorder.cancel()`
  stops a stream granted later; a load re-checks `sessionGen` after decoding; Save exports only when
  `rendered.settings === history.present` (an edit invalidates an in-flight render at once, not after the debounce).
  `enhance.mjs` pins all three (each fails on the code before the fix).
  Found by running `pre-pr-review` on its own branch: Split re-checks `sessionGen` after its render (a new file
  meanwhile got the old session's "disposed" error), `runRender` takes the recording's rate, never the
  context's, and the processing-error notice is shown before Auto Enhance too (a Split failure was invisible).
- E2E `scripts/e2e/enhance.mjs` (import, findings, Auto Enhance, play, A/B, bypass/undo, saved-WAV checks incl.
  hum −44.9 dB and true peak, reset, silent/garbage files, fake-device mic take, mic denied, split hand-off):
  ALL PASS in Chromium and WebKit (WebKit skips the mic parts). `--shots <dir>` writes phone + desktop screenshots.
- Measured [M]: 60 s stereo 44.1 kHz analyses in 1.2 s, renders (hum + de-noise + output) in 3.0 s (Node, 1 core).
- **Declipping [2026-12-07]** (`enhance/declip.ts`, stage `declip`, first in the chain, in both plans):
  `findClipRuns` (per polarity: lopsided clipping counts) is the ONE detector — the analyser's finding and
  the repair read the same runs. Least-squares AR(64) interpolation, 3 refits, banded Cholesky, active-set
  constraint |x̂| ≥ clip level, ≤ +6 dB; runs > `maxRunMs` (0.5–4 ms, default 2) stay as recorded.
  [M] error over clipped samples −15.2…−16.9 dB on coloured noise, −41.7 dB on tones (E2E, saved WAV);
  0.6–3.4 s per stereo minute, so `render.ts` caches the repair per Recording object (WeakMap; the worker
  holds one per take) as a PATCH of the clipped samples only — a full copy would be ~460 MB for a 20-min
  48 kHz stereo take. A test injecting a wrong patch fails (0.89 max diff).
  Order 32 gave only 9.2 dB on noise; 64 is the measured knee (96 adds < 1 dB). Tests: `declip.test.ts`
  (7) + render/plan cases in `enhance.test.ts`; `enhance.mjs` "Clipped take" ALL PASS Chromium + WebKit.
  Not detected: clipping smeared by a lossy codec afterwards (no exact plateau).
- **De-esser + codec-smeared clipping [2026-12-07]** (one PR). `enhance/deess.ts`: stage `deess` after EQ, master
  plan only; band = RBJ band-pass (Q 1), rest = x − band, so it is exact where nothing is reduced; detector =
  band/full power ratio (level-independent), `sibilantExcess` shared by renderer and analyser. The static EQ
  sibilance bell is gone. The FINDING is stricter than the TREATMENT (−3 dB, 1–30 % of active time vs −6 dB):
  at −8 dB, 7 of 8 real masters were flagged. `detectLossyClipping` (declip.ts) reports `clipping-encoded`
  (heuristic, not treatable) from a histogram pile-up under the near-peak level; it masks every sample AT an
  exact plateau's level (runs ≥ 3 and their 1–2-sample stubs) and runs regardless of exact clipping, because the
  browser's MP3 decoder clamps overshoot at ±1 and adds exact plateaus over smeared ones (found by the E2E: the
  real MP3 fixture showed only `Clipping` before that). Tests `deess-lossy.test.ts` (10); `enhance.mjs` "MP3"
  and "Sibilant take" sections ALL PASS Chromium + WebKit. Measured numbers: `docs/ARCHITECTURE.md` §2.6.
  `bandOf` copies with a loop: `Float32Array.from(c, fn)` made the finding 1.0 s per stereo minute, now 0.24 s.
  Open: an intermittent WebKit timeout at the clipped take's analysis heading (seen twice, not reproduced in
  six later runs); `enhance.mjs` now prints the screen and page errors when it happens.
- Not done: MP3 export (no licensed encoder), live monitoring, a physical-phone run, repairing codec-smeared clipping.

## Status (2026-12-05) — beat grid, click and bar loops (review item #9), now in both mixers

The from-disk mixer gains a **Beats** card under the tempo card (`components/BeatControls.tsx`): "Find the beats"
(explicit, because it downloads 10.5 MB once), then BPM and meter, a click with its own level, and "loop 1/2/4/8 bars
from here". The grid is stored as `beats.json` beside the stems, so it is found once per song and deleted with them
(a new run removes the whole directory).
**Count-in [2026-12-05]**: one bar of clicks on every `play()`, IN the ring as a lead-in region of the epoch (core
`countInFor`), so it is sample-locked to the song and goes through the stretcher with it (one bar = 2.0 s at 1×,
4.0 s at 0.5×, measured). Local tempo (median of 4 intervals) and the song's meter; phase-aligned when a beat is
within one beat of the start, so the count runs into the next beat and the accent falls on the song's "one" even
mid-bar; otherwise a plain bar. The playhead holds at the start through it (`epochSongFrame`). The song click and the
count-in share the click lane: the lane's gain is the click's level when on, else the count-in's while the epoch has
one, and the feeder writes the song part as silence when the click is off (`FeederGrid.songClick`) — a lane gain alone
cannot tell the two apart. E2E Part B taps the output with an AnalyserNode: audible with the click off at 1× and 0.5×,
silent at level 0 (re-checked by injecting "count-in gain follows the click"). Two measurement traps found there, not
product bugs: the analyser's 46 ms window still holds pre-pause audio for the first ~75 ms, and at 0.5× the
stretcher's window pre-rings the song's first onset ~25 ms before the count-in ends (0.144).
**In-memory mixer gets the practice tools [2026-12-05]**: `StemMixer` (server stems, desktop device runs) now runs
the same `DiskStemPlayer` engine as stored stems, fed from float32 WAV Blobs encoded from the StemPlayer's buffers
(`wavFileSource` reads them by slice like OPFS files), so tempo/key, beats, click, count-in, loops and bar lines are
one implementation on both screens. Cost: a second copy of the audio [E: ~508 MB for six 4-min stems], desktop only
(phones are on the disk path). The StemPlayer is paused once the synced engine is ready and only renders if it cannot
start (then the old transport and a one-line note). Shared pieces: `audio/use-practice.ts` (stretch, loop, seek that
drops a loop it leaves, click, count-in, marks), `components/SyncedTransport.tsx`, `audio/beat-grid-store.ts`
(`opfsBeatGridStore` beside stored stems; `memoryBeatGridStore` per player, NOT written into OPFS, where a stray file
in the run directory would read as an unfinished run). Beat finding needs 44.1 kHz stems; server stems are decoded at
the context rate, so on a 48 kHz device the card says so instead of offering the button. E2E
`scripts/e2e/stem-mixer.mjs` drives the real component over a real StemPlayer (dev-server harness
`apps/web/e2e/stem-mixer.html`, the model served by `page.route` in place of the Pages URL): one engine at a time,
0.50 s/s at 50 %, 120 BPM found, bar lines, a 2-bar loop stays inside, count-in holds 2 s — Chromium and WebKit.
Trap: Playwright's `fill('0')` on a range input does not fire React's `onChange` (`fill('0.1')` does; a real click at
the left edge does) — the script sets the value through the native setter instead.
**Self-check covers the new audio-thread work [2026-12-05]**: the `#diagnostics` mixer card now also plays its
synthetic stems at 50 % / +3 st (the stretcher's WASM inside the worklet; the playhead must run 0.5 s/s) and with a
count-in over a synthetic 120 BPM grid (the playhead must hold one bar), because those are the parts a phone could
differ on and the card is the only thing a phone runs without stored stems. `disk-mixer.mjs` Part C asserts both lines
(Chromium, WebKit: 0.50 s/s, held); an injected "count-in ignored" fails it.
**iOS Simulator [M, 2026-12-06]**: the card on the live Pages build (deploy of PR #40's merge) in iOS Safari
(Limrun cloud simulator, normal tab): "Works on this device" — 44 100 Hz context, 3 stems on one clock, end reached,
**stretcher 0.50 s/s at 50 % / +3 st, count-in held one bar, 0 dropouts**. So the stretcher's WASM instantiates
inside an iOS AudioWorklet. **Physical iPhone [M, 2026-12-06]**: the owner ran the same card on their iPhone (Safari,
same live build, on cellular): "Works on this device" — 44 100 Hz, 3 stems on one clock for 1.20 s, end reached,
**stretcher 0.49 s/s at 50 % / +3 st** (0.50 expected, inside the card's ±0.1), **count-in held one bar, then 1.60 s,
0 dropouts**. So tempo/key and the count-in run on real iPhone hardware, not only in the simulator. Still not measured
on iOS: threaded beat finding (needs stems on the device; the separation model's WASM runs there at 1 thread) and a
real song through the from-disk mixer at reduced speed for minutes (the card plays 4 s stems).
**Bar lines on the waveforms [2026-12-05]**: core `waveformMarks` places a line per bar in bin units, thinned to every
2nd/4th/8th… bar until lines are ≥ 8 of the 160 bins apart (~7 px on a 140 px phone row; 4 bins read as a texture in
the screenshot), plus the loop's span. `StoredStems` keeps the grid it gets from `BeatControls` and draws both on every
row. E2E: `scripts/e2e/waveform-marks.mjs` seeds a finished run + `beats.json` straight into OPFS (no model needed) and
checks positions, the loop span and its removal (Chromium and WebKit, `--shot` for a screenshot).

- **Model**: Beat This! `small0` (MIT code and weights), exported by `scripts/beat_this_onnx.py` from a sha256-pinned
  checkpoint (TorchScript exporter: torch 2.15's dynamo exporter fails on it), opset 17, dynamic time axis. Pinned as
  `BEAT_MODEL` (`models/beat-model.ts`, 10 499 466 bytes, sha `f51d84d4…d73f0`), byte-deterministic across re-exports
  here. **NOT portable to GitHub runners [M, 2026-12-07]**: the first deploy after PR #38 (run 47526636535) rebuilt
  it byte-identical, but only 2 of the 8 deploys 2026-12-05..07 did; the other 6 shipped the site WITHOUT it (the
  step is `continue-on-error`), so the live beat tools 404'd. Since this PR, `pages.yml` reuses a verified copy:
  Actions cache keyed on the sha → the copy the live site serves → a rebuild, each checked against the pin before
  it is deployed. Until one deploy verifies a copy, a deploy may still miss it; re-running the Pages workflow
  ("Re-run all jobs") retries the rebuild.
  small0 over final0 [M]: 10.5 vs 83.1 MB, same median tempo on all eight songs, beat F 0.906–1.000 between them.
- **Split of work** (the graph is the only part needing a runtime): core `dsp/log-mel.ts` (torchaudio-exact log-mel:
  Slaney mel, no area norm, `normalized="frame_length"`, reflect centre pad, `log1p(1000x)`; matches torchaudio to
  3.4e-5 on the fixture) and a streaming 2:1 Kaiser decimator (≥ 90 dB at the new Nyquist; NOT soxr, which is why
  parity is judged on beat times). Core `dsp/beats.ts`: upstream's chunking (1500 frames, border 6, last chunk pulled
  back, `keep_first` = earliest chunk wins), minimal postprocessing bit-for-bit (pinned to upstream on the licence-free
  fixture), `analyseBeats` (stems → mono sum → decimate → model → grid), grid parsing, tempo/meter, loop and click maths.
- **Parity [M]**: ONNX vs PyTorch logits ≤ 7.5e-5, beat times identical, 8 songs. Whole TS pipeline + onnxruntime-node vs
  upstream (soxr + torchaudio): beat F ≥ 0.996, downbeat F ≥ 0.9925, same frame counts. The same with the graph in
  onnxruntime-web WASM (`--wasm`): identical F on every song — the WASM-reduction issue of the separation graph does not
  bite here. **Threads [M, 2026-12-05]**: 40.3 / 19.2 / 11.6 s of model time at 1 / 2 / 4 threads (267 s song; 162 s:
  25.6 / 12.6 / 7.8 s), same F. The worker now asks `beatAnalysisThreads` (≤ 4, one core left for audio, 1 without
  isolation) and installs the shared-memory cap (1 GiB, then 768 MiB); a threaded start that fails before its session
  exists is retried once on one thread in a new worker (ORT fixes the thread count per module instance). The heap is
  the model's: 610–620 MiB touched at any thread count, arena/mem-pattern/graph-opt make no difference — the same
  order as the separation graph. `beat-grid.mjs` checks the session's thread count in Chromium and WebKit. Browser (Chromium and WebKit,
  real worker + cache + sha check) on a synthetic 120 BPM song: 120.00 BPM, 41/41 beats on the grid, 11/11 downbeats.
- **Tracked on the stems' SUM, not the drums stem** (a deliberate deviation from the review): the model was trained on
  mixtures, a song without drums would get nothing, and downbeats need harmony — measured in the browser E2E: with
  accents but one sustained chord, EVERY beat came back as a downbeat; a chord change per bar fixed it (11/11). Not
  measured on real separated drums stems.
- **Click**: an extra ring lane (the mixer always allocates stems + 1, 0.7 MB), rendered by the feeder from the beat
  TIMES (`renderClick`, identical however a range is split), on the unpitched bus so it follows tempo and is never
  transposed. It drifts with the band because it is the band's beats, not a BPM.
- **Loop**: not a seek per wrap. A looping epoch is endless (`ENDLESS_EPOCH_FRAMES`) and the feeder maps epoch frames to
  song frames with `songRunAt` (reads never cross the wrap), so the wrap is sample-accurate and gapless; the playhead
  maps back with `songFrameAt`. Setting/clearing a loop IS a seek (the ring already holds 2 s of what followed); an
  epoch that starts past the loop's end plays on (`loopApplies`). Loops start on tracked downbeats; past the last one
  the final bar length repeats, clamped to the song.
- **Verified**: 528 tests (503 at PR #38); `disk-mixer.mjs` Part B now loops 2.0–2.5 s at 1× and 0.75× with the click lane on —
  position stays inside, 3–4 wraps in 2 s, 0 underrun — Chromium and WebKit; Part A still 145.6/145.9 dB.
- Also fixed (Codex on PR #38): the stretched path counted underrun silence as song progress (`#fed += adv`), so a
  storage stall ran the playhead ahead and could end the epoch early. Now `got + (adv - want)`; regression test
  reproduces the review's 47 977-of-10 000 case.

## Status (2026-12-04) — tempo and key change (review item #8)

The from-disk mixer plays at 50–150 % speed and −12…+12 semitones (`PracticeControls` under the transport in
`StoredStems`). Speed and key are independent; drums are never transposed.

- **Stretcher**: Signalsmith Stretch 1.3.2 (MIT), vendored from npm by `scripts/vendor-signalsmith.mjs` (tarball and
  module sha256-pinned; `--check` verifies the committed `apps/web/src/audio/vendor/signalsmith-stretch.js`). Only the
  emscripten factory is kept: the package's own AudioWorkletNode reads from its own buffers, which would break the
  ring's single-cursor sample-lock, so the stretcher runs INSIDE `mixer.worklet.ts` through the raw C API
  (`stretch-engine.ts`). The C API holds ONE global stretcher per module instance: one instance per bus.
- **Two buses, not six**: stems are faded and summed into a tonal bus and an unpitched bus (drums; the click later),
  each stretched once (`stretched-mix.ts`, allocation-free, tested headlessly against the real WASM). Consequence: while
  stretching, a fader answers ~0.1 s late. Per-lane keys (StemDeck's "one input per semitone") were not built.
- **Latency model [M]**: input frame heard = frames fed − (inputLatency + outputLatency × rate). Both are 2646 frames at
  44.1 kHz; measured lag within ±15 frames at 0.5–1.5× and −5…+3 st, transposition does not change it (so the two buses
  stay aligned). This lives in ONE place, core `dsp/stretch.ts`; the worklet publishes the heard frame per epoch in a
  separate `StretchParams` shared block (MixRing's layout is untouched — Part A of the E2E pins it independently) and
  the player's `position` reads only that (`playheadFrame`). CPU: 0.3–0.7 % of one core per stereo instance in Node [M].
- **Invariants**:
  - Unity (100 %, original key) takes the old worklet path sample for sample (Part A still 145.6/145.9 dB).
  - Stretch on/off is **latched per epoch**; `setStretch` switches by seeking to the current position. Switching
    mid-epoch would jump the playhead by the latency. Rate/key changes while already stretching are live.
  - After a reset the worklet **preruns** `floor(latency / (rate·quantum))` quanta with the output discarded (~0.2 ms),
    so the first audible quantum plays the seek target instead of 0.1 s of the stretcher filling. The preroll gate
    therefore waits for latency + one quantum of ring audio when engaged.
  - Past the epoch's end the stretchers are fed silence so the tail drains; that is not ring underrun.
  - The player counts seeks to know the epoch its position belongs to: a report from the epoch BEFORE a seek must never
    be added to the new base frame (the feeder bumps the ring epoch asynchronously).
  - If the WASM does not instantiate, `stretchStatus` is `failed`, `setStretch` stays at unity and the card says so.
- **Verified**: core + headless WASM tests (each assertion re-checked by injecting its bug: drums transposed, no prerun,
  reading past the epoch); `scripts/e2e/disk-mixer.mjs` Part E (built worklet, offline: +3 st → 524.5 Hz for 523.3,
  drums stay 220 Hz, click at 0.670 s for 0.667, playhead 1.499 s after 2 s at 0.75×, 0 underrun) and new Part B checks
  (realtime clock 0.499–0.501 s/s at 0.5×, unity switch without a jump, stretched tail ends) — **Chromium and WebKit**.
  On a physical iPhone and the iOS Simulator the self-check passes (2026-12-06). In-memory `StemMixer` got tempo control 2026-12-05.

## Status (2026-12-04) — the review's seven quick wins, worked in order

All seven "worth doing" items of `docs/REVIEW-STEMDECK-2026-12-04.md` are closed. Five were built,
two were refused on measurements that are written up in that doc's last section.

**Built.**
- **REAPER project beside the stems** (`packages/core/src/project/reaper.ts`, `apps/web/src/audio/project-file.ts`).
  Pure string builder; the caller passes the file name it actually saved, verbatim, because two code
  paths naming one file is how a reference drifts. `SAMPLERATE` is the stems' own rate (the
  `stemToWavBlob` trap). A `FILE` path goes through **`quoteReaperPath`, never `quoteReaperString`**:
  REAPER resolves it byte for byte, so collapsing whitespace points every item at a file that does not
  exist, and `stemFilename` really can produce `My  Song - drums (24-bit).wav`. A name holding `"`,
  `'` and a backtick cannot be represented and throws rather than being rewritten. (Codex, PR #35.)
- **BS.1770 two-gate loudness** (`dsp/loudness.ts`) replaces plain RMS in `analyze.ts`: a stem is now
  measured where it is playing, not averaged over its own silence. Checked against ffmpeg `ebur128`.
- **Loudness-targeted export** (`dsp/true-peak.ts`, `dsp/mix-measure.ts`, `ui/flow.ts`'s
  `EXPORT_LEVEL_OPTIONS`): measure → plan → one master gain, with a 4× oversampled true-peak ceiling.
  No compressor or limiter, by choice — stated in the PR. `as-is` stays byte-identical (no target ⇒
  one pass, samples untouched). The prototype must be **odd-length** (centre tap on a sample, so arm 0
  is the identity); an even one reads the analytic worst case 0.17 dB low. The interpolator is gated
  through its own warm-up or an all-zero history rings (+0.97 dB phantom on a DC step). Residual error
  near Nyquist is the 4× *grid*, not the filter: arm ½ genuinely reads 0 at fs/2, which is correct
  reconstruction, so more taps do not help — only more oversampling would.
- **Per-chunk unit-std input scaling** (`separation/input-scale.ts`, `inputScalingFor` in the registry,
  applied in `engine.ts`). Closes Finding 1: raw audio put ε at 1e-4 of the signal where the weights
  were trained at 1e-5. Per-chunk beats whole-track by 18.6 dB on the quietest chunk and stays
  scale-invariant at ×1e-3 where whole-track collapses to −15.3 dB. The overlap-add cross-fade was
  measured, not assumed: consecutive chunks agree in their shared region identically. `run.json` is
  **version 2**, which binds RESUMING only: a stored v1 run reads `unusable` rather than resuming into
  a mixed convention, while a run an older version **finished** still opens and plays
  (`parseStoredManifest`) — it does no more inference, and refusing it would leave intact stems
  reachable by nothing but the Delete button.
- **FFmpeg capability probe** (`encodableFormats` in `ffmpeg.ts`, wired into `POST /v1/jobs` as
  `422 unsupported_format`). Encoding is the last stage, so a host without `libmp3lame` used to fail a
  job after the whole separation ran. It **dry-runs** each format (real filter, codec args, muxer,
  50 ms file) rather than parsing `-encoders`, which would only prove a library was linked. 91 ms for
  all four in parallel, once per process, warmed at startup. A **control run with no filter**
  distinguishes an FFmpeg built without soxr (fails all four, since soxr is in every format's filter)
  from a missing binary or unwritable tmpdir — without it the two are identical. If the control fails,
  every format is allowed: a broken probe must not refuse jobs the server could have run.

**Refused, with the numbers (do not re-open without new evidence).**
- **Six stems even in Quick.** Quick's only benefit is disk — `buildProjection` sums guitar and piano
  into `other`, the graph emits six regardless, and `planFor` has no scope term in `etaSec` — so
  writing six anyway negates the one thing the option buys. 4 min: 339 MB at four stems, 466 MB at
  six; 8 min: six + model = 1061 MB against Safari's 1074 MB quota. Shipped instead: each option
  carries **its own storage figure** (`scopeChoices`, sharing `diskRunBytes` with `planFor` so the row
  and the start button cannot disagree), and the copy now says Quick is irreversible without another
  full run and that six stems cost space, not time.
- **Idle model unload.** `packages/server/scripts/measure-residency.ts` [M]: idle loaded 530–750 MiB,
  idle released 330–650 MiB, 100–290 MiB back per release, peak 1.3 GiB, reload 3.0–3.7 s. The premise
  (1.5–2.4 GiB idle) read a *peak* as a residency. The A1 has 24 GB, Oracle reclaims instances whose
  memory stays under 20% for 7 days (so this works against that tier), and the lease would have to
  span the whole pipeline, not `run()`, because decode and encode await ffmpeg for minutes. Allocator
  tuning (`MALLOC_TRIM_THRESHOLD_`/`MALLOC_MMAP_THRESHOLD_`; glibc stops auto-tuning both when either
  is set) takes peak to 782 MiB and released-idle to 127 MiB but doubles window time to 4.6–5.2 s —
  refused. Worth revisiting only on a genuinely small box, as one `Environment=` line.

456 tests pass (was 289 at the branch's start), typecheck and `build:web` clean. Items 1–3 shipped
as PR #35, items 4–7 plus both Codex findings (the `quoteReaperPath` fix and completed-older-run
access) as PR #36. Both merged 2026-12-04.

## Status (2026-12-04) — external review, the input-scale measurement, and the origin guard
- `docs/REVIEW-STEMDECK-2026-12-04.md`: StemDeck 0.21.0 (an AGPL-3.0 desktop stem app, read in full)
  cross-referenced with this build. **No code is reusable** — it is AGPL and we are MIT — so everything
  taken is an idea re-derived or a published fact. It is ahead on product (tempo/key, beat grid + click,
  sections, per-lane EQ, mastered export, DAW project) and behind on the separation engineering (whole
  mixture in RAM, no streaming, no resume, no parity gate). Its model-licence audit is the most valuable
  part and bears on our open "Banquet (licence)" question.
- **The pre-inference normalisation question is answered, and it is not a no-op [M].** The pinned Stage IV
  graph normalises each segment itself — `(mix − mean)/(std + 1e-5)` with the unbiased std over all
  687,960 samples, inverted on the way out (read off the shipped file, sha256 `a343b853…1110`). A scalar
  before the model therefore cancels *except through ε*: dividing the input by g is exactly running with
  `ε/g`. We feed raw audio at σ ≈ 0.1, so ε acts at **1e-4** of the signal; upstream demucs scales the
  track to unit std first, where it acts at 1e-5 — where the weights were trained. Measured cost of the
  difference: **56.1–80.2 dB SNR, −79.5 to −124.5 dB re mix**, worst on near-silent stems; agreement with
  the ε → 0 limit improves 20 dB per decade of ε/σ, confirming ε is the whole mechanism. That is the same
  order as the fp16-vs-fp32 error Stage IV was built around (39.3 dB at −103.6 dB re mix), and no test
  here could have caught it: the parity gate compares our fp16 graph with our fp32 graph, both fed at the
  same wrong scale. The hypothesis was wrong on two counts — the right transform is std, not peak, and it
  has nothing to do with the fp16 noise floor. **Do not copy upstream's DC handling**: its
  `sources + ref.mean()` puts the mixture's DC on all six stems (+4.0e-5 each, −67 dB re mix, sum-mean
  residual −6.67e-5 → −3.09e-4), an error 15 dB larger than the one being fixed. Reproduce:
  `python scripts/measure_input_scale.py models/candidate-memory.onnx <song> --sweep`.
  Recommended but NOT done, because it changes output bits on every tier: scale each chunk to unit std in
  `separate()` (pure scalar both ways, so the stems-sum identity is exact), then a `compare-models.ts`
  re-run and a version field in `run.json` so stored runs read `unusable` rather than resuming into a
  mixed convention.
- **Origin guard on the server (shipped here).** `corsOrigin` defaulted to `'*'` in `cli.ts` and in both
  Dockerfiles, and `readJson` never looked at `Content-Type`. Together: any page a user visits could
  `fetch(server + '/v1/jobs', {method:'POST', mode:'no-cors', body})` — a simple request, so no preflight
  to refuse, `text/plain` body still parses as JSON — and queue work on their box. The reply is unreadable
  so nothing leaks, but the queue runs one job at a time, so a loop starves the owner. `deploy/oracle`
  already set the right origin; the default and the images were the exposure. Now: `corsOrigin` is a
  comma-separated allow-list (`'*'` still means any, for tests and unreachable hosts), an allowed `Origin`
  is echoed with `Vary: Origin`, and an unsafe method from an origin not on the list gets
  `403 origin_not_allowed`. It rests on the browser setting `Origin` and a page being unable to forge it;
  a client that sends none is allowed, so **a public host still needs an authenticating proxy**, and we
  still have no inbound rate limit. Our rule cannot be StemDeck's `Sec-Fetch-Site: cross-site` refusal:
  our own PWA is cross-site by design (Pages → another host), so only an allow-list separates it from an
  attacker.
- **Refuted, so do not build it [M]:** the AudioWorklet teardown leak their `tempoStage.js` documents
  ("one closed context kept per song load, for good"). Our worklet returns `true` for ever and never reads
  its port, which looks like exactly that bug. Measured in an isolated page, 40 create/close cycles with a
  4.9 MB SAB each, whole-tree RSS, Chromium 158: stop-and-confirm 73.9 MiB, ours 72.8 MiB, one reused
  context 73.5 MiB — indistinguishable, ~1.8 MiB per cycle in all three, and context creation never
  failed. Not measured on WebKit; worth one run only if the mixer is seen growing across songs.
- Review items worth doing next, cheapest first: a DAW project file (`.rpp`) beside the stems; BS.1770
  two-gate loudness instead of `analyze.ts`'s plain RMS (a stem is currently averaged over its own silence
  and bleed); the chunk normalisation above; then tempo/key change (Signalsmith Stretch, MIT) and a beat
  grid (`beat_this`, MIT code *and* weights). The review has the cost/benefit table.

## Status (2026-12-04) — pull-request CI gate, and the from-disk synced mixer
- `.github/workflows/checks.yml` closes the gap below: every pull request now runs `typecheck`, the WHOLE `npm test`
  suite and `build:web`. It installs ffmpeg first, because `packages/server/test/api.test.ts` drives the real adapter
  and `ubuntu-latest` ships neither binary. Verified non-vacuous by injecting a type error and a logic regression.
- **From-disk mixer**: all six stems play together off OPFS, sample-locked, with live faders, for ~5 MB instead of the
  ~508 MB [E] `StemMixer` needs. This is what makes a mixer possible on a phone at all.
  - `packages/core/src/dsp/mix-ring.ts`: `mixRingLayout` + `MixRing`, a single-producer/single-consumer planar ring
    over one `SharedArrayBuffer` — 6 int32 control slots, one float32 gain per stem, then `stems × channels ×
    capacityFrames` of audio. **One cursor pair for all stems**, so they cannot drift: a stem's frame N is at a fixed
    offset from every other stem's frame N, and the write cursor is published with `Atomics.store` only after every
    sample of the block is in place. 2 s of 7 stereo stems at 44.1 kHz is 4.9 MB, and a song ten times longer costs
    exactly the same. `reset()` bumps an epoch (published last, so it carries the zeroed cursors and the new length).
  - `packages/core/src/dsp/mix-quantum.ts`: the audio thread's arithmetic, pure and allocation-free. `sumStems` writes
    on the first contributing stem rather than accumulating into a stale buffer, interpolates each gain across the
    quantum (no zipper clicks), feeds a mono stem's last channel to the rest, and does not clamp. `stepGains` caps the
    per-quantum movement and **holds** on a non-finite target, because a NaN reaching the audio thread would silence
    the output permanently. `primedForPlayback` is the preroll rule.
  - `apps/web/src/audio/`: `mixer.worklet.ts` (audio thread; configured through `processorOptions`, which arrive
    synchronously at construction — a `postMessage` races the first `process()`), `disk-feeder.worker.ts` (reads
    8192-frame blocks from every stem through `wavFileSource` and publishes them as a unit), `disk-stem-player.ts`
    (public API, deliberately the same shape as `StemPlayer`), `use-disk-mixer.ts` (React state + plain-language
    blocker copy).
  - `StoredStems` prefers the synced mixer and keeps the one-at-a-time `<audio>` path as the fallback, saying why when
    it cannot run. Waveform playheads come off the shared clock, so every row shows the same position.
- Invariants this path adds:
  - **An AudioWorklet does not resample.** Unlike `AudioBufferSourceNode`, nothing resamples for it, so the context
    must already run at the stems' rate; `create()` refuses (`context-rate`) rather than play a 44.1 kHz stem at
    48 kHz, 8.8% sharp. The three other refusals are no SharedArrayBuffer, no AudioWorklet, and stems that disagree.
  - `MixRing.totalFrames` is **frames the current epoch will deliver**, not the song's length: the read cursor
    restarts at zero on every reset, so after a seek the song's own length is wrong. The feeder writes it before
    `reset()`. Getting this wrong starves the tail of a forward seek for the rest of the run.
  - The consumer must not read a freshly reset ring before the producer is ahead (`primedForPlayback`, 50 ms): those
    frames are counted as underruns and the UI then warns about a dropout that never happened. Waiting for
    `min(preroll, epoch frames)` is what keeps a seek into the last 0.4 s from hanging.
- `scripts/e2e/disk-mixer.mjs` (Chromium AND WebKit; **Part C** drives the diagnostics card the way a person would):
  **Part A** loads the BUILT worklet asset into an `OfflineAudioContext` over a ring laid out by maths written
  independently in the test, and compares every sample with a mix computed in Node — 145.6 / 145.9 dB, so if core's
  layout and the test's ever disagree the test fails rather than agreeing with itself. **Part B** drives the real
  `DiskStemPlayer` against synthetic stems written into OPFS: one clock, seek both ways, pause, 0 underruns.
  Both regressions above were found by it and each assertion was re-checked by re-injecting its bug.
- WebKit needs `launchPersistentContext`: an ephemeral context refuses `getDirectory()` exactly as Safari Private
  Browsing does. Same convention as `device-disk-run.mjs` and `stage4-resume.mjs`. Installing it in a fresh container
  is `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers npx playwright install webkit` plus `install-deps webkit` (Chromium is
  preinstalled; installing webkit alongside does not disturb it).
- **Device self-check** (`audio/mixer-selfcheck.ts` + `components/MixerCheck.tsx`, on `#diagnostics`): writes three
  4 s synthetic stems to a directory of its own in OPFS, plays them through the real `DiskStemPlayer`, reports the
  four requirements, the context rate, the clock and the ring's underrun counter, then deletes everything. It exists
  because the device the mixer was built for — a phone — is the one Playwright cannot reach, and until now the only
  way to try the mixer there was to download the 130 MB model and separate a song first.
- Measured 2026-12-04, all three engines, same build [M]: Chromium 158, Playwright WebKit 26.6 (Safari engine), and
  **iOS Safari in the iOS Simulator** (Limrun cloud simulator, app served over HTTPS from a throwaway static host
  with COOP/COEP, since Pages only serves main). Every one: 3 stems on one clock, seek to the last 0.3 s reached the
  end, **0 dropouts**, context 44 100 Hz. iOS did NOT block audio starting from the tap despite the awaits between
  the tap and `ctx.resume()`, which was the open iOS risk. Not yet measured on physical iPhone hardware: the
  simulator is real iOS WebKit but Mac CPU, memory and audio stack.
- **`AudioContext.resume()` does not reject when the browser will not let audio start**: the spec appends its promise
  to the context's pending resume promises and leaves it unsettled, possibly for ever. `play()` therefore bounds the
  wait (`RESUME_TIMEOUT_MS`) and only sets `playing` once `context.state === 'running'`; an unbounded await hangs the
  caller AND skips whatever cleanup it owns. **Part D** of the E2E pins this by injecting both halves of the real
  condition (suspended context + never-settling promise), since no browser flag reaches that state headless. It must
  navigate to a DIFFERENT URL, not just another hash: a same-document navigation does not re-run an init script, so
  the part would silently re-measure a working device and pass. (Found by Codex review of PR #32.)
- Run it with: `npm run build:web`, `npx vite preview --port 4173` in `apps/web` (preview sets COOP/COEP, so the page
  is cross-origin isolated), then `NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/disk-mixer.mjs http://localhost:4173`.
- 274 tests pass (was 232), typecheck and `build:web` clean. (289 after the origin-guard tests.)
- Shipped as PR #32 (the CI workflow and the mixer together: this branch is the only one this session may push,
  so the mixer landed in the pull request already open for `checks.yml`).
- ~~Still open from the review: the pre-inference peak-normalisation measurement~~ **answered 2026-12-04, see the status above**: the graph normalises internally, the effect is ε/σ alone, and it is measured.

## Status (2026-12-04) — waveforms and mixdown export
- `packages/core/src/dsp/envelope.ts`: `peakEnvelope(source, bins)` — one pass over a `FrameSource`, one max|x| per bin
  across channels, memory bounded by the read block. Bin `i` is [floor(i·F/B), floor((i+1)·F/B)): every frame lands in
  exactly one bin (integer-division bin sizes drop up to B−1 frames at the end). NaN/Inf are ignored, not propagated.
  `scaleEnvelopes(set, referencePeak?)` divides a whole set by ONE shared peak — never per stem, or a −60 dB piano
  draws as tall as the drums.
- `packages/core/src/dsp/mixdown.ts`: `mixdown(tracks, sink, opts)` — block-wise sum of `FrameSource`s with resolved
  gains, longest source wins, a short stem pads with silence, `gain === 0` skips the read entirely. Samples are NOT
  altered: the measured `peak` comes back and the integer encoders clamp, so the stems-sum-to-mixture identity holds
  (same rule as `pipeline.ts`). Solo/mute stay in the UI (`resolveGains`), not in core.
- `packages/core/src/codec/wav.ts`: added `decodePcmBlock`, the inverse of `encodePcmBlock`, decoding a block from any
  frame offset into caller-supplied buffers. `decodeWav` now calls it, so there is one decoder.
- `apps/web/src/platform/wav-source.ts`: `wavFileSource(blob)` — a `FrameSource` over an OPFS WAV via blob slices.
  Rejects a partial/foreign file (`storedStem`), pads past the end with silence, feeds both channels from a mono file.
  This is what lets `StoredStems` draw six waveforms off disk instead of the ~500 MB decoding them would cost.
- `apps/web/src/audio/mixdown-file.ts`: `buildMixdown(sources, states, bits)` → WAV `Blob` assembled from block-sized
  parts (never one contiguous buffer). Returns null when nothing is audible. `StemMixer` has "Save this mix as one
  file" (share sheet, else download) and warns with the dB figure when the mix clips.
- Waveforms are live in `StemMixer` (in-memory sources) and `StoredStems` (OPFS), 160 bins, with the played part
  drawn solid and the rest dimmed. `Waveform` in `components/ui.tsx` is decorative and `aria-hidden`.
- Shipped as PR #29 (code); the review notes below went in separately as PR #28.
- Codex review of #29 caught the mixdown WAV header taking `context.sampleRate`; tracing it found the same root
  cause already shipped in `stemToWavBlob` (hard-coded `MODEL_SAMPLE_RATE`), with the opposite sign. Both fixed in
  f2b936a by making the AudioBuffer's own rate the single source — see the sample-rate invariant above.
- 232 tests pass (was 194), typecheck and `build:web` clean. Visual check: rendered the real component against
  synthetic stems at very different levels and screenshotted it in Chromium.
- Not done, by choice: ONNX provenance metadata (breaks every sha256 pin) and the pre-inference normalisation
  measurement (needs the 143 MB artifact fetched and a `compare-models.ts` run).
- Gap found while merging #29, now closed by `.github/workflows/checks.yml`: no workflow ran on an ordinary pull
  request. `mobile-graph.yml` and `mobile-model.yml` were the only `pull_request` workflows and both are
  path-filtered to a few `scripts/*.py` files. (An earlier note here said main had "no automated gate at all";
  that overstated it — `pages.yml` runs `typecheck` plus `npx vitest run packages/core apps/web` on push to main,
  so a break showed up late and partially, as a failed *deploy*, and never blocked the merge.)

## Review (2026-12-04) — external repo `AudioSplitter`/`ComfyAudio` (Aryan Rogye), evaluated for reusable ideas
Native SwiftUI + Core ML app: UVR-MDX-NET (`[1,4,2560,256]` spectrogram tiles, n_fft 5120 / hop 1024, 2 stems —
instrumental, and vocals by subtraction with a 1.01 compensation factor), a 2-track timeline editor, yt-dlp download,
FFmpeg mp3 conversion, a FluidAudio voice-clone demo. **No code is reusable**: different language/runtime, LGPL-2.1+,
and the repo has zero tests. Its separation stack is behind ours on every axis (whole mixture in RAM, no streaming to
disk, no resume, fake asymptotic progress `1-exp(-t/52)` capped at 0.97, naive linear-interpolation resampler).
Three ideas were worth keeping, all re-derived rather than copied. All three are now built (see the statuses below):
- **Streaming peak-envelope waveforms** — built. Their flaw to avoid: normalising per stem, which makes a quiet stem
  look loud; scale every stem by the mix peak instead.
- **Mixdown export** of the current fader/solo/mute state as one file (their `AVAudioStageMixExporterAdapter`) — built.
- **Stems played from disk, scheduled on one clock** (their `AVAudioStagePlaybackAdapter`) — built, but not the way
  they do it: they schedule one node per stem on a shared clock, we mix the stems ourselves on the audio thread out of
  one shared ring, so sample-lock is structural rather than scheduled. See the from-disk mixer status below.
Rejected: stamping provenance into the ONNX artifact (their converter does this in Core ML metadata) — it changes the
graph bytes, so it breaks `MOBILE_STAGE4_CANDIDATE`, the registry sha256 pins and every stored run's `graphSha256`.
Untested hypothesis raised by their voice-clone pre-conditioning (`referenceTargetPeak`/`referenceMaxGain`): peak-normalise
the mixture before inference and apply the inverse scalar to every stem. **Settled 2026-12-04 and partly wrong** — see the
latest status: the graph does normalise internally, so the scalar cancels except through its 1e-5 epsilon; the right
transform is std rather than peak, the fp16 floor has nothing to do with it, and the measured cost of feeding raw audio is
56.1–80.2 dB SNR (−79.5 to −124.5 dB re mix).

## Status (2026-11-26) — app redesign: one screen per step
- Owner approved the design canvas (https://claude.ai/artifact/NLjadeumgETCo9wJf1rcDR): home → choose stems → working → paused / stems.
- Pure flow logic in `packages/core/src/ui/flow.ts` (`screenFor`, `scopeOptions`, `planFor`, `partProgress`, plain-language
  `problemCopy`, `pauseMessage`; tests `packages/core/test/flow.test.ts`). Components only render it: `Home`, `ChooseStems`,
  `Working`, `PausedRun`, `StoredStems`, `StemMixer`, shared `components/ui.tsx`. `RoutingBanner`/`StoredRun` are gone.
- Never show a control this build cannot run: "Guitar focus" and "Always use our server" appear only with `VITE_API_BASE`;
  "Refine piano" is hidden (Banquet not built; the server would return the stem unrefined). Routing reasons and memory
  projection moved to the diagnostics screen (`#diagnostics`) with the GPU check and the experimental card.
- System fonts only: COEP `require-corp` blocks web-font CDNs, and the PWA must work offline.
- E2E selectors changed: `device-disk-run.mjs` (home rows, `.working[data-phase=local] progress`), `browser-smoke.mjs`
  (`.file-pick input`, `.stem-row__name`), `stage4-resume.mjs` (opens `#diagnostics`).

## Status (2026-11-26) — Stage V step 2: phones and tablets separate on device in the main app
- Routing by evidence (`capability/routing.ts`): non-desktop → **disk path** when the artifact has a measured `browserHeapBytes`,
  `caps.opfsWritable`, isolation, battery, ≤ 600 s, `projectDiskRunPeak` ≤ ceiling, storage for model + projected stems + song.
  The owner's iPhone UA is desktop-class → classified **tablet**; rules key on "not desktop". Crash flag guards desktop only.
- Disk path: `inference/disk-run.ts` (shared with the card) + `device-run.worker.ts` + `disk-run-client.ts` (hidden/battery → pause,
  wake lock) + `platform/disk-store.ts` + `components/StoredStems.tsx` / `PausedRun.tsx` (play/save from OPFS, Resume, Delete). Quick ("4 stems") writes 4.
- Merged as PR #24 and live on Pages (2026-11-26). Follow-up (Codex): `runOnDisk` checks battery and visibility once at start,
  since a resume skips routing and the page can be hidden during decode (`apps/web/test/disk-run-client.test.ts`).
- Next: physical-iPhone test of the main app, step 0 thread numbers, a synced mixer from disk, an immutable model URL.

## Status (2026-11-25, latest) — Stage V step 1 done: Stage IV is the primary on every tier
- Owner chose option A and the level-aware parity rule, plus a standing rule: improve by judgment, document, keep it retraceable.
- `PRIMARY_SEPARATION_MODEL = HTDEMUCS_6S_STAGE4` (graph + external data from Pages, both SHA-pinned; server opt `all`,
  browser `disabled`). Rollback: point it back at `HTDEMUCS_6S_FOLDED`; every loader handles both.
- Gate 16/16 PASS (min 40.1 dB). Server RTF 0.44–0.46 vs 0.58–0.62, peak 1.5–1.6 vs 2.8 GiB. Browser↔server 91.8 dB (v1 64.3).
- Fixed: the Compute Pressure abort killed every 4-thread desktop run (our own load reads as `critical`); storage/memory
  budgets counted only the 1.2 MB graph. WASM device cap 30 → 90 s (measured basis).
- Next: Stage V step 2 (phones on device in the main app), then 3–4. Handoff: "Stage V step 1 — done".

## Status (2026-11-25, later) — Stage V started; waiting on the owner
- Measured Stage IV vs production fp32 directly (8 songs × 3 windows, `compare-models.ts --candidate-graph-opt disabled`):
  min 40.1 dB per stem, on a near-silent piano (−63.5 dB re mix). fp32 → fp16w alone gives 39.3 dB there: the fp16 weights,
  not the Stage IV rewrites, set it (fp32→Stage IV tracks fp32→fp16w within 0.8 dB). Every sub-49 dB stem is ≤ −50 dB re mix,
  error ≈ −96…−104 dB re mix. Proposed (owner decides): pass a stem at ≥ 40 dB SNR OR error ≤ −90 dB re mix.
- Step 2b built: resumable on-device runs (`separation/resume.ts`: `separate({startChunk})`, `decideResume`, `run.json`,
  song stored in OPFS as `input.f32`, deleted when the stems are complete). Byte-identical to an uninterrupted run (unit tests at
  every stop point + `scripts/e2e/stage4-resume.mjs` in Chromium and WebKit). The card shows Resume after a stop, reload or killed tab.
- Still open: step 0 iPhone thread numbers; step 1 A/B decision plus the parity amendment; steps 2–4.

## Status (2026-11-25) — next: Stage V in the handoff
On-device full songs work on the owner's iPhone (Safari, normal tab, 1 thread, experimental card):
- 43.2 s: 8 windows, heap 616 MiB reserved / 508-510 touched, flat (Low Power Mode on: ~23 s per window).
- ~6.7 min with Low Power Mode off: STOPPED, not completed. The owner left Safari, and the card stops a run when the page is
  hidden. "~15 min" was the card's estimate, not a measurement. No long song has completed on the phone yet; resume is Stage V step 2b.
- Private Browsing blocks OPFS; the card explains it (#18). The stored-stem cleanup is #17.
- The threads selector (#19) is live; iPhone 1/2/4-thread numbers are still to be measured (Stage V step 0).
- Open owner decision: Stage IV as the one artifact on every tier (A, recommended) or a phone-only exception (B).
  Stage IV vs production fp32 is not yet measured directly (chain: >= 61.9 dB vs fp16w, fp16w >= 49.2 dB vs fp32).
- Tab Translator Pro is no longer attached; its lessons live in the handoff.

## Status (2026-11-24)
Mobile Stage IV (stacked on PR #12, experimental): exact rewrites + two-level reductions + external data. WASM touched memory
813 -> 475 MiB, Chromium peak PSS 1203/1158 -> 911/930 MiB, session-create heap 431 -> 147 MiB. WASM-vs-native parity fixed
(music fixture >= 61.9 dB per stem vs source, >= 84 dB same graph; owner's songs >= 58.2 / >= 75.7 dB). WebGPU sessions now
initialise in Chromium with static shapes (inference needs shader-f16). **Physical iPhone (Safari 27.2) passed** the hosted test:
session 2.9-3.9 s, 11.9-12.9 s per 7.8 s window (1 thread), WASM heap 616 MiB / touched 510 MiB, repeats bit-identical.
On-device full-song separation built in the experimental card (Chromium: memory flat over a 45 s song, browser WAV24
vs native >= 85.6 dB per stem).

## Status (2026-11-23)
Done: core + tests (67), server pipeline/API/CLI verified on real tracks (RTF ≈ 0.63, 4 vCPU), PWA builds and runs
device (WASM) + server paths in headless Chromium, browser↔server parity 64.3 dB, fp16w folded candidate built (143 MB, ≥ 49 dB).
Open: WebGPU memory profiling on real devices; Cloudflare DO/R2 adapter; OPFS streaming on device; ML lead/rhythm; Banquet (licence);
Dockerfile untested: Docker Hub and ECR public both returned 429 rate limits from the sandbox.
