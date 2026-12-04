/**
 * What an idle ORT session actually costs, and what releasing it actually gives back:
 * the measurement behind the "idle model unload" verdict in
 * docs/REVIEW-STEMDECK-2026-12-04.md (item 5 of the quick-win table).
 *
 * The server holds ONE session for the life of the process (`cmdServe` creates it at
 * startup and `JobWorker` keeps it). The proposal was to release it after N idle minutes
 * and reload on the next job, on the premise that an idle session holds 1.5-2.4 GiB.
 *
 * Measured here, x86_64 / 4 threads / Stage IV primary, 3 windows per cycle [M]:
 *
 *   idle, session loaded        530-750 MiB RSS
 *   idle, session released      330-650 MiB RSS
 *   given back by one release   100-290 MiB, varying cycle to cycle and run to run
 *   peak during inference       1.3 GiB
 *   reload on the next job      3.0-3.7 s
 *
 * So the premise does not hold for this build: a release gives back of the order of
 * 150 MiB, not 1.5-2.4 GiB, and 330 MiB or more is retained by the allocator afterwards
 * whatever we do. The spread is wide because the figure depends on when glibc returns
 * pages and whether V8 has collected; a point estimate here would be false precision. Against a 24 GB Ampere A1 that is 0.6% of the box, and the Oracle
 * free tier RECLAIMS instances whose CPU, network and memory all stay under 20% for
 * 7 days, so lowering idle memory there works against the deployment it was proposed for.
 *
 * --malloc shows the other lever and why it is refused: setting MALLOC_TRIM_THRESHOLD_
 * or MALLOC_MMAP_THRESHOLD_ (glibc stops auto-tuning BOTH as soon as either is set, so
 * the two give identical numbers) takes peak to 782 MiB and released-idle to 127 MiB --
 * and takes a window from 2.4-2.9 s to 4.6-5.2 s. Inference time is the server's primary
 * metric; paying 2x for memory nobody is short of is the wrong trade.
 *
 * Usage: node packages/server/scripts/measure-residency.ts [cycles] [threads] [windows]
 *        MALLOC_TRIM_THRESHOLD_=131072 node packages/server/scripts/measure-residency.ts
 */
import { readFileSync } from 'node:fs';
import { PRIMARY_SEPARATION_MODEL, requireIO } from '@stemsplit/core';
import { createOrtRunner } from '../src/ort-runner.ts';
import { ensureModel } from '../src/models.ts';

const cycles = Number(process.argv[2] ?? 3);
const threads = Number(process.argv[3] ?? 4);
const windows = Number(process.argv[4] ?? 3);

/** RSS and the process's high-water mark, in MiB, from /proc — the honest numbers. */
function mem(): { rss: number; peak: number } {
  const status = readFileSync('/proc/self/status', 'utf8');
  const field = (key: string): number => {
    const m = new RegExp(`${key}:\\s+(\\d+)`).exec(status);
    if (!m) throw new Error(`${key} not in /proc/self/status (Linux only)`);
    return Number(m[1]) / 1024;
  };
  return { rss: field('VmRSS'), peak: field('VmHWM') };
}

function show(label: string): void {
  const m = mem();
  console.log(`${label.padEnd(36)} RSS ${m.rss.toFixed(0).padStart(5)} MiB   peak ${m.peak.toFixed(0).padStart(5)} MiB`);
}

const io = requireIO(PRIMARY_SEPARATION_MODEL);
const path = await ensureModel(PRIMARY_SEPARATION_MODEL, (m) => console.log(m));
const input = new Float32Array(io.channels * io.segmentFrames);
// Signal-shaped input: an all-zero window is not representative of the allocator traffic.
for (let i = 0; i < input.length; i++) input[i] = Math.sin(i / 97) * 0.1;

const trim = process.env.MALLOC_TRIM_THRESHOLD_ ?? process.env.MALLOC_MMAP_THRESHOLD_;
console.log(`${cycles} cycles, ${threads} threads, ${windows} windows${trim ? `, glibc threshold ${trim}` : ''}\n`);
show('baseline (node + imports)');

for (let cycle = 1; cycle <= cycles; cycle++) {
  const t0 = Date.now();
  const runner = await createOrtRunner(PRIMARY_SEPARATION_MODEL, path, { intraOpThreads: threads });
  show(`cycle ${cycle}: created (${Date.now() - t0} ms)`);

  const times: number[] = [];
  for (let w = 0; w < windows; w++) {
    const t = Date.now();
    await runner.run(input);
    times.push(Date.now() - t);
  }
  show(`cycle ${cycle}: ${windows} windows (${times.join('/')} ms)`);

  const t1 = Date.now();
  await runner.release();
  show(`cycle ${cycle}: released (${Date.now() - t1} ms)`);
  // The allocator returns pages lazily; the figure right after release is not the idle one.
  await new Promise((r) => setTimeout(r, 2000));
  show(`cycle ${cycle}: idle, 2 s after release`);
}
