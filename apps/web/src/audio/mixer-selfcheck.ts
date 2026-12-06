/**
 * Device self-check for the from-disk synced mixer.
 *
 * `scripts/e2e/disk-mixer.mjs` proves this path in Chromium and WebKit on a
 * build machine, but the devices that matter most are the ones we cannot run
 * Playwright on: a real iPhone, where the AudioWorklet, OPFS, shared memory and
 * the audio clock all behave slightly differently. This runs the same checks
 * from inside the app, so a phone can answer for itself in a few seconds
 * instead of needing a full separation run first.
 *
 * It writes three short synthetic stems into OPFS, plays them through the real
 * `DiskStemPlayer`, measures the clock and the ring's own underrun counter,
 * then deletes them. Nothing it writes outlives the check. It then plays them
 * at half speed and +3 semitones, and with a count-in over a synthetic grid,
 * because the stretcher's WASM and the count-in's lead-in are new on the
 * audio thread and a phone is where they could differ.
 */
import type { StemName } from '@stemsplit/core';
import { MODEL_SAMPLE_RATE, encodeWav } from '@stemsplit/core';
import type { DiskStemSource } from './disk-stem-player.ts';
import { DiskMixerUnavailable, DiskStemPlayer, diskMixerSupported } from './disk-stem-player.ts';
import { blockerCopy } from './use-disk-mixer.ts';

/** Directory of its own, so a check can never touch a real stored run. */
const CHECK_DIRECTORY = 'stemsplit-mixer-selfcheck';
/** Long enough to play, seek and still have a tail; short enough to write instantly. */
const CHECK_SECONDS = 4;
/** Stems to mix. Three is enough to prove summing and sample-lock. */
const CHECK_STEMS: readonly StemName[] = ['drums', 'bass', 'vocals'];

export interface MixerCheckResult {
  readonly ok: boolean;
  /** Plain-language findings, in the order they were established. */
  readonly lines: readonly string[];
  /** Set when audio could not start without a further tap (iOS autoplay). */
  readonly needsGesture: boolean;
}

/**
 * A distinct tone per stem and channel. Different frequencies are what make a
 * mixing mistake audible in the numbers: if two stems were misaligned by even
 * one frame, or a stem were dropped, the sum would not be what we expect.
 */
function tone(stemIndex: number, channel: number, frames: number): Float32Array {
  const out = new Float32Array(frames);
  const hz = 110 * (stemIndex + 1) + 50 * channel;
  for (let k = 0; k < frames; k++) out[k] = Math.sin((2 * Math.PI * hz * k) / MODEL_SAMPLE_RATE) * 0.3;
  return out;
}

