import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MessageKey } from "../i18n/messages";
import { blurIntensityToPreset, blurPresetToIntensity } from "../media/videoEffects/BackgroundBlur";
import { BUILTIN_BACKGROUNDS } from "../media/videoEffects/builtinBackgrounds";
import {
  CHROMA_PRESET_HEX,
  createDefaultChromaKeySettings,
  createDefaultVideoEffectsSettings,
  getActiveChromaHex,
  isEffectActive,
  type BackgroundDetectionMode,
  type BlurPreset,
  type ChromaKeyColorPreset,
  type CustomBackgroundItem,
  type ProcessingQualityMode,
  type VideoEffectsSettings,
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
  cameraOff: boolean;
  appliedSettings: VideoEffectsSettings;
  activeBackgroundId?: string | null;
  isRecordingCamera?: boolean;
  customBackgrounds: ReadonlyArray<CustomBackgroundItem>;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  onClose: () => void;
  onApply: (nextSettings: VideoEffectsSettings) => Promise<void> | void;
  onAddBackgroundFiles: (files: File[]) => Promise<{ added: CustomBackgroundItem[]; errors: string[] }>;
  onRenameBackground: (id: string, newName: string) => Promise<void>;
  onDeleteBackgrounds: (ids: string[]) => Promise<void>;
}

function settingsEqual(a: VideoEffectsSettings, b: VideoEffectsSettings): boolean {
  return (
    a.effect === b.effect &&
    a.blurPreset === b.blurPreset &&
    a.blurIntensity === b.blurIntensity &&
    a.backgroundId === b.backgroundId &&
    a.detectionMode === b.detectionMode &&
    a.quality === b.quality &&
    a.rememberSettings === b.rememberSettings &&
    a.chromaKey.colorPreset === b.chromaKey.colorPreset &&
    a.chromaKey.customColor === b.chromaKey.customColor &&
    a.chromaKey.tolerance === b.chromaKey.tolerance &&
    a.chromaKey.edgeSoftness === b.chromaKey.edgeSoftness &&
    a.chromaKey.spillRemoval === b.chromaKey.spillRemoval
  );
}

