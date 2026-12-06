/**
 * Input limits and user-facing error copy for the enhancement screen. Pure, so the
 * wording and the thresholds are tested headlessly.
 */

/** Longest recording accepted. Memory, not DSP, is the limit: see `enhanceMemoryBytes`. */
export const MAX_ENHANCE_SECONDS = 20 * 60;
/** Largest file read into memory before decoding (a 20-minute 96 kHz 24-bit WAV is ~690 MB). */
export const MAX_ENHANCE_FILE_BYTES = 768 * 1024 * 1024;
/** Longest microphone take before recording stops on its own. */
export const MAX_RECORDING_SECONDS = 15 * 60;

/**
 * Peak memory estimate, bytes, for one recording: the original in the worker, an
 * AudioBuffer of it, the render's working copy plus its limiter gain track, the
 * rendered result in the worker and its AudioBuffer. Float32 throughout.
 */
export function enhanceMemoryBytes(frames: number, channels: number): number {
  return frames * 4 * (channels * 5 + 1);
}

/** Null when acceptable, else a sentence for the user. */
export function sourceLimitProblem(args: { readonly bytes?: number; readonly durationSec?: number | null; readonly deviceMemoryGiB?: number | null }): string | null {
  if (args.bytes !== undefined && args.bytes === 0) return 'That file is empty.';
  if (args.bytes !== undefined && args.bytes > MAX_ENHANCE_FILE_BYTES) {
    return `That file is ${Math.round(args.bytes / 1048576)} MB; the limit here is ${MAX_ENHANCE_FILE_BYTES / 1048576} MB. Trim it or export it as MP3/M4A first.`;
  }
  const d = args.durationSec;
  if (d !== undefined && d !== null) {
    if (!Number.isFinite(d) || d <= 0) return 'The file has no audio in it.';
    if (d > MAX_ENHANCE_SECONDS) return `That recording is ${Math.round(d / 60)} minutes long; the limit is ${MAX_ENHANCE_SECONDS / 60} minutes.`;
    // A phone reporting ≤ 2 GiB gets a lower ceiling: 10 minutes of stereo 48 kHz is ~1.1 GB of buffers.
    const mem = args.deviceMemoryGiB ?? null;
    if (mem !== null && mem <= 2 && d > 8 * 60) return 'This device has little memory; recordings over 8 minutes may crash the page. Trim it first.';
  }
  return null;
}

/** Microphone failure (a DOMException name) → what the user can do about it. */
export function micErrorMessage(name: string): string {
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'Microphone access was refused. Allow it in the browser’s site settings (the icon left of the address), then try again.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'No microphone was found. Connect one, or import a file instead.';
    case 'NotReadableError':
    case 'AbortError':
      return 'The microphone is busy or failed to start. Close other apps using it and try again.';
    case 'unsupported':
      return 'This browser cannot record audio here. Import a file instead, or open the page over HTTPS in a current browser.';
    default:
      return 'Recording could not start. Import a file instead, or try another browser.';
  }
}
