/**
 * End-to-end check of the from-disk AudioWorklet mixer, in a real browser.
 *
 *   node scripts/e2e/disk-mixer.mjs http://localhost:4173 [--webkit]
 *
 * Build and serve first:
 *   npm run build:web && npx vite preview --port 4173 --outDir dist
 * (vite preview sets COOP/COEP, so the page is cross-origin isolated and
 * SharedArrayBuffer exists.)
 *
 * Part A — the audio thread, numerically. Loads the BUILT worklet asset into an
 * OfflineAudioContext, fills a ring written by layout maths implemented here
 * independently of packages/core, renders, and compares every sample with an
 * expected mix computed in Node. An independent oracle: if core's layout and
 * this script's disagree, the test fails instead of agreeing with itself.
 *
 * Part B — the whole thing in realtime. Writes synthetic stems into OPFS as
 * canonical WAVs (header built by hand here, again independently), drives the
 * real DiskStemPlayer, and checks it plays together, seeks, and reports no
 * underruns.
 */
import { mkdtempSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// Playwright is pre-installed in CI images and resolved via NODE_PATH, which ESM ignores.
const { chromium, webkit } = createRequire(import.meta.url)('playwright');

const origin = process.argv[2] ?? 'http://localhost:4173';
const useWebkit = process.argv.includes('--webkit');

// --- the worklet asset the build emitted -------------------------------------
const assets = readdirSync('apps/web/dist/assets');
const workletFile = assets.find((f) => /^mixer\.worklet-.*\.js$/.test(f));
if (!workletFile) throw new Error('No mixer.worklet-*.js in apps/web/dist/assets — build the web app first');

// --- the expected mix, computed here -----------------------------------------
const STEMS = 3;
const CHANNELS = 2;
const RATE = 44_100;
const FRAMES = 4_096;
const GAINS = [1, 0.5, 0.25];
/** Stem s, channel c, frame k. Distinct per stem and channel, and not constant. */
const sample = (s, c, k) => Math.sin((2 * Math.PI * (110 * (s + 1) + 50 * c) * k) / RATE) * 0.3;

function expectedMix() {
  const out = [new Float32Array(FRAMES), new Float32Array(FRAMES)];
  for (let c = 0; c < CHANNELS; c++) {
    for (let k = 0; k < FRAMES; k++) {
      let acc = 0;
      for (let s = 0; s < STEMS; s++) acc += sample(s, c, k) * GAINS[s];
      out[c][k] = acc;
    }
  }
  return out;
}

const snr = (ref, got) => {
  let sig = 0;
  let err = 0;
  const n = Math.min(ref.length, got.length);
  for (let i = 0; i < n; i++) {
    sig += ref[i] * ref[i];
    err += (ref[i] - got[i]) * (ref[i] - got[i]);
  }
  if (err === 0) return Infinity;
  return 10 * Math.log10(sig / err);
};

/**
 * WebKit refuses `navigator.storage.getDirectory()` in an ephemeral session —
 * the same UnknownError Safari Private Browsing gives — so OPFS needs a real
 * profile on disk. Same convention as device-disk-run.mjs and stage4-resume.mjs.
 */
const browser = useWebkit ? null : await chromium.launch();
const context = browser
  ? await browser.newContext()
  : await webkit.launchPersistentContext(mkdtempSync(join(tmpdir(), 'disk-mixer-')));
const page = context.pages()[0] ?? (await context.newPage());
page.on('console', (m) => {
  if (m.type() === 'error') console.error('  page error:', m.text());
});
await page.goto(`${origin}/?debug`, { waitUntil: 'load' });

const isolated = await page.evaluate(() => globalThis.crossOriginIsolated === true);
console.log(`engine: ${useWebkit ? 'WebKit' : 'Chromium'} · ${await page.evaluate(() => navigator.userAgent)}`);
console.log(`cross-origin isolated: ${isolated}`);
if (!isolated) throw new Error('Page is not cross-origin isolated; SharedArrayBuffer is unavailable');

// ---------------------------------------------------------------- Part A -----
console.log('\nPart A — audio-thread mix, rendered offline and compared sample by sample');
const rendered = await page.evaluate(
  async ({ workletUrl, stems, channels, rate, frames, gains }) => {
    // Layout written here on purpose, independently of packages/core:
    // control slots (6 x int32), then one float32 gain per stem, then the audio.
    const CONTROL_SLOTS = 6;
    const [EPOCH, STATE, WRITE, READ, UNDERRUN, TOTAL] = [0, 1, 2, 3, 4, 5];
    const capacityFrames = frames; // whole clip fits, so no feeder is needed
    const controlBytes = CONTROL_SLOTS * 4;
    const gainBytes = stems * 4;
    const audioBytes = stems * channels * capacityFrames * 4;
    const sab = new SharedArrayBuffer(controlBytes + gainBytes + audioBytes);

    const control = new Int32Array(sab, 0, CONTROL_SLOTS);
    const gainView = new Float32Array(sab, controlBytes, stems);
    const audio = new Float32Array(sab, controlBytes + gainBytes, stems * channels * capacityFrames);

    const sampleAt = (s, c, k) => Math.sin((2 * Math.PI * (110 * (s + 1) + 50 * c) * k) / rate) * 0.3;
    for (let s = 0; s < stems; s++) {
      for (let c = 0; c < channels; c++) {
        const base = (s * channels + c) * capacityFrames;
        for (let k = 0; k < frames; k++) audio[base + k] = sampleAt(s, c, k);
      }
    }
    gainView.set(gains);
    control[EPOCH] = 0;
    control[STATE] = 1; // playing
    control[WRITE] = frames; // the producer has published the whole clip
    control[READ] = 0;
    control[UNDERRUN] = 0;
    control[TOTAL] = frames;

    const ctx = new OfflineAudioContext({ numberOfChannels: channels, length: frames, sampleRate: rate });
    await ctx.audioWorklet.addModule(workletUrl);
    const node = new AudioWorkletNode(ctx, 'stem-mixer', {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [channels],
      // The whole clip is already published, so any preroll is satisfied at
      // once; passing a real one keeps the gate on the tested path.
      processorOptions: { buffer: sab, stems, channels, capacityFrames, prerollFrames: 2_205 },
    });
    node.connect(ctx.destination);
    const buf = await ctx.startRendering();
    return {
      left: Array.from(buf.getChannelData(0)),
      right: Array.from(buf.getChannelData(1)),
      framesRead: control[READ],
      underrun: control[UNDERRUN],
    };
  },
  { workletUrl: `${origin}/assets/${workletFile}`, stems: STEMS, channels: CHANNELS, rate: RATE, frames: FRAMES, gains: GAINS },
);

const want = expectedMix();
// The worklet ramps gains over ~10 ms (441 frames) from 1, which is the real
// behaviour that stops a fader clicking; compare after the ramp has settled.
const SETTLE = 1_024;
const gotL = Float32Array.from(rendered.left).subarray(SETTLE);
const gotR = Float32Array.from(rendered.right).subarray(SETTLE);
const snrL = snr(want[0].subarray(SETTLE), gotL);
const snrR = snr(want[1].subarray(SETTLE), gotR);
console.log(`  frames consumed: ${rendered.framesRead} of ${FRAMES}, underrun ${rendered.underrun}`);
console.log(`  SNR vs expected mix: L ${snrL.toFixed(1)} dB, R ${snrR.toFixed(1)} dB`);

let failures = 0;
const check = (ok, label) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${label}`);
  if (!ok) failures++;
};
check(rendered.framesRead === FRAMES, `consumed every frame exactly once (${rendered.framesRead})`);
check(rendered.underrun === 0, `no underrun (${rendered.underrun})`);
check(snrL > 100 && snrR > 100, `both channels match the expected mix (>100 dB)`);
// Sample-lock: a per-stem offset of even one frame would wreck these SNRs,
// since the stems are different frequencies.
check(gotL.some((v) => v !== 0), 'output is not silence');


// ---------------------------------------------------------------- Part E -----
// The stretch path of the SAME built worklet: the Signalsmith WASM must
// instantiate inside AudioWorkletGlobalScope (no fetch, no atob, no document),
// transpose the tonal stems and not the drums, and consume input at the rate.
console.log('\nPart E — tempo/key in the built worklet, rendered offline');
const stretched = await page.evaluate(
  async ({ workletUrl, rate }) => {
    const stems = 2;
    const channels = 2;
    const seconds = 3;
    const frames = rate * seconds;
    const outFrames = rate * 2;
    const run = async (playRate, semitones, solo) => {
      const CONTROL_SLOTS = 6;
      const controlBytes = CONTROL_SLOTS * 4;
      const gainBytes = stems * 4;
      const sab = new SharedArrayBuffer(controlBytes + gainBytes + stems * channels * frames * 4);
      const control = new Int32Array(sab, 0, CONTROL_SLOTS);
      const gains = new Float32Array(sab, controlBytes, stems);
      const audio = new Float32Array(sab, controlBytes + gainBytes, stems * channels * frames);
      // Stem 0 'piano' 440 Hz (tonal bus), stem 1 'drums' 220 Hz (unpitched bus),
      // each with a click at 0.5 s to time the output against.
      const freq = [440, 220];
      for (let s = 0; s < stems; s++) {
        for (let c = 0; c < channels; c++) {
          const base = (s * channels + c) * frames;
          for (let k = 0; k < frames; k++) audio[base + k] = 0.25 * Math.sin((2 * Math.PI * freq[s] * k) / rate);
          for (let k = 0; k < 32; k++) audio[base + rate / 2 + k] = 1;
        }
      }
      gains.set(solo === 0 ? [1, 0] : [0, 1]);
      control[1] = 1;
      control[2] = frames;
      control[5] = frames;
      // Stretch params, also laid out here independently of core: 5 x int32
      // (engaged, report epoch, heard, status, done) then 2 x float32 (rate, semitones).
      const stretchSab = new SharedArrayBuffer(7 * 4);
      const sInts = new Int32Array(stretchSab, 0, 5);
      const sFloats = new Float32Array(stretchSab, 20, 2);
      sInts[0] = 1;
      sFloats[0] = playRate;
      sFloats[1] = semitones;

      // Instantiate in a realtime context's worklet scope first is not needed:
      // the processor waits, unconsumed, until the WASM is ready.
      const ctx = new OfflineAudioContext({ numberOfChannels: channels, length: outFrames, sampleRate: rate });
      await ctx.audioWorklet.addModule(workletUrl);
      const node = new AudioWorkletNode(ctx, 'stem-mixer', {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [channels],
        processorOptions: { buffer: sab, stems, channels, capacityFrames: frames, prerollFrames: 2_205, stretchBuffer: stretchSab, buses: [0, 1] },
      });
      node.connect(ctx.destination);
      // An offline render can start before the WASM has compiled; suspend at
      // the first quantum and wait for the ready flag the way the UI would.
      const ready = ctx.suspend(128 / rate);
      const started = ctx.startRendering();
      await ready;
      const t0 = performance.now();
      while (Atomics.load(sInts, 3) === 0 && performance.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 10));
      const status = Atomics.load(sInts, 3);
      await ctx.resume();
      const buf = await started;
      return { left: buf.getChannelData(0), status, heard: Atomics.load(sInts, 2), read: control[3], underrun: control[4] };
    };
    const dominant = (x, lo, hi) => {
      let best = 0;
      let bestHz = 0;
      for (let hz = lo; hz <= hi; hz += 0.5) {
        let re = 0;
        let im = 0;
        const w = (2 * Math.PI * hz) / rate;
        for (let n = 0; n < x.length; n++) {
          const h = 0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (x.length - 1));
          re += x[n] * h * Math.cos(w * n);
          im += x[n] * h * Math.sin(w * n);
        }
        if (re * re + im * im > best) {
          best = re * re + im * im;
          bestHz = hz;
        }
      }
      return bestHz;
    };
    const argmax = (x) => {
      let at = 0;
      for (let n = 0; n < x.length; n++) if (Math.abs(x[n]) > Math.abs(x[at])) at = n;
      return at;
    };
    const tonal = await run(0.75, 3, 0);
    const drums = await run(0.75, 3, 1);
    const seg = (x) => x.subarray(rate * 1.2, rate * 1.2 + 16_384);
    return {
      status: tonal.status,
      tonalHz: dominant(seg(tonal.left), 400, 600),
      drumsHz: dominant(seg(drums.left), 150, 300),
      tonalClick: argmax(tonal.left.subarray(0, rate)) / rate,
      drumsClick: argmax(drums.left.subarray(0, rate)) / rate,
      heard: tonal.heard / rate,
      read: tonal.read / rate,
      underrun: tonal.underrun,
    };
  },
  { workletUrl: `${origin}/assets/${workletFile}`, rate: RATE },
);
console.log(`  WASM status ${stretched.status}; tonal ${stretched.tonalHz} Hz, drums ${stretched.drumsHz} Hz`);
console.log(`  click heard at ${stretched.tonalClick.toFixed(3)} s (tonal) / ${stretched.drumsClick.toFixed(3)} s (drums), ideal ${(0.5 / 0.75).toFixed(3)} s`);
console.log(`  after 2 s of output at 0.75x: playhead ${stretched.heard.toFixed(3)} s, taken from the ring ${stretched.read.toFixed(3)} s, underrun ${stretched.underrun}`);
check(stretched.status === 1, 'the stretcher instantiates inside AudioWorkletGlobalScope');
check(Math.abs(stretched.tonalHz - 440 * 2 ** (3 / 12)) < 3, `tonal stems move up 3 semitones (${stretched.tonalHz} Hz, want 523.3)`);
check(Math.abs(stretched.drumsHz - 220) < 2, `drums keep their pitch (${stretched.drumsHz} Hz)`);
check(Math.abs(stretched.tonalClick - 0.5 / 0.75) < 0.025 && Math.abs(stretched.drumsClick - stretched.tonalClick) < 0.005, 'both buses play the click on time and together');
check(Math.abs(stretched.heard - 1.5) < 0.02, `playhead moves at 0.75x (${stretched.heard.toFixed(3)} s after 2 s)`);
check(stretched.underrun === 0, 'no underrun');

// ---------------------------------------------------------------- Part B -----
console.log('\nPart B — realtime: DiskStemPlayer over stems in OPFS');
const realtime = await page.evaluate(
  async ({ stems, channels, rate, seconds }) => {
    const hook = globalThis.__stemsplitDiskMixer;
    if (!hook) throw new Error('__stemsplitDiskMixer missing (needs ?debug)');
    const frames = Math.floor(rate * seconds);

    // Canonical 44-byte WAV, 24-bit, written by hand so this does not lean on
    // the same encoder the app uses.
    const wav = (stemIndex) => {
      const bytesPerSample = 3;
      const stride = bytesPerSample * channels;
      const data = frames * stride;
      const buf = new ArrayBuffer(44 + data);
      const v = new DataView(buf);
      const ascii = (off, text) => [...text].forEach((ch, i) => v.setUint8(off + i, ch.charCodeAt(0)));
      ascii(0, 'RIFF');
      v.setUint32(4, 36 + data, true);
      ascii(8, 'WAVE');
      ascii(12, 'fmt ');
      v.setUint32(16, 16, true);
      v.setUint16(20, 1, true);
      v.setUint16(22, channels, true);
      v.setUint32(24, rate, true);
      v.setUint32(28, rate * stride, true);
      v.setUint16(32, stride, true);
      v.setUint16(34, 24, true);
      ascii(36, 'data');
      v.setUint32(40, data, true);
      let off = 44;
      for (let k = 0; k < frames; k++) {
        for (let c = 0; c < channels; c++) {
          const x = Math.sin((2 * Math.PI * (110 * (stemIndex + 1) + 50 * c) * k) / rate) * 0.3;
          const q = Math.max(-8_388_608, Math.min(8_388_607, Math.round(x * 8_388_607)));
          v.setUint8(off, q & 0xff);
          v.setUint8(off + 1, (q >> 8) & 0xff);
          v.setUint8(off + 2, (q >> 16) & 0xff);
          off += 3;
        }
      }
      return new Blob([buf], { type: 'audio/wav' });
    };

    // Through OPFS, which is the path a phone actually uses.
    const dir = await navigator.storage.getDirectory();
    const names = ['drums', 'bass', 'vocals'].slice(0, stems);
    const files = [];
    for (let s = 0; s < names.length; s++) {
      const handle = await dir.getFileHandle(`e2e-${names[s]}.wav`, { create: true });
      const writable = await handle.createWritable();
      await writable.write(await wav(s).arrayBuffer());
      await writable.close();
      files.push({ stem: names[s], file: await handle.getFile() });
    }

    // Tap what reaches the speakers: anything connected to a destination is also
    // connected to an AnalyserNode, so the test can tell clicks from silence.
    const nativeConnect = AudioNode.prototype.connect;
    let tap = null;
    AudioNode.prototype.connect = function (target, ...rest) {
      if (target instanceof AudioDestinationNode) {
        tap = this.context.createAnalyser();
        tap.fftSize = 2048;
        nativeConnect.call(this, tap);
      }
      return nativeConnect.call(this, target, ...rest);
    };
    const player = await hook.DiskStemPlayer.create(files);
    AudioNode.prototype.connect = nativeConnect;
    const tapBuffer = new Float32Array(2048);
    const outputPeak = () => {
      tap.getFloatTimeDomainData(tapBuffer);
      let m = 0;
      for (const v of tapBuffer) m = Math.max(m, Math.abs(v));
      return m;
    };
    const timeline = [];
    await player.play();
    for (let i = 0; i < 12; i++) {
      await new Promise((r) => setTimeout(r, 100));
      timeline.push(Number(player.position.toFixed(3)));
    }
    const midway = player.position;
    player.seek(0.1);
    await new Promise((r) => setTimeout(r, 300));
    const afterSeek = player.position;
    const underrunAfterSeek = player.underrunFrames;

    // Forward, to within less than one feeder chunk of the end: the consumer
    // must stop at the end of what this epoch delivers, not at the song's
    // length counted from the seek point.
    player.seek(player.duration - 0.4);
    await new Promise((r) => setTimeout(r, 900));
    const nearEnd = player.position;
    const endedAtEnd = player.ended;
    const underrunAtEnd = player.underrunFrames;

    player.seek(1);
    await new Promise((r) => setTimeout(r, 200));
    player.pause();
    await new Promise((r) => setTimeout(r, 150));
    const paused = player.position;
    await new Promise((r) => setTimeout(r, 150));
    const stillPaused = player.position;


    // Tempo/key through the public API: enable, play, measure the clock's speed,
    // switch back to unity mid-play, and check nothing jumps.
    const t0 = performance.now();
    while (player.stretchStatus === 'loading' && performance.now() - t0 < 5_000) await new Promise((r) => setTimeout(r, 20));
    const stretchStatus = player.stretchStatus;
    player.seek(1);
    player.setStretch({ rate: 0.5, semitones: 2 });
    await player.play();
    await new Promise((r) => setTimeout(r, 400));
    const s0 = player.position;
    const w0 = performance.now();
    await new Promise((r) => setTimeout(r, 1_000));
    const s1 = player.position;
    const stretchSpeed = (s1 - s0) / ((performance.now() - w0) / 1_000);
    const underrunStretched = player.underrunFrames;
    const beforeUnity = player.position;
    player.setStretch({ rate: 1, semitones: 0 });
    const justAfterUnity = player.position;
    await new Promise((r) => setTimeout(r, 300));
    const afterUnity = player.position;
    player.setStretch({ rate: 1.5, semitones: -3 });
    player.seek(player.duration - 0.3);
    await new Promise((r) => setTimeout(r, 900));
    const stretchedEnd = player.ended;
    const underrunStretchedEnd = player.underrunFrames;
    player.pause();

    // Beat grid: a click on a 120 BPM grid and a 0.5 s loop, at unity and at
    // 0.75x. The wrap is the feeder's, not a seek, so the position must stay in
    // [2.0, 2.5) and come back round without a dropout or an end.
    const beats = Array.from({ length: 12 }, (_, i) => i * 0.5);
    player.setClick({ beats, downbeats: beats.filter((_, i) => i % 4 === 0) }, 0.5);
    const loopRun = async (rate) => {
      player.setStretch({ rate, semitones: 0 });
      player.setLoop({ startSec: 2, endSec: 2.5 });
      await player.play();
      await new Promise((r) => setTimeout(r, 300));
      const before = player.underrunFrames;
      const seen = [];
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 50));
        seen.push(player.position);
      }
      const wraps = seen.filter((t, i) => i > 0 && t < seen[i - 1] - 0.2).length;
      const out = { rate, min: Math.min(...seen), max: Math.max(...seen), wraps, ended: player.ended, underrun: player.underrunFrames - before, loop: player.loop };
      player.pause();
      return out;
    };
    const loops = [await loopRun(1), await loopRun(0.75)];
    player.setLoop(null);
    const loopCleared = player.loop === null;

    // Count-in with the song's click OFF: from 2.0 s (a downbeat) a bar of four
    // 0.5 s beats is 2.0 s of lead-in, during which the playhead must hold at
    // the start; then the song plays. At 0.5x the lead-in lasts twice as long,
    // because it is in the ring with the song and goes through the stretcher.
    player.setClick({ beats, downbeats: beats.filter((_, i) => i % 4 === 0) }, 0);
    player.setCountIn(true, 0.5);
    const countInRun = async (rate, level = 0.5) => {
      player.setCountIn(true, level);
      player.setStretch({ rate, semitones: 0 });
      player.seek(2);
      const before = player.underrunFrames;
      await player.play();
      const t0 = performance.now();
      let endedAt = null;
      let held = 0;
      let firstCounting = null;
      let peakCounting = 0;
      while (performance.now() - t0 < (2 / rate + 0.8) * 1_000) {
        await new Promise((r) => setTimeout(r, 25));
        const counting = player.countingIn;
        if (firstCounting === null) firstCounting = counting;
        // Listen only well inside the lead-in. The first 100 ms: the analyser's
        // 2048-frame window (46 ms) still holds what played before the pause
        // (measured 0.54 at 25 ms, 0 from 75 ms). The last 150 ms: a stretcher's
        // window reaches ahead, so the song's first onset rings in early
        // (measured at 0.5x: 0.144 at 25 ms before the count-in ends).
        const elapsed = performance.now() - t0;
        if (counting) {
          held = Math.max(held, Math.abs(player.position - 2));
          if (elapsed > 100 && elapsed < (2 / rate - 0.15) * 1_000) peakCounting = Math.max(peakCounting, outputPeak());
        }
        else if (endedAt === null) endedAt = (performance.now() - t0) / 1_000;
      }
      const out = { rate, level, firstCounting, endedAt, held, peakCounting, after: player.position, underrun: player.underrunFrames - before };
      player.pause();
      return out;
    };
    const countIns = [await countInRun(1), await countInRun(0.5)];
    // Level 0: the lead-in must then be silence, which also shows the stems are
    // not playing under it (so the clicks above are the count-in's own).
    const silentCountIns = [await countInRun(1, 0), await countInRun(0.5, 0)];
    player.setCountIn(false, 0);
    player.seek(2);
    await player.play();
    const noCountIn = player.countingIn;
    await new Promise((r) => setTimeout(r, 300));
    const noCountInMoved = player.position > 2.1;
    player.pause();
    player.setClick(null, 0);
    const result = {
      loops,
      loopCleared,
      countIns,
      silentCountIns,
      noCountIn,
      noCountInMoved,
      stretchStatus,
      stretchSpeed,
      underrunStretched,
      beforeUnity,
      justAfterUnity,
      afterUnity,
      stretchedEnd,
      underrunStretchedEnd,
      duration: player.duration,
      sampleRate: player.sampleRate,
      contextRate: player.context.sampleRate,
      timeline,
      midway,
      afterSeek,
      underrunAfterSeek,
      nearEnd,
      endedAtEnd,
      underrunAtEnd,
      pausedHolds: Math.abs(stillPaused - paused) < 0.02,
      underrunFrames: player.underrunFrames,
      stems: player.stems,
    };
    await player.close();
    for (const name of names) await dir.removeEntry(`e2e-${name}.wav`).catch(() => {});
    return result;
  },
  { stems: STEMS, channels: CHANNELS, rate: RATE, seconds: 6 },
);

console.log(`  duration ${realtime.duration.toFixed(2)} s, stems ${realtime.stems.join(', ')}`);
console.log(`  context rate ${realtime.contextRate} Hz vs stems ${realtime.sampleRate} Hz`);
console.log(`  position over 1.2 s: ${realtime.timeline.join(' ')}`);
console.log(`  after seek to 0.1 s: ${realtime.afterSeek.toFixed(3)} s (underrun ${realtime.underrunAfterSeek})`);
console.log(`  after seek to the last 0.4 s: ${realtime.nearEnd.toFixed(3)} s, ended ${realtime.endedAtEnd} (underrun ${realtime.underrunAtEnd})`);
console.log(`  underrun frames: ${realtime.underrunFrames}`);

check(Math.abs(realtime.duration - 6) < 0.01, `duration read from the stored headers (${realtime.duration.toFixed(2)} s)`);
check(realtime.contextRate === realtime.sampleRate, 'context runs at the stems rate, so nothing is detuned');
check(realtime.midway > 0.4, `playback advanced on one clock (${realtime.midway.toFixed(2)} s)`);
check(
  realtime.timeline.every((t, i) => i === 0 || t >= realtime.timeline[i - 1]),
  'position is monotonic while playing',
);
check(realtime.afterSeek > 0.1 && realtime.afterSeek < realtime.midway, `seek moved the clock back (${realtime.afterSeek.toFixed(2)} s)`);
check(
  realtime.nearEnd > realtime.duration - 0.1 && realtime.endedAtEnd,
  `a forward seek plays its tail and stops at the end (${realtime.nearEnd.toFixed(2)} s, ended ${realtime.endedAtEnd})`,
);
// Measured per epoch, not at the end of the run: every reset zeroes the
// counter, so a seek after the fact would hide the starvation.
check(realtime.underrunAfterSeek === 0, `a backward seek refills before playing (${realtime.underrunAfterSeek} frames)`);
check(
  realtime.underrunAtEnd === 0,
  `the tail does not starve waiting for frames that will never come (${realtime.underrunAtEnd} frames)`,
);
check(realtime.pausedHolds, 'pause holds the position');
check(realtime.underrunFrames === 0, `fed from disk without a dropout (${realtime.underrunFrames} frames)`);
console.log(`  stretcher ${realtime.stretchStatus}; clock at 0.5x ran ${realtime.stretchSpeed.toFixed(3)} s per s (underrun ${realtime.underrunStretched})`);
console.log(`  back to unity: ${realtime.beforeUnity.toFixed(3)} → ${realtime.justAfterUnity.toFixed(3)} → ${realtime.afterUnity.toFixed(3)} s after 0.3 s`);
check(realtime.stretchStatus === 'ready', 'the stretcher is ready in a realtime context');
check(Math.abs(realtime.stretchSpeed - 0.5) < 0.06, `the playhead runs at half speed at 0.5x (${realtime.stretchSpeed.toFixed(3)})`);
check(realtime.underrunStretched === 0, `no dropout while stretching (${realtime.underrunStretched} frames)`);
check(Math.abs(realtime.justAfterUnity - realtime.beforeUnity) < 0.05, 'switching back to unity does not jump the playhead');
check(realtime.afterUnity > realtime.justAfterUnity + 0.15, `and playback carries on at full speed (${realtime.afterUnity.toFixed(3)} s)`);
check(realtime.stretchedEnd && realtime.underrunStretchedEnd === 0, `a stretched tail drains and ends cleanly (ended ${realtime.stretchedEnd}, underrun ${realtime.underrunStretchedEnd})`);

for (const l of realtime.loops) {
  console.log(`  loop 2.0–2.5 s at ${l.rate}x: position ${l.min.toFixed(3)}–${l.max.toFixed(3)} s, ${l.wraps} wraps, underrun ${l.underrun}`);
  check(l.min >= 1.99 && l.max < 2.51, `the playhead stays inside the loop at ${l.rate}x`);
  check(l.wraps >= 2 && !l.ended, `the loop wraps (${l.wraps} times in 2 s) and never ends at ${l.rate}x`);
  check(l.underrun === 0, `the wrap is gapless: no dropout with the click lane on at ${l.rate}x (${l.underrun} frames)`);
}
for (const c of realtime.countIns) {
  const lead = 2 / c.rate;
  console.log(`  count-in at ${c.rate}x: counting at start ${c.firstCounting}, over after ${c.endedAt?.toFixed(2)} s (bar ${lead.toFixed(2)} s), held within ${(c.held * 1000).toFixed(1)} ms, then ${c.after.toFixed(2)} s`);
  check(c.firstCounting === true, `playback starts with the count-in at ${c.rate}x`);
  check(c.endedAt !== null && Math.abs(c.endedAt - lead) < 0.25, `the count-in lasts one bar at the playing tempo (${c.endedAt?.toFixed(2)} s for ${lead.toFixed(2)} s at ${c.rate}x)`);
  check(c.held < 0.005, `the playhead holds at the start during the count-in at ${c.rate}x`);
  check(c.after > 2.2, `the song plays from the start afterwards at ${c.rate}x (${c.after.toFixed(2)} s)`);
  check(c.underrun === 0, `no dropout across the count-in at ${c.rate}x (${c.underrun} frames)`);
  check(c.peakCounting > 0.1, `the count-in is audible with the song's click off at ${c.rate}x (output peak ${c.peakCounting.toFixed(3)})`);
}
for (const c of realtime.silentCountIns) {
  // Below -40 dB, not 0: the stretcher's prerun leaves a -48 dB trace (measured 0.004).
  check(c.peakCounting < 0.01 && c.endedAt !== null, `at level 0 the lead-in is silence at ${c.rate}x: no stems under it (peak ${c.peakCounting.toExponential(1)})`);
}
check(realtime.noCountIn === false && realtime.noCountInMoved, 'with the count-in off, playback starts at once');
check(realtime.loopCleared, 'stop looping clears the loop');

