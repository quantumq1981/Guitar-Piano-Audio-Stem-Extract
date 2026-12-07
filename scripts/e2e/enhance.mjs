/**
 * The "Clean up & master" screen (#enhance) end to end, in the real built app.
 *
 * Writes deterministic WAV fixtures, then drives the page the way a person would:
 * import → findings → Auto Enhance → play / A/B → bypass + undo → save WAV, and
 * checks the saved file (rate, channels, bit depth, true peak, hum removed).
 * Also: a silent file, a garbage file, microphone denied, and a real microphone
 * take through Chromium's fake capture device.
 *
 *   npm run build:web && (cd apps/web && npx vite preview --port 4173)
 *   NODE_PATH=/opt/node-tools/node_modules node scripts/e2e/enhance.mjs http://localhost:4173 [--webkit] [--shots <dir>]
 */
import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { TruePeakMeter, applyCascade, bandpass, decodeWav, encodeWav, toDb } from '../../packages/core/src/index.ts';

const { chromium, webkit } = createRequire(import.meta.url)('playwright');
const origin = process.argv[2] ?? 'http://localhost:4173';
const useWebkit = process.argv.includes('--webkit');
const shotsAt = process.argv.indexOf('--shots');
const shots = shotsAt > 0 ? process.argv[shotsAt + 1] : null;
let failures = 0;
const check = (ok, what) => {
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) failures++;
};

