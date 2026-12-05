# Review: StemDeck 0.21.0, against this build (2026-12-04)

An external desktop stem-separation app, read in full and cross-referenced with this
repository. Three things came out of it: two defects in our own code that the comparison
exposed, one hypothesis of ours it let me settle with a measurement, and an inventory of its
ideas with what each would cost us.

**No code from it is reusable.** StemDeck is **AGPL-3.0** and this repository is MIT, so
copying any of it — a function, a file, a snippet — would relicense us. Everything below is an
idea re-derived from scratch or a published fact (a file format, a model's licence, a measured
number). Its two vendored audio libraries are separately MIT and would be fetched from their
own upstreams, never from its tree.

---

## What it is

| | StemDeck 0.21.0 | This repository |
|---|---|---|
| Shape | Desktop app (Tauri shell + Python backend + vanilla-JS UI), Docker/Unraid image | PWA + Node server, one TypeScript monorepo |
| Separation | PyTorch `demucs` htdemucs_6s, subprocess worker, CUDA/ROCm/MPS/CPU | ONNX htdemucs_6s Stage IV (fp16 weights), onnxruntime-node and -web |
| Where it runs | The user's own desktop, GPU when there is one | Phone, tablet and desktop in the browser; a server tier for the rest |
| Licence | AGPL-3.0 | MIT |
| Lines of it | ~263 Python + ~244 JS modules and tests | 26 test files, 289 tests |
| Shipped since | 0.1.0, 2026-05-04 → 0.21.0 | — |

It is well ahead of us on **product**: four modes (Practice, Advanced, Karaoke, Performance),
tempo and key change, a beat grid and click, song sections, lyric alignment, per-lane EQ with a
suggest-fit, a mastered export, a REAPER project, a library, seven languages. It is behind us
on **engineering of the separation itself**: the whole mixture in RAM, no streaming to disk, no
resume, no parity gate, no cross-tier model pinning. Nothing in it would improve how we
separate. Several things in it would improve what a musician can do with the stems afterwards.

---

## Finding 1 — the input scale **[M]**, and the open question it closes

CLAUDE.md has carried this since the 2026-12-04 review: *"Untested hypothesis … peak-normalise
the mixture before inference and apply the inverse scalar to every stem … A no-op if the graph
already normalises internally — `compare-models.ts` would show that in one run."* StemDeck's
worker shows upstream demucs doing exactly that normalisation, which was the prompt to go and
settle it. It is now settled, and the answer is not what the hypothesis said.

### What the shipped graph actually does

Inspected directly — `models/candidate-memory.onnx`, sha256 `a343b853…1110`, matching the
registry pin, 1.2 MB without its weights:

```
mean  = ReduceMean(mix)                               over 2 × 343,980 = 687,960 samples
std   = sqrt( mean((mix−mean)²) · 687960/687959 )     the unbiased estimator, as torch.std
x     = (mix − mean) / (std + 9.999999747378752e-06)  ε = float32 1e-5
...
stems = time_branch · std + mean + spectral_branch
```

So the graph **does** normalise internally, per segment, and inverts it exactly. A scalar
applied before inference therefore cancels — except through `ε`, which does not scale. Dividing
the input by *g* is algebraically identical to running the model with `ε/g`:

```
(g·x − g·m) / (g·σ + ε)  ≡  (x − m) / (σ + ε/g)
```

That is the whole mechanism. It is not "a no-op", and it has nothing to do with the fp16 noise
floor the hypothesis blamed — fp16 weights act on activations linearly, so their relative error
is scale-invariant.

### How much it is worth

Both test songs sit at a track σ of 0.0999, so our pipeline runs the model at **ε/σ = 1.0e-4**,
ten times the 1e-5 it was trained at (upstream scales the track to σ = 1 first). Measured on the
real artifact, one 7.8 s window, *Maxwell – Sumthin' Sumthin'* at 88.2 s, raw against the same
input pre-scaled by 1/σ and scaled back — a pure gain, nothing else changed:

| stem | SNR, raw vs pre-scaled | error re mix |
|---|---|---|
| drums | 76.9 dB | −82.5 dB |
| bass | 78.2 dB | −84.8 dB |
| other | 73.3 dB | −106.5 dB |
| vocals | 73.3 dB | −79.5 dB |
| guitar | 74.5 dB | −91.2 dB |
| piano | 62.9 dB | −124.5 dB |

