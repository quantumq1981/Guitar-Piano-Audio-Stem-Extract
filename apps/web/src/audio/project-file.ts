/**
 * Builds the `.rpp` that goes beside the stems, so "save my stems" ends with a
 * project a guitarist can double-click instead of six files to drag in and align.
 *
 * All the format work is core's (`buildStemProject`); this module only knows two
 * things the browser knows and core must not guess:
 *
 * - **The exact file names the stems are saved under.** The project references them
 *   relatively, so a name that differs by one character gives a project whose items
 *   are all offline. The caller passes the same string it puts in the `File`, rather
 *   than this module re-deriving it — two code paths naming the same file is how that
 *   drifts.
 * - **The stems' real sample rate**, read off the audio itself, never the
 *   AudioContext's and never `MODEL_SAMPLE_RATE` (the trap documented on
 *   `stemToWavBlob`).
 *
 * The fader, mute and solo state travels too, so a project opens sounding like the
 * mix the user had on screen.
 */
import type { StemName } from '@stemsplit/core';
import { buildStemProject } from '@stemsplit/core';
import type { StemChannelState } from './mix-logic.ts';

export interface ProjectStem {
  readonly stem: StemName;
  /** The file name this stem is saved as, verbatim. Relative, no folders needed. */
  readonly filename: string;
  readonly frames: number;
  readonly sampleRate: number;
  /** Fader/mute/solo as the user left it. Omitted means unity, unmuted, unsoloed. */
  readonly state?: StemChannelState;
}

export interface ProjectFile {
  readonly blob: Blob;
  readonly filename: string;
  /** How many lanes the project actually has, for the caller's copy. */
  readonly tracks: number;
}

/**
 * Returns the project file, or null when no stem has any audio to put in it.
 *
 * Stems are written in the order given, so the lanes match the on-screen order.
 * The project's working rate is the first audible stem's; stems from one run always
 * share a rate, and REAPER resamples any item that does not match anyway, so this
 * cannot detune anything the way a wrong WAV header would.
 */
export function buildProjectFile(stems: readonly ProjectStem[], songBase: string): ProjectFile | null {
  const audible = stems.filter((s) => s.frames > 0 && Number.isFinite(s.sampleRate) && s.sampleRate > 0);
  if (audible.length === 0) return null;

  const text = buildStemProject(
    audible.map((s) => ({
      stem: s.stem,
      file: s.filename,
      frames: s.frames,
      // Omitted, not undefined: exactOptionalPropertyTypes distinguishes them, and an
      // absent key is what makes core apply its own default.
      ...(s.state === undefined ? {} : { gain: s.state.gain, muted: s.state.muted, soloed: s.state.soloed }),
    })),
    { sampleRate: Math.round(audible[0]!.sampleRate) },
  );

  return {
    // text/plain, not a made-up MIME: an unknown type makes some share sheets refuse the file.
    blob: new Blob([text], { type: 'text/plain' }),
    filename: projectFilename(songBase),
    tracks: audible.length,
  };
}

export function projectFilename(songBase: string): string {
  return `${songBase}.rpp`;
}

/** Plain-language note for the UI: the file only works next to the stems. */
export const PROJECT_FILE_HINT =
  'Keep the project file in the same folder as the stems and do not rename them — it finds them by name.';
