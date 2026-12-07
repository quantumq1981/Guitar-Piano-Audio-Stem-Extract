/**
 * The song's key for the key control: estimated once per set of stems (no
 * download, under a second of work, so it runs without being asked), plus the
 * person's override when the estimate is wrong.
 *
 * Lifetime: a new set of stems or leaving the screen cancels the running worker
 * and drops its result, so an old song's key can never land on a new one. Both
 * the estimate and the override are stored WITH the files they belong to, and
 * read through `keyFor`: in the render between new stems arriving and the
 * effect restarting the worker, the old song's key is not shown for the new one.
 */
import { useEffect, useState } from 'react';
import type { KeyAnalysis, SongKey } from '@stemsplit/core';
import { runKeyAnalysis } from './key-analysis-protocol.ts';

export type SongKeyState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'finding'; readonly fraction: number }
  | { readonly kind: 'ready'; readonly analysis: KeyAnalysis }
  /** Nothing pitched to hear (silent stems). */
  | { readonly kind: 'none' }
  | { readonly kind: 'failed'; readonly message: string };

export interface SongKeyControl {
  readonly state: SongKeyState;
  readonly override: SongKey | null;
  setOverride(key: SongKey | null): void;
}

/** A value together with the stems it was made for. */
export interface Tagged<T> {
  readonly files: readonly Blob[];
  readonly value: T;
}

/**
 * The state and override that belong to `files`. Anything tagged with another
 * set of stems reads as "finding" (state) and "none" (override). Pure, so the
 * stale-result rule is tested without a browser.
 */
export function keyFor(
  files: readonly Blob[],
  state: Tagged<SongKeyState>,
  override: Tagged<SongKey | null>,
): { readonly state: SongKeyState; readonly override: SongKey | null } {
  const current = state.files === files;
  return {
    state: current ? state.value : files.length === 0 ? { kind: 'idle' } : { kind: 'finding', fraction: 0 },
    override: override.files === files ? override.value : null,
  };
}

const NO_FILES: readonly Blob[] = [];

export function useSongKey(files: readonly Blob[]): SongKeyControl {
  const [state, setState] = useState<Tagged<SongKeyState>>({ files: NO_FILES, value: { kind: 'idle' } });
  const [override, setOverrideTagged] = useState<Tagged<SongKey | null>>({ files: NO_FILES, value: null });

  useEffect(() => {
    if (files.length === 0) {
      setState({ files, value: { kind: 'idle' } });
      return;
    }
    let live = true;
    const set = (value: SongKeyState) => {
      if (live) setState({ files, value });
    };
    set({ kind: 'finding', fraction: 0 });
    const job = runKeyAnalysis(files, (fraction) => set({ kind: 'finding', fraction }));
    job.result.then(
      (analysis) => set(analysis ? { kind: 'ready', analysis } : { kind: 'none' }),
      (error: unknown) => {
        const message = error instanceof Error ? error.message : String(error);
        if (message !== 'cancelled') set({ kind: 'failed', message });
      },
    );
    return () => {
      live = false;
      job.cancel();
    };
  }, [files]);

  const shown = keyFor(files, state, override);
  return { ...shown, setOverride: (key) => setOverrideTagged({ files, value: key }) };
}
