import { STEM_LABELS, isStemName } from '@stemsplit/core';

/**
 * Solo/mute gain resolution — pure, so it is unit-tested headlessly.
 * DAW semantics: if any stem is soloed, only soloed (and not muted) stems play.
 */
export interface StemChannelState {
  readonly muted: boolean;
  readonly soloed: boolean;
  /** Linear fader gain, 0..2. */
  readonly gain: number;
}

export function resolveGains<K extends string>(states: Readonly<Record<K, StemChannelState>>): Record<K, number> {
  const keys = Object.keys(states) as K[];
  const anySolo = keys.some((k) => states[k].soloed);
  const out = {} as Record<K, number>;
  for (const k of keys) {
    const s = states[k];
    const audible = !s.muted && (!anySolo || s.soloed);
    out[k] = audible ? clampGain(s.gain) : 0;
  }
  return out;
}

export function clampGain(g: number): number {
  return Number.isFinite(g) ? Math.min(2, Math.max(0, g)) : 0;
}

/** Equal-power-ish fader law: slider 0..1 → gain, with 0.75 ≈ unity. */
export function sliderToGain(position: number): number {
  const p = Math.min(1, Math.max(0, position));
  return p === 0 ? 0 : Math.pow(p / 0.75, 2);
}

/**
 * One-tap mixes: which stems are heard, set through solo and mute so the faders
 * keep their levels and the person can still adjust each stem afterwards.
 *
 * - `all`: nothing soloed or muted.
 * - `karaoke`: everything but the vocals.
 * - `acapella`: the vocals alone.
 * - `without`: everything but one instrument — the "minus one" a player
 *   practises against (no guitar, no piano, no drums…).
 */
export type MixPreset =
  | { readonly kind: 'all' }
  | { readonly kind: 'karaoke' }
  | { readonly kind: 'acapella' }
  | { readonly kind: 'without'; readonly stem: string };

/** Stems a "without" preset is offered for: a part someone plays. "Everything else" is not one. */
const NOT_A_PART = new Set(['vocals', 'other']);

/** The presets that make sense for these stems, in display order. Vocal presets need a vocals stem. */
export function presetsFor(stems: readonly string[]): MixPreset[] {
  const out: MixPreset[] = [{ kind: 'all' }];
  if (stems.includes('vocals') && stems.length > 1) out.push({ kind: 'karaoke' }, { kind: 'acapella' });
  for (const stem of stems) {
    if (!NOT_A_PART.has(stem) && stems.length > 1) out.push({ kind: 'without', stem });
  }
  return out;
}

/** Stable id, for React keys and tests. */
export function presetId(p: MixPreset): string {
  return p.kind === 'without' ? `without:${p.stem}` : p.kind;
}

/** Applies `preset` to every stem's solo and mute; gains and any other fields are kept. */
export function applyPreset<K extends string, S extends StemChannelState>(states: Readonly<Record<K, S>>, preset: MixPreset): Record<K, S> {
  const out = {} as Record<K, S>;
  for (const k of Object.keys(states) as K[]) {
    const s = states[k];
    let muted = false;
    let soloed = false;
    if (preset.kind === 'karaoke') muted = k === 'vocals';
    else if (preset.kind === 'acapella') soloed = k === 'vocals';
    else if (preset.kind === 'without') muted = k === preset.stem;
    out[k] = { ...s, muted, soloed };
  }
  return out;
}

/** The preset the current solo/mute pattern matches exactly, or null (a mix of the person's own). */
export function activePreset<K extends string>(states: Readonly<Record<K, StemChannelState>>, offered: readonly MixPreset[]): MixPreset | null {
  const keys = Object.keys(states) as K[];
  for (const p of offered) {
    const target = applyPreset(states, p);
    if (keys.every((k) => target[k].muted === states[k].muted && target[k].soloed === states[k].soloed)) return p;
  }
  return null;
}

/** Button text: "All", "Karaoke", "Acapella", "No guitar". */
export function presetLabel(p: MixPreset): string {
  if (p.kind === 'all') return 'All';
  if (p.kind === 'karaoke') return 'Karaoke';
  if (p.kind === 'acapella') return 'Acapella';
  const name = isStemName(p.stem) ? STEM_LABELS[p.stem] : p.stem;
  return `No ${name.toLowerCase()}`;
}
