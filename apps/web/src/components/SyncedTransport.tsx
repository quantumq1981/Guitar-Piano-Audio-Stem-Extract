import { formatClock } from '@stemsplit/core';
import type { DiskStemPlayer } from '../audio/disk-stem-player.ts';
import type { DiskMixerClock } from '../audio/use-disk-mixer.ts';
import type { Practice } from '../audio/use-practice.ts';
import { Icon } from './ui.tsx';

/** Play/pause and position for a `DiskStemPlayer`, on its shared clock. */
export function SyncedTransport({ player, clock, practice, playLabel = 'Play all stems' }: {
  player: DiskStemPlayer;
  clock: DiskMixerClock;
  practice: Practice;
  playLabel?: string;
}) {
  return (
    <div className="transport card">
      <button
        type="button"
        className="transport__play"
        aria-label={clock.playing ? 'Pause' : playLabel}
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
        max={clock.duration || 1}
        step={0.1}
        value={Math.min(clock.position, clock.duration || 1)}
        aria-label="Position"
        onChange={(e) => practice.seek(Number(e.target.value))}
      />
      <span className="time">
        {formatClock(clock.position)} / {formatClock(clock.duration)}
      </span>
    </div>
  );
}
