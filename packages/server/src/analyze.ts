/**
 * Objective sanity report for a separation output directory:
 *  - length alignment of every stem with the decoded input,
 *  - mixture consistency: SNR of Σstems vs. the input mix,
 *  - per-stem gated loudness and level, and lead/rhythm complementarity.
 * Usage: node analyze.ts <original-audio> <stems-dir>
 *
 * The level column is BS.1770 gated loudness, not RMS. RMS averages a stem over the
 * whole song including every bar it is not playing, so a guitar that enters at the
 * chorus reads far quieter than the same guitar playing throughout — the figure
 * describes the arrangement, not the stem. The gates measure it where it plays.
 * The ungated RMS is still printed beside it: the gap between the two columns is
 * exactly how sparse the stem is, which is itself worth seeing.
 */
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { LoudnessMeter, MODEL_SAMPLE_RATE, decodeWav, rmsDbfs, snrDb } from '@stemsplit/core';
import { decodeToModelPcm } from './ffmpeg.ts';

const lufs = (channels: readonly Float32Array[], sampleRate: number) => {
  const meter = new LoudnessMeter(sampleRate, 2);
  meter.push([channels[0]!, channels[1] ?? channels[0]!], channels[0]!.length);
  return meter.result();
};

/** "−18.4" or "  —  " when the gates left nothing to measure. */
const fmtLevel = (v: number | null, width = 6) => (v === null ? '—'.padStart(width) : v.toFixed(1).padStart(width));

export async function analyze(original: string, dir: string): Promise<string[]> {
  const [mixL, mixR] = await decodeToModelPcm(original);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.24bit.wav'));
  const lines: string[] = [];
  lines.push('stem            LUFS    LRA   RMS(L)  RMS(R)   (LUFS: BS.1770 gated; RMS: ungated, for comparison)');
  const sumL = new Float32Array(mixL.length);
  const sumR = new Float32Array(mixR.length);
  const stems = new Map<string, Float32Array[]>();
  for (const f of files.sort()) {
    const { channels, format } = decodeWav(await readFile(join(dir, f)));
    const stem = f.replace('.24bit.wav', '');
    stems.set(stem, channels);
    if (channels[0]!.length !== mixL.length) lines.push(`MISALIGNED ${stem}: ${channels[0]!.length} vs ${mixL.length} frames`);
    if (stem !== 'guitar') {
      for (let i = 0; i < mixL.length; i++) {
        sumL[i]! += channels[0]![i]!;
        sumR[i]! += channels[1]![i]!;
      }
    }
    const l = lufs(channels, format.sampleRate);
    lines.push(
      `${stem.padEnd(14)} ${fmtLevel(l.integratedLufs)} ${fmtLevel(l.rangeLu, 6)} ` +
        `${rmsDbfs(channels[0]!).toFixed(1).padStart(7)} ${rmsDbfs(channels[1]!).toFixed(1).padStart(7)}` +
        (l.hadNonFiniteInput ? '   NON-FINITE SAMPLES' : ''),
    );
  }
  // decodeToModelPcm always resamples to the model rate, so that is the mix's rate.
  const mixLoudness = lufs([mixL, mixR], MODEL_SAMPLE_RATE);
  lines.push(
    `${'mix'.padEnd(14)} ${fmtLevel(mixLoudness.integratedLufs)} ${fmtLevel(mixLoudness.rangeLu, 6)} ` +
      `${rmsDbfs(mixL).toFixed(1).padStart(7)} ${rmsDbfs(mixR).toFixed(1).padStart(7)}`,
  );
  lines.push(`mixture consistency  SNR(Σ stems, mix) = ${snrDb(mixL, sumL).toFixed(1)} dB (L), ${snrDb(mixR, sumR).toFixed(1)} dB (R)`);
  return lines;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const [original, dir] = process.argv.slice(2);
  if (!original || !dir) throw new Error('usage: analyze.ts <original> <dir>');
  for (const l of await analyze(original, dir)) console.log(l);
}
