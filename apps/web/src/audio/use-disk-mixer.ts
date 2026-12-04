/**
 * React wrapper around `DiskStemPlayer`: builds one for a set of stored stems,
 * polls its position, and tears it down on unmount.
 *
 * Reports why it could not start rather than failing silently, because every
 * blocker has a real fallback: the one-stem-at-a-time `<audio>` path still
 * works everywhere.
 */
import { useEffect, useState } from 'react';
import type { DiskMixerBlocker, DiskStemSource } from './disk-stem-player.ts';
import { DiskMixerUnavailable, DiskStemPlayer, diskMixerSupported } from './disk-stem-player.ts';

export type DiskMixerState =
  | { readonly kind: 'idle' }
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready'; readonly player: DiskStemPlayer }
  | { readonly kind: 'blocked'; readonly reason: DiskMixerBlocker; readonly message: string };

export interface DiskMixerClock {
  readonly position: number;
  readonly duration: number;
  readonly playing: boolean;
  readonly underrunFrames: number;
  readonly stretchStatus: 'loading' | 'ready' | 'failed';
}

/** Plain-language reason, for a UI that must not show error codes. */
export function blockerCopy(reason: DiskMixerBlocker): string {
  switch (reason) {
    case 'no-shared-memory':
      return 'Playing all stems together needs shared memory, which this page does not have. Reload and try again.';
    case 'no-worklet':
      return 'This browser cannot mix stems on its audio thread, so stems play one at a time.';
    case 'context-rate':
      return 'This device will not play audio at the stems’ sample rate, so stems play one at a time rather than at the wrong pitch.';
    case 'mixed-rates':
      return 'These stems were saved at different sample rates, so they cannot be mixed together.';
    case 'unreadable':
      return 'One of the stored stems could not be read, so stems play one at a time.';
    case 'no-stems':
      return 'There is nothing to play.';
  }
}

export function useDiskMixer(sources: readonly DiskStemSource[] | null): {
  state: DiskMixerState;
  clock: DiskMixerClock;
} {
  const [state, setState] = useState<DiskMixerState>({ kind: 'idle' });
  const [clock, setClock] = useState<DiskMixerClock>({ position: 0, duration: 0, playing: false, underrunFrames: 0, stretchStatus: 'loading' });

  useEffect(() => {
    if (!sources || sources.length === 0) {
      setState({ kind: 'idle' });
      return;
    }
    if (!diskMixerSupported()) {
      setState({ kind: 'blocked', reason: 'no-shared-memory', message: blockerCopy('no-shared-memory') });
      return;
    }

    let live = true;
    let created: DiskStemPlayer | null = null;
    setState({ kind: 'loading' });

    void (async () => {
      try {
        const player = await DiskStemPlayer.create(sources);
        created = player;
        // Unmounted while the worklet and feeder were starting: close the
        // context and worker rather than leaking an audio graph.
        if (!live) {
          await player.close();
          return;
        }
        setState({ kind: 'ready', player });
        setClock({ position: 0, duration: player.duration, playing: false, underrunFrames: 0, stretchStatus: player.stretchStatus });
      } catch (error) {
        if (!live) return;
        const reason: DiskMixerBlocker = error instanceof DiskMixerUnavailable ? error.reason : 'unreadable';
        setState({ kind: 'blocked', reason, message: blockerCopy(reason) });
      }
    })();

    return () => {
      live = false;
      void created?.close();
    };
  }, [sources]);

  useEffect(() => {
    if (state.kind !== 'ready') return;
    const { player } = state;
    const id = setInterval(() => {
      setClock({
        position: player.position,
        duration: player.duration,
        playing: player.playing,
        underrunFrames: player.underrunFrames,
        stretchStatus: player.stretchStatus,
      });
    }, 200);
    return () => clearInterval(id);
  }, [state]);

  return { state, clock };
}
