import { useEffect, useMemo, useState } from 'react';
import type { PeakEnvelope, StemName } from '@stemsplit/core';
import { STEM_LABELS, memorySource, peakEnvelope, scaleEnvelopes } from '@stemsplit/core';
import type { StemPlayer } from '../audio/stem-player.ts';
import type { StemChannelState } from '../audio/mix-logic.ts';
import { sliderToGain } from '../audio/mix-logic.ts';
import { downloadBlob, shareFiles, stemFilename, stemToWavBlob } from '../audio/export.ts';
import { buildMixdown, mixdownFilename } from '../audio/mixdown-file.ts';
import { PROJECT_FILE_HINT, buildProjectFile } from '../audio/project-file.ts';
import { Icon, Notice, STEM_COLORS, Waveform } from './ui.tsx';

/** Bars across the row. Enough to show structure, few enough to stay cheap to draw. */
const WAVE_BINS = 160;

interface Channel extends StemChannelState {
  readonly slider: number;
}

export function StemMixer({ player, stems, baseName }: { player: StemPlayer; stems: readonly StemName[]; baseName: string }) {
  const [channels, setChannels] = useState<Record<string, Channel>>(() =>
    Object.fromEntries(stems.map((s) => [s, { muted: false, soloed: false, gain: 1, slider: 0.75 }])),
  );
  const [playing, setPlaying] = useState(false);
  const [position, setPosition] = useState(0);
  const [waves, setWaves] = useState<Record<string, Float32Array> | null>(null);
  const [saving, setSaving] = useState(false);
  const [mixNote, setMixNote] = useState<string | null>(null);

  useEffect(() => player.applyMix(channels), [channels, player]);
  useEffect(() => {
    const id = setInterval(() => {
      setPosition(player.position);
      setPlaying(player.playing);
    }, 200);
    return () => clearInterval(id);
  }, [player]);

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
      setMixNote('Nothing to put in a project yet.');
      return;
    }
    setMixNote(`Saved a ${project.tracks}-track REAPER project. ${PROJECT_FILE_HINT}`);
    downloadBlob(project.blob, project.filename);
  };

  const exportMix = async () => {
    setSaving(true);
    setMixNote(null);
    try {
      const mix = await buildMixdown(sources, channels);
      if (!mix) {
        setMixNote('Nothing to save — every stem is muted.');
        return;
      }
      const name = mixdownFilename(baseName, 24);
      // Over full scale the 24-bit encoding clamps; say so rather than hand back a file that crackles.
      if (mix.peak > 1) setMixNote(`Saved, but the mix peaks at ${(20 * Math.log10(mix.peak)).toFixed(1)} dB over full scale and is clipped. Pull the faders down and save again for a clean file.`);
      const file = new File([mix.blob], name, { type: 'audio/wav' });
      if (await shareFiles([file])) return;
      downloadBlob(mix.blob, name);
    } finally {
      setSaving(false);
    }
  };

  return (
    <section className="mixer stack">
      <div className="transport card">
        <button type="button" className="transport__play" aria-label={playing ? 'Pause' : 'Play'} onClick={() => (playing ? player.pause() : void player.play())}>
          <Icon name={playing ? 'pause' : 'play'} size={22} />
        </button>
        <input type="range" min={0} max={player.duration || 1} step={0.01} value={position} onChange={(e) => player.seek(Number(e.target.value))} aria-label="Position" />
        <span className="time">
          {fmt(position)} / {fmt(player.duration)}
        </span>
      </div>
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
                  {bins && <Waveform bins={bins} color={color} progress={player.duration > 0 ? position / player.duration : 0} />}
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
      {mixNote && <Notice tone="warn">{mixNote}</Notice>}
    </section>
  );
}

function fmt(s: number): string {
  const m = Math.floor(s / 60);
  return `${m}:${Math.floor(s % 60).toString().padStart(2, '0')}`;
}
