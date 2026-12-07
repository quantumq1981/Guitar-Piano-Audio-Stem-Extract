import { useEffect, useRef, useState } from 'react';
import type { FrontierSample, StemName } from '@stemsplit/core';
import { canListen, formatClock, liveListenLine, liveListenStatus, productionRate } from '@stemsplit/core';
import { DiskMixerUnavailable, DiskStemPlayer, diskMixerSupported } from '../audio/disk-stem-player.ts';
import type { StemChannelState } from '../audio/mix-logic.ts';
import { runStemFile } from '../inference/device-run-protocol.ts';
import { type RunFrontier, readRunFrontier } from '../platform/live-frontier.ts';
import { MixPresets } from './MixPresets.tsx';
import { Icon } from './ui.tsx';

/** How often the frontier is read off disk (one `getFile()` per stem). */
const POLL_MS = 1_000;
/** How often the transport redraws from the player's clock. */
const CLOCK_MS = 200;

interface Clock {
  readonly position: number;
  readonly playing: boolean;
  readonly available: number;
  readonly failure: string | null;
}

/**
 * Progressive playback on the Working screen: once ~10 s of every stem is on
 * disk, the song can be played (with the quick mixes) while the separation
 * writes the rest. The player reads the files as they grow and waits at the
 * frontier; this card says whether it will catch up and when it is waiting.
 *
 * The run's screen goes away when the run finishes or pauses, and this card
 * with it: the player is closed on unmount, including one still being created.
 */
export function ListenWhileWorking({ directory, stems }: { directory: string; stems: readonly StemName[] }) {
  const [frontier, setFrontier] = useState<RunFrontier | null>(null);
  const samples = useRef<FrontierSample[]>([]);
  const [player, setPlayer] = useState<DiskStemPlayer | null>(null);
  const [opening, setOpening] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [clock, setClock] = useState<Clock>({ position: 0, playing: false, available: 0, failure: null });
  const [channels, setChannels] = useState<Record<string, StemChannelState>>(() =>
    Object.fromEntries(stems.map((s) => [s, { muted: false, soloed: false, gain: 1 }])),
  );
  /** False once unmounted: a player created after that is closed, not shown. */
  const mounted = useRef(true);
  /** Set before the first await of an open, so a second tap is a no-op. */
  const openingRef = useRef(false);
  const playerRef = useRef<DiskStemPlayer | null>(null);

  const names = stems.map(runStemFile);
  const namesKey = names.join('|');

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      const p = playerRef.current;
      playerRef.current = null;
      void p?.close();
    };
  }, []);

  // The frontier, for the button and for the separation's speed.
  useEffect(() => {
    let live = true;
    samples.current = [];
    const tick = async () => {
      const f = await readRunFrontier(directory, namesKey.split('|'));
      if (!live) return;
      setFrontier(f);
      if (f) {
        const list = samples.current;
        list.push({ atSec: performance.now() / 1000, frames: f.frames });
        if (list.length > 120) list.splice(0, list.length - 120);
      }
    };
    void tick();
    const id = setInterval(() => void tick(), POLL_MS);
    return () => {
      live = false;
      clearInterval(id);
    };
  }, [directory, namesKey]);

  useEffect(() => {
    if (!player) return;
    const id = setInterval(() => {
      setClock({ position: player.position, playing: player.playing, available: player.availableFrames, failure: player.failure });
    }, CLOCK_MS);
    return () => clearInterval(id);
  }, [player]);

  useEffect(() => {
    player?.applyMix(channels);
  }, [player, channels]);

  if (!diskMixerSupported()) return null;
  const ready = frontier !== null && canListen(frontier.frames, frontier.totalFrames, frontier.sampleRate);

  const open = async () => {
    if (openingRef.current || playerRef.current) return;
    openingRef.current = true;
    setOpening(true);
    setProblem(null);
    try {
      const p = await DiskStemPlayer.createLive(directory, stems, names);
      if (!mounted.current) {
        await p.close();
        return;
      }
      playerRef.current = p;
      p.applyMix(channels);
      setPlayer(p);
      await p.play();
    } catch (error) {
      if (!mounted.current) return;
      setProblem(
        error instanceof DiskMixerUnavailable && error.reason === 'unreadable'
          ? 'The finished parts could not be read just now. Try again in a moment.'
          : 'This device cannot play the song while it works; the stems open when it finishes.',
      );
    } finally {
      openingRef.current = false;
      if (mounted.current) setOpening(false);
    }
  };

  if (!player) {
    return (
      <section className="card stack listen" aria-label="Listen while it works">
        <button type="button" className="button button--secondary button--wide" disabled={!ready || opening} onClick={() => void open()}>
          <Icon name="play" />
          {opening ? 'Opening…' : 'Listen while it works'}
        </button>
        <p className="fine center">
          {problem ?? (ready ? 'Plays the parts that are done; it waits for the rest.' : 'Ready to play once the first parts are done.')}
        </p>
      </section>
    );
  }

  const sr = player.sampleRate;
  const total = player.totalFrames;
  const produceFps = productionRate(samples.current);
  const status = liveListenStatus({
    availableFrames: Math.max(clock.available, frontier?.frames ?? 0),
    totalFrames: total,
    positionFrames: Math.round(clock.position * sr),
    produceFps,
    playFps: sr,
    sampleRate: sr,
  });
  const readySec = Math.max(clock.available, frontier?.frames ?? 0) / sr;

  return (
    <section className="card stack listen" aria-label="Listen while it works">
      <div className="transport">
        <button
          type="button"
          className="transport__play"
          aria-label={clock.playing ? 'Pause' : 'Play the parts that are done'}
          onClick={() => {
            if (clock.playing) player.pause();
            else void player.play();
          }}
        >
          <Icon name={clock.playing ? 'pause' : 'play'} size={22} />
        </button>
        <input
          type="range"
          min={0}
          max={player.duration || 1}
          step={0.1}
          value={Math.min(clock.position, player.duration || 1)}
          aria-label="Position"
          onChange={(e) => player.seek(Number(e.target.value))}
        />
        <span className="time">
          {formatClock(clock.position)} / {formatClock(readySec)} ready
        </span>
      </div>
      <p className="fine center listen__status" aria-live="polite" data-status={clock.failure ? 'failed' : status.kind}>
        {clock.failure ? 'Playback stopped: a finished part could not be read. The stems open when the separation is done.' : liveListenLine(status)}
      </p>
      <MixPresets stems={stems} channels={channels} onChange={setChannels} />
    </section>
  );
}
