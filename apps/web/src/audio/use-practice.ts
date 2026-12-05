/**
 * The practice state shared by every screen that plays through `DiskStemPlayer`
 * (stored stems, and stems held in memory): tempo and key, the beat grid with
 * its click and count-in, the loop, and the waveform marks that follow from
 * them. One copy, so the two mixers cannot drift apart in behaviour.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { BeatGrid, LoopSeconds, StretchSettings, WaveformMarks } from '@stemsplit/core';
import { UNITY_STRETCH, waveformMarks } from '@stemsplit/core';
import type { DiskStemPlayer } from './disk-stem-player.ts';

export interface Practice {
  readonly stretch: StretchSettings;
  setStretch(next: StretchSettings): void;
  readonly loop: LoopSeconds | null;
  setLoop(next: LoopSeconds | null): void;
  /** Seek, leaving the loop when the target is outside it (the card must not keep saying "Looping"). */
  seek(seconds: number): void;
  /** For BeatControls: the grid and the song click's level (0 = off). */
  setClick(grid: BeatGrid | null, level: number): void;
  setCountIn(on: boolean, level: number): void;
  /** Bar lines and loop span for waveforms of `bins` columns, once there is a grid. */
  marksFor(bins: number, durationSec: number): WaveformMarks | undefined;
}

export function usePractice(player: DiskStemPlayer | null): Practice {
  const [stretch, setStretch] = useState<StretchSettings>(UNITY_STRETCH);
  const [loop, setLoopState] = useState<LoopSeconds | null>(null);
  const [grid, setGrid] = useState<BeatGrid | null>(null);

  // A new player starts at unity; carry the person's choice over to it.
  useEffect(() => {
    player?.setStretch(stretch);
  }, [stretch, player]);

  const setClick = useCallback(
    (next: BeatGrid | null, level: number) => {
      setGrid(next);
      player?.setClick(next, level);
    },
    [player],
  );
  const setCountIn = useCallback((on: boolean, level: number) => player?.setCountIn(on, level), [player]);
  const setLoop = useCallback(
    (next: LoopSeconds | null) => {
      if (!player) return;
      player.setLoop(next);
      setLoopState(player.loop);
    },
    [player],
  );
  const seek = useCallback(
    (to: number) => {
      if (!player) return;
      if (loop && (to < loop.startSec || to >= loop.endSec)) {
        player.setLoop(null);
        setLoopState(null);
      }
      player.seek(to);
    },
    [player, loop],
  );
  const marksFor = useCallback(
    (bins: number, durationSec: number) => (player && grid && bins > 0 ? waveformMarks(grid, durationSec, bins, loop) : undefined),
    [player, grid, loop],
  );

  return useMemo(
    () => ({ stretch, setStretch, loop, setLoop, seek, setClick, setCountIn, marksFor }),
    [stretch, loop, setLoop, seek, setClick, setCountIn, marksFor],
  );
}
