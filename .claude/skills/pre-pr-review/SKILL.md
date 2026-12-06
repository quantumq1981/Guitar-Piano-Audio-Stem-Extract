---
name: pre-pr-review
description: "Review this repo's own diff the way Codex does, BEFORE pushing a branch or opening/updating a pull request. Use whenever work is about to be committed for a PR, when asked to \"review before PR\", \"check this before pushing\", \"why does Codex keep finding bugs\", or after any change to apps/web components, workers, audio, OPFS storage, CLI/scripts argument parsing, parity tooling or stored-run formats. Built from all 15 Codex findings on PRs #16–#42."
---

# Pre-PR review (Codex-proof checklist)

Codex has reviewed this repo since PR #16. All 15 of its findings were real, and **none was a DSP
error**: they were lifecycle, single-source-of-truth, invalid-number and string-fidelity bugs, in
code that tests and typecheck had already passed. This skill finds that class before Codex does.

## §0 Procedure (run in order)

1. `git fetch origin main && npm run pr:check` — typecheck, the whole test suite, the production
   web build, then `scripts/ci/pr-risk.mjs`, which lists the sections below that the diff touches,
   with the lines that triggered them. **The scan is a pointer, not a gate**: read §1–§5 for every
   changed file under `apps/web/src`, whatever it says.
2. For each listed section, walk its questions against the diff. For each "yes, this can happen":
   fix it AND add a test that fails without the fix (unit test in core when the logic is pure,
   otherwise a step in the relevant `scripts/e2e/*.mjs`). Re-run the test with the fix stashed to
   prove it fails — a test that passes on the broken code is not a regression test.
3. Write the checked cases in the PR body under "Pre-PR review" (template in
   `.github/pull_request_template.md`): one line per case, with the test that pins it.
4. Push **every** commit before opening the PR: PRs here merge within minutes.

## §1 Async work that can outlive its screen — 9 of 15 findings

Every `await`, timer, worker, AudioContext, MediaRecorder, permission prompt and event listener in
a component is a question: **what if the user leaves, or starts something else, before it resolves?**

| Question | Real case |
|---|---|
| 1.1 Is the in-flight thing registered (ref/token) **before** the first `await`, so cleanup can reach it? | #42: mic recorder assigned to the ref only after `start()` resolved → recording continued after Back. |
| 1.2 After each `await`, does the continuation check a generation/session token before allocating or setting state? | #42: Back during decode → `AbPlayer` + worker created on an unmounted screen, never freed. |
| 1.3 Can the action be triggered twice while pending (double tap)? Disable it or no-op on a pending token. | #42: repeated Record while the prompt was open → orphaned recorders. |
| 1.4 Does a guard that **listens** for a change also **check the current state** at start? | #24: battery and `visibilitychange` checked only on later events; a resume started while already hidden / low. |
| 1.5 Does leaving the screen stop what the screen started (playback, worker, busy flags in the PARENT)? | #26: Back left mixer audio playing with no controls; benchmark unmount left the parent `busy` true for ever. |
| 1.6 Is every wait bounded? `AudioContext.resume()` may never settle (spec). | #32: unbounded `resume()` hung the self-check and skipped its cleanup. |
| 1.7 Is a derived/exported result tagged with the inputs it came from, and refused when they differ from what is shown? | #42: Save exported the previous render during the debounce and after a failed re-render. |
| 1.8 When in-memory state is lost (reload, cancel, crash) is what is **on disk** still reachable and deletable? | #16: interrupted run's OPFS stems invisible → no Delete → quota check failed every retry. |

Patterns this repo uses (copy them):
- `sessionGen` ref bumped in `releaseSession()`; `const gen = sessionGen.current` before the first
  `await`, `if (gen !== sessionGen.current) return` after it (`components/Enhance.tsx`).
- Cancellable resource: a `#cancelled` flag set by `cancel()`, checked right after the awaited
  acquisition, releasing what arrived late (`audio/mic-recorder.ts`).
- Stale-result identity: store the settings object with the result; enable export only when
  `result.settings === current` (`Enhance.tsx`'s `renderedCurrent`).
- Bounded resume: `Promise.race([ctx.resume(), timeout])`, then trust only `ctx.state === 'running'`.
- Unmount cleanup must also reset any state it lent to a parent (`onBusy(false)`).

## §2 One value, one source — 3 findings

| Question | Real case |
|---|---|
| 2.1 Is a sample rate taken from the buffer that holds the samples, never `context.sampleRate` / `MODEL_SAMPLE_RATE`? | #29 (and the same root cause in `stemToWavBlob`): WAV header rate ≠ data rate → file detuned 8.8 %. |
| 2.2 Does a counter advance by what was **delivered**, not what was **requested**? | #38: `#fed += adv` counted underrun silence as song progress → playhead ran ahead, epoch ended early. |
| 2.3 Does a version gate refuse only what the version actually changes? | #36: bumping `run.json` to v2 also hid **completed** v1 runs, which need no further inference. |
| 2.4 Is a name/path computed once and passed along, not recomputed in two places? | REAPER `.rpp` takes the saved file name verbatim (`project/reaper.ts`). |

## §3 Invalid numbers must not vanish — 1 finding, high blast radius

| Question | Real case |
|---|---|
| 3.1 Does a min/max/worst/best over measurements propagate NaN, or reject it loudly? `if (x < worst)` is false for NaN and **silently drops** it; `Math.min` propagated it. | #22: a NaN-producing candidate could pass parity on its other windows. |
| 3.2 On the audio thread / in DSP, is a non-finite input held or zeroed rather than propagated? | `stepGains` holds on NaN; `applyCascade` zeroes non-finite samples. |

## §4 Strings another program parses — 2 findings

| Question | Real case |
|---|---|
| 4.1 Optional CLI flags: does removing the flag and its value use `>= 0` on the index? `i !== flagAt + 1` with `flagAt === -1` drops argument 0. | #40: `beats-parity.ts` lost the model path when `--threads` was absent. |
| 4.2 Is a file path preserved byte for byte (no whitespace collapsing, no "cleaning")? Unrepresentable names throw, never get rewritten. | #35: `quoteReaperString` collapsed `My  Song` → REAPER pointed at a missing file. Use `quoteReaperPath`. |

Test with a name containing two spaces, an apostrophe and non-ASCII, and with every optional flag
both present and absent.

## §5 Data that outlives the build

Stored runs (`run.json`, `input.f32`, stems in OPFS), cached models, `beats.json`: a user upgrading
mid-run must never lose access to finished work (§2.3), and an unfinished run must read `unusable`,
never resume wrong. A stray file in a run directory reads as an unfinished run — keep per-player
data out of OPFS run directories (`memoryBeatGridStore`).

## §6 Also check (cheap, recurring)

- Every job status change goes through `transition()`.
- Web paths are base-relative (`import.meta.env.BASE_URL`); never a hard-coded `/`.
- Business logic in `packages/core`, headless-testable; browser APIs only in `apps/web/src/platform|audio|inference`.
- Erasable TypeScript only; `.ts` import extensions.
- Docs: numbers tagged [M]/[V]/[E]; `CLAUDE.md` status updated for the change.

## Related

`browser-audio-e2e` (how to pin a §1 case in a real browser), `model-artifact-change`,
`audio-mastering-engineer`.
