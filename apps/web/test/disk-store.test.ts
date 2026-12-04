/**
 * `scanDeviceRun` against a fake OPFS.
 *
 * The case that matters here is an ORDERING one, which no test of the manifest parser
 * alone could catch: a run finished by an older version of the app must still open, and
 * only RESUMING may be pinned to the current manifest version. Getting that backwards
 * leaves a user's intact stems reachable by nothing but the Delete button.
 * (Codex review of PR #36, apps/web/src/platform/disk-store.ts:74.)
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { PRIMARY_SEPARATION_MODEL, RUN_INPUT_FILE, RUN_MANIFEST_FILE, encodeWavHeader, requireIO } from '@stemsplit/core';
import { DEVICE_RUN_DIRECTORY } from '../src/inference/device-run-protocol.ts';
import { scanDeviceRun } from '../src/platform/disk-store.ts';

const io = requireIO(PRIMARY_SEPARATION_MODEL);
const TOTAL_FRAMES = 44_100;
const STEMS = ['vocals', 'drums', 'bass', 'other'] as const;

/** Enough of OPFS for the scan: a flat directory of files, by name. */
function fakeOpfs(files: Map<string, Uint8Array>): void {
  const dir = {
    async getFileHandle(name: string) {
      const bytes = files.get(name);
      if (!bytes) throw new DOMException(`${name} not found`, 'NotFoundError');
      return { async getFile() { return new File([bytes as BlobPart], name); } };
    },
    async *keys() { yield* files.keys(); },
  };
  const root = {
    async getDirectoryHandle(name: string) {
      if (name !== DEVICE_RUN_DIRECTORY) throw new DOMException('no such directory', 'NotFoundError');
      return dir as unknown as FileSystemDirectoryHandle;
    },
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { storage: { getDirectory: async () => root as unknown as FileSystemDirectoryHandle } },
  });
}

const manifest = (version: number) => ({
  version,
  modelId: PRIMARY_SEPARATION_MODEL.id,
  graphSha256: PRIMARY_SEPARATION_MODEL.sha256 ?? 'f'.repeat(64),
  totalFrames: TOTAL_FRAMES,
  sampleRate: io.sampleRate,
  channels: io.channels,
  segmentFrames: io.segmentFrames,
  overlapRatio: 0.25,
  sampleFormat: 'pcm24' as const,
  stems: [...STEMS],
  source: { name: 'Old Song.mp3', bytes: 4_000_000 },
  threads: 1,
  createdAt: '2026-11-30T12:00:00.000Z',
});

/** A whole stem file: a real header promising `frames`, and that many frames of data. */
function wholeStem(frames: number): Uint8Array {
  const format = { sampleRate: io.sampleRate, channels: io.channels, sampleFormat: 'pcm24' as const };
  const header = encodeWavHeader(frames, format);
  const out = new Uint8Array(header.length + frames * io.channels * 3);
  out.set(header, 0);
  return out;
}

function storeRun(version: number, opts: { finished: boolean }): void {
  const files = new Map<string, Uint8Array>();
  files.set(RUN_MANIFEST_FILE, new TextEncoder().encode(JSON.stringify(manifest(version))));
  for (const stem of STEMS) files.set(`${stem}.wav`, wholeStem(opts.finished ? TOTAL_FRAMES : Math.floor(TOTAL_FRAMES / 4)));
  // A finished run has already dropped the song; an unfinished one still holds it.
  if (!opts.finished) files.set(RUN_INPUT_FILE, new Uint8Array(TOTAL_FRAMES * io.channels * 4));
  fakeOpfs(files);
}

beforeEach(() => storeRun(2, { finished: true }));

describe('scanDeviceRun and the manifest version', () => {
  it('opens a run this version finished', async () => {
    const run = await scanDeviceRun();
    expect(run?.state).toBe('complete');
  });

  it('opens a run an OLDER version finished, instead of offering only Delete', async () => {
    storeRun(1, { finished: true });
    const run = await scanDeviceRun();
    expect(run?.state).toBe('complete');
    if (run?.state !== 'complete') throw new Error('unreachable');
    expect(run.sourceName).toBe('Old Song.mp3');
    expect(run.stems.map((s) => s.stem)).toEqual([...STEMS]);
  });

  it('still refuses to RESUME an older run, which is what the version is for', async () => {
    storeRun(1, { finished: false });
    const run = await scanDeviceRun();
    expect(run?.state).toBe('unusable');
    if (run?.state !== 'unusable') throw new Error('unreachable');
    expect(run.reason).toMatch(/earlier version of the app/);
  });

  it('resumes an unfinished run of this version', async () => {
    storeRun(2, { finished: false });
    expect((await scanDeviceRun())?.state).toBe('stopped');
  });

  it('calls a corrupt run.json invalid, not old', async () => {
    const files = new Map<string, Uint8Array>([[RUN_MANIFEST_FILE, new TextEncoder().encode('{ not json')]]);
    for (const stem of STEMS) files.set(`${stem}.wav`, wholeStem(TOTAL_FRAMES));
    fakeOpfs(files);
    const run = await scanDeviceRun();
    expect(run?.state).toBe('unusable');
    if (run?.state !== 'unusable') throw new Error('unreachable');
    expect(run.reason).toMatch(/not valid/);
  });
});
