/**
 * REAPER project writer — turns a set of stem files into one `.rpp` the user can
 * double-click to get all six lanes lined up at zero, with their faders, mutes and
 * solos already set.
 *
 * Why this is worth a module: a stem app's output is six files in a folder, and the
 * first thing anyone does with them is drag them into a DAW and spend a minute
 * aligning and labelling. The alignment is free information we already have — every
 * stem starts at frame 0 and runs the same length — so throwing it away and making
 * the user redo it by hand is a waste.
 *
 * The format is plain text, line-oriented, nested chunks:
 *
 *     <REAPER_PROJECT 0.1 "7.0" 0
 *       SAMPLERATE 44100 0 0
 *       <TRACK
 *         NAME drums
 *         <ITEM
 *           LENGTH 180.5
 *           <SOURCE WAVE
 *             FILE "drums.wav"
 *           >
 *         >
 *       >
 *     >
 *
 * REAPER fills in defaults for fields a project omits and generates its own GUIDs,
 * so this writer emits the minimum that carries real information. Fewer fields is
 * also fewer ways to be subtly wrong about a format we cannot run here.
 *
 * Three things would produce a file that loads but is wrong, so each is handled
 * explicitly rather than left to the caller:
 *
 * - **Quoting.** REAPER has no backslash escape. A string is wrapped in whichever of
 *   `"`, `'` or a backtick it does not itself contain. A naive writer breaks on the
 *   first song title with an apostrophe in it. Display text and file paths then part
 *   ways: `quoteReaperString` tidies a name nobody resolves (whitespace collapsed,
 *   backticks folded to apostrophes when all three delimiters are present, which is
 *   what REAPER itself does), while `quoteReaperPath` preserves a `FILE` path
 *   character for character and refuses what it cannot represent — REAPER resolves
 *   that path byte for byte, so tidying it gives an item that is silently offline.
 * - **Sample rate.** `SAMPLERATE` must be the rate the stem files are actually at,
 *   never an AudioContext's rate and never `MODEL_SAMPLE_RATE` — the same trap that
 *   detuned exported stems by 8.8% (see `stemToWavBlob`). It is required, not
 *   defaulted, so a caller cannot forget it.
 * - **Path.** A relative `FILE` resolves against the folder holding the `.rpp`,
 *   which is the whole reason this works with no absolute paths. An absolute path
 *   would load as an offline item on anyone else's machine, so one is refused here
 *   rather than written out. Track names, by contrast, are cosmetic and are
 *   sanitised rather than rejected: failing an export over a song title would be
 *   the worse behaviour.
 *
 * Mute, solo and fader are written as REAPER's own `MUTESOLO`/`VOLPAN` rather than
 * folded into gains, so a mix the user soloed down to the guitar arrives as a
 * project they can un-solo, not as five silent tracks.
 *
 * Two fields are written explicitly that a minimal writer would leave out, because
 * their DEFAULTS are wrong for stems:
 *
 * - `FADEIN`/`FADEOUT` with length 0. REAPER's default fade for a new item comes from
 *   the user's preferences and is typically 10 ms. Left unsaid, every one of six stems
 *   would open with a fade at each end, so the stems would no longer sum to the
 *   mixture — a quiet, measurable wrongness of exactly the kind this codebase
 *   otherwise guards against. Zero-length fades are stated so the audio is untouched.
 * - A track GUID, on the `<TRACK` line and as `TRACKID`, plus `IGUID`/`GUID` on the
 *   item. Every project REAPER itself writes has them; they are derived here from the
 *   track's own content so the output stays byte-identical run to run.
 *
 * Verified against real `.rpp` files rather than prose: there is no published spec —
 * "the documentation is pretty much the .rpp files themselves" — so the field orders
 * above (`VOLPAN vol pan -1 -1 1`, `MUTESOLO mute solo defeat`) and the `PEAKCOL`
 * packing were read off projects REAPER wrote. It has NOT been opened in REAPER from
 * this environment [E]; the structure, quoting and numbers are checked by an
 * independent parser in the tests.
 *
 * Pure and deterministic: no clock, no randomness, no I/O. `createdAt` defaults to 0
 * so the same stems always produce byte-identical output.
 */

/** A linear gain written verbatim into `VOLPAN`. REAPER's own fader range. */
const MAX_GAIN = 4;
const DEFAULT_TEMPO = 120;
const DEFAULT_REAPER_VERSION = '7.0';
const INDENT = '  ';

