/**
 * Settles what the last on-device run left on disk, after a run stops.
 *
 * A stopped run's worker is terminated, and the browser releases its OPFS file
 * locks some time later (Chromium: asynchronously, measured; iOS: while the page
 * is hidden it may not happen until the page is shown again). Until then a scan
 * reads `busy`. The rule this module exists for: **`busy` is never turned into
 * "nothing stored"**. Doing so (after 10 × 500 ms, as before) showed "It paused
 * before anything was saved" on a run whose stems were all on disk, and starting
 * again from there deletes them.
 *
 *  - Retries do not run while the page is hidden: the wait resumes when it is shown.
 *  - A scan that throws is unknown, so it counts as `busy`, not as "nothing".
 *  - When the retries run out the result stays `busy`; the screens offer "Check again".
 */
import type { StoredDeviceRun } from './disk-store.ts';

/** Delay before scan attempt `attempt + 1`, or null to stop retrying (the result stays `busy`). */
export function storedScanDelayMs(attempt: number): number | null {
  if (!Number.isSafeInteger(attempt) || attempt < 0) return null;
  if (attempt < 10) return 500;
  if (attempt < 70) return 2_000;
  return null;
}

export interface StoredScanEnv {
  readonly scan: () => Promise<StoredDeviceRun | null>;
  readonly sleep: (ms: number) => Promise<void>;
  /** Resolves at once when the page is visible, else when it is next shown. */
  readonly whenVisible: () => Promise<void>;
  /** False once a newer scan has started (or the owner is gone): stop without reporting. */
  readonly isCurrent: () => boolean;
  /** Every intermediate and the final result, `busy` included. */
  readonly onResult: (result: StoredDeviceRun | null) => void;
}

/** Scans until the result is not `busy`, or the retries run out. Returns the last result (null if superseded). */
export async function settleStoredRun(env: StoredScanEnv): Promise<StoredDeviceRun | null> {
  let last = null as StoredDeviceRun | null;
  for (let attempt = 0; ; attempt++) {
    await env.whenVisible();
    if (!env.isCurrent()) return null;
    let result: StoredDeviceRun | null;
    try {
      result = await env.scan();
    } catch {
      result = { state: 'busy', bytes: last?.bytes ?? 0 };
    }
    if (!env.isCurrent()) return null;
    last = result;
    env.onResult(result);
    if (result?.state !== 'busy') return result;
    const delay = storedScanDelayMs(attempt);
    if (delay === null) return result;
    await env.sleep(delay);
  }
}

/** Browser `whenVisible`: resolves now if visible, else on the next `visibilitychange` to visible. */
export function documentWhenVisible(): Promise<void> {
  if (document.visibilityState !== 'hidden') return Promise.resolve();
  return new Promise((resolve) => {
    const on = () => {
      if (document.visibilityState === 'hidden') return;
      document.removeEventListener('visibilitychange', on);
      resolve();
    };
    document.addEventListener('visibilitychange', on);
  });
}
