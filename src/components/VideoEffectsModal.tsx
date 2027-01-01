import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { MessageKey } from "../i18n/messages";
import type {
  AudioFallbackReason,
  AudioProcessingRuntimeStatus,
  AudioProcessingSettings,
  NoiseSuppressionMode,
} from "../media/audio/audioTypes";
import { createDefaultAudioProcessingSettings } from "../media/audio/audioTypes";
import { isCameraRecordingAudioModeToggleBlocked } from "../media/audio/MicAudioProcessor";
import { writeClipboardText } from "../media/clipboard";
import { isTauriRuntime } from "../media/platformMedia";
import {
  PRE_CALL_MIC_TEST_DEFAULT_SEC,
  PreCallMicTestController,
  type PreCallMicTestSnapshot,
} from "../media/audio/PreCallMicTestController";
import { blurIntensityToPreset, blurPresetToIntensity } from "../media/videoEffects/BackgroundBlur";
import {
  BUILTIN_BACKGROUNDS,
  DEFAULT_VIRTUAL_BACKGROUND_ID,
  findBuiltinBackground,
} from "../media/videoEffects/builtinBackgrounds";
import {
  areVideoEffectsSettingsEqual,
  CHROMA_PRESET_HEX,
  computeVisualSettingsRevisionKey,
  createDefaultChromaKeySettings,
  createDefaultVideoEffectsSettings,
  getActiveChromaHex,
  isEffectActive,
  isSolidBackdropChromaActive,
  needsAppearanceEnhancement,
  needsAutoFraming,
  normalizeVideoEffectsSettings,
  type BlurPreset,
  type BuiltinBackgroundSubcategory,
  type ChromaKeyColorPreset,
  type CustomBackgroundItem,
  type CustomBackgroundsLoadStatus,
  type LowLightMode,
  type PreviewRenderStatus,
  type ProcessingQualityMode,
  type RenderedFrameInfo,
  type VideoEffectsSettings,
  type VideoEffectsTelemetry,
} from "../media/videoEffects/types";
import {
  serializeEffectsDiagnostics,
  type ApplyOutcomeDiagnostic,
} from "../media/videoEffects/diagnosticsFormatter";
import {
  DisplayDeadlineTracker,
  evaluateCompareFrameResult,
  getFirstLiveVideoTrackId,
  VideoElementPresentationTracker,
} from "../media/videoEffects/previewDisplayAttempt";
import type {
  ApplySubjectSnapshot,
  LiveProductionSubjectObservation,
  PrimarySubjectCoordinator,
} from "../media/videoEffects/primarySubjectCoordinator";
import type { PrimarySubjectSelectionIntent } from "../media/videoEffects/PrimarySubjectTracker";
import {
  isCameraRecordingEffectToggleBlocked,
  VideoEffectsEngine,
} from "../media/videoEffects/VideoEffectsEngine";
import {
  CheckIcon,
  CopyIcon,
  EditIcon,
  ImagePlusIcon,
  MicIcon,
  PipetteIcon,
  RefreshIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TrashIcon,
  UsersIcon,
  VideoOffIcon,
  XIcon,
} from "./Icons";

export interface VideoEffectsModalProps {
  open: boolean;
  inCall: boolean;
  rawCameraStream: MediaStream | null;
  effectiveMicTrack?: MediaStreamTrack | null;
  cameraOff: boolean;
  micLevel?: number;
  appliedSettings: VideoEffectsSettings;
  appliedAudioSettings?: AudioProcessingSettings;
  audioRuntimeStatus?: AudioProcessingRuntimeStatus | null;
  effectsTelemetry?: VideoEffectsTelemetry | null;
  activeBackgroundId?: string | null;
  isRecordingCamera?: boolean;
  customBackgrounds: ReadonlyArray<CustomBackgroundItem>;
  customBackgroundsStatus?: CustomBackgroundsLoadStatus;
  customBackgroundsError?: string;
  subjectCoordinator?: PrimarySubjectCoordinator | null;
  getLiveProductionSubject?: () => LiveProductionSubjectObservation | null;
  applyOutcome?: ApplyOutcomeDiagnostic | null;
  appVersion?: string;
  runtimeOs?: string;
  initialTab?: "video" | "audio";
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  onClose: () => void;
  onApply: (
    nextSettings: VideoEffectsSettings,
    applySubject?: ApplySubjectSnapshot | null
  ) => Promise<void> | void;
  onApplyAudio?: (nextAudio: AudioProcessingSettings) => Promise<void> | void;
  onAddBackgroundFiles: (files: File[]) => Promise<{ added: CustomBackgroundItem[]; errors: string[] }>;
  onRenameBackground: (id: string, newName: string) => Promise<void>;
  onDeleteBackgrounds: (ids: string[]) => Promise<void>;
  onRetryLoadBackgrounds?: () => Promise<void> | void;
}

function getLiveVideoTrackSignature(stream: MediaStream | null): string {
  if (!stream || typeof stream.getVideoTracks !== "function") return "";
  const liveIds = stream
    .getVideoTracks()
    .filter((tr) => tr.readyState === "live")
    .map((tr) => tr.id || "video");
  return liveIds.join(",");
}

interface VideoFrameCallbackMetaLike {
  presentationTime?: number;
  expectedDisplayTime?: number;
  mediaTime?: number;
  presentedFrames?: number;
}

type VideoElWithRvfc = HTMLVideoElement & {
  requestVideoFrameCallback?: (cb: (now: number, meta?: VideoFrameCallbackMetaLike) => void) => number;
  cancelVideoFrameCallback?: (handle: number) => void;
};

const VISIBLE_PREVIEW_DISPLAY_TIMEOUT_MS = 10_000;
// v0.10.10: Run modal open/close session initialization synchronously before paint in browser/jsdom
// so immediate clicks right after modal open can never race against passive `useEffect` resets.
const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

function fallbackReasonToKey(reason: AudioFallbackReason): MessageKey | null {
  switch (reason) {
    case "wasm_unavailable": return "audioNsFallbackWasmUnavailable";
    case "wasm_init_failed": return "audioNsFallbackWasmInit";
    case "native_ns_disable_unsupported": return "audioNsFallbackNativeNs";
    case "native_ns_state_unknown": return "audioNsFallbackNativeUnknown";
    case "worklet_unsupported": return "audioNsFallbackUnsupported";
    case "cpu_budget_exceeded": return "audioNsFallbackCpu";
    case "track_unavailable": return "audioNsFallbackTrack";
    default: return null;
  }
}

