/**
 * Clean up, enhance and master one recording: record or import → analyse → Auto
 * Enhance → A/B → adjust → export WAV. All DSP is core's (`analyzeRecording`,
 * `planTreatment`, `renderEnhancement`), run in `enhance.worker.ts`; this file only
 * holds UI state. The source is never modified or uploaded.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { AnalysisReport, EnhanceSettings, EqBand, Finding, RenderReport, SettingsHistory, StageId, StereoMode, TreatmentPlan } from '@stemsplit/core';
import { ENHANCE_BOUNDS, clampSettings, micErrorMessage, neutralSettings, peakBins, planTreatment, pushSettings, redoSettings, startHistory, undoSettings } from '@stemsplit/core';
import { AbPlayer } from '../audio/ab-player.ts';
import type { Side } from '../audio/ab-player.ts';
import { EnhanceClient } from '../audio/enhance-client.ts';
import { EnhanceInputError, baseName, loadRecording, recordingToWav, toAudioBuffer } from '../audio/enhance-io.ts';
import { downloadBlob } from '../audio/export.ts';
import { MicRecorder } from '../audio/mic-recorder.ts';
import { Icon, Notice, TopBar, Waveform } from './ui.tsx';

const ACCEPT = 'audio/*,.wav,.mp3,.m4a,.aac,.flac,.ogg,.opus,.webm';
const BINS = 200;
const RENDER_DEBOUNCE_MS = 350;

type Phase = { kind: 'empty' } | { kind: 'recording' } | { kind: 'loading'; what: string } | { kind: 'ready' };

interface Source {
  readonly name: string;
  readonly how: string;
  readonly sampleRate: number;
  readonly channelCount: number;
  readonly durationSec: number;
  readonly bins: Float32Array;
  /** Present for a microphone take, so the raw take can be saved too. */
  readonly recordedBlob: Blob | null;
}

interface Rendered {
  /** The exact settings object this audio was rendered from (compared by identity with history.present). */
  readonly settings: EnhanceSettings;
  readonly channels: Float32Array[];
  readonly report: RenderReport;
  readonly bins: Float32Array;
}

const STAGE_TITLES: Readonly<Record<StageId, string>> = {
  declip: 'Clip repair',
  dc: 'DC offset filter',
  highpass: 'High-pass filter',
  hum: 'Hum removal',
  denoise: 'Noise reduction',
  eq: 'Adaptive EQ',
  deess: 'De-esser',
  compressor: 'Compressor',
  stereo: 'Stereo',
  mix: 'Dry / wet',
  output: 'Output level & limiter',
};

const fmtTime = (s: number) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtDb = (v: number | null, unit: string, signed = false) =>
  v === null || !Number.isFinite(v) ? '—' : `${signed && v > 0 ? '+' : ''}${v.toFixed(1)} ${unit}`;