Across all three windows of both songs the band is 56.1–80.2 dB SNR and −79.5 to −124.5 dB re
mix, worst on the near-silent stems.

A gain sweep confirms ε is the only mechanism: agreement with the ε → 0 limit improves by
**20 dB per decade** of ε/σ, dead on linear.

| input scale | ε/σ<sub>segment</sub> | SNR vs the limit, drums … piano |
|---|---|---|
| g = 1 — what we ship | 1.11e-04 | 76.0 … 62.0 dB |
| g = 1/σ — upstream demucs | 1.11e-05 | 96.2 … 80.7 dB |
| g = 10/σ | 1.11e-06 | 115.4 … 86.4 dB |

For scale: our fp16-vs-fp32 parity, the thing Stage IV was built around, is 39.3 dB SNR at
−103.6 dB re mix on a near-silent stem. **This deviation is of the same order** — better in SNR,
up to 24 dB worse in error-re-mix on the loud stems — and it is free to remove. Nothing in the
repository could have caught it: our parity gate compares our fp16 graph against our fp32
graph, and both feed the model at the same wrong scale.

### What NOT to copy: upstream's DC handling is worse than ours

demucs also subtracts and re-adds the mixture's DC offset, `sources = sources + ref.mean()`.
That adds the offset to **every one of the six stems**, so the stem sum gains five extra copies
of it. Measured on the same window: a constant +4.0e-5 on each stem, a uniform −67 dB re mix,
and the sum-vs-mixture mean residual degrades from −6.67e-5 to −3.09e-4 (the script prints both
under `_sum`). Had I simply mirrored
demucs, I would have imported an error 15 dB *larger* than the one being fixed. Take the gain,
leave the DC.

### Recommendation

Scale each chunk to unit std inside `separate()` — a pure scalar in, its reciprocal out, no DC
term. Better than upstream, which uses one track-level scalar and so still drifts in quiet
passages; per-chunk holds ε/σ at 1e-5 everywhere, which is where the weights were trained.
Costs: ~15 lines, one extra pass over a chunk already in cache, and it **preserves the
stems-sum identity exactly** (one scalar, both directions). Not a quick win, because it changes
output bits on every tier: it needs a `compare-models.ts` re-run and a version field in
`run.json` so stored runs from before it read as `unusable` rather than resuming into a mixed
convention. Reproduce with `scripts/measure_input_scale.py`.

---

## Finding 2 — any website could queue jobs on a self-hosted server (fixed here)

StemDeck's `csrf.py` states the threat model for an unauthenticated local server, and the first
half of it applies to us. We had:

- `corsOrigin` defaulting to `'*'` in `cli.ts` **and in both Dockerfiles** — the Hugging Face
  Space image is the one meant to be publicly reachable;
- `readJson` parsing a body without looking at its `Content-Type`.

Together those are enough. `fetch(server + '/v1/jobs', {method: 'POST', mode: 'no-cors', body})`
from any page a user visits is a *simple* request: no preflight is sent, so there is none to
refuse, and the `text/plain` body still parses as JSON. The attacker cannot read the reply, so
no job leaks — but each call costs the owner a queue slot, a CPU-minute and a job on disk, and
the queue runs one job at a time, so a loop starves the owner's own work indefinitely.

`deploy/oracle/setup.sh`, the documented deployment, already set
`STEMSPLIT_CORS_ORIGIN=https://quantumq1981.github.io`, so the primary host was never open. The
exposure was the default and the two container images.

**Fixed in this change.** `corsOrigin` is now a comma-separated allow-list (`'*'` still means
any, for tests and unreachable hosts); an allowed `Origin` is echoed per request with
`Vary: Origin`; and `POST`/`PUT`/`PATCH`/`DELETE` carrying an `Origin` that is not on the list
get `403 origin_not_allowed`. The CLI defaults to the published PWA plus the two local dev
ports, and both Dockerfiles name an origin explicitly.

Note what the check cannot do, which is why `docs/API.md` now says so: it rests on the browser
setting `Origin` on cross-origin unsafe methods, which a page cannot forge. A non-browser client
sends no `Origin` and is allowed, because nothing better is knowable at this layer. **A public
host still needs an authenticating proxy in front.** We also have no inbound rate limit; a token
on job creation is the obvious next step, and it is an owner decision because it changes how the
PWA is configured.

