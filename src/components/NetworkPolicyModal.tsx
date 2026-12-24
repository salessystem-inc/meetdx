import React, { useEffect, useMemo, useRef, useState } from "react";
import type { MessageKey } from "../i18n/messages";
import { buildPhpConfigSnippet } from "../rtc/iceConfig";
import type {
  NetworkPolicyCorruptInfo,
  NetworkPolicyPublic,
  NetworkRoutingMode,
  SaveNetworkConfigRequest,
} from "../rtc/types";
import {
  CheckIcon,
  CopyIcon,
  GlobeIcon,
  LockIcon,
  NetworkIcon,
  RefreshIcon,
  ServerIcon,
  ShieldCheckIcon,
  XIcon,
} from "./Icons";

export interface NetworkPolicyModalProps {
  open: boolean;
  policy: NetworkPolicyPublic | null;
  corruptInfo?: NetworkPolicyCorruptInfo | null;
  saving: boolean;
  error: string;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  onClose: () => void;
  onSave: (payload: SaveNetworkConfigRequest) => Promise<void>;
}

function parseLines(raw: string): string[] {
  return raw
    .split(/[\r\n,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

export const NetworkPolicyModal: React.FC<NetworkPolicyModalProps> = ({
  open,
  policy,
  corruptInfo = null,
  saving,
  error,
  t,
  onClose,
  onSave,
}) => {
  const [mode, setMode] = useState<NetworkRoutingMode>("standard");
  const [stunText, setStunText] = useState("");
  const [turnEnabled, setTurnEnabled] = useState(false);
  const [turnText, setTurnText] = useState("");
  const [turnSecret, setTurnSecret] = useState("");
  const [turnTtl, setTurnTtl] = useState(600);
  const [forceTurnRelay, setForceTurnRelay] = useState(false);
  const [setupToken, setSetupToken] = useState("");
  const [adminSecret, setAdminSecret] = useState("");
  const [newAdminSecret, setNewAdminSecret] = useState("");
  const [localError, setLocalError] = useState("");
  const [showSnippet, setShowSnippet] = useState(false);
  const [snippetCopied, setSnippetCopied] = useState(false);

  const wasOpenRef = useRef(false);
  const dirtyRef = useRef(false);

  const hydrateFromPolicy = (p: NetworkPolicyPublic | null) => {
    if (p) {
      setMode(p.mode);
      setStunText(p.stun_urls.join("\n"));
      setTurnEnabled(p.turn_enabled);
      setTurnText(p.turn_urls.join("\n"));
      setTurnTtl(p.turn_ttl_sec || 600);
      setForceTurnRelay(p.force_turn_relay);
    } else {
      setMode("standard");
      setStunText("");
      setTurnEnabled(false);
      setTurnText("");
      setTurnTtl(600);
      setForceTurnRelay(false);
    }
  };

  useEffect(() => {
    if (!open) {
      wasOpenRef.current = false;
      dirtyRef.current = false;
      return;
    }
    if (!wasOpenRef.current) {
      wasOpenRef.current = true;
      dirtyRef.current = false;
      hydrateFromPolicy(policy);
      setTurnSecret("");
      setSetupToken("");
      setAdminSecret("");
      setNewAdminSecret("");
      setLocalError("");
      setSnippetCopied(false);
      return;
    }
    if (!dirtyRef.current && policy) {
      hydrateFromPolicy(policy);
    }
  }, [open, policy]);

  const markDirty = () => {
    dirtyRef.current = true;
    if (localError) setLocalError("");
  };

  const parsedStun = useMemo(() => parseLines(stunText), [stunText]);
  const parsedTurn = useMemo(() => parseLines(turnText), [turnText]);

  const effectiveTurnOn = mode === "closed" ? forceTurnRelay : turnEnabled;
  const previewStunText =
    mode === "standard"
      ? t("networkValGoogleStun")
      : mode === "private" && parsedStun.length > 0
        ? t("networkValSelfStun")
        : t("networkValDisabled");

  const previewMediaText =
    mode === "closed" && forceTurnRelay
      ? t("networkValTurnForced")
      : effectiveTurnOn && parsedTurn.length > 0
        ? t("networkValP2pWithTurn")
        : t("networkValP2pDirect");

  const phpSnippet = useMemo(
    () =>
      buildPhpConfigSnippet({
        mode,
        stunUrls: mode === "closed" ? [] : parsedStun,
        turnEnabled: effectiveTurnOn,
        turnUrls: effectiveTurnOn ? parsedTurn : [],
        turnTtlSec: turnTtl,
        forceTurnRelay: mode === "closed" && forceTurnRelay,
      }),
    [effectiveTurnOn, forceTurnRelay, mode, parsedStun, parsedTurn, turnTtl]
  );

  if (!open) return null;

  const metaSource = policy ?? corruptInfo;
  const uiEditable = Boolean(metaSource?.ui_editable);
  const uiDisabledReason = metaSource?.ui_disabled_reason ?? null;
  const adminConfigured = Boolean(metaSource?.admin_configured);
  const adminManagedByConfig = Boolean(metaSource?.admin_managed_by_config);
  const adminSetupAvailable = Boolean(metaSource?.admin_setup_available);
  const isFirstAdminSetup = !adminConfigured && adminSetupAvailable;
  const canRotatePassword = adminConfigured && !adminManagedByConfig;
  const canResetToConfig =
    uiEditable && (policy?.source === "database" || Boolean(corruptInfo));

  const disabledBannerText =
    uiDisabledReason === "config_locked"
      ? t("networkUiLockedHint")
      : uiDisabledReason === "setup_token_consumed"
        ? t("networkSetupTokenConsumedHint")
        : t("networkAdminUnconfiguredHint");

  const handleSelectMode = (nextMode: NetworkRoutingMode) => {
    if (nextMode === mode) return;
    markDirty();
    setMode(nextMode);
  };

  const handleInsertCoturnExample = () => {
    markDirty();
    if (mode === "private" && !stunText.trim()) {
      setStunText("stun:turn.example.com:3478");
    }
    if (!turnText.trim()) {
      setTurnText(
        [
          "turn:turn.example.com:3478?transport=udp",
          "turn:turn.example.com:3478?transport=tcp",
          "turns:turn.example.com:5349?transport=tcp",
        ].join("\n")
      );
    }
    if (mode === "closed") {
      setForceTurnRelay(true);
    } else {
      setTurnEnabled(true);
    }
  };

  const handleSubmit = async (ev: React.FormEvent) => {
    ev.preventDefault();
    if (!uiEditable) return;
    setLocalError("");

    if (
      mode === "private" &&
      parsedStun.length === 0 &&
      (!effectiveTurnOn || parsedTurn.length === 0)
    ) {
      setLocalError(t("networkErrPrivateRequiresServer"));
      return;
    }
    if (mode === "closed" && forceTurnRelay && parsedTurn.length === 0) {
      setLocalError(t("networkErrClosedRelayRequiresTurn"));
      return;
    }
    if (effectiveTurnOn) {
      if (parsedTurn.length === 0) {
        setLocalError(t("networkErrClosedRelayRequiresTurn"));
        return;
      }
      const trimmedTurnSecret = turnSecret.trim();
      const hasExistingSecret = Boolean(policy?.turn_secret_configured);
      if (
        (trimmedTurnSecret.length > 0 && trimmedTurnSecret.length < 24) ||
        (trimmedTurnSecret.length === 0 && !hasExistingSecret)
      ) {
        setLocalError(t("networkErrTurnRequiresSecret"));
        return;
      }
    }

    const trimmedSetup = setupToken.trim();
    const trimmedAdmin = adminSecret.trim();
    if (isFirstAdminSetup) {
      if (trimmedSetup.length < 16) {
        setLocalError(t("networkErrSetupTokenRequired"));
        return;
      }
      if (trimmedAdmin.length < 8) {
        setLocalError(t("networkErrAdminSecretShort"));
        return;
      }
    } else if (trimmedAdmin.length === 0) {
      setLocalError(t("networkErrAdminSecretRequired"));
      return;
    }

    const trimmedNewAdmin = newAdminSecret.trim();
    if (canRotatePassword && trimmedNewAdmin.length > 0 && trimmedNewAdmin.length < 8) {
      setLocalError(t("networkErrAdminSecretShort"));
      return;
    }

    const payload: SaveNetworkConfigRequest = {
      mode,
      stun_urls: mode === "closed" ? [] : parsedStun,
      turn_enabled: effectiveTurnOn,
      turn_urls: effectiveTurnOn ? parsedTurn : (policy?.turn_urls ?? []),
      ...(turnSecret.trim() ? { turn_shared_secret: turnSecret.trim() } : {}),
      turn_ttl_sec: Math.max(60, Math.min(86400, Number(turnTtl) || 600)),
      force_turn_relay: mode === "closed" && forceTurnRelay,
      ...(isFirstAdminSetup
        ? {
            setup_token: trimmedSetup,
            new_admin_secret: trimmedAdmin,
          }
        : {
            admin_secret: trimmedAdmin,
            ...(canRotatePassword && trimmedNewAdmin
              ? { new_admin_secret: trimmedNewAdmin }
              : {}),
          }),
    };
    await onSave(payload);
  };

  const handleResetToConfig = async () => {
    if (!canResetToConfig) return;
    setLocalError("");
    const trimmedSetup = setupToken.trim();
    const trimmedAdmin = adminSecret.trim();
    if (isFirstAdminSetup) {
      if (trimmedSetup.length < 16) {
        setLocalError(t("networkErrSetupTokenRequired"));
        return;
      }
      if (trimmedAdmin.length < 8) {
        setLocalError(t("networkErrAdminSecretShort"));
        return;
      }
      await onSave({
        reset_to_config: true,
        setup_token: trimmedSetup,
        new_admin_secret: trimmedAdmin,
      });
      return;
    }
    if (trimmedAdmin.length === 0) {
      setLocalError(t("networkErrAdminSecretRequired"));
      return;
    }
    await onSave({
      reset_to_config: true,
      admin_secret: trimmedAdmin,
    });
  };

  const handleCopySnippet = async () => {
    try {
      await navigator.clipboard.writeText(phpSnippet);
      setSnippetCopied(true);
      window.setTimeout(() => setSnippetCopied(false), 2000);
    } catch {
      // ignore clipboard errors
    }
  };

  const displayError = localError || error;

  return (
    <div
      className="modal-backdrop"
      data-testid="network-policy-modal"
      onClick={onClose}
    >
      <div
        className="modal-card modal-card--wide"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <div className="modal-title-stack">
            <h2>
              <NetworkIcon size={18} />
              {t("networkModalTitle")}
            </h2>
            <p className="modal-subtitle">{t("networkModalSubtitle")}</p>
          </div>
          <button
            type="button"
            className="icon-btn"
            aria-label={t("close")}
            onClick={onClose}
          >
            <XIcon size={16} />
          </button>
        </div>

        {corruptInfo && (
          <div className="banner error" data-testid="network-corrupt-modal-banner">
            <strong>{t("networkCorruptTitle")}</strong>
            <div>{t("networkCorruptHint")}</div>
          </div>
        )}

        {!uiEditable && (
          <div className="banner info" data-testid="network-ui-locked-banner">
            {disabledBannerText}
          </div>
        )}

        <form className="net-modal-form" onSubmit={(ev) => void handleSubmit(ev)}>
          <div className="net-mode-grid" role="radiogroup" aria-label={t("networkModalTitle")}>
            <button
              type="button"
              role="radio"
              aria-checked={mode === "standard"}
              className={`net-mode-card${mode === "standard" ? " is-selected is-standard" : ""}`}
              data-testid="network-mode-standard"
              disabled={!uiEditable}
              onClick={() => handleSelectMode("standard")}
            >
              <div className="net-mode-card-head">
                <span className="net-mode-icon is-standard">
                  <GlobeIcon size={18} />
                </span>
                <strong>{t("networkModeStandard")}</strong>
              </div>
              <p className="net-mode-desc">{t("networkModeStandardDesc")}</p>
              <span className="net-mode-tag is-warn">{t("networkGoogleStunBadge")}</span>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={mode === "private"}
              className={`net-mode-card${mode === "private" ? " is-selected is-private" : ""}`}
              data-testid="network-mode-private"
              disabled={!uiEditable}
              onClick={() => handleSelectMode("private")}
            >
              <div className="net-mode-card-head">
                <span className="net-mode-icon is-private">
                  <ShieldCheckIcon size={18} />
                </span>
                <strong>{t("networkModePrivate")}</strong>
                <span className="net-rec-pill">{t("networkRecommendedTag")}</span>
              </div>
              <p className="net-mode-desc">{t("networkModePrivateDesc")}</p>
              <span className="net-mode-tag is-ok">{t("networkNoExternalBadge")}</span>
            </button>

            <button
              type="button"
              role="radio"
              aria-checked={mode === "closed"}
              className={`net-mode-card${mode === "closed" ? " is-selected is-closed" : ""}`}
              data-testid="network-mode-closed"
              disabled={!uiEditable}
              onClick={() => handleSelectMode("closed")}
            >
              <div className="net-mode-card-head">
                <span className="net-mode-icon is-closed">
                  <LockIcon size={18} />
                </span>
                <strong>{t("networkModeClosed")}</strong>
              </div>
              <p className="net-mode-desc">{t("networkModeClosedDesc")}</p>
              <span className="net-mode-tag is-closed">{t("networkNoExternalBadge")}</span>
            </button>
          </div>

          <div className="net-preview-box" data-testid="network-route-preview">
            <div className="net-preview-title">
              <ServerIcon size={14} />
              <span>{t("networkPreviewTitle")}</span>
            </div>
            <div className="net-flow-row">
              <div className="net-flow-node">
                <span className="net-flow-k">{t("networkRouteSignalingLabel")}</span>
                <strong className="net-flow-v">{t("networkValSelfHosted")}</strong>
              </div>
              <span className="net-flow-arrow" aria-hidden="true">→</span>
              <div className={`net-flow-node${mode === "standard" ? " is-external" : " is-safe"}`}>
                <span className="net-flow-k">{t("networkRouteStunLabel")}</span>
                <strong className="net-flow-v">{previewStunText}</strong>
              </div>
              <span className="net-flow-arrow" aria-hidden="true">→</span>
              <div className={`net-flow-node${mode === "closed" && forceTurnRelay ? " is-relay" : " is-safe"}`}>
                <span className="net-flow-k">{t("networkRouteMediaLabel")}</span>
                <strong className="net-flow-v">{previewMediaText}</strong>
              </div>
            </div>
            <p className="net-field-hint">{t("networkActiveMeetingNote")}</p>
          </div>

          <div className="net-config-fields">
            {mode === "private" && (
              <label className="field">
                <span>{t("networkStunUrlsLabel")}</span>
                <textarea
                  rows={2}
                  className="net-textarea"
                  data-testid="network-stun-urls-input"
                  disabled={!uiEditable}
                  value={stunText}
                  onChange={(e) => {
                    markDirty();
                    setStunText(e.target.value);
                  }}
                  placeholder="stun:turn.example.com:3478"
                />
              </label>
            )}

            {mode === "closed" ? (
              <div className="net-closed-options">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    data-testid="network-force-relay-checkbox"
                    disabled={!uiEditable}
                    checked={forceTurnRelay}
                    onChange={(e) => {
                      markDirty();
                      setForceTurnRelay(e.target.checked);
                    }}
                  />
                  <span>{t("networkForceRelayLabel")}</span>
                </label>
                <p className="net-field-hint">
                  {forceTurnRelay ? t("networkForceRelayHint") : t("networkClosedLanHint")}
                </p>
                <p className="net-field-hint">{t("networkClosedInfraNote")}</p>
              </div>
            ) : (
              <div className="net-turn-toggle-row">
                <label className="checkbox-row">
                  <input
                    type="checkbox"
                    data-testid="network-turn-enabled-checkbox"
                    disabled={!uiEditable}
                    checked={turnEnabled}
                    onChange={(e) => {
                      markDirty();
                      setTurnEnabled(e.target.checked);
                    }}
                  />
                  <span>{t("networkTurnEnableLabel")}</span>
                </label>
                {uiEditable && (
                  <button
                    type="button"
                    className="small-btn"
                    onClick={handleInsertCoturnExample}
                  >
                    {t("networkFillExampleBtn")}
                  </button>
                )}
              </div>
            )}

            {effectiveTurnOn && (
              <div className="net-turn-box">
                <label className="field">
                  <span>{t("networkTurnUrlsLabel")}</span>
                  <textarea
                    rows={3}
                    className="net-textarea"
                    data-testid="network-turn-urls-input"
                    disabled={!uiEditable}
                    value={turnText}
                    onChange={(e) => {
                      markDirty();
                      setTurnText(e.target.value);
                    }}
                    placeholder={
                      "turn:turn.example.com:3478?transport=udp\nturn:turn.example.com:3478?transport=tcp\nturns:turn.example.com:5349?transport=tcp"
                    }
                  />
                </label>
                <div className="net-turn-row">
                  <label className="field net-turn-secret-field">
                    <span>{t("networkTurnSecretLabel")}</span>
                    <input
                      type="password"
                      data-testid="network-turn-secret-input"
                      disabled={!uiEditable}
                      value={turnSecret}
                      onChange={(e) => {
                        markDirty();
                        setTurnSecret(e.target.value);
                      }}
                      placeholder={
                        policy?.turn_secret_configured
                          ? t("networkTurnSecretSavedPlaceholder")
                          : t("networkTurnSecretPlaceholder")
                      }
                    />
                  </label>
                  <label className="field net-turn-ttl-field">
                    <span>{t("networkTurnTtlLabel")}</span>
                    <input
                      type="number"
                      min={60}
                      max={86400}
                      disabled={!uiEditable}
                      value={turnTtl}
                      onChange={(e) => {
                        markDirty();
                        setTurnTtl(Number(e.target.value) || 600);
                      }}
                    />
                  </label>
                </div>
              </div>
            )}
          </div>

          {uiEditable && (
            <div className="net-admin-box">
              <div className="net-admin-head">
                <LockIcon size={14} />
                <strong>{t("networkAdminSectionTitle")}</strong>
              </div>
              <p className="net-field-hint">
                {adminManagedByConfig
                  ? t("networkAdminConfigHint")
                  : isFirstAdminSetup
                    ? t("networkSetupTokenHint")
                    : t("networkAdminPasswordLabel")}
              </p>
              {isFirstAdminSetup && (
                <label className="field">
                  <span>{t("networkSetupTokenLabel")}</span>
                  <input
                    type="password"
                    data-testid="network-setup-token-input"
                    value={setupToken}
                    onChange={(e) => {
                      markDirty();
                      setSetupToken(e.target.value);
                    }}
                    placeholder={t("networkSetupTokenPlaceholder")}
                    required
                    minLength={16}
                  />
                </label>
              )}
              <label className="field">
                <span>
                  {isFirstAdminSetup
                    ? t("networkAdminNewPasswordLabel")
                    : t("networkAdminPasswordLabel")}
                </span>
                <input
                  type="password"
                  data-testid="network-admin-secret-input"
                  value={adminSecret}
                  onChange={(e) => {
                    markDirty();
                    setAdminSecret(e.target.value);
                  }}
                  required
                  minLength={isFirstAdminSetup ? 8 : 1}
                />
              </label>
              {canRotatePassword && (
                <label className="field">
                  <span>{t("networkAdminRotateLabel")}</span>
                  <input
                    type="password"
                    data-testid="network-admin-new-secret-input"
                    value={newAdminSecret}
                    onChange={(e) => {
                      markDirty();
                      setNewAdminSecret(e.target.value);
                    }}
                  />
                </label>
              )}
            </div>
          )}

          <div className="net-snippet-section">
            <div className="net-snippet-head">
              <button
                type="button"
                className="small-btn"
                onClick={() => setShowSnippet((v) => !v)}
              >
                {t("networkSnippetToggle")}
              </button>
              {showSnippet && (
                <button
                  type="button"
                  className="small-btn"
                  onClick={() => void handleCopySnippet()}
                >
                  {snippetCopied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
                  {snippetCopied ? t("networkSnippetCopied") : t("networkSnippetCopyBtn")}
                </button>
              )}
            </div>
            {showSnippet && <pre className="net-snippet-pre">{phpSnippet}</pre>}
          </div>

          {displayError && <div className="banner error">{displayError}</div>}

          <div className="modal-footer modal-footer--split">
            <div>
              {canResetToConfig && (
                <button
                  type="button"
                  className="small-btn"
                  data-testid="network-reset-config-btn"
                  disabled={saving}
                  onClick={() => void handleResetToConfig()}
                >
                  <RefreshIcon size={13} />
                  {t("networkResetToConfigBtn")}
                </button>
              )}
            </div>
            <div className="modal-footer-right">
              <button type="button" onClick={onClose} disabled={saving}>
                {t("cancel")}
              </button>
              {uiEditable && (
                <button
                  type="submit"
                  className="primary"
                  data-testid="network-save-btn"
                  disabled={saving}
                >
                  <ShieldCheckIcon size={15} />
                  {saving ? t("networkSavingBtn") : t("networkSaveBtn")}
                </button>
              )}
            </div>
          </div>
        </form>
      </div>
    </div>
  );
};