// ---------------------------------------------------------------- Part C -----
// The same path a person takes: the diagnostics card, which is also how a
// physical phone (where Playwright cannot reach) answers for itself.
console.log('\nPart C — the on-device self-check card, driven as a person would');
await page.goto(`${origin}/#diagnostics`, { waitUntil: 'load' });
await page.getByRole('button', { name: 'Check the synced mixer' }).click();
await page.waitForSelector('.mixer-check pre', { timeout: 60_000 });
await page.waitForFunction(() => !document.querySelector('.mixer-check button')?.disabled, { timeout: 60_000 });
const verdict = (await page.locator('.mixer-check__verdict').textContent())?.trim() ?? '';
const report = (await page.locator('.mixer-check pre').textContent()) ?? '';
for (const line of report.split('\n')) if (line.trim()) console.log(`    ${line}`);
check(verdict === 'Works on this device', `the card reports success (${verdict})`);
check(/Dropouts: none/.test(report), 'the card measured no dropouts');
check(/stems together for \d/.test(report), 'the card actually played, rather than only probing features');
check(/ran at 0\.(4[0-9]|5[0-9]|60) s per second/.test(report), 'the card measured half speed with the stretcher');
check(/Count-in: the playhead held at the start/.test(report), 'the card measured the count-in holding the playhead');

