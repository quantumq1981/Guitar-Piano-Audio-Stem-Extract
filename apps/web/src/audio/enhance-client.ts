/** Promise wrapper over `enhance.worker.ts`. One worker per loaded recording; `dispose()` frees it. */
import type { AnalysisReport, EnhanceSettings, RenderReport, StageId } from '@stemsplit/core';
import type { EnhanceRequest, EnhanceResponse } from './enhance-protocol.ts';

type Pending = { resolve: (r: EnhanceResponse) => void; reject: (e: Error) => void; onProgress: ((f: number, s: StageId) => void) | undefined };
/** `Omit` that distributes over the request union. */
type WithoutId<T> = T extends unknown ? Omit<T, 'id'> : never;

export class EnhanceClient {
  readonly #worker: Worker;
  readonly #pending = new Map<number, Pending>();
  #next = 1;
  #dead: Error | null = null;

  constructor() {
    this.#worker = new Worker(new URL('./enhance.worker.ts', import.meta.url), { type: 'module', name: 'stemsplit-enhance' });
    this.#worker.onmessage = (e: MessageEvent<EnhanceResponse>) => {
      const msg = e.data;
      const p = this.#pending.get(msg.id);
      if (!p) return;
      if (msg.type === 'progress') return p.onProgress?.(msg.fraction, msg.stage);
      this.#pending.delete(msg.id);
      if (msg.type === 'error') p.reject(new Error(msg.message));
      else p.resolve(msg);
    };
    this.#worker.onerror = (e) => this.#fail(new Error(e.message || 'The processing worker crashed (often: out of memory).'));
  }

  #fail(err: Error): void {
    this.#dead = err;
    for (const p of this.#pending.values()) p.reject(err);
    this.#pending.clear();
  }

  #send(req: WithoutId<EnhanceRequest>, transfer: Transferable[] = [], onProgress?: Pending['onProgress']): Promise<EnhanceResponse> {
    if (this.#dead) return Promise.reject(this.#dead);
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, onProgress });
      this.#worker.postMessage({ ...req, id }, transfer);
    });
  }

  /** Transfers `channels` to the worker: the caller must not use them afterwards. */
  async load(channels: Float32Array[], sampleRate: number): Promise<void> {
    await this.#send({ type: 'load', channels, sampleRate }, channels.map((c) => c.buffer));
  }

  async analyze(): Promise<AnalysisReport> {
    const r = await this.#send({ type: 'analyze' });
    if (r.type !== 'analysis') throw new Error('unexpected reply');
    return r.report;
  }

  async render(settings: EnhanceSettings, onProgress?: (f: number, s: StageId) => void): Promise<{ channels: Float32Array[]; report: RenderReport }> {
    const r = await this.#send({ type: 'render', settings }, [], onProgress);
    if (r.type !== 'rendered') throw new Error('unexpected reply');
    return { channels: r.channels, report: r.report };
  }

  dispose(): void {
    this.#worker.terminate();
    this.#fail(new Error('disposed'));
  }
}