// ── fixtures ──
const SR = 44100;
const dir = mkdtempSync(join(tmpdir(), 'enhance-e2e-'));
let seed = 12345;
const rand = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296) * 2 - 1;
function faultyTake(seconds) {
  const n = seconds * SR;
  const l = new Float32Array(n);
  const r = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR;
    const on = Math.floor(t) % 2 === 0; // 1 s of "playing", 1 s of room
    const music = on ? 0.25 * Math.sin(2 * Math.PI * 220 * t) + 0.15 * Math.sin(2 * Math.PI * 659 * t) + 0.08 * Math.sin(2 * Math.PI * 1760 * t) : 0;
    const hum = 0.03 * Math.sin(2 * Math.PI * 60 * t) + 0.012 * Math.sin(2 * Math.PI * 120 * t);
    l[i] = music + hum + 0.015 * rand() + 0.02;
    r[i] = 0.9 * music + hum + 0.015 * rand() + 0.02;
  }
  return [l, r];
}
const faulty = faultyTake(8);
const faultyPath = join(dir, 'faulty take.wav');
writeFileSync(faultyPath, encodeWav(faulty, { sampleRate: SR, channels: 2, sampleFormat: 'pcm24' }));
// Three tones (peak ≈ 1) hard-clipped at 0.55: plateaus of a few samples to ~1 ms, the declipper's home ground.
const clipClean = Float32Array.from({ length: 3 * SR }, (_, i) => 0.5 * Math.sin(2 * Math.PI * 220 * i / SR + 1) + 0.3 * Math.sin(2 * Math.PI * 331 * i / SR + 2) + 0.2 * Math.sin(2 * Math.PI * 497 * i / SR + 3));
const CLIP_AT = 0.55;
const clipDamaged = clipClean.map((v) => Math.max(-CLIP_AT, Math.min(CLIP_AT, v)));
const clippedPath = join(dir, 'clipped take.wav');
writeFileSync(clippedPath, encodeWav([clipDamaged, clipDamaged.slice()], { sampleRate: SR, channels: 2, sampleFormat: 'pcm24' }));
// Broadband music clipped ×3, then encoded as a real MP3 (ffmpeg, libmp3lame 128k): no exact plateau survives.
let mseed = 11;
const mrand = () => ((mseed = (mseed * 1103515245 + 12345) >>> 0) / 4294967296) * 2 - 1;
const mp3Music = (() => {
  const n = 8 * SR, x = new Float32Array(n);
  let b0 = 0, b1 = 0, b2 = 0, p = 0;
  for (let i = 0; i < n; i++) {
    const w = mrand();
    b0 = 0.99765 * b0 + w * 0.099; b1 = 0.963 * b1 + w * 0.2965; b2 = 0.57 * b2 + w * 1.0527;
    const env = 0.4 + 0.6 * Math.abs(Math.sin((2 * Math.PI * 2 * i) / SR));
    x[i] = env * ((b0 + b1 + b2 + w * 0.1848) * 0.08 + 0.3 * Math.sin((2 * Math.PI * 110 * i) / SR) + 0.2 * Math.sin((2 * Math.PI * 165 * i) / SR));
    p = Math.max(p, Math.abs(x[i]));
  }
  return x.map((v) => Math.max(-0.9, Math.min(0.9, (v / p) * 0.95 * 3)));
})();
const mp3WavPath = join(dir, 'clipped-src.wav');
writeFileSync(mp3WavPath, encodeWav([mp3Music, mp3Music.slice()], { sampleRate: SR, channels: 2, sampleFormat: 'float32' }));
const mp3Path = join(dir, 'clipped then encoded.mp3');
execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-i', mp3WavPath, '-c:a', 'libmp3lame', '-b:a', '128k', mp3Path]);
// A steady vowel with 60 ms bursts of 7 kHz noise ("s") every 2 s.
const sibBursts = [];
const sibTake = (() => {
  const n = 6 * SR, x = new Float32Array(n);
  for (let i = 0; i < n; i++) for (let h = 1; h <= 12; h++) x[i] += (0.25 / h) * Math.sin((2 * Math.PI * 150 * h * i) / SR + h);
  const hiss = Float32Array.from({ length: n }, () => mrand());
  applyCascade([hiss], [bandpass(7000, 2, SR), bandpass(7000, 2, SR)]);
  for (let s = 0.5 * SR; s + 0.06 * SR < n; s += 2 * SR) {
    const e = s + Math.round(0.06 * SR);
    sibBursts.push([s, e]);
    for (let i = s; i < e; i++) x[i] += 2.5 * hiss[i];
  }
  return x;
})();
const sibPath = join(dir, 'sibilant take.wav');
writeFileSync(sibPath, encodeWav([sibTake, sibTake.slice()], { sampleRate: SR, channels: 2, sampleFormat: 'pcm24' }));
const silentPath = join(dir, 'silence.wav');
writeFileSync(silentPath, encodeWav([new Float32Array(3 * SR)], { sampleRate: SR, channels: 1, sampleFormat: 'pcm16' }));
const garbagePath = join(dir, 'not audio.mp3');
writeFileSync(garbagePath, Buffer.from('this is not an mp3 file at all'.repeat(100)));

function toneAmp(x, freq, from, to) {
  let re = 0, im = 0;
  for (let i = from; i < to; i++) {
    const a = (2 * Math.PI * freq * i) / SR;
    re += x[i] * Math.cos(a);
    im -= x[i] * Math.sin(a);
  }
  return (2 * Math.hypot(re, im)) / (to - from);
}

