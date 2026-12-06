import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BeatGrid } from '@stemsplit/core';
import { runBeatAnalysis } from '../src/inference/beat-analysis-protocol.ts';
import type { FromBeatAnalysis, ToBeatAnalysis } from '../src/inference/beat-analysis-protocol.ts';

/** Records every worker the protocol creates; never runs one. */
class FakeWorker {
  static all: FakeWorker[] = [];
  posted: ToBeatAnalysis[] = [];
  terminated = false;
  onmessage: ((e: MessageEvent<FromBeatAnalysis>) => void) | null = null;
  onerror: ((e: ErrorEvent) => void) | null = null;
  constructor() {
    FakeWorker.all.push(this);
  }
  postMessage(m: ToBeatAnalysis) {
    this.posted.push(m);
  }
  terminate() {
    this.terminated = true;
  }
  send(m: FromBeatAnalysis) {
    this.onmessage?.({ data: m } as MessageEvent<FromBeatAnalysis>);
  }
}

const grid: BeatGrid = { version: 1, modelSha256: 'x', durationSec: 2, beats: [0.5, 1], downbeats: [0.5] };
const isolated8 = { crossOriginIsolated: true, hardwareConcurrency: 8 };
const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  FakeWorker.all = [];
  vi.stubGlobal('Worker', FakeWorker);
});
afterEach(() => vi.unstubAllGlobals());

describe('runBeatAnalysis threads and retry', () => {
  it('asks for the threads the environment allows', async () => {
    const job = runBeatAnalysis([], () => {}, isolated8);
    expect(FakeWorker.all[0]!.posted[0]!.threads).toBe(4);
    FakeWorker.all[0]!.send({ type: 'done', grid });
    await expect(job.result).resolves.toEqual(grid);
    expect(FakeWorker.all).toHaveLength(1);
  });

  it('retries once on one thread when the threaded start fails before its session', async () => {
    const job = runBeatAnalysis([], () => {}, isolated8);
    FakeWorker.all[0]!.send({ type: 'error', message: 'RangeError: could not allocate memory' });
    await settle();
    expect(FakeWorker.all).toHaveLength(2);
    expect(FakeWorker.all[0]!.terminated).toBe(true);
    expect(FakeWorker.all[1]!.posted[0]!.threads).toBe(1);
    FakeWorker.all[1]!.send({ type: 'done', grid });
    await expect(job.result).resolves.toEqual(grid);
  });

  it('does not retry a failure after the session started', async () => {
    const job = runBeatAnalysis([], () => {}, isolated8);
    FakeWorker.all[0]!.send({ type: 'session', threads: 4 });
    FakeWorker.all[0]!.send({ type: 'error', message: 'The beat model returned a misshapen result' });
    await expect(job.result).rejects.toThrow('misshapen');
    expect(FakeWorker.all).toHaveLength(1);
  });

  it('does not retry a single-threaded run, and the retry failing is the final answer', async () => {
    const single = runBeatAnalysis([], () => {}, { crossOriginIsolated: false });
    FakeWorker.all[0]!.send({ type: 'error', message: 'boom' });
    await expect(single.result).rejects.toThrow('boom');
    expect(FakeWorker.all).toHaveLength(1);

    FakeWorker.all = [];
    const threaded = runBeatAnalysis([], () => {}, isolated8);
    FakeWorker.all[0]!.send({ type: 'error', message: 'first' });
    await settle();
    FakeWorker.all[1]!.send({ type: 'error', message: 'second' });
    await expect(threaded.result).rejects.toThrow('second');
    expect(FakeWorker.all).toHaveLength(2);
  });

  it('cancelling stops the worker that is running, retry included, and never retries', async () => {
    const job = runBeatAnalysis([], () => {}, isolated8);
    FakeWorker.all[0]!.send({ type: 'error', message: 'threads refused' });
    await settle();
    job.cancel();
    expect(FakeWorker.all[1]!.terminated).toBe(true);
    await expect(job.result).rejects.toThrow('cancelled');

    FakeWorker.all = [];
    const early = runBeatAnalysis([], () => {}, isolated8);
    early.cancel();
    await expect(early.result).rejects.toThrow('cancelled');
    expect(FakeWorker.all).toHaveLength(1);
  });

  it('passes progress and the session (with its thread count) through', () => {
    const seen: string[] = [];
    runBeatAnalysis([], (m) => seen.push(m.type), isolated8);
    const w = FakeWorker.all[0]!;
    w.send({ type: 'model-progress', loaded: 1, total: 2 });
    w.send({ type: 'session', threads: 4 });
    w.send({ type: 'progress', phase: 'tracking', fraction: 0.5 });
    expect(seen).toEqual(['model-progress', 'session', 'progress']);
  });
});
