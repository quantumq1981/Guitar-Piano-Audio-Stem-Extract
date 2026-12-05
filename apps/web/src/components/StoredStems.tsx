import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BeatGrid, LoopSeconds, PeakEnvelope, StemName, StretchSettings } from '@stemsplit/core';
import { UNITY_STRETCH, STEM_LABELS, formatClock, peakEnvelope, scaleEnvelopes, waveformMarks } from '@stemsplit/core';
import { downloadBlob, shareFiles } from '../audio/export.ts';
import type { StemChannelState } from '../audio/mix-logic.ts';
import { sliderToGain } from '../audio/mix-logic.ts';
import { useDiskMixer } from '../audio/use-disk-mixer.ts';
import { PROJECT_FILE_HINT, buildProjectFile } from '../audio/project-file.ts';
import type { StoredDeviceRun } from '../platform/disk-store.ts';
import { wavFileSource } from '../platform/wav-source.ts';
import { BeatControls } from './BeatControls.tsx';
import { PracticeControls } from './PracticeControls.tsx';
import { Icon, Notice, STEM_COLORS, TopBar, Waveform, mb } from './ui.tsx';

/** Bars across the row. Enough to show structure, few enough to stay cheap to draw. */
const WAVE_BINS = 160;

const base = (name: string) => name.replace(/\.[^.]+$/, '');

/**
 * Stems stored on this device (disk path), never decoded into memory: a phone cannot hold six stems (~508 MB [E]).
 *
 * Preferred mode is the synced mixer (`useDiskMixer`): every stem streams off disk through a shared ring and is
 * mixed on the audio thread, so they play together on one clock with live faders for ~5 MB. Where that cannot run
 * — no shared memory, no AudioWorklet, or a device that will not run audio at the stems' sample rate — it falls
 * back to the original one-stem-at-a-time `<audio>` path and says why.
 */
