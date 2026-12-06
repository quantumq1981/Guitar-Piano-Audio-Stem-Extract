/** Messages between the enhancement screen and `enhance.worker.ts`. All plain data. */
import type { AnalysisReport, EnhanceSettings, RenderReport, StageId } from '@stemsplit/core';

export type EnhanceRequest =
  | { readonly type: 'load'; readonly id: number; readonly channels: Float32Array[]; readonly sampleRate: number }
  | { readonly type: 'analyze'; readonly id: number }
  | { readonly type: 'render'; readonly id: number; readonly settings: EnhanceSettings };

export type EnhanceResponse =
  | { readonly type: 'loaded'; readonly id: number }
  | { readonly type: 'analysis'; readonly id: number; readonly report: AnalysisReport }
  | { readonly type: 'progress'; readonly id: number; readonly fraction: number; readonly stage: StageId }
  | { readonly type: 'rendered'; readonly id: number; readonly channels: Float32Array[]; readonly report: RenderReport }
  | { readonly type: 'error'; readonly id: number; readonly message: string };
