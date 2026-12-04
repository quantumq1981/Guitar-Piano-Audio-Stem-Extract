import { describe, expect, it } from 'vitest';
import { EXPORT_LEVEL_OPTIONS, exportLevelById, exportLevelResult } from '../src/ui/flow.ts';

describe('EXPORT_LEVEL_OPTIONS', () => {
  it('offers "leave the levels alone" first, because that is what the app has always done', () => {
    const first = EXPORT_LEVEL_OPTIONS[0]!;
    expect(first.id).toBe('as-is');
    expect(first.targetLufs).toBeNull();
    expect(first.applyCeiling).toBe(false);
  });

  it('is the only option that can hand back a clipped file', () => {
    for (const o of EXPORT_LEVEL_OPTIONS.slice(1)) expect(o.applyCeiling).toBe(true);
  });

  it('has unique ids and says something about every option', () => {
    const ids = EXPORT_LEVEL_OPTIONS.map((o) => o.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const o of EXPORT_LEVEL_OPTIONS) {
      expect(o.label.length).toBeGreaterThan(3);
      expect(o.detail.length).toBeGreaterThan(10);
      if (o.targetLufs !== null) expect(o.targetLufs).toBeLessThan(0);
    }
  });

  it('falls back to leaving the levels alone for an id it does not know', () => {
    // A stored preference from an older build must not silently start altering audio.
    expect(exportLevelById('nonsense').id).toBe('as-is');
    expect(exportLevelById('streaming').targetLufs).toBe(-14);
  });
});

describe('exportLevelResult', () => {
  it('says plainly when nothing needed changing', () => {
    const text = exportLevelResult({ limitedBy: 'none', achievedLufs: -16.2, achievedDbtp: -3.4, shortfallLu: 0, targetLufs: null });
    expect(text).toContain('-16.2 LUFS');
    expect(text).toContain('Nothing needed changing');
  });

  it('reports the level it reached', () => {
    const text = exportLevelResult({ limitedBy: 'target', achievedLufs: -14, achievedDbtp: -1, shortfallLu: 0, targetLufs: -14 });
    expect(text).toContain('-14.0 LUFS');
    expect(text).toContain('-1.0 dB true peak');
  });

  it('explains a shortfall with the number and the reason, and names what would fix it', () => {
    const text = exportLevelResult({ limitedBy: 'ceiling', achievedLufs: -20.5, achievedDbtp: -1, shortfallLu: 6.5, targetLufs: -14 });
    expect(text).toContain('6.5 LU under');
    expect(text).toContain('-14 LUFS');
    // The honest part: say that going louder needs a limiter rather than quietly
    // missing the target.
    expect(text).toContain('limiter');
  });

  it('describes a plain turn-down with no target as what it is', () => {
    const text = exportLevelResult({ limitedBy: 'ceiling', achievedLufs: -9, achievedDbtp: -1, shortfallLu: 0, targetLufs: null });
    expect(text).toContain('-9.0 LUFS');
    expect(text).toContain('instead of clipping');
    expect(text).not.toContain('limiter');
  });

  it('never formats an unmeasurable loudness as a level', () => {
    const turned = exportLevelResult({ limitedBy: 'ceiling', achievedLufs: null, achievedDbtp: -1, shortfallLu: 0, targetLufs: -14 });
    expect(turned).toContain('Too quiet to measure');
    expect(turned).not.toMatch(/null|NaN|-?Infinity/);

    const quiet = exportLevelResult({ limitedBy: 'none', achievedLufs: null, achievedDbtp: Number.NEGATIVE_INFINITY, shortfallLu: 0, targetLufs: -14 });
    expect(quiet).toContain('not enough sound');
    expect(quiet).not.toMatch(/null|NaN|-?Infinity/);
  });

  it('calls a silent peak silence rather than printing -Infinity dB', () => {
    const text = exportLevelResult({ limitedBy: 'none', achievedLufs: -40, achievedDbtp: Number.NEGATIVE_INFINITY, shortfallLu: 0, targetLufs: null });
    expect(text).toContain('silence');
    expect(text).not.toContain('Infinity');
  });
});
