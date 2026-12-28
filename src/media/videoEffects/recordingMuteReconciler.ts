import type { CustomBackgroundItem, VideoEffectsSettings } from "./types";

export interface RecordingMuteEngineLike {
  readonly processedStream: MediaStream | null;
  readonly isPausedForCameraOff: boolean;
  updatePendingSettingsWhilePaused(
    nextSettings: VideoEffectsSettings,
    customBackgrounds?: CustomBackgroundItem[]
  ): void;
  pauseForCameraOff(label?: string): MediaStream | null;
  stop(): void;
}

export interface ReconcileMutedConfigureResult {
  handledAsMuted: boolean;
  keptStream: MediaStream | null;
  action: "continue_active" | "paused_for_recording" | "stopped";
}

/**
 * V812-01 (v0.8.16): Authoritative production helper shared by `App.tsx` (both production
 * effects `useEffect` and `handleApplyVideoEffects`) and automated regression tests.
 *
 * When a pending `engine.configure()` resolves after camera OFF or a host camera block:
 *  - If an active camera recording holds the shared `outputVideoTrack` lock, keeps the
 *    exact same track `live` via `pauseForCameraOff()` with pending settings preserved.
 *  - Otherwise stops processing resources cleanly and clears the processed stream.
 */
export function reconcileMutedConfigureCompletion(params: {
  camMutedNow: boolean;
  effectActive: boolean;
  isCameraRecordingLocked: boolean;
  engine: RecordingMuteEngineLike;
  configuredStream: MediaStream | null;
  latestSettings: VideoEffectsSettings;
  customBackgrounds: CustomBackgroundItem[];
  cameraOffLabel: string;
}): ReconcileMutedConfigureResult {
  if (!params.camMutedNow) {
    return {
      handledAsMuted: false,
      keptStream: params.configuredStream,
      action: "continue_active",
    };
  }
  if (
    params.effectActive &&
    params.isCameraRecordingLocked &&
    (params.engine.processedStream || params.configuredStream)
  ) {
    params.engine.updatePendingSettingsWhilePaused(
      params.latestSettings,
      params.customBackgrounds
    );
    const keptStream = params.engine.isPausedForCameraOff
      ? params.engine.processedStream
      : params.engine.pauseForCameraOff(params.cameraOffLabel);
    if (keptStream) {
      return {
        handledAsMuted: true,
        keptStream,
        action: "paused_for_recording",
      };
    }
  }
  params.engine.stop();
  return {
    handledAsMuted: true,
    keptStream: null,
    action: "stopped",
  };
}