Our rule had to differ from StemDeck's. They refuse `Sec-Fetch-Site: cross-site` outright,
which they can because their UI is same-origin with their server. Ours is served from GitHub
Pages and talks to a server on another host, so every legitimate call from it *is* cross-site;
only an origin allow-list can tell our PWA from an attacker.

---

## Finding 3 — refuted: no AudioWorklet teardown leak to fix **[M]**

`tempoStage.js` documents a Chromium behaviour worth checking against our new mixer: *"A closed
context is not freed while an AudioWorkletNode in it still has an active processor … Measured:
one closed context kept per song load, for good."* Our `mixer.worklet.ts` returns `true` from
`process()` unconditionally and never reads its port, and `DiskStemPlayer.close()` disconnects
and closes without telling the processor anything — textbook conditions for that leak, once per
song opened, each holding a 4.9 MB `SharedArrayBuffer`.

Measured instead of assumed. An isolated cross-origin-isolated page, 40 create/close cycles per
variant, each with a 4.9 MB SAB, whole browser process tree RSS, Chromium 158 headless:

| variant | growth over 40 cycles | per cycle |
|---|---|---|
| processor returns `false` after a stop message, awaited | 73.9 MiB | 1.85 MiB |
| processor returns `true` for ever — what we ship | 72.8 MiB | 1.82 MiB |
| one context reused, a fresh node per cycle | 73.5 MiB | 1.84 MiB |

Indistinguishable. Context creation did not fail at any count either. The ~1.8 MiB per cycle is
there in all three, so it is neither the processor's lifetime nor the context's — allocator slack
on the touched SAB pages is the likely remainder, and reusing one context does not avoid it.

**Do not implement the stop-and-confirm teardown.** It would add a message round trip and a
timeout to every close for no measured gain on this engine. Not measured on WebKit, which is
where it would matter most; worth one run if the mixer is ever seen growing across songs.

---

## Inventory: what is worth taking, and what it costs

Ordered by value per unit of work. "Cost" is engineering effort here, with the hidden costs
named — a new model artifact means new sha pins, a parity gate and a CI matrix, not just code.

### Worth doing

| # | Idea | Why it matters here | Cost | Verdict |
|---|---|---|---|---|
| 1 | **Per-chunk unit-std input scaling** (Finding 1) | 20 dB of accuracy we are leaving on the floor, at the operating point the weights were trained for | S code, M process: parity re-run, `run.json` version field | Recommended next |
| 2 | **DAW project file** beside the stems (`.rpp`) | Our users are guitarists and pianists; "open all six stems lined up in REAPER" is one pure function away. A relative `FILE` resolves against the project's folder, so no absolute paths | S: a pure string builder in core + a button; no zip writer needed if it saves beside the stems | Recommended, cheapest real feature |
| 3 | **BS.1770 two-gate loudness** instead of plain RMS | `analyze.ts` averages a stem over its silence and bleed, so a guitar that enters at the chorus reads 20 dB quiet. The two gates (absolute −70 LUFS, relative −10 LU) measure a stem *where it is playing*. Also fixes the parity report's known weakness — a −63 dB stem's SNR currently measures how quiet it is | M: K-filter + gated LTAS in core, wire into `analyze.ts` and `compare-models.ts` | Recommended |
| 4 | **Loudness-targeted export with a true-peak limiter** | `buildMixdown` measures a peak and warns; a practice mix wants a target and no clipping. Their chain is worth copying as a *sequence*: measure → compress → gain → oversampled limiter → re-measure → one correction pass (a compressor lowers loudness, so a gain computed before it lands ~0.4 LU short) | M: needs 4× oversampled true peak; shares the K-filter with #3 | After #3 |
| 5 | **Idle model unload** on the server | ~~An idle ORT session holds 1.5–2.4 GiB~~ | S–M | **Measured and refused — see below** |
| 6 | **Write all six stems even in Quick** | The graph emits six whatever we ask for; Quick *sums* guitar and piano into `other` and throws them away, so "add guitar later" is a full re-run — ten minutes on a phone. Writing six costs disk (~252 MB vs 168 MB for 4 minutes), not compute | S, gated on the storage budget we already compute | **Refused as scoped — see below** |
| 7 | **Probe what this FFmpeg can encode** | Refuse an OGG or transposed export with a clear message instead of failing the render; theirs caches the probe per binary identity | S | Low priority, cheap |

### Projects, not quick wins

