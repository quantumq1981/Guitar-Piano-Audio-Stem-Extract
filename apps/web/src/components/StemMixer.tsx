import { useEffect, useMemo, useState } from 'react';
import type { PeakEnvelope, StemName } from '@stemsplit/core';
import { EXPORT_LEVEL_OPTIONS, STEM_LABELS, encodeWav, exportLevelById, exportLevelResult, memorySource, peakEnvelope, scaleEnvelopes } from '@stemsplit/core';
import { memoryBeatGridStore } from '../audio/beat-grid-store.ts';
import type { DiskStemSource } from '../audio/disk-stem-player.ts';
import type { StemPlayer } from '../audio/stem-player.ts';
import { tonalFiles } from '../audio/key-analysis-protocol.ts';
import { useDiskMixer } from '../audio/use-disk-mixer.ts';
import { useSongKey } from '../audio/use-song-key.ts';
import { usePractice } from '../audio/use-practice.ts';
import type { StemChannelState } from '../audio/mix-logic.ts';
import { sliderToGain } from '../audio/mix-logic.ts';
import { downloadBlob, shareFiles, stemFilename, stemToWavBlob } from '../audio/export.ts';
import { buildMixdown, mixdownFilename } from '../audio/mixdown-file.ts';
import { PROJECT_FILE_HINT, buildProjectFile } from '../audio/project-file.ts';
import { BeatControls } from './BeatControls.tsx';
import { MixPresets } from './MixPresets.tsx';
import { PracticeControls } from './PracticeControls.tsx';
import { SyncedTransport } from './SyncedTransport.tsx';
import { Icon, Notice, STEM_COLORS, Waveform } from './ui.tsx';

/** Bars across the row. Enough to show structure, few enough to stay cheap to draw. */
const WAVE_BINS = 160;

interface Channel extends StemChannelState {
  readonly slider: number;
}

/**
 * The mixer for stems held in memory: server stems, and device runs on a desktop.
 *
 * Playback prefers the same engine as stored stems (`DiskStemPlayer`), fed from
 * WAV Blobs of the in-memory stems, so tempo and key, the beat grid, click,
 * count-in and bar loops are one implementation for both screens. The Blobs are
 * float32 (lossless: a separated stem can exceed full scale, which 24-bit would
 * clip) and add about as much again as the decoded buffers [E: ~508 MB for six
 * 4-minute stems]; this path only runs on desktops, and Chromium keeps large
 * Blobs on disk. Where that engine cannot start (no cross-origin isolation, no
 * AudioWorklet), the AudioBuffer player plays as before, without those tools.
 */
