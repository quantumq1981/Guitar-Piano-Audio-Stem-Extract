/**
 * The writer is checked against an INDEPENDENT parser written here, not against a
 * golden string: a golden string only proves the writer still does what it did, and
 * both halves would agree with each other if the format understanding were wrong.
 * The parser re-derives the chunk tree and the unquoted values from the text, so a
 * mis-nested chunk or a quoting bug fails the test rather than passing it.
 */
import { describe, expect, it } from 'vitest';
import {
  buildReaperProject,
  buildStemProject,
  isAbsoluteProjectPath,
  deterministicGuid,
  quoteReaperPath,
  quoteReaperString,
  reaperColor,
  STEM_LANE_COLORS,
} from '../src/index.ts';

interface Chunk {
  readonly head: string;
  readonly fields: string[];
  readonly children: Chunk[];
}

/**
 * Parses REAPER's chunk format independently of the writer. Throws on any structural
 * problem, so "it parsed" is itself an assertion.
 */
function parseChunks(text: string): Chunk {
  if (!text.endsWith('\n')) throw new Error('project must end with a newline');
  const lines = text.split('\n').slice(0, -1);
  let i = 0;
  const parse = (depth: number): Chunk => {
    const line = lines[i];
    if (line === undefined) throw new Error('unexpected end of file');
    const expectedIndent = '  '.repeat(depth);
    if (!line.startsWith(`${expectedIndent}<`) || line[expectedIndent.length + 1] === ' ') {
      throw new Error(`line ${i + 1} is not a chunk opener at depth ${depth}: ${JSON.stringify(line)}`);
    }
    const chunk: Chunk = { head: line.slice(expectedIndent.length + 1), fields: [], children: [] };
    i++;
    for (;;) {
      const next = lines[i];
      if (next === undefined) throw new Error(`chunk <${chunk.head} was never closed`);
      if (next === `${expectedIndent}>`) {
        i++;
        return chunk;
      }
      const childIndent = '  '.repeat(depth + 1);
      if (!next.startsWith(childIndent)) throw new Error(`line ${i + 1} is under-indented: ${JSON.stringify(next)}`);
      if (next[childIndent.length] === '<') chunk.children.push(parse(depth + 1));
      else if (next[childIndent.length] === '>') throw new Error(`line ${i + 1} closes a chunk that is not open`);
      else {
        chunk.fields.push(next.slice(childIndent.length));
        i++;
      }
    }
  };
  const root = parse(0);
  if (i !== lines.length) throw new Error(`${lines.length - i} line(s) after the root chunk closed`);
  return root;
}

/** Reads back one `TOKEN value` field, undoing REAPER's quoting. */
function field(chunk: Chunk, token: string): string {
  const hit = chunk.fields.find((f) => f === token || f.startsWith(`${token} `));
  if (hit === undefined) throw new Error(`no ${token} in <${chunk.head}; have ${chunk.fields.join(' | ')}`);
  const raw = hit.slice(token.length).trim();
  const q = raw[0];
  if ((q === '"' || q === "'" || q === '`') && raw.length >= 2 && raw.endsWith(q)) return raw.slice(1, -1);
  return raw;
}

const RATE = 44_100;
const BASE = { sampleRate: RATE } as const;

const ONE = [{ name: 'drums', file: 'drums.wav', frames: RATE }] as const;

describe('quoteReaperString', () => {
  it('leaves a safe token bare', () => {
    expect(quoteReaperString('drums')).toBe('drums');
    expect(quoteReaperString('guitar_lead')).toBe('guitar_lead');
    expect(quoteReaperString('take-2.wav')).toBe('take-2.wav');
  });

  it('quotes anything with a space, and an empty string', () => {
    expect(quoteReaperString('my song.wav')).toBe('"my song.wav"');
    expect(quoteReaperString('')).toBe('""');
  });

  // The whole point of the function: there is no escape character in this format.
  it('switches delimiter rather than escaping', () => {
    expect(quoteReaperString('say "hi"')).toBe(`'say "hi"'`);
    expect(quoteReaperString("don't")).toBe(`"don't"`);
    expect(quoteReaperString(`it's a "thing"`)).toBe('`' + `it's a "thing"` + '`');
  });

  it('folds backticks when all three delimiters are present, as REAPER does', () => {
    const out = quoteReaperString('a`b\'c"d');
    expect(out.startsWith('`') && out.endsWith('`')).toBe(true);
    expect(out.slice(1, -1)).toBe(`a'b'c"d`);
    // and the result is still exactly one token's worth of delimiters
    expect(out.slice(1, -1).includes('`')).toBe(false);
  });

  it('flattens newlines and control characters, which would break the line format', () => {
    expect(quoteReaperString('two\nlines')).toBe('"two lines"');
    expect(quoteReaperString('tab\there')).toBe('"tab here"');
    expect(quoteReaperString('  padded  ')).toBe('padded');
  });
});

