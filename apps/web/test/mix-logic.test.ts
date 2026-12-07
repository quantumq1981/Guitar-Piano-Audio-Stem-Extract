import { describe, expect, it } from 'vitest';
import { activePreset, applyPreset, presetId, presetsFor, resolveGains, sliderToGain } from '../src/audio/mix-logic.ts';

const ch = (over: Partial<{ muted: boolean; soloed: boolean; gain: number }> = {}) => ({ muted: false, soloed: false, gain: 1, ...over });

describe('resolveGains', () => {
  it('plays everything when nothing is soloed or muted', () => {
    expect(resolveGains({ a: ch(), b: ch({ gain: 0.5 }) })).toEqual({ a: 1, b: 0.5 });
  });
  it('solo isolates; mute beats solo', () => {
    expect(resolveGains({ a: ch({ soloed: true }), b: ch(), c: ch({ soloed: true, muted: true }) })).toEqual({ a: 1, b: 0, c: 0 });
  });
  it('clamps invalid gains', () => {
    expect(resolveGains({ a: ch({ gain: 9 }), b: ch({ gain: Number.NaN }), c: ch({ gain: -1 }) })).toEqual({ a: 2, b: 0, c: 0 });
  });
});

describe('sliderToGain', () => {
  it('maps 0 → silence, 0.75 → unity, 1 → 16/9 (+5 dB)', () => {
    expect(sliderToGain(0)).toBe(0);
    expect(sliderToGain(0.75)).toBeCloseTo(1, 12);
    expect(sliderToGain(1)).toBeCloseTo(16 / 9, 12);
    expect(sliderToGain(5)).toBeCloseTo(16 / 9, 12);
  });
});

describe('mix presets', () => {
  const six = ['drums', 'bass', 'other', 'vocals', 'guitar', 'piano'];
  const states = () => Object.fromEntries(six.map((s) => [s, { ...ch({ gain: s === 'bass' ? 0.4 : 1 }), slider: 0.5 }]));

  it('offers karaoke/acapella only with vocals, and "without" for every played part', () => {
    expect(presetsFor(six).map(presetId)).toEqual(['all', 'karaoke', 'acapella', 'without:drums', 'without:bass', 'without:guitar', 'without:piano']);
    expect(presetsFor(['drums', 'bass', 'other']).map(presetId)).toEqual(['all', 'without:drums', 'without:bass']);
    expect(presetsFor(['vocals']).map(presetId)).toEqual(['all']);
  });

  it('karaoke silences only the vocals and keeps every fader and extra field', () => {
    const out = applyPreset(states(), { kind: 'karaoke' });
    const gains = resolveGains(out);
    expect(gains.vocals).toBe(0);
    expect(gains.bass).toBe(0.4);
    expect(gains.drums).toBe(1);
    expect(out.bass!.slider).toBe(0.5);
  });

  it('acapella leaves the vocals alone even after an earlier mute', () => {
    const muted = { ...states(), vocals: { ...ch({ muted: true }), slider: 0.5 } };
    const gains = resolveGains(applyPreset(muted, { kind: 'acapella' }));
    expect(Object.entries(gains).filter(([, g]) => g > 0).map(([k]) => k)).toEqual(['vocals']);
  });

  it('"without guitar" is minus one, and "all" clears every solo and mute', () => {
    const minus = resolveGains(applyPreset(states(), { kind: 'without', stem: 'guitar' }));
    expect(minus.guitar).toBe(0);
    expect(Object.values(minus).filter((g) => g === 0)).toHaveLength(1);
    const messy = { ...states(), piano: { ...ch({ soloed: true, muted: true }), slider: 0.5 } };
    expect(Object.values(resolveGains(applyPreset(messy, { kind: 'all' }))).every((g) => g > 0)).toBe(true);
  });

  it('recognises the active preset, and none for a hand-made mix', () => {
    const offered = presetsFor(six);
    expect(presetId(activePreset(states(), offered)!)).toBe('all');
    expect(presetId(activePreset(applyPreset(states(), { kind: 'acapella' }), offered)!)).toBe('acapella');
    const custom = { ...states(), drums: { ...ch({ muted: true }), slider: 0.5 }, bass: { ...ch({ muted: true }), slider: 0.5 } };
    expect(activePreset(custom, offered)).toBeNull();
  });
});