// ---------------------------------------------------------------- Part D -----
// A browser that will not start audio must be reported, not hung. `resume()`
// does not reject in that case: the spec leaves its promise unsettled for ever,
// so an unbounded await would freeze the card with its button disabled AND skip
// the cleanup that deletes the test stems. No browser flag reaches this state
// in headless, so inject exactly the behaviour the spec mandates.
console.log('\nPart D — a device that refuses to start audio');
await context.addInitScript(() => {
  // Both halves of the real condition: the context stays suspended AND the
  // promise never settles. Injecting only the second leaves audio genuinely
  // running, so the check would honestly pass and prove nothing.
  Object.defineProperty(BaseAudioContext.prototype, 'state', { get: () => 'suspended', configurable: true });
  AudioContext.prototype.resume = function neverSettles() {
    return new Promise(() => {});
  };
});
// A distinct URL, not just a new hash: navigating to the same document with a
// different fragment does not reload it, so the init script above would never
// run and this part would quietly re-measure a working device.
await page.goto(`${origin}/?blocked=1#diagnostics`, { waitUntil: 'load' });
const injected = await page.evaluate(() => new AudioContext().state);
check(injected === 'suspended', `the refusal is actually injected (context reads "${injected}")`);
const blockedStart = Date.now();
await page.getByRole('button', { name: 'Check the synced mixer' }).click();
let blockedVerdict = '(the check never returned)';
try {
  await page.waitForFunction(() => !document.querySelector('.mixer-check button')?.disabled, { timeout: 20_000 });
  blockedVerdict = (await page.locator('.mixer-check__verdict').textContent())?.trim() ?? '';
} catch {
  /* left as "never returned", which is the failure this part exists for */
}
const blockedMs = Date.now() - blockedStart;
// Nothing may be left behind in storage when the check gives up.
const leftovers = await page.evaluate(async () => {
  const root = await navigator.storage.getDirectory();
  const names = [];
  for await (const name of root.keys()) names.push(name);
  return names.filter((n) => n.includes('selfcheck'));
});
console.log(`  returned in ${blockedMs} ms with: ${blockedVerdict}`);
console.log(`  leftover storage entries: ${leftovers.length === 0 ? 'none' : leftovers.join(', ')}`);
check(blockedVerdict === 'Could not measure playback', `reports the refusal instead of hanging (${blockedVerdict})`);
check(blockedMs < 15_000, `gives up promptly (${blockedMs} ms)`);
check(leftovers.length === 0, 'deletes its test stems even when it gives up');

await context.close();
if (browser) await browser.close();
console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) FAILED.`);
process.exit(failures === 0 ? 0 : 1);
