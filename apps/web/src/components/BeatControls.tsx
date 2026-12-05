import { useEffect, useRef, useState } from 'react';
import type { BeatGrid, LoopSeconds } from '@stemsplit/core';
import { BEAT_MODEL, BEAT_SAMPLE_RATE, beatSummary, loopForBars, loopLabel } from '@stemsplit/core';
import type { BeatGridStore } from '../audio/beat-grid-store.ts';
import { runBeatAnalysis } from '../inference/beat-analysis-protocol.ts';
import { mb } from './ui.tsx';

/** Bars offered for a loop. A phrase is usually 2, 4 or 8 bars; 1 is for a hard lick. */
const LOOP_BARS = [1, 2, 4, 8] as const;

type Analysis =
  | { readonly kind: 'checking' }
  | { readonly kind: 'none' }
  | { readonly kind: 'running'; readonly label: string; readonly fraction: number }
  | { readonly kind: 'failed'; readonly message: string }
  | { readonly kind: 'ready'; readonly grid: BeatGrid };

/**
 * Beat grid, click and bar loops for the synced mixer.
 *
 * The beats are found on request, not automatically: it downloads a 10.5 MB
 * model once, which nobody should pay on a phone without asking for it. The
 * result is kept by `store`: beside stored stems (`beats.json`, found once per
 * song, deleted with them), or with the player for stems held in memory.
 */
export function BeatControls({ files, sampleRate, store, duration, position, loop, onClick, onCountIn, onLoop }: {
  /** The stem WAVs (stored or in memory); their sum is the song. */
  files: readonly Blob[];
  /** The stems' rate: the beat model is fed 44.1 kHz halved, and nothing else. */
  sampleRate: number;
  store: BeatGridStore;
  duration: number;
  position: number;
  loop: LoopSeconds | null;
  /** The grid and click level to play (0 silences it). */
  onClick: (grid: BeatGrid | null, level: number) => void;
  /** Whether playback counts in one bar, and how loud (the click's level). */
  onCountIn: (on: boolean, level: number) => void;
  onLoop: (loop: LoopSeconds | null) => void;
}) {
  const [analysis, setAnalysis] = useState<Analysis>({ kind: 'checking' });
  const [clickOn, setClickOn] = useState(false);
  const [countInOn, setCountInOn] = useState(false);
  const [level, setLevel] = useState(0.5);
  const cancel = useRef<(() => void) | null>(null);

  useEffect(() => {
    let live = true;
    setAnalysis({ kind: 'checking' });
    void store
      .read(duration)
      .catch(() => null)
      .then((grid) => {
        if (live) setAnalysis(grid ? { kind: 'ready', grid } : { kind: 'none' });
      });
    return () => {
      live = false;
      cancel.current?.();
    };
  }, [files, duration, store]);

  const grid = analysis.kind === 'ready' ? analysis.grid : null;
  useEffect(() => onClick(grid, clickOn ? level : 0), [grid, clickOn, level, onClick]);
  useEffect(() => onCountIn(countInOn, level), [countInOn, level, onCountIn]);

  const find = () => {
    const job = runBeatAnalysis(files, (m) => {
      if (m.type === 'session') return;
      if (m.type === 'model-progress') {
        setAnalysis({ kind: 'running', label: `Downloading the beat finder · ${mb(m.loaded)} of ${mb(m.total)}`, fraction: m.loaded / m.total });
      } else {
        setAnalysis({ kind: 'running', label: m.phase === 'reading' ? 'Listening to the song…' : 'Finding the beats…', fraction: m.fraction });
      }
    });
    cancel.current = job.cancel;
    setAnalysis({ kind: 'running', label: 'Starting…', fraction: 0 });
    job.result.then(
      async (found) => {
        cancel.current = null;
        setAnalysis({ kind: 'ready', grid: found });
        // Keeping it is a convenience: if storage refuses, the grid still works for this visit.
        await store.write(found).catch(() => undefined);
      },
      (error: unknown) => {
        cancel.current = null;
        const message = error instanceof Error ? error.message : String(error);
        if (message === 'cancelled') return;
        setAnalysis({ kind: 'failed', message });
      },
    );
  };

  if (analysis.kind === 'checking') return null;

  // Said before anything is downloaded: the beat model only takes 44.1 kHz
  // (core analyseBeats), and stems decoded at a 48 kHz device's rate are not.
  if (analysis.kind !== 'ready' && sampleRate !== 2 * BEAT_SAMPLE_RATE) {
    return (
      <div className="beats card" aria-label="Beat grid">
        <div className="beats__head">
          <span className="practice__label">Beats</span>
        </div>
        <p className="practice__note">
          Finding the beats needs stems at 44.1 kHz; these play at {(sampleRate / 1000).toFixed(1)} kHz, so the click, count-in and bar loops
          are not available for them.
        </p>
      </div>
    );
  }

  if (analysis.kind !== 'ready') {
    return (
      <div className="beats card" aria-label="Beat grid">
        <div className="beats__head">
          <span className="practice__label">Beats</span>
          {analysis.kind === 'running' ? (
            <span className="practice__note">{analysis.label}</span>
          ) : (
            <button type="button" className="button button--secondary" onClick={find}>
              Find the beats
            </button>
          )}
        </div>
        {analysis.kind === 'running' && <progress max={1} value={analysis.fraction} aria-label="Finding the beats" />}
        <p className="practice__note">
          {analysis.kind === 'failed'
            ? `Could not find the beats: ${analysis.message}`
            : `For a click and bar loops. Downloads ${mb(BEAT_MODEL.bytes)} once and runs on this device.`}
        </p>
      </div>
    );
  }

  const g = analysis.grid;
  const canLoop = g.downbeats.length >= 2;
  return (
    <div className="beats card" aria-label="Beat grid">
      <div className="beats__head">
        <span className="practice__label">Beats</span>
        <span className="practice__value">{beatSummary(g)}</span>
      </div>
      {g.beats.length > 0 && (
        <>
          <div className="practice__row beats__check">
            <label className="practice__label">
              <input type="checkbox" checked={clickOn} onChange={(e) => setClickOn(e.target.checked)} /> Click
            </label>
            <input
              type="range"
              min={0.05}
              max={1}
              step={0.05}
              value={level}
              disabled={!clickOn && !countInOn}
              aria-label="Click level"
              onChange={(e) => setLevel(Number(e.target.value))}
            />
          </div>
          <label className="practice__row beats__check">
            <span className="practice__label">
              <input type="checkbox" checked={countInOn} onChange={(e) => setCountInOn(e.target.checked)} /> Count-in
            </span>
            <span className="practice__note">One bar of clicks before playback starts</span>
          </label>
        </>
      )}
      {canLoop && (
        <div className="practice__row">
          <span className="practice__label">Loop</span>
          <div className="beats__loops">
            {LOOP_BARS.map((bars) => (
              <button
                key={bars}
                type="button"
                className="toggle"
                aria-label={`Loop ${bars} bar${bars === 1 ? '' : 's'} from here`}
                onClick={() => onLoop(loopForBars(g, position, bars))}
              >
                {bars}
              </button>
            ))}
          </div>
        </div>
      )}
      {loop && (
        <div className="practice__foot">
          <span className="practice__note" aria-live="polite">{loopLabel(g, loop)}</span>
          <button type="button" className="practice__reset" onClick={() => onLoop(null)}>
            Stop looping
          </button>
        </div>
      )}
    </div>
  );
}
