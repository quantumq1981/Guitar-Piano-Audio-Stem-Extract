/**
 * The main app's stored on-device run (the disk path's OPFS directory), seen from the page: what a previous run left
 * (finished stems, a stopped run that can resume, or leftovers that cannot), and deleting it. Reads only headers and
 * sizes; the stem Files are disk-backed, so playing or sharing them does not copy them into memory.
 */
import type { BeatGrid, StemName } from '@stemsplit/core';
import {
  BEAT_MODEL,
  PRIMARY_SEPARATION_MODEL,
  RUN_INPUT_FILE,
  RUN_MANIFEST_FILE,
  WAV_HEADER_BYTES,
  decideResume,
  isStemName,
  parseBeatGrid,
  parseStoredManifest,
  isRunManifest,
  resumeExpectationFor,
  storedStem,
} from '@stemsplit/core';
import { DEVICE_RUN_DIRECTORY, runStemFile } from '../inference/device-run-protocol.ts';
import type { BeatGridStore } from '../audio/beat-grid-store.ts';

export interface StoredStemFile {
  readonly stem: StemName;
  readonly file: File;
}

export type StoredDeviceRun =
  | { readonly state: 'complete'; readonly sourceName: string; readonly stems: readonly StoredStemFile[]; readonly bytes: number }
  | { readonly state: 'stopped'; readonly sourceName: string; readonly outputs: readonly StemName[]; readonly done: number; readonly total: number; readonly bytes: number }
  | { readonly state: 'unusable'; readonly reason: string; readonly bytes: number }
  /** A stopping worker still holds some files (terminate() releases OPFS locks asynchronously): scan again soon. */
  | { readonly state: 'busy'; readonly bytes: number };

const LOCKED = Symbol('locked');

async function fileIn(dir: FileSystemDirectoryHandle, name: string): Promise<File | null | typeof LOCKED> {
  try {
    return await (await dir.getFileHandle(name)).getFile();
  } catch (err) {
    return err instanceof DOMException && err.name === 'NotFoundError' ? null : LOCKED;
  }
}

/**
 * The run's directory; null when nothing is stored or storage is unavailable here (Private Browsing rejects
 * `getDirectory()` for good). Any OTHER error opening the directory is thrown: "could not look" must not read as
 * "nothing stored", or a paused run disappears from every screen (platform/stored-scan.ts counts it as busy).
 */
async function runDirectory(): Promise<FileSystemDirectoryHandle | null> {
  if (typeof navigator.storage?.getDirectory !== 'function') return null;
  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch {
    return null; // storage blocked (Private Browsing)
  }
  try {
    return await root.getDirectoryHandle(DEVICE_RUN_DIRECTORY);
  } catch (err) {
    if (err instanceof DOMException && (err.name === 'NotFoundError' || err.name === 'TypeMismatchError')) return null;
    throw err;
  }
}