/**
 * A GUID in REAPER's `{8-4-4-4-12}` form, derived from `seed` so a given project
 * always produces the same bytes.
 *
 * These only have to be distinct within one project, which the seed guarantees by
 * including the track index. FNV-1a is used because core carries no hash and a
 * cryptographic one would be pure ceremony here: nothing depends on these being
 * unguessable.
 */
export function deterministicGuid(seed: string): string {
  const hex: string[] = [];
  // Four independent 32-bit passes, each salted, give the 128 bits the format wants.
  for (let salt = 0; salt < 4; salt++) {
    let h = 0x81_1c_9d_c5 ^ salt;
    for (let i = 0; i < seed.length; i++) {
      h ^= seed.charCodeAt(i) & 0xff;
      h = Math.imul(h, 0x01_00_01_93) >>> 0;
      h ^= seed.charCodeAt(i) >>> 8;
      h = Math.imul(h, 0x01_00_01_93) >>> 0;
    }
    hex.push(h.toString(16).padStart(8, '0').toUpperCase());
  }
  const all = hex.join('');
  return `{${all.slice(0, 8)}-${all.slice(8, 12)}-${all.slice(12, 16)}-${all.slice(16, 20)}-${all.slice(20, 32)}}`;
}

export interface ReaperTrack {
  /** Lane label. Sanitised, never rejected. */
  readonly name: string;
  /** File name RELATIVE to the folder the `.rpp` is saved in. Must not be absolute. */
  readonly file: string;
  /** Length of the audio in frames. 0 is allowed and yields a zero-length item. */
  readonly frames: number;
  /** Linear fader gain. Clamped to 0..4. Default 1. */
  readonly gain?: number;
  /** -1 hard left .. 1 hard right. Clamped. Default 0. */
  readonly pan?: number;
  readonly muted?: boolean;
  readonly soloed?: boolean;
  /** Lane colour as r,g,b each 0..255. Omitted leaves REAPER's default. */
  readonly color?: readonly [number, number, number];
}

export interface ReaperProjectOptions {
  /** The rate the FILES are at. Required on purpose — see the module note. */
  readonly sampleRate: number;
  /** Beats per minute for the grid. Does not affect playback. Default 120. */
  readonly tempo?: number;
  /** Numerator and denominator for the grid. Default 4/4. */
  readonly timeSignature?: readonly [number, number];
  /** Unix seconds recorded in the header. Default 0, which keeps output deterministic. */
  readonly createdAt?: number;
  /** Version string recorded in the header. Cosmetic. */
  readonly reaperVersion?: string;
}

/**
 * REAPER stores a custom track colour as `0x01000000 | (b << 16) | (g << 8) | r`
 * — the high byte flags "this track has a custom colour" and the rest is BGR.
 */
export function reaperColor(rgb: readonly [number, number, number]): number {
  const [r, g, b] = rgb;
  const byte = (v: number): number => {
    if (!Number.isFinite(v)) return 0;
    return Math.min(255, Math.max(0, Math.round(v))) & 0xff;
  };
  return (0x01_00_00_00 | (byte(b) << 16) | (byte(g) << 8) | byte(r)) >>> 0;
}

/**
 * Wraps a string the way REAPER does.
 *
 * There is no escape character in this format, so the only way to carry a quote is
 * to delimit with a different one. The order `"`, `'`, backtick is REAPER's own. A
 * string holding all three cannot be represented, so its backticks become
 * apostrophes — again what REAPER does on save — and it is delimited with backticks.
 *
 * Bare (unquoted) output is used only for strings that are safe as a single token:
 * non-empty, no whitespace, no quote characters, and not starting with a character
 * that would be read as a chunk delimiter.
 */
export function quoteReaperString(value: string): string {
  const flat = sanitiseLine(value);
  const quoted = delimit(flat);
  if (quoted !== null) return quoted;
  // Display text only: REAPER itself rewrites backticks on save, and nothing resolves
  // a track name, so a lossy fallback is better than refusing to write the project.
  return `\`${flat.replace(/`/g, "'")}\``;
}

/**
 * Quotes a file path, preserving every character of it.
 *
 * Unlike a track name, a `FILE` path is RESOLVED: REAPER looks for exactly these bytes
 * next to the project, so the cosmetic tidying `quoteReaperString` does — collapsing
 * runs of whitespace, turning control characters into spaces — would point the item at
 * a file that does not exist. `stemFilename` builds `${base} - ${stem}.wav`, so a song
 * called "My  Song" really does save a WAV with two spaces in it.
 *
 * A name holding all three delimiters cannot be represented at all. Here that throws
 * rather than falling back, because the fallback rewrites the name, and a clear error
 * naming the file beats a project whose items are silently offline.
 */
