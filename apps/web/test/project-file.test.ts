import { describe, expect, it } from 'vitest';
import { PROJECT_FILE_HINT, buildProjectFile, projectFilename } from '../src/audio/project-file.ts';

const RATE = 44_100;
const stem = (over: Partial<Parameters<typeof buildProjectFile>[0][number]> = {}) => ({
  stem: 'drums' as const,
  filename: 'song - drums (24-bit).wav',
  frames: RATE,
  sampleRate: RATE,
  ...over,
});

async function textOf(file: { blob: Blob }): Promise<string> {
  return file.blob.text();
}

describe('buildProjectFile', () => {
  it('references the file name it is given, character for character', async () => {
    // The whole mechanism: the project finds the stems by name, so a name this module
    // re-derived instead of being handed would be a project full of offline items.
    const odd = "Pete's Jam (live) - guitar (24-bit).wav";
    const file = buildProjectFile([stem({ stem: 'guitar', filename: odd })], "Pete's Jam (live)")!;
    const text = await textOf(file);
    expect(text).toContain(odd);
    expect(file.filename).toBe("Pete's Jam (live).rpp");
    expect(file.tracks).toBe(1);
  });

  it('writes the stems’ own rate, not a model constant', async () => {
    const text = await textOf(buildProjectFile([stem({ sampleRate: 48_000 })], 'song')!);
    expect(text).toContain('SAMPLERATE 48000 0 0');
  });

  it('rounds a fractional rate rather than writing a non-integer', async () => {
    const text = await textOf(buildProjectFile([stem({ sampleRate: 44_099.7 })], 'song')!);
    expect(text).toContain('SAMPLERATE 44100 0 0');
  });

  it('carries fader, mute and solo so the project opens like the mix on screen', async () => {
    const text = await textOf(
      buildProjectFile(
        [
          stem({ stem: 'drums', filename: 'a.wav', state: { gain: 0.5, muted: false, soloed: true } }),
          stem({ stem: 'bass', filename: 'b.wav', state: { gain: 1, muted: true, soloed: false } }),
        ],
        'song',
      )!,
    );
    expect(text).toMatch(/VOLPAN 0\.5 0 -1 -1 1\n\s+MUTESOLO 0 1 0/);
    expect(text).toMatch(/VOLPAN 1 0 -1 -1 1\n\s+MUTESOLO 1 0 0/);
  });

  it('defaults to unity and unmuted when no state is given', async () => {
    const text = await textOf(buildProjectFile([stem()], 'song')!);
    expect(text).toContain('VOLPAN 1 0 -1 -1 1');
    expect(text).toContain('MUTESOLO 0 0 0');
  });

  it('keeps the given order, so lanes match the rows on screen', async () => {
    const text = await textOf(
      buildProjectFile(
        [stem({ stem: 'vocals', filename: 'v.wav' }), stem({ stem: 'drums', filename: 'd.wav' })],
        'song',
      )!,
    );
    expect(text.indexOf('NAME vocals')).toBeLessThan(text.indexOf('NAME drums'));
  });

  it('returns null rather than an empty project', () => {
    expect(buildProjectFile([], 'song')).toBeNull();
    expect(buildProjectFile([stem({ frames: 0 })], 'song')).toBeNull();
  });

  // A stem whose header could not be read must not take the whole save down with it.
  it('skips a stem with an unusable rate and keeps the rest', async () => {
    const file = buildProjectFile(
      [
        stem({ stem: 'drums', filename: 'd.wav', sampleRate: 0 }),
        stem({ stem: 'bass', filename: 'b.wav', sampleRate: Number.NaN }),
        stem({ stem: 'vocals', filename: 'v.wav' }),
      ],
      'song',
    )!;
    expect(file.tracks).toBe(1);
    const text = await textOf(file);
    expect(text).toContain('NAME vocals');
    expect(text).not.toContain('d.wav');
    // and the rate comes from the first stem that survived, not the broken one
    expect(text).toContain(`SAMPLERATE ${RATE} 0 0`);
  });

  it('uses a share-sheet-friendly type', () => {
    expect(buildProjectFile([stem()], 'song')!.blob.type).toBe('text/plain');
  });

  it('names the project after the song', () => {
    expect(projectFilename('My Song')).toBe('My Song.rpp');
  });

  it('has a hint that says the one thing that can break it', () => {
    expect(PROJECT_FILE_HINT).toMatch(/same folder/i);
  });
});