async function writeStems(dir: FileSystemDirectoryHandle, frames: number): Promise<DiskStemSource[]> {
  const written: DiskStemSource[] = [];
  for (let s = 0; s < CHECK_STEMS.length; s++) {
    const bytes = encodeWav([tone(s, 0, frames), tone(s, 1, frames)], {
      sampleRate: MODEL_SAMPLE_RATE,
      channels: 2,
      sampleFormat: 'pcm24',
    });
    const name = `${CHECK_STEMS[s]}.wav`;
    const handle = await dir.getFileHandle(name, { create: true });
    const writable = await handle.createWritable();
    // `bytes` is a fresh Uint8Array over its own buffer, never shared memory.
    await writable.write(bytes as Uint8Array<ArrayBuffer>);
    await writable.close();
    written.push({ stem: CHECK_STEMS[s]!, file: await handle.getFile() });
  }
  return written;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

interface StepResult {
  readonly ok: boolean;
  readonly line: string;
}

/**
 * Half speed, three semitones up: the stretcher is a WASM module instantiated
 * inside the audio worklet, which is exactly the part a phone could refuse.
 * At 0.5x the playhead must advance half a second per second of wall clock.
 */
async function checkTempo(player: DiskStemPlayer): Promise<StepResult> {
  for (let i = 0; i < 30 && player.stretchStatus === 'loading'; i++) await wait(100);
  if (player.stretchStatus !== 'ready') {
    return { ok: false, line: `Tempo and key: the stretcher did not start (${player.stretchStatus})` };
  }
  player.seek(0);
  player.setStretch({ rate: 0.5, semitones: 3 });
  await player.play();
  await wait(400);
  const from = player.position;
  await wait(1_600);
  const rate = (player.position - from) / 1.6;
  player.pause();
  player.setStretch({ rate: 1, semitones: 0 });
  const ok = Math.abs(rate - 0.5) < 0.1;
  return { ok, line: `Tempo and key: at 50 % and +3 semitones the playhead ran at ${rate.toFixed(2)} s per second (expected 0.50)` };
}

/**
 * One bar of clicks before playback, written into the ring ahead of the song:
 * over a synthetic 120 BPM grid the playhead must hold for 2 s, then move.
 */
async function checkCountIn(player: DiskStemPlayer): Promise<StepResult> {
  const beats = Array.from({ length: CHECK_SECONDS * 2 }, (_, i) => i * 0.5);
  player.setClick({ beats, downbeats: beats.filter((_, i) => i % 4 === 0) }, 0);
  player.setCountIn(true, 0.3);
  player.seek(1);
  await player.play();
  await wait(1_000);
  const held = player.position;
  const counting = player.countingIn;
  await wait(1_600);
  const after = player.position;
  player.pause();
  player.setCountIn(false, 0);
  player.setClick(null, 0);
  const ok = counting && Math.abs(held - 1) < 0.1 && after > 1.2;
  return {
    ok,
    line: `Count-in: the playhead ${Math.abs(held - 1) < 0.1 ? 'held at the start' : `moved to ${held.toFixed(2)} s`} through one bar, then reached ${after.toFixed(2)} s`,
  };
}

/**
 * Runs the check. Call it from a click handler: iOS will not start audio
 * otherwise, and the result says so rather than reporting a broken mixer.
 */
export async function checkSyncedMixer(): Promise<MixerCheckResult> {
  const lines: string[] = [];
  lines.push(`Cross-origin isolation: ${globalThis.crossOriginIsolated === true ? 'yes' : 'no'}`);
  lines.push(`Shared memory: ${typeof SharedArrayBuffer === 'function' ? 'yes' : 'no'}`);
  lines.push(`AudioWorklet: ${typeof AudioWorkletNode === 'function' ? 'yes' : 'no'}`);

  if (!diskMixerSupported()) {
    lines.push('');
    lines.push(blockerCopy('no-shared-memory'));
    return { ok: false, lines, needsGesture: false };
  }

  if (typeof navigator.storage?.getDirectory !== 'function') {
    lines.push('Private storage (OPFS): not offered by this browser');
    return { ok: false, lines, needsGesture: false };
  }

  let root: FileSystemDirectoryHandle;
  try {
    root = await navigator.storage.getDirectory();
  } catch (error) {
    // Safari Private Browsing refuses this with an opaque UnknownError.
    lines.push(`Private storage (OPFS): refused (${error instanceof Error ? error.name : 'unknown'})`);
    lines.push('');
    lines.push('Private Browsing blocks the storage this needs. A normal tab will work.');
    return { ok: false, lines, needsGesture: false };
  }
  lines.push('Private storage (OPFS): yes');

  const frames = CHECK_SECONDS * MODEL_SAMPLE_RATE;
  let player: DiskStemPlayer | null = null;
  try {
    const dir = await root.getDirectoryHandle(CHECK_DIRECTORY, { create: true });
    const sources = await writeStems(dir, frames);
    lines.push(`Wrote ${sources.length} test stems of ${CHECK_SECONDS} s to storage`);

    try {
      player = await DiskStemPlayer.create(sources);
    } catch (error) {
      if (error instanceof DiskMixerUnavailable) {
        lines.push('');
        lines.push(blockerCopy(error.reason));
        return { ok: false, lines, needsGesture: false };
      }
      throw error;
    }

    lines.push(`Audio runs at ${player.context.sampleRate} Hz, stems are ${player.sampleRate} Hz`);

    await player.play();
    if (player.context.state !== 'running') {
      lines.push('');
      lines.push('This device did not let audio start from this tap, so playback could not be measured.');
      lines.push('Everything the mixer needs is present; only the browser\u2019s autoplay rule stopped it here.');
      return { ok: false, lines, needsGesture: true };
    }

    await wait(1_200);
    const played = player.position;
    const underrunWhilePlaying = player.underrunFrames;

    player.seek(player.duration - 0.3);
    await wait(800);
    const reachedEnd = player.ended;
    const underrunAtEnd = player.underrunFrames;
    player.pause();

    lines.push(`Played ${sources.length} stems together for ${played.toFixed(2)} s on one clock`);
    lines.push(`Seeked to the last 0.3 s and ${reachedEnd ? 'reached the end' : 'did NOT reach the end'}`);
    const droppedPlain = underrunWhilePlaying + underrunAtEnd;

    const tempo = await checkTempo(player);
    lines.push(tempo.line);
    const countIn = await checkCountIn(player);
    lines.push(countIn.line);

    const dropped = player.underrunFrames;
    lines.push(dropped === 0 ? 'Dropouts: none' : `Dropouts: ${dropped} frames could not be read in time`);

    // Half the wall-clock wait is a generous floor: anything less means the
    // clock is not advancing, whatever the device's scheduling.
    const mixerOk = played > 0.6 && reachedEnd && droppedPlain === 0;
    const ok = mixerOk && tempo.ok && countIn.ok && dropped === 0;
    lines.push('');
    lines.push(
      mixerOk
        ? 'The synced mixer works on this device: all stems play together, straight from storage.'
        : 'The synced mixer did not behave correctly on this device. Stems will play one at a time instead.',
    );
    if (mixerOk && !(tempo.ok && countIn.ok)) {
      lines.push('Some practice tools did not behave as expected here; the lines above say which.');
    }
    return { ok, lines, needsGesture: false };
  } catch (error) {
    lines.push('');
    lines.push(`Check failed: ${error instanceof Error ? error.message : String(error)}`);
    return { ok: false, lines, needsGesture: false };
  } finally {
    await player?.close().catch(() => {
      /* already closing down */
    });
    // Leaves nothing behind, even when the check failed partway.
    await root.removeEntry(CHECK_DIRECTORY, { recursive: true }).catch(() => {
      /* nothing written, or already gone */
    });
  }
}
