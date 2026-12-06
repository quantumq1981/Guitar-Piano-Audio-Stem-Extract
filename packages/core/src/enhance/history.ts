/**
 * Undo/redo of the user's settings edits. Pure reducer: the UI keeps one of these
 * and renders `present`. The original recording is never part of it — "reset to
 * original" clears the treatment, it does not touch the source audio.
 */
import type { EnhanceSettings } from './types.ts';

export interface SettingsHistory {
  readonly past: readonly EnhanceSettings[];
  readonly present: EnhanceSettings;
  readonly future: readonly EnhanceSettings[];
}

export const HISTORY_LIMIT = 50;

export function startHistory(present: EnhanceSettings): SettingsHistory {
  return { past: [], present, future: [] };
}

/** Records a new state; an identical state is not an undo step. */
export function pushSettings(h: SettingsHistory, next: EnhanceSettings): SettingsHistory {
  if (JSON.stringify(next) === JSON.stringify(h.present)) return h;
  return { past: [...h.past, h.present].slice(-HISTORY_LIMIT), present: next, future: [] };
}

export function undoSettings(h: SettingsHistory): SettingsHistory {
  const prev = h.past[h.past.length - 1];
  if (!prev) return h;
  return { past: h.past.slice(0, -1), present: prev, future: [h.present, ...h.future] };
}

export function redoSettings(h: SettingsHistory): SettingsHistory {
  const next = h.future[0];
  if (!next) return h;
  return { past: [...h.past, h.present].slice(-HISTORY_LIMIT), present: next, future: h.future.slice(1) };
}