export function StoredStems({ stored, checking, clipped, busy, onDelete, onBack }: {
  stored: StoredDeviceRun | null;
  /** The stored-run scan is still in flight. */
  checking: boolean;
  clipped: readonly string[];
  busy: boolean;
  onDelete: () => void;
  onBack: () => void;
}) {
  const complete = stored?.state === 'complete' ? stored : null;
  const urls = useMemo(() => (complete ? complete.stems.map((s) => ({ ...s, url: URL.createObjectURL(s.file) })) : []), [complete]);
  useEffect(() => () => urls.forEach((u) => URL.revokeObjectURL(u.url)), [urls]);

  const audio = useRef<HTMLAudioElement | null>(null);
  const [active, setActive] = useState<StemName | null>(null);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState({ position: 0, duration: 0 });
  const [waves, setWaves] = useState<Record<string, Float32Array> | null>(null);
  // Frames and rate per stem, read off each WAV's header while the waveforms are drawn.
  // The project file needs both and must not guess either; see project-file.ts.
  const [geometry, setGeometry] = useState<Record<string, { frames: number; sampleRate: number }>>({});
  const [channels, setChannels] = useState<Record<string, StemChannelState & { slider: number }>>({});
  const [saveNote, setSaveNote] = useState<string | null>(null);
  const [stretch, setStretch] = useState<StretchSettings>(UNITY_STRETCH);
  const [loop, setLoopState] = useState<LoopSeconds | null>(null);
  // The beat grid, once BeatControls has found or read it: drawn as bar lines on every waveform.
  const [grid, setGrid] = useState<BeatGrid | null>(null);

  // Identity-stable so the mixer is built once per stored run, not every render.
  const sources = useMemo(
    () => (complete ? complete.stems.map((s) => ({ stem: s.stem, file: s.file })) : null),
    [complete],
  );
  const { state: mixer, clock } = useDiskMixer(sources);
  const synced = mixer.kind === 'ready';

  useEffect(() => {
    if (!complete) return;
    setChannels(Object.fromEntries(complete.stems.map((s) => [s.stem, { muted: false, soloed: false, gain: 1, slider: 0.75 }])));
  }, [complete]);

  useEffect(() => {
    if (mixer.kind === 'ready') mixer.player.applyMix(channels);
  }, [channels, mixer]);

  // A new player starts at unity; carry the person's choice over to it.
  useEffect(() => {
    if (mixer.kind === 'ready') mixer.player.setStretch(stretch);
  }, [stretch, mixer]);

  const player = mixer.kind === 'ready' ? mixer.player : null;
  const setClick = useCallback(
    (next: BeatGrid | null, level: number) => {
      setGrid(next);
      player?.setClick(next, level);
    },
    [player],
  );
  const setCountIn = useCallback((on: boolean, level: number) => player?.setCountIn(on, level), [player]);
  const setLoop = useCallback(
    (next: LoopSeconds | null) => {
      if (!player) return;
      player.setLoop(next);
      setLoopState(player.loop);
    },
    [player],
  );
  const stemFiles = useMemo(() => (complete ? complete.stems.map((s) => s.file) : []), [complete]);
  // Every waveform has the same bin count and spans the song, so one set of marks serves all rows.
  const binCount = waves ? (Object.values(waves)[0]?.length ?? 0) : 0;
  const marks = useMemo(
    () => (synced && grid && binCount > 0 ? waveformMarks(grid, clock.duration, binCount, loop) : undefined),
    [synced, grid, binCount, clock.duration, loop],
  );

  useEffect(() => () => audio.current?.pause(), []);

  // Waveforms read straight off the stored WAVs: one block at a time, so six stems
  // cost a few hundred KB of heap instead of the ~500 MB decoding them would.
  // Scaled against the loudest stem, so the heights stay comparable.
  useEffect(() => {
    if (!complete) return;
    let live = true;
    void (async () => {
      const envelopes: Record<string, PeakEnvelope> = {};
      const sizes: Record<string, { frames: number; sampleRate: number }> = {};
      for (const { stem, file } of complete.stems) {
        try {
          const source = await wavFileSource(file);
          sizes[stem] = { frames: source.totalFrames, sampleRate: source.sampleRate };
          envelopes[stem] = await peakEnvelope(source, WAVE_BINS);
        } catch {
          // A stem we cannot read simply gets no waveform; playing and saving still work.
        }
        if (!live) return;
      }
      if (!live) return;
      if (Object.keys(sizes).length > 0) setGeometry(sizes);
      if (Object.keys(envelopes).length > 0) setWaves(scaleEnvelopes(envelopes));
    })();
    return () => {
      live = false;
    };
  }, [complete]);

  if (!complete) {
    return (
      <div className="screen">
        <TopBar onBack={onBack} title="Your stems" />
        <p className="muted">{checking ? 'Checking what was saved…' : 'These stems are no longer on this device.'}</p>
      </div>
    );
  }

  const toggle = (stem: StemName, url: string) => {
    const el = audio.current;
    if (!el) return;
    if (active === stem) {
      if (el.paused) void el.play();
      else el.pause();
      return;
    }
    el.src = url;
    setActive(stem);
    setTime({ position: 0, duration: 0 });
    void el.play();
  };

  const fileFor = (stem: StemName, file: File) => new File([file], `${base(complete.sourceName)} - ${STEM_LABELS[stem]}.wav`, { type: 'audio/wav' });

  const saveOne = async (stem: StemName, file: File, url: string) => {
    const f = fileFor(stem, file);
    if (await shareFiles([f])) return; // iOS: the share sheet saves to Files
    const a = document.createElement('a');
    a.href = url;
    a.download = f.name;
    a.click();
  };

  /**
   * One gesture, every file: the stems plus a REAPER project that lines them up.
   *
   * The project is built from the SAME `File` names that are shared, not from a
   * second guess at the naming, because it finds the stems by name. It is skipped
   * (rather than written wrong) when the WAV headers have not been read yet, so a
   * save during the first second after the screen opens still saves the audio.
   */
  const saveAll = async () => {
    const files = complete.stems.map((s) => fileFor(s.stem, s.file));
    const project = buildProjectFile(
      complete.stems.flatMap((s) => {
        const size = geometry[s.stem];
        if (!size) return [];
        const state = channels[s.stem];
        return [{
          stem: s.stem,
          filename: fileFor(s.stem, s.file).name,
          frames: size.frames,
          sampleRate: size.sampleRate,
          ...(state === undefined ? {} : { state }),
        }];
      }),
      base(complete.sourceName),
    );
    if (project) files.push(new File([project.blob], project.filename, { type: 'text/plain' }));
    setSaveNote(project ? PROJECT_FILE_HINT : null);
    if (await shareFiles(files)) return;
    for (const f of files) downloadBlob(f, f.name);
  };

  return (
    <div className="screen stored-run">
      <TopBar onBack={onBack} title={complete.sourceName} subtitle={`${complete.stems.length} stems · saved on this device`} />
      <h1 className="visually-hidden">Stems on this device</h1>
      {clipped.length > 0 && <Notice tone="warn">Some stems are louder than full scale and may clip: {clipped.join(', ')}.</Notice>}

      {mixer.kind === 'blocked' && mixer.reason !== 'no-stems' && <Notice tone="info">{mixer.message}</Notice>}
      {synced && clock.underrunFrames > 0 && (
        <Notice tone="warn">
          Audio dropped {(clock.underrunFrames / (mixer.kind === 'ready' ? mixer.player.sampleRate : 44_100)).toFixed(2)} s while reading from
          storage. The stems are intact — only playback stuttered.
        </Notice>
      )}

      {synced ? (
        <div className="transport card">
          <button
            type="button"
            className="transport__play"
            aria-label={clock.playing ? 'Pause' : 'Play all stems'}
            onClick={() => {
              if (mixer.kind !== 'ready') return;
              if (clock.playing) mixer.player.pause();
              else void mixer.player.play();
            }}
          >
            <Icon name={clock.playing ? 'pause' : 'play'} size={22} />
          </button>
          <input
            type="range"
            min={0}
            max={clock.duration || 1}
            step={0.1}
            value={Math.min(clock.position, clock.duration || 1)}
            aria-label="Position"
            onChange={(e) => {
              if (mixer.kind !== 'ready') return;
              const to = Number(e.target.value);
              // Dragging out of the loop means leaving it; the card must not keep saying "Looping".
              if (loop && (to < loop.startSec || to >= loop.endSec)) {
                mixer.player.setLoop(null);
                setLoopState(null);
              }
              mixer.player.seek(to);
            }}
          />
          <span className="time">
            {formatClock(clock.position)} / {formatClock(clock.duration)}
          </span>
        </div>
      ) : null}
      {synced && <PracticeControls value={stretch} status={clock.stretchStatus} onChange={setStretch} />}
      {synced && (
        <BeatControls files={stemFiles} duration={clock.duration} position={clock.position} loop={loop} onClick={setClick} onCountIn={setCountIn} onLoop={setLoop} />
      )}
      {synced ? null : (
        <audio
          ref={audio}
          preload="none"
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
          onTimeUpdate={(e) => setTime({ position: e.currentTarget.currentTime, duration: e.currentTarget.duration || 0 })}
          onLoadedMetadata={(e) => setTime((t) => ({ ...t, duration: e.currentTarget.duration || 0 }))}
        />
      )}

      <ul className="stem-list">
        {urls.map(({ stem, file, url }) => {
          const on = active === stem;
          const color = STEM_COLORS[stem];
          const ch = channels[stem];
          // Synced mode drives the waveform from the shared clock, so every row
          // shows the same playhead; the fallback only knows the active stem.
          const progress = synced
            ? clock.duration > 0
              ? clock.position / clock.duration
              : 0
            : on && time.duration > 0
              ? time.position / time.duration
              : null;
          return (
            <li
              key={stem}
              className={synced ? 'stem-row channel' : on ? 'stem-row stem-row--on' : 'stem-row'}
              style={!synced && on ? { borderColor: color } : undefined}
            >
              {!synced && (
                <button
                  type="button"
                  className="stem-row__play"
                  style={on && playing ? { background: color, color: '#111317' } : undefined}
                  aria-label={`${on && playing ? 'Pause' : 'Play'} ${STEM_LABELS[stem]}`}
                  onClick={() => toggle(stem, url)}
                >
                  <Icon name={on && playing ? 'pause' : 'play'} size={18} />
                </button>
              )}
              <div className="stem-row__main">
                <span className="stem-row__name">
                  <span className="dot" style={{ background: color }} aria-hidden="true" />
                  {STEM_LABELS[stem]}
                </span>
                {synced && ch ? (
                  <input
                    type="range"
                    min={0}
                    max={1}
                    step={0.01}
                    value={ch.slider}
                    style={{ accentColor: color }}
                    aria-label={`${STEM_LABELS[stem]} level`}
                    onChange={(e) => {
                      const slider = Number(e.target.value);
                      setChannels((c) => ({ ...c, [stem]: { ...c[stem]!, slider, gain: sliderToGain(slider) } }));
                    }}
                  />
                ) : on ? (
                  <div className="stem-row__seek">
                    <input
                      type="range"
                      min={0}
                      max={time.duration || 1}
                      step={0.1}
                      value={time.position}
                      style={{ accentColor: color }}
                      aria-label={`${STEM_LABELS[stem]} position`}
                      onChange={(e) => {
                        if (audio.current) audio.current.currentTime = Number(e.target.value);
                      }}
                    />
                    <span className="time">{formatClock(time.position)}</span>
                  </div>
                ) : (
                  <span className="stem-row__meta">{mb(file.size)}</span>
                )}
                <div className={waves?.[stem] ? 'stem-row__wave' : 'stem-row__wave stem-row__wave--loading'}>
                  {waves?.[stem] && (
                    <Waveform bins={waves[stem]!} color={color} {...(progress === null ? {} : { progress })} {...(marks ? { marks } : {})} />
                  )}
                </div>
              </div>
              {synced && ch && (
                <>
                  <button
                    type="button"
                    className={ch.soloed ? 'toggle toggle--on' : 'toggle'}
                    aria-pressed={ch.soloed}
                    aria-label={`Solo ${STEM_LABELS[stem]}`}
                    onClick={() => setChannels((c) => ({ ...c, [stem]: { ...c[stem]!, soloed: !c[stem]!.soloed } }))}
                  >
                    Solo
                  </button>
                  <button
                    type="button"
                    className={ch.muted ? 'toggle toggle--on' : 'toggle'}
                    aria-pressed={ch.muted}
                    aria-label={`Mute ${STEM_LABELS[stem]}`}
                    onClick={() => setChannels((c) => ({ ...c, [stem]: { ...c[stem]!, muted: !c[stem]!.muted } }))}
                  >
                    Mute
                  </button>
                </>
              )}
              <button type="button" className="icon-button icon-button--outline" aria-label={`Save ${STEM_LABELS[stem]}`} onClick={() => void saveOne(stem, file, url)}>
                <Icon name="save" size={18} />
              </button>
            </li>
          );
        })}
      </ul>

      <div className="grow" />
      <div className="stack">
        {saveNote && <Notice tone="info">{saveNote}</Notice>}
        <button type="button" className="button button--primary button--wide" onClick={() => void saveAll()}>
          <Icon name="save" />
          {Object.keys(geometry).length > 0 ? 'Save all · stems + REAPER project' : 'Save all'}
        </button>
        <button type="button" className="button button--text" disabled={busy} onClick={onDelete}>
          Delete from this device · frees {mb(complete.bytes)}
        </button>
      </div>
    </div>
  );
}
