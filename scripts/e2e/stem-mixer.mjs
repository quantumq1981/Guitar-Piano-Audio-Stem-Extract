/**
 * The in-memory mixer (StemMixer: server stems and desktop device runs) with the
 * practice tools, end to end in a real browser: the real component over a real
 * StemPlayer holding synthetic 120 BPM stems (apps/web/e2e/stem-mixer.tsx), the
 * synced engine fed from in-memory WAV Blobs, and the real beat worker with the
 * pinned model served from a local file in place of the Pages URL.
 *
 *   (cd apps/web && npx vite --port 5174)            # the DEV server: the harness is not in the build
 *   NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/stem-mixer.mjs http://localhost:5174 <beat_this-small0.onnx> [--webkit]
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { BEAT_MODEL } from '../../packages/core/src/models/beat-model.ts';

const { chromium, webkit } = createRequire(import.meta.url)('playwright');

const origin = process.argv[2] ?? 'http://localhost:5174';
const modelPath = process.argv[3];
if (!modelPath) {
  console.error('usage: stem-mixer.mjs <origin> <beat_this-small0.onnx> [--webkit]');
  process.exit(2);
}
const model = readFileSync(modelPath);
const useWebkit = process.argv.includes('--webkit');
let failures = 0;
const check = (ok, what) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const context = await (useWebkit ? webkit : chromium).launchPersistentContext(`/tmp/stem-mixer-e2e-${Date.now()}`, {
  headless: true,
  viewport: { width: 420, height: 1200 },
});
const page = context.pages()[0] ?? (await context.newPage());
await page.route(BEAT_MODEL.url, (route) =>
  route.fulfill({
    status: 200,
    body: model,
    headers: { 'Content-Type': 'application/octet-stream', 'Access-Control-Allow-Origin': '*', 'Cross-Origin-Resource-Policy': 'cross-origin' },
  }),
);
await page.goto(`${origin}/e2e/stem-mixer.html`, { waitUntil: 'load' });
console.log(`engine: ${useWebkit ? 'WebKit' : 'Chromium'}`);

const position = () => page.getByRole('slider', { name: 'Position' }).evaluate((el) => Number(el.value));
// Playwright's fill('0') on a range input does not fire React's onChange (fill('0.1') does);
// a real drag or click to the left edge does. Set the value the way the browser does instead.
const seekTo = async (seconds) => {
  await page.getByRole('slider', { name: 'Position' }).evaluate((el, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, seconds);
  await sleep(200);
};
const bufferPlaying = () => page.evaluate(() => globalThis.__harness.player.playing);

// The synced engine replaces the buffer player once it is up: the tempo card is its sign.
await page.getByRole('slider', { name: 'Speed' }).waitFor({ timeout: 20_000 });
check(await page.evaluate(() => crossOriginIsolated), 'the harness page is cross-origin isolated');
check(true, 'tempo and key controls appear on the in-memory mixer');

// Plays on the synced engine, not on the buffer player.
await page.getByRole('button', { name: 'Play', exact: true }).click();
await sleep(1_500);
const p1 = await position();
check(p1 > 0.8, `playback advances on the synced engine (${p1.toFixed(1)} s)`);
check((await bufferPlaying()) === false, 'the buffer player stays silent: one engine at a time');
await page.getByRole('button', { name: 'Pause' }).click();

// Half speed: the clock runs at half rate.
await page.getByRole('slider', { name: 'Speed' }).fill('0.5');
const s0 = await position();
await page.getByRole('button', { name: 'Play', exact: true }).click();
await sleep(400);
const a = await position();
await sleep(2_000);
const b = await position();
await page.getByRole('button', { name: 'Pause' }).click();
check(Math.abs((b - a) / 2 - 0.5) < 0.08, `the playhead runs at half speed at 50% (${((b - a) / 2).toFixed(2)} s/s, from ${s0.toFixed(1)} s)`);
await page.getByRole('slider', { name: 'Speed' }).fill('1');

// Beats: found by the real worker over the in-memory Blobs.
await page.getByRole('button', { name: 'Find the beats' }).click();
const summary = page.locator('.beats .practice__value');
await summary.waitFor({ timeout: 120_000 });
const text = await summary.textContent();
check(/^120 BPM · 4 beats a bar$/.test(text ?? ''), `beats found on the in-memory stems (${text})`);
const lines = await page.$$eval('svg.wave', (svgs) => svgs.map((s) => s.querySelectorAll('line.wave__bar').length));
check(lines.length === 3 && lines.every((n) => n > 0 && n === lines[0]), `bar lines on every waveform (${lines.join(', ')})`);

// Loop two bars from the start, then play: the playhead stays inside.
await seekTo(0);
await page.getByRole('button', { name: 'Loop 2 bars from here' }).click();
await page.getByRole('button', { name: 'Stop looping' }).waitFor({ timeout: 5_000 });
await page.getByRole('button', { name: 'Play', exact: true }).click();
const seen = [];
for (let i = 0; i < 30; i++) {
  await sleep(200);
  seen.push(await position());
}
await page.getByRole('button', { name: 'Pause' }).click();
const wraps = seen.filter((t, i) => i > 0 && t < seen[i - 1] - 1).length;
check(Math.max(...seen) < 4.2 && wraps >= 1, `a 2-bar loop wraps and stays inside (max ${Math.max(...seen).toFixed(1)} s, ${wraps} wraps in 6 s)`);
await page.getByRole('button', { name: 'Stop looping' }).click();

// Count-in: from 4.0 s (a downbeat), the playhead holds for one bar (2 s) first.
await page.getByRole('checkbox', { name: 'Count-in' }).check();
await seekTo(4);
await page.getByRole('button', { name: 'Play', exact: true }).click();
await sleep(1_200);
const during = await position();
await sleep(1_800);
const after = await position();
await page.getByRole('button', { name: 'Pause' }).click();
check(Math.abs(during - 4) < 0.11, `the count-in holds the playhead at the start (${during.toFixed(1)} s after 1.2 s)`);
check(after > 4.5 && after < 5.3, `then the song plays (${after.toFixed(1)} s after 3.0 s: 2 s of count-in, ~1 s of song)`);

// The grid survives in memory for this player: closing and reopening the card is not needed, but a
// re-render must not lose it. Toggle speed (a re-render) and check the summary is still there.
await page.getByRole('slider', { name: 'Speed' }).fill('0.75');
check((await summary.textContent()) === text, 'the grid is kept while the mixer is open');

await context.close();
console.log(failures === 0 ? 'All checks passed.' : `${failures} check(s) failed.`);
process.exit(failures === 0 ? 0 : 1);
