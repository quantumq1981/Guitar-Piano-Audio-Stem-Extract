/**
 * Reads how much of a run that is still writing is on disk: the frames present
 * in EVERY stem (core `framesOnDisk` per file, then the minimum). OPFS
 * `getFile()` works while the run's worker holds a sync access handle and
 * reports the current size [M, Chromium + WebKit]; a `File` snapshot goes stale
 * on the next write, so each call opens the files afresh.
 */
import { liveWavSource } from './wav-source.ts';

export interface RunFrontier {
  /** Frames playable in every stem. */
  readonly frames: number;
  /** Frames the headers promise (the song's length). */
  readonly totalFrames: number;
  readonly sampleRate: number;
}

/** Null until every stem file exists and holds its header, or when the directory is gone. */
export async function readRunFrontier(directory: string, names: readonly string[]): Promise<RunFrontier | null> {
  if (names.length === 0) return null;
  try {
    const root = await navigator.storage.getDirectory();
    const dir = await root.getDirectoryHandle(directory);
    const sources = await Promise.all(names.map(async (name) => {
      const handle = await dir.getFileHandle(name);
      return liveWavSource(() => handle.getFile());
    }));
    const each = await Promise.all(sources.map((s) => s.available()));
    const totalFrames = Math.max(...sources.map((s) => s.totalFrames));
    return { frames: Math.min(totalFrames, ...each), totalFrames, sampleRate: sources[0]!.sampleRate };
  } catch {
    // Not started (no file or no header yet), or deleted: nothing to listen to.
    return null;
  }
}
