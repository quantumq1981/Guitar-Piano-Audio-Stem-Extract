import { describe, expect, it } from 'vitest';
import type { StoredDeviceRun } from '../src/platform/disk-store.ts';
import { settleStoredRun, storedScanDelayMs } from '../src/platform/stored-scan.ts';

const busy: StoredDeviceRun = { state: 'busy', bytes: 10 };
const stopped = { state: 'stopped', bytes: 99 } as unknown as StoredDeviceRun;

function env(results: (StoredDeviceRun | null | Error)[], opts: { hiddenUntil?: Promise<void> } = {}) {
  const seen: (StoredDeviceRun | null)[] = [];
  const slept: number[] = [];
  let scans = 0;
  let current = true;
  return {
    seen,
    slept,
    get scans() {
      return scans;
    },
    supersede: () => {
      current = false;
    },
    env: {
      scan: async () => {
        const r = results[Math.min(scans++, results.length - 1)]!;
        if (r instanceof Error) throw r;
        return r;
      },
      sleep: async (ms: number) => void slept.push(ms),
      whenVisible: () => opts.hiddenUntil ?? Promise.resolve(),
      isCurrent: () => current,
      onResult: (r: StoredDeviceRun | null) => void seen.push(r),
    },
  };
}

describe('settling a stopped run on disk', () => {
  it('waits out locked files and reports the paused run', async () => {
    const t = env([busy, busy, busy, stopped]);
    expect(await settleStoredRun(t.env)).toBe(stopped);
    expect(t.slept).toEqual([500, 500, 500]);
    expect(t.seen.at(-1)).toBe(stopped);
  });

  it('never turns "still locked" into "nothing stored", however long it lasts', async () => {
    const t = env([busy]);
    const last = await settleStoredRun(t.env);
    expect(last).toEqual(busy);
    expect(t.seen).not.toContain(null);
    // 10 quick retries, then slower ones: about two minutes of a visible page before it stops asking.
    expect(t.slept.reduce((a, b) => a + b, 0)).toBeGreaterThan(100_000);
  });

  it('counts a scan that throws as unknown (busy), not as nothing', async () => {
    const t = env([new Error('UnknownError'), stopped]);
    expect(await settleStoredRun(t.env)).toBe(stopped);
    expect(t.seen[0]).toEqual({ state: 'busy', bytes: 0 });
  });

  it('does not scan while the page is hidden', async () => {
    let show!: () => void;
    const hidden = new Promise<void>((r) => (show = r));
    const t = env([stopped], { hiddenUntil: hidden });
    const run = settleStoredRun(t.env);
    await new Promise((r) => setTimeout(r, 10));
    expect(t.scans).toBe(0);
    show();
    expect(await run).toBe(stopped);
  });

  it('stops quietly when a newer scan has started', async () => {
    const t = env([busy, stopped]);
    t.supersede();
    expect(await settleStoredRun(t.env)).toBeNull();
    expect(t.seen).toEqual([]);
  });

  it('retry schedule', () => {
    expect(storedScanDelayMs(0)).toBe(500);
    expect(storedScanDelayMs(9)).toBe(500);
    expect(storedScanDelayMs(10)).toBe(2_000);
    expect(storedScanDelayMs(70)).toBeNull();
    expect(storedScanDelayMs(Number.NaN)).toBeNull();
  });
});
