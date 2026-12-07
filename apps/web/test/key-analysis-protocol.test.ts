import { describe, expect, it } from 'vitest';
import type { KeyAnalysis } from '@stemsplit/core';
import { runKeyAnalysis, tonalFiles, type FromKeyAnalysis } from '../src/audio/key-analysis-protocol.ts';

class FakeWorker {
  onmessage: ((e: MessageEvent<FromKeyAnalysis>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  posted: unknown[] = [];
  terminated = false;
  postMessage(m: unknown) {
    this.posted.push(m);
  }
  terminate() {
    this.terminated = true;
  }
  send(m: FromKeyAnalysis) {
    this.onmessage?.({ data: m } as MessageEvent<FromKeyAnalysis>);
  }
}

const analysis = { key: { tonic: 9, mode: 'minor' } } as unknown as KeyAnalysis;

function start() {
  const w = new FakeWorker();
  const progress: number[] = [];
  const job = runKeyAnalysis([new Blob()], (f) => progress.push(f), () => w as unknown as Worker);
  return { w, job, progress };
}

describe('runKeyAnalysis', () => {
  it('posts the files, reports progress, resolves and terminates', async () => {
    const { w, job, progress } = start();
    expect(w.posted).toHaveLength(1);
    w.send({ type: 'progress', fraction: 0.5 });
    w.send({ type: 'done', analysis });
    await expect(job.result).resolves.toBe(analysis);
    expect(progress).toEqual([0.5]);
    expect(w.terminated).toBe(true);
  });

  it('resolves null for silent stems', async () => {
    const { w, job } = start();
    w.send({ type: 'done', analysis: null });
    await expect(job.result).resolves.toBeNull();
  });

  it('cancel terminates, rejects with "cancelled", and ignores anything the worker still sends', async () => {
    const { w, job, progress } = start();
    job.cancel();
    expect(w.terminated).toBe(true);
    w.send({ type: 'progress', fraction: 0.9 });
    w.send({ type: 'done', analysis });
    await expect(job.result).rejects.toThrow('cancelled');
    expect(progress).toEqual([]);
  });

  it('rejects with the worker’s message on error, and a later cancel is a no-op', async () => {
    const { w, job } = start();
    w.send({ type: 'error', message: 'WAV file is partial' });
    await expect(job.result).rejects.toThrow('WAV file is partial');
    job.cancel();
    await expect(job.result).rejects.toThrow('WAV file is partial');
  });
});

describe('tonalFiles', () => {
  const b = (n: string) => ({ stem: n, file: new Blob([n]) });
  it('leaves the drums out', () => {
    const stems = [b('drums'), b('bass'), b('vocals')];
    expect(tonalFiles(stems)).toEqual([stems[1]!.file, stems[2]!.file]);
  });
  it('falls back to every stem when only drums are left', () => {
    const stems = [b('drums')];
    expect(tonalFiles(stems)).toEqual([stems[0]!.file]);
  });
});
