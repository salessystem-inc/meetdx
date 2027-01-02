import { findBuiltinBackground } from "./builtinBackgrounds";
import {
  computeVisualSettingsRevisionKey,
  normalizeVideoEffectsSettings,
  type CustomBackgroundsLoadStatus,
  type PreviewRenderStatus,
  type RenderedFrameInfo,
  type SubjectTrackingStatus,
  type VideoEffectsSettings,
  type VideoEffectsTelemetry,
} from "./types";

export interface DiagnosticsEnvironmentInput {
  appVersion: string;
  runtime: "desktop" | "web";
  os: string;
}

export interface DiagnosticsSubjectSummary {
  mode: "primary" | "all";
  status: SubjectTrackingStatus;
  observedSubjectCount: number | null;
  retainedSubjectCount: number | null;
  selectionRevision: number;
  backend: string | null;
  processingMs: number | null;
  errorCode: string | null;
}

export interface ApplyOutcomeDiagnostic {
  status: "idle" | "pending" | "applied" | "applied_no_face" | "rejected" | "cancelled" | "deferred";
  reason: string | null;
  applyRequestId: number | null;
  cameraSourceEpoch: number | null;
  occurredAtMs: number | null;
}

export interface EffectsDiagnosticsInput {
  environment: DiagnosticsEnvironmentInput;
  selectedSettings: VideoEffectsSettings;
  previewRenderStatus: PreviewRenderStatus;
  compareMode: boolean;
  activeRequestSeq: number;
  appliedMatchesSelection: boolean;
  customBackgroundsStatus: CustomBackgroundsLoadStatus;
  previewTelemetry: VideoEffectsTelemetry | null;
  appliedTelemetry: VideoEffectsTelemetry | null;
  renderedFrame: RenderedFrameInfo | null;
  selectionRevision: number;
  cameraSourceEpoch?: number | null;
  applyOutcome?: ApplyOutcomeDiagnostic | null;
  subjectSummary?: Partial<DiagnosticsSubjectSummary> | null;
}