export const VideoEffectsModal: React.FC<VideoEffectsModalProps> = ({
  open,
  inCall,
  rawCameraStream,
  cameraOff,
  appliedSettings,
  activeBackgroundId = null,
  isRecordingCamera = false,
  customBackgrounds,
  t,
  onClose,
  onApply,
  onAddBackgroundFiles,
  onRenameBackground,
  onDeleteBackgrounds,
}) => {
  const [draft, setDraft] = useState<VideoEffectsSettings>(() => ({
    ...appliedSettings,
    chromaKey: { ...appliedSettings.chromaKey },
  }));
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [eyedropperActive, setEyedropperActive] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedBgIds, setSelectedBgIds] = useState<string[]>([]);
  const [dragOver, setDragOver] = useState(false);
  const [busyUpload, setBusyUpload] = useState(false);
  const [applying, setApplying] = useState(false);
  const [localError, setLocalError] = useState("");
  const [previewStream, setPreviewStream] = useState<MediaStream | null>(null);

  const previewVideoRef = useRef<HTMLVideoElement | null>(null);
  const previewEngineRef = useRef<VideoEffectsEngine | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const wasOpenRef = useRef(false);
  const previewSeqRef = useRef(0);

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      previewEngineRef.current?.dispose();
      previewEngineRef.current = null;
      setPreviewStream(null);
      setEyedropperActive(false);
      setSelectMode(false);
      setSelectedBgIds([]);
      setLocalError("");
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      setDraft({ ...appliedSettings, chromaKey: { ...appliedSettings.chromaKey } });
      setEyedropperActive(false);
      setSelectMode(false);
      setSelectedBgIds([]);
      setLocalError("");
    }
  }, [open, appliedSettings]);

  useEffect(() => {
    if (!open) return;
    if (cameraOff || !rawCameraStream) {
      previewEngineRef.current?.stop();
      setPreviewStream(null);
      return;
    }
    if (!isEffectActive(draft)) {
      previewEngineRef.current?.stop();
      setPreviewStream(rawCameraStream);
      return;
    }

    const myPreviewSeq = ++previewSeqRef.current;
    if (!previewEngineRef.current) {
      previewEngineRef.current = new VideoEffectsEngine({
        isPreview: true,
        callbacks: {
          onFailure: (info) => {
            if (previewSeqRef.current === myPreviewSeq) {
              setLocalError(info.message);
            }
          },
        },
      });
    }
    const engine = previewEngineRef.current;
    engine.setCustomBackgrounds(customBackgrounds);
    void engine.configure(rawCameraStream, draft, customBackgrounds).then((out) => {
      if (previewSeqRef.current !== myPreviewSeq) return;
      setPreviewStream(out);
    });
    return () => {
      previewSeqRef.current += 1;
    };
  }, [open, cameraOff, rawCameraStream, draft, customBackgrounds]);

  useEffect(() => {
    const el = previewVideoRef.current;
    if (!el) return;
    el.srcObject = previewStream;
    if (previewStream) void el.play().catch(() => {});
  }, [previewStream, open]);

  useEffect(() => {
    return () => {
      previewEngineRef.current?.dispose();
      previewEngineRef.current = null;
    };
  }, []);

  const hasUnsavedChanges = useMemo(() => !settingsEqual(draft, appliedSettings), [draft, appliedSettings]);
  if (!open) return null;

  const requestClose = () => {
    if (hasUnsavedChanges && !window.confirm(t("effectsUnsavedConfirm"))) return;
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
    const sampled = previewEngineRef.current.sampleColorAt(
      (ev.clientX - rect.left) / rect.width,
      (ev.clientY - rect.top) / rect.height,
      true
    );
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
      // Only update local modal draft if the user was previewing the deleted non-active image
      setDraft((prev) =>
        prev.backgroundId === bgId
          ? { ...appliedSettings, chromaKey: { ...appliedSettings.chromaKey } }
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
          ? { ...appliedSettings, chromaKey: { ...appliedSettings.chromaKey } }
          : prev
      );
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    }
  };

  const recordingToggleBlocked = isCameraRecordingEffectToggleBlocked({
    isRecordingCamera,
    currentSettings: appliedSettings,
    nextSettings: draft,
  });

  const handleApplyClick = async () => {
    if (recordingToggleBlocked) {
      setLocalError(t("effectsRecordingToggleLocked"));
      return;
    }
    setLocalError("");
    setApplying(true);
    try {
      await onApply(draft);
      onClose();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  const activeChromaHex = getActiveChromaHex(draft.chromaKey);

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
              {eyedropperActive && (
                <div className="effects-eyedropper-banner">
                  <PipetteIcon size={14} />
                  <span>{t("effectsChromaEyedropperActive")}</span>
                </div>
              )}
            </div>

            <div className="effects-privacy-strip">
              <div className="effects-status-row">
                <span className={`effects-status-dot${isEffectActive(draft) ? " is-on" : ""}`} />
                <strong>{isEffectActive(draft) ? t("effectsStatusActive") : t("effectsStatusOff")}</strong>
              </div>
              <div className="effects-local-note" data-testid="effects-local-processing-note">
                <ShieldCheckIcon size={14} />
                <span>{t("effectsLocalProcessingNote")}</span>
              </div>
            </div>
          </div>

          <div className="effects-controls-col">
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
                <button type="button" className="effect-card effect-card--add" data-testid="effects-add-image-btn" disabled={busyUpload} onClick={() => fileInputRef.current?.click()}>
                  <span className="effect-card-thumb effect-thumb-add"><ImagePlusIcon size={20} /></span>
                  <span className="effect-card-label">＋ {t("effectsAddImage")}</span>
                </button>

                {customBackgrounds.map((bg) => {
                  const selected = draft.effect === "virtual_background" && draft.backgroundId === bg.id;
                  const inUse = Boolean(activeBackgroundId && bg.id === activeBackgroundId);
                  const checkedForDelete = !inUse && selectedBgIds.includes(bg.id);
                  return (
                    <div key={bg.id} className={`effect-card effect-card--wrap${selected ? " is-selected" : ""}${inUse ? " is-in-use" : ""}`} data-testid={`effect-card-custom-${bg.id}`} title={bg.name}>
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
                            setSelectedBgIds((prev) => prev.includes(bg.id) ? prev.filter((x) => x !== bg.id) : [...prev, bg.id]);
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
                            setSelectedBgIds((prev) => prev.includes(bg.id) ? prev.filter((x) => x !== bg.id) : [...prev, bg.id]);
                          }}
                        />
                      ) : (
                        <div className="effect-card-hover-actions">
                          <button type="button" className="effect-mini-btn" title={t("effectsRenameImage")} aria-label={t("effectsRenameImage")} onClick={(e) => void handleRenameClick(bg, e)}>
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
                      {selected && !selectMode && <span className="effect-card-check" aria-hidden="true"><CheckIcon size={12} /></span>}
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
                      {selected && <span className="effect-card-check" aria-hidden="true"><CheckIcon size={12} /></span>}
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
                    <input type="range" min={0} max={100} data-testid="effects-blur-slider" value={draft.blurIntensity} onChange={(e) => handleBlurSliderChange(Number(e.target.value))} />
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
                </div>
              )}
            </div>
          </div>
        </div>

        {isRecordingCamera && (
          <div className="banner info" data-testid="effects-recording-lock-banner">
            {t("effectsRecordingToggleLocked")}
          </div>
        )}
        {localError && <div className="banner error">{localError}</div>}

        <div className="modal-footer modal-footer--split">
          <button type="button" className="small-btn" data-testid="effects-reset-btn" onClick={() => { setLocalError(""); setEyedropperActive(false); setDraft(createDefaultVideoEffectsSettings()); }} disabled={applying}>
            <RefreshIcon size={13} />
            {t("effectsResetDefaults")}
          </button>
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
