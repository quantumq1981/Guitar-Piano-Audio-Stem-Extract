/**
 * Harness for scripts/e2e/stem-mixer.mjs: the real StemMixer (the in-memory
 * mixer used for server stems and desktop device runs) over a real StemPlayer
 * holding four synthetic 20 s stems at 120 BPM in 4/4, with a chord change
 * every bar so a beat tracker can find the downbeats. The chords are A–F♯m–D–E
 * (I–vi–IV–V in A major), and a vocal line holds each chord's top note an octave
 * up, so the key estimate and the vocal presets have something to work on.
 * Dev server only.
 */
import { createRoot } from 'react-dom/client';
import type { StemName } from '@stemsplit/core';
import { StemPlayer } from '../src/audio/stem-player.ts';
import { StemMixer } from '../src/components/StemMixer.tsx';
import '../src/styles.css';

const rate = 44_100;
const seconds = 20;
const frames = rate * seconds;
const period = (60 / 120) * rate;

function render(fn: (k: number) => number): [Float32Array, Float32Array] {
  const x = new Float32Array(frames);
  for (let k = 0; k < frames; k++) x[k] = fn(k);
  return [x, x.slice()];
}

const kick = (k: number) => {
  const beat = Math.floor(k / period);
  const t = (k - beat * period) / rate;
  const amp = beat % 4 === 0 ? 0.9 : 0.5;
  return t < 0.15 ? amp * Math.exp(-t * 30) * Math.sin(2 * Math.PI * (50 + 100 * Math.exp(-t * 40)) * t) : 0;
};
const roots = [110, 92.5, 73.4, 82.4];
const bass = (k: number) => 0.3 * Math.sin((2 * Math.PI * roots[Math.floor(k / (4 * period)) % 4]! * k) / rate);
const progression = [[220, 277.2, 329.6], [185, 220, 277.2], [146.8, 185, 220], [164.8, 207.7, 246.9]];
const chords = (k: number) => {
  const bar = Math.floor(k / (4 * period));
  const t = (k - bar * 4 * period) / rate;
  return 0.09 * Math.min(1, t * 50) * Math.exp(-t * 0.8) * progression[bar % 4]!.reduce((sum, f) => sum + Math.sin((2 * Math.PI * f * k) / rate), 0);
};

const vocals = (k: number) => {
  const bar = Math.floor(k / (4 * period));
  const t = (k - bar * 4 * period) / rate;
  const top = progression[bar % 4]![2]! * 2;
  return 0.06 * Math.min(1, t * 20) * Math.exp(-t * 0.5) * Math.sin((2 * Math.PI * top * k) / rate);
};

const player = new StemPlayer();
const stems: StemName[] = ['drums', 'bass', 'other', 'vocals'];
player.setStem('drums', ...render(kick));
player.setStem('bass', ...render(bass));
player.setStem('other', ...render(chords));
player.setStem('vocals', ...render(vocals));
(globalThis as { __harness?: unknown }).__harness = { player };

createRoot(document.getElementById('root')!).render(<StemMixer player={player} stems={stems} baseName="Harness" />);