export const VideoEffectsModal: React.FC<VideoEffectsModalProps> = ({
  open,
  inCall,
  rawCameraStream,
  effectiveMicTrack = null,
  cameraOff,
  micLevel = 0,
  appliedSettings,
  appliedAudioSettings,
  audioRuntimeStatus = null,
  effectsTelemetry = null,
  activeBackgroundId = null,
  isRecordingCamera = false,
  customBackgrounds,
  customBackgroundsStatus = "ready",
  customBackgroundsError = "",
  subjectCoordinator = null,
  getLiveProductionSubject,
  applyOutcome = null,
  appVersion = "0.10.19",
  runtimeOs = "web",
  initialTab = "video",
  t,
  onClose,
  onApply,
  onApplyAudio,
  onAddBackgroundFiles,
  onRenameBackground,
  onDeleteBackgrounds,
  onRetryLoadBackgrounds,
}) => {
  const effectiveAppliedAudio = useMemo(
    () => appliedAudioSettings ?? createDefaultAudioProcessingSettings(),
    [appliedAudioSettings]
  );
  const normalizedAppliedSettings = useMemo(
    () => normalizeVideoEffectsSettings(appliedSettings),
    [appliedSettings]
  );

  const [activeTab, setActiveTab] = useState<"video" | "audio">(initialTab);
  const [draft, setDraft] = useState<VideoEffectsSettings>(() =>
    normalizeVideoEffectsSettings(appliedSettings)
  );
  const [draftAudio, setDraftAudio] = useState<AudioProcessingSettings>(() => ({
    ...effectiveAppliedAudio,
  }));
  const [explicitVideoReset, setExplicitVideoReset] = useState(false);
  const [explicitAudioReset, setExplicitAudioReset] = useState(false);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [eyedropperActive, setEyedropperActive] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedBgIds, setSelectedBgIds] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [busyUpload, setBusyUpload] = useState(false);
  const [busyDeleteCount, setBusyDeleteCount] = useState(0);
  const [applying, setApplying] = useState(false);
  const [localError, setLocalError] = useState("");
  const [playbackError, setPlaybackError] = useState("");
  const [previewFaceStatus, setPreviewFaceStatus] = useState<string | null>(null);
  const [previewTelemetry, setPreviewTelemetry] = useState<VideoEffectsTelemetry | null>(null);
  const [previewStream, setPreviewStream] = useState<MediaStream | null>(null);
  const [previewRenderStatus, setPreviewRenderStatus] = useState<PreviewRenderStatus>(
    cameraOff || !rawCameraStream
      ? "no_camera"
      : isEffectActive(normalizedAppliedSettings)
        ? "preparing"
        : "off"
  );
  const [renderedFrame, setRenderedFrame] = useState<RenderedFrameInfo | null>(null);
  const [appliedPreviewKey, setAppliedPreviewKey] = useState<string>("");
  const [videoPlaybackState, setVideoPlaybackState] = useState<"idle" | "playing" | "failed">("idle");
  const [videoTrackSig, setVideoTrackSig] = useState<string>(() =>
    getLiveVideoTrackSignature(rawCameraStream)
  );
  const [previewRetryNonce, setPreviewRetryNonce] = useState(0);
  const [activeRequestSeq, setActiveRequestSeq] = useState(0);
  const [diagnosticsOpen, setDiagnosticsOpen] = useState(false);
  const [copyStatus, setCopyStatus] = useState<"idle" | "copying" | "copied" | "error">("idle");
  const [manualCopyText, setManualCopyText] = useState<string | null>(null);
  const [selectingPrimarySubject, setSelectingPrimarySubject] = useState(false);
  const [draftSelectionIntent, setDraftSelectionIntent] =
    useState<PrimarySubjectSelectionIntent | null>(null);
  const [initialCommittedSelRev, setInitialCommittedSelRev] = useState(0);
  const [bgCategoryFilter, setBgCategoryFilter] = useState<"all" | "business" | "home" | "simple">("all");
  const [bgSubcategoryFilter, setBgSubcategoryFilter] = useState<"all" | BuiltinBackgroundSubcategory>("all");
  const [micTestSnap, setMicTestSnap] = useState<PreCallMicTestSnapshot>({
    phase: "idle",
    elapsedSec: 0,
    maxSec: PRE_CALL_MIC_TEST_DEFAULT_SEC,
    playbackUrl: null,
    effectiveMode: "standard",
    error: null,
  });

  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const compareBeforeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const compareAfterCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const compareRawBeforeVideoRef = useRef<HTMLVideoElement | null>(null);
  const compareRawAfterVideoRef = useRef<HTMLVideoElement | null>(null);
  const eyedropperRawCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewEngineRef = useRef<VideoEffectsEngine | null>(null);
  const micTestCtrlRef = useRef<PreCallMicTestController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const wasOpenRef = useRef(false);
  const modalSessionGenRef = useRef(0);
  const applyingRef = useRef(false);
  applyingRef.current = applying;
  const busyUploadRef = useRef(false);
  busyUploadRef.current = busyUpload;
  const busyDeleteCountRef = useRef(0);
  const draftEditRevRef = useRef(0);
  const previewSeqRef = useRef(0);
  const failedRequestSeqRef = useRef<number | null>(null);
  const activePreviewKeyRef = useRef("");
  const appliedPreviewKeyRef = useRef("");
  const presentationTrackerRef = useRef<VideoElementPresentationTracker | null>(null);
  if (!presentationTrackerRef.current) {
    presentationTrackerRef.current = new VideoElementPresentationTracker();
  }
  const displayDeadlineRef = useRef<DisplayDeadlineTracker | null>(null);
  if (!displayDeadlineRef.current) {
    displayDeadlineRef.current = new DisplayDeadlineTracker();
  }
  const customBackgroundsRef = useRef(customBackgrounds);
  customBackgroundsRef.current = customBackgrounds;
  const tRef = useRef(t);
  tRef.current = t;
  const compareOriginalRef = useRef(compareOriginal);
  compareOriginalRef.current = compareOriginal;
  const copyOpGenRef = useRef(0);
  const copyResetTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const manualCopyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const lastRetryNonceRef = useRef(0);
  const lastKnownVirtualBgIdRef = useRef<string | null>(appliedSettings.backgroundId);

  if (!micTestCtrlRef.current) {
    micTestCtrlRef.current = new PreCallMicTestController((snap) => setMicTestSnap(snap));
  }

  useIsomorphicLayoutEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      previewEngineRef.current?.setCompareCanvases(null, null);
      previewEngineRef.current?.setEyedropperRawCanvas(null);
      previewEngineRef.current?.dispose();
      previewEngineRef.current = null;
      micTestCtrlRef.current?.discard();
      setPreviewStream(null);
      setCompareOriginal(false);
      setEyedropperActive(false);
      setSelectMode(false);
      setSelectedBgIds([]);
      setExplicitVideoReset(false);
      setExplicitAudioReset(false);
      applyingRef.current = false;
      setApplying(false);
      setLocalError("");
      setPlaybackError("");
      setPreviewFaceStatus(null);
      setPreviewTelemetry(null);
      setRenderedFrame(null);
      setAppliedPreviewKey("");
      appliedPreviewKeyRef.current = "";
      activePreviewKeyRef.current = "";
      failedRequestSeqRef.current = null;
      presentationTrackerRef.current?.clearAll();
      displayDeadlineRef.current?.reset();
      copyOpGenRef.current += 1;
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
      subjectCoordinator?.cancelPreviewDraft();
      setDiagnosticsOpen(false);
      setCopyStatus("idle");
      setManualCopyText(null);
      setSelectingPrimarySubject(false);
      setDraftSelectionIntent(null);
      setBgCategoryFilter("all");
      setBgSubcategoryFilter("all");
      setActiveRequestSeq(0);
      modalSessionGenRef.current += 1;
      setPreviewRenderStatus("no_camera");
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      modalSessionGenRef.current += 1;
      const initialNormalized = normalizeVideoEffectsSettings(appliedSettings);
      if (initialNormalized.backgroundId) {
        lastKnownVirtualBgIdRef.current = initialNormalized.backgroundId;
      }
      setActiveTab(initialTab);
      setDraft(initialNormalized);
      setDraftAudio({ ...effectiveAppliedAudio });
      setCompareOriginal(false);
      setEyedropperActive(false);
      setSelectMode(false);
      setSelectedBgIds([]);
      setExplicitVideoReset(false);
      setExplicitAudioReset(false);
      setLocalError("");
      setPlaybackError("");
      setPreviewFaceStatus(null);
      setPreviewTelemetry(null);
      setRenderedFrame(null);
      setAppliedPreviewKey("");
      appliedPreviewKeyRef.current = "";
      activePreviewKeyRef.current = "";
      failedRequestSeqRef.current = null;
      presentationTrackerRef.current?.clearAll();
      displayDeadlineRef.current?.reset();
      copyOpGenRef.current += 1;
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
      setDiagnosticsOpen(false);
      setCopyStatus("idle");
      setManualCopyText(null);
      setSelectingPrimarySubject(false);
      setBgCategoryFilter("all");
      setBgSubcategoryFilter("all");
      if (subjectCoordinator) {
        const started = subjectCoordinator.beginPreviewDraft(getLiveProductionSubject?.() ?? null);
        setDraftSelectionIntent(started);
        setInitialCommittedSelRev(subjectCoordinator.committedIntent.selectionRevision);
      } else {
        setDraftSelectionIntent(null);
        setInitialCommittedSelRev(0);
      }
      setActiveRequestSeq(0);
    }
  }, [open, initialTab, appliedSettings, effectiveAppliedAudio, subjectCoordinator, getLiveProductionSubject]);

  // Discard any pre-call mic loopback when entering a call
  useEffect(() => {
    if (inCall) {
      micTestCtrlRef.current?.discard();
    }
  }, [inCall]);

  // M823-03 (v0.8.24): Observe live video tracks on rawCameraStream (addtrack/removetrack/ended)
  useEffect(() => {
    const syncSig = () => {
      setVideoTrackSig(getLiveVideoTrackSignature(rawCameraStream));
    };
    syncSig();
    if (!rawCameraStream) return;
    const tracks =
      typeof rawCameraStream.getVideoTracks === "function" ? rawCameraStream.getVideoTracks() : [];
    const bindTrackEnded = (tr: MediaStreamTrack) => {
      tr.addEventListener?.("ended", syncSig);
    };
    const unbindTrackEnded = (tr: MediaStreamTrack) => {
      tr.removeEventListener?.("ended", syncSig);
    };
    for (const tr of tracks) bindTrackEnded(tr);
    const onStreamTrackChange = () => {
      syncSig();
      if (typeof rawCameraStream.getVideoTracks === "function") {
        for (const tr of rawCameraStream.getVideoTracks()) bindTrackEnded(tr);
      }
    };
    rawCameraStream.addEventListener?.("addtrack", onStreamTrackChange);
    rawCameraStream.addEventListener?.("removetrack", onStreamTrackChange);
    return () => {
      rawCameraStream.removeEventListener?.("addtrack", onStreamTrackChange);
      rawCameraStream.removeEventListener?.("removetrack", onStreamTrackChange);
      if (typeof rawCameraStream.getVideoTracks === "function") {
        for (const tr of rawCameraStream.getVideoTracks()) unbindTrackEnded(tr);
      }
    };
  }, [rawCameraStream]);

  // M823-05 (v0.8.24): Invalidate deleted custom background from lastKnownVirtualBgIdRef when list is ready
  useEffect(() => {
    if (customBackgroundsStatus !== "ready") return;
    const cur = lastKnownVirtualBgIdRef.current;
    if (cur && !findBuiltinBackground(cur) && !customBackgrounds.some((b) => b.id === cur)) {
      lastKnownVirtualBgIdRef.current = null;
    }
  }, [customBackgrounds, customBackgroundsStatus]);

  const normalizedDraft = useMemo(() => normalizeVideoEffectsSettings(draft), [draft]);
  const liveVideoTrackSig = useMemo(
    () => videoTrackSig || getLiveVideoTrackSignature(rawCameraStream),
    [videoTrackSig, rawCameraStream]
  );
  const hasLiveCamera = Boolean(!cameraOff && rawCameraStream && liveVideoTrackSig.length > 0);
  const effectActive = isEffectActive(normalizedDraft);
  const solidBackdropOn = isSolidBackdropChromaActive(normalizedDraft);
  const visualSettingsKey = useMemo(
    () => computeVisualSettingsRevisionKey(normalizedDraft),
    [normalizedDraft]
  );
  const displayModeKey = compareOriginal ? "compare" : eyedropperActive ? "eyedropper" : "single";
  const activeSelectionRevision = draftSelectionIntent?.selectionRevision ?? 0;
  // M823-01, M823-02 & v0.9.0 (3.6 item 6): Covers visual settings + live track sig + display target + explicit selectionRevision + retry
  // (NEVER includes per-frame bbox/motion updates so 10s display deadline is never reset by normal tracking!)
  const draftPreviewKey = useMemo(
    () =>
      `${visualSettingsKey}#${liveVideoTrackSig}#${displayModeKey}#s${activeSelectionRevision}#${previewRetryNonce}`,
    [visualSettingsKey, liveVideoTrackSig, displayModeKey, activeSelectionRevision, previewRetryNonce]
  );

  // M826-02 (v0.8.27): Keep engine's custom backgrounds catalog fresh WITHOUT restarting configure() or invalidating display deadlines!
  useEffect(() => {
    previewEngineRef.current?.setCustomBackgrounds(customBackgrounds);
  }, [customBackgrounds]);

  const isSelectedCustomBgId = Boolean(
    normalizedDraft.effect === "virtual_background" &&
      normalizedDraft.backgroundId &&
      !findBuiltinBackground(normalizedDraft.backgroundId)
  );
  const selectedCustomBgItem = useMemo(() => {
    if (!isSelectedCustomBgId || !normalizedDraft.backgroundId) return null;
    return customBackgrounds.find((b) => b.id === normalizedDraft.backgroundId) ?? null;
  }, [isSelectedCustomBgId, normalizedDraft.backgroundId, customBackgrounds]);
  const selectedCustomBgExists = !isSelectedCustomBgId || Boolean(selectedCustomBgItem);
  const selectedCustomBgContentSig = selectedCustomBgItem
    ? `${selectedCustomBgItem.id}|${selectedCustomBgItem.dataUrl.length}|${selectedCustomBgItem.dataUrl.slice(0, 32)}|${selectedCustomBgItem.dataUrl.slice(-32)}`
    : "";
  const effectiveSelectedCustomBgStatus: CustomBackgroundsLoadStatus = isSelectedCustomBgId
    ? customBackgroundsStatus
    : "ready";
  const effectiveSelectedCustomBgError = isSelectedCustomBgId ? customBackgroundsError : "";

  // v0.8.20: Preview engine ALWAYS reflects the real normalizedDraft (compare is strictly a display toggle!)
  useEffect(() => {
    if (!open) return;

    const forceRetry = lastRetryNonceRef.current !== previewRetryNonce;
    lastRetryNonceRef.current = previewRetryNonce;

    if (!hasLiveCamera || !rawCameraStream) {
      previewEngineRef.current?.stop();
      setPreviewStream(null);
      setPreviewRenderStatus("no_camera");
      setVideoPlaybackState("idle");
      setAppliedPreviewKey("");
      appliedPreviewKeyRef.current = "";
      activePreviewKeyRef.current = "";
      setRenderedFrame(null);
      setPlaybackError("");
      setCompareOriginal(false);
      setEyedropperActive(false);
      return;
    }

    if (!effectActive) {
      previewEngineRef.current?.stop();
      setPreviewStream(rawCameraStream);
      setPreviewRenderStatus("off");
      setVideoPlaybackState("idle");
      setAppliedPreviewKey("");
      appliedPreviewKeyRef.current = "";
      activePreviewKeyRef.current = "";
      setRenderedFrame(null);
      setPreviewFaceStatus(null);
      setPlaybackError("");
      setEyedropperActive(false);
      return;
    }

    if (isSelectedCustomBgId && !selectedCustomBgExists) {
      if (effectiveSelectedCustomBgStatus === "loading") {
        setPreviewRenderStatus("preparing");
        return;
      }
      previewEngineRef.current?.stop();
      setPreviewStream(null);
      setRenderedFrame(null);
      setAppliedPreviewKey("");
      appliedPreviewKeyRef.current = "";
      displayDeadlineRef.current?.reset();
      setPreviewRenderStatus("failed");
      setLocalError(
        effectiveSelectedCustomBgStatus === "failed"
          ? effectiveSelectedCustomBgError || tRef.current("effectsCustomBgLoadFailed")
          : tRef.current("effectsCustomBgMissingNotice")
      );
      return;
    }

    const myPreviewSeq = ++previewSeqRef.current;
    setActiveRequestSeq(myPreviewSeq);
    failedRequestSeqRef.current = null;
    activePreviewKeyRef.current = draftPreviewKey;
    if (forceRetry || appliedPreviewKeyRef.current !== draftPreviewKey) {
      setPreviewRenderStatus("preparing");
    }
    setLocalError("");
    setPlaybackError("");

    const markCurrentRequestFailed = (errMsg?: string) => {
      failedRequestSeqRef.current = previewSeqRef.current;
      appliedPreviewKeyRef.current = "";
      setAppliedPreviewKey("");
      displayDeadlineRef.current?.reset();
      if (errMsg) setLocalError(errMsg);
      setPreviewRenderStatus("failed");
    };

    if (!previewEngineRef.current) {
      const created = new VideoEffectsEngine({
        isPreview: true,
        callbacks: {
          onPhaseChange: (phase) => {
            if (previewEngineRef.current === created && phase === "failed_closed") {
              markCurrentRequestFailed();
            }
          },
          onFailure: (info) => {
            if (previewEngineRef.current === created) {
              markCurrentRequestFailed(info.message);
            }
          },
          onCompareDisplayFailure: (info) => {
            // M826-03 (v0.8.27): Surface compare canvas draw failure immediately without tearing down production/borrowed tracks!
            if (
              previewEngineRef.current !== created ||
              !compareOriginalRef.current ||
              info.requestId !== previewSeqRef.current
            ) {
              return;
            }
            markCurrentRequestFailed(tRef.current("effectsCompareDrawFailed"));
          },
          onOptionalStageDegraded: (info) => {
            if (previewEngineRef.current === created && info.stage === "face_tracker") {
              setPreviewFaceStatus(info.reason);
            }
          },
          onTelemetry: (tm) => {
            if (previewEngineRef.current === created) {
              setPreviewTelemetry(tm);
              setPreviewFaceStatus(tm.lastFaceError ?? null);
            }
          },
          onFrameRendered: (info) => {
            // M825-02 (v0.8.26): NEVER allow a failed or non-active engine/request to resurrect applied status!
            if (
              previewEngineRef.current !== created ||
              created.currentPhase !== "active" ||
              info.requestId !== previewSeqRef.current ||
              failedRequestSeqRef.current === info.requestId
            ) {
              return;
            }
            setRenderedFrame(info);
            // M106-03 & v0.10.11: Sync draft observation ONLY for definitive `"tracking"` or `"lost"` states!
            // NEVER overwrite a healthy handoff anchor with `null` during `"acquiring"` (grace/partial-mask wait),
            // `"off"` (`recognizeOtherPeople` ON), or `"unsupported"`, which would falsely latch `preserveLostLock: true`.
            if (
              subjectCoordinator &&
              (info.primarySubjectStatus === "tracking" || info.primarySubjectStatus === "lost")
            ) {
              subjectCoordinator.updateDraftObservedAnchor(
                info.primarySubjectStatus === "tracking" ? created.currentPrimarySubjectAnchor : null,
                info.primarySubjectStatus === "tracking" ? created.currentPrimarySubjectColorHist : null
              );
            }
            // M826-03 (v0.8.27): Evaluate compare canvas draw status (initial & post-success)!
            const compareDecision = evaluateCompareFrameResult({
              isCompareMode: compareOriginalRef.current,
              alreadyAppliedForAttempt:
                appliedPreviewKeyRef.current.length > 0 &&
                appliedPreviewKeyRef.current === activePreviewKeyRef.current,
              paintedToCompareCanvases: info.paintedToCompareCanvases,
              compareCanvasesAttached: info.compareCanvasesAttached,
              compareDrawError: info.compareDrawError,
            });
            if (compareDecision === "confirm_applied") {
              const matchedKey = activePreviewKeyRef.current;
              appliedPreviewKeyRef.current = matchedKey;
              setAppliedPreviewKey(matchedKey);
              setPreviewRenderStatus("applied");
            } else if (compareDecision === "fail_compare") {
              markCurrentRequestFailed(tRef.current("effectsCompareDrawFailed"));
            }
          },
        },
      });
      previewEngineRef.current = created;
    }

    const engine = previewEngineRef.current;
    const latestBgs = customBackgroundsRef.current;
    engine.setCustomBackgrounds(latestBgs);
    void engine
      .configure(rawCameraStream, normalizedDraft, latestBgs, {
        requestId: myPreviewSeq,
        forceReconfigure: forceRetry,
        selectionIntent: draftSelectionIntent,
      })
      .then((out) => {
        if (previewSeqRef.current !== myPreviewSeq) return;
        setPreviewStream(out);
        setPreviewFaceStatus(engine.currentFaceTrackerStatus);
        if (engine.currentPhase === "failed_closed") {
          markCurrentRequestFailed();
        }
      });

    return () => {
      previewSeqRef.current += 1;
    };
  }, [
    open,
    hasLiveCamera,
    rawCameraStream,
    normalizedDraft,
    effectActive,
    isSelectedCustomBgId,
    selectedCustomBgExists,
    selectedCustomBgContentSig,
    effectiveSelectedCustomBgStatus,
    effectiveSelectedCustomBgError,
    draftPreviewKey,
    draftSelectionIntent,
    previewRetryNonce,
  ]);

  // Attach synchronized compare / eyedropper canvases to the preview engine
  useEffect(() => {
    const engine = previewEngineRef.current;
    if (!open || !hasLiveCamera || !engine) return;
    if (compareOriginal && effectActive) {
      engine.setCompareCanvases(compareBeforeCanvasRef.current, compareAfterCanvasRef.current);
      engine.setEyedropperRawCanvas(null);
    } else if (!compareOriginal && (eyedropperActive || selectingPrimarySubject) && effectActive) {
      engine.setCompareCanvases(null, null);
      engine.setEyedropperRawCanvas(eyedropperRawCanvasRef.current);
    } else {
      engine.setCompareCanvases(null, null);
      engine.setEyedropperRawCanvas(null);
    }
  }, [open, hasLiveCamera, compareOriginal, eyedropperActive, selectingPrimarySubject, effectActive, previewStream, previewRetryNonce]);

  // Attach single-view or all-OFF compare <video> streams with explicit play() state & failure propagation (M823-01)
  useEffect(() => {
    if (!open || !hasLiveCamera) return;
    let cancelled = false;
    const attachAndPlay = (
      el: HTMLVideoElement | null,
      stream: MediaStream | null,
      trackPlaybackState: boolean
    ) => {
      if (!el) return;
      if (el.srcObject !== stream) {
        el.srcObject = stream;
      }
      if (!stream) {
        if (trackPlaybackState) setVideoPlaybackState("idle");
        return;
      }
      if (trackPlaybackState) setVideoPlaybackState("idle");
      void Promise.resolve(el.play()).then(
        () => {
          if (cancelled) return;
          setPlaybackError("");
          if (trackPlaybackState) setVideoPlaybackState("playing");
        },
        (err) => {
          if (cancelled) return;
          console.warn("[MeetDX] Preview video play() failed:", err);
          setPlaybackError(t("effectsPreviewPlayFailed"));
          if (trackPlaybackState) {
            failedRequestSeqRef.current = previewSeqRef.current;
            setVideoPlaybackState("failed");
            setAppliedPreviewKey("");
            appliedPreviewKeyRef.current = "";
            setPreviewRenderStatus("failed");
          }
        }
      );
    };

    if (compareOriginal) {
      if (!effectActive) {
        attachAndPlay(compareRawBeforeVideoRef.current, rawCameraStream, false);
        attachAndPlay(compareRawAfterVideoRef.current, rawCameraStream, false);
      }
    } else if ((!eyedropperActive && !selectingPrimarySubject) || !effectActive) {
      attachAndPlay(previewVideoRef.current, previewStream, effectActive);
    }

    return () => {
      cancelled = true;
    };
  }, [open, hasLiveCamera, compareOriginal, eyedropperActive, selectingPrimarySubject, effectActive, previewStream, rawCameraStream, activeTab, previewRetryNonce, t]);

  // M825-01, M826-02 & M826-03 (v0.8.27): Non-extendable absolute display deadline per draftPreviewKey.
  // Covers BOTH single `<video>` AND compare mode, and preserves original `deadlineAt` across same-key request refreshes!
  useEffect(() => {
    const tracker = displayDeadlineRef.current;
    if (!tracker) return;
    if (!open || !hasLiveCamera || !effectActive || eyedropperActive || selectingPrimarySubject) {
      tracker.reset();
      return;
    }
    if (previewRenderStatus === "failed" || Boolean(playbackError)) {
      tracker.reset();
      return;
    }
    if (previewRenderStatus === "applied" && appliedPreviewKey === draftPreviewKey) {
      tracker.reset();
      return;
    }
    const { remainingMs } = tracker.getOrCreateRemainingMs(
      draftPreviewKey,
      Date.now(),
      VISIBLE_PREVIEW_DISPLAY_TIMEOUT_MS
    );
    const attemptSeq = previewSeqRef.current;
    const isCompareAttempt = compareOriginal;
    const timer = setTimeout(() => {
      if (
        previewSeqRef.current !== attemptSeq ||
        appliedPreviewKeyRef.current === draftPreviewKey ||
        failedRequestSeqRef.current === attemptSeq
      ) {
        return;
      }
      failedRequestSeqRef.current = attemptSeq;
      tracker.reset();
      if (isCompareAttempt) {
        setLocalError(tRef.current("effectsCompareDrawFailed"));
      } else {
        setPlaybackError(tRef.current("effectsPreviewPlayFailed"));
      }
      setAppliedPreviewKey("");
      appliedPreviewKeyRef.current = "";
      setPreviewRenderStatus("failed");
    }, remainingMs);

    return () => {
      clearTimeout(timer);
    };
  }, [
    open,
    hasLiveCamera,
    effectActive,
    compareOriginal,
    eyedropperActive,
    selectingPrimarySubject,
    draftPreviewKey,
    activeRequestSeq,
    appliedPreviewKey,
    previewRenderStatus,
    playbackError,
  ]);

  // M825-01 & M825-02 (v0.8.26): Confirm visible presentation on `<video>` (or eyedropper raw canvas) AFTER
  // engine rendered a frame matching the CURRENT healthy (requestId, visualSettingsKey) AND playback resolved!
  useEffect(() => {
    if (!open || !hasLiveCamera || !effectActive) return;
    if (compareOriginal) return; // Compare mode confirms directly when both canvases are painted
    if (previewRenderStatus === "failed" || videoPlaybackState === "failed" || Boolean(playbackError)) {
      return;
    }
    const currentSeq = previewSeqRef.current;
    if (failedRequestSeqRef.current === currentSeq) return;
    if (previewEngineRef.current?.currentPhase !== "active") return;
    if (!renderedFrame) return;
    if (
      renderedFrame.requestId !== currentSeq ||
      (renderedFrame.settingsKey && renderedFrame.settingsKey !== visualSettingsKey)
    ) {
      return;
    }
    if (appliedPreviewKeyRef.current === draftPreviewKey) return;

    if (eyedropperActive || selectingPrimarySubject) {
      if (eyedropperRawCanvasRef.current && previewEngineRef.current?.hasRawSampleFrame) {
        appliedPreviewKeyRef.current = draftPreviewKey;
        setAppliedPreviewKey(draftPreviewKey);
        setPreviewRenderStatus("applied");
      }
      return;
    }

    const videoEl = previewVideoRef.current as VideoElWithRvfc | null;
    if (!videoEl || !previewStream || videoEl.srcObject !== previewStream) return;
    if (videoPlaybackState !== "playing") return;

    let cancelled = false;
    let rvfcHandle: number | null = null;
    const tracker = presentationTrackerRef.current;
    const presentationIdentity = {
      stream: previewStream,
      outputTrackId: getFirstLiveVideoTrackId(previewStream),
      sourceTrackSig: liveVideoTrackSig,
      retryNonce: previewRetryNonce,
    };
    // M826-01 (v0.8.27): Baseline is scoped strictly to THIS `<video>` DOM element + stream/track/retry generation!
    const baselinePresentedFrames = tracker ? tracker.getBaseline(videoEl, presentationIdentity) : -1;

    const isStillHealthyCurrentAttempt = (): boolean =>
      !cancelled &&
      previewVideoRef.current === videoEl &&
      previewSeqRef.current === currentSeq &&
      failedRequestSeqRef.current !== currentSeq &&
      previewEngineRef.current?.currentPhase === "active" &&
      videoEl.srcObject === previewStream;

    const cleanup = () => {
      if (rvfcHandle !== null && typeof videoEl.cancelVideoFrameCallback === "function") {
        try {
          videoEl.cancelVideoFrameCallback(rvfcHandle);
        } catch {
          // ignore
        }
        rvfcHandle = null;
      }
      videoEl.removeEventListener("loadeddata", onFallbackFrameEvent);
      videoEl.removeEventListener("playing", onFallbackFrameEvent);
      videoEl.removeEventListener("timeupdate", onFallbackFrameEvent);
    };

    const confirmVisible = (presentedFrames?: number) => {
      if (!isStillHealthyCurrentAttempt()) return;
      cleanup();
      tracker?.recordConfirmed(videoEl, presentationIdentity, presentedFrames);
      appliedPreviewKeyRef.current = draftPreviewKey;
      setAppliedPreviewKey(draftPreviewKey);
      setPreviewRenderStatus("applied");
    };

    const onFallbackFrameEvent = () => {
      if (!isStillHealthyCurrentAttempt()) return;
      if (
        videoEl.readyState >= 2 &&
        videoEl.videoWidth > 0 &&
        videoEl.videoHeight > 0 &&
        !videoEl.paused
      ) {
        confirmVisible();
      }
    };

    const registerRvfc = () => {
      if (!isStillHealthyCurrentAttempt() || typeof videoEl.requestVideoFrameCallback !== "function") {
        return;
      }
      rvfcHandle = videoEl.requestVideoFrameCallback((_now, meta) => {
        rvfcHandle = null;
        if (!isStillHealthyCurrentAttempt()) return;
        // M826-01 & A06 (v0.8.27): Reject stale buffered frames on the SAME element+generation,
        // while immediately accepting fresh frame=1 on a newly mounted `<video>` element or Retry!
        if (tracker?.isStalePresentedFrame(meta?.presentedFrames, baselinePresentedFrames)) {
          registerRvfc();
          return;
        }
        if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
          confirmVisible(meta?.presentedFrames);
        } else {
          registerRvfc();
        }
      });
    };

    if (typeof videoEl.requestVideoFrameCallback === "function") {
      registerRvfc();
    } else {
      // M825-01 (A05): Do NOT accept pre-existing readyState=4 synchronously without a fresh post-frame playback event!
      videoEl.addEventListener("loadeddata", onFallbackFrameEvent);
      videoEl.addEventListener("playing", onFallbackFrameEvent);
      videoEl.addEventListener("timeupdate", onFallbackFrameEvent);
    }

    return () => {
      cancelled = true;
      cleanup();
    };
  }, [
    open,
    hasLiveCamera,
    effectActive,
    compareOriginal,
    eyedropperActive,
    selectingPrimarySubject,
    previewRenderStatus,
    videoPlaybackState,
    playbackError,
    renderedFrame,
    visualSettingsKey,
    liveVideoTrackSig,
    previewRetryNonce,
    draftPreviewKey,
    previewStream,
  ]);

  useEffect(() => {
    return () => {
      copyOpGenRef.current += 1;
      if (copyResetTimerRef.current !== null) {
        clearTimeout(copyResetTimerRef.current);
        copyResetTimerRef.current = null;
      }
      previewEngineRef.current?.setCompareCanvases(null, null);
      previewEngineRef.current?.setEyedropperRawCanvas(null);
      previewEngineRef.current?.dispose();
      previewEngineRef.current = null;
      micTestCtrlRef.current?.discard();
    };
  }, []);

  const explicitSubjectSelectionChanged = Boolean(
    draftSelectionIntent &&
      draftSelectionIntent.selectionRevision !== initialCommittedSelRev &&
      !normalizedDraft.recognizeOtherPeople
  );
  const hasUnsavedVideo = useMemo(
    () =>
      explicitVideoReset ||
      explicitSubjectSelectionChanged ||
      !areVideoEffectsSettingsEqual(normalizedDraft, normalizedAppliedSettings),
    [normalizedDraft, normalizedAppliedSettings, explicitVideoReset, explicitSubjectSelectionChanged]
  );
  const hasUnsavedAudio =
    explicitAudioReset || draftAudio.noiseSuppressionMode !== effectiveAppliedAudio.noiseSuppressionMode;
  const filteredBuiltinBackgrounds = useMemo(() => {
    return BUILTIN_BACKGROUNDS.filter((bg) => {
      if (bgCategoryFilter === "all") return true;
      if (bgCategoryFilter === "simple") {
        return bg.category === "simple" || bg.category === "gradient";
      }
      if (bgCategoryFilter === "home") {
        return bg.category === "home";
      }
      if (bg.category !== "business") return false;
      if (bgSubcategoryFilter === "all") return true;
      return bg.subcategory === bgSubcategoryFilter;
    });
  }, [bgCategoryFilter, bgSubcategoryFilter]);

  const hasUnsavedChanges = hasUnsavedVideo || hasUnsavedAudio;

  if (!open) return null;

  const requestClose = () => {
    if (applying) return;
    if (hasUnsavedChanges && !window.confirm(t("effectsUnsavedConfirm"))) return;
    modalSessionGenRef.current += 1;
    subjectCoordinator?.cancelPreviewDraft();
    micTestCtrlRef.current?.discard();
    onClose();
  };

  const updateDraftGuarded = (
    updater: VideoEffectsSettings | ((prev: VideoEffectsSettings) => VideoEffectsSettings)
  ) => {
    if (applyingRef.current) return;
    draftEditRevRef.current += 1;
    setDraft(updater);
  };

  const handleSelectNone = () => {
    if (applyingRef.current) return;
    draftEditRevRef.current += 1;
    setLocalError("");
    setEyedropperActive(false);
    setDraft((prev) => normalizeVideoEffectsSettings({ ...prev, effect: "none" }));
  };

  const handleSelectBlurMode = () => {
    if (applyingRef.current) return;
    draftEditRevRef.current += 1;
    setLocalError("");
    setEyedropperActive(false);
    setDraft((prev) =>
      normalizeVideoEffectsSettings({
        ...prev,
        effect: "blur",
      })
    );
  };

  const handleSelectBlur = (preset: BlurPreset) => {
    if (applyingRef.current) return;
    draftEditRevRef.current += 1;
    setLocalError("");
    setEyedropperActive(false);
    setDraft((prev) =>
      normalizeVideoEffectsSettings({
        ...prev,
        effect: "blur",
        blurPreset: preset,
        blurIntensity: blurPresetToIntensity(preset),
      })
    );
  };

  const handleBlurSliderChange = (intensity: number) => {
    if (applyingRef.current) return;
    draftEditRevRef.current += 1;
    setDraft((prev) =>
      normalizeVideoEffectsSettings({
        ...prev,
        effect: "blur",
        blurIntensity: intensity,
        blurPreset: blurIntensityToPreset(intensity),
      })
    );
  };

  const resolveAvailableVirtualBgId = (candidate: string | null | undefined): string => {
    if (!candidate) return DEFAULT_VIRTUAL_BACKGROUND_ID;
    if (findBuiltinBackground(candidate)) return candidate;
    if (customBackgrounds.some((b) => b.id === candidate)) return candidate;
    if (customBackgroundsStatus !== "ready") return candidate;
    return DEFAULT_VIRTUAL_BACKGROUND_ID;
  };

  const handleSelectVirtualBgMode = () => {
    if (applyingRef.current) return;
    draftEditRevRef.current += 1;
    setLocalError("");
    setDraft((prev) => {
      const rawCandidate = prev.backgroundId ?? lastKnownVirtualBgIdRef.current;
      const candidateId = resolveAvailableVirtualBgId(rawCandidate);
      lastKnownVirtualBgIdRef.current = candidateId;
      return normalizeVideoEffectsSettings({
        ...prev,
        effect: "virtual_background",
        backgroundId: candidateId,
      });
    });
  };

  const handleSelectBackground = (bgId: string) => {
    if (applyingRef.current) return;
    draftEditRevRef.current += 1;
    setLocalError("");
    lastKnownVirtualBgIdRef.current = bgId;
    setDraft((prev) =>
      normalizeVideoEffectsSettings({
        ...prev,
        effect: "virtual_background",
        backgroundId: bgId,
      })
    );
  };

  const handleToggleSolidBackdrop = (enabled: boolean) => {
    if (applyingRef.current) return;
    draftEditRevRef.current += 1;
    setLocalError("");
    if (!enabled) setEyedropperActive(false);
    setDraft((prev) => {
      if (prev.effect !== "virtual_background") return prev;
      return normalizeVideoEffectsSettings({
        ...prev,
        detectionMode: enabled ? "chroma_key" : "ai",
      });
    });
  };

  const handleChromaPreset = (preset: ChromaKeyColorPreset) => {
    if (applyingRef.current) return;
    draftEditRevRef.current += 1;
    setDraft((prev) => ({
      ...prev,
      chromaKey: {
        ...prev.chromaKey,
        colorPreset: preset,
        customColor: preset === "custom" ? prev.chromaKey.customColor : CHROMA_PRESET_HEX[preset],
      },
    }));
  };

  const handlePrimarySubjectPickEvent = (ev: React.MouseEvent<HTMLElement>) => {
    if (applyingRef.current || !selectingPrimarySubject || !hasLiveCamera) return;
    const engine = previewEngineRef.current;
    if (!engine || !engine.hasRawSampleFrame) {
      setLocalError(t("effectsEyedropperWaitFrame"));
      return;
    }
    const rect = ev.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const clickNormX = (ev.clientX - rect.left) / rect.width;
    const clickNormY = (ev.clientY - rect.top) / rect.height;
    const rawPt = engine.mapPreviewClickToRaw({
      clickNormX,
      clickNormY,
      containerWidth: rect.width,
      containerHeight: rect.height,
      mirrored: true,
      objectFit: "cover",
      useUncroppedRaw: true,
    });
    if (!rawPt) return;
    setLocalError("");
    if (subjectCoordinator) {
      const nextIntent = subjectCoordinator.selectDraftExplicitPoint(rawPt);
      setDraftSelectionIntent(nextIntent);
    } else {
      setDraftSelectionIntent((prev) => ({
        mode: "explicit_point",
        cameraSourceEpoch: prev?.cameraSourceEpoch ?? 0,
        selectionRevision: (prev?.selectionRevision ?? 0) + 1,
        rawPoint: rawPt,
        anchorGeometry: null,
        issuedAtMs: Date.now(),
      }));
    }
    setSelectingPrimarySubject(false);
  };

  const sampleColorFromRectEvent = (ev: React.MouseEvent<HTMLElement>) => {
    if (applyingRef.current) return;
    if (selectingPrimarySubject) {
      handlePrimarySubjectPickEvent(ev);
      return;
    }
    if (!eyedropperActive || !hasLiveCamera) return;
    const engine = previewEngineRef.current;
    if (!engine || !engine.hasRawSampleFrame) {
      setLocalError(t("effectsEyedropperWaitFrame"));
      return;
    }
    const rect = ev.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const clickNormX = (ev.clientX - rect.left) / rect.width;
    const clickNormY = (ev.clientY - rect.top) / rect.height;
    if (clickNormX < 0 || clickNormX > 1 || clickNormY < 0 || clickNormY > 1) return;
    const sampled = engine.sampleColorAtPreviewRect({
      clickNormX,
      clickNormY,
      containerWidth: rect.width,
      containerHeight: rect.height,
      mirrored: true,
      objectFit: "cover",
      useUncroppedRaw: true,
    });
    if (sampled) {
      setLocalError("");
      setDraft((prev) => ({
        ...prev,
        chromaKey: { ...prev.chromaKey, colorPreset: "custom", customColor: sampled },
      }));
      setEyedropperActive(false);
    } else {
      setLocalError(t("effectsEyedropperWaitFrame"));
    }
  };

  const handleRetryPreview = () => {
    failedRequestSeqRef.current = null;
    presentationTrackerRef.current?.clearForElement(previewVideoRef.current);
    displayDeadlineRef.current?.reset();
    setLocalError("");
    setPlaybackError("");
    if (isSelectedCustomBgId && !selectedCustomBgExists && customBackgroundsStatus === "failed") {
      void onRetryLoadBackgrounds?.();
    }
    setPreviewRetryNonce((n) => n + 1);
  };

  const handleFilesSelected = async (fileList: FileList | File[]) => {
    if (applyingRef.current) return;
    const files = Array.from(fileList);
    if (files.length === 0) return;
    const myEditGen = modalSessionGenRef.current;
    setLocalError("");
    busyUploadRef.current = true;
    setBusyUpload(true);
    try {
      const { added, errors } = await onAddBackgroundFiles(files);
      if (applyingRef.current || modalSessionGenRef.current !== myEditGen) return;
      if (added.length > 0) {
        draftEditRevRef.current += 1;
        lastKnownVirtualBgIdRef.current = added[0].id;
        setDraft((prev) =>
          normalizeVideoEffectsSettings({
            ...prev,
            effect: "virtual_background",
            backgroundId: added[0].id,
          })
        );
      }
      if (errors.length > 0) setLocalError(errors.join(" / "));
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      busyUploadRef.current = false;
      setBusyUpload(false);
    }
  };

  const handleRenameClick = async (bg: CustomBackgroundItem, ev: React.MouseEvent) => {
    ev.stopPropagation();
    if (applyingRef.current) return;
    const next = window.prompt(t("effectsRenamePrompt"), bg.name);
    if (!next || !next.trim()) return;
    try {
      await onRenameBackground(bg.id, next.trim());
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteOne = async (bgId: string, ev: React.MouseEvent) => {
    ev.stopPropagation();
    if (applyingRef.current) return;
    if (activeBackgroundId && bgId === activeBackgroundId) {
      setLocalError(t("effectsDeleteBlockedInUse"));
      return;
    }
    const mySessionGen = modalSessionGenRef.current;
    busyDeleteCountRef.current += 1;
    setBusyDeleteCount(busyDeleteCountRef.current);
    setLocalError("");
    try {
      await onDeleteBackgrounds([bgId]);
      if (lastKnownVirtualBgIdRef.current === bgId) {
        lastKnownVirtualBgIdRef.current = null;
      }
      if (modalSessionGenRef.current !== mySessionGen || applyingRef.current) {
        return;
      }
      setSelectedBgIds((prev) => prev.filter((x) => x !== bgId));
      setDraft((prev) =>
        prev.backgroundId === bgId
          ? normalizeVideoEffectsSettings(appliedSettings)
          : prev
      );
    } catch (err) {
      if (modalSessionGenRef.current === mySessionGen) {
        setLocalError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      busyDeleteCountRef.current = Math.max(0, busyDeleteCountRef.current - 1);
      setBusyDeleteCount(busyDeleteCountRef.current);
    }
  };

  const handleDeleteSelectedBatch = async () => {
    if (applyingRef.current) return;
    const deletable = selectedBgIds.filter((id) => id !== activeBackgroundId);
    if (deletable.length === 0) {
      if (selectedBgIds.length > 0) {
        setLocalError(t("effectsDeleteBlockedInUse"));
      }
      return;
    }
    const mySessionGen = modalSessionGenRef.current;
    busyDeleteCountRef.current += 1;
    setBusyDeleteCount(busyDeleteCountRef.current);
    setLocalError("");
    try {
      await onDeleteBackgrounds(deletable);
      if (lastKnownVirtualBgIdRef.current && deletable.includes(lastKnownVirtualBgIdRef.current)) {
        lastKnownVirtualBgIdRef.current = null;
      }
      if (modalSessionGenRef.current !== mySessionGen || applyingRef.current) {
        return;
      }
      setSelectedBgIds([]);
      setSelectMode(false);
      setDraft((prev) =>
        prev.backgroundId && deletable.includes(prev.backgroundId)
          ? normalizeVideoEffectsSettings(appliedSettings)
          : prev
      );
    } catch (err) {
      if (modalSessionGenRef.current === mySessionGen) {
        setLocalError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      busyDeleteCountRef.current = Math.max(0, busyDeleteCountRef.current - 1);
      setBusyDeleteCount(busyDeleteCountRef.current);
    }
  };

  const videoRecordingToggleBlocked = isCameraRecordingEffectToggleBlocked({
    isRecordingCamera,
    currentSettings: normalizedAppliedSettings,
    nextSettings: normalizedDraft,
  });
  const audioRecordingToggleBlocked = isCameraRecordingAudioModeToggleBlocked({
    isRecordingCamera,
    currentMode: effectiveAppliedAudio.noiseSuppressionMode,
    nextMode: draftAudio.noiseSuppressionMode,
  });
  const recordingToggleBlocked = videoRecordingToggleBlocked || audioRecordingToggleBlocked;

  const effectivePreviewRenderStatus: PreviewRenderStatus = !hasLiveCamera
    ? "no_camera"
    : !effectActive
      ? "off"
      : previewRenderStatus === "failed" || Boolean(playbackError)
        ? "failed"
        : previewRenderStatus === "applied" && appliedPreviewKey === draftPreviewKey
          ? "applied"
          : "preparing";

  const videoApplyBlockedByPreview = Boolean(
    hasUnsavedVideo &&
      effectActive &&
      hasLiveCamera &&
      effectivePreviewRenderStatus !== "applied"
  );
  const customBgSelectionInvalid = Boolean(
    hasUnsavedVideo &&
      normalizedDraft.effect === "virtual_background" &&
      (!normalizedDraft.backgroundId ||
        (isSelectedCustomBgId && !selectedCustomBgExists && customBackgroundsStatus !== "loading"))
  );

  const busyAssetMutation = busyUpload || busyDeleteCount > 0;

  const handleApplyClick = async () => {
    if (videoRecordingToggleBlocked) {
      setLocalError(t("effectsRecordingToggleLocked"));
      return;
    }
    if (audioRecordingToggleBlocked) {
      setLocalError(t("audioRecordingToggleLocked"));
      return;
    }
    if (
      videoApplyBlockedByPreview ||
      customBgSelectionInvalid ||
      busyUploadRef.current ||
      busyDeleteCountRef.current > 0
    ) {
      return;
    }
    if (applyingRef.current) return;
    const mySessionGen = modalSessionGenRef.current;
    const myDraftRev = draftEditRevRef.current;
    setLocalError("");
    setEyedropperActive(false);
    setSelectingPrimarySubject(false);
    applyingRef.current = true;
    setApplying(true);
    try {
      if (hasUnsavedVideo) {
        const previewSubjStatus = previewEngineRef.current?.currentPrimarySubjectStatus;
        if (
          subjectCoordinator &&
          previewEngineRef.current &&
          previewEngineRef.current.currentPhase === "active" &&
          previewEngineRef.current.currentFrameCounter > 0 &&
          (previewSubjStatus === "tracking" || previewSubjStatus === "lost")
        ) {
          subjectCoordinator.updateDraftObservedAnchor(
            previewSubjStatus === "tracking" ? previewEngineRef.current.currentPrimarySubjectAnchor : null,
            previewSubjStatus === "tracking" ? previewEngineRef.current.currentPrimarySubjectColorHist : null
          );
        }
        // v0.10.15: If preview was stuck in transient-loss on an unchanged subject while live
        // production already recovered healthy `"tracking"` on the same committed revision,
        // carry production's live anchor forward instead of poisoning production with lost-lock!
        if (subjectCoordinator && previewSubjStatus === "lost") {
          subjectCoordinator.syncRecoveredProductionForUnchangedDraft(
            getLiveProductionSubject?.() ?? null
          );
        }
        const applySnapshot = subjectCoordinator ? subjectCoordinator.createApplySnapshot() : null;
        previewEngineRef.current?.setLoopSuspended(true);
        await onApply(normalizedDraft, applySnapshot);
        if (modalSessionGenRef.current !== mySessionGen) return;
        setExplicitVideoReset(false);
      }
      if (onApplyAudio && hasUnsavedAudio) {
        await onApplyAudio(draftAudio);
        if (modalSessionGenRef.current !== mySessionGen) return;
        setExplicitAudioReset(false);
      }
      micTestCtrlRef.current?.discard();
      if (modalSessionGenRef.current === mySessionGen) {
        applyingRef.current = false;
        setApplying(false);
        if (draftEditRevRef.current === myDraftRev) {
          modalSessionGenRef.current += 1;
          onClose();
        } else {
          previewEngineRef.current?.setLoopSuspended(false);
        }
      }
    } catch (err) {
      if (modalSessionGenRef.current === mySessionGen) {
        previewEngineRef.current?.setLoopSuspended(false);
        setLocalError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (modalSessionGenRef.current === mySessionGen) {
        applyingRef.current = false;
        setApplying(false);
      }
    }
  };

  const handleResetActiveTab = () => {
    if (applyingRef.current) return;
    draftEditRevRef.current += 1;
    setLocalError("");
    setEyedropperActive(false);
    if (activeTab === "audio") {
      setDraftAudio(createDefaultAudioProcessingSettings());
      setExplicitAudioReset(true);
    } else {
      // F05 (v0.8.20): ALWAYS clear compareOriginal on video reset so hidden compare state cannot persist!
      setCompareOriginal(false);
      setSelectingPrimarySubject(false);
      setAppliedPreviewKey("");
      appliedPreviewKeyRef.current = "";
      if (subjectCoordinator) {
        setDraftSelectionIntent(subjectCoordinator.resetDraftToAuto());
      }
      setDraft(createDefaultVideoEffectsSettings());
      setExplicitVideoReset(true);
    }
  };

  const modeLabel = (m: NoiseSuppressionMode | "unknown"): string => {
    if (m === "auto") return t("audioNsAuto");
    if (m === "standard") return t("audioNsStandard");
    if (m === "strong") return t("audioNsStrong");
    if (m === "off") return t("audioNsOff");
    return t("audioNsEffectiveUnknown");
  };

  const effectiveModeLabel = (m: AudioProcessingRuntimeStatus["effectiveMode"]): string => {
    if (m === "strong") return t("audioNsEffectiveStrong");
    if (m === "standard") return t("audioNsEffectiveStandard");
    if (m === "off") return t("audioNsEffectiveOff");
    return t("audioNsEffectiveUnknown");
  };

  const previewStatusText = (): string => {
    if (effectivePreviewRenderStatus === "no_camera") return t("effectsPreviewStatusCameraOff");
    if (effectivePreviewRenderStatus === "off") return t("effectsStatusOff");
    if (effectivePreviewRenderStatus === "preparing") return t("effectsPreviewStatusPreparing");
    if (effectivePreviewRenderStatus === "failed") return t("effectsPreviewStatusFailed");
    return t("effectsPreviewStatusApplied");
  };

  const previewDotClass =
    effectivePreviewRenderStatus === "applied"
      ? " is-on"
      : effectivePreviewRenderStatus === "preparing"
        ? " is-preparing"
        : effectivePreviewRenderStatus === "failed"
          ? " is-failed"
          : "";

  const activeChromaHex = getActiveChromaHex(normalizedDraft.chromaKey);
  const fallbackMsgKey = audioRuntimeStatus ? fallbackReasonToKey(audioRuntimeStatus.fallbackReason) : null;
  const lowChromaMatch =
    solidBackdropOn &&
    effectivePreviewRenderStatus === "applied" &&
    renderedFrame?.chromaKeyMatchedRatio !== undefined &&
    renderedFrame.chromaKeyMatchedRatio < 0.03;

  const formattedDiagnosticsJson = serializeEffectsDiagnostics({
    environment: {
      appVersion,
      runtime: isTauriRuntime() ? "desktop" : "web",
      os: runtimeOs,
    },
    selectedSettings: normalizedDraft,
    previewRenderStatus: effectivePreviewRenderStatus,
    compareMode: compareOriginal,
    activeRequestSeq,
    appliedMatchesSelection: appliedPreviewKey === draftPreviewKey && effectivePreviewRenderStatus === "applied",
    customBackgroundsStatus,
    previewTelemetry,
    appliedTelemetry: effectsTelemetry,
    renderedFrame,
    selectionRevision: activeSelectionRevision,
    cameraSourceEpoch: subjectCoordinator?.currentCameraSourceEpoch ?? null,
    applyOutcome,
  });

  const handleCopyDiagnostics = async (ev: React.MouseEvent<HTMLButtonElement>) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (copyStatus === "copying") return;
    const frozenSnapshot = formattedDiagnosticsJson;
    const myCopyGen = ++copyOpGenRef.current;
    if (copyResetTimerRef.current !== null) {
      clearTimeout(copyResetTimerRef.current);
      copyResetTimerRef.current = null;
    }
    setCopyStatus("copying");
    const res = await writeClipboardText(frozenSnapshot);
    if (copyOpGenRef.current !== myCopyGen) return;
    if (res.ok) {
      setManualCopyText(null);
      setCopyStatus("copied");
      copyResetTimerRef.current = setTimeout(() => {
        if (copyOpGenRef.current === myCopyGen) {
          setCopyStatus("idle");
        }
      }, 3_000);
    } else {
      setCopyStatus("error");
      setManualCopyText(frozenSnapshot);
      setTimeout(() => {
        if (copyOpGenRef.current === myCopyGen && manualCopyTextareaRef.current) {
          manualCopyTextareaRef.current.focus();
          manualCopyTextareaRef.current.select();
        }
      }, 0);
    }
  };

  return (
    <div
      className={`modal-backdrop${inCall ? " modal-backdrop--drawer" : ""}`}
      data-testid="video-effects-modal"
      onClick={requestClose}
    >
      <div
        className={`modal-card effects-modal-card${inCall ? " effects-modal-card--side" : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={t("effectsTitle")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title-stack">
            <h2>
              <SparklesIcon size={18} />
              {t("effectsTitle")}
            </h2>
          </div>
          <div className="effects-tab-bar" role="tablist" aria-label={t("effectsTitle")}>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "video"}
              className={`small-btn${activeTab === "video" ? " is-active-pill" : ""}`}
              data-testid="effects-tab-video"
              onClick={() => setActiveTab("video")}
            >
              {t("effectsTabVideo")}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "audio"}
              className={`small-btn${activeTab === "audio" ? " is-active-pill" : ""}`}
              data-testid="effects-tab-audio"
              onClick={() => setActiveTab("audio")}
            >
              <MicIcon size={13} />
              {t("effectsTabAudio")}
            </button>
          </div>
          <button type="button" className="icon-btn" data-testid="effects-close-btn" aria-label={t("close")} onClick={requestClose} disabled={applying}>
            <XIcon size={16} />
          </button>
        </div>

        <div className="effects-body">
          <div className="effects-preview-col" data-testid="effects-preview-col">
            <div
              className={`effects-preview-stage${compareOriginal && hasLiveCamera ? " is-compare" : ""}${(eyedropperActive || selectingPrimarySubject) && !compareOriginal ? " is-eyedropper" : ""}`}
              data-testid="effects-preview-stage"
              onClick={!compareOriginal ? sampleColorFromRectEvent : undefined}
            >
              {!hasLiveCamera ? (
                <div className="effects-preview-empty" data-testid="effects-preview-empty">
                  <VideoOffIcon size={28} />
                  <span>{t("effectsPreviewUnavailable")}</span>
                </div>
              ) : compareOriginal ? (
                <>
                <div className="effects-compare-grid" data-testid="effects-compare-grid">
                  <div
                    className={`effects-compare-pane${eyedropperActive ? " is-eyedropper-target" : ""}`}
                    data-testid="effects-compare-before-pane"
                    onClick={sampleColorFromRectEvent}
                  >
                    <span className="effects-compare-label" data-testid="effects-compare-before-label">
                      {t("effectsCompareBeforeLabel")}
                    </span>
                    {effectActive ? (
                      <canvas
                        ref={compareBeforeCanvasRef}
                        data-testid="effects-compare-before-canvas"
                        className="effects-preview-canvas"
                      />
                    ) : (
                      <video
                        ref={compareRawBeforeVideoRef}
                        data-testid="effects-compare-before-video"
                        autoPlay
                        playsInline
                        muted
                        className="effects-preview-video"
                      />
                    )}
                  </div>
                  <div className="effects-compare-pane" data-testid="effects-compare-after-pane">
                    <span className="effects-compare-label" data-testid="effects-compare-after-label">
                      {t("effectsCompareAfterLabel")}
                    </span>
                    {effectActive ? (
                      <canvas
                        ref={compareAfterCanvasRef}
                        data-testid="effects-compare-after-canvas"
                        className="effects-preview-canvas"
                      />
                    ) : (
                      <video
                        ref={compareRawAfterVideoRef}
                        data-testid="effects-compare-after-video"
                        autoPlay
                        playsInline
                        muted
                        className="effects-preview-video"
                      />
                    )}
                    {effectActive && effectivePreviewRenderStatus === "preparing" && (
                      <div className="effects-preview-overlay-status" data-testid="effects-preview-overlay-status">
                        <span>{previewStatusText()}</span>
                      </div>
                    )}
                  </div>
                </div>
                {effectActive && effectivePreviewRenderStatus === "failed" && (
                  <div
                    className="effects-preview-overlay-status is-compare-failed"
                    data-testid="effects-preview-overlay-status"
                  >
                    <span>{localError || t("effectsCompareDrawFailed")}</span>
                    <button
                      type="button"
                      className="small-btn"
                      data-testid="effects-preview-retry-btn"
                      onClick={handleRetryPreview}
                    >
                      <RefreshIcon size={12} />
                      {t("effectsRetryBtn")}
                    </button>
                  </div>
                )}
              </>
              ) : (
                <>
                  {(eyedropperActive || selectingPrimarySubject) && effectActive ? (
                    <canvas
                      ref={eyedropperRawCanvasRef}
                      data-testid={selectingPrimarySubject ? "effects-primary-pick-raw-canvas" : "effects-eyedropper-raw-canvas"}
                      className="effects-preview-canvas"
                    />
                  ) : (
                    <video
                      ref={previewVideoRef}
                      data-testid="effects-preview-video"
                      autoPlay
                      playsInline
                      muted
                      className="effects-preview-video"
                    />
                  )}
                  {effectActive && !eyedropperActive && !selectingPrimarySubject && (effectivePreviewRenderStatus === "preparing" || effectivePreviewRenderStatus === "failed") && (
                    <div className="effects-preview-overlay-status" data-testid="effects-preview-overlay-status">
                      <span>{previewStatusText()}</span>
                      {effectivePreviewRenderStatus === "failed" && (
                        <button
                          type="button"
                          className="small-btn"
                          data-testid="effects-preview-retry-btn"
                          onClick={handleRetryPreview}
                        >
                          <RefreshIcon size={12} />
                          {t("effectsRetryBtn")}
                        </button>
                      )}
                    </div>
                  )}
                </>
              )}

              {eyedropperActive && hasLiveCamera && (
                <div className="effects-eyedropper-banner" data-testid="effects-eyedropper-banner">
                  <PipetteIcon size={14} />
                  <span>{t("effectsEyedropperRawHint")}</span>
                </div>
              )}
              {selectingPrimarySubject && !eyedropperActive && hasLiveCamera && (
                <div className="effects-eyedropper-banner" data-testid="effects-primary-pick-banner">
                  <UsersIcon size={14} />
                  <span>{t("effectsReselectPrimaryHint")}</span>
                </div>
              )}
            </div>

            <div className="effects-preview-actions-row">
              <button
                type="button"
                aria-pressed={compareOriginal}
                disabled={!hasLiveCamera}
                title={!hasLiveCamera ? t("effectsCompareDisabledNoCamera") : undefined}
                className={`small-btn effects-compare-btn${compareOriginal ? " is-active-pill" : ""}`}
                data-testid="effects-compare-toggle-btn"
                onClick={() => setCompareOriginal((v) => !v)}
              >
                {compareOriginal ? t("effectsCompareBeforeAfterClose") : t("effectsCompareBeforeAfterToggle")}
              </button>
              {playbackError && (
                <button
                  type="button"
                  className="small-btn"
                  data-testid="effects-playback-retry-btn"
                  onClick={handleRetryPreview}
                >
                  <RefreshIcon size={12} />
                  {t("effectsRetryBtn")}
                </button>
              )}
            </div>

            {compareOriginal && hasLiveCamera && !effectActive && (
              <p className="effects-hint-text" data-testid="effects-compare-all-off-note">
                {t("effectsCompareAllOffNote")}
              </p>
            )}
            {compareOriginal && hasLiveCamera && hasUnsavedVideo && (
              <p className="effects-hint-text" data-testid="effects-compare-unsaved-note">
                {t("effectsCompareUnsavedNote")}
              </p>
            )}
            {playbackError && (
              <p className="effects-hint-text" data-testid="effects-playback-error">
                {playbackError}
              </p>
            )}

            <div className="effects-privacy-strip">
              <div
                className="effects-status-row"
                data-testid="effects-preview-status"
                data-preview-status={effectivePreviewRenderStatus}
              >
                <span className={`effects-status-dot${previewDotClass}`} />
                <strong>{previewStatusText()}</strong>
              </div>
              {!hasLiveCamera && effectActive && (
                <div className="effects-hint-text" data-testid="effects-camera-off-save-hint">
                  {t("effectsPreviewSavedForNextCameraOn")}
                </div>
              )}
              {needsAppearanceEnhancement(normalizedDraft) && (
                <div className="effects-hint-text" data-testid="effects-appearance-runtime-status">
                  {previewFaceStatus
                    ? t("effectsAppearanceStatusFailed")
                    : previewTelemetry?.appearanceStatus === "active"
                      ? t("effectsAppearanceStatusActive", {
                          count: previewTelemetry.faceDetectedCount ?? 1,
                          strength: normalizedDraft.appearance.strength,
                        })
                      : previewTelemetry?.appearanceStatus === "no_face"
                        ? t("effectsAppearanceStatusNoFace")
                        : t("effectsAppearanceStatusInit")}
                </div>
              )}
              {(previewTelemetry?.degradedReason || effectsTelemetry?.degradedReason) && (
                <div className="effects-hint-text" data-testid="effects-degraded-status">
                  {t("effectsDegradedNotice")}
                </div>
              )}
              {previewFaceStatus && (needsAppearanceEnhancement(normalizedDraft) || needsAutoFraming(normalizedDraft)) && (
                <div className="effects-hint-text" data-testid="effects-face-unavailable-notice">
                  {t("effectsOptionalFaceUnavailable")}
                </div>
              )}
              <div className="effects-local-note" data-testid="effects-local-processing-note">
                <ShieldCheckIcon size={14} />
                <span>{t("effectsLocalProcessingNote")}</span>
              </div>
              {!normalizedDraft.recognizeOtherPeople &&
                previewTelemetry?.primarySubjectStatus === "lost" &&
                hasLiveCamera && (
                  <div className="effects-hint-text" data-testid="effects-primary-lost-hint">
                    {t("effectsPrimarySubjectLostHint")}
                  </div>
                )}
              <details
                className="v08-diagnostics"
                data-testid="effects-diagnostics-panel"
                open={diagnosticsOpen}
                onToggle={(e) => {
                  const isNowOpen = e.currentTarget.open;
                  setDiagnosticsOpen(isNowOpen);
                  if (!isNowOpen) {
                    copyOpGenRef.current += 1;
                    if (copyResetTimerRef.current !== null) {
                      clearTimeout(copyResetTimerRef.current);
                      copyResetTimerRef.current = null;
                    }
                    setCopyStatus("idle");
                    setManualCopyText(null);
                  }
                }}
              >
                <summary className="effects-hint-text" data-testid="effects-diagnostics-summary">
                  {t("effectsDiagnosticsLabel")}
                </summary>
                {diagnosticsOpen && (
                  <>
                    <div className="effects-diagnostics-toolbar" data-testid="effects-diagnostics-toolbar">
                      <span
                        className={`effects-diagnostics-status${copyStatus === "error" ? " is-error" : ""}`}
                        role="status"
                        aria-live="polite"
                        data-testid="effects-diagnostics-copy-status"
                      >
                        {copyStatus === "copied"
                          ? t("effectsDiagnosticsCopied")
                          : copyStatus === "error"
                            ? t("effectsDiagnosticsCopyFailed")
                            : ""}
                      </span>
                      <button
                        type="button"
                        className="small-btn"
                        data-testid="effects-diagnostics-copy-btn"
                        disabled={copyStatus === "copying"}
                        onClick={(ev) => void handleCopyDiagnostics(ev)}
                      >
                        <CopyIcon size={12} />
                        {copyStatus === "copying"
                          ? t("effectsDiagnosticsCopying")
                          : t("effectsDiagnosticsCopyBtn")}
                      </button>
                    </div>
                    {manualCopyText !== null && (
                      <div className="effects-diagnostics-manual-box" data-testid="effects-diagnostics-manual-box">
                        <label className="effects-hint-text" htmlFor="effects-diagnostics-manual-textarea">
                          {t("effectsDiagnosticsManualHint")}
                        </label>
                        <textarea
                          id="effects-diagnostics-manual-textarea"
                          ref={manualCopyTextareaRef}
                          readOnly
                          aria-label={t("effectsDiagnosticsManualLabel")}
                          data-testid="effects-diagnostics-manual-textarea"
                          className="effects-diagnostics-manual-textarea"
                          value={manualCopyText}
                          onFocus={(ev) => ev.currentTarget.select()}
                        />
                      </div>
                    )}
                    <pre
                      className="effects-hint-text effects-diagnostics-pre"
                      data-testid="effects-diagnostics-pre"
                    >
                      {formattedDiagnosticsJson}
                    </pre>
                  </>
                )}
              </details>
            </div>
          </div>

          <div className="effects-controls-col" data-testid="effects-controls-col">
            <fieldset className="effects-controls-fieldset" disabled={applying} data-testid="effects-controls-fieldset">
            {activeTab === "video" ? (
              <>
                {/* 1. Background Mode Selection + Blur Presets & Inline Intensity Slider */}
                <div className="effects-section" data-testid="effects-background-section">
                  <h3 className="effects-section-title">{t("effectsBackgroundTitle")}</h3>
                  <div className="effects-mode-tabs" role="radiogroup" aria-label={t("effectsBackgroundTitle")}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={normalizedDraft.effect === "none"}
                      className={`small-btn${normalizedDraft.effect === "none" ? " is-active-pill" : ""}`}
                      data-testid="effect-card-none"
                      onClick={handleSelectNone}
                    >
                      {t("effectsNone")}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={normalizedDraft.effect === "blur"}
                      className={`small-btn${normalizedDraft.effect === "blur" ? " is-active-pill" : ""}`}
                      data-testid="effect-mode-blur"
                      onClick={handleSelectBlurMode}
                    >
                      {t("effectsModeBlur")}
                    </button>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={normalizedDraft.effect === "virtual_background"}
                      className={`small-btn${normalizedDraft.effect === "virtual_background" ? " is-active-pill" : ""}`}
                      data-testid="effect-mode-virtual-bg"
                      onClick={handleSelectVirtualBgMode}
                    >
                      {t("effectsModeVirtualBg")}
                    </button>
                  </div>

                  {/* 2a. Background Blur Presets + Inline Intensity Slider right underneath */}
                  <div className="effects-blur-subsection" data-testid="effects-blur-section">
                    <span className="effects-sub-label">{t("effectsBlur")}</span>
                    <div className="effects-preset-grid" role="radiogroup" aria-label={t("effectsBlur")}>
                      {(["light", "standard", "strong"] as BlurPreset[]).map((preset) => {
                        const selected = normalizedDraft.effect === "blur" && normalizedDraft.blurPreset === preset;
                        const labelKey: MessageKey =
                          preset === "light"
                            ? "effectsBlurLight"
                            : preset === "standard"
                              ? "effectsBlurStandard"
                              : "effectsBlurStrong";
                        return (
                          <button
                            key={preset}
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            className={`effect-card${selected ? " is-selected" : ""}`}
                            data-testid={`effect-card-blur-${preset}`}
                            title={t(labelKey)}
                            onClick={() => handleSelectBlur(preset)}
                          >
                            <span className={`effect-card-thumb effect-thumb-blur-${preset}`}>
                              <SparklesIcon size={18} />
                            </span>
                            <span className="effect-card-label">
                              {t(labelKey)}
                              {preset === "standard" && (
                                <span className="effect-rec-dot" title={t("effectsBlurRecommended")}>★</span>
                              )}
                            </span>
                            {selected && (
                              <span className="effect-card-check" aria-hidden="true">
                                <CheckIcon size={12} />
                              </span>
                            )}
                          </button>
                        );
                      })}
                    </div>

                    {normalizedDraft.effect === "blur" && (
                      <div className="effects-blur-inline-slider" data-testid="effects-blur-intensity-box">
                        <label className="effects-slider-field">
                          <div className="effects-slider-head">
                            <span>{t("effectsBlurIntensityLabel")}</span>
                            <strong data-testid="effects-blur-intensity-value">{normalizedDraft.blurIntensity}%</strong>
                          </div>
                          <input
                            type="range"
                            min={0}
                            max={100}
                            aria-label={t("effectsBlurIntensityLabel")}
                            data-testid="effects-blur-slider"
                            value={normalizedDraft.blurIntensity}
                            onChange={(e) => handleBlurSliderChange(Number(e.target.value))}
                          />
                        </label>
                      </div>
                    )}
                    <p className="effects-hint-text">{t("effectsQualityNote")}</p>
                  </div>
                </div>

                {/* 2b. Virtual Background Gallery + Optional Solid-Color Backdrop (Chroma Key) */}
                <div
                  className={`effects-section${dragOver ? " is-drag-over" : ""}`}
                  data-testid="effects-virtual-bg-section"
                  onDragOver={(e) => { e.preventDefault(); if (!applyingRef.current) setDragOver(true); }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
                    if (applyingRef.current) return;
                    if (e.dataTransfer.files?.length) void handleFilesSelected(e.dataTransfer.files);
                  }}
                >
                  <div className="effects-section-head">
                    <h3 className="effects-section-title">{t("effectsVirtualBg")}</h3>
                    {customBackgrounds.length > 0 && (
                      <div className="effects-custom-toolbar">
                        {selectMode && selectedBgIds.length > 0 && (
                          <button type="button" className="small-btn danger-outline" data-testid="effects-delete-batch-btn" onClick={() => void handleDeleteSelectedBatch()}>
                            <TrashIcon size={12} />
                            {t("effectsDeleteSelected", { count: selectedBgIds.length })}
                          </button>
                        )}
                        <button type="button" className="small-btn" data-testid="effects-select-mode-btn" onClick={() => { setSelectMode((v) => !v); setSelectedBgIds([]); }}>
                          {selectMode ? t("effectsCancelSelect") : t("effectsSelectMode")}
                        </button>
                      </div>
                    )}
                  </div>

                  {customBackgroundsStatus === "loading" && (
                    <p className="effects-hint-text" data-testid="effects-custom-bg-loading">
                      {t("effectsCustomBgLoading")}
                    </p>
                  )}
                  {customBackgroundsStatus === "failed" && (
                    <div className="effects-preview-actions-row" data-testid="effects-custom-bg-failed">
                      <span className="effects-hint-text">
                        {customBackgroundsError || t("effectsCustomBgLoadFailed")}
                      </span>
                      {onRetryLoadBackgrounds && (
                        <button
                          type="button"
                          className="small-btn"
                          data-testid="effects-custom-bg-retry-btn"
                          onClick={() => void onRetryLoadBackgrounds()}
                        >
                          <RefreshIcon size={12} />
                          {t("effectsRetryBtn")}
                        </button>
                      )}
                    </div>
                  )}

                  <p className="effects-hint-text">{t("effectsDropHint")}</p>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept="image/jpeg,image/png,image/webp,.jpg,.jpeg,.png,.webp"
                    multiple
                    data-testid="effects-bg-file-input"
                    style={{ display: "none" }}
                    onChange={(e) => {
                      if (e.target.files?.length) void handleFilesSelected(e.target.files);
                      e.target.value = "";
                    }}
                  />

                  <div
                    className="effects-bg-filter-row"
                    role="tablist"
                    aria-label={t("effectsVirtualBg")}
                    data-testid="effects-bg-category-filters"
                  >
                    {(
                      [
                        ["all", "effectsBgFilterAll"],
                        ["business", "effectsBgFilterBusiness"],
                        ["home", "effectsBgFilterHome"],
                        ["simple", "effectsBgFilterSimple"],
                      ] as const
                    ).map(([catKey, labelKey]) => (
                      <button
                        key={catKey}
                        type="button"
                        role="tab"
                        aria-selected={bgCategoryFilter === catKey}
                        className={`small-btn${bgCategoryFilter === catKey ? " is-active-pill" : ""}`}
                        data-testid={`effects-bg-filter-${catKey}`}
                        onClick={() => {
                          setBgCategoryFilter(catKey);
                          if (catKey !== "business") {
                            setBgSubcategoryFilter("all");
                          }
                        }}
                      >
                        {t(labelKey)}
                      </button>
                    ))}
                  </div>
                  {bgCategoryFilter === "business" && (
                    <div
                      className="effects-bg-subfilter-row"
                      role="group"
                      aria-label={t("effectsBgFilterBusiness")}
                      data-testid="effects-bg-subcategory-filters"
                    >
                      {(
                        [
                          ["all", "effectsBgSubAll"],
                          ["corporate_office", "effectsBgSubCorporate"],
                          ["dev_research", "effectsBgSubDevResearch"],
                          ["meeting_reception", "effectsBgSubMeeting"],
                          ["lounge_training", "effectsBgSubLounge"],
                        ] as const
                      ).map(([subKey, labelKey]) => (
                        <button
                          key={subKey}
                          type="button"
                          className={`small-btn${bgSubcategoryFilter === subKey ? " is-active-pill" : ""}`}
                          data-testid={`effects-bg-subfilter-${subKey}`}
                          onClick={() => setBgSubcategoryFilter(subKey)}
                        >
                          {t(labelKey)}
                        </button>
                      ))}
                    </div>
                  )}

                  <div className="effects-bg-grid" role="radiogroup" aria-label={t("effectsVirtualBg")}>
                    <button
                      type="button"
                      className="effect-card effect-card--add"
                      data-testid="effects-add-image-btn"
                      disabled={busyUpload}
                      onClick={() => fileInputRef.current?.click()}
                    >
                      <span className="effect-card-thumb effect-thumb-add"><ImagePlusIcon size={20} /></span>
                      <span className="effect-card-label">＋ {t("effectsAddImage")}</span>
                    </button>

                    {customBackgrounds.map((bg) => {
                      const selected =
                        normalizedDraft.effect === "virtual_background" && normalizedDraft.backgroundId === bg.id;
                      const inUse = Boolean(activeBackgroundId && bg.id === activeBackgroundId);
                      const checkedForDelete = !inUse && selectedBgIds.includes(bg.id);
                      return (
                        <div
                          key={bg.id}
                          className={`effect-card effect-card--wrap${selected ? " is-selected" : ""}${inUse ? " is-in-use" : ""}`}
                          data-testid={`effect-card-custom-${bg.id}`}
                          title={bg.name}
                        >
                          <button
                            type="button"
                            role="radio"
                            aria-checked={selected}
                            className="effect-card-hit"
                            onClick={() => {
                              if (selectMode) {
                                if (inUse) {
                                  setLocalError(t("effectsDeleteBlockedInUse"));
                                  return;
                                }
                                setSelectedBgIds((prev) =>
                                  prev.includes(bg.id) ? prev.filter((x) => x !== bg.id) : [...prev, bg.id]
                                );
                              } else {
                                handleSelectBackground(bg.id);
                              }
                            }}
                          >
                            <img src={bg.dataUrl} alt={bg.name} className="effect-card-img" />
                            <span className="effect-card-label">{bg.name}</span>
                          </button>
                          {inUse && (
                            <span className="effect-in-use-badge" data-testid="effect-in-use-badge">
                              {t("effectsInUseBadge")}
                            </span>
                          )}
                          {selectMode ? (
                            <input
                              type="checkbox"
                              className="effect-card-select-chk"
                              checked={checkedForDelete}
                              disabled={inUse}
                              title={inUse ? t("effectsDeleteBlockedInUse") : undefined}
                              onChange={() => {
                                if (inUse) return;
                                setSelectedBgIds((prev) =>
                                  prev.includes(bg.id) ? prev.filter((x) => x !== bg.id) : [...prev, bg.id]
                                );
                              }}
                            />
                          ) : (
                            <div className="effect-card-hover-actions">
                              <button
                                type="button"
                                className="effect-mini-btn"
                                title={t("effectsRenameImage")}
                                aria-label={t("effectsRenameImage")}
                                onClick={(e) => void handleRenameClick(bg, e)}
                              >
                                <EditIcon size={11} />
                              </button>
                              <button
                                type="button"
                                className="effect-mini-btn"
                                data-testid={`effect-delete-custom-${bg.id}`}
                                disabled={inUse}
                                title={inUse ? t("effectsDeleteBlockedInUse") : t("effectsDeleteImage")}
                                aria-label={inUse ? t("effectsDeleteBlockedInUse") : t("effectsDeleteImage")}
                                onClick={(e) => void handleDeleteOne(bg.id, e)}
                              >
                                <TrashIcon size={11} />
                              </button>
                            </div>
                          )}
                          {selected && !selectMode && (
                            <span className="effect-card-check" aria-hidden="true">
                              <CheckIcon size={12} />
                            </span>
                          )}
                        </div>
                      );
                    })}

                    {filteredBuiltinBackgrounds.map((bg) => {
                      const selected =
                        normalizedDraft.effect === "virtual_background" && normalizedDraft.backgroundId === bg.id;
                      const label = t(bg.labelKey as MessageKey);
                      const cardTitle = bg.containsPeople
                        ? `${label} — ${t("effectsBgContainsPeopleNote")}`
                        : label;
                      return (
                        <button
                          key={bg.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          className={`effect-card${selected ? " is-selected" : ""}`}
                          data-testid={`effect-card-${bg.id}`}
                          title={cardTitle}
                          disabled={applying}
                          onClick={() => handleSelectBackground(bg.id)}
                        >
                          <img src={bg.thumbnailUrl ?? bg.url} alt={label} className="effect-card-img" loading="lazy" />
                          {bg.containsPeople && (
                            <span
                              className="effect-people-badge"
                              data-testid={`effect-people-badge-${bg.id}`}
                            >
                              {t("effectsBgContainsPeopleBadge")}
                            </span>
                          )}
                          <span className="effect-card-label">{label}</span>
                          {selected && (
                            <span className="effect-card-check" aria-hidden="true">
                              <CheckIcon size={12} />
                            </span>
                          )}
                        </button>
                      );
                    })}
                  </div>

                  {/* Integrated optional solid-backdrop (Chroma Key) setting — ONLY available in Virtual Background mode */}
                  {normalizedDraft.effect === "virtual_background" && (
                    <div className="effects-solid-backdrop-box" data-testid="effects-solid-backdrop-box">
                      <label className="checkbox-row">
                        <input
                          type="checkbox"
                          data-testid="effects-solid-backdrop-toggle"
                          checked={solidBackdropOn}
                          onChange={(e) => handleToggleSolidBackdrop(e.target.checked)}
                        />
                        <strong>{t("effectsSolidBackdropToggle")}</strong>
                      </label>
                      <p className="effects-hint-text">{t("effectsSolidBackdropDesc")}</p>

                      {solidBackdropOn && (
                        <div className="effects-chroma-bar" data-testid="effects-chroma-controls">
                          <span className="effects-sub-label">{t("effectsChromaColor")}</span>
                          <div className="effects-chroma-presets">
                            {(["green", "blue", "custom"] as ChromaKeyColorPreset[]).map((preset) => (
                              <button
                                key={preset}
                                type="button"
                                className={`small-btn${normalizedDraft.chromaKey.colorPreset === preset ? " is-active-pill" : ""}`}
                                data-testid={`chroma-preset-${preset}`}
                                onClick={() => handleChromaPreset(preset)}
                              >
                                <span
                                  className="chroma-swatch"
                                  style={{ background: preset === "custom" ? activeChromaHex : CHROMA_PRESET_HEX[preset] }}
                                />
                                {preset === "green"
                                  ? t("effectsChromaGreen")
                                  : preset === "blue"
                                    ? t("effectsChromaBlue")
                                    : t("effectsChromaCustom")}
                              </button>
                            ))}
                            <input
                              type="color"
                              aria-label={t("effectsChromaColor")}
                              data-testid="chroma-color-picker"
                              className="chroma-color-input"
                              value={activeChromaHex}
                              onChange={(e) =>
                                updateDraftGuarded((prev) => ({
                                  ...prev,
                                  chromaKey: {
                                    ...prev.chromaKey,
                                    colorPreset: "custom",
                                    customColor: e.target.value.toLowerCase(),
                                  },
                                }))
                              }
                            />
                            <button
                              type="button"
                              disabled={!hasLiveCamera}
                              title={!hasLiveCamera ? t("effectsEyedropperUnavailable") : undefined}
                              className={`small-btn${eyedropperActive ? " is-active-pill" : ""}`}
                              data-testid="chroma-eyedropper-btn"
                              onClick={() => { if (applyingRef.current) return; setEyedropperActive((v) => !v); }}
                            >
                              <PipetteIcon size={13} />
                              {t("effectsChromaEyedropper")}
                            </button>
                          </div>

                          <div className="effects-chroma-advanced">
                            <label className="effects-slider-field">
                              <div className="effects-slider-head">
                                <span>{t("effectsChromaTolerance")}</span>
                                <strong>{normalizedDraft.chromaKey.tolerance}</strong>
                              </div>
                              <input
                                type="range"
                                min={0}
                                max={100}
                                data-testid="chroma-tolerance-slider"
                                value={normalizedDraft.chromaKey.tolerance}
                                onChange={(e) =>
                                  updateDraftGuarded((prev) => ({
                                    ...prev,
                                    chromaKey: { ...prev.chromaKey, tolerance: Number(e.target.value) },
                                  }))
                                }
                              />
                            </label>
                            <label className="effects-slider-field">
                              <div className="effects-slider-head">
                                <span>{t("effectsChromaSoftness")}</span>
                                <strong>{normalizedDraft.chromaKey.edgeSoftness}</strong>
                              </div>
                              <input
                                type="range"
                                min={0}
                                max={100}
                                data-testid="chroma-softness-slider"
                                value={normalizedDraft.chromaKey.edgeSoftness}
                                onChange={(e) =>
                                  updateDraftGuarded((prev) => ({
                                    ...prev,
                                    chromaKey: { ...prev.chromaKey, edgeSoftness: Number(e.target.value) },
                                  }))
                                }
                              />
                            </label>
                            <label className="effects-slider-field">
                              <div className="effects-slider-head">
                                <span>{t("effectsChromaSpill")}</span>
                                <strong>{normalizedDraft.chromaKey.spillRemoval}</strong>
                              </div>
                              <input
                                type="range"
                                min={0}
                                max={100}
                                data-testid="chroma-spill-slider"
                                value={normalizedDraft.chromaKey.spillRemoval}
                                onChange={(e) =>
                                  updateDraftGuarded((prev) => ({
                                    ...prev,
                                    chromaKey: { ...prev.chromaKey, spillRemoval: Number(e.target.value) },
                                  }))
                                }
                              />
                            </label>
                            <button
                              type="button"
                              className="small-btn"
                              data-testid="chroma-reset-btn"
                              onClick={() =>
                                updateDraftGuarded((prev) => ({
                                  ...prev,
                                  chromaKey: createDefaultChromaKeySettings(),
                                }))
                              }
                            >
                              <RefreshIcon size={12} />
                              {t("effectsChromaReset")}
                            </button>
                          </div>

                          {lowChromaMatch && (
                            <p className="effects-hint-text" data-testid="effects-solid-backdrop-low-match">
                              {t("effectsSolidBackdropLowMatchHint")}
                            </p>
                          )}
                          {!normalizedDraft.recognizeOtherPeople && (
                            <p className="effects-hint-text" data-testid="effects-chroma-primary-ai-note">
                              {t("effectsRecognizeOthersChromaAiNote")}
                            </p>
                          )}
                          <p className="effects-hint-text">{t("effectsSolidBackdropSameColorNote")}</p>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* 3. Video Enhancements (Appearance / Low-Light / Auto Framing) */}
                <div className="effects-section" data-testid="effects-enhancements-section">
                  <h3 className="effects-section-title">{t("effectsEnhancementsTitle")}</h3>

                  <div className="v08-feature-card">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        data-testid="effects-appearance-toggle"
                        checked={normalizedDraft.appearance.enabled}
                        onChange={(e) =>
                          updateDraftGuarded((prev) => ({
                            ...prev,
                            appearance: { ...prev.appearance, enabled: e.target.checked },
                          }))
                        }
                      />
                      <strong>{t("effectsAppearanceLabel")}</strong>
                    </label>
                    <p className="effects-hint-text">{t("effectsAppearanceDesc")}</p>
                    <label className="effects-slider-field">
                      <div className="effects-slider-head">
                        <span>{t("effectsAppearanceStrength")}</span>
                        <strong>{normalizedDraft.appearance.strength}</strong>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        data-testid="effects-appearance-slider"
                        disabled={!normalizedDraft.appearance.enabled}
                        value={normalizedDraft.appearance.strength}
                        onChange={(e) =>
                          updateDraftGuarded((prev) => ({
                            ...prev,
                            appearance: { ...prev.appearance, strength: Number(e.target.value) },
                          }))
                        }
                      />
                    </label>
                  </div>

                  <div className="v08-feature-card">
                    <span className="effects-sub-label">{t("effectsLowLightLabel")}</span>
                    <div className="effects-quality-pills" role="radiogroup" aria-label={t("effectsLowLightLabel")}>
                      {(["off", "auto", "manual"] as LowLightMode[]).map((m) => (
                        <button
                          key={m}
                          type="button"
                          role="radio"
                          aria-checked={normalizedDraft.lowLight.mode === m}
                          className={`small-btn${normalizedDraft.lowLight.mode === m ? " is-active-pill" : ""}`}
                          data-testid={`effects-lowlight-${m}`}
                          onClick={() =>
                            updateDraftGuarded((prev) => ({
                              ...prev,
                              lowLight: { ...prev.lowLight, mode: m },
                            }))
                          }
                        >
                          {m === "off"
                            ? t("effectsLowLightOff")
                            : m === "auto"
                              ? t("effectsLowLightAuto")
                              : t("effectsLowLightManual")}
                        </button>
                      ))}
                    </div>
                    <label className="effects-slider-field">
                      <div className="effects-slider-head">
                        <span>{t("effectsLowLightStrength")}</span>
                        <strong>{normalizedDraft.lowLight.strength}</strong>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        data-testid="effects-lowlight-slider"
                        disabled={normalizedDraft.lowLight.mode !== "manual"}
                        value={normalizedDraft.lowLight.strength}
                        onChange={(e) =>
                          updateDraftGuarded((prev) => ({
                            ...prev,
                            lowLight: { ...prev.lowLight, strength: Number(e.target.value) },
                          }))
                        }
                      />
                    </label>
                  </div>

                  <div className="v08-feature-card">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        data-testid="effects-autoframing-toggle"
                        checked={normalizedDraft.autoFraming.enabled}
                        onChange={(e) =>
                          updateDraftGuarded((prev) => ({
                            ...prev,
                            autoFraming: { ...prev.autoFraming, enabled: e.target.checked },
                          }))
                        }
                      />
                      <strong>{t("effectsAutoFramingLabel")}</strong>
                    </label>
                    <p className="effects-hint-text">{t("effectsAutoFramingDesc")}</p>
                    <label className="effects-slider-field">
                      <div className="effects-slider-head">
                        <span>{t("effectsAutoFramingMaxZoom")}</span>
                        <strong>{normalizedDraft.autoFraming.maxZoom.toFixed(1)}x</strong>
                      </div>
                      <input
                        type="range"
                        min={1.0}
                        max={1.5}
                        step={0.1}
                        data-testid="effects-autoframing-zoom-slider"
                        disabled={!normalizedDraft.autoFraming.enabled}
                        value={normalizedDraft.autoFraming.maxZoom}
                        onChange={(e) =>
                          updateDraftGuarded((prev) => ({
                            ...prev,
                            autoFraming: { ...prev.autoFraming, maxZoom: Number(e.target.value) },
                          }))
                        }
                      />
                    </label>
                  </div>
                </div>

                {/* 4. General Settings (Processing Quality & Remember Settings) */}
                <div className="effects-section" data-testid="effects-common-section">
                  <h3 className="effects-section-title">{t("effectsCommonSettingsTitle")}</h3>
                  <div className="effects-quality-row">
                    <span className="effects-sub-label">{t("effectsQualityLabel")}</span>
                    <div className="effects-quality-pills">
                      {(["auto", "performance", "high_quality"] as ProcessingQualityMode[]).map((q) => (
                        <button
                          key={q}
                          type="button"
                          className={`small-btn${normalizedDraft.quality === q ? " is-active-pill" : ""}`}
                          data-testid={`effects-quality-${q}`}
                          onClick={() => updateDraftGuarded((prev) => ({ ...prev, quality: q }))}
                        >
                          {q === "auto"
                            ? t("effectsQualityAuto")
                            : q === "performance"
                              ? t("effectsQualityPerformance")
                              : t("effectsQualityHigh")}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="effects-subject-pick-row">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        data-testid="effects-recognize-others-checkbox"
                        checked={normalizedDraft.recognizeOtherPeople}
                        onChange={(e) => {
                          const checked = e.target.checked;
                          if (checked) {
                            setSelectingPrimarySubject(false);
                            // M106-03: Flush latest healthy preview anchor before entering All-People mode
                            if (
                              subjectCoordinator &&
                              previewEngineRef.current?.currentPhase === "active" &&
                              previewEngineRef.current.currentPrimarySubjectStatus === "tracking" &&
                              previewEngineRef.current.currentPrimarySubjectAnchor
                            ) {
                              subjectCoordinator.updateDraftObservedAnchor(
                                previewEngineRef.current.currentPrimarySubjectAnchor,
                                previewEngineRef.current.currentPrimarySubjectColorHist
                              );
                            }
                          } else if (subjectCoordinator) {
                            // M106-03: Returning ON -> OFF mints a fresh handoff ticket from latest healthy observation
                            const refreshed = subjectCoordinator.refreshDraftHandoffIntent(
                              getLiveProductionSubject?.() ?? null
                            );
                            setDraftSelectionIntent(refreshed);
                          }
                          updateDraftGuarded((prev) =>
                            normalizeVideoEffectsSettings({
                              ...prev,
                              recognizeOtherPeople: checked,
                            })
                          );
                        }}
                      />
                      <strong>{t("effectsRecognizeOthersLabel")}</strong>
                    </label>
                    <p className="effects-hint-text">{t("effectsRecognizeOthersDesc")}</p>
                    {!normalizedDraft.recognizeOtherPeople && effectActive && (
                      <div>
                        <button
                          type="button"
                          className={`small-btn${selectingPrimarySubject ? " is-active-pill" : ""}`}
                          data-testid="effects-reselect-primary-btn"
                          disabled={!hasLiveCamera}
                          onClick={() => {
                            if (applyingRef.current) return;
                            setEyedropperActive(false);
                            setSelectingPrimarySubject((v) => !v);
                          }}
                        >
                          <UsersIcon size={13} />
                          {selectingPrimarySubject
                            ? t("effectsReselectPrimaryCancel")
                            : t("effectsReselectPrimaryBtn")}
                        </button>
                      </div>
                    )}
                  </div>

                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      data-testid="effects-remember-checkbox"
                      checked={normalizedDraft.rememberSettings}
                      onChange={(e) => updateDraftGuarded((prev) => ({ ...prev, rememberSettings: e.target.checked }))}
                    />
                    <span>{t("effectsRememberLabel")}</span>
                  </label>

                  <p className="effects-hint-text">{t("effectsBlurPrivacyDisclaimer")}</p>
                  <p className="effects-hint-text">{t("effectsFailClosedKeepAudio")}</p>
                </div>
              </>
            ) : (
              <div className="effects-section" data-testid="audio-settings-panel">
                <h3 className="effects-section-title">{t("audioProcessingTitle")}</h3>
                <span className="effects-sub-label">{t("audioNsModeLabel")}</span>
                <div className="effects-quality-pills v08-audio-mode-grid" role="radiogroup" aria-label={t("audioNsModeLabel")}>
                  {(["auto", "standard", "strong", "off"] as NoiseSuppressionMode[]).map((m) => (
                    <button
                      key={m}
                      type="button"
                      role="radio"
                      aria-checked={draftAudio.noiseSuppressionMode === m}
                      className={`small-btn${draftAudio.noiseSuppressionMode === m ? " is-active-pill" : ""}`}
                      data-testid={`audio-ns-mode-${m}`}
                      onClick={() => { if (applyingRef.current) return; draftEditRevRef.current += 1; setDraftAudio({ schemaVersion: 1, noiseSuppressionMode: m }); }}
                    >
                      {modeLabel(m)}
                    </button>
                  ))}
                </div>

                {audioRuntimeStatus && (
                  <div className="v08-status-box" data-testid="audio-runtime-status-badge">
                    <strong>
                      {t("audioNsRequestedVsEffective", {
                        requested: modeLabel(audioRuntimeStatus.requestedMode),
                        effective: effectiveModeLabel(audioRuntimeStatus.effectiveMode),
                      })}
                    </strong>
                    {fallbackMsgKey && (
                      <span className="effects-hint-text">
                        {t("audioNsFallbackPrefix")}
                        {t(fallbackMsgKey)}
                      </span>
                    )}
                  </div>
                )}

                {draftAudio.noiseSuppressionMode === "off" && (
                  <p className="effects-hint-text">{t("audioNsOffNote")}</p>
                )}
                {inCall && hasUnsavedAudio && (
                  <p className="effects-hint-text">{t("audioDraftApplyNote")}</p>
                )}

                <div className="mic-meter-row">
                  <MicIcon size={15} />
                  <span>{t("micLevelLabel")}</span>
                  <div className="mic-meter-track">
                    <div className="mic-meter-fill" style={{ width: `${Math.round(micLevel * 100)}%` }} />
                  </div>
                </div>

                {!inCall && (
                  <div className="v08-feature-card" data-testid="precall-mic-test-card">
                    <h4 className="effects-sub-label">{t("preCallMicTestTitle")}</h4>
                    <p className="effects-hint-text">{t("preCallMicTestDesc")}</p>
                    <div className="effects-quality-pills">
                      {micTestSnap.phase !== "recording" ? (
                        <button
                          type="button"
                          className="small-btn primary"
                          data-testid="precall-mic-test-start-btn"
                          onClick={() =>
                            micTestCtrlRef.current?.start({
                              track: effectiveMicTrack,
                              effectiveMode: audioRuntimeStatus?.effectiveMode ?? "standard",
                            })
                          }
                        >
                          <MicIcon size={13} />
                          {t("preCallMicTestStart")}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="small-btn danger-outline"
                          data-testid="precall-mic-test-stop-btn"
                          onClick={() => micTestCtrlRef.current?.stop()}
                        >
                          {t("preCallMicTestStop")} ({t("preCallMicTestRecording", { sec: micTestSnap.elapsedSec, max: micTestSnap.maxSec })})
                        </button>
                      )}
                      {(micTestSnap.playbackUrl || micTestSnap.phase === "error") && (
                        <button
                          type="button"
                          className="small-btn"
                          data-testid="precall-mic-test-discard-btn"
                          onClick={() => micTestCtrlRef.current?.discard()}
                        >
                          {t("preCallMicTestDiscard")}
                        </button>
                      )}
                    </div>
                    {micTestSnap.playbackUrl && (
                      <div className="v08-mic-playback">
                        <span className="effects-hint-text">
                          {t("preCallMicTestModeBadge", { mode: effectiveModeLabel(micTestSnap.effectiveMode) })}
                        </span>
                        <audio controls src={micTestSnap.playbackUrl} data-testid="precall-mic-test-audio" />
                      </div>
                    )}
                    {micTestSnap.phase === "error" && micTestSnap.error && (
                      <p className="effects-hint-text" data-testid="precall-mic-test-error">
                        {t("preCallMicTestError", { reason: micTestSnap.error })}
                      </p>
                    )}
                  </div>
                )}
              </div>
            )}
            </fieldset>
          </div>
        </div>

        {isRecordingCamera && (
          <div className="banner info" data-testid="effects-recording-lock-banner">
            {activeTab === "audio" ? t("audioRecordingToggleLocked") : t("effectsRecordingToggleLocked")}
          </div>
        )}
        {busyDeleteCount > 0 && (
          <div className="banner info" data-testid="effects-asset-mutation-banner">
            {t("effectsCustomBgLoading")}
          </div>
        )}
        {localError && <div className="banner error" data-testid="effects-local-error-banner">{localError}</div>}

        <div className="modal-footer modal-footer--split">
          <div className="v08-reset-group">
            <button type="button" className="small-btn" data-testid="effects-reset-btn" onClick={handleResetActiveTab} disabled={applying}>
              <RefreshIcon size={13} />
              {activeTab === "audio" ? t("effectsResetAudioOnly") : t("effectsResetVideoOnly")}
            </button>
            <span className="effects-hint-text">{t("effectsResetScopeNote")}</span>
          </div>
          <div className="modal-footer-right">
            <button type="button" data-testid="effects-cancel-btn" onClick={requestClose} disabled={applying}>
              {t("cancel")}
            </button>
            <button
              type="button"
              className="primary"
              data-testid="effects-apply-btn"
              onClick={() => void handleApplyClick()}
              disabled={applying || busyAssetMutation || recordingToggleBlocked || videoApplyBlockedByPreview || customBgSelectionInvalid}
            >
              <CheckIcon size={15} />
              {t("effectsApply")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
