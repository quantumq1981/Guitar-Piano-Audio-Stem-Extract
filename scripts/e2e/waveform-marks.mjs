/**
 * Bar lines and the loop span on the stored-stems waveforms, in the real app.
 *
 * Seeds a finished device run straight into OPFS (run.json, two 60 s stems at
 * 120 BPM, and a beats.json for them), opens it from the home screen the way a
 * person would, and checks what the waveforms draw: a line every 2nd bar (30
 * bars at 5.3 bins are thinned to phrases, core waveformMarks), the same on every row, and a shaded span after "Loop 2 bars". Optionally
 * writes a screenshot.
 *
 *   npm run build:web && (cd apps/web && npx vite preview --port 4173)
 *   NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/waveform-marks.mjs http://localhost:4173 [--webkit] [--shot out.png]
 *
 * No model is needed: the grid is stored, so "Find the beats" is never pressed.
 */
import { createRequire } from 'node:module';
import { BEAT_MODEL } from '../../packages/core/src/models/beat-model.ts';
import { RUN_MANIFEST_VERSION } from '../../packages/core/src/separation/resume.ts';

const { chromium, webkit } = createRequire(import.meta.url)('playwright');

const origin = process.argv[2] ?? 'http://localhost:4173';
const useWebkit = process.argv.includes('--webkit');
const shotAt = process.argv.indexOf('--shot');
const shot = shotAt > 0 ? process.argv[shotAt + 1] : null;
let failures = 0;
const check = (ok, what) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};

const rate = 44_100;
const seconds = 60;
const bpm = 120;
const beats = Array.from({ length: seconds * (bpm / 60) }, (_, i) => i * (60 / bpm));
const grid = {
  version: 1,
  modelSha256: BEAT_MODEL.sha256,
  durationSec: seconds,
  beats,
  downbeats: beats.filter((_, i) => i % 4 === 0),
};
const manifest = {
  version: RUN_MANIFEST_VERSION,
  modelId: 'e2e-seeded',
  graphSha256: '0'.repeat(64),
  totalFrames: rate * seconds,
  sampleRate: rate,
  channels: 2,
  segmentFrames: 343_980,
  overlapRatio: 0.25,
  sampleFormat: 'pcm16',
  stems: ['drums', 'bass'],
  source: { name: 'Marks test', bytes: 1 },
  threads: 1,
  createdAt: new Date(0).toISOString(),
};

const userDataDir = `/tmp/waveform-marks-e2e-${Date.now()}`;
const context = await (useWebkit ? webkit : chromium).launchPersistentContext(userDataDir, {
  headless: true,
  viewport: { width: 390, height: 844 },
  deviceScaleFactor: shot ? 2 : 1,
});
const page = context.pages()[0] ?? (await context.newPage());
await page.goto(origin, { waitUntil: 'load' });
console.log(`engine: ${useWebkit ? 'WebKit' : 'Chromium'}`);

await page.evaluate(
  async ({ manifest, grid, bpm }) => {
    const { totalFrames: frames, sampleRate: rate } = manifest;
    const wav = (render) => {
      const buf = new ArrayBuffer(44 + frames * 4);
      const v = new DataView(buf);
      const ascii = (off, t) => [...t].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
      ascii(0, 'RIFF'); v.setUint32(4, 36 + frames * 4, true); ascii(8, 'WAVE'); ascii(12, 'fmt ');
      v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, rate, true);
      v.setUint32(28, rate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); ascii(36, 'data'); v.setUint32(40, frames * 4, true);
      const pcm = new Int16Array(buf, 44);
      for (let k = 0; k < frames; k++) pcm[2 * k] = pcm[2 * k + 1] = Math.round(render(k) * 32_000);
      return buf;
    };
    const period = (60 / bpm) * rate;
    const kick = (k) => {
      const t = (k % period) / rate;
      return t < 0.15 ? Math.exp(-t * 30) * Math.sin(2 * Math.PI * 60 * t) : 0;
    };
    const bass = (k) => 0.4 * Math.sin((2 * Math.PI * 55 * k) / rate) * (0.5 + 0.5 * Math.sin((2 * Math.PI * k) / (rate * 8)));
    const root = await navigator.storage.getDirectory();
    await root.removeEntry('device-run', { recursive: true }).catch(() => {});
    const dir = await root.getDirectoryHandle('device-run', { create: true });
    const put = async (name, data) => {
      const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
      await w.write(data);
      await w.close();
    };
    await put('drums.wav', wav(kick));
    await put('bass.wav', wav(bass));
    await put('run.json', JSON.stringify(manifest));
    await put('beats.json', JSON.stringify(grid));
  },
  { manifest, grid, bpm },
);

