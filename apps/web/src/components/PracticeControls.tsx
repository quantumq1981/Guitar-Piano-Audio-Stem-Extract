import type { StretchSettings } from '@stemsplit/core';
import {
  STRETCH_RATE_MAX,
  STRETCH_RATE_MIN,
  STRETCH_RATE_STEP,
  STRETCH_SEMITONES_MAX,
  STRETCH_SEMITONES_MIN,
  UNITY_STRETCH,
  normaliseStretch,
  rateLabel,
  semitoneLabel,
} from '@stemsplit/core';

/**
 * Tempo and key for the synced mixer. Speed is a slider (practice runs at 75%,
 * not at 73%); key is a stepper, because a semitone is a deliberate choice.
 * Drums keep their pitch whatever the key: transposing a drum does not change
 * its key, it changes the drum.
 */
export function PracticeControls({ value, status, onChange }: {
  value: StretchSettings;
  status: 'loading' | 'ready' | 'failed';
  onChange: (next: StretchSettings) => void;
}) {
  const set = (patch: Partial<StretchSettings>) => onChange(normaliseStretch({ ...value, ...patch }));
  const changed = value.rate !== 1 || value.semitones !== 0;
  const note = status === 'loading' ? 'Getting tempo control ready…' : value.semitones !== 0 ? 'Drums keep their own pitch.' : '';

  if (status === 'failed') {
    return <p className="practice__note">Tempo and key change could not start on this device. Playback is unaffected.</p>;
  }

  return (
    <div className="practice card" aria-label="Tempo and key">
      <label className="practice__row">
        <span className="practice__label">Speed</span>
        <input
          type="range"
          min={STRETCH_RATE_MIN}
          max={STRETCH_RATE_MAX}
          step={STRETCH_RATE_STEP}
          value={value.rate}
          aria-label="Speed"
          aria-valuetext={rateLabel(value.rate)}
          onChange={(e) => set({ rate: Number(e.target.value) })}
        />
        <span className="practice__value">{rateLabel(value.rate)}</span>
      </label>
      <div className="practice__row">
        <span className="practice__label">Key</span>
        <div className="practice__stepper">
          <button type="button" aria-label="Key down a semitone" disabled={value.semitones <= STRETCH_SEMITONES_MIN} onClick={() => set({ semitones: value.semitones - 1 })}>
            −
          </button>
          <span className="practice__value" aria-live="polite">{semitoneLabel(value.semitones)}</span>
          <button type="button" aria-label="Key up a semitone" disabled={value.semitones >= STRETCH_SEMITONES_MAX} onClick={() => set({ semitones: value.semitones + 1 })}>
            +
          </button>
        </div>
      </div>
      {(note || changed) && (
        <div className="practice__foot">
          <span className="practice__note">{note}</span>
          {changed && (
            <button type="button" className="practice__reset" onClick={() => onChange(UNITY_STRETCH)}>
              Reset
            </button>
          )}
        </div>
      )}
    </div>
  );
}
