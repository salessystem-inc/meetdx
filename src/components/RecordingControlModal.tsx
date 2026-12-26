import React, { useMemo } from "react";
import {
  COMPOSITE_QUALITY_PRESETS,
  getSupportedRecordingFormats,
  type CompositeQualityPresetId,
} from "../media/meetingCompositeRecorder";
import type { MessageKey } from "../i18n/messages";
import { RecordIcon, XIcon } from "./Icons";

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

export type RecordingCaptureMode = "composite" | "screen_or_camera";

export interface RecordingControlModalProps {
  open: boolean;
  canRecord: boolean;
  isTauri: boolean;
  dataDir: string;
  captureMode: RecordingCaptureMode;
  qualityPreset: CompositeQualityPresetId;
  selectedMimeType: string;
  onChangeCaptureMode: (mode: RecordingCaptureMode) => void;
  onChangeQualityPreset: (preset: CompositeQualityPresetId) => void;
  onChangeMimeType: (mime: string) => void;
  onConfirmStart: () => void;
  onClose: () => void;
  t: TranslateFn;
}

export const RecordingControlModal: React.FC<RecordingControlModalProps> = ({
  open,
  canRecord,
  isTauri,
  dataDir,
  captureMode,
  qualityPreset,
  selectedMimeType,
  onChangeCaptureMode,
  onChangeQualityPreset,
  onChangeMimeType,
  onConfirmStart,
  onClose,
  t,
}) => {
  const formats = useMemo(() => getSupportedRecordingFormats(), []);
  if (!open) return null;

  const effectiveMime = selectedMimeType || formats[0]?.mimeType || "";

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        data-testid="recording-settings-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("recModalTitle")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>
            <RecordIcon size={18} /> {t("recModalTitle")}
          </h2>
          <button type="button" className="icon-btn" aria-label={t("close")} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </div>

        <p className="waiting-room-privacy-note">{t("recLocalPrivacyDisclosure")}</p>
        <p className="waiting-room-privacy-note">
          {isTauri
            ? t("recDestinationDesktop", { dir: dataDir || "recordings/" })
            : t("recDestinationWeb")}
        </p>

        <div className="security-section">
          <label className="field">
            <span>{t("recModeLabel")}</span>
            <select
              data-testid="rec-mode-select"
              value={captureMode}
              onChange={(e) => onChangeCaptureMode(e.target.value as RecordingCaptureMode)}
            >
              <option value="composite">{t("recModeComposite")}</option>
              <option value="screen_or_camera">{t("recModeSingleTrack")}</option>
            </select>
          </label>

          {captureMode === "composite" && (
            <label className="field">
              <span>{t("recQualityLabel")}</span>
              <select
                data-testid="rec-quality-select"
                value={qualityPreset}
                onChange={(e) =>
                  onChangeQualityPreset(e.target.value as CompositeQualityPresetId)
                }
              >
                {(Object.keys(COMPOSITE_QUALITY_PRESETS) as CompositeQualityPresetId[]).map((k) => {
                  const p = COMPOSITE_QUALITY_PRESETS[k];
                  return (
                    <option key={k} value={k}>
                      {k === "low"
                        ? `${t("recQualityLow")} (${p.width}x${p.height} @ ${p.fps}fps)`
                        : k === "standard"
                          ? `${t("recQualityStandard")} (${p.width}x${p.height} @ ${p.fps}fps)`
                          : `${t("recQualityHigh")} (${p.width}x${p.height} @ ${p.fps}fps)`}
                    </option>
                  );
                })}
              </select>
            </label>
          )}

          <label className="field">
            <span>{t("recFormatLabel")}</span>
            <select
              data-testid="rec-format-select"
              value={effectiveMime}
              disabled={formats.length === 0}
              onChange={(e) => onChangeMimeType(e.target.value)}
            >
              {formats.length === 0 ? (
                <option value="">{t("recNoSupportedFormat")}</option>
              ) : (
                formats.map((f) => (
                  <option key={f.mimeType} value={f.mimeType}>
                    {f.label} (.{f.extension})
                  </option>
                ))
              )}
            </select>
          </label>
        </div>

        <p className="waiting-room-privacy-note">{t("recExcludedUiNote")}</p>

        {!canRecord && (
          <div className="banner error" data-testid="rec-restricted-banner">
            {t("recRestrictedByHost")}
          </div>
        )}

        <div className="modal-footer">
          <button type="button" onClick={onClose}>
            {t("close")}
          </button>
          <button
            type="button"
            className="primary"
            data-testid="rec-confirm-start-btn"
            disabled={!canRecord}
            onClick={onConfirmStart}
          >
            {t("recStart")}
          </button>
        </div>
      </div>
    </div>
  );
};