| # | Idea | Why it matters | Cost | Verdict |
|---|---|---|---|---|
| 8 | **Tempo and key change** — Signalsmith Stretch (MIT, WASM) in the worklet, WSOLA fallback | The single biggest feature gap for a practice app: play along at 0.75×, transpose to your voice. Two ideas of theirs are worth having: pitch as *routing* (one worklet input per semitone, so each lane can sit in its own key) and **drums never transposed** — resampling a snare does not move it to another key, it makes it a different drum | L. Touches the mixer we just shipped: the stretch stage's latency is a function of rate and which stage is live, and it must live in exactly one place or the playhead drifts | **Built 2026-12-04** (two buses, drums untransposed; see CLAUDE.md) |
| 9 | **Beat grid and click** — `beat_this` (MIT code *and* MIT weights) | Loop to a bar, count-in, a click that follows real tempo drift. Their two design calls are both right: track beats on the **isolated drums stem over the whole track** after separation, and persist the beat *times* rather than one BPM, because a fixed period extrapolated from a truncated mix drifts audibly before a song ends | L: a second model, ONNX export, new pins, a parity gate | **Built 2026-12-04/05** (click, bar loops, beat times persisted; tracked on the stems' SUM, not the drums stem — see CLAUDE.md; count-in not built) |
| 10 | **Song sections** — All-In-One `harmonix-all` (MIT code and weights), runs on CPU after separation from the existing stems | "Loop the chorus" needs to know where the chorus is | L, same model-artifact tax as #9 | Later |
| 11 | **Lead/backing vocal split** as a post-hoc action on one finished stem | The architecture is what to take, not the model: an on-demand action on an already-done job, a fresh process per invocation, deliberately *not* a persistent worker, because the amortisation that justifies one applies to the hot path only. That is the right shape for our `refinePiano`/Banquet and `lead_rhythm` stages | M once a model is chosen | Shape to adopt now, model later |

### Not worth taking

- **Their chunked playback engine.** It chains `AudioBufferSourceNode`s with a 12 s lookahead
  over HTTP Range requests. Ours mixes every stem from one shared ring on the audio thread, so
  sample-lock is structural rather than scheduled. Theirs streams over a network, which we do
  not need. Keep ours.
- **Their persistent-worker pattern.** We already hold one ORT session per process; they had to
  bolt it on (and it removed 35–42% of their separate stage, which is a good measure of what we
  never paid).
- **Their WAV header parser.** Ours already walks the chunk table and resolves
  `WAVE_FORMAT_EXTENSIBLE`, and additionally rejects RF64 and word-aligns odd chunks.
- **librosa for beats.** Their note is worth keeping as a warning: its lognormal tempo prior is
  centred on 120 BPM, so a 180 BPM song resolves to 90 and the click plays half-time — measured,
  not tunable away, and undetectable after the fact because a half-time grid puts a real drum hit
  under every beat and scores 94% confidence.
- **ONNX provenance metadata.** Already rejected here for the same reason: it changes the graph
  bytes and breaks every sha256 pin.

---

## Licence intelligence (verified by them, re-checked against *our* licence)

They are AGPL-3.0 and describe themselves as free and non-commercial. We are MIT. Their
conclusions are a floor for us, not a ceiling: where they accepted a risk because nobody sells
their build, we cannot.

| Artifact | Licence | Use here |
|---|---|---|
| demucs / htdemucs_6s | MIT, code and weights | Already ours |
| `beat_this` beat/downbeat tracker | MIT, code **and** published weights | Clear for #9 |
| All-In-One `harmonix-all` sections | MIT, both the model and the `all-in-one-infer` runtime | Clear for #10 |
| Whisper | MIT, code and weights, with upstream's own SHA-256 check | Clear if lyrics are ever wanted |
| UVR-MDX-NET Karaoke 2, via `audio-separator` | MIT **plus an attribution request** — credit Ultimate Vocal Remover (Anjok07) | Usable for #11 if we carry the credit |
| Signalsmith Stretch 1.3.2 | MIT, © Geraint Luff / Signalsmith Audio | Clear for #8; fetch from npm, not from their tree |
| SoundTouch-derived worklet | SoundTouch itself is LGPL-2.1; their file claims MIT for the adaptation | **Avoid.** Use Signalsmith; the provenance is not worth untangling for a fallback |
| madmom pretrained models | **CC BY-NC-SA 4.0** | Refuse. Non-commercial, and it would travel to everyone who installs |
| `mel_band_roformer_karaoke` (aufr33/viperx) | **No licence ever published.** Released through a Boosty supporter paywall; the public HF mirror now 401s | Refuse. Better SDR, unusable provenance |
| Kimberley Jensen `Mel-Band-Roformer-Vocal-Model` | **No LICENSE file**, despite claims to the contrary in search results | Refuse |

That table is the most valuable thing in the archive. It is a map of which SOTA separation
checkpoints are actually usable, drawn by someone who checked each one directly, and it bears
straight on our own open "Banquet (licence)" question.

---

## Reproduction

```sh
# Finding 1 — needs the pinned pair in models/ (npm run models:fetch) and python onnxruntime
python3 scripts/measure_input_scale.py models/candidate-memory.onnx "<a song>.mp3" --sweep
```

Finding 3's harness is not kept: it is 80 lines of throwaway page plus a Playwright driver, and
its result is "do nothing". The numbers are in the table above.

---

## What was built, and what the measurements refused (2026-12-04, after the review)

Items 1–4 of the quick-win table were built: the REAPER project file, BS.1770 two-gate
loudness, loudness-targeted export with a 4× oversampled true-peak meter, and per-chunk
unit-std input scaling. Items 5 and 6 were measured first, and both came back against the
proposal as written.

### Item 6 — "write all six stems even in Quick": refused, and the choice made informed instead

Quick's only benefit is disk. `buildProjection` sums guitar and piano into `other` and the
graph emits six whatever is asked, so the inference is identical, and `planFor` carries
`etaSec: i.estimateSec` with no scope term — the app already reports the same wait for both.
Someone who picks Quick is therefore picking it to save space, because that is the single
thing it buys. Writing six anyway negates the reason the option exists, and does so worst
where it hurts: a 4-minute song costs **339 MB at four stems and 466 MB at six** [M, via the
repo's own `runStorageNeed`], and at 8 minutes six stems plus the model is **1061 MB against
Safari's 1074 MB quota**.

What the user was actually missing is not stems but two facts, both now shown at the point of
choice, with each option carrying its own storage figure: Quick is irreversible without
another full run, and six stems cost space rather than time.

### Item 5 — "idle model unload": refused on measurement

`packages/server/scripts/measure-residency.ts` reproduces it. x86_64, 4 threads, Stage IV
primary [M]:

| | session loaded | session released | given back |
|---|---|---|---|
| idle RSS | 530–750 MiB | 330–650 MiB | 100–290 MiB per release |
| peak during inference | 1.3 GiB | — | — |
| reload on the next job | — | — | 3.0–3.7 s |

The premise is wrong for this build. An idle session does not hold 1.5–2.4 GiB; it holds
530–750 MiB, and a release gives back of the order of 150 MiB because 330 MiB or more is
retained by the allocator whatever we do. The 2.4 GiB in our own notes is the *peak during
inference* with the arena on, not an idle figure — the proposal read a peak as a residency.

Three further reasons, any one of which would be enough:

- **The box has 24 GB.** On the Ampere A1 the saving is 0.6% of the machine, and
  `deploy/oracle/README.md` already says there is plenty of headroom. Unloading does nothing
  for the 1.3 GiB *peak*, which is the number that decides whether a box OOMs.
- **It works against the deployment it was proposed for.** Oracle reclaims Always Free
  instances whose CPU, network *and* memory all stay under 20% for 7 days. Lowering idle
  memory on that tier makes reclamation more likely, not less.
- **The lock is worse than the item assumes.** The lease cannot span a `run()` call: between
  two windows a job spends seconds to minutes in decode and encode, awaiting ffmpeg, which is
  exactly when an idle timer would fire. It has to span the whole pipeline, which means
  threading a lease through `JobWorker` for a saving of 150 MiB.

The other lever was measured and is also refused. Setting `MALLOC_TRIM_THRESHOLD_` or
`MALLOC_MMAP_THRESHOLD_` to 128 KiB (glibc stops auto-tuning *both* as soon as either is set,
so the two give identical numbers) takes peak to **782 MiB** and released-idle to **127 MiB** —
and takes a window from **2.4–2.9 s to 4.6–5.2 s**. Inference time is the server's primary
metric; paying 2× for memory nobody is short of is the wrong trade. Worth revisiting only on a
genuinely small box, where it is a one-line `Environment=` in the systemd unit, not code.
