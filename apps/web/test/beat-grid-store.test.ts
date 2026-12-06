import { describe, expect, it } from 'vitest';
import { BEAT_GRID_VERSION, type BeatGrid } from '@stemsplit/core';
import { memoryBeatGridStore } from '../src/audio/beat-grid-store.ts';

const grid = (durationSec: number): BeatGrid =>
  ({ version: BEAT_GRID_VERSION, modelSha256: 'x', durationSec, beats: [0, 0.5], downbeats: [0] });

describe('memoryBeatGridStore', () => {
  it('is empty until written', async () => {
    expect(await memoryBeatGridStore().read(10)).toBeNull();
  });
  it('returns the grid for the same song, within 10 ms of its length', async () => {
    const store = memoryBeatGridStore();
    const g = grid(10);
    await store.write(g);
    expect(await store.read(10)).toBe(g);
    expect(await store.read(10.009)).toBe(g);
  });
  it('does not hand one song a grid found for another', async () => {
    const store = memoryBeatGridStore();
    await store.write(grid(10));
    expect(await store.read(10.02)).toBeNull();
  });
  it('keeps each store separate, so a new player starts empty', async () => {
    const a = memoryBeatGridStore();
    await a.write(grid(10));
    expect(await memoryBeatGridStore().read(10)).toBeNull();
  });
});