/** What the last on-device run left, or null when nothing is stored. */
export async function scanDeviceRun(): Promise<StoredDeviceRun | null> {
  const dir = await runDirectory();
  if (!dir) return null;
  const manifestEntry = await fileIn(dir, RUN_MANIFEST_FILE);
  const names: string[] = [];
  for await (const name of (dir as FileSystemDirectoryHandle & { keys(): AsyncIterable<string> }).keys()) names.push(name);
  const entries = await Promise.all(names.map(async (name) => [name, await fileIn(dir, name)] as const));
  const bytes = entries.reduce((sum, [, f]) => sum + (f && f !== LOCKED ? f.size : 0), 0);
  if (entries.some(([, f]) => f === LOCKED) || manifestEntry === LOCKED) return { state: 'busy', bytes };
  if (entries.length === 0) return null;
  if (!manifestEntry) return { state: 'unusable', reason: 'it stopped before the song was stored', bytes };
  const manifestText = await manifestEntry.text().catch(() => '');
  // Parsed WITHOUT the version check, so a run finished by an older version of the app
  // can still be opened. Only resuming is pinned to the current version, below.
  const manifest = parseStoredManifest(manifestText);
  if (!manifest) return { state: 'unusable', reason: 'its run.json is not valid', bytes };
  if (!manifest.stems.every(isStemName)) return { state: 'unusable', reason: 'it lists stems this version does not know', bytes };
  const outputs = manifest.stems as readonly StemName[];
  const files = new Map(entries.filter((e): e is readonly [string, File | null] => e[1] !== LOCKED));

  // Finished: every output stem's header promises the whole song and the file holds it (the song file is gone).
  const stems: StoredStemFile[] = [];
  for (const stem of outputs) {
    const file = files.get(runStemFile(stem));
    if (!file) break;
    const { state, frames } = storedStem(new Uint8Array(await file.slice(0, WAV_HEADER_BYTES).arrayBuffer()), file.size);
    if (state !== 'complete' || frames !== manifest.totalFrames) break;
    stems.push({ stem, file });
  }
  if (stems.length === outputs.length) return { state: 'complete', sourceName: manifest.source.name, stems, bytes };

  // Not finished, so what remains is a resume — and that is where the version binds:
  // continuing a run stored under an older convention would splice two of them at the
  // seam. The stems here are partial, so nothing usable is being withheld.
  // `isRunManifest` is the structural check plus the current version, so this both
  // refuses an older run and narrows the type `decideResume` needs.
  if (!isRunManifest(manifest)) {
    return { state: 'unusable', reason: 'it was made by an earlier version of the app, before a change to how the song is fed to the model', bytes };
  }

  let expectation;
  try {
    expectation = resumeExpectationFor(PRIMARY_SEPARATION_MODEL, outputs);
  } catch {
    return { state: 'unusable', reason: 'the current model is not pinned', bytes };
  }
  const d = decideResume(manifest, expectation, {
    inputBytes: files.get(RUN_INPUT_FILE)?.size ?? null,
    stemBytes: outputs.map((s) => files.get(runStemFile(s))?.size ?? null),
  });
  if (d.kind === 'resume') return { state: 'stopped', sourceName: manifest.source.name, outputs, done: d.startChunk, total: d.plan.chunks.length, bytes };
  return { state: 'unusable', reason: d.kind === 'unusable' ? d.reason : 'its stems are inconsistent', bytes };
}

/** Removes the stored run. Returns the bytes freed. */
export async function deleteDeviceRun(): Promise<number> {
  const before = await scanDeviceRun().catch(() => null);
  const root = await navigator.storage.getDirectory();
  await root.removeEntry(DEVICE_RUN_DIRECTORY, { recursive: true }).catch((err: unknown) => {
    if (!(err instanceof DOMException && err.name === 'NotFoundError')) throw err;
  });
  return before?.bytes ?? 0;
}

/** The beat grid of the stored stems, beside them so it is deleted with them (and by a new run). */
export const BEAT_GRID_FILE = 'beats.json';

/**
 * The stored beat grid, or null when there is none, it is malformed, it came
 * from another beat model, or it was computed for a song of a different
 * length (which can only mean different stems).
 */
export async function readStoredBeatGrid(durationSec: number): Promise<BeatGrid | null> {
  const dir = await runDirectory();
  if (!dir) return null;
  const file = await fileIn(dir, BEAT_GRID_FILE);
  if (!file || file === LOCKED) return null;
  let json: unknown;
  try {
    json = JSON.parse(await file.text());
  } catch {
    return null;
  }
  const grid = parseBeatGrid(json, BEAT_MODEL.sha256);
  // One frame of slack at 44.1 kHz is 23 µs; 10 ms is generous and still rejects any other song.
  return grid && Math.abs(grid.durationSec - durationSec) < 0.01 ? grid : null;
}

export async function writeStoredBeatGrid(grid: BeatGrid): Promise<void> {
  const dir = await runDirectory();
  if (!dir) throw new Error('The stored run is gone');
  const handle = await dir.getFileHandle(BEAT_GRID_FILE, { create: true });
  const writable = await handle.createWritable();
  try {
    await writable.write(JSON.stringify(grid));
  } finally {
    await writable.close();
  }
}

/** The stored run's grid, kept in OPFS beside its stems. */
export const opfsBeatGridStore: BeatGridStore = {
  read: (durationSec) => readStoredBeatGrid(durationSec).catch(() => null),
  write: (grid) => writeStoredBeatGrid(grid),
};