// ── browser ──
const engine = useWebkit ? webkit : chromium;
const browser = await engine.launch(useWebkit ? {} : { args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required'] });
const ctx = await browser.newContext({ acceptDownloads: true, viewport: { width: 390, height: 844 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(e.message));
await page.goto(`${origin}/#enhance`);
await page.getByRole('heading', { name: 'Start with a recording' }).waitFor();
check(true, 'the #enhance screen opens');

console.log('Import → analyse');
await page.locator('.enhance-source input[type=file]').setInputFiles(faultyPath);
await page.getByRole('heading', { name: 'What the analysis found' }).waitFor({ timeout: 60_000 });
const titles = await page.locator('.finding strong').allInnerTexts();
console.log(`    findings: ${titles.join(' | ')}`);
check(titles.some((t) => t.includes('Mains hum (60 Hz)')), 'hum at 60 Hz is reported');
check(titles.includes('DC offset'), 'DC offset is reported');
check(titles.includes('Background noise'), 'background noise is reported');
check(!titles.includes('Clipping'), 'no clipping is invented');
if (shots) await page.screenshot({ path: join(shots, `enhance-analysis-${useWebkit ? 'webkit' : 'chromium'}.png`), fullPage: true });

console.log('Auto Enhance');
await page.getByRole('button', { name: 'Auto Enhance' }).click();
await page.getByText('Measured on the enhanced audio').waitFor({ timeout: 60_000 });
const explained = await page.locator('.explain li').allInnerTexts();
check(explained.some((t) => t.startsWith('Hum removal')) && explained.some((t) => t.startsWith('Noise reduction')), 'the plan explains hum removal and noise reduction');
const tpText = await page.locator('.facts div', { hasText: 'True peak' }).last().locator('dd').innerText();
check(parseFloat(tpText) <= -0.99, `rendered true peak under the ceiling (${tpText})`);
await page.waitForFunction(() => document.querySelector('.ab [aria-checked="true"]')?.textContent?.includes('Enhanced'));
check(true, 'B (enhanced) is selected once the first render lands');

console.log('Play and compare');
await page.getByRole('button', { name: 'Play' }).click();
await page.waitForTimeout(1200);
const pos = await page.locator('.enhance-seek').inputValue();
check(Number(pos) > 0.5, `playhead advances while playing (${Number(pos).toFixed(2)} s)`);
await page.getByRole('radio', { name: 'A · Original' }).click();
check((await page.getByRole('radio', { name: 'A · Original' }).getAttribute('aria-checked')) === 'true', 'A/B switches to the original');
await page.getByRole('radio', { name: 'B · Enhanced' }).click();
await page.getByRole('button', { name: 'Pause' }).click();

console.log('Bypass, undo');
const humStage = page.locator('fieldset.stage', { hasText: 'Hum removal' });
await humStage.getByRole('checkbox').first().uncheck();
check(await humStage.getByText('Bypassed').isVisible(), 'a stage can be bypassed');
await page.getByRole('button', { name: 'Undo' }).click();
check(await humStage.getByRole('checkbox').first().isChecked(), 'undo restores it');
await page.locator('.enhance-progress').waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined);
await page.waitForTimeout(800);
await page.locator('.enhance-progress').waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined);

console.log('Save WAV');
const [download] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save enhanced WAV' }).click()]);
const savedPath = join(dir, download.suggestedFilename());
await download.saveAs(savedPath);
const saved = decodeWav(new Uint8Array(readFileSync(savedPath)));
check(saved.format.sampleRate === SR && saved.channels.length === 2 && saved.format.sampleFormat === 'pcm24', `saved ${download.suggestedFilename()}: ${saved.format.sampleRate} Hz, ${saved.channels.length} ch, ${saved.format.sampleFormat}`);
check(saved.channels[0].length === faulty[0].length, 'same length as the original (no latency, nothing trimmed)');
const tp = new TruePeakMeter(2);
tp.push(saved.channels, saved.channels[0].length);
const tpDb = toDb(tp.result().truePeak);
check(tpDb <= -0.95, `saved file true peak ${tpDb.toFixed(2)} dBTP (24-bit rounding allowed)`);
// Hum measured in the 1 s "room" gaps, relative to the music level, so the output gain cancels out.
const humRatio = (x) => toneAmp(x, 60, SR + 4410, 2 * SR - 4410) / toneAmp(x, 220, 4410, SR - 4410);
const humDrop = 20 * Math.log10(humRatio(saved.channels[0]) / humRatio(faulty[0]));
check(humDrop < -20, `hum relative to the music dropped ${humDrop.toFixed(1)} dB`);

console.log('Export follows the settings shown (Codex, PR #42)');
const save = page.getByRole('button', { name: 'Save enhanced WAV' });
await page.evaluate(() => {
  const el = document.getElementById('wet');
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, '0.5');
  el.dispatchEvent(new Event('input', { bubbles: true }));
});
check(await save.isDisabled(), 'Save is disabled the moment a control changes (no export of the previous render)');
await page.waitForFunction(() => !document.querySelector('.enhance-progress') && !document.evaluate("//button[contains(., 'Save enhanced WAV')]", document, null, 9, null).singleNodeValue?.disabled, null, { timeout: 60_000 });
check(true, 'and enabled again once the new settings are rendered');
await page.getByRole('button', { name: 'Undo' }).click();
await page.locator('.enhance-progress').waitFor({ state: 'detached', timeout: 60_000 }).catch(() => undefined);

console.log('Reset to original');
await page.getByRole('button', { name: 'Reset to original' }).click();
check((await page.getByRole('radio', { name: 'A · Original' }).getAttribute('aria-checked')) === 'true', 'reset returns to the original');
await page.getByRole('button', { name: 'Undo' }).click();
check(true, 'and undo is still available');

console.log('Clipped take → Clip repair');
await page.locator('.enhance-source input[type=file]').setInputFiles(clippedPath);
// An intermittent WebKit timeout was seen here twice (cause unknown, not reproduced since): on a
// timeout, print what the screen shows and any page errors before failing, so the next one says why.
try { await page.getByRole('heading', { name: 'What the analysis found' }).waitFor({ timeout: 60_000 }); } catch (e) {
  console.log('  screen on timeout:', (await page.locator('main').innerText()).slice(0, 1500).replace(/\n+/g, ' | '));
  console.log('  page errors:', errors.join(' || ') || 'none');
  throw e;
}
await page.locator('.finding strong', { hasText: 'Clipping' }).waitFor({ timeout: 30_000 });
check(true, 'clipping is reported');
await page.getByRole('button', { name: 'Auto Enhance' }).click();
await page.getByText('Measured on the enhanced audio').waitFor({ timeout: 60_000 });
const clipExplained = await page.locator('.explain li').allInnerTexts();
check(clipExplained.some((t) => t.startsWith('Clip repair')), 'the plan explains the clip repair');
check(!clipExplained.join(' ').includes('not implemented'), 'no "not implemented" copy is left');
// Bypass every other stage: what is saved is then the repair, scaled once by the ceiling trim.
const heads = page.locator('fieldset.stage', { hasNotText: 'Clip repair' }).locator('.stage__head input[type=checkbox]');
for (let i = 0; i < (await heads.count()); i++) if (await heads.nth(i).isChecked()) await heads.nth(i).uncheck();
await page.waitForFunction(() => !document.querySelector('.enhance-progress') && !document.evaluate("//button[contains(., 'Save enhanced WAV')]", document, null, 9, null).singleNodeValue?.disabled, null, { timeout: 60_000 });
const rebuilt = await page.locator('.facts div', { hasText: 'Clips rebuilt' }).locator('dd').innerText().catch(() => '');
check(parseInt(rebuilt, 10) > 0, `the render reports rebuilt clips (${rebuilt})`);
const [clipDl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save enhanced WAV' }).click()]);
const clipSavedPath = join(dir, `declipped-${clipDl.suggestedFilename()}`);
await clipDl.saveAs(clipSavedPath);
const declipped = decodeWav(new Uint8Array(readFileSync(clipSavedPath))).channels[0];
let num = 0, den = 0;
for (let i = 0; i < clipClean.length; i++) if (Math.abs(clipDamaged[i]) < CLIP_AT - 1e-6) { num += declipped[i] * clipDamaged[i]; den += declipped[i] * declipped[i]; }
const k = num / den; // undoes the one scalar trim, fitted on the samples that were never clipped
let eBefore = 0, eAfter = 0;
for (let i = 0; i < clipClean.length; i++) if (Math.abs(clipDamaged[i]) >= CLIP_AT - 1e-6) { eBefore += (clipDamaged[i] - clipClean[i]) ** 2; eAfter += (declipped[i] * k - clipClean[i]) ** 2; }
const gainDb = 10 * Math.log10(eBefore / eAfter);
check(gainDb >= 10, `error over the clipped samples fell ${gainDb.toFixed(1)} dB in the saved file`);

console.log('Clipping that went through MP3 afterwards');
await page.locator('.enhance-source input[type=file]').setInputFiles(mp3Path);
await page.getByRole('heading', { name: 'What the analysis found' }).waitFor({ timeout: 60_000 });
const mp3Titles = await page.locator('.finding strong').allInnerTexts();
console.log(`    findings: ${mp3Titles.join(' | ')}`);
check(mp3Titles.includes('Clipping, probably before compression'), 'MP3-smeared clipping is reported (browser-decoded MP3)');
// Whether 'Clipping' (exact) also appears depends on the browser's decoder clamping the overshoot at ±1.

console.log('Sibilant take → De-esser');
await page.locator('.enhance-source input[type=file]').setInputFiles(sibPath);
await page.getByRole('heading', { name: 'What the analysis found' }).waitFor({ timeout: 60_000 });
await page.locator('.finding strong', { hasText: 'Sharp "s" sounds' }).waitFor({ timeout: 30_000 });
check(true, 'sharp "s" sounds are reported');
await page.getByRole('button', { name: 'Auto Enhance' }).click();
await page.getByText('Measured on the enhanced audio').waitFor({ timeout: 60_000 });
const sibExplained = await page.locator('.explain li').allInnerTexts();
check(sibExplained.some((t) => t.startsWith('De-esser')), 'the plan explains the de-esser');
check(!sibExplained.some((t) => t.includes('Sibilance:')), 'no static sibilance EQ bell any more');
const others = page.locator('fieldset.stage', { hasNotText: 'De-esser' }).locator('.stage__head input[type=checkbox]');
for (let i = 0; i < (await others.count()); i++) if (await others.nth(i).isChecked()) await others.nth(i).uncheck();
await page.waitForFunction(() => !document.querySelector('.enhance-progress') && !document.evaluate("//button[contains(., 'Save enhanced WAV')]", document, null, 9, null).singleNodeValue?.disabled, null, { timeout: 60_000 });
const deessFact = await page.locator('.facts div', { hasText: 'De-esser, max' }).locator('dd').innerText().catch(() => '');
check(parseFloat(deessFact) < -3, `the render reports the de-esser's reduction (${deessFact})`);
const [sibDl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: 'Save enhanced WAV' }).click()]);
const sibSavedPath = join(dir, `deessed-${sibDl.suggestedFilename()}`);
await sibDl.saveAs(sibSavedPath);
const deessed = decodeWav(new Uint8Array(readFileSync(sibSavedPath))).channels[0];
// One scalar (the ceiling trim) fitted between the bursts, where the de-esser must leave the take alone.
let sn = 0, sd = 0;
for (let i = Math.round(1.4 * SR); i < Math.round(2.4 * SR); i++) { sn += deessed[i] * sibTake[i]; sd += deessed[i] * deessed[i]; }
const ks = sn / sd;
let between = 0, betweenSig = 0;
for (let i = Math.round(1.4 * SR); i < Math.round(2.4 * SR); i++) { between += (deessed[i] * ks - sibTake[i]) ** 2; betweenSig += sibTake[i] ** 2; }
check(10 * Math.log10(between / betweenSig) < -60, `between the "s" sounds the take is untouched (${(10 * Math.log10(between / betweenSig)).toFixed(1)} dB)`);
const bandPow = (x, s, e) => { const b = x.slice(s, e); applyCascade([b], [bandpass(7000, 2, SR)]); let p = 0; for (const v of b) p += v * v; return p; };
const drops = sibBursts.map(([s, e]) => 10 * Math.log10(bandPow(sibTake, s, e) / bandPow(Float32Array.from(deessed.subarray(s, e), (v) => v * ks), 0, e - s)));
check(Math.min(...drops) >= 3, `each "s" burst's band dropped ${drops.map((d) => d.toFixed(1)).join(' / ')} dB in the saved file`);

