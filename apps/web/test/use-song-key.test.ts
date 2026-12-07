import { describe, expect, it } from 'vitest';
import type { KeyAnalysis } from '@stemsplit/core';
import { keyFor } from '../src/audio/use-song-key.ts';

describe('keyFor: a key belongs to the stems it was found for', () => {
  const songA = [new Blob(['a'])];
  const songB = [new Blob(['b'])];
  const ready = { kind: 'ready', analysis: { key: { tonic: 9, mode: 'minor' } } as unknown as KeyAnalysis } as const;
  const eMajor = { tonic: 4, mode: 'major' } as const;

  it('shows the estimate and override made for these stems', () => {
    expect(keyFor(songA, { files: songA, value: ready }, { files: songA, value: eMajor })).toEqual({ state: ready, override: eMajor });
  });

  it('hides the previous song’s estimate and override while the new one is found', () => {
    expect(keyFor(songB, { files: songA, value: ready }, { files: songA, value: eMajor })).toEqual({
      state: { kind: 'finding', fraction: 0 },
      override: null,
    });
  });

  it('reads idle with no stems', () => {
    expect(keyFor([], { files: songA, value: ready }, { files: songA, value: null }).state).toEqual({ kind: 'idle' });
  });
});