describe('reaperColor', () => {
  it('packs rgb as REAPER does: custom-colour flag, then BGR', () => {
    expect(reaperColor([255, 0, 0])).toBe(0x0100_00ff);
    expect(reaperColor([0, 255, 0])).toBe(0x0100_ff00);
    expect(reaperColor([0, 0, 255])).toBe(0x01ff_0000);
    expect(reaperColor([1, 2, 3])).toBe(0x0103_0201);
  });

  it('clamps and rounds out-of-range components instead of overflowing the packing', () => {
    expect(reaperColor([300, -5, 128.6])).toBe(0x0181_00ff);
    expect(reaperColor([Number.NaN, 0, 0])).toBe(0x0100_0000);
  });
});

describe('buildReaperProject', () => {
  it('produces a parseable project whose values round-trip', () => {
    const text = buildReaperProject(
      [
        { name: 'drums', file: 'drums.wav', frames: RATE * 2 },
        { name: 'bass', file: 'bass.wav', frames: RATE * 2, gain: 0.5, pan: -0.25, muted: true },
      ],
      { sampleRate: RATE, tempo: 92, timeSignature: [3, 4], createdAt: 1_700_000_000 },
    );
    const root = parseChunks(text);
    expect(root.head).toBe('REAPER_PROJECT 0.1 7.0 1700000000');
    expect(field(root, 'SAMPLERATE')).toBe('44100 0 0');
    expect(field(root, 'TEMPO')).toBe('92 3 4');
    expect(root.children).toHaveLength(2);

    const [drums, bass] = root.children;
    expect(field(drums!, 'NAME')).toBe('drums');
    expect(field(drums!, 'VOLPAN')).toBe('1 0 -1 -1 1');
    expect(field(drums!, 'MUTESOLO')).toBe('0 0 0');
    expect(field(bass!, 'VOLPAN')).toBe('0.5 -0.25 -1 -1 1');
    expect(field(bass!, 'MUTESOLO')).toBe('1 0 0');

    const item = drums!.children[0]!;
    expect(item.head).toBe('ITEM');
    expect(field(item, 'POSITION')).toBe('0');
    expect(field(item, 'LENGTH')).toBe('2');
    const source = item.children[0]!;
    expect(source.head).toBe('SOURCE WAVE');
    expect(field(source, 'FILE')).toBe('drums.wav');
  });

  it('is deterministic, so the same stems give the same bytes', () => {
    expect(buildReaperProject(ONE, BASE)).toBe(buildReaperProject(ONE, BASE));
    // ...and the default timestamp is what makes that true
    expect(parseChunks(buildReaperProject(ONE, BASE)).head.endsWith(' 0')).toBe(true);
  });

  it('writes the length with sub-sample precision', () => {
    const odd = buildReaperProject([{ name: 'a', file: 'a.wav', frames: 123_457 }], BASE);
    const length = Number(field(parseChunks(odd).children[0]!.children[0]!, 'LENGTH'));
    expect(length).toBeCloseTo(123_457 / RATE, 9);
    // the written value must round back to the exact frame count
    expect(Math.round(length * RATE)).toBe(123_457);
  });

  it('writes the rate it is given, never a model constant', () => {
    const at48 = buildReaperProject(ONE, { sampleRate: 48_000 });
    expect(field(parseChunks(at48), 'SAMPLERATE')).toBe('48000 0 0');
    // the same frame count at 48k is a shorter item: proof the rate reaches the length too
    expect(Number(field(parseChunks(at48).children[0]!.children[0]!, 'LENGTH'))).toBeCloseTo(RATE / 48_000, 9);
  });

  it('carries a quoted name and file through the chunk format intact', () => {
    const text = buildReaperProject(
      [{ name: `Pete's "Blues"`, file: `Pete's song - guitar.wav`, frames: 10 }],
      BASE,
    );
    const root = parseChunks(text);
    expect(field(root.children[0]!, 'NAME')).toBe(`Pete's "Blues"`);
    expect(field(root.children[0]!.children[0]!.children[0]!, 'FILE')).toBe(`Pete's song - guitar.wav`);
  });

  it('refuses the cases that would load as a broken project', () => {
    expect(() => buildReaperProject([], BASE)).toThrow(/at least one track/);
    expect(() => buildReaperProject(ONE, { sampleRate: 0 })).toThrow(/sampleRate/);
    expect(() => buildReaperProject(ONE, { sampleRate: 44_100.5 })).toThrow(/sampleRate/);
    expect(() => buildReaperProject([{ ...ONE[0]!, frames: 1.5 }], BASE)).toThrow(/frames/);
    expect(() => buildReaperProject([{ ...ONE[0]!, frames: -1 }], BASE)).toThrow(/frames/);
    expect(() => buildReaperProject([{ ...ONE[0]!, file: '' }], BASE)).toThrow(/non-empty file path/);
    expect(() => buildReaperProject([{ ...ONE[0]!, file: '  ' }], BASE)).toThrow(/non-empty file path/);
    expect(() => buildReaperProject([{ ...ONE[0]!, gain: Number.NaN }], BASE)).toThrow(/finite/);
    expect(() => buildReaperProject([{ ...ONE[0]!, pan: Number.POSITIVE_INFINITY }], BASE)).toThrow(/finite/);
    expect(() => buildReaperProject(ONE, { sampleRate: RATE, timeSignature: [0, 4] })).toThrow(/timeSignature/);
  });

  // An absolute path is the failure mode that looks fine here and loads offline elsewhere.
  it('refuses an absolute path, because a relative one is the whole mechanism', () => {
    for (const bad of ['/stems/drums.wav', '\\stems\\drums.wav', 'C:/stems/drums.wav', 'c:\\stems\\drums.wav']) {
      expect(isAbsoluteProjectPath(bad)).toBe(true);
      expect(() => buildReaperProject([{ ...ONE[0]!, file: bad }], BASE)).toThrow(/relative to the project folder/);
    }
    for (const ok of ['drums.wav', './drums.wav', 'stems/drums.wav', 'my song - drums.wav']) {
      expect(isAbsoluteProjectPath(ok)).toBe(false);
      expect(() => buildReaperProject([{ ...ONE[0]!, file: ok }], BASE)).not.toThrow();
    }
  });

  it('refuses a newline in a path but sanitises one in a name', () => {
    expect(() => buildReaperProject([{ ...ONE[0]!, file: 'a\nb.wav' }], BASE)).toThrow(/newline/);
    const text = buildReaperProject([{ ...ONE[0]!, name: 'a\nb' }], BASE);
    expect(field(parseChunks(text).children[0]!, 'NAME')).toBe('a b');
  });

  it('clamps a fader beyond REAPER\u2019s range instead of writing it out', () => {
    const loud = buildReaperProject([{ ...ONE[0]!, gain: 99 }], BASE);
    expect(field(parseChunks(loud).children[0]!, 'VOLPAN').split(' ')[0]).toBe('4');
    const quiet = buildReaperProject([{ ...ONE[0]!, gain: -3 }], BASE);
    expect(field(parseChunks(quiet).children[0]!, 'VOLPAN').split(' ')[0]).toBe('0');
    const hard = buildReaperProject([{ ...ONE[0]!, pan: -9 }], BASE);
    expect(field(parseChunks(hard).children[0]!, 'VOLPAN').split(' ')[1]).toBe('-1');
  });

  // Without these, REAPER applies its own preference default (commonly 10 ms) to every
  // item, so six faded stems would no longer sum to the mixture.
  it('states zero-length fades so the audio is untouched', () => {
    const item = parseChunks(buildReaperProject(ONE, BASE)).children[0]!.children[0]!;
    expect(field(item, 'FADEIN').split(' ')[1]).toBe('0');
    expect(field(item, 'FADEOUT').split(' ')[1]).toBe('0');
    expect(field(item, 'SOFFS')).toBe('0');
  });

  it('gives every track and item a GUID, distinct within the project and stable across runs', () => {
    const text = buildReaperProject(
      [
        { name: 'drums', file: 'd.wav', frames: 10 },
        { name: 'bass', file: 'b.wav', frames: 10 },
      ],
      BASE,
    );
    const root = parseChunks(text);
    const guidShape = /^\{[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}\}$/;
    const ids = new Set<string>();
    for (const track of root.children) {
      const onOpener = track.head.slice('TRACK '.length);
      expect(onOpener).toMatch(guidShape);
      // the opener and TRACKID must agree, or REAPER sees two different tracks
      expect(field(track, 'TRACKID')).toBe(onOpener);
      const item = track.children[0]!;
      expect(field(item, 'IGUID')).toMatch(guidShape);
      expect(field(item, 'GUID')).toBe(field(item, 'IGUID'));
      ids.add(onOpener).add(field(item, 'IGUID'));
    }
    expect(ids.size).toBe(4); // two tracks, two items, no collisions
    expect(buildReaperProject([{ name: 'drums', file: 'd.wav', frames: 10 }, { name: 'bass', file: 'b.wav', frames: 10 }], BASE)).toBe(text);
  });

  it('derives GUIDs from content, so two different tracks never share one', () => {
    expect(deterministicGuid('a')).not.toBe(deterministicGuid('b'));
    expect(deterministicGuid('a')).toBe(deterministicGuid('a'));
    // identical names in different lanes still differ, because the index is in the seed
    const twins = parseChunks(buildReaperProject(
      [{ name: 'gtr', file: 'a.wav', frames: 1 }, { name: 'gtr', file: 'b.wav', frames: 1 }],
      BASE,
    ));
    expect(twins.children[0]!.head).not.toBe(twins.children[1]!.head);
  });

  it('omits PEAKCOL when no colour is given', () => {
    expect(buildReaperProject(ONE, BASE)).not.toContain('PEAKCOL');
    const coloured = buildReaperProject([{ ...ONE[0]!, color: [10, 20, 30] }], BASE);
    expect(field(parseChunks(coloured).children[0]!, 'PEAKCOL')).toBe(String(reaperColor([10, 20, 30])));
  });
});

