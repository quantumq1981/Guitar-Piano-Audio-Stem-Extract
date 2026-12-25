/**
 * Shared types of the adaptive cleanup / enhancement / mastering engine.
 *
 * Everything here is plain data (structured-clone safe) so a Worker can return it
 * unchanged and the UI can render it without knowing any DSP.
 */

/** One recording, planar float32, 1 or 2 channels at one sample rate. */
export interface Recording {
  readonly channels: readonly Float32Array[];
  readonly sampleRate: number;
}

export type FindingId =
  | 'silent'
  | 'too-short'
  | 'clipping'
  | 'clipping-encoded'
  | 'excessive-peaks'
  | 'over-compressed'
  | 'dc-offset'
  | 'rumble'
  | 'hum'
  | 'mud'
  | 'harsh'
  | 'sibilance'
  | 'thin'
  | 'dull'
  | 'band-limited'
  | 'noise'
  | 'noise-unmeasurable'
  | 'wide-dynamics'
  | 'quiet'
  | 'mono-as-stereo'
  | 'polarity'
  | 'one-sided'
  | 'channel-imbalance'
  | 'non-finite';

export type Severity = 'info' | 'minor' | 'major';

/**
 * How a finding was arrived at. `measured`: a direct measurement with a defined
 * threshold (peak, DC, a persistent spectral line). `heuristic`: a comparison with a
 * reference curve or a statistic that real material can legitimately violate.
 */
export type Basis = 'measured' | 'heuristic';

export interface Measurement {
  readonly label: string;
  readonly value: number;
  readonly unit: string;
}

export interface Finding {
  readonly id: FindingId;
  readonly severity: Severity;
  readonly basis: Basis;
  readonly title: string;
  readonly detail: string;
  readonly measurements: readonly Measurement[];
  /** True when the engine has a treatment for it; false means report-only. */
  readonly treatable: boolean;
}

/** Per-octave band levels relative to the 450–2500 Hz reference, dB. */
export interface TonalProfile {
  readonly rumble: number | null;
  readonly low: number | null;
  readonly lowMid: number | null;
  readonly mud: number | null;
  readonly harsh: number | null;
  readonly sibilance: number | null;
  readonly air: number | null;
}

export interface NoiseProfile {
  readonly fftSize: number;
  readonly sampleRate: number;
  /** Mean power per bin (N/2 + 1 bins) of the quietest frames, with the STFT's own window. */
  readonly power: Float32Array;
}

export interface HumEstimate {
  readonly fundamentalHz: 50 | 60;
  /** Harmonics (1-based) whose spectral line stood out; 1 = the fundamental. */
  readonly harmonics: readonly number[];
  /** How far the strongest line stands above the ±2–8 Hz around it, dB. */
  readonly prominenceDb: number;
  /** Fraction of analysed windows in which that line stood out. */
  readonly persistence: number;
  /** RMS level of all the lines found together, dBFS. */
  readonly levelDb: number;
}

export interface AnalysisReport {
  readonly sampleRate: number;
  readonly channelCount: number;
  readonly durationSec: number;
  readonly silent: boolean;
  readonly samplePeakDb: number;
  readonly truePeakDb: number;
  readonly integratedLufs: number | null;
  readonly loudnessRangeLu: number | null;
  /** Peak-to-loudness ratio (true peak − integrated), dB. */
  readonly plrDb: number | null;
  readonly dcOffset: readonly number[];
  readonly clipEvents: number;
  readonly clippedSamples: number;
  /** Longest clipped run in any channel, ms (0 when none). */
  readonly longestClipMs: number;
  /** Clipping that went through a lossy codec afterwards (no exact plateau), or null. Heuristic. */
  /** Share of the active time the 6.5 kHz band stands within `SIBILANT_SHARE.thresholdDb` of the whole signal (0–1). */
  readonly sibilantShare: number;
  readonly lossyClip: { readonly levelRatio: number; readonly prominence: number; readonly share: number } | null;
  /** 10th / 95th percentile of 50 ms frame RMS, dBFS (digital zero excluded). */
  readonly noiseFloorDb: number | null;
  readonly signalLevelDb: number | null;
  /** True when the quiet frames are steady enough to be read as a noise floor. */
  readonly noiseFloorReliable: boolean;
  readonly tonal: TonalProfile;
  readonly hum: HumEstimate | null;
  /** Pearson correlation L/R, null for mono. */
  readonly stereoCorrelation: number | null;
  /** RMS level L − R, dB; null for mono. */
  readonly channelBalanceDb: number | null;
  readonly noiseProfile: NoiseProfile | null;
  readonly findings: readonly Finding[];
}

