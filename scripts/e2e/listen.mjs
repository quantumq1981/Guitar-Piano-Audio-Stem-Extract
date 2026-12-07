/**
 * Progressive playback ("Listen while it works") end to end in a real browser:
 * the real ListenWhileWorking card over a run that a worker is still writing
 * into OPFS through sync access handles and the real wavStemSink
 * (apps/web/e2e/listen.tsx), slower than real time so playback reaches the
 * frontier.
 *
 *   (cd apps/web && npx vite --port 5174)            # the DEV server: the harness is not in the build
 *   NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/listen.mjs http://localhost:5174 [--webkit]
 */
import { createRequire } from 'node:module';

const { chromium, webkit } = createRequire(import.meta.url)('playwright');
const origin = process.argv[2] ?? 'http://localhost:5174';
const useWebkit = process.argv.includes('--webkit');
let failures = 0;
const check = (ok, what) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RATE = 44_100;

// WebKit refuses OPFS in an ephemeral context (as Safari Private Browsing does).
const context = await (useWebkit ? webkit : chromium).launchPersistentContext(`/tmp/listen-e2e-${Date.now()}`, {
  headless: true,
  viewport: { width: 420, height: 900 },
});
// Every AudioContext the page makes, so the test can see that leaving closes them.
await context.addInitScript(() => {
  const Real = globalThis.AudioContext;
  globalThis.__ctxs = [];
  globalThis.AudioContext = class extends Real {
    constructor(...args) {
      super(...args);
      globalThis.__ctxs.push(this);
    }
  };
});
const page = context.pages()[0] ?? (await context.newPage());
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
console.log(`engine: ${useWebkit ? 'WebKit' : 'Chromium'}`);

const load = async () => {
  await page.goto(`${origin}/e2e/listen.html?${Date.now()}`, { waitUntil: 'load' });
  await page.waitForFunction(() => globalThis.__harness?.state.frames > 0, null, { timeout: 20_000 });
};
const listenButton = () => page.getByRole('button', { name: 'Listen while it works' });
const position = () => page.getByRole('slider', { name: 'Position' }).evaluate((el) => Number(el.value));
const written = () => page.evaluate(() => globalThis.__harness.state.frames / 44_100);
const status = () => page.locator('.listen__status').getAttribute('data-status');
const contexts = () => page.evaluate(() => globalThis.__ctxs.map((c) => c.state));
const seekTo = async (seconds) => {
  await page.getByRole('slider', { name: 'Position' }).evaluate((el, v) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, String(v));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, seconds);
  await sleep(250);
};

// --- Part A: listen, the frontier, waiting, catching up, the end --------------------------
await load();
check(await page.evaluate(() => crossOriginIsolated), 'the harness page is cross-origin isolated');
await listenButton().waitFor({ timeout: 10_000 });
await page.waitForFunction(() => !document.querySelector('.listen button')?.disabled, null, { timeout: 10_000 });
check(true, `"Listen while it works" is offered once ≥ 10 s are on disk (${(await written()).toFixed(1)} s written)`);

// Double tap while it opens: one player, not two (pre-PR §1.3).
await listenButton().evaluate((el) => { el.click(); el.click(); });
await page.getByRole('slider', { name: 'Position' }).waitFor({ timeout: 15_000 });
check((await contexts()).length === 1, `a double tap opens one player (${(await contexts()).length} AudioContext)`);

// The slider appears before play() has resumed the context, so measure the rate once it moves.
await page.waitForFunction(() => Number(document.querySelector('input[aria-label="Position"]')?.value) > 0.1, null, { timeout: 5_000 });
const p0 = await position();
await sleep(1_500);
const p1 = await position();
check(p1 - p0 > 1.1 && p1 - p0 < 1.9, `playback advances in real time while the run is still writing (${(p1 - p0).toFixed(2)} s in 1.5 s)`);
check((await page.getByRole('group', { name: 'Quick mixes' }).count()) === 1, 'the quick mixes are there');

// A seek past what is on disk stops at the frontier.
const before = await written();
await seekTo(19.5);
const clamped = await position();
check(clamped <= before + 1.0 && clamped < 19, `a seek to 19.5 s lands at the frontier (${clamped.toFixed(2)} s, ${before.toFixed(2)} s written)`);

// At the frontier: waiting, not running ahead of the audio.
await page.waitForFunction(() => document.querySelector('.listen__status')?.getAttribute('data-status') === 'waiting', null, { timeout: 10_000 });
check(true, 'the card says it is waiting for the next part');
const w0 = await position();
const f0 = await written();
await sleep(3_000);
const w1 = await position();
const f1 = await written();
check(w1 <= f1 + 0.05, `the playhead never passes what is written (${w1.toFixed(2)} s ≤ ${f1.toFixed(2)} s)`);
check(w1 - w0 > 0.5 && w1 - w0 < 2.5, `it moves on as parts land, at the run's pace (${(w1 - w0).toFixed(2)} s in 3 s, ${(f1 - f0).toFixed(2)} s written)`);

// The run finishes: the rest plays to the end.
await page.evaluate(() => globalThis.__harness.finish());
await page.waitForFunction(() => globalThis.__harness.state.done, null, { timeout: 10_000 });
await page.waitForFunction(() => document.querySelector('.listen__status')?.getAttribute('data-status') === 'complete', null, { timeout: 5_000 });
check(true, 'the status turns to "every part is ready" once the run is done');
await page.waitForFunction(() => Number(document.querySelector('input[aria-label="Position"]')?.value) > 19.5, null, { timeout: 10_000 });
check(true, `it plays to the end of the song (${(await position()).toFixed(2)} s of 20)`);

// The run's screen goes away (finished / paused): the player is closed with it (pre-PR §1.5).
await seekTo(2);
await page.getByRole('button', { name: 'Play the parts that are done' }).click().catch(() => undefined);
await sleep(300);
await page.evaluate(() => globalThis.__harness.unmount());
await sleep(1_000);
const afterUnmount = await contexts();
check(afterUnmount.every((s) => s === 'closed'), `leaving the screen closes the player (${afterUnmount.join(', ')})`);

// --- Part B: leave while it is still opening (pre-PR §1.2) ---------------------------------
await load();
await page.waitForFunction(() => document.querySelector('.listen button') && !document.querySelector('.listen button').disabled, null, { timeout: 15_000 });
await listenButton().evaluate((el) => {
  el.click();
  globalThis.__harness.unmount();
});
await sleep(3_000);
const orphan = await contexts();
check(orphan.every((s) => s === 'closed'), `a player that finishes opening after the screen left is closed (${orphan.length} context(s): ${orphan.join(', ') || 'none'})`);

check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
await context.close();
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
