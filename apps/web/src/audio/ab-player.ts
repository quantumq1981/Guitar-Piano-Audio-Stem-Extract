/**
 * Before/after player. Both versions start on the same `AudioContext` clock at the
 * same offset and run together; A/B only moves two gains (15 ms ramps), so switching
 * is instant and sample-aligned — the renderer adds no latency, so the versions line
 * up exactly. "Match loudness" turns the louder version down to the other's
 * integrated loudness so the comparison is not won by level alone.
 */
export type Side = 'original' | 'enhanced';

export class AbPlayer {
  readonly #ctx: AudioContext;
  readonly #gains: Record<Side, GainNode>;
  #buffers: Partial<Record<Side, AudioBuffer>> = {};
  #sources: AudioBufferSourceNode[] = [];
  #side: Side = 'original';
  #trim: Record<Side, number> = { original: 1, enhanced: 1 };
  #startCtxTime = 0;
  #startOffset = 0;
  #playing = false;
  onEnded: (() => void) | null = null;

  constructor() {
    this.#ctx = new AudioContext({ latencyHint: 'playback' });
    this.#gains = { original: this.#ctx.createGain(), enhanced: this.#ctx.createGain() };
    for (const g of Object.values(this.#gains)) g.connect(this.#ctx.destination);
    this.#applyGains(0);
  }

  get context(): AudioContext {
    return this.#ctx;
  }
  get playing(): boolean {
    return this.#playing;
  }
  get side(): Side {
    return this.#side;
  }
  get duration(): number {
    return this.#buffers.original?.duration ?? 0;
  }
  get position(): number {
    if (!this.#playing) return this.#startOffset;
    return Math.min(this.duration, this.#startOffset + (this.#ctx.currentTime - this.#startCtxTime));
  }

  setBuffer(side: Side, buffer: AudioBuffer | null): void {
    const wasPlaying = this.#playing;
    const at = this.position;
    if (wasPlaying) this.#stopSources();
    if (buffer) this.#buffers[side] = buffer;
    else delete this.#buffers[side];
    if (!this.#buffers[this.#side]) this.#side = 'original';
    this.#applyGains(0);
    if (wasPlaying) void this.play(at);
  }

  /** Linear trims per side (loudness match); 1 = as rendered. */
  setTrims(trims: Record<Side, number>): void {
    this.#trim = trims;
    this.#applyGains(0.015);
  }

  setSide(side: Side): void {
    if (!this.#buffers[side]) return;
    this.#side = side;
    this.#applyGains(0.015);
  }

  async play(from = this.position): Promise<void> {
    if (!this.#buffers.original) return;
    this.#stopSources();
    // A tap must reach resume() before iOS will start audio; bounded so a context that never starts cannot hang us.
    if (this.#ctx.state !== 'running') await Promise.race([this.#ctx.resume(), new Promise((r) => setTimeout(r, 1500))]);
    const offset = Math.min(Math.max(0, from), Math.max(0, this.duration - 0.01));
    const when = this.#ctx.currentTime + 0.03;
    for (const side of ['original', 'enhanced'] as const) {
      const buf = this.#buffers[side];
      if (!buf) continue;
      const src = this.#ctx.createBufferSource();
      src.buffer = buf;
      src.connect(this.#gains[side]);
      src.start(when, offset);
      if (side === 'original') {
        src.onended = () => {
          if (this.#sources.includes(src) && this.#playing) {
            this.#playing = false;
            this.#startOffset = 0;
            this.#sources = [];
            this.onEnded?.();
          }
        };
      }
      this.#sources.push(src);
    }
    this.#startCtxTime = when;
    this.#startOffset = offset;
    this.#playing = true;
  }

  pause(): void {
    if (!this.#playing) return;
    this.#startOffset = this.position;
    this.#stopSources();
    this.#playing = false;
  }

  seek(sec: number): void {
    const t = Math.min(Math.max(0, sec), this.duration);
    if (this.#playing) void this.play(t);
    else this.#startOffset = t;
  }

  #applyGains(ramp: number): void {
    const now = this.#ctx.currentTime;
    for (const side of ['original', 'enhanced'] as const) {
      const g = this.#gains[side].gain;
      const target = side === this.#side ? this.#trim[side] : 0;
      g.cancelScheduledValues(now);
      if (ramp > 0) {
        g.setValueAtTime(g.value, now);
        g.linearRampToValueAtTime(target, now + ramp);
      } else g.value = target;
    }
  }

  #stopSources(): void {
    for (const s of this.#sources) {
      s.onended = null;
      try {
        s.stop();
      } catch {
        /* never started */
      }
      s.disconnect();
    }
    this.#sources = [];
  }

  dispose(): void {
    this.#stopSources();
    this.#playing = false;
    this.#buffers = {};
    for (const g of Object.values(this.#gains)) g.disconnect();
    void this.#ctx.close().catch(() => undefined);
  }
}