export function Enhance({ onBack, onSplit, splitDisabled }: { onBack: () => void; onSplit: (file: File) => void; splitDisabled: boolean }) {
  const [phase, setPhase] = useState<Phase>({ kind: 'empty' });
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);
  const [source, setSource] = useState<Source | null>(null);
  const [report, setReport] = useState<AnalysisReport | null>(null);
  const [plan, setPlan] = useState<TreatmentPlan | null>(null);
  const [history, setHistory] = useState<SettingsHistory | null>(null);
  const [rendered, setRendered] = useState<Rendered | null>(null);
  const [rendering, setRendering] = useState<{ fraction: number; stage: StageId } | null>(null);
  const [renderError, setRenderError] = useState<string | null>(null);
  const [splitting, setSplitting] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [side, setSideState] = useState<Side>('original');
  const [matchLoudness, setMatchLoudness] = useState(true);
  const [bits, setBits] = useState<16 | 24>(24);
  const [dragOver, setDragOver] = useState(false);
  const [rec, setRec] = useState({ elapsed: 0, levelDb: Number.NEGATIVE_INFINITY, peakHold: Number.NEGATIVE_INFINITY });

  const client = useRef<EnhanceClient | null>(null);
  const player = useRef<AbPlayer | null>(null);
  const recorder = useRef<MicRecorder | null>(null);
  const renderSeq = useRef(0);
  /** Bumped by every releaseSession(): a load that resolves after it must not allocate anything. */
  const sessionGen = useRef(0);
  /** A microphone start is pending (permission prompt open): blocks a second start. */
  const [micStarting, setMicStarting] = useState(false);
  const renderTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastEdit = useRef<{ key: string; at: number }>({ key: '', at: 0 });
  /** Auto Enhance asks for B before B exists: switch once the first render lands. */
  const wantEnhanced = useRef(false);

  // ── lifetime ──
  const releaseSession = useCallback(() => {
    if (renderTimer.current) clearTimeout(renderTimer.current);
    renderSeq.current++;
    sessionGen.current++;
    client.current?.dispose();
    client.current = null;
    player.current?.dispose();
    player.current = null;
    setPlaying(false);
    setPosition(0);
    setSideState('original');
  }, []);
  useEffect(() => () => {
    const r = recorder.current;
    recorder.current = null; // marks a pending start as cancelled for startRecording's own checks
    r?.cancel();
    releaseSession();
  }, [releaseSession]);

  // Playhead.
  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    const tick = () => {
      setPosition(player.current?.position ?? 0);
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [playing]);

  // Recording meter and timer.
  useEffect(() => {
    if (phase.kind !== 'recording') return;
    let raf = 0;
    const tick = () => {
      const r = recorder.current;
      if (r) {
        const now = r.levelDb();
        // Meter ballistics: instant rise, 20 dB/s fall (per ~16 ms frame), so short peaks stay readable.
        setRec((prev) => ({ elapsed: r.elapsedSec, levelDb: Math.max(now, (Number.isFinite(prev.levelDb) ? prev.levelDb : -90) - 0.33), peakHold: Math.max(prev.peakHold, now) }));
      }
      raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [phase.kind]);

  // ── loading ──
  const loadBlob = async (blob: Blob, name: string, recordedBlob: Blob | null) => {
    setError(null);
    setRenderError(null);
    releaseSession();
    setSource(null);
    setReport(null);
    setPlan(null);
    setHistory(null);
    setRendered(null);
    setPhase({ kind: 'loading', what: 'Decoding…' });
    const gen = sessionGen.current;
    try {
      const loaded = await loadRecording(blob, name);
      if (gen !== sessionGen.current) return; // screen left or another file chosen while decoding
      const { channels, sampleRate } = loaded.recording;
      const p = new AbPlayer();
      p.onEnded = () => {
        setPlaying(false);
        setPosition(0);
      };
      p.setBuffer('original', toAudioBuffer(p.context, channels, sampleRate));
      player.current = p;
      const src: Source = {
        name, how: loaded.how, sampleRate, channelCount: channels.length,
        durationSec: (channels[0]?.length ?? 0) / sampleRate, bins: peakBins(channels, BINS), recordedBlob,
      };
      setSource(src);
      setPhase({ kind: 'loading', what: 'Analysing…' });
      const c = new EnhanceClient();
      client.current = c;
      // Copies go to the worker; the AudioBuffer above already holds the playback copy.
      await c.load(channels.map((ch) => ch.slice()), sampleRate);
      const rep = await c.analyze();
      if (client.current !== c) return; // replaced meanwhile
      setReport(rep);
      setPlan(planTreatment(rep, 'master'));
      setPhase({ kind: 'ready' });
    } catch (e) {
      if (gen !== sessionGen.current) return; // superseded: whoever bumped the generation owns the state now
      releaseSession();
      setSource(null);
      setPhase({ kind: 'empty' });
      setError(e instanceof EnhanceInputError ? e.message : `Could not open the recording: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  const onFile = (file: File | null | undefined) => {
    if (!file) return;
    setWarning(null);
    void loadBlob(file, file.name, null);
  };

  const startRecording = async () => {
    if (recorder.current) return; // a start is already pending or a take is running
    setError(null);
    setWarning(null);
    const r = new MicRecorder();
    // Tracked before the permission prompt, so unmounting can cancel a start that has not resolved.
    recorder.current = r;
    setMicStarting(true);
    r.onStop = (e) => {
      recorder.current = null;
      if (e.blob.size === 0) {
        setPhase({ kind: 'empty' });
        setError('Nothing was recorded.');
        return;
      }
      if (e.interrupted) setWarning('Recording was interrupted (microphone disconnected or taken by another app). What was captured up to then is kept.');
      const ext = e.mimeType.includes('mp4') ? 'm4a' : e.mimeType.includes('ogg') ? 'ogg' : 'webm';
      const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '-');
      void loadBlob(e.blob, `Recording ${stamp}.${ext}`, e.blob);
    };
    try {
      await r.start();
      if (recorder.current !== r) return;
      setRec({ elapsed: 0, levelDb: Number.NEGATIVE_INFINITY, peakHold: Number.NEGATIVE_INFINITY });
      setPhase({ kind: 'recording' });
    } catch (e) {
      if (recorder.current !== r) return; // cancelled (screen left): nothing to report
      recorder.current = null;
      setError(micErrorMessage((e as { name?: string }).name ?? ''));
    } finally {
      if (recorder.current === r || recorder.current === null) setMicStarting(false);
    }
  };

  // ── rendering ──
  const runRender = useCallback(async (settings: EnhanceSettings) => {
    const c = client.current;
    const p = player.current;
    // The recording's own rate, taken when the render is requested: never the context's (pre-pr-review §2.1).
    const rate = source?.sampleRate;
    if (!c || !p || rate === undefined) return;
    const seq = ++renderSeq.current;
    setRendering({ fraction: 0, stage: 'declip' });
    setRenderError(null);
    try {
      const out = await c.render(settings, (fraction, stage) => {
        if (seq === renderSeq.current) setRendering({ fraction, stage });
      });
      if (seq !== renderSeq.current || player.current !== p) return; // superseded
      p.setBuffer('enhanced', toAudioBuffer(p.context, out.channels, rate));
      setRendered({ settings, channels: out.channels, report: out.report, bins: peakBins(out.channels, BINS) });
      setRendering(null);
      if (wantEnhanced.current) {
        wantEnhanced.current = false;
        p.setSide('enhanced');
        setSideState(p.side);
      }
    } catch (e) {
      if (seq !== renderSeq.current) return;
      setRendering(null);
      setRenderError(e instanceof Error ? e.message : String(e));
    }
  }, [source]);

  const present = history?.present ?? null;
  useEffect(() => {
    if (!present) return;
    // Invalidate at once, not when the debounce fires: an in-flight render of older settings is now stale.
    renderSeq.current++;
    if (renderTimer.current) clearTimeout(renderTimer.current);
    renderTimer.current = setTimeout(() => void runRender(present), RENDER_DEBOUNCE_MS);
    return () => {
      if (renderTimer.current) clearTimeout(renderTimer.current);
    };
  }, [present, runRender]);

  // Loudness-matched A/B.
  useEffect(() => {
    const p = player.current;
    if (!p) return;
    const a = report?.integratedLufs ?? null;
    const b = rendered?.report.outputLufs ?? null;
    if (!matchLoudness || a === null || b === null) return p.setTrims({ original: 1, enhanced: 1 });
    const d = b - a;
    p.setTrims(d > 0 ? { original: 1, enhanced: Math.pow(10, -d / 20) } : { original: Math.pow(10, d / 20), enhanced: 1 });
  }, [matchLoudness, report, rendered]);

  const autoEnhance = () => {
    if (!plan) return;
    setHistory(startHistory(plan.settings));
    wantEnhanced.current = true;
  };

  /** Records an edit; rapid edits of the same control collapse into one undo step. */
  const edit = (key: string, next: EnhanceSettings) => {
    const s = clampSettings(next);
    const now = performance.now();
    const coalesce = lastEdit.current.key === key && now - lastEdit.current.at < 800;
    lastEdit.current = { key, at: now };
    setHistory((h) => (h === null ? startHistory(s) : coalesce && h.past.length > 0 ? { ...h, present: s } : pushSettings(h, s)));
  };

  /** Export only audio rendered from the settings shown now (not a stale or failed re-render). */
  const renderedCurrent = rendered !== null && present !== null && rendered.settings === present && rendering === null;

  // ── transport ──
  const setSide = (s: Side) => {
    player.current?.setSide(s);
    setSideState(player.current?.side ?? 'original');
  };
  const togglePlay = async () => {
    const p = player.current;
    if (!p) return;
    if (p.playing) {
      p.pause();
      setPlaying(false);
      setPosition(p.position);
    } else {
      await p.play();
      setPlaying(p.playing);
    }
  };

  // ── export / hand-off ──
  const exportEnhanced = () => {
    if (!renderedCurrent || !rendered || !source) return;
    downloadBlob(recordingToWav(rendered.channels, source.sampleRate, bits), `${baseName(source.name)} - enhanced${bits === 24 ? ' (24-bit)' : ''}.wav`);
  };
  const splitCleaned = async () => {
    const c = client.current;
    if (!c || !report || !source) return;
    const gen = sessionGen.current;
    setSplitting(true);
    setRenderError(null);
    try {
      const pre = planTreatment(report, 'pre-separation');
      const out = await c.render(pre.settings);
      if (gen !== sessionGen.current) return; // another file or Back meanwhile: hand nothing off
      const blob = recordingToWav(out.channels, source.sampleRate, 24);
      player.current?.pause();
      setPlaying(false);
      onSplit(new File([blob], `${baseName(source.name)} (cleaned).wav`, { type: 'audio/wav' }));
    } catch (e) {
      if (gen !== sessionGen.current) return; // the session it belonged to is gone (its client was disposed)
      setRenderError(`Could not prepare the cleaned version: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      setSplitting(false);
    }
  };

  // ── render ──
  const s = present;
  const busy = phase.kind === 'loading' || phase.kind === 'recording';
  return (
    <div className="screen enhance">
      <TopBar onBack={onBack} title="Clean up & master" subtitle="One recording · processed on this device, nothing uploaded" />
      <h1 className="visually-hidden">Clean up and master a recording</h1>

      {error && <Notice tone="problem" title="That didn’t work">{error}</Notice>}
      {warning && <Notice tone="warn">{warning}</Notice>}

      {(phase.kind === 'empty' || phase.kind === 'ready') && (
        <section
          className={`card enhance-source${dragOver ? ' enhance-source--drag' : ''}`}
          aria-labelledby="enh-source"
          onDragOver={(e) => {
            e.preventDefault();
            setDragOver(true);
          }}
          onDragLeave={() => setDragOver(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragOver(false);
            onFile(e.dataTransfer.files[0]);
          }}
        >
          <h2 id="enh-source">{source ? 'Recording' : 'Start with a recording'}</h2>
          {source ? (
            <p className="muted">
              <strong className="enhance-name">{source.name}</strong> · {fmtTime(source.durationSec)} · {source.how}
            </p>
          ) : (
            <p className="muted">Record with the microphone or import one file (WAV, MP3, M4A, FLAC). Drop a file here on a computer.</p>
          )}
          <div className="enhance-actions">
            <button type="button" className="button button--primary" onClick={() => void startRecording()} disabled={busy || micStarting}>
              <span className="rec-dot" aria-hidden="true" /> {source ? 'Record a new take' : 'Record'}
            </button>
            <label className="button button--secondary file-pick">
              <input type="file" accept={ACCEPT} className="visually-hidden" disabled={busy} onChange={(e) => {
                onFile(e.target.files?.[0]);
                e.target.value = '';
              }} />
              <Icon name="plus" /> {source ? 'Import another' : 'Import a file'}
            </label>
          </div>
          {source && <p className="fine">Loading another recording replaces this one. Save the enhanced version first if you want to keep it.</p>}
        </section>
      )}

      {phase.kind === 'recording' && (
        <section className="card enhance-recording" aria-labelledby="enh-rec">
          <h2 id="enh-rec">Recording</h2>
          <p className="enhance-timer" aria-live="off">
            <span className="rec-dot rec-dot--live" aria-hidden="true" /> {fmtTime(rec.elapsed)}
          </p>
          <label className="enhance-meter">
            <span>Input level</span>
            <meter min={-60} max={0} low={-18} high={-3} optimum={-12} value={Math.max(-60, rec.levelDb)} aria-valuetext={Number.isFinite(rec.levelDb) ? `${rec.levelDb.toFixed(0)} dBFS` : 'silence'} />
          </label>
          {rec.peakHold > -1 && <Notice tone="warn">The input is hitting the top. Move back or turn the input gain down: clipped audio cannot be repaired afterwards.</Notice>}
          <div className="enhance-actions">
            <button type="button" className="button button--primary" onClick={() => recorder.current?.stop()}>
              <Icon name="pause" /> Stop and analyse
            </button>
            <button type="button" className="button button--text" onClick={() => {
              recorder.current?.cancel();
              recorder.current = null;
              setPhase(source ? { kind: 'ready' } : { kind: 'empty' });
            }}>
              Discard
            </button>
          </div>
          <p className="fine">No live monitoring: listen back after you stop. Browser voice processing is switched off so the analysis hears the room as it is.</p>
        </section>
      )}

      {phase.kind === 'loading' && (
        <section className="card" aria-busy="true">
          <p role="status">{phase.what}</p>
          <progress aria-label={phase.what} />
        </section>
      )}

      {phase.kind === 'ready' && source && report && (
        <>
          <section className="card" aria-labelledby="enh-listen">
            <h2 id="enh-listen">Listen</h2>
            <div className="enhance-waves">
              <div className={`enhance-wave${side === 'original' ? ' enhance-wave--on' : ''}`}>
                <span className="enhance-wave__label">Original</span>
                <Waveform bins={source.bins} color="#9aa3af" progress={position / Math.max(0.001, source.durationSec)} />
              </div>
              <div className={`enhance-wave${side === 'enhanced' ? ' enhance-wave--on' : ''}`}>
                <span className="enhance-wave__label">Enhanced{rendering ? ' (updating…)' : ''}</span>
                {rendered ? <Waveform bins={rendered.bins} color="#f5b83d" progress={position / Math.max(0.001, source.durationSec)} /> : <p className="fine">Not enhanced yet.</p>}
              </div>
            </div>
            <div className="transport-row">
              <button type="button" className="transport__play" aria-label={playing ? 'Pause' : 'Play'} onClick={() => void togglePlay()}>
                <Icon name={playing ? 'pause' : 'play'} size={24} />
              </button>
              <input
                type="range"
                className="enhance-seek"
                min={0}
                max={source.durationSec}
                step={0.01}
                value={position}
                aria-label="Position"
                aria-valuetext={`${fmtTime(position)} of ${fmtTime(source.durationSec)}`}
                onChange={(e) => {
                  const t = Number(e.target.value);
                  player.current?.seek(t);
                  setPosition(t);
                }}
              />
              <span className="time">{fmtTime(position)} / {fmtTime(source.durationSec)}</span>
            </div>
            <div className="ab" role="radiogroup" aria-label="Compare">
              {(['original', 'enhanced'] as const).map((v) => (
                <button key={v} type="button" role="radio" aria-checked={side === v} className={`toggle${side === v ? ' toggle--on' : ''}`} disabled={v === 'enhanced' && !rendered} onClick={() => setSide(v)}>
                  {v === 'original' ? 'A · Original' : 'B · Enhanced'}
                </button>
              ))}
            </div>
            <label className="switch">
              <input type="checkbox" checked={matchLoudness} onChange={(e) => setMatchLoudness(e.target.checked)} />
              Match loudness while comparing (so the louder version doesn’t win by volume alone)
            </label>
          </section>

          <section className="card" aria-labelledby="enh-findings">
            <h2 id="enh-findings">What the analysis found</h2>
            <dl className="facts facts--wide">
              <Fact label="Loudness" value={fmtDb(report.integratedLufs, 'LUFS')} />
              <Fact label="True peak" value={fmtDb(report.truePeakDb, 'dBTP')} />
              <Fact label="Loudness range" value={fmtDb(report.loudnessRangeLu, 'LU')} />
              <Fact label="Noise floor" value={report.noiseFloorReliable ? fmtDb(report.noiseFloorDb, 'dBFS') : 'not measurable'} />
            </dl>
            {report.findings.length === 0 ? (
              <p className="muted">No problems detected by the checks this tool runs (clipping, DC, rumble, hum, noise, tonal balance, dynamics, stereo).</p>
            ) : (
              <ul className="findings">
                {report.findings.map((f) => <FindingItem key={f.id} f={f} />)}
              </ul>
            )}
          </section>

          {!report.silent && (
            <section className="card" aria-labelledby="enh-treat">
              <h2 id="enh-treat">Enhance</h2>
              {/* Outside the history branch: a split failure before Auto Enhance must be visible too. */}
              {renderError && <Notice tone="problem" title="Processing failed">{renderError} The original is untouched.</Notice>}
              {!history ? (
                <>
                  <p className="muted">Auto Enhance builds a chain for this recording from the measurements above. It is a conservative starting point, not a finished professional master.</p>
                  <button type="button" className="button button--primary button--wide" onClick={autoEnhance} disabled={!plan}>
                    Auto Enhance
                  </button>
                </>
              ) : (
                <>
                  {plan && (
                    <details className="explain" open>
                      <summary>What Auto Enhance chose, and why</summary>
                      <ul>{plan.explanations.map((e, i) => <li key={i}><strong>{STAGE_TITLES[e.stage]}:</strong> {e.text}</li>)}</ul>
                      {plan.untreated.length > 0 && (
                        <>
                          <p className="fine">Left alone on purpose:</p>
                          <ul>{plan.untreated.map((e, i) => <li key={i}>{e.text}</li>)}</ul>
                        </>
                      )}
                    </details>
                  )}
                  <div className="enhance-actions">
                    <button type="button" className="button button--secondary" disabled={history.past.length === 0} onClick={() => setHistory((h) => (h ? undoSettings(h) : h))}>Undo</button>
                    <button type="button" className="button button--secondary" disabled={history.future.length === 0} onClick={() => setHistory((h) => (h ? redoSettings(h) : h))}>Redo</button>
                    <button type="button" className="button button--secondary" onClick={() => plan && edit('auto', plan.settings)}>Back to Auto</button>
                    <button type="button" className="button button--text button--danger" onClick={() => {
                      edit('reset', neutralSettings());
                      wantEnhanced.current = false;
                      setSide('original');
                    }}>Reset to original</button>
                  </div>
                  {rendering && (
                    <div role="status" className="enhance-progress">
                      <span>Rendering · {STAGE_TITLES[rendering.stage]}</span>
                      <progress max={1} value={rendering.fraction} aria-label="Rendering progress" />
                    </div>
                  )}
                  {rendered && <RenderFacts r={rendered.report} />}
                  {s && plan && <StageControls s={s} auto={plan.settings} channelCount={source.channelCount} hasNoiseProfile={report.noiseProfile !== null} edit={edit} />}
                </>
              )}
            </section>
          )}

          <section className="card" aria-labelledby="enh-export">
            <h2 id="enh-export">Save</h2>
            <fieldset className="inline-choice">
              <legend className="fine">WAV bit depth</legend>
              {([24, 16] as const).map((b) => (
                <label key={b} className="switch">
                  <input type="radio" name="enh-bits" checked={bits === b} onChange={() => setBits(b)} /> {b}-bit
                </label>
              ))}
            </fieldset>
            <div className="enhance-actions">
              <button type="button" className="button button--primary" disabled={!renderedCurrent} onClick={exportEnhanced}>
                <Icon name="save" /> Save enhanced WAV
              </button>
              {source.recordedBlob && (
                <button type="button" className="button button--secondary" onClick={() => downloadBlob(source.recordedBlob!, source.name)}>
                  Save the raw take
                </button>
              )}
            </div>
            <p className="fine">WAV only: no MP3 encoder ships with this app. The file is written at {source.sampleRate / 1000} kHz, the rate the audio was processed at. Your original file is never changed.</p>
            {!report.silent && (
              <>
                <hr className="rule" />
                <p className="muted">Want stems? Split a <em>cleaned</em> copy: only faults are fixed (DC, rumble, hum, strong steady noise, a dead or inverted channel). Tone, dynamics and level stay as recorded, so the stems still sound like the recording.</p>
                <button type="button" className="button button--secondary" disabled={splitDisabled || splitting} onClick={() => void splitCleaned()}>
                  {splitting ? 'Preparing…' : 'Split the cleaned version into stems'}
                </button>
              </>
            )}
          </section>
        </>
      )}
    </div>
  );
}

function Fact({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

function FindingItem({ f }: { f: Finding }) {
  return (
    <li className={`finding finding--${f.severity}`}>
      <div className="finding__head">
        <span className="finding__sev">{f.severity === 'major' ? 'Problem' : f.severity === 'minor' ? 'Worth fixing' : 'Note'}</span>
        <strong>{f.title}</strong>
        <span className="finding__basis" title={f.basis === 'measured' ? 'A direct measurement' : 'Compared with a reference curve; real material can legitimately differ'}>
          {f.basis === 'measured' ? 'measured' : 'estimate'}
        </span>
      </div>
      <p className="finding__detail">{f.detail}</p>
      {f.measurements.length > 0 && (
        <p className="fine">{f.measurements.map((m) => `${m.label}: ${m.value}${m.unit ? ` ${m.unit}` : ''}`).join(' · ')}</p>
      )}
      {!f.treatable && f.severity !== 'info' && <p className="fine">Reported only: no reliable automatic fix.</p>}
    </li>
  );
}

function RenderFacts({ r }: { r: RenderReport }) {
  return (
    <div>
      <p className="eyebrow">Measured on the enhanced audio</p>
      <dl className="facts facts--wide">
        <Fact label="Loudness" value={fmtDb(r.outputLufs, 'LUFS')} />
        <Fact label="True peak" value={fmtDb(r.outputTruePeakDb, 'dBTP')} />
        <Fact label="Output gain" value={fmtDb(r.outputGainDb, 'dB', true)} />
        <Fact label="Limiter, max" value={fmtDb(-r.limiterMaxReductionDb, 'dB')} />
        <Fact label="Compressor, max" value={fmtDb(-r.compressorMaxReductionDb, 'dB')} />
        {r.deessMaxReductionDb > 0 && <Fact label="De-esser, max" value={fmtDb(-r.deessMaxReductionDb, 'dB')} />}
        {r.safetyTrimDb < 0 && <Fact label="Ceiling trim" value={fmtDb(r.safetyTrimDb, 'dB')} />}
        {(r.declipRepairedRuns > 0 || r.declipSkippedRuns > 0) && (
          <Fact label="Clips rebuilt" value={`${r.declipRepairedRuns}${r.declipSkippedRuns > 0 ? ` (${r.declipSkippedRuns} left as recorded)` : ''}`} />
        )}
      </dl>
    </div>
  );
}

// ── stage controls ──────────────────────────────────────────────────────────

type Edit = (key: string, next: EnhanceSettings) => void;

function Slider({ id, label, value, bounds, unit, onChange, disabled, format }: {
  id: string;
  label: string;
  value: number;
  bounds: { readonly min: number; readonly max: number; readonly step: number };
  unit: string;
  onChange: (v: number) => void;
  disabled?: boolean;
  format?: (v: number) => string;
}) {
  const text = format ? format(value) : `${Number(value.toFixed(2))}${unit ? ` ${unit}` : ''}`;
  return (
    <div className="slider">
      <label htmlFor={id}>{label}</label>
      <input id={id} type="range" min={bounds.min} max={bounds.max} step={bounds.step} value={value} disabled={disabled} aria-valuetext={text} onChange={(e) => onChange(Number(e.target.value))} />
      <output htmlFor={id}>{text}</output>
    </div>
  );
}

function Stage({ id, title, on, onToggle, onAuto, children, note }: { id: StageId; title: string; on: boolean; onToggle: (on: boolean) => void; onAuto: () => void; children?: ReactNode; note?: string }) {
  return (
    <fieldset className={`stage${on ? '' : ' stage--off'}`}>
      <legend>{title}</legend>
      <div className="stage__head">
        <label className="switch">
          <input type="checkbox" checked={on} onChange={(e) => onToggle(e.target.checked)} aria-describedby={note ? `${id}-note` : undefined} />
          {on ? 'On' : 'Bypassed'}
        </label>
        <button type="button" className="button button--text" onClick={onAuto}>Auto</button>
      </div>
      {note && <p className="fine" id={`${id}-note`}>{note}</p>}
      {children}
    </fieldset>
  );
}

function StageControls({ s, auto, channelCount, hasNoiseProfile, edit }: { s: EnhanceSettings; auto: EnhanceSettings; channelCount: number; hasNoiseProfile: boolean; edit: Edit }) {
  const B = ENHANCE_BOUNDS;
  const set = <K extends keyof EnhanceSettings>(key: K, v: EnhanceSettings[K], editKey: string = key) => edit(editKey, { ...s, [key]: v });
  const setBand = (i: number, b: Partial<EqBand>) => set('eq', { ...s.eq, bands: s.eq.bands.map((x, j) => (j === i ? { ...x, ...b } : x)) }, `eq-${i}-${Object.keys(b).join()}`);
  return (
    <div className="stages">
      <Stage id="declip" title={STAGE_TITLES.declip} on={s.declip.enabled} onToggle={(on) => set('declip', { ...s.declip, enabled: on })} onAuto={() => set('declip', auto.declip)}
        note="Rebuilds flattened peaks from the waveform around them. Longer clips than the limit are left as recorded.">
        <Slider id="dcl" label="Longest clip to rebuild" value={s.declip.maxRunMs} bounds={B.declipMaxRunMs} unit="ms" disabled={!s.declip.enabled} onChange={(v) => set('declip', { ...s.declip, maxRunMs: v }, 'dcl')} />
      </Stage>

      <Stage id="dc" title={STAGE_TITLES.dc} on={s.dc.enabled} onToggle={(on) => set('dc', { enabled: on })} onAuto={() => set('dc', auto.dc)} note="Removes a constant offset (a 5 Hz high-pass)." />

      <Stage id="highpass" title={STAGE_TITLES.highpass} on={s.highpass.enabled} onToggle={(on) => set('highpass', { ...s.highpass, enabled: on })} onAuto={() => set('highpass', auto.highpass)}>
        <Slider id="hp-f" label="Cutoff" value={s.highpass.freqHz} bounds={B.highpassHz} unit="Hz" disabled={!s.highpass.enabled} onChange={(v) => set('highpass', { ...s.highpass, freqHz: v }, 'hp-f')} />
        <label className="switch">
          <input type="checkbox" checked={s.highpass.order === 4} disabled={!s.highpass.enabled} onChange={(e) => set('highpass', { ...s.highpass, order: e.target.checked ? 4 : 2 })} /> Steep (24 dB/oct)
        </label>
      </Stage>

      <Stage id="hum" title={STAGE_TITLES.hum} on={s.hum.enabled} onToggle={(on) => set('hum', { ...s.hum, enabled: on })} onAuto={() => set('hum', auto.hum)}>
        <fieldset className="inline-choice">
          <legend className="fine">Mains frequency</legend>
          {([50, 60] as const).map((f) => (
            <label key={f} className="switch">
              <input type="radio" name="hum-f" checked={s.hum.fundamentalHz === f} disabled={!s.hum.enabled} onChange={() => set('hum', { ...s.hum, fundamentalHz: f })} /> {f} Hz
            </label>
          ))}
        </fieldset>
        <Slider id="hum-h" label="Notches (fundamental + harmonics)" value={s.hum.harmonics} bounds={B.humHarmonics} unit="" disabled={!s.hum.enabled} onChange={(v) => set('hum', { ...s.hum, harmonics: v }, 'hum-h')} />
      </Stage>

      <Stage id="denoise" title={STAGE_TITLES.denoise} on={s.denoise.enabled} onToggle={(on) => set('denoise', { ...s.denoise, enabled: on })} onAuto={() => set('denoise', auto.denoise)}
        note={hasNoiseProfile ? 'Lowers steady noise learned from the quiet parts, by at most the amount below.' : 'Unavailable: there were no quiet passages to learn the noise from.'}>
        <Slider id="dn" label="Maximum reduction" value={s.denoise.reductionDb} bounds={B.denoiseDb} unit="dB" disabled={!s.denoise.enabled || !hasNoiseProfile} onChange={(v) => set('denoise', { ...s.denoise, reductionDb: v }, 'dn')} />
      </Stage>

      <Stage id="eq" title={STAGE_TITLES.eq} on={s.eq.enabled} onToggle={(on) => set('eq', { ...s.eq, enabled: on })} onAuto={() => set('eq', auto.eq)} note="Boosts are capped at +3 dB and cuts at −6 dB.">
        {s.eq.bands.length === 0 && <p className="fine">No bands. Auto adds them only for imbalances it measured.</p>}
        {s.eq.bands.map((b, i) => (
          <div key={i} className="band">
            <p className="band__title">{b.purpose} · {b.kind === 'peak' ? 'bell' : b.kind === 'lowshelf' ? 'low shelf' : 'high shelf'}</p>
            <Slider id={`eq${i}f`} label="Frequency" value={b.freqHz} bounds={B.eqFreqHz} unit="Hz" disabled={!s.eq.enabled} onChange={(v) => setBand(i, { freqHz: v })} />
            <Slider id={`eq${i}g`} label="Gain" value={b.gainDb} bounds={B.eqGainDb} unit="dB" disabled={!s.eq.enabled} onChange={(v) => setBand(i, { gainDb: v })} />
            {b.kind === 'peak' && <Slider id={`eq${i}q`} label="Width (Q)" value={b.q} bounds={B.eqQ} unit="" disabled={!s.eq.enabled} onChange={(v) => setBand(i, { q: v })} />}
            <button type="button" className="button button--text button--danger" onClick={() => set('eq', { ...s.eq, bands: s.eq.bands.filter((_, j) => j !== i) })}>Remove band</button>
          </div>
        ))}
        {s.eq.bands.length < 6 && (
          <button type="button" className="button button--text" onClick={() => set('eq', { enabled: true, bands: [...s.eq.bands, { kind: 'peak', freqHz: 1000, gainDb: 0, q: 1, purpose: 'Manual band' }] })}>Add a band</button>
        )}
      </Stage>

      <Stage id="deess" title={STAGE_TITLES.deess} on={s.deess.enabled} onToggle={(on) => set('deess', { ...s.deess, enabled: on })} onAuto={() => set('deess', auto.deess)}
        note="Turns the sibilant band down only while it dominates (“s”, “t”, “sh”); the rest of the time it does nothing.">
        <Slider id="ds-f" label="Centre" value={s.deess.freqHz} bounds={B.deessFreqHz} unit="Hz" disabled={!s.deess.enabled} onChange={(v) => set('deess', { ...s.deess, freqHz: v }, 'ds-f')} />
        <Slider id="ds-t" label="Threshold (band vs whole)" value={s.deess.thresholdDb} bounds={B.deessThresholdDb} unit="dB" disabled={!s.deess.enabled} onChange={(v) => set('deess', { ...s.deess, thresholdDb: v }, 'ds-t')} />
        <Slider id="ds-r" label="Maximum reduction" value={s.deess.maxReductionDb} bounds={B.deessMaxReductionDb} unit="dB" disabled={!s.deess.enabled} onChange={(v) => set('deess', { ...s.deess, maxReductionDb: v }, 'ds-r')} />
      </Stage>

      <Stage id="compressor" title={STAGE_TITLES.compressor} on={s.compressor.enabled} onToggle={(on) => set('compressor', { ...s.compressor, enabled: on })} onAuto={() => set('compressor', auto.compressor)}>
        <Slider id="c-t" label="Threshold" value={s.compressor.thresholdDb} bounds={B.compThresholdDb} unit="dBFS" disabled={!s.compressor.enabled} onChange={(v) => set('compressor', { ...s.compressor, thresholdDb: v }, 'c-t')} />
        <Slider id="c-r" label="Ratio" value={s.compressor.ratio} bounds={B.compRatio} unit="" format={(v) => `${v.toFixed(1)}:1`} disabled={!s.compressor.enabled} onChange={(v) => set('compressor', { ...s.compressor, ratio: v }, 'c-r')} />
        <Slider id="c-a" label="Attack" value={s.compressor.attackMs} bounds={B.compAttackMs} unit="ms" disabled={!s.compressor.enabled} onChange={(v) => set('compressor', { ...s.compressor, attackMs: v }, 'c-a')} />
        <Slider id="c-rel" label="Release" value={s.compressor.releaseMs} bounds={B.compReleaseMs} unit="ms" disabled={!s.compressor.enabled} onChange={(v) => set('compressor', { ...s.compressor, releaseMs: v }, 'c-rel')} />
      </Stage>

      {channelCount === 2 && (
        <Stage id="stereo" title={STAGE_TITLES.stereo} on={s.stereo.enabled} onToggle={(on) => set('stereo', { ...s.stereo, enabled: on })} onAuto={() => set('stereo', auto.stereo)}>
          <div className="slider">
            <label htmlFor="st-mode">Channels</label>
            <select id="st-mode" value={s.stereo.mode} disabled={!s.stereo.enabled} onChange={(e) => set('stereo', { ...s.stereo, mode: e.target.value as StereoMode })}>
              <option value="keep">Keep as recorded</option>
              <option value="left-to-both">Left to both sides</option>
              <option value="right-to-both">Right to both sides</option>
              <option value="mono-sum">Mono (sum)</option>
              <option value="invert-right">Invert right polarity</option>
            </select>
          </div>
          <Slider id="st-w" label="Width" value={s.stereo.width} bounds={B.width} unit="" format={(v) => `${Math.round(v * 100)} %`} disabled={!s.stereo.enabled || s.stereo.mode === 'mono-sum'} onChange={(v) => set('stereo', { ...s.stereo, width: v }, 'st-w')} />
        </Stage>
      )}

      <fieldset className="stage">
        <legend>{STAGE_TITLES.mix}</legend>
        <Slider id="wet" label="Treated signal" value={s.mix.wet} bounds={B.wet} unit="" format={(v) => `${Math.round(v * 100)} % treated`} onChange={(v) => set('mix', { wet: v }, 'wet')} />
        <p className="fine">Blends the original back in before the output stage.</p>
      </fieldset>

      <Stage id="output" title={STAGE_TITLES.output} on={s.output.enabled} onToggle={(on) => set('output', { ...s.output, enabled: on })} onAuto={() => set('output', auto.output)}
        note="Off: the level is left alone, but a true-peak ceiling is still enforced so the file cannot clip.">
        <Slider id="o-t" label="Target loudness" value={s.output.targetLufs} bounds={B.targetLufs} unit="LUFS" disabled={!s.output.enabled} onChange={(v) => set('output', { ...s.output, targetLufs: v }, 'o-t')} />
        <Slider id="o-c" label="True-peak ceiling" value={s.output.ceilingDbtp} bounds={B.ceilingDbtp} unit="dBTP" onChange={(v) => set('output', { ...s.output, ceilingDbtp: v }, 'o-c')} />
        <Slider id="o-g" label="Most gain allowed" value={s.output.maxGainDb} bounds={B.maxGainDb} unit="dB" disabled={!s.output.enabled} onChange={(v) => set('output', { ...s.output, maxGainDb: v }, 'o-g')} />
      </Stage>
    </div>
  );
}
