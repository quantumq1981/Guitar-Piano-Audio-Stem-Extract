---
name: browser-audio-e2e
description: "Write, extend, run or debug a Playwright end-to-end script under scripts/e2e/ for this repo's audio PWA (mixer, stem player, device run, beat grid, enhance screen), in Chromium and WebKit. Use when adding an E2E check, pinning a lifecycle bug found in review, testing OPFS / AudioWorklet / microphone / SharedArrayBuffer behaviour in a real browser, or when an E2E run fails or hangs. Holds every Playwright trap this repo has already paid for."
---

# Browser audio E2E (Playwright, Chromium + WebKit)

The scripts are plain Node ESM in `scripts/e2e/*.mjs`, driving the **built** app through
`vite preview`. Each prints `PASS`/`FAIL` lines and exits non-zero on any failure. Reuse the
`check(ok, what)` + `failures` counter shape of `scripts/e2e/enhance.mjs`.

## Running

```bash
npm run build:web                               # base "/", for preview (NOT pr:check's production base)
(cd apps/web && npx vite preview --port 4173)   # sets COOP/COEP → cross-origin isolated
NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/<script>.mjs http://localhost:4173 [--webkit]
```

- **Never** `npx playwright install` Chromium (preinstalled; another version will not find it).
  WebKit in a fresh container: `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers npx playwright install webkit`
  then `install-deps webkit`. Installing it does not disturb Chromium.
- `npm run pr:check` builds with the production `VITE_BASE`; rebuild with `npm run build:web`
  before E2E or every asset 404s under preview.
- Pass `--trace off` to any Playwright **test runner**; these scripts do not use one.
- Kill the preview server when done (`pkill -f "vite preview"`).

## Traps (each one cost a session)

| Trap | Do this |
|---|---|
| WebKit ephemeral context refuses `navigator.storage.getDirectory()` (as Safari Private Browsing does). | Any OPFS test in WebKit: `webkit.launchPersistentContext(tmpDir)`. |
| `fill('0')` on `<input type=range>` does not fire React's `onChange` (`fill('0.1')` does). | Set the value through the native setter and dispatch `input`: `Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(el,v); el.dispatchEvent(new Event('input',{bubbles:true}))`. |
| A reload is not a kill in Chromium (`visibilitychange` fires first). | Kill with CDP `Page.crash`. |
| `addInitScript` does not re-run on a same-document navigation (hash change). | To test a fresh page state, navigate to a **different URL** or open a new page. (#32 passed vacuously this way once.) |
| No browser flag puts `AudioContext.resume()` into its "never settles" state. | Inject both halves: suspended context + a `resume` that returns a never-settling promise. |
| `getByRole('heading', {name})` matches substrings → strict-mode error. | `{ exact: true }`. |
| Microphone in Chromium. | Launch with `--use-fake-ui-for-media-stream --use-fake-device-for-media-stream --autoplay-policy=no-user-gesture-required`. WebKit has no fake device: skip mic parts there and say so. |
| Mic denied. | New context + `addInitScript` replacing `getUserMedia` with a `NotAllowedError` rejection. |
| `Worker.terminate()` releases OPFS sync-access-handle locks asynchronously. | Retry `NoModificationAllowedError` when reopening a stopped run's files. |
| AnalyserNode taps: the 46 ms window still holds pre-pause audio for ~75 ms; at 0.5× the stretcher pre-rings an onset ~25 ms early. | Skip the first ~100 ms after a pause/seek; allow the pre-ring margin. These are measurement artefacts, not bugs. |
| The page is not cross-origin isolated. | No `SharedArrayBuffer` → the mixer refuses to start. `vite preview` sets the headers; Pages needs the SW. |

## Pinning a lifecycle bug (pre-pr-review §1)

Make the async step slow, act during it, then assert nothing was created or left running:

```js
await page.addInitScript(() => {
  // slow file reads: Back lands mid-decode
  const ab = Blob.prototype.arrayBuffer;
  Blob.prototype.arrayBuffer = function () { return new Promise((r) => setTimeout(r, 1500)).then(() => ab.call(this)); };
  // count resources the screen allocates afterwards
  const AC = window.AudioContext; window.__contexts = 0;
  window.AudioContext = class extends AC { constructor(...a) { super(...a); window.__contexts++; } };
});
```

- Permission prompt answered late: wrap `getUserMedia` with a delay, keep the streams in
  `window.__streams`, press Back, then assert no track is `live`.
- Stale export: change a control and assert the Save button is disabled **in the same tick**,
  then enabled once the new result lands.
- Always collect `page.on('pageerror')` and assert it is empty at the end.

**Prove the check is real**: stash the fix (`git stash push <files>`), rebuild, run — the new
check must FAIL — then `git stash pop`, rebuild, run again. Report both runs.

## Measuring audio in the page

- Offline exactness: load the BUILT worklet into an `OfflineAudioContext` and compare with a
  reference computed in Node from an independent layout (`disk-mixer.mjs` Part A: 145.6/145.9 dB).
- Saved files: `decodeWav` from `packages/core/src/index.ts` (Node runs `.ts` directly), then check
  rate, channels, bit depth, length, `TruePeakMeter`, and a tone ratio measured where gain cancels.
- Model-dependent E2E needs `VITE_MODEL_MIRROR=/__models` and the graph hard-linked under
  `apps/web/dist/__models/<sha256>.onnx` (see `CLAUDE.md` Commands).

## Existing scripts (extend before adding a new one)

`browser-smoke` (server + device paths), `device-disk-run` (OPFS disk path), `stage4-resume`
(resume bit-identity), `disk-mixer` (Parts A–E: worklet exactness, realtime clock, self-check,
resume() hang, stretcher), `stem-mixer`, `beat-grid`, `waveform-marks`, `enhance`.
