---
name: ios-device-check
description: "Run this PWA's on-device checks in a real iOS Safari (Limrun cloud iOS Simulator through the Limrun MCP tools) and record the results as measured numbers — the #diagnostics mixer self-check, the Stage IV model card, the enhance screen. Use when a change touches audio-thread code, OPFS, AudioWorklet, WASM, microphone, or anything CLAUDE.md marks \"not measured on iOS\", or when asked to \"test on iPhone / iOS / Safari\"."
---

# iOS device check (simulator first, the owner's iPhone second)

Playwright WebKit is the Safari **engine**, not iOS: no iOS audio stack, no iOS memory limits, no
Low Power Mode. The iOS Simulator is real iOS WebKit on Mac hardware. A physical iPhone is the only
proof of phone CPU/memory — only the owner can run that; ask, and record their numbers as [M]
with "physical iPhone" in the line.

## What to run, by the code touched

| Changed | Check on iOS |
|---|---|
| mixer, worklet, stretcher, count-in, ring | `#diagnostics` → mixer self-check: "Works on this device", 44 100 Hz, stems on one clock, stretcher ≈ 0.50 s/s at 50 %, count-in held one bar, 0 dropouts |
| separation, Stage IV, OPFS runs | `#diagnostics` → experimental card → "Stage IV: load + N windows" (1 thread on iOS) |
| enhance screen | `#enhance` → import a WAV, Auto Enhance, A/B, save; microphone only on a physical device |
| storage | Private Browsing rejects `getDirectory()` — the card must explain it, not fail |

## Procedure (Limrun MCP)

1. Deployed build only: changes reach `https://quantumq1981.github.io/Guitar-Piano-Audio-Stem-Extract/`
   after the PR merges and `pages.yml` deploys. For an unmerged branch the page needs HTTPS **and**
   COOP/COEP headers from somewhere else (Pages only serves main; the SW injects the headers there).
2. Load the tools (`ToolSearch "+Limrun ios"`), then `create-ios-simulator`.
3. `ios-open-url` with the page + hash (`#diagnostics`, `#enhance`). The first load may reload once
   for cross-origin isolation (`main.tsx`) — wait for it.
4. Drive with `ios-use` / `ios-screenshot-and-element-tree`: tap the card's button as a person
   would (iOS gates audio start on a user gesture — a script-started `resume()` proves nothing).
5. Read the card's result text from the element tree; screenshot the final state.
6. `delete-instance` when done — simulators are billed while they run.

## Recording results

Add a dated line to the relevant `CLAUDE.md` status section: engine and how it ran
("iOS Safari, Limrun cloud simulator, normal tab"), the exact figures the card printed, and what
is still NOT measured. Tag [M]. Never upgrade a simulator result to "works on iPhone".

Known so far [M, 2026-12-06]: the mixer self-check passes on the simulator and on the owner's
physical iPhone (stretcher 0.49–0.50 s/s, count-in held, 0 dropouts). Stage IV windows on iPhone:
11.9–12.9 s per 7.8 s window at 1 thread. Not measured on iOS: threaded beat finding, a real song
through the from-disk mixer at reduced speed for minutes, the enhance screen.