export function StemMixer({ player, stems, baseName }: { player: StemPlayer; stems: readonly StemName[]; baseName: string }) {
  const [channels, setChannels] = useState<Record<string, Channel>>(() =>
    Object.fromEntries(stems.map((s) => [s, { muted: false, soloed: false, gain: 1, slider: 0.75 }])),
  );
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [waves, setWaves] = useState<Record<string, Float32Array> | null>(null);
  const [saving, setSaving] = useState(false);
  const [mixNote, setMixNote] = useState<string | null>(null);
  const [noteTone, setNoteTone] = useState<'info' | 'warn'>('warn');
  // Default 'as-is': the untouched sum of the stems is what this app has always
  // saved, and changing that default silently would change everyone's files.
  const [levelId, setLevelId] = useState<string>(EXPORT_LEVEL_OPTIONS[0]!.id);

  // The in-memory stems as WAV Blobs, for the synced engine; built once per player.
  const blobSources = useMemo<DiskStemSource[]>(
    () =>
      stems.flatMap((stem) => {
        const data = player.channelData(stem);
        if (!data) return [];
        const bytes = encodeWav([data.left, data.right], { sampleRate: data.sampleRate, channels: 2, sampleFormat: 'float32' });
        return [{ stem, file: new Blob([bytes as Uint8Array<ArrayBuffer>], { type: 'audio/wav' }) }];
      }),
    [player, stems],
  );
  const { state: engine, clock } = useDiskMixer(blobSources);
  const synced = engine.kind === 'ready' ? engine.player : null;
  const practice = usePractice(synced);
  const gridStore = useMemo(() => memoryBeatGridStore(), [player]);
  const blobFiles = useMemo(() => blobSources.map((s) => s.file), [blobSources]);
  // Estimated only where it is shown: with the synced engine's key control.
  const keyFiles = useMemo(() => (synced ? tonalFiles(blobSources) : []), [synced, blobSources]);
  const songKey = useSongKey(keyFiles);

  // One engine at a time: once the synced one is up, the buffer player stops.
  useEffect(() => {
    if (synced) player.pause();
  }, [synced, player]);
  useEffect(() => {
    player.applyMix(channels);
    synced?.applyMix(channels);
  }, [channels, player, synced]);
  useEffect(() => {
    if (synced) return;
    const id = setInterval(() => {
      setPosition(player.position);
      setPlaying(player.playing);
    }, 200);
    return () => clearInterval(id);
  }, [player, synced]);
  const shownPosition = synced ? clock.position : position;
  const shownDuration = synced ? clock.duration : player.duration;

  // One envelope per stem, all scaled against the loudest stem so the heights stay
  // comparable: a near-silent piano must look near-silent next to the drums.
  useEffect(() => {
    let live = true;
    void (async () => {
      const envelopes: Record<string, PeakEnvelope> = {};
      for (const stem of stems) {
        const data = player.channelData(stem);
        if (!data) continue;
        envelopes[stem] = await peakEnvelope(memorySource([data.left, data.right], data.sampleRate), WAVE_BINS);
        if (!live) return;
      }
      if (live && Object.keys(envelopes).length > 0) setWaves(scaleEnvelopes(envelopes));
    })();
    return () => {
      live = false;
    };
  }, [player, stems]);

  const sources = useMemo(() => {
    const out: Partial<Record<StemName, ReturnType<typeof memorySource>>> = {};
    for (const stem of stems) {
      const data = player.channelData(stem);
      // The buffer's own rate, never the context's: see StemPlayer.channelData.
      if (data) out[stem] = memorySource([data.left, data.right], data.sampleRate);
    }
    return out;
  }, [player, stems]);

  const patch = (stem: string, p: Partial<Channel>) => setChannels((c) => ({ ...c, [stem]: { ...c[stem]!, ...p } }));

  const exportStem = async (stem: StemName, share: boolean) => {
    const data = player.channelData(stem);
    if (!data) return;
    const blob = stemToWavBlob(data.left, data.right, 24, data.sampleRate);
    const name = stemFilename(baseName, stem, 24);
    if (share && (await shareFiles([new File([blob], name, { type: 'audio/wav' })]))) return;
    downloadBlob(blob, name);
  };

  /**
   * Writes a REAPER project next to the stems the per-row save buttons produce.
   *
   * It references `stemFilename(...)` — the same call those buttons use — so the
   * names cannot drift apart, and carries each fader, mute and solo so the project
   * opens sounding like what is on screen. The rate is each buffer's own, never the
   * context's (see `StemPlayer.channelData`).
   */
  const exportProject = () => {
    const project = buildProjectFile(
      stems.flatMap((stem) => {
        const data = player.channelData(stem);
        if (!data) return [];
        const state = channels[stem];
        return [{
          stem,
          filename: stemFilename(baseName, stem, 24),
          frames: data.left.length,
          sampleRate: data.sampleRate,
          ...(state === undefined ? {} : { state }),
        }];
      }),
      baseName,
    );
    if (!project) {
      setNoteTone('warn');
      setMixNote('Nothing to put in a project yet.');
      return;
    }
    setNoteTone('info');
    setMixNote(`Saved a ${project.tracks}-track REAPER project. ${PROJECT_FILE_HINT}`);
    downloadBlob(project.blob, project.filename);
  };

  const exportMix = async () => {
    const level = exportLevelById(levelId);
    setSaving(true);
    setMixNote(null);
    try {
      // No target at all for 'as-is', so that path is byte-for-byte what it was:
      // one pass, no measurement, samples untouched.
      const target = level.targetLufs === null && !level.applyCeiling ? undefined : { targetLufs: level.targetLufs };
      const mix = await buildMixdown(sources, channels, 24, target);
      if (!mix) {
        setNoteTone('warn');
        setMixNote('Nothing to save — every stem is muted.');
        return;
      }
      const name = mixdownFilename(baseName, 24);
      if (mix.plan) {
        setNoteTone(mix.plan.shortfallLu > 0.5 ? 'warn' : 'info');
        setMixNote(exportLevelResult({ ...mix.plan, targetLufs: level.targetLufs }));
      } else if (mix.peak > 1) {
        // Over full scale the 24-bit encoding clamps; say so rather than hand back a file that crackles.
        setNoteTone('warn');
        setMixNote(
          `Saved, but the mix peaks at ${(20 * Math.log10(mix.peak)).toFixed(1)} dB over full scale and is clipped. ` +
            'Pull the faders down, or pick “Just keep it from clipping” above, and save again for a clean file.',
        );
      }
      const file = new File([mix.blob], name, { type: 'audio/wav' });
      if (await shareFiles([file])) return;
      downloadBlob(mix.blob, name);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="mixer stack">
      {synced ? (
        <SyncedTransport player={synced} clock={clock} practice={practice} playLabel="Play" />
      ) : (
        <div className="transport card">
          <button type="button" className="transport__play" aria-label={playing ? 'Pause' : 'Play'} onClick={() => (playing ? player.pause() : void player.play())}>
            <Icon name={playing ? 'pause' : 'play'} size={22} />
          </button>
          <input type="range" min={0} max={player.duration || 1} step={0.01} value={position} onChange={(e) => player.seek(Number(e.target.value))} aria-label="Position" />
          <span className="time">
            {fmt(position)} / {fmt(player.duration)}
          </span>
        </div>
      )}
      {synced && clock.underrunFrames > 0 && (
        <Notice tone="warn">Audio dropped {(clock.underrunFrames / synced.sampleRate).toFixed(2)} s. The stems are intact — only playback stuttered.</Notice>
      )}
      {synced && <PracticeControls value={practice.stretch} status={clock.stretchStatus} onChange={practice.setStretch} songKey={songKey} />}
      {synced && (
        <BeatControls
          files={blobFiles}
          sampleRate={synced.sampleRate}
          store={gridStore}
          duration={clock.duration}
          position={clock.position}
          loop={practice.loop}
          onClick={practice.setClick}
          onCountIn={practice.setCountIn}
          onLoop={practice.setLoop}
        />
      )}
      {engine.kind === 'blocked' && engine.reason !== 'no-stems' && (
        <p className="practice__note">Tempo, key and the beat tools are not available on this page; the stems play together as usual.</p>
      )}
      <MixPresets stems={stems} channels={channels} onChange={setChannels} />
      <ul className="stem-list">
        {stems.map((stem) => {
          const ch = channels[stem]!;
          const color = STEM_COLORS[stem];
          const bins = waves?.[stem];
          return (
            <li className="stem-row channel" key={stem}>
              <div className="stem-row__main">
                <span className="stem-row__name">
                  <span className="dot" style={{ background: color }} aria-hidden="true" />
                  {STEM_LABELS[stem]}
                </span>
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
                    patch(stem, { slider, gain: sliderToGain(slider) });
                  }}
                />
                <div className={bins ? 'stem-row__wave' : 'stem-row__wave stem-row__wave--loading'}>
                  {bins && (
                    <Waveform
                      bins={bins}
                      color={color}
                      progress={shownDuration > 0 ? shownPosition / shownDuration : 0}
                      {...(synced && practice.marksFor(bins.length, shownDuration) ? { marks: practice.marksFor(bins.length, shownDuration)! } : {})}
                    />
                  )}
                </div>
              </div>
              <button type="button" className={ch.soloed ? 'toggle toggle--on' : 'toggle'} aria-pressed={ch.soloed} aria-label={`Solo ${STEM_LABELS[stem]}`} onClick={() => patch(stem, { soloed: !ch.soloed })}>
                Solo
              </button>
              <button type="button" className={ch.muted ? 'toggle toggle--on' : 'toggle'} aria-pressed={ch.muted} aria-label={`Mute ${STEM_LABELS[stem]}`} onClick={() => patch(stem, { muted: !ch.muted })}>
                Mute
              </button>
              <button type="button" className="icon-button icon-button--outline" aria-label={`Save ${STEM_LABELS[stem]}`} onClick={() => void exportStem(stem, true)}>
                <Icon name="save" size={18} />
              </button>
            </li>
          );
        })}
      </ul>
      <div className="mixer__level-row">
        <label className="mixer__level">
          <span>Level</span>
          <select value={levelId} onChange={(e) => setLevelId(e.target.value)} disabled={saving}>
            {EXPORT_LEVEL_OPTIONS.map((o) => (
              <option key={o.id} value={o.id}>
                {o.label}
              </option>
            ))}
          </select>
        </label>
        <span className="mixer__level-detail">{exportLevelById(levelId).detail}</span>
      </div>
      <div className="mixer__actions">
        <button type="button" className="button button--secondary" disabled={saving} onClick={() => void exportMix()}>
          <Icon name="save" size={18} />
          {saving ? 'Saving the mix…' : 'Save this mix as one file'}
        </button>
        <button type="button" className="button button--secondary" onClick={exportProject}>
          <Icon name="save" size={18} />
          Save a REAPER project
        </button>
      </div>
      {mixNote && <Notice tone={noteTone}>{mixNote}</Notice>}
    </section>
  );
}

function fmt(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${Math.floor(s % 60).toString().padStart(2, '0')}`;
}
