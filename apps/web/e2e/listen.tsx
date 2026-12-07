/**
 * Harness for scripts/e2e/listen.mjs: the real ListenWhileWorking card over a
 * run that a worker is still writing into OPFS (`live-writer.worker.ts`), 20 s
 * of three stems, 12 s at once and then 0.5 s a second (a run slower than real
 * time). `__harness.finish()` writes the rest at once; `__harness.unmount()`
 * takes the card away as the end of a run does. Dev server only.
 */
import { createRoot } from 'react-dom/client';
import type { StemName } from '@stemsplit/core';
import { ListenWhileWorking } from '../src/components/ListenWhileWorking.tsx';
import '../src/styles.css';

const directory = 'e2e-live-run';
const stems: StemName[] = ['drums', 'bass', 'other'];
const state = { frames: 0, total: 0, done: false };

const root = await navigator.storage.getDirectory();
await root.removeEntry(directory, { recursive: true }).catch(() => undefined);

const writer = new Worker(new URL('./live-writer.worker.ts', import.meta.url), { type: 'module' });
writer.onmessage = (event: MessageEvent<{ type: 'progress' | 'done'; frames?: number; total?: number }>) => {
  if (event.data.type === 'progress') {
    state.frames = event.data.frames!;
    state.total = event.data.total!;
  } else state.done = true;
};
writer.postMessage({ type: 'start', directory, stems, rate: 44_100, seconds: 20, headSec: 12, stepSec: 0.5, everyMs: 1_000 });

const reactRoot = createRoot(document.getElementById('root')!);
reactRoot.render(<ListenWhileWorking directory={directory} stems={stems} />);
(globalThis as { __harness?: unknown }).__harness = {
  state,
  finish: () => writer.postMessage({ type: 'finish' }),
  unmount: () => reactRoot.unmount(),
};