console.log('Silent and broken input');
await page.locator('.enhance-source input[type=file]').setInputFiles(silentPath);
await page.getByText('The recording is silent').waitFor({ timeout: 30_000 });
check((await page.getByRole('button', { name: 'Auto Enhance' }).count()) === 0, 'a silent file is reported and not "enhanced"');
await page.locator('.enhance-source input[type=file]').setInputFiles(garbagePath);
await page.getByText('could not be decoded').waitFor({ timeout: 30_000 });
check(true, 'a garbage file gives an understandable error');
await page.getByRole('heading', { name: 'Start with a recording' }).waitFor();
check(true, 'and the screen is usable again');

if (!useWebkit) {
  console.log('Microphone (fake device)');
  await page.getByRole('button', { name: 'Record', exact: true }).click();
  await page.getByRole('heading', { name: 'Recording', exact: true }).waitFor({ timeout: 10_000 });
  await page.waitForTimeout(2500);
  const meter = Number(await page.locator('.enhance-meter meter').getAttribute('value'));
  check(meter > -60, `input meter moves (${meter.toFixed(1)} dBFS)`);
  check((await page.locator('.enhance-timer').innerText()).includes('0:0'), 'timer is shown');
  await page.getByRole('button', { name: 'Stop and analyse' }).click();
  await page.getByRole('heading', { name: 'What the analysis found' }).waitFor({ timeout: 60_000 });
  check(await page.getByRole('button', { name: 'Save the raw take' }).isVisible(), 'a take is analysed, and the raw take can be saved');

  console.log('Microphone denied');
  const denied = await browser.newContext();
  await denied.grantPermissions([]);
  const p2 = await denied.newPage();
  await p2.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = () => Promise.reject(new DOMException('denied', 'NotAllowedError'));
  });
  await p2.goto(`${origin}/#enhance`);
  await p2.getByRole('button', { name: 'Record', exact: true }).click();
  await p2.getByText('Microphone access was refused').waitFor({ timeout: 10_000 });
  check(true, 'permission denial explains what to do');
  await denied.close();
}

