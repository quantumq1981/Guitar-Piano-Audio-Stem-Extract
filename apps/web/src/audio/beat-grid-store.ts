/**
 * Where a song's beat grid is kept between visits. Stored stems keep theirs in
 * OPFS beside the stems (`beats.json`, deleted with them); stems held in memory
 * (server stems, desktop device runs) keep it only as long as their player,
 * because writing it into the device-run directory would make a stray file
 * there that the home screen reads as an unfinished run.
 */
import type { BeatGrid } from '@stemsplit/core';

export interface BeatGridStore {
  /** The grid kept for a song of `durationSec`, or null. Never throws. */
  read(durationSec: number): Promise<BeatGrid | null>;
  /** Keeps `grid`; a failure only costs finding it again next time. */
  write(grid: BeatGrid): Promise<void>;
}

/** A store that lives as long as the object holding it. */
export function memoryBeatGridStore(): BeatGridStore {
  let kept: BeatGrid | null = null;
  return {
    read: async (durationSec) => (kept && Math.abs(kept.durationSec - durationSec) <= 0.01 ? kept : null),
    write: async (grid) => {
      kept = grid;
    },
  };
}