export function quoteReaperPath(value: string): string {
  const quoted = delimit(value);
  if (quoted === null) {
    throw new RangeError(`This file name cannot be written to a REAPER project: it contains a quote, an apostrophe and a backtick: ${JSON.stringify(value)}`);
  }
  return quoted;
}

/** The delimiter cascade, in REAPER's own order; null when the value holds all three. */
function delimit(value: string): string | null {
  if (value.length > 0 && /^[A-Za-z0-9_.+#@-]+$/.test(value)) return value;
  if (!value.includes('"')) return `"${value}"`;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('`')) return `\`${value}\``;
  return null;
}

/**
 * Removes everything that would break a line-oriented format: newlines, carriage
 * returns, tabs and other control characters all become single spaces, and runs of
 * whitespace collapse.
 */
function sanitiseLine(value: string): string {
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
}

/**
 * Seconds with sub-sample precision and no exponent.
 *
 * Nine decimals is 1 ns, two orders finer than a sample at 44.1 kHz, so the item
 * length can never land on the wrong sample. Trailing zeros are trimmed so exact
 * values read as `180.5` rather than `180.500000000`.
 */
function formatSeconds(frames: number, sampleRate: number): string {
  const secs = frames / sampleRate;
  if (!Number.isFinite(secs)) return '0';
  const fixed = secs.toFixed(9);
  return fixed.includes('.') ? fixed.replace(/0+$/, '').replace(/\.$/, '') : fixed;
}

function clamp(value: number | undefined, lo: number, hi: number, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) throw new RangeError(`Expected a finite number, got ${value}`);
  return Math.min(hi, Math.max(lo, value));
}

/** True for a path that would not resolve against the project's own folder. */
export function isAbsoluteProjectPath(file: string): boolean {
  return file.startsWith('/') || file.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(file);
}

/**
 * Builds the complete text of a `.rpp`.
 *
 * Throws rather than emit a project that would load wrong: no tracks, a bad sample
 * rate, a non-integer frame count, a non-finite gain or pan, an empty path, a path
 * with a newline in it, or an absolute path.
 */
export function buildReaperProject(tracks: readonly ReaperTrack[], opts: ReaperProjectOptions): string {
  if (tracks.length === 0) throw new RangeError('A project needs at least one track');
  const { sampleRate } = opts;
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0) {
    throw new RangeError(`sampleRate must be a positive integer, got ${sampleRate}`);
  }
  const tempo = clamp(opts.tempo, 1, 960, DEFAULT_TEMPO);
  const [sigNum, sigDen] = opts.timeSignature ?? [4, 4];
  if (!Number.isSafeInteger(sigNum) || sigNum < 1 || !Number.isSafeInteger(sigDen) || sigDen < 1) {
    throw new RangeError(`timeSignature must be two positive integers, got ${sigNum}/${sigDen}`);
  }
  const createdAt = Number.isSafeInteger(opts.createdAt) ? opts.createdAt! : 0;

  const lines: string[] = [];
  const open = (depth: number, text: string): void => void lines.push(`${INDENT.repeat(depth)}<${text}`);
  const close = (depth: number): void => void lines.push(`${INDENT.repeat(depth)}>`);
  const field = (depth: number, text: string): void => void lines.push(`${INDENT.repeat(depth)}${text}`);

  open(0, `REAPER_PROJECT 0.1 ${quoteReaperString(opts.reaperVersion ?? DEFAULT_REAPER_VERSION)} ${createdAt}`);
  field(1, 'RIPPLE 0');
  field(1, 'TEMPO ' + `${tempo} ${sigNum} ${sigDen}`);
  field(1, `SAMPLERATE ${sampleRate} 0 0`);

  for (const [index, track] of tracks.entries()) {
    const { file, frames } = track;
    if (typeof file !== 'string' || sanitiseLine(file).length === 0) {
      throw new RangeError('Each track needs a non-empty file path');
    }
    if (/[\r\n]/.test(file)) throw new RangeError(`A file path may not contain a newline: ${JSON.stringify(file)}`);
    if (isAbsoluteProjectPath(file)) {
      throw new RangeError(`A file path must be relative to the project folder, got ${JSON.stringify(file)}`);
    }
    if (!Number.isSafeInteger(frames) || frames < 0) {
      throw new RangeError(`frames must be a non-negative integer, got ${frames}`);
    }
    const gain = clamp(track.gain, 0, MAX_GAIN, 1);
    const pan = clamp(track.pan, -1, 1, 0);

    const trackGuid = deterministicGuid(`track:${index}:${track.name}:${file}`);
    const itemGuid = deterministicGuid(`item:${index}:${track.name}:${file}`);

    open(1, `TRACK ${trackGuid}`);
    field(2, `NAME ${quoteReaperString(track.name)}`);
    field(2, `VOLPAN ${trimNumber(gain)} ${trimNumber(pan)} -1 -1 1`);
    field(2, `MUTESOLO ${track.muted ? 1 : 0} ${track.soloed ? 1 : 0} 0`);
    if (track.color) field(2, `PEAKCOL ${reaperColor(track.color)}`);
    field(2, `TRACKID ${trackGuid}`);
    open(2, 'ITEM');
    field(3, 'POSITION 0');
    field(3, `LENGTH ${formatSeconds(frames, sampleRate)}`);
    field(3, 'LOOP 0');
    // Zero-length fades, stated rather than defaulted: see the module note.
    field(3, 'FADEIN 1 0 0 1 0 0 0');
    field(3, 'FADEOUT 1 0 0 1 0 0 0');
    field(3, `NAME ${quoteReaperString(track.name)}`);
    field(3, 'SOFFS 0');
    field(3, `IGUID ${itemGuid}`);
    field(3, `GUID ${itemGuid}`);
    open(3, 'SOURCE WAVE');
    field(4, `FILE ${quoteReaperPath(file)}`);
    close(3);
    close(2);
    close(1);
  }

  close(0);
  return `${lines.join('\n')}\n`;
}

