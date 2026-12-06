/**
 * Runs core's analysis and render off the main thread. Holds the original recording
 * (transferred in once) and its analysis, so a re-render only sends settings.
 */
import type { AnalysisReport, Recording } from '@stemsplit/core';
import { analyzeRecording, renderEnhancement } from '@stemsplit/core';
import type { EnhanceRequest, EnhanceResponse } from './enhance-protocol.ts';

let recording: Recording | null = null;
let report: AnalysisReport | null = null;

const post = (msg: EnhanceResponse, transfer: Transferable[] = []) => (self as unknown as Worker).postMessage(msg, transfer);

self.onmessage = (e: MessageEvent<EnhanceRequest>) => {
  const msg = e.data;
  try {
    switch (msg.type) {
      case 'load':
        recording = { channels: msg.channels, sampleRate: msg.sampleRate };
        report = null;
        post({ type: 'loaded', id: msg.id });
        break;
      case 'analyze':
        if (!recording) throw new Error('No recording loaded');
        report = analyzeRecording(recording);
        post({ type: 'analysis', id: msg.id, report });
        break;
      case 'render': {
        if (!recording) throw new Error('No recording loaded');
        const out = renderEnhancement(recording, msg.settings, report?.noiseProfile ?? null, (fraction, stage) => post({ type: 'progress', id: msg.id, fraction, stage }));
        post({ type: 'rendered', id: msg.id, channels: out.channels, report: out.report }, out.channels.map((c) => c.buffer));
        break;
      }
    }
  } catch (err) {
    const message = err instanceof RangeError && /allocation|memory/i.test(err.message)
      ? 'Ran out of memory while processing. Try a shorter recording.'
      : err instanceof Error ? err.message : String(err);
    post({ type: 'error', id: msg.id, message });
  }
};