export function sanitizeDiagnosticMessage(raw: string | null | undefined): string | null {
  if (!raw || typeof raw !== "string") return null;
  const cleaned = raw
    .replace(/https?:\/\/\S+/gi, "[redacted-url]")
    .replace(/data:image\/[a-z0-9.+-]+;base64,[a-z0-9+/=]+/gi, "[redacted-data-url]")
    .replace(/[A-Za-z]:\\[^\s"']+/g, "[redacted-path]")
    .replace(/\/(?:Users|home|var|tmp|mnt|Volumes|opt|etc)\/[^\s"']+/g, "[redacted-path]")
    .replace(/(?:token|secret|key|password|authorization)\s*[:=]\s*[^\s,;]+/gi, "[redacted-secret]")
    .trim();
  return cleaned.length > 160 ? `${cleaned.slice(0, 157)}...` : cleaned || null;
}

function summarizeBackgroundSelection(
  effect: VideoEffectsSettings["effect"],
  backgroundId: string | null
): { kind: "none" | "builtin" | "custom"; builtinId: string | null; hasSelected: boolean } {
  if (effect !== "virtual_background" || !backgroundId) {
    return { kind: "none", builtinId: null, hasSelected: false };
  }
  const builtin = findBuiltinBackground(backgroundId);
  if (builtin) {
    return { kind: "builtin", builtinId: builtin.id, hasSelected: true };
  }
  return { kind: "custom", builtinId: null, hasSelected: true };
}

function buildEnginePipelineSection(
  tm: VideoEffectsTelemetry | null,
  renderedFrame: RenderedFrameInfo | null,
  fallbackSubjectMode: "primary" | "all" | null,
  fallbackEpoch: number | null,
  capturedAtMs: number
): Record<string, unknown> {
  if (!tm && !renderedFrame) {
    return {
      present: false,
      phase: null,
      requestId: null,
      frameId: null,
      targetAcceptedFrameId: null,
      cameraSourceEpoch: fallbackEpoch,
      selectionRevision: null,
      handoffNonce: null,
      subjectStatus: null,
      observedSubjectCount: null,
      retainedSubjectCount: null,
      primaryMaskCoverage: null,
      reselectionRequired: null,
      effectiveFps: null,
      avgInferenceMs: null,
      avgCompositeMs: null,
      maskSourceAgeMs: null,
      faceSourceAgeMs: null,
      backend: null,
      errorCode: null,
    };
  }
  const renderedBg = summarizeBackgroundSelection(
    tm?.effect ?? renderedFrame?.effect ?? "none",
    renderedFrame?.backgroundId ?? tm?.renderedBackgroundId ?? null
  );
  const effectiveSubjectStatus = renderedFrame?.primarySubjectStatus ?? tm?.primarySubjectStatus ?? null;
  const telemetryMatchesRenderedFrame =
    !renderedFrame ||
    tm?.frameId === undefined ||
    (tm.frameId === renderedFrame.frameId &&
      (tm.primarySubjectStatus === undefined || tm.primarySubjectStatus === renderedFrame.primarySubjectStatus));
  const resolvedObservedCount =
    renderedFrame?.observedSubjectCount !== undefined
      ? renderedFrame.observedSubjectCount
      : telemetryMatchesRenderedFrame && tm?.observedSubjectCount !== undefined
        ? tm.observedSubjectCount
        : null;
  const resolvedRetainedCount =
    renderedFrame?.retainedSubjectCount !== undefined
      ? renderedFrame.retainedSubjectCount
      : telemetryMatchesRenderedFrame && tm?.retainedSubjectCount !== undefined
        ? tm.retainedSubjectCount
        : effectiveSubjectStatus === "lost"
          ? 0
          : null;
  const resolvedMaskCoverage =
    renderedFrame?.primaryMaskCoverage !== undefined
      ? renderedFrame.primaryMaskCoverage
      : telemetryMatchesRenderedFrame && tm?.primaryMaskCoverage !== undefined
        ? tm.primaryMaskCoverage
        : effectiveSubjectStatus === "lost"
          ? 0
          : null;
  const resolvedReselectionReq =
    renderedFrame?.reselectionRequired !== undefined
      ? renderedFrame.reselectionRequired
      : telemetryMatchesRenderedFrame && tm?.reselectionRequired !== undefined
        ? tm.reselectionRequired
        : null;
  const resolvedHasTarget =
    renderedFrame?.hasResolvedTarget !== undefined
      ? renderedFrame.hasResolvedTarget
      : telemetryMatchesRenderedFrame && tm?.hasResolvedTarget !== undefined
        ? tm.hasResolvedTarget
        : null;

  return {
    present: true,
    phase: tm?.phase ?? null,
    effect: tm?.effect ?? renderedFrame?.effect ?? null,
    detectionMode: tm?.detectionMode ?? renderedFrame?.detectionMode ?? null,
    renderedBackground: renderedBg,
    requestId: renderedFrame?.requestId ?? tm?.requestId ?? null,
    frameId: renderedFrame?.frameId ?? tm?.frameId ?? null,
    telemetryFrameId: tm?.frameId ?? null,
    telemetryFrameLag:
      (renderedFrame?.frameId ?? tm?.frameId) != null && tm?.frameId != null
        ? Math.max(0, (renderedFrame?.frameId ?? tm.frameId)! - tm.frameId)
        : null,
    telemetryCapturedAtMs: tm?.telemetryCapturedAtMs ?? null,
    telemetryAgeMs:
      tm?.telemetryCapturedAtMs != null ? Math.max(0, capturedAtMs - tm.telemetryCapturedAtMs) : null,
    targetAcceptedFrameId: tm?.targetAcceptedFrameId ?? null,
    cameraSourceEpoch: tm?.cameraSourceEpoch ?? fallbackEpoch,
    selectionRevision: renderedFrame?.selectionRevision ?? tm?.selectionRevision ?? null,
    handoffNonce: tm?.handoffNonce ?? null,
    subjectMode:
      tm?.recognizeOtherPeople !== undefined
        ? (tm.recognizeOtherPeople ? "all" : "primary")
        : fallbackSubjectMode,
    hasResolvedTarget: resolvedHasTarget,
    subjectStatus: effectiveSubjectStatus,
    observedSubjectCount: resolvedObservedCount,
    retainedSubjectCount: resolvedRetainedCount,
    primaryMaskCoverage: resolvedMaskCoverage,
    reselectionRequired: resolvedReselectionReq,
    outputWidth: renderedFrame?.width ?? tm?.outputWidth ?? null,
    outputHeight: renderedFrame?.height ?? tm?.outputHeight ?? null,
    processingWidth: renderedFrame?.processingWidth ?? tm?.processingWidth ?? null,
    processingHeight: renderedFrame?.processingHeight ?? tm?.processingHeight ?? null,
    tierIndex: tm?.tierIndex ?? null,
    maskWidth: tm?.maskWidth ?? null,
    maskHeight: tm?.maskHeight ?? null,
    frameSkip: tm?.frameSkip ?? null,
    beautyInterval: tm?.beautyInterval ?? null,
    effectiveFps: tm?.effectiveFps ?? null,
    avgInferenceMs: tm?.avgInferenceMs ?? null,
    avgCompositeMs: tm?.avgCompositeMs ?? null,
    p50FrameMs: tm?.p50FrameMs ?? null,
    p95FrameMs: tm?.p95FrameMs ?? null,
    captureToPublishMs: tm?.captureToPublishMs ?? null,
    maskSourceAgeMs: tm?.maskSourceAgeMs ?? null,
    faceSourceAgeMs: tm?.faceSourceAgeMs ?? null,
    faceDetectedCount: tm?.faceDetectedCount ?? null,
    appearanceStatus: tm?.appearanceStatus ?? null,
    appearanceExecutedThisFrame: tm?.appearanceExecutedThisFrame ?? null,
    appearanceBranch: tm?.appearanceBranch ?? null,
    appearanceRoi: tm?.appearanceRoi ?? null,
    primarySubjectBackend: tm?.primarySubjectBackend ?? null,
    primarySubjectMs: tm?.primarySubjectMs ?? null,
    stageTimings: tm?.stageTimings ?? null,
    backend: tm?.backend ?? null,
    gpuSkipReason: sanitizeDiagnosticMessage(tm?.gpuSkipReason),
    gpuFallbackReason: sanitizeDiagnosticMessage(tm?.gpuFallbackReason),
    sharedInferenceHit: tm?.sharedInferenceHit ?? null,
    sharedInferenceHits: tm?.sharedInferenceHits ?? null,
    sharedCacheLastReason: sanitizeDiagnosticMessage(tm?.sharedCacheLastReason),
    foregroundRgbScale: tm?.foregroundRgbScale ?? null,
    engineRunEpoch: tm?.engineRunEpoch ?? null,
    targetAcceptedRunEpoch: tm?.targetAcceptedRunEpoch ?? null,
    targetAcceptedResetGeneration: tm?.targetAcceptedResetGeneration ?? null,
    trackerResetGeneration: tm?.trackerResetGeneration ?? null,
    lastResetReason: sanitizeDiagnosticMessage(tm?.lastResetReason),
    lastTransitionReason: sanitizeDiagnosticMessage(tm?.lastTransitionReason),
    firstLostLockEvent: tm?.firstLostLockEvent ?? null,
    firstReselectionLockEvent: tm?.firstReselectionLockEvent ?? null,
    recentSubjectTransitions: tm?.recentSubjectTransitions ?? null,
    recentBystanderEvents: tm?.recentBystanderEvents ?? null,
    lastMatchDiagnostics: tm?.lastMatchDiagnostics ?? null,
    semanticForegroundPx: tm?.semanticForegroundPx ?? null,
    primaryForegroundPx: tm?.primaryForegroundPx ?? null,
    primaryForegroundGe110Px: tm?.primaryForegroundGe110Px ?? null,
    hardExclusionPx: tm?.hardExclusionPx ?? null,
    pendingAnchorDiag: tm?.pendingAnchorDiag ?? null,
    lastConfigurePath: tm?.lastConfigurePath ?? null,
    maskOverlapRatio: tm?.maskOverlapRatio ?? null,
    confirmedBystanderCount: tm?.confirmedBystanderCount ?? null,
    tentativeBystanderCount: tm?.tentativeBystanderCount ?? null,
    degradedReason: sanitizeDiagnosticMessage(tm?.degradedReason),
    errorCode: sanitizeDiagnosticMessage(tm?.primarySubjectErrorCode ?? tm?.lastFaceError),
  };
}

export function buildEffectsDiagnosticsSnapshot(input: EffectsDiagnosticsInput): Record<string, unknown> {
  const norm = normalizeVideoEffectsSettings(input.selectedSettings);
  const visualRevision = computeVisualSettingsRevisionKey(norm);

  const telemetrySource: "preview" | "applied" | "none" = input.previewTelemetry
    ? "preview"
    : input.appliedTelemetry
      ? "applied"
      : "none";
  const activeTm = input.previewTelemetry ?? input.appliedTelemetry ?? null;
  const renderedFrame = telemetrySource === "preview" ? input.renderedFrame : null;

  const renderedBg = summarizeBackgroundSelection(
    activeTm?.effect ?? renderedFrame?.effect ?? "none",
    renderedFrame?.backgroundId ?? activeTm?.renderedBackgroundId ?? null
  );
  const selectedBg = summarizeBackgroundSelection(norm.effect, norm.backgroundId);
  const redactedVisualRevision =
    selectedBg.kind === "custom"
      ? computeVisualSettingsRevisionKey({ ...norm, backgroundId: "<custom>" })
      : visualRevision;

  const subjectMode: "primary" | "all" = norm.recognizeOtherPeople ? "all" : "primary";
  const fallbackEpoch = input.cameraSourceEpoch ?? null;
  const capturedAtMs = Date.now();
  const previewSection = buildEnginePipelineSection(
    input.previewTelemetry,
    input.renderedFrame,
    subjectMode,
    fallbackEpoch,
    capturedAtMs
  );
  const productionSection = buildEnginePipelineSection(
    input.appliedTelemetry,
    null,
    null,
    fallbackEpoch,
    capturedAtMs
  );
  const activeSection = telemetrySource === "preview" ? previewSection : productionSection;

  const tmSubjectStatus: SubjectTrackingStatus =
    input.subjectSummary?.status ??
    (activeSection.subjectStatus as SubjectTrackingStatus | null) ??
    (norm.recognizeOtherPeople ? "off" : "acquiring");

  const observedCount =
    input.subjectSummary?.observedSubjectCount !== undefined
      ? input.subjectSummary.observedSubjectCount
      : activeSection.observedSubjectCount !== undefined
        ? (activeSection.observedSubjectCount as number | null)
        : null;
  const retainedCount =
    input.subjectSummary?.retainedSubjectCount !== undefined
      ? input.subjectSummary.retainedSubjectCount
      : activeSection.retainedSubjectCount !== undefined
        ? (activeSection.retainedSubjectCount as number | null)
        : null;
  const primaryCoverage =
    activeSection.primaryMaskCoverage !== undefined
      ? (activeSection.primaryMaskCoverage as number | null)
      : null;

  return {
    schemaVersion: 2,
    capturedAtMs,
    environment: {
      appVersion: input.environment.appVersion,
      runtime: input.environment.runtime,
      os: input.environment.os,
    },
    selectedSettings: {
      schemaVersion: norm.schemaVersion,
      visualRevision: redactedVisualRevision,
      effect: norm.effect,
      detectionMode: norm.detectionMode,
      recognizeOtherPeople: norm.recognizeOtherPeople,
      blurPreset: norm.blurPreset,
      blurIntensity: norm.blurIntensity,
      background: selectedBg,
      quality: norm.quality,
      appearanceEnabled: norm.appearance.enabled,
      appearanceStrength: norm.appearance.strength,
      lowLightMode: norm.lowLight.mode,
      lowLightStrength: norm.lowLight.strength,
      autoFramingEnabled: norm.autoFraming.enabled,
      autoFramingMaxZoom: norm.autoFraming.maxZoom,
      rememberSettings: norm.rememberSettings,
    },
    preview: previewSection,
    production: productionSection,
    applyOutcome: input.applyOutcome
      ? {
          status: input.applyOutcome.status,
          reason: sanitizeDiagnosticMessage(input.applyOutcome.reason),
          applyRequestId: input.applyOutcome.applyRequestId,
          cameraSourceEpoch: input.applyOutcome.cameraSourceEpoch,
          occurredAtMs: input.applyOutcome.occurredAtMs,
        }
      : {
          status: "idle",
          reason: null,
          applyRequestId: null,
          cameraSourceEpoch: fallbackEpoch,
          occurredAtMs: null,
        },
    // Legacy summary sections kept for backward compatibility (strictly separated source)
    runtime: {
      source: telemetrySource,
      requestId: renderedFrame?.requestId ?? activeTm?.requestId ?? null,
      frameId: renderedFrame?.frameId ?? activeTm?.frameId ?? null,
      phase: activeTm?.phase ?? null,
      effect: activeTm?.effect ?? null,
      detectionMode: activeTm?.detectionMode ?? null,
      renderedBackground: renderedBg,
      outputWidth: renderedFrame?.width ?? activeTm?.outputWidth ?? null,
      outputHeight: renderedFrame?.height ?? activeTm?.outputHeight ?? null,
      effectiveFps: activeTm?.effectiveFps ?? null,
      avgInferenceMs: activeTm?.avgInferenceMs ?? null,
      avgCompositeMs: activeTm?.avgCompositeMs ?? null,
      p50FrameMs: activeTm?.p50FrameMs ?? null,
      p95FrameMs: activeTm?.p95FrameMs ?? null,
      maskSourceAgeMs: activeTm?.maskSourceAgeMs ?? null,
      faceSourceAgeMs: activeTm?.faceSourceAgeMs ?? null,
      faceDetectedCount: activeTm?.faceDetectedCount ?? null,
      faceDelegate: activeTm?.faceDelegate ?? null,
      appearanceStatus: activeTm?.appearanceStatus ?? null,
      chromaKeyMatchedRatio:
        activeTm?.chromaKeyMatchedRatio !== undefined
          ? Math.round(activeTm.chromaKeyMatchedRatio * 1000) / 1000
          : null,
      degradedReason: sanitizeDiagnosticMessage(activeTm?.degradedReason),
      lastFaceError: sanitizeDiagnosticMessage(activeTm?.lastFaceError),
      backend: activeTm?.backend ?? null,
    },
    display: {
      previewRenderStatus: input.previewRenderStatus,
      compareMode: input.compareMode,
      activeRequestSeq: input.activeRequestSeq,
      previewMatchesSelection: input.appliedMatchesSelection,
      appliedMatchesSelection: input.appliedMatchesSelection,
      customBackgroundsStatus: input.customBackgroundsStatus,
      renderedSettingsMatchesSelection:
        renderedFrame?.settingsKey ? renderedFrame.settingsKey === visualRevision : null,
      firstRenderedFrameAtMs: activeTm?.firstRenderedFrameAtMs ?? null,
      lastRenderedFrameAtMs: renderedFrame?.renderedAtMs ?? activeTm?.lastRenderedFrameAtMs ?? null,
    },
    subjectSelection: {
      mode: subjectMode,
      status: tmSubjectStatus,
      observedSubjectCount: observedCount,
      retainedSubjectCount: retainedCount,
      primaryMaskCoverage: primaryCoverage,
      selectionRevision: input.subjectSummary?.selectionRevision ?? input.selectionRevision,
      backend: input.subjectSummary?.backend ?? activeTm?.primarySubjectBackend ?? null,
      processingMs: input.subjectSummary?.processingMs ?? activeTm?.primarySubjectMs ?? null,
      errorCode: sanitizeDiagnosticMessage(
        input.subjectSummary?.errorCode ?? activeTm?.primarySubjectErrorCode ?? null
      ),
    },
  };
}

export function serializeEffectsDiagnostics(input: EffectsDiagnosticsInput): string {
  return JSON.stringify(buildEffectsDiagnosticsSnapshot(input), null, 2);
}