/** Drops a float's trailing zeros so `1` does not serialise as `1.000000`. */
function trimNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : String(Number(value.toFixed(6)));
}

/**
 * Lane colours by stem, so a six-track project is readable at a glance instead of
 * six identical grey lanes. Chosen for distinguishability at small track heights
 * rather than for beauty; `guitar_lead`/`guitar_rhythm` sit either side of the
 * guitar hue so a split pair still reads as a pair.
 */
export const STEM_LANE_COLORS: Readonly<Record<string, readonly [number, number, number]>> = {
  drums: [214, 109, 54],
  bass: [92, 124, 208],
  other: [128, 128, 136],
  vocals: [206, 84, 128],
  guitar: [86, 166, 102],
  guitar_lead: [120, 196, 118],
  guitar_rhythm: [58, 132, 86],
  piano: [160, 112, 196],
};

/** One stem, as the caller knows it: which file it is in and how the user has it set. */
export interface StemProjectEntry {
  readonly stem: string;
  /** File name relative to the project folder. */
  readonly file: string;
  readonly frames: number;
  readonly gain?: number;
  readonly muted?: boolean;
  readonly soloed?: boolean;
}

/**
 * Maps stems to tracks and builds the project.
 *
 * Kept in core, next to the writer, so the web app passes data and renders a button
 * rather than owning any of the format. Entries with no frames are dropped — a
 * zero-length item is only noise in a DAW — and an entry set is refused if that
 * leaves nothing, so the caller can say "nothing to export" instead of writing a
 * project with no tracks.
 */
export function buildStemProject(
  entries: readonly StemProjectEntry[],
  opts: ReaperProjectOptions,
): string {
  // Optional fields are OMITTED rather than set to undefined: under
  // exactOptionalPropertyTypes an explicit undefined is not an absent key, and the
  // writer's own defaults are what should apply when the caller said nothing.
  const tracks: ReaperTrack[] = entries
    .filter((e) => e.frames > 0)
    .map((e) => {
      const color = STEM_LANE_COLORS[e.stem];
      return {
        name: e.stem,
        file: e.file,
        frames: e.frames,
        ...(e.gain === undefined ? {} : { gain: e.gain }),
        ...(e.muted === undefined ? {} : { muted: e.muted }),
        ...(e.soloed === undefined ? {} : { soloed: e.soloed }),
        ...(color === undefined ? {} : { color }),
      };
    });
  if (tracks.length === 0) throw new RangeError('No stem has any audio to put in a project');
  return buildReaperProject(tracks, opts);
}