await page.reload({ waitUntil: 'load' });
await page.locator('button.row-card', { hasText: 'Marks test' }).click({ timeout: 15_000 });
await page.getByText('Stems on this device').waitFor({ timeout: 15_000 });
const rows = page.locator('.stem-row');
await page.waitForFunction(() => document.querySelectorAll('.stem-row svg.wave').length === 2, null, { timeout: 30_000 });

// The stored grid is read by BeatControls; the bars appear once it is ready.
await page.waitForFunction(() => document.querySelectorAll('svg.wave line.wave__bar').length > 0, null, { timeout: 15_000 }).catch(() => {});
const counts = await page.$$eval('svg.wave', (svgs) => svgs.map((s) => s.querySelectorAll('line.wave__bar').length));
check((await rows.count()) === 2, 'two stem rows');

// The key worker reads the stored WAVs off OPFS. These stems hold a 55 Hz bass and a kick only: below the
// estimate's 65 Hz floor and unpitched, so the honest answer is "no key", not a guess.
const keyNote = page.locator('.practice__key .practice__note');
await page.getByText(/No key to find|Song in /).waitFor({ timeout: 20_000 });
check(/^No key to find/.test((await keyNote.textContent()) ?? ''), `the key worker runs on stored stems and declines to guess (${await keyNote.textContent()})`);
const presetNames = await page.getByRole('group', { name: 'Quick mixes' }).getByRole('button').allTextContents();
check(presetNames.join('|') === 'All|No drums|No bass', `quick mixes on stored stems, no vocal presets without vocals (${presetNames.join(', ')})`);
check(counts.length === 2 && counts.every((n) => n === 15), `a line every 2nd bar on every row (${counts.join(', ')}, expected 15 of 30 bars)`);
const xs = await page.$$eval('svg.wave:first-of-type line.wave__bar', (ls) => ls.slice(0, 3).map((l) => Number(l.getAttribute('x1'))));
const bins = await page.$eval('svg.wave', (s) => Number(s.getAttribute('viewBox').split(' ')[2]));
const step = (2 * bins) / seconds; // a bar is 2 s
check(Math.abs(xs[0]) < 1e-9 && Math.abs(xs[1] - 2 * step) < 1e-6 && Math.abs(xs[2] - 4 * step) < 1e-6, `lines on bars 1, 3, 5 (${xs.map((x) => x.toFixed(2)).join(', ')} of ${bins} bins)`);
check((await page.locator('rect.wave__loop').count()) === 0, 'no loop span before a loop is set');

await page.getByRole('button', { name: 'Loop 2 bars from here' }).click();
await page.waitForFunction(() => document.querySelectorAll('rect.wave__loop').length === 2, null, { timeout: 5_000 }).catch(() => {});
const spans = await page.$$eval('rect.wave__loop', (rs) => rs.map((r) => [Number(r.getAttribute('x')), Number(r.getAttribute('width'))]));
check(spans.length === 2 && spans.every(([x, w]) => Math.abs(x) < 1e-9 && Math.abs(w - 2 * step) < 1e-6), `loop span over bars 1-2 on every row (${JSON.stringify(spans)})`);
if (shot) {
  await page.locator('.stem-list').scrollIntoViewIfNeeded();
  await page.screenshot({ path: shot, fullPage: true });
  console.log(`  screenshot ${shot}`);
}
await page.getByRole('button', { name: 'Stop looping' }).click();
await page.waitForFunction(() => document.querySelectorAll('rect.wave__loop').length === 0, null, { timeout: 5_000 }).catch(() => {});
check((await page.locator('rect.wave__loop').count()) === 0, 'loop span gone after Stop looping');

await page.evaluate(async () => (await navigator.storage.getDirectory()).removeEntry('device-run', { recursive: true }));
await context.close();
console.log(failures === 0 ? 'All checks passed.' : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