// ── settings ───────────────────────────────────────────────────────────────

export type EqKind = 'peak' | 'lowshelf' | 'highshelf';

export interface EqBand {
  readonly kind: EqKind;
  readonly freqHz: number;
  readonly gainDb: number;
  readonly q: number;
  /** Which finding the band answers, for the explanation copy. */
  readonly purpose: string;
}

export type StereoMode = 'keep' | 'left-to-both' | 'right-to-both' | 'mono-sum' | 'invert-right';

export interface EnhanceSettings {
  /** Rebuild clipped runs up to `maxRunMs` long (least-squares AR interpolation); longer runs stay as recorded. */
  readonly declip: { readonly enabled: boolean; readonly maxRunMs: number };
  readonly dc: { readonly enabled: boolean };
  readonly highpass: { readonly enabled: boolean; readonly freqHz: number; readonly order: 2 | 4 };
  readonly hum: { readonly enabled: boolean; readonly fundamentalHz: 50 | 60; readonly harmonics: number; readonly q: number };
  readonly denoise: { readonly enabled: boolean; readonly reductionDb: number };
  readonly eq: { readonly enabled: boolean; readonly bands: readonly EqBand[] };
  /** Dynamic de-esser: pulls the band around `freqHz` down only while it dominates (band/full power above `thresholdDb`). */
  readonly deess: { readonly enabled: boolean; readonly freqHz: number; readonly thresholdDb: number; readonly maxReductionDb: number };
  readonly compressor: {
    readonly enabled: boolean;
    readonly thresholdDb: number;
    readonly ratio: number;
    readonly attackMs: number;
    readonly releaseMs: number;
  };
  readonly stereo: { readonly enabled: boolean; readonly mode: StereoMode; readonly width: number };
  /** 0 = only the original, 1 = only the treated chain. Applied before the output stage. */
  readonly mix: { readonly wet: number };
  readonly output: { readonly enabled: boolean; readonly targetLufs: number; readonly ceilingDbtp: number; readonly maxGainDb: number };
}

export type StageId = 'declip' | 'dc' | 'highpass' | 'hum' | 'denoise' | 'eq' | 'deess' | 'compressor' | 'stereo' | 'mix' | 'output';

export interface Explanation {
  readonly stage: StageId;
  readonly text: string;
}

export type PlanPurpose = 'master' | 'pre-separation';

export interface TreatmentPlan {
  readonly purpose: PlanPurpose;
  readonly settings: EnhanceSettings;
  readonly explanations: readonly Explanation[];
  /** Findings the engine deliberately leaves alone, with why. */
  readonly untreated: readonly Explanation[];
}

export interface RenderReport {
  /** Clipped runs rebuilt / left as recorded (longer than the limit, or no usable context). */
  readonly declipRepairedRuns: number;
  readonly declipSkippedRuns: number;
  readonly outputLufs: number | null;
  readonly outputTruePeakDb: number;
  readonly outputGainDb: number;
  readonly limiterMaxReductionDb: number;
  /** Extra whole-file trim applied to meet the true-peak ceiling, dB (≤ 0). */
  readonly safetyTrimDb: number;
  readonly compressorMaxReductionDb: number;
  /** Largest de-esser reduction of the sibilant band, dB (≥ 0). */
  readonly deessMaxReductionDb: number;
  readonly ceilingDbtp: number;
}

export interface RenderResult {
  readonly channels: Float32Array[];
  readonly report: RenderReport;
}