if (shots) {
  await page.locator('.enhance-source input[type=file]').setInputFiles(faultyPath);
  await page.getByRole('button', { name: 'Auto Enhance' }).click();
  await page.getByText('Measured on the enhanced audio').waitFor({ timeout: 60_000 });
  await page.screenshot({ path: join(shots, `enhance-phone-${useWebkit ? 'webkit' : 'chromium'}.png`), fullPage: true });
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.screenshot({ path: join(shots, `enhance-desktop-${useWebkit ? 'webkit' : 'chromium'}.png`), fullPage: true });
}

console.log('Leaving the screen while work is pending (Codex, PR #42)');
{
  const p3 = await ctx.newPage();
  p3.on('pageerror', (e) => errors.push(e.message));
  await p3.addInitScript(() => {
    // Count audio contexts, and make file reads slow, so Back lands mid-decode.
    const AC = window.AudioContext;
    window.__contexts = 0;
    window.AudioContext = class extends AC { constructor(...a) { super(...a); window.__contexts++; } };
    const ab = Blob.prototype.arrayBuffer;
    Blob.prototype.arrayBuffer = function () { return new Promise((r) => setTimeout(r, 1500)).then(() => ab.call(this)); };
  });
  await p3.goto(`${origin}/#enhance`);
  await p3.locator('.enhance-source input[type=file]').setInputFiles(faultyPath);
  await p3.getByText('Decoding').first().waitFor();
  await p3.getByRole('button', { name: 'Back' }).click();
  await p3.waitForTimeout(3000);
  check((await p3.evaluate(() => window.__contexts)) === 0, 'Back during decoding: no player or worker is created afterwards');
  await p3.close();
}
{
  // Split, then pick another file before the cleaned render returns: nothing is handed off,
  // and no "Could not prepare" error from the old session lands on the new file.
  const p5 = await ctx.newPage();
  p5.on('pageerror', (e) => errors.push(e.message));
  await p5.addInitScript(() => {
    const post = Worker.prototype.postMessage;
    window.__slowRender = false;
    Worker.prototype.postMessage = function (msg, ...rest) {
      if (window.__slowRender && msg && msg.type === 'render') { setTimeout(() => post.call(this, msg, ...rest), 1500); return; }
      return post.call(this, msg, ...rest);
    };
  });
  await p5.goto(`${origin}/#enhance`);
  await p5.locator('.enhance-source input[type=file]').setInputFiles(faultyPath);
  await p5.getByRole('heading', { name: 'What the analysis found' }).waitFor({ timeout: 60_000 });
  await p5.evaluate(() => { window.__slowRender = true; });
  await p5.getByRole('button', { name: 'Split the cleaned version into stems' }).click();
  // A non-silent file, so the screen renders the place a stale processing error would appear.
  const secondPath = join(dir, 'second take.wav');
  writeFileSync(secondPath, readFileSync(faultyPath));
  await p5.locator('.enhance-source input[type=file]').setInputFiles(secondPath);
  await p5.getByText('second take.wav').first().waitFor({ timeout: 30_000 });
  await p5.getByRole('heading', { name: 'What the analysis found' }).waitFor({ timeout: 60_000 });
  await p5.waitForTimeout(2500);
  const stale = await p5.getByText('Could not prepare the cleaned version').count();
  check(stale === 0 && p5.url().includes('#enhance'), `another file during Split: no hand-off, no stale error (${stale} errors, ${p5.url().includes('#enhance') ? 'stayed' : 'navigated away'})`);
  await p5.close();
}
if (!useWebkit) {
  const p4 = await ctx.newPage();
  p4.on('pageerror', (e) => errors.push(e.message));
  await p4.addInitScript(() => {
    // A permission prompt the user answers 1.5 s later, after leaving the screen.
    const gum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    window.__streams = [];
    navigator.mediaDevices.getUserMedia = (c) => new Promise((r) => setTimeout(r, 1500)).then(() => gum(c)).then((s) => (window.__streams.push(s), s));
  });
  await p4.goto(`${origin}/#enhance`);
  await p4.getByRole('button', { name: 'Record', exact: true }).click();
  check(await p4.getByRole('button', { name: 'Record', exact: true }).isDisabled(), 'Record is disabled while the permission request is pending');
  await p4.getByRole('button', { name: 'Back' }).click();
  await p4.waitForTimeout(2500);
  const live = await p4.evaluate(() => window.__streams.flatMap((s) => s.getTracks()).filter((t) => t.readyState === 'live').length);
  const got = await p4.evaluate(() => window.__streams.length);
  check(got === 1 && live === 0, `permission granted after leaving: the microphone is released (${got} stream, ${live} live tracks)`);
  await p4.close();
}

console.log('Hand-off to stem splitting');
await page.goto(`${origin}/#enhance`);
await page.locator('.enhance-source input[type=file]').setInputFiles(faultyPath);
await page.getByRole('button', { name: 'Split the cleaned version into stems' }).click();
await page.getByText('faulty take (cleaned).wav').first().waitFor({ timeout: 60_000 });
check(!page.url().includes('#enhance'), 'the cleaned copy opens in the stem-splitting flow');

check(errors.length === 0, `no uncaught page errors${errors.length ? `: ${errors.join('; ')}` : ''}`);
await browser.close();
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILED`);
process.exit(failures === 0 ? 0 : 1);
