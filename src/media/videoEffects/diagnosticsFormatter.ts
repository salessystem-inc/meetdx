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
  // D07: Never leak raw custom background IDs inside serialized diagnostics visualRevision!
  const redactedVisualRevision =
    selectedBg.kind === "custom"
      ? computeVisualSettingsRevisionKey({ ...norm, backgroundId: "<custom>" })
      : visualRevision;

  const subjectMode: "primary" | "all" = norm.recognizeOtherPeople ? "all" : "primary";
  const tmSubjectStatus: SubjectTrackingStatus =
    input.subjectSummary?.status ??
    activeTm?.primarySubjectStatus ??
    (norm.recognizeOtherPeople ? "off" : "acquiring");

  const observedCount =
    input.subjectSummary?.observedSubjectCount !== undefined
      ? input.subjectSummary.observedSubjectCount
      : activeTm?.observedSubjectCount !== undefined
        ? activeTm.observedSubjectCount
        : null;
  const retainedCount =
    input.subjectSummary?.retainedSubjectCount !== undefined
      ? input.subjectSummary.retainedSubjectCount
      : activeTm?.retainedSubjectCount !== undefined
        ? activeTm.retainedSubjectCount
        : null;

  return {
    schemaVersion: 1,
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