describe('buildStemProject', () => {
  const entries = [
    { stem: 'drums', file: 'song - drums.wav', frames: RATE },
    { stem: 'bass', file: 'song - bass.wav', frames: RATE, gain: 0.25, soloed: true },
    { stem: 'piano', file: 'song - piano.wav', frames: 0 },
  ];

  it('makes one coloured lane per stem that has audio', () => {
    const root = parseChunks(buildStemProject(entries, BASE));
    expect(root.children).toHaveLength(2); // the empty piano is dropped
    expect(root.children.map((c) => field(c, 'NAME'))).toEqual(['drums', 'bass']);
    expect(field(root.children[0]!, 'PEAKCOL')).toBe(String(reaperColor(STEM_LANE_COLORS.drums!)));
    expect(field(root.children[1]!, 'MUTESOLO')).toBe('0 1 0');
    expect(field(root.children[1]!, 'VOLPAN').split(' ')[0]).toBe('0.25');
  });

  it('preserves the order it is handed, so lanes match the on-screen order', () => {
    const reversed = [...entries].reverse().filter((e) => e.frames > 0);
    expect(parseChunks(buildStemProject(reversed, BASE)).children.map((c) => field(c, 'NAME')))
      .toEqual(['bass', 'drums']);
  });

  it('refuses to write a project when nothing has audio', () => {
    expect(() => buildStemProject([{ stem: 'drums', file: 'd.wav', frames: 0 }], BASE)).toThrow(/no stem has any audio/i);
    expect(() => buildStemProject([], BASE)).toThrow(/no stem has any audio/i);
  });

  it('gives an unknown stem a lane without a colour rather than failing', () => {
    const root = parseChunks(buildStemProject([{ stem: 'theremin', file: 't.wav', frames: 10 }], BASE));
    expect(field(root.children[0]!, 'NAME')).toBe('theremin');
    expect(root.children[0]!.fields.some((f) => f.startsWith('PEAKCOL'))).toBe(false);
  });
});

