/**
 * The in-memory mixer (StemMixer: server stems and desktop device runs) with the
 * practice tools, end to end in a real browser: the real component over a real
 * StemPlayer holding synthetic 120 BPM stems (apps/web/e2e/stem-mixer.tsx), the
 * synced engine fed from in-memory WAV Blobs, and the real beat worker with the
 * pinned model served from a local file in place of the Pages URL.
 *
 *   (cd apps/web && npx vite --port 5174)            # the DEV server: the harness is not in the build
 *   NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/stem-mixer.mjs http://localhost:5174 <beat_this-small0.onnx | --no-beats> [--webkit]
 *
 * `--no-beats` in place of the model skips the beat, loop and count-in parts
 * (everything that needs the model) and runs the rest: tempo, the song key and
 * the one-tap mixes.
 */
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { BEAT_MODEL } from '../../packages/core/src/models/beat-model.ts';

const { chromium, webkit } = createRequire(import.meta.url)('playwright');

const origin = process.argv[2] ?? 'http://localhost:5174';
// Flags may come in any order; the model is the first argument after the origin that is not a flag.
const noBeats = process.argv.includes('--no-beats');
const modelPath = noBeats ? '--no-beats' : process.argv.slice(3).find((a) => !a.startsWith('--'));
if (!modelPath) {
  console.error('usage: stem-mixer.mjs <origin> <beat_this-small0.onnx | --no-beats> [--webkit]');
  process.exit(2);
}
const model = noBeats ? Buffer.alloc(0) : readFileSync(modelPath);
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

// Song key: estimated without being asked, from the tonal stems (A–F♯m–D–E is A major; its
// relative F♯ minor shares every note and would be the honest second guess).
const keyLine = page.locator('.practice__key .practice__note');
await page.getByText(/Song in /).waitFor({ timeout: 20_000 });
const keyText = (await keyLine.textContent()) ?? '';
check(/^Song in A major/.test(keyText), `the song key is estimated as A major (${keyText})`);
await page.getByRole('button', { name: 'Key up a semitone' }).click();
await page.getByRole('button', { name: 'Key up a semitone' }).click();
await page.getByRole('button', { name: 'Key up a semitone' }).click();
check(/you hear C major/.test((await keyLine.textContent()) ?? ''), `+3 st reads as heard in C major (${await keyLine.textContent()})`);
await page.getByRole('combobox', { name: 'Song key' }).selectOption({ label: 'E major' });
check(/^Song in E major · you hear G major/.test((await keyLine.textContent()) ?? ''), `an override replaces the estimate and follows the key change (${await keyLine.textContent()})`);
await page.getByRole('combobox', { name: 'Song key' }).selectOption('auto');
check(/^Song in A major/.test((await keyLine.textContent()) ?? ''), 'choosing "Detected" returns to the estimate');
await page.getByRole('button', { name: 'Reset' }).click();

// One-tap mixes: solo/mute patterns, the lit preset follows hand-made changes.
const pressed = (name) => page.getByRole('button', { name, exact: true }).getAttribute('aria-pressed');
const presets = page.getByRole('group', { name: 'Quick mixes' });
const presetNames = await presets.getByRole('button').allTextContents();
check(presetNames.join('|') === 'All|Karaoke|Acapella|No drums|No bass', `presets offered for these stems (${presetNames.join(', ')})`);
check((await presets.getByRole('button', { name: 'All' }).getAttribute('aria-pressed')) === 'true', '"All" is lit for an untouched mix');
await presets.getByRole('button', { name: 'Karaoke' }).click();
check((await pressed('Mute Vocals')) === 'true' && (await pressed('Mute Drums')) === 'false', 'Karaoke mutes the vocals only');
await presets.getByRole('button', { name: 'Acapella' }).click();
check((await pressed('Solo Vocals')) === 'true' && (await pressed('Mute Vocals')) === 'false', 'Acapella solos the vocals and clears the earlier mute');
await presets.getByRole('button', { name: 'No bass' }).click();
check((await pressed('Mute Bass')) === 'true' && (await pressed('Solo Vocals')) === 'false', '"No bass" is minus one: the bass muted, nothing soloed');
await page.getByRole('button', { name: 'Mute Drums', exact: true }).click();
const lit = await presets.locator('[aria-pressed="true"]').count();
check(lit === 0, 'a hand-made change leaves no preset lit');
await presets.getByRole('button', { name: 'All' }).click();
check((await pressed('Mute Bass')) === 'false' && (await pressed('Mute Drums')) === 'false', '"All" clears every mute and solo');

if (noBeats) {
  await context.close();
  console.log('(beat, loop and count-in parts skipped: --no-beats)');
  console.log(failures === 0 ? 'All checks passed.' : `${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

// Beats: found by the real worker over the in-memory Blobs.
await page.getByRole('button', { name: 'Find the beats' }).click();
const summary = page.locator('.beats .practice__value');
await summary.waitFor({ timeout: 120_000 });
const text = await summary.textContent();
check(/^120 BPM · 4 beats a bar$/.test(text ?? ''), `beats found on the in-memory stems (${text})`);
const lines = await page.$$eval('svg.wave', (svgs) => svgs.map((s) => s.querySelectorAll('line.wave__bar').length));
check(lines.length === 4 && lines.every((n) => n > 0 && n === lines[0]), `bar lines on every waveform (${lines.join(', ')})`);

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
