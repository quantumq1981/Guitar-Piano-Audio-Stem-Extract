/**
 * A stopped or finished on-device run must never vanish from the screens because storage could not be read for a
 * while (the owner's report, 2026-12-08: left the page during a run, it paused, then the session was "lost").
 *
 * Seeds a finished run straight into OPFS, then makes OPFS calls fail with a DOMException for a while, as a page
 * coming back from the background can see, and checks the home screen:
 *   A. failures for 8 s (longer than the old 10 × 500 ms budget): "still saving" is shown, never nothing, and the
 *      song appears by itself once storage answers;
 *   B. a hidden page does not scan; showing it scans.
 *
 *   npm run build:web && (cd apps/web && npx vite preview --port 4173)
 *   NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/stored-scan.mjs http://localhost:4173 [--webkit]
 */
import { createRequire } from 'node:module';
import { RUN_MANIFEST_VERSION } from '../../packages/core/src/separation/resume.ts';

const { chromium, webkit } = createRequire(import.meta.url)('playwright');
const origin = process.argv[2] ?? 'http://localhost:4173';
const useWebkit = process.argv.includes('--webkit');
let failures = 0;
const check = (ok, what) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const rate = 44_100;
const seconds = 4;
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
  source: { name: 'Scan test', bytes: 1 },
  threads: 1,
  createdAt: new Date(0).toISOString(),
};

const context = await (useWebkit ? webkit : chromium).launchPersistentContext(`/tmp/stored-scan-e2e-${Date.now()}`, {
  headless: true,
  viewport: { width: 390, height: 844 },
});
// Storage faults and page visibility, both driven from the test through localStorage / a global.
await context.addInitScript(() => {
  const failing = () => Number(localStorage.getItem('__failUntil') ?? 0) > Date.now();
  const fault = () => new DOMException('unknown transient reason (injected)', 'UnknownError');
  for (const [proto, name] of [[FileSystemFileHandle.prototype, 'getFile'], [FileSystemDirectoryHandle.prototype, 'getDirectoryHandle'], [FileSystemDirectoryHandle.prototype, 'getFileHandle']]) {
    const real = proto[name];
    proto[name] = function (...args) {
      return failing() ? Promise.reject(fault()) : real.apply(this, args);
    };
  }
  if (localStorage.getItem('__hidden') === '1') {
    globalThis.__hidden = true;
    Object.defineProperty(Document.prototype, 'visibilityState', { configurable: true, get: () => (globalThis.__hidden ? 'hidden' : 'visible') });
    Object.defineProperty(Document.prototype, 'hidden', { configurable: true, get: () => globalThis.__hidden });
  }
  globalThis.__scans = 0;
  const realKeys = FileSystemDirectoryHandle.prototype.getDirectoryHandle;
  FileSystemDirectoryHandle.prototype.getDirectoryHandle = function (name, ...rest) {
    if (name === 'device-run') globalThis.__scans++;
    return realKeys.call(this, name, ...rest);
  };
});
const page = context.pages()[0] ?? (await context.newPage());
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
console.log(`engine: ${useWebkit ? 'WebKit' : 'Chromium'}`);
await page.goto(origin, { waitUntil: 'load' });

await page.evaluate(async (manifest) => {
  const frames = manifest.totalFrames;
  const wav = () => {
    const buf = new ArrayBuffer(44 + frames * 4);
    const v = new DataView(buf);
    const ascii = (off, t) => [...t].forEach((c, i) => v.setUint8(off + i, c.charCodeAt(0)));
    ascii(0, 'RIFF'); v.setUint32(4, 36 + frames * 4, true); ascii(8, 'WAVE'); ascii(12, 'fmt ');
    v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true); v.setUint32(24, manifest.sampleRate, true);
    v.setUint32(28, manifest.sampleRate * 4, true); v.setUint16(32, 4, true); v.setUint16(34, 16, true); ascii(36, 'data'); v.setUint32(40, frames * 4, true);
    return buf;
  };
  const root = await navigator.storage.getDirectory();
  await root.removeEntry('device-run', { recursive: true }).catch(() => {});
  const dir = await root.getDirectoryHandle('device-run', { create: true });
  const put = async (name, data) => {
    const w = await (await dir.getFileHandle(name, { create: true })).createWritable();
    await w.write(data);
    await w.close();
  };
  await put('drums.wav', wav());
  await put('bass.wav', wav());
  await put('run.json', JSON.stringify(manifest));
}, manifest);

const songRow = page.locator('button.row-card', { hasText: 'Scan test' });
const savingRow = page.getByText('Still finishing saving where it stopped…');

// --- A: storage errors for 8 s -------------------------------------------------------------
await page.evaluate(() => localStorage.setItem('__failUntil', String(Date.now() + 8_000)));
await page.reload({ waitUntil: 'load' });
await savingRow.waitFor({ timeout: 5_000 }).catch(() => {});
check(await savingRow.isVisible(), 'while storage fails, home says the run is still being saved');
await sleep(4_500); // past the old 10 × 500 ms budget, still inside the fault
check((await savingRow.isVisible()) && !(await songRow.isVisible()), 'after 5 s of failures it still says so — the run is not dropped');
await songRow.waitFor({ timeout: 10_000 }).catch(() => {});
check(await songRow.isVisible(), 'once storage answers, the stored song is back by itself');

// --- B: a hidden page does not scan; showing it does ------------------------------------------
await page.evaluate(() => {
  localStorage.removeItem('__failUntil');
  localStorage.setItem('__hidden', '1');
});
await page.reload({ waitUntil: 'load' });
await sleep(2_000);
const hiddenScans = await page.evaluate(() => globalThis.__scans);
check(hiddenScans === 0 && !(await songRow.isVisible()), `no scan while the page is hidden (${hiddenScans} scans)`);
await page.evaluate(() => {
  globalThis.__hidden = false;
  document.dispatchEvent(new Event('visibilitychange'));
});
await songRow.waitFor({ timeout: 5_000 }).catch(() => {});
check(await songRow.isVisible(), 'shown again, it scans and finds the song');
await page.evaluate(() => localStorage.removeItem('__hidden'));

check(errors.length === 0, `no page errors${errors.length ? `: ${errors.join(' | ')}` : ''}`);
await context.close();
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
