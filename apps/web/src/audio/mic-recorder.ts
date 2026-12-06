/**
 * Microphone capture. Deliberately separate from rendering: MediaRecorder writes the
 * browser's own compressed stream (Opus/WebM in Chromium and Firefox, AAC/MP4 in
 * Safari), which is decoded afterwards like an imported file. Browser voice
 * processing (echo cancellation, noise suppression, AGC) is requested OFF, so the
 * analysis sees the room as it was — the engine's own cleanup is the one applied.
 * No live monitoring: through Bluetooth or a phone speaker it would feed back or lag.
 */
import { MAX_RECORDING_SECONDS } from '@stemsplit/core';

export type RecorderEvent = { kind: 'stopped'; blob: Blob; interrupted: boolean; mimeType: string };

export class MicRecorder {
  #stream: MediaStream | null = null;
  #recorder: MediaRecorder | null = null;
  #ctx: AudioContext | null = null;
  #analyser: AnalyserNode | null = null;
  #chunks: Blob[] = [];
  #startedAt = 0;
  #limitTimer: ReturnType<typeof setTimeout> | null = null;
  #interrupted = false;
  /** Set by cancel(); a start() still waiting on permission then releases what it gets. */
  #cancelled = false;
  #buf = new Float32Array(2048);
  onStop: ((e: RecorderEvent) => void) | null = null;

  static supported(): boolean {
    return typeof navigator !== 'undefined' && !!navigator.mediaDevices?.getUserMedia && typeof MediaRecorder !== 'undefined';
  }

  /** Throws a DOMException-like error whose `name` maps through core `micErrorMessage`. */
  async start(): Promise<void> {
    if (!MicRecorder.supported()) throw Object.assign(new Error('unsupported'), { name: 'unsupported' });
    if (this.#cancelled || this.#stream) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, channelCount: { ideal: 2 } },
    });
    if (this.#cancelled) {
      // Cancelled while the permission prompt was open (screen left): never start capturing.
      stream.getTracks().forEach((t) => t.stop());
      throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    }
    this.#stream = stream;
    try {
      this.#ctx = new AudioContext();
      this.#analyser = this.#ctx.createAnalyser();
      this.#analyser.fftSize = 2048;
      this.#ctx.createMediaStreamSource(this.#stream).connect(this.#analyser);
      // Pulled through a muted gain so every engine renders the analyser (nothing is audible: no monitoring).
      const mute = this.#ctx.createGain();
      mute.gain.value = 0;
      this.#analyser.connect(mute).connect(this.#ctx.destination);
      if (this.#ctx.state !== 'running') void this.#ctx.resume().catch(() => undefined);
      const rec = new MediaRecorder(this.#stream);
      this.#recorder = rec;
      this.#chunks = [];
      rec.ondataavailable = (e) => {
        if (e.data.size > 0) this.#chunks.push(e.data);
      };
      rec.onstop = () => this.#finish(rec.mimeType);
      rec.onerror = () => {
        this.#interrupted = true;
        if (rec.state !== 'inactive') rec.stop();
      };
      for (const track of this.#stream.getAudioTracks()) {
        track.onended = () => {
          // Unplugged, permission revoked, or the OS took the mic: keep what was captured.
          this.#interrupted = true;
          this.stop();
        };
      }
      rec.start(1000); // 1 s slices: an interrupted take still has its audio
      this.#startedAt = performance.now();
      this.#limitTimer = setTimeout(() => this.stop(), MAX_RECORDING_SECONDS * 1000);
    } catch (e) {
      this.#release();
      throw e;
    }
  }

  get elapsedSec(): number {
    return this.#startedAt === 0 ? 0 : (performance.now() - this.#startedAt) / 1000;
  }

  /** Input peak over the last ~43 ms, dBFS (−Infinity when silent or not recording). */
  levelDb(): number {
    const a = this.#analyser;
    if (!a) return Number.NEGATIVE_INFINITY;
    if (this.#buf.length !== a.fftSize) this.#buf = new Float32Array(a.fftSize);
    a.getFloatTimeDomainData(this.#buf);
    let p = 0;
    for (const v of this.#buf) p = Math.max(p, Math.abs(v));
    return p > 0 ? 20 * Math.log10(p) : Number.NEGATIVE_INFINITY;
  }

  stop(): void {
    if (this.#recorder && this.#recorder.state !== 'inactive') this.#recorder.stop();
    else this.#release();
  }

  /** Stops without delivering anything. */
  cancel(): void {
    this.#cancelled = true;
    this.onStop = null;
    this.stop();
  }

  #finish(mimeType: string): void {
    const blob = new Blob(this.#chunks, { type: mimeType || 'audio/webm' });
    const cb = this.onStop;
    const interrupted = this.#interrupted;
    this.#release();
    cb?.({ kind: 'stopped', blob, interrupted, mimeType });
  }

  #release(): void {
    if (this.#limitTimer) clearTimeout(this.#limitTimer);
    this.#limitTimer = null;
    this.#stream?.getTracks().forEach((t) => {
      t.onended = null;
      t.stop();
    });
    this.#stream = null;
    void this.#ctx?.close().catch(() => undefined);
    this.#ctx = null;
    this.#analyser = null;
    this.#recorder = null;
    this.#chunks = [];
    this.#startedAt = 0;
  }
}
