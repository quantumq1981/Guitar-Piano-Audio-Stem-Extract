import type { KeyAnalysis, SongKey, StretchSettings } from '@stemsplit/core';
import {
  ALL_KEYS,
  keyId,
  keyLabel,
  keyReadout,
  parseKeyId,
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
import type { SongKeyControl } from '../audio/use-song-key.ts';

/**
 * Tempo and key for the synced mixer. Speed is a slider (practice runs at 75%,
 * not at 73%); key is a stepper, because a semitone is a deliberate choice.
 * Drums keep their pitch whatever the key: transposing a drum does not change
 * its key, it changes the drum.
 */
export function PracticeControls({ value, status, onChange, songKey }: {
  value: StretchSettings;
  status: 'loading' | 'ready' | 'failed';
  onChange: (next: StretchSettings) => void;
  /** The song's key (estimated, or the person's choice); omitted where there is none to show. */
  songKey?: SongKeyControl;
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
      {songKey && <KeyLine control={songKey} semitones={value.semitones} />}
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

/**
 * "Song in A minor · you hear C minor", with a picker for when the estimate is
 * wrong. An uncertain estimate names its runner-up ("A minor or C major"), since
 * relative keys share every note and are the usual confusion.
 */
function KeyLine({ control, semitones }: { control: SongKeyControl; semitones: number }) {
  const { state, override, setOverride } = control;
  if (state.kind === 'idle') return null;
  if (state.kind === 'finding') {
    return (
      <div className="practice__key">
        <span className="practice__note" aria-live="polite">Finding the song’s key…</span>
      </div>
    );
  }
  const estimate: KeyAnalysis | null = state.kind === 'ready' ? state.analysis : null;
  const readout = keyReadout(estimate, override, semitones);
  const likely: SongKey[] = estimate ? estimate.ranked.slice(0, 3).map((k) => ({ tonic: k.tonic, mode: k.mode })) : [];
  return (
    <div className="practice__key">
      <span className="practice__note" aria-live="polite">
        {readout ? (
          <>
            Song in <strong>{keyLabel(readout.song)}</strong>
            {readout.alternative && <> or {keyLabel(readout.alternative)}</>}
            {semitones !== 0 && (
              <>
                {' · you hear '}
                <strong>{keyLabel(readout.heard)}</strong>
              </>
            )}
          </>
        ) : state.kind === 'failed' ? (
          `Could not find the key: ${state.message}`
        ) : (
          'No key to find in these stems.'
        )}
      </span>
      <select
        aria-label="Song key"
        value={override ? keyId(override) : 'auto'}
        onChange={(e) => setOverride(e.target.value === 'auto' ? null : parseKeyId(e.target.value))}
      >
        <option value="auto">{estimate ? `Detected (${keyLabel(estimate.key)})` : 'Set the key…'}</option>
        {likely.length > 0 && (
          <optgroup label="Most likely">
            {likely.map((k) => (
              <option key={`l${keyId(k)}`} value={keyId(k)}>
                {keyLabel(k)}
              </option>
            ))}
          </optgroup>
        )}
        <optgroup label="All keys">
          {ALL_KEYS.map((k) => (
            <option key={keyId(k)} value={keyId(k)}>
              {keyLabel(k)}
            </option>
          ))}
        </optgroup>
      </select>
    </div>
  );
}
