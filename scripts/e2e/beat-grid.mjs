/**
 * Beat grid end to end in a real browser: the built beat-analysis worker,
 * onnxruntime-web (WASM), the pinned Beat This! graph fetched and sha-verified
 * through the model cache, over synthetic stems at 120 BPM (a kick on every
 * beat, an accented one on every downbeat, a new chord every bar on the
 * tonal stem), written as WAVs by hand.
 *
 * Setup (the model is served the way a mirror would, addressed by sha256):
 *   VITE_MODEL_MIRROR=/__models npm run build:web
 *   cp beat_this-small0.onnx apps/web/dist/__models/<BEAT_MODEL.sha256>.onnx
 *   (cd apps/web && npx vite preview --port 4173)
 *   NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/beat-grid.mjs http://localhost:4173 [--webkit]
 */
import { createRequire } from 'node:module';

// NODE_PATH reaches CommonJS resolution only, so load Playwright through require (same as disk-mixer.mjs).
const { chromium, webkit } = createRequire(import.meta.url)('playwright');

const origin = process.argv[2] ?? 'http://localhost:4173';
const useWebkit = process.argv.includes('--webkit');
let failures = 0;
const check = (ok, what) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};

const userDataDir = `/tmp/beat-grid-e2e-${Date.now()}`;
// WebKit needs a persistent context: an ephemeral one refuses OPFS like Private Browsing.
const context = await (useWebkit ? webkit : chromium).launchPersistentContext(userDataDir, { headless: true });
const page = context.pages()[0] ?? (await context.newPage());
await page.goto(`${origin}/?debug`, { waitUntil: 'load' });
await page.waitForFunction(() => globalThis.__stemsplitBeats !== undefined, null, { timeout: 30_000 });
console.log(`engine: ${useWebkit ? 'WebKit' : 'Chromium'}`);

const result = await page.evaluate(async () => {
  const rate = 44_100;
  const seconds = 20;
  const frames = rate * seconds;
  const bpm = 120;
  const wav = (render) => {
    const data = frames * 2 * 3;
    const buf = new ArrayBuffer(44 + data);
    const v = new DataView(buf);
    const ascii = (off, t) => [...t].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
    ascii(0, 'RIFF'); v.setUint32(4, 36 + data, true); ascii(8, 'WAVE'); ascii(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, rate, true);
    v.setUint32(28, rate * 6, true); v.setUint16(32, 6, true); v.setUint16(34, 24, true); ascii(36, 'data'); v.setUint32(40, data, true);
    let off = 44;
    for (let k = 0; k < frames; k++) {
      const q = Math.max(-8_388_608, Math.min(8_388_607, Math.round(render(k) * 8_388_607)));
      for (let c = 0; c < 2; c++) {
        v.setUint8(off, q & 0xff); v.setUint8(off + 1, (q >> 8) & 0xff); v.setUint8(off + 2, (q >> 16) & 0xff);
        off += 3;
      }
    }
    return new Blob([buf], { type: 'audio/wav' });
  };
  const period = (60 / bpm) * rate;
  const kick = (k) => {
    const beat = Math.floor(k / period);
    const t = (k - beat * period) / rate;
    const amp = beat % 4 === 0 ? 0.9 : 0.5;
    return t < 0.15 ? amp * Math.exp(-t * 30) * Math.sin(2 * Math.PI * (50 + 100 * Math.exp(-t * 40)) * t) : 0;
  };
  const hat = (k) => {
    const half = period / 2;
    const t = (k - Math.floor(k / half) * half) / rate;
    return t < 0.03 ? 0.15 * Math.exp(-t * 150) * Math.sin(k * 1.7) * Math.sin(k * 0.93) : 0;
  };
  // A new chord every bar (I-vi-IV-V in A): harmonic change is what tells a
  // beat tracker where a bar starts; accents alone do not (measured: with one
  // sustained chord every beat came back as a downbeat).
  const progression = [[220, 277.2, 329.6], [185, 220, 277.2], [146.8, 185, 220], [164.8, 207.7, 246.9]];
  const chord = (k) => {
    const bar = Math.floor(k / (4 * period));
    const t = (k - bar * 4 * period) / rate;
    const env = Math.min(1, t * 50) * Math.exp(-t * 0.8);
    return 0.09 * env * progression[bar % 4].reduce((sum, f) => sum + Math.sin((2 * Math.PI * f * k) / rate), 0);
  };
  const files = [wav((k) => kick(k) + hat(k)), wav(chord)];

  const phases = new Set();
  let threads = null;
  const t0 = performance.now();
  const grid = await globalThis.__stemsplitBeats.runBeatAnalysis(files, (m) => {
    if (m.type === 'session') threads = m.threads;
    phases.add(m.type === 'progress' ? m.phase : m.type);
  }).result;
  const ms = performance.now() - t0;
  const cached = await caches.has('models-beat-this-small0');
  const env = { isolated: self.crossOriginIsolated, cores: navigator.hardwareConcurrency };
  return { grid, ms, phases: [...phases], cached, expectedBeats: seconds * (bpm / 60), threads, env };
});

const { grid } = result;
const ibis = grid.beats.slice(1).map((b, i) => b - grid.beats[i]);
const median = [...ibis].sort((a, b) => a - b)[ibis.length >> 1];
const onGrid = grid.beats.filter((b) => Math.abs(b / 0.5 - Math.round(b / 0.5)) * 0.5 <= 0.07).length;
const downOnBars = grid.downbeats.filter((d) => Math.abs(d / 2 - Math.round(d / 2)) * 2 <= 0.07).length;
console.log(`  ${grid.beats.length} beats, ${grid.downbeats.length} downbeats in ${(result.ms / 1000).toFixed(1)} s (incl. model download); phases ${result.phases.join(', ')}`);
console.log(`  first beats ${grid.beats.slice(0, 5).map((b) => b.toFixed(2)).join(' ')} · downbeats ${grid.downbeats.slice(0, 5).map((b) => b.toFixed(2)).join(' ')}`);
check(Math.abs(60 / median - 120) < 1, `tempo read as 120 BPM (${(60 / median).toFixed(2)})`);
check(onGrid >= 0.95 * grid.beats.length && grid.beats.length >= 0.9 * result.expectedBeats, `beats sit on the 0.5 s grid (${onGrid}/${grid.beats.length}, expected ~${result.expectedBeats})`);
check(grid.downbeats.length >= 7 && downOnBars >= 0.9 * grid.downbeats.length, `downbeats on the bar lines every 2 s (${downOnBars}/${grid.downbeats.length})`);
check(Math.abs(grid.durationSec - 20) < 0.001 && grid.modelSha256.length === 64, 'the grid records the song length and the model it came from');
check(result.phases.includes('model-progress') && result.phases.includes('reading') && result.phases.includes('tracking'), 'progress reported for download, reading and tracking');
check(result.cached, 'the verified model is in the cache for next time');
// One core is left for audio: with isolation and > 1 core the session must be threaded (not the 1-thread retry).
const wantThreads = result.env.isolated ? Math.max(1, Math.min(4, result.env.cores - 1)) : 1;
check(result.threads === wantThreads, `session ran on ${result.threads} WASM thread(s), expected ${wantThreads} (isolated ${result.env.isolated}, ${result.env.cores} cores)`);

await context.close();
console.log(failures === 0 ? 'All checks passed.' : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
