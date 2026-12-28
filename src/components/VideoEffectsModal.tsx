import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MessageKey } from "../i18n/messages";
import type {
  AudioFallbackReason,
  AudioProcessingRuntimeStatus,
  AudioProcessingSettings,
  NoiseSuppressionMode,
} from "../media/audio/audioTypes";
import { createDefaultAudioProcessingSettings } from "../media/audio/audioTypes";
import { isCameraRecordingAudioModeToggleBlocked } from "../media/audio/MicAudioProcessor";
import {
  PRE_CALL_MIC_TEST_DEFAULT_SEC,
  PreCallMicTestController,
  type PreCallMicTestSnapshot,
} from "../media/audio/PreCallMicTestController";
import { blurIntensityToPreset, blurPresetToIntensity } from "../media/videoEffects/BackgroundBlur";
import { BUILTIN_BACKGROUNDS } from "../media/videoEffects/builtinBackgrounds";
import {
  areVideoEffectsSettingsEqual,
  CHROMA_PRESET_HEX,
  cloneVideoEffectsSettings,
  createDefaultChromaKeySettings,
  createDefaultVideoEffectsSettings,
  getActiveChromaHex,
  isEffectActive,
  needsAppearanceEnhancement,
  needsAutoFraming,
  needsLowLightEnhancement,
  type BackgroundDetectionMode,
  type BlurPreset,
  type ChromaKeyColorPreset,
  type CustomBackgroundItem,
  type LowLightMode,
  type ProcessingQualityMode,
  type VideoEffectsSettings,
  type VideoEffectsTelemetry,
} from "../media/videoEffects/types";
import {
  isCameraRecordingEffectToggleBlocked,
  VideoEffectsEngine,
} from "../media/videoEffects/VideoEffectsEngine";
import {
  CheckIcon,
  ChevronDownIcon,
  EditIcon,
  ImagePlusIcon,
  MicIcon,
  PipetteIcon,
  RefreshIcon,
  ShieldCheckIcon,
  SparklesIcon,
  TrashIcon,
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
  initialTab?: "video" | "audio";
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  onClose: () => void;
  onApply: (nextSettings: VideoEffectsSettings) => Promise<void> | void;
  onApplyAudio?: (nextAudio: AudioProcessingSettings) => Promise<void> | void;
  onAddBackgroundFiles: (files: File[]) => Promise<{ added: CustomBackgroundItem[]; errors: string[] }>;
  onRenameBackground: (id: string, newName: string) => Promise<void>;
  onDeleteBackgrounds: (ids: string[]) => Promise<void>;
}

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
  initialTab = "video",
  t,
  onClose,
  onApply,
  onApplyAudio,
  onAddBackgroundFiles,
  onRenameBackground,
  onDeleteBackgrounds,
}) => {
  const effectiveAppliedAudio = useMemo(
    () => appliedAudioSettings ?? createDefaultAudioProcessingSettings(),
    [appliedAudioSettings]
  );

  const [activeTab, setActiveTab] = useState<"video" | "audio">(initialTab);
  const [draft, setDraft] = useState<VideoEffectsSettings>(() => cloneVideoEffectsSettings(appliedSettings));
  const [draftAudio, setDraftAudio] = useState<AudioProcessingSettings>(() => ({ ...effectiveAppliedAudio }));
  const [explicitVideoReset, setExplicitVideoReset] = useState(false);
  const [explicitAudioReset, setExplicitAudioReset] = useState(false);
  const [compareOriginal, setCompareOriginal] = useState(false);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [eyedropperActive, setEyedropperActive] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedBgIds, setSelectedBgIds] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [busyUpload, setBusyUpload] = useState(false);
  const [applying, setApplying] = useState(false);
  const [localError, setLocalError] = useState("");
  const [previewFaceStatus, setPreviewFaceStatus] = useState<string | null>(null);
  const [previewTelemetry, setPreviewTelemetry] = useState<VideoEffectsTelemetry | null>(null);
  const [previewStream, setPreviewStream] = useState<MediaStream | null>(null);
  const [micTestSnap, setMicTestSnap] = useState<PreCallMicTestSnapshot>({
    phase: "idle",
    elapsedSec: 0,
    maxSec: PRE_CALL_MIC_TEST_DEFAULT_SEC,
    playbackUrl: null,
    effectiveMode: "standard",
    error: null,
  });

  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewEngineRef = useRef<VideoEffectsEngine | null>(null);
  const micTestCtrlRef = useRef<PreCallMicTestController | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const wasOpenRef = useRef(false);
  const previewSeqRef = useRef(0);

  if (!micTestCtrlRef.current) {
    micTestCtrlRef.current = new PreCallMicTestController((snap) => setMicTestSnap(snap));
  }

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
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
      setLocalError("");
      setPreviewFaceStatus(null);
      setPreviewTelemetry(null);
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      setActiveTab(initialTab);
      setDraft(cloneVideoEffectsSettings(appliedSettings));
      setDraftAudio({ ...effectiveAppliedAudio });
      setCompareOriginal(false);
      setEyedropperActive(false);
      setSelectMode(false);
      setSelectedBgIds([]);
      setExplicitVideoReset(false);
      setExplicitAudioReset(false);
      setLocalError("");
      setPreviewFaceStatus(null);
      setPreviewTelemetry(null);
    }
  }, [open, initialTab, appliedSettings, effectiveAppliedAudio]);

  // Discard any pre-call mic loopback when entering a call
  useEffect(() => {
    if (inCall) {
      micTestCtrlRef.current?.discard();
    }
  }, [inCall]);

  // Compare toggle ONLY suppresses optional enhancements (appearance/lowLight/autoFraming);
  // it NEVER drops background blur/virtual background privacy protection!
  const effectivePreviewDraft = useMemo<VideoEffectsSettings>(() => {
    if (!compareOriginal) return draft;
    return {
      ...cloneVideoEffectsSettings(draft),
      appearance: { ...draft.appearance, enabled: false },
      lowLight: { ...draft.lowLight, mode: "off" },
      autoFraming: { ...draft.autoFraming, enabled: false },
    };
  }, [draft, compareOriginal]);

  useEffect(() => {
    if (!open) return;
    if (cameraOff || !rawCameraStream) {
      previewEngineRef.current?.stop();
      setPreviewStream(null);
      return;
    }
    if (!isEffectActive(effectivePreviewDraft)) {
      previewEngineRef.current?.stop();
      setPreviewStream(rawCameraStream);
      setPreviewFaceStatus(null);
      return;
    }

    const myPreviewSeq = ++previewSeqRef.current;
    if (!previewEngineRef.current) {
      // V87-01 (v0.8.8): Guard callbacks by CURRENT engine instance (`previewEngineRef.current === created`),
      // NEVER by initial `myPreviewSeq`, so slider updates keep delivering runtime errors & live telemetry!
      const created = new VideoEffectsEngine({
        isPreview: true,
        callbacks: {
          onFailure: (info) => {
            if (previewEngineRef.current === created) {
              setLocalError(info.message);
            }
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
        },
      });
      previewEngineRef.current = created;
    }
    const engine = previewEngineRef.current;
    engine.setCustomBackgrounds(customBackgrounds);
    void engine.configure(rawCameraStream, effectivePreviewDraft, customBackgrounds).then((out) => {
      if (previewSeqRef.current !== myPreviewSeq) return;
      setPreviewStream(out);
      setPreviewFaceStatus(engine.currentFaceTrackerStatus);
    });
    return () => {
      previewSeqRef.current += 1;
    };
  }, [open, cameraOff, rawCameraStream, effectivePreviewDraft, customBackgrounds]);

  useEffect(() => {
    const el = previewVideoRef.current;
    if (!el) return;
    el.srcObject = previewStream;
    if (previewStream) void el.play().catch(() => {});
  }, [previewStream, open, activeTab]);

  useEffect(() => {
    return () => {
      previewEngineRef.current?.dispose();
      previewEngineRef.current = null;
      micTestCtrlRef.current?.discard();
    };
  }, []);

  const hasUnsavedVideo = useMemo(
    () => explicitVideoReset || !areVideoEffectsSettingsEqual(draft, appliedSettings),
    [draft, appliedSettings, explicitVideoReset]
  );
  const hasUnsavedAudio =
    explicitAudioReset || draftAudio.noiseSuppressionMode !== effectiveAppliedAudio.noiseSuppressionMode;
  const hasUnsavedChanges = hasUnsavedVideo || hasUnsavedAudio;

  if (!open) return null;

  const requestClose = () => {
    if (hasUnsavedChanges && !window.confirm(t("effectsUnsavedConfirm"))) return;
    micTestCtrlRef.current?.discard();
    onClose();
  };

  const handleSelectNone = () => {
    setLocalError("");
    setEyedropperActive(false);
    setDraft((prev) => ({ ...prev, effect: "none" }));
  };

  const handleSelectBlur = (preset: BlurPreset) => {
    setLocalError("");
    setDraft((prev) => ({
      ...prev,
      effect: "blur",
      blurPreset: preset,
      blurIntensity: blurPresetToIntensity(preset),
    }));
  };

  const handleBlurSliderChange = (intensity: number) => {
    setDraft((prev) => ({
      ...prev,
      effect: "blur",
      blurIntensity: intensity,
      blurPreset: blurIntensityToPreset(intensity),
    }));
  };

  const handleSelectBackground = (bgId: string) => {
    setLocalError("");
    setDraft((prev) => ({ ...prev, effect: "virtual_background", backgroundId: bgId }));
  };

  const handleSelectDetection = (mode: BackgroundDetectionMode) => {
    setLocalError("");
    if (mode !== "chroma_key") setEyedropperActive(false);
    setDraft((prev) => ({ ...prev, detectionMode: mode }));
  };

  const handleChromaPreset = (preset: ChromaKeyColorPreset) => {
    setDraft((prev) => ({
      ...prev,
      chromaKey: {
        ...prev.chromaKey,
        colorPreset: preset,
        customColor: preset === "custom" ? prev.chromaKey.customColor : CHROMA_PRESET_HEX[preset],
      },
    }));
  };

  const handlePreviewClick = (ev: React.MouseEvent<HTMLDivElement>) => {
    if (!eyedropperActive || !previewEngineRef.current) return;
    const rect = ev.currentTarget.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;
    const sampled = previewEngineRef.current.sampleColorAtPreviewRect({
      clickNormX: (ev.clientX - rect.left) / rect.width,
      clickNormY: (ev.clientY - rect.top) / rect.height,
      containerWidth: rect.width,
      containerHeight: rect.height,
      mirrored: true,
      objectFit: "contain",
    });
    if (sampled) {
      setDraft((prev) => ({
        ...prev,
        chromaKey: { ...prev.chromaKey, colorPreset: "custom", customColor: sampled },
      }));
    }
    setEyedropperActive(false);
  };

  const handleFilesSelected = async (fileList: FileList | File[]) => {
    const files = Array.from(fileList);
    if (files.length === 0) return;
    setLocalError("");
    setBusyUpload(true);
    try {
      const { added, errors } = await onAddBackgroundFiles(files);
      if (added.length > 0) {
        setDraft((prev) => ({ ...prev, effect: "virtual_background", backgroundId: added[0].id }));
      }
      if (errors.length > 0) setLocalError(errors.join(" / "));
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyUpload(false);
    }
  };

  const handleRenameClick = async (bg: CustomBackgroundItem, ev: React.MouseEvent) => {
    ev.stopPropagation();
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
    if (activeBackgroundId && bgId === activeBackgroundId) {
      setLocalError(t("effectsDeleteBlockedInUse"));
      return;
    }
    try {
      await onDeleteBackgrounds([bgId]);
      setSelectedBgIds((prev) => prev.filter((x) => x !== bgId));
      setDraft((prev) =>
        prev.backgroundId === bgId
          ? cloneVideoEffectsSettings(appliedSettings)
          : prev
      );
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleDeleteSelectedBatch = async () => {
    const deletable = selectedBgIds.filter((id) => id !== activeBackgroundId);
    if (deletable.length === 0) {
      if (selectedBgIds.length > 0) {
        setLocalError(t("effectsDeleteBlockedInUse"));
      }
      return;
    }
    try {
      await onDeleteBackgrounds(deletable);
      setSelectedBgIds([]);
      setSelectMode(false);
      setDraft((prev) =>
        prev.backgroundId && deletable.includes(prev.backgroundId)
          ? cloneVideoEffectsSettings(appliedSettings)
          : prev
      );
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const videoRecordingToggleBlocked = isCameraRecordingEffectToggleBlocked({
    isRecordingCamera,
    currentSettings: appliedSettings,
    nextSettings: draft,
  });
  const audioRecordingToggleBlocked = isCameraRecordingAudioModeToggleBlocked({
    isRecordingCamera,
    currentMode: effectiveAppliedAudio.noiseSuppressionMode,
    nextMode: draftAudio.noiseSuppressionMode,
  });
  const recordingToggleBlocked = videoRecordingToggleBlocked || audioRecordingToggleBlocked;

  const handleApplyClick = async () => {
    if (videoRecordingToggleBlocked) {
      setLocalError(t("effectsRecordingToggleLocked"));
      return;
    }
    if (audioRecordingToggleBlocked) {
      setLocalError(t("audioRecordingToggleLocked"));
      return;
    }
    setLocalError("");
    setApplying(true);
    try {
      // V83-02 (v0.8.8): Only invoke video onApply when video draft actually changed
      // so audio-only Apply NEVER overwrites untouched future-schema video settings!
      if (hasUnsavedVideo) {
        await onApply(draft);
        setExplicitVideoReset(false);
      }
      if (onApplyAudio && hasUnsavedAudio) {
        await onApplyAudio(draftAudio);
        setExplicitAudioReset(false);
      }
      micTestCtrlRef.current?.discard();
      onClose();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  const handleResetActiveTab = () => {
    setLocalError("");
    setEyedropperActive(false);
    if (activeTab === "audio") {
      setDraftAudio(createDefaultAudioProcessingSettings());
      setExplicitAudioReset(true);
    } else {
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

  const activeChromaHex = getActiveChromaHex(draft.chromaKey);
  const anyEnhancementOn =
    needsAppearanceEnhancement(draft) ||
    needsLowLightEnhancement(draft) ||
    needsAutoFraming(draft);
  const fallbackMsgKey = audioRuntimeStatus ? fallbackReasonToKey(audioRuntimeStatus.fallbackReason) : null;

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
          <button type="button" className="icon-btn" data-testid="effects-close-btn" aria-label={t("close")} onClick={requestClose}>
            <XIcon size={16} />
          </button>
        </div>

        <div className="effects-body">
          <div className="effects-preview-col">
            <div
              className={`effects-preview-stage${eyedropperActive ? " is-eyedropper" : ""}`}
              data-testid="effects-preview-stage"
              onClick={handlePreviewClick}
            >
              {previewStream && !cameraOff ? (
                <video ref={previewVideoRef} data-testid="effects-preview-video" autoPlay playsInline muted className="effects-preview-video" />
              ) : (
                <div className="effects-preview-empty">
                  <VideoOffIcon size={28} />
                  <span>{t("effectsPreviewUnavailable")}</span>
                </div>
              )}
              {compareOriginal && anyEnhancementOn && !cameraOff && (
                <div className="effects-eyedropper-banner" data-testid="effects-compare-banner">
                  <span>{t("effectsCompareOverlayBanner")}</span>
                </div>
              )}
              {eyedropperActive && (
                <div className="effects-eyedropper-banner">
                  <PipetteIcon size={14} />
                  <span>{t("effectsChromaEyedropperActive")}</span>
                </div>
              )}
            </div>

            {anyEnhancementOn && !cameraOff && (
              <button
                type="button"
                className={`small-btn effects-compare-btn${compareOriginal ? " is-active-pill" : ""}`}
                data-testid="effects-compare-toggle-btn"
                onClick={() => setCompareOriginal((v) => !v)}
              >
                {compareOriginal ? t("effectsCompareActive") : t("effectsCompareToggle")}
              </button>
            )}

            <div className="effects-privacy-strip">
              <div className="effects-status-row">
                <span className={`effects-status-dot${isEffectActive(draft) ? " is-on" : ""}`} />
                <strong>{isEffectActive(draft) ? t("effectsStatusActive") : t("effectsStatusOff")}</strong>
              </div>
              {needsAppearanceEnhancement(draft) && (
                <div className="effects-hint-text" data-testid="effects-appearance-runtime-status">
                  {previewFaceStatus
                    ? t("effectsAppearanceStatusFailed")
                    : previewTelemetry?.appearanceStatus === "active"
                      ? t("effectsAppearanceStatusActive", {
                          count: previewTelemetry.faceDetectedCount ?? 1,
                          strength: draft.appearance.strength,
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
              {previewFaceStatus && (needsAppearanceEnhancement(draft) || needsAutoFraming(draft)) && (
                <div className="effects-hint-text" data-testid="effects-face-unavailable-notice">
                  {t("effectsOptionalFaceUnavailable")}
                </div>
              )}
              <div className="effects-local-note" data-testid="effects-local-processing-note">
                <ShieldCheckIcon size={14} />
                <span>{t("effectsLocalProcessingNote")}</span>
              </div>
            </div>
          </div>

          <div className="effects-controls-col">
            {activeTab === "video" ? (
              <>
                <div className="effects-section" data-testid="effects-enhancements-section">
                  <h3 className="effects-section-title">{t("effectsEnhancementsTitle")}</h3>

                  <div className="v08-feature-card">
                    <label className="checkbox-row">
                      <input
                        type="checkbox"
                        data-testid="effects-appearance-toggle"
                        checked={draft.appearance.enabled}
                        onChange={(e) =>
                          setDraft((prev) => ({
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
                        <strong>{draft.appearance.strength}</strong>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        data-testid="effects-appearance-slider"
                        disabled={!draft.appearance.enabled}
                        value={draft.appearance.strength}
                        onChange={(e) =>
                          setDraft((prev) => ({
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
                          aria-checked={draft.lowLight.mode === m}
                          className={`small-btn${draft.lowLight.mode === m ? " is-active-pill" : ""}`}
                          data-testid={`effects-lowlight-${m}`}
                          onClick={() =>
                            setDraft((prev) => ({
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
                        <strong>{draft.lowLight.strength}</strong>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={100}
                        data-testid="effects-lowlight-slider"
                        disabled={draft.lowLight.mode !== "manual"}
                        value={draft.lowLight.strength}
                        onChange={(e) =>
                          setDraft((prev) => ({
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
                        checked={draft.autoFraming.enabled}
                        onChange={(e) =>
                          setDraft((prev) => ({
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
                        <strong>{draft.autoFraming.maxZoom.toFixed(1)}x</strong>
                      </div>
                      <input
                        type="range"
                        min={1.0}
                        max={1.5}
                        step={0.1}
                        data-testid="effects-autoframing-zoom-slider"
                        disabled={!draft.autoFraming.enabled}
                        value={draft.autoFraming.maxZoom}
                        onChange={(e) =>
                          setDraft((prev) => ({
                            ...prev,
                            autoFraming: { ...prev.autoFraming, maxZoom: Number(e.target.value) },
                          }))
                        }
                      />
                    </label>
                  </div>
                </div>

                <div className="effects-section">
                  <h3 className="effects-section-title">{t("effectsBlur")}</h3>
                  <div className="effects-preset-grid" role="radiogroup" aria-label={t("effectsBlur")}>
                    <button
                      type="button"
                      role="radio"
                      aria-checked={draft.effect === "none"}
                      className={`effect-card${draft.effect === "none" ? " is-selected" : ""}`}
                      data-testid="effect-card-none"
                      title={t("effectsNone")}
                      onClick={handleSelectNone}
                    >
                      <span className="effect-card-thumb effect-thumb-none"><XIcon size={20} /></span>
                      <span className="effect-card-label">{t("effectsNone")}</span>
                      {draft.effect === "none" && <span className="effect-card-check" aria-hidden="true"><CheckIcon size={12} /></span>}
                    </button>
                    {(["light", "standard", "strong"] as BlurPreset[]).map((preset) => {
                      const selected = draft.effect === "blur" && draft.blurPreset === preset;
                      const labelKey: MessageKey =
                        preset === "light" ? "effectsBlurLight" : preset === "standard" ? "effectsBlurStandard" : "effectsBlurStrong";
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
                          <span className={`effect-card-thumb effect-thumb-blur-${preset}`}><SparklesIcon size={18} /></span>
                          <span className="effect-card-label">
                            {t(labelKey)}
                            {preset === "standard" && <span className="effect-rec-dot" title={t("effectsBlurRecommended")}>★</span>}
                          </span>
                          {selected && <span className="effect-card-check" aria-hidden="true"><CheckIcon size={12} /></span>}
                        </button>
                      );
                    })}
                  </div>
                  <p className="effects-hint-text">{t("effectsQualityNote")}</p>
                </div>

                <div
                  className={`effects-section${dragOver ? " is-drag-over" : ""}`}
                  onDragOver={(e) => { e.preventDefault(); setDragOver(true); }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragOver(false);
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
                      const selected = draft.effect === "virtual_background" && draft.backgroundId === bg.id;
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

                    {BUILTIN_BACKGROUNDS.map((bg) => {
                      const selected = draft.effect === "virtual_background" && draft.backgroundId === bg.id;
                      const label = t(bg.labelKey as MessageKey);
                      return (
                        <button
                          key={bg.id}
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          className={`effect-card${selected ? " is-selected" : ""}`}
                          data-testid={`effect-card-${bg.id}`}
                          title={label}
                          onClick={() => handleSelectBackground(bg.id)}
                        >
                          <img src={bg.url} alt={label} className="effect-card-img" loading="lazy" />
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
                </div>

                <div className="effects-section">
                  <h3 className="effects-section-title">{t("effectsDetectionMode")}</h3>
                  <div className="effects-detect-grid" role="radiogroup" aria-label={t("effectsDetectionMode")}>
                    <button type="button" role="radio" aria-checked={draft.detectionMode === "ai"} className={`effects-detect-card${draft.detectionMode === "ai" ? " is-selected" : ""}`} data-testid="effects-detect-ai" onClick={() => handleSelectDetection("ai")}>
                      <strong>{t("effectsDetectionAi")}</strong>
                      <span>{t("effectsDetectionAiDesc")}</span>
                    </button>
                    <button type="button" role="radio" aria-checked={draft.detectionMode === "chroma_key"} className={`effects-detect-card${draft.detectionMode === "chroma_key" ? " is-selected" : ""}`} data-testid="effects-detect-chroma" onClick={() => handleSelectDetection("chroma_key")}>
                      <strong>{t("effectsDetectionChroma")}</strong>
                      <span>{t("effectsDetectionChromaDesc")}</span>
                    </button>
                  </div>

                  {draft.detectionMode === "chroma_key" && (
                    <div className="effects-chroma-bar" data-testid="effects-chroma-controls">
                      <span className="effects-sub-label">{t("effectsChromaColor")}</span>
                      <div className="effects-chroma-presets">
                        {(["green", "blue", "custom"] as ChromaKeyColorPreset[]).map((preset) => (
                          <button
                            key={preset}
                            type="button"
                            className={`small-btn${draft.chromaKey.colorPreset === preset ? " is-active-pill" : ""}`}
                            data-testid={`chroma-preset-${preset}`}
                            onClick={() => handleChromaPreset(preset)}
                          >
                            <span className="chroma-swatch" style={{ background: preset === "custom" ? activeChromaHex : CHROMA_PRESET_HEX[preset] }} />
                            {preset === "green" ? t("effectsChromaGreen") : preset === "blue" ? t("effectsChromaBlue") : t("effectsChromaCustom")}
                          </button>
                        ))}
                        <input
                          type="color"
                          aria-label={t("effectsChromaColor")}
                          data-testid="chroma-color-picker"
                          className="chroma-color-input"
                          value={activeChromaHex}
                          onChange={(e) => setDraft((prev) => ({ ...prev, chromaKey: { ...prev.chromaKey, colorPreset: "custom", customColor: e.target.value.toLowerCase() } }))}
                        />
                        <button type="button" className={`small-btn${eyedropperActive ? " is-active-pill" : ""}`} data-testid="chroma-eyedropper-btn" onClick={() => setEyedropperActive((v) => !v)}>
                          <PipetteIcon size={13} />
                          {t("effectsChromaEyedropper")}
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <div className="effects-section">
                  <button type="button" className="effects-accordion-btn" data-testid="effects-advanced-toggle" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen((v) => !v)}>
                    <ChevronDownIcon size={15} className={`effects-accordion-caret${advancedOpen ? " is-open" : ""}`} />
                    <span>{t("effectsAdvanced")}</span>
                  </button>

                  {advancedOpen && (
                    <div className="effects-advanced-panel" data-testid="effects-advanced-panel">
                      <label className="effects-slider-field">
                        <div className="effects-slider-head">
                          <span>{t("effectsBlurIntensityLabel")}</span>
                          <strong>{draft.blurIntensity}%</strong>
                        </div>
                        <input type="range" min={0} max={100} data-testid="effects-blur-slider" disabled={draft.effect !== "blur"} value={draft.blurIntensity} onChange={(e) => handleBlurSliderChange(Number(e.target.value))} />
                      </label>

                      {draft.detectionMode === "chroma_key" && (
                        <div className="effects-chroma-advanced">
                          <label className="effects-slider-field">
                            <div className="effects-slider-head"><span>{t("effectsChromaTolerance")}</span><strong>{draft.chromaKey.tolerance}</strong></div>
                            <input type="range" min={0} max={100} data-testid="chroma-tolerance-slider" value={draft.chromaKey.tolerance} onChange={(e) => setDraft((prev) => ({ ...prev, chromaKey: { ...prev.chromaKey, tolerance: Number(e.target.value) } }))} />
                          </label>
                          <label className="effects-slider-field">
                            <div className="effects-slider-head"><span>{t("effectsChromaSoftness")}</span><strong>{draft.chromaKey.edgeSoftness}</strong></div>
                            <input type="range" min={0} max={100} data-testid="chroma-softness-slider" value={draft.chromaKey.edgeSoftness} onChange={(e) => setDraft((prev) => ({ ...prev, chromaKey: { ...prev.chromaKey, edgeSoftness: Number(e.target.value) } }))} />
                          </label>
                          <label className="effects-slider-field">
                            <div className="effects-slider-head"><span>{t("effectsChromaSpill")}</span><strong>{draft.chromaKey.spillRemoval}</strong></div>
                            <input type="range" min={0} max={100} data-testid="chroma-spill-slider" value={draft.chromaKey.spillRemoval} onChange={(e) => setDraft((prev) => ({ ...prev, chromaKey: { ...prev.chromaKey, spillRemoval: Number(e.target.value) } }))} />
                          </label>
                          <button type="button" className="small-btn" data-testid="chroma-reset-btn" onClick={() => setDraft((prev) => ({ ...prev, chromaKey: createDefaultChromaKeySettings() }))}>
                            <RefreshIcon size={12} />
                            {t("effectsChromaReset")}
                          </button>
                        </div>
                      )}

                      <div className="effects-quality-row">
                        <span className="effects-sub-label">{t("effectsQualityLabel")}</span>
                        <div className="effects-quality-pills">
                          {(["auto", "performance", "high_quality"] as ProcessingQualityMode[]).map((q) => (
                            <button key={q} type="button" className={`small-btn${draft.quality === q ? " is-active-pill" : ""}`} data-testid={`effects-quality-${q}`} onClick={() => setDraft((prev) => ({ ...prev, quality: q }))}>
                              {q === "auto" ? t("effectsQualityAuto") : q === "performance" ? t("effectsQualityPerformance") : t("effectsQualityHigh")}
                            </button>
                          ))}
                        </div>
                      </div>

                      <label className="checkbox-row">
                        <input type="checkbox" checked={draft.rememberSettings} onChange={(e) => setDraft((prev) => ({ ...prev, rememberSettings: e.target.checked }))} />
                        <span>{t("effectsRememberLabel")}</span>
                      </label>

                      <p className="effects-hint-text">{t("effectsBlurPrivacyDisclaimer")}</p>
                      <p className="effects-hint-text">{t("effectsFailClosedKeepAudio")}</p>
                      {(previewTelemetry || effectsTelemetry) && (
                        <details className="v08-diagnostics" data-testid="effects-diagnostics-panel">
                          <summary className="effects-hint-text">{t("effectsDiagnosticsLabel")}</summary>
                          <pre className="effects-hint-text" style={{ whiteSpace: "pre-wrap", fontSize: "11px" }}>
                            {JSON.stringify(previewTelemetry ?? effectsTelemetry, null, 2)}
                          </pre>
                        </details>
                      )}
                    </div>
                  )}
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
                      onClick={() => setDraftAudio({ schemaVersion: 1, noiseSuppressionMode: m })}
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
          </div>
        </div>

        {isRecordingCamera && (
          <div className="banner info" data-testid="effects-recording-lock-banner">
            {activeTab === "audio" ? t("audioRecordingToggleLocked") : t("effectsRecordingToggleLocked")}
          </div>
        )}
        {localError && <div className="banner error">{localError}</div>}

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
            <button type="button" className="primary" data-testid="effects-apply-btn" onClick={() => void handleApplyClick()} disabled={applying || recordingToggleBlocked}>
              <CheckIcon size={15} />
              {t("effectsApply")}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
