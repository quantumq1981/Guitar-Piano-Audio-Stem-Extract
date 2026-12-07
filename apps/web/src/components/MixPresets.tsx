import type { MixPreset, StemChannelState } from '../audio/mix-logic.ts';
import { activePreset, applyPreset, presetId, presetLabel, presetsFor } from '../audio/mix-logic.ts';

/**
 * One-tap mixes above the faders: All, Karaoke, Acapella, and "No <part>" for
 * playing along with everything but your own instrument. They set solo and mute
 * only, so every fader keeps its level and the row still reflects any hand-made
 * change (no preset lit up = a mix of your own).
 */
export function MixPresets<S extends StemChannelState>({ stems, channels, onChange }: {
  stems: readonly string[];
  channels: Readonly<Record<string, S>>;
  onChange: (next: Record<string, S>) => void;
}) {
  const offered = presetsFor(stems);
  if (offered.length < 2 || stems.some((s) => !channels[s])) return null;
  const active = activePreset(channels, offered);
  const pick = (p: MixPreset) => onChange(applyPreset(channels, p));
  return (
    <div className="presets" role="group" aria-label="Quick mixes">
      {offered.map((p) => {
        const on = active !== null && presetId(active) === presetId(p);
        return (
          <button key={presetId(p)} type="button" className={on ? 'toggle toggle--on' : 'toggle'} aria-pressed={on} onClick={() => pick(p)}>
            {presetLabel(p)}
          </button>
        );
      })}
    </div>
  );
}
