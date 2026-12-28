export type NoiseSuppressionMode = "auto" | "standard" | "strong" | "off";
export type EffectiveNoiseSuppressionMode = "standard" | "strong" | "off" | "unknown";

export interface AudioProcessingSettings {
  schemaVersion: 1;
  noiseSuppressionMode: NoiseSuppressionMode;
}

export type AudioFallbackReason =
  | "none"
  | "worklet_unsupported"
  | "wasm_unavailable"
  | "wasm_init_failed"
  | "audiocontext_unavailable"
  | "audiocontext_suspended"
  | "native_ns_disable_unsupported"
  | "native_ns_state_unknown"
  | "cpu_budget_exceeded"
  | "track_unavailable";

export interface AudioProcessingRuntimeStatus {
  requestedMode: NoiseSuppressionMode;
  effectiveMode: EffectiveNoiseSuppressionMode;
  echoCancellationApplied: boolean | null;
  nativeNoiseSuppressionApplied: boolean | null;
  autoGainControlApplied: boolean | null;
  workletActive: boolean;
  sampleRate: number;
  inputChannelCount: number;
  addedLatencyMs: number;
  bufferFillSamples: number;
  underrunCount: number;
  overrunCount: number;
  fallbackReason: AudioFallbackReason;
  lastError: string | null;
}

export function createDefaultAudioProcessingSettings(): AudioProcessingSettings {
  return {
    schemaVersion: 1,
    noiseSuppressionMode: "auto",
  };
}

export function createInitialAudioRuntimeStatus(
  requestedMode: NoiseSuppressionMode = "auto"
): AudioProcessingRuntimeStatus {
  return {
    requestedMode,
    effectiveMode: requestedMode === "off" ? "off" : "standard",
    echoCancellationApplied: null,
    nativeNoiseSuppressionApplied: null,
    autoGainControlApplied: null,
    workletActive: false,
    sampleRate: 48_000,
    inputChannelCount: 1,
    addedLatencyMs: 0,
    bufferFillSamples: 0,
    underrunCount: 0,
    overrunCount: 0,
    fallbackReason: "none",
    lastError: null,
  };
}