/**
 * Codex review of PR #35, packages/core/src/project/reaper.ts:165. A FILE line is
 * resolved by REAPER byte for byte, so anything that rewrites the name gives a project
 * whose items are all offline — the one failure this feature exists to avoid.
 */
describe('file paths are quoted verbatim', () => {
  const projectFor = (file: string) => buildStemProject([{ stem: 'drums', file, frames: 441_000 }], { sampleRate: 44_100 });

  it('keeps consecutive spaces, which the export really can produce', () => {
    // `stemFilename` is `${base} - ${stem}.wav`, and a song called "My  Song" saves a
    // WAV with both spaces. Collapsing them here points the project at a file that
    // does not exist.
    const name = 'My  Song - drums (24-bit).wav';
    expect(projectFor(name)).toContain(`"${name}"`);
  });

  it('keeps leading and trailing spaces, and tabs', () => {
    expect(projectFor(' leading.wav')).toContain('" leading.wav"');
    expect(projectFor('trailing .wav')).toContain('"trailing .wav"');
    expect(projectFor('tab\there.wav')).toContain('"tab\there.wav"');
  });

  it('still picks a delimiter the name does not contain', () => {
    expect(projectFor('say "hi".wav')).toContain(`'say "hi".wav'`);
    expect(projectFor(`it's "x".wav`)).toContain('`it\'s "x".wav`');
  });

  it('refuses a name it cannot represent rather than quietly rewriting it', () => {
    // All three delimiters present: the old fallback swapped backticks for apostrophes,
    // which is fine for a display name and silently wrong for a path.
    expect(() => projectFor('a"b\'c`d.wav')).toThrow(/cannot be written/);
  });

  it('leaves display text alone — collapsing is right for a name nobody resolves', () => {
    // A track NAME is never resolved, so tidying it is safe and REAPER does the same.
    expect(quoteReaperString('My  Song')).toBe('"My Song"');
    expect(quoteReaperString('a"b\'c`d')).toBe('`a"b\'c\'d`');
    // The path form of the same value keeps every character, or refuses.
    expect(quoteReaperPath('My  Song')).toBe('"My  Song"');
  });
});
