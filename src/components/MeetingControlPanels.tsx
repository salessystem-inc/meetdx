import React, { useEffect, useRef, useState } from "react";
import type { MessageKey } from "../i18n/messages";
import type {
  AnnotationPermissionScope,
  ChatPermissionScope,
  MeetingControlPolicy,
  MeetingControlSnapshot,
  PeerRole,
  PeerSnapshot,
  PeerState,
  TriPermissionScope,
} from "../rtc/types";
import { ShieldCheckIcon, UsersIcon, XIcon } from "./Icons";

type TranslateFn = (key: MessageKey, vars?: Record<string, string | number>) => string;

export interface WaitingRoomScreenProps {
  roomId: string;
  roomTitle: string;
  displayName: string;
  localPreviewStream: MediaStream | null;
  statusMessage?: string;
  terminalError?: string;
  t: TranslateFn;
  onCancel: () => void;
}

export const WaitingRoomScreen: React.FC<WaitingRoomScreenProps> = ({
  roomId,
  roomTitle,
  displayName,
  localPreviewStream,
  statusMessage,
  terminalError,
  t,
  onCancel,
}) => {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    if (videoRef.current) {
      videoRef.current.srcObject = localPreviewStream;
    }
  }, [localPreviewStream]);

  return (
    <div className="waiting-room-shell" data-testid="waiting-room-screen">
      <div className="waiting-room-card">
        <div className="waiting-room-badge" data-testid="waiting-room-badge">
          <ShieldCheckIcon size={16} />
          <span>{t("waitingRoomBadge")}</span>
        </div>
        <h2>{t("waitingRoomHeading")}</h2>
        <p className="waiting-room-subtitle">{t("waitingRoomSubtitle")}</p>

        <div className="waiting-room-meta">
          <div>
            <strong>{roomTitle || roomId}</strong>
            <span className="mono"> ({roomId})</span>
          </div>
          <div>{displayName}</div>
        </div>

        {localPreviewStream && localPreviewStream.getVideoTracks().length > 0 && (
          <div className="waiting-room-preview">
            <video ref={videoRef} autoPlay playsInline muted />
          </div>
        )}

        <p className="waiting-room-privacy-note">{t("waitingRoomPrivacyNote")}</p>

        {statusMessage && (
          <div className="banner notice" data-testid="waiting-room-notice">
            {statusMessage}
          </div>
        )}
        {terminalError && (
          <div className="banner error" data-testid="waiting-room-error">
            {terminalError}
          </div>
        )}

        <div className="waiting-room-actions">
          <button
            type="button"
            className="danger"
            data-testid="waiting-room-cancel-btn"
            onClick={onCancel}
          >
            {t("waitingRoomCancel")}
          </button>
        </div>
      </div>
    </div>
  );
};

export interface SecurityMenuModalProps {
  open: boolean;
  policy: MeetingControlPolicy;
  waitingCount: number;
  saving: boolean;
  isHost?: boolean;
  hostRecoveryCode?: string;
  t: TranslateFn;
  onClose: () => void;
  onUpdatePolicy: (patch: Partial<MeetingControlPolicy>) => Promise<void>;
}

export const SecurityMenuModal: React.FC<SecurityMenuModalProps> = ({
  open,
  policy,
  waitingCount,
  saving,
  isHost = false,
  hostRecoveryCode = "",
  t,
  onClose,
  onUpdatePolicy,
}) => {
  const [revealRecovery, setRevealRecovery] = useState(false);
  const [copiedRecovery, setCopiedRecovery] = useState(false);

  useEffect(() => {
    if (!open) {
      setRevealRecovery(false);
      setCopiedRecovery(false);
    }
  }, [open]);

  if (!open) return null;

  const handleCopyRecovery = async () => {
    if (!hostRecoveryCode) return;
    try {
      await navigator.clipboard.writeText(hostRecoveryCode);
      setCopiedRecovery(true);
      window.setTimeout(() => setCopiedRecovery(false), 2000);
    } catch {
      setRevealRecovery(true);
    }
  };

  const handleWaitingToggle = (nextVal: boolean) => {
    if (!nextVal && waitingCount > 0) {
      const ok = window.confirm(t("waitingRoomDisableWithWaiters", { count: waitingCount }));
      if (!ok) return;
    }
    void onUpdatePolicy({ waiting_room_enabled: nextVal });
  };

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card security-modal"
        data-testid="security-modal"
        role="dialog"
        aria-modal="true"
        aria-label={t("securityBtn")}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>
            <ShieldCheckIcon size={18} /> {t("securityBtn")}
          </h2>
          <button type="button" className="icon-btn" aria-label={t("close")} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </div>

        <div className="security-section">
          <label className="checkbox-row">
            <input
              type="checkbox"
              data-testid="security-waiting-room-toggle"
              checked={policy.waiting_room_enabled}
              disabled={saving}
              onChange={(e) => handleWaitingToggle(e.target.checked)}
            />
            <span>{t("waitingRoomToggle")}</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              data-testid="security-lock-room-toggle"
              checked={policy.room_locked}
              disabled={saving}
              onChange={(e) => void onUpdatePolicy({ room_locked: e.target.checked })}
            />
            <span>{t("lockMeetingLabel")}</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              data-testid="security-mute-on-entry-toggle"
              checked={policy.mute_on_entry}
              disabled={saving}
              onChange={(e) => void onUpdatePolicy({ mute_on_entry: e.target.checked })}
            />
            <span>{t("muteOnEntryLabel")}</span>
          </label>
          <label className="checkbox-row">
            <input
              type="checkbox"
              data-testid="security-strict-mc-toggle"
              checked={Boolean(policy.require_meeting_control_protocol)}
              disabled={saving}
              onChange={(e) =>
                void onUpdatePolicy({ require_meeting_control_protocol: e.target.checked })
              }
            />
            <span>{t("strictMcProtocolLabel")}</span>
          </label>
        </div>

        <div className="security-section">
          <h3>{t("securityPermissionsSection")}</h3>

          <label className="checkbox-row">
            <input
              type="checkbox"
              data-testid="security-self-unmute-toggle"
              checked={policy.self_unmute_allowed}
              disabled={saving}
              onChange={(e) => void onUpdatePolicy({ self_unmute_allowed: e.target.checked })}
            />
            <span>{t("allowSelfUnmuteLabel")}</span>
          </label>

          <label className="field">
            <span>{t("allowScreenShareLabel")}</span>
            <select
              data-testid="security-screen-share-select"
              value={policy.screen_share_permission}
              disabled={saving}
              onChange={(e) =>
                void onUpdatePolicy({ screen_share_permission: e.target.value as TriPermissionScope })
              }
            >
              <option value="all">{t("permScopeAll")}</option>
              <option value="host_cohost">{t("permScopeHostCohost")}</option>
              <option value="host_only">{t("permScopeHostOnly")}</option>
            </select>
          </label>

          <label className="field">
            <span>{t("allowChatLabel")}</span>
            <select
              data-testid="security-chat-select"
              value={policy.chat_permission}
              disabled={saving}
              onChange={(e) =>
                void onUpdatePolicy({ chat_permission: e.target.value as ChatPermissionScope })
              }
            >
              <option value="all">{t("permScopeAll")}</option>
              <option value="host_cohost">{t("permScopeHostCohost")}</option>
              <option value="host_only">{t("permScopeHostOnly")}</option>
              <option value="disabled">{t("permScopeDisabled")}</option>
            </select>
          </label>

          <label className="field">
            <span>{t("allowCameraLabel")}</span>
            <select
              data-testid="security-camera-select"
              value={policy.camera_permission}
              disabled={saving}
              onChange={(e) =>
                void onUpdatePolicy({ camera_permission: e.target.value as TriPermissionScope })
              }
            >
              <option value="all">{t("permScopeAll")}</option>
              <option value="host_cohost">{t("permScopeHostCohost")}</option>
              <option value="host_only">{t("permScopeHostOnly")}</option>
            </select>
          </label>

          <label className="field">
            <span>{t("allowRecordingLabel")}</span>
            <select
              data-testid="security-recording-select"
              value={policy.recording_permission ?? "all"}
              disabled={saving}
              onChange={(e) =>
                void onUpdatePolicy({ recording_permission: e.target.value as TriPermissionScope })
              }
            >
              <option value="all">{t("permScopeAll")}</option>
              <option value="host_cohost">{t("permScopeHostCohost")}</option>
              <option value="host_only">{t("permScopeHostOnly")}</option>
            </select>
          </label>

          <label className="field">
            <span>{t("allowAnnotationLabel")}</span>
            <select
              data-testid="security-annotation-select"
              value={policy.annotation_permission ?? "all"}
              disabled={saving}
              onChange={(e) =>
                void onUpdatePolicy({
                  annotation_permission: e.target.value as AnnotationPermissionScope,
                })
              }
            >
              <option value="all">{t("permScopeAll")}</option>
              <option value="presenter_only">{t("permScopePresenterOnly")}</option>
              <option value="host_cohost">{t("permScopeHostCohost")}</option>
              <option value="host_only">{t("permScopeHostOnly")}</option>
              <option value="disabled">{t("permScopeDisabled")}</option>
            </select>
          </label>
        </div>

        {isHost && hostRecoveryCode && (
          <div className="security-section" data-testid="host-recovery-section">
            <h3>{t("hostRecoverySectionTitle")}</h3>
            <p className="waiting-room-privacy-note">{t("hostRecoveryHint")}</p>
            <div className="inline-input">
              <input
                type={revealRecovery ? "text" : "password"}
                readOnly
                value={hostRecoveryCode}
                data-testid="host-recovery-value"
              />
              <button
                type="button"
                data-testid="host-recovery-reveal-btn"
                onClick={() => setRevealRecovery((v) => !v)}
              >
                {revealRecovery ? t("hostRecoveryHideBtn") : t("hostRecoveryShowBtn")}
              </button>
              <button
                type="button"
                className="primary"
                data-testid="host-recovery-copy-btn"
                onClick={() => void handleCopyRecovery()}
              >
                {copiedRecovery ? t("copiedBadge") : t("hostRecoveryCopyBtn")}
              </button>
            </div>
          </div>
        )}

        <div className="modal-footer">
          <button type="button" className="primary" onClick={onClose}>
            {t("close")}
          </button>
        </div>
      </div>
    </div>
  );
};

export interface ParticipantsPanelProps {
  localPeerId: string;
  peers: PeerState[];
  peerSnapshots: PeerSnapshot[];
  meetingControl: MeetingControlSnapshot;
  busy: boolean;
  t: TranslateFn;
  onApproveWaiting: (requestId: string, allowLockedOverride?: boolean) => Promise<void>;
  onRejectWaiting: (requestId: string) => Promise<void>;
  onApproveAllWaiting: (allowLockedOverride?: boolean) => Promise<void>;
  onRejectAllWaiting: () => Promise<void>;
  onMuteAll: (allowSelfUnmute: boolean) => Promise<void>;
  onPeerCommand: (
    command: string,
    targetPeerId: string,
    extra?: Record<string, unknown>
  ) => Promise<void>;
}

export const ParticipantsPanel: React.FC<ParticipantsPanelProps> = ({
  localPeerId,
  peers,
  peerSnapshots,
  meetingControl,
  busy,
  t,
  onApproveWaiting,
  onRejectWaiting,
  onApproveAllWaiting,
  onRejectAllWaiting,
  onMuteAll,
  onPeerCommand,
}) => {
  const [openMenuPeerId, setOpenMenuPeerId] = useState<string | null>(null);
  const [muteAllAllowSelf, setMuteAllAllowSelf] = useState(meetingControl.policy.self_unmute_allowed);
  const [muteAllModalOpen, setMuteAllModalOpen] = useState(false);

  const selfRole = meetingControl.self_role;
  const isHost = selfRole === "host";
  const isHostOrCohost = selfRole === "host" || selfRole === "cohost";
  const isLocked = meetingControl.policy.room_locked;

  const snapById = new Map<string, PeerSnapshot>();
  for (const s of peerSnapshots) snapById.set(s.peer_id, s);

  const roleLabel = (role: PeerRole): string =>
    role === "host" ? t("roleHost") : role === "cohost" ? t("roleCohost") : t("roleParticipant");

  const canModerateTarget = (targetRole: PeerRole, targetId: string): boolean => {
    if (targetId === localPeerId) return false;
    if (isHost) return true;
    if (selfRole === "cohost") return targetRole === "participant";
    return false;
  };

  return (
    <div className="participants-panel" data-testid="participants-panel">
      {isHostOrCohost && (
        <section className="mc-section" data-testid="waiting-room-section">
          <div className="mc-section-header">
            <strong>{t("waitingRoomSection", { count: meetingControl.waiting_requests.length })}</strong>
            {meetingControl.waiting_requests.length > 0 && (
              <div className="mc-inline-btns">
                <button
                  type="button"
                  className="mc-btn-sm primary"
                  data-testid="admit-all-btn"
                  disabled={busy}
                  onClick={() => void onApproveAllWaiting(isLocked)}
                >
                  {t("admitAllBtn")}
                </button>
                <button
                  type="button"
                  className="mc-btn-sm"
                  data-testid="deny-all-btn"
                  disabled={busy}
                  onClick={() => void onRejectAllWaiting()}
                >
                  {t("denyAllBtn")}
                </button>
              </div>
            )}
          </div>
          {meetingControl.waiting_requests.length === 0 ? (
            <div className="mc-empty">{t("waitingRoomEmpty")}</div>
          ) : (
            <ul className="mc-list">
              {meetingControl.waiting_requests.map((req) => (
                <li
                  key={req.request_id}
                  className="mc-row"
                  data-testid={`waiting-row-${req.display_name}`}
                >
                  <div className="mc-row-info">
                    <span className="mc-name">{req.display_name}</span>
                    <span className="mc-sub">{t("waitingRoomBadge")}</span>
                  </div>
                  <div className="mc-inline-btns">
                    <button
                      type="button"
                      className="mc-btn-sm"
                      data-testid={`deny-waiting-${req.display_name}`}
                      disabled={busy}
                      onClick={() => void onRejectWaiting(req.request_id)}
                    >
                      {t("denyBtn")}
                    </button>
                    <button
                      type="button"
                      className="mc-btn-sm primary"
                      data-testid={`admit-waiting-${req.display_name}`}
                      disabled={busy}
                      onClick={() => void onApproveWaiting(req.request_id, isLocked)}
                    >
                      {t("admitBtn")}
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      )}

      <section className="mc-section">
        <div className="mc-section-header">
          <strong>
            <UsersIcon size={14} /> {t("admittedParticipantsHeading", { count: peers.length })}
          </strong>
          {isHostOrCohost && (
            <button
              type="button"
              className="mc-btn-sm"
              data-testid="mute-all-open-btn"
              disabled={busy}
              onClick={() => {
                setMuteAllAllowSelf(meetingControl.policy.self_unmute_allowed);
                setMuteAllModalOpen(true);
              }}
            >
              {t("muteAllBtn")}
            </button>
          )}
        </div>

        <ul className="mc-list">
          {peers.map((peer) => {
            const snap = snapById.get(peer.peer_id);
            const effRole = snap?.role ?? peer.role;
            const canMod = canModerateTarget(effRole, peer.peer_id);
            const isSelf = peer.peer_id === localPeerId;
            const camAllowed = snap?.can_camera ?? true;
            const shareAllowed = snap?.can_screen_share ?? true;
            const chatAllowed = snap?.can_chat ?? true;

            return (
              <li
                key={peer.peer_id}
                className="mc-row"
                data-testid={`participant-row-${peer.display_name}`}
              >
                <div className="mc-row-info">
                  <div className="mc-name-line">
                    <span className="mc-name">
                      {peer.display_name} {isSelf ? t("youSuffix") : ""}
                    </span>
                    <span
                      className={`mc-role-badge role-${effRole}`}
                      data-testid={`participant-role-${peer.display_name}`}
                    >
                      {roleLabel(effRole)}
                    </span>
                  </div>
                  <div className="mc-status-line">
                    <span>{peer.audio_muted ? "🔇" : "🎤"}</span>
                    <span>{peer.video_muted ? "📷✕" : "📷"}</span>
                    {peer.screen_sharing && <span>🖥️</span>}
                    {snap?.unmute_request_pending && (
                      <span className="mc-req-badge">{t("requestingUnmuteBadge")}</span>
                    )}
                    {snap?.screen_share_request_pending && (
                      <span className="mc-req-badge">{t("requestingShareBadge")}</span>
                    )}
                  </div>
                </div>

                {canMod && (
                  <div className="mc-peer-actions">
                    <button
                      type="button"
                      className="mc-btn-sm"
                      data-testid={`peer-menu-btn-${peer.display_name}`}
                      onClick={() =>
                        setOpenMenuPeerId((cur) => (cur === peer.peer_id ? null : peer.peer_id))
                      }
                    >
                      ⋯
                    </button>
                    {openMenuPeerId === peer.peer_id && (
                      <div
                        className="mc-dropdown"
                        data-testid={`peer-menu-${peer.display_name}`}
                      >
                        <button
                          type="button"
                          data-testid={`peer-mute-${peer.display_name}`}
                          onClick={() => {
                            setOpenMenuPeerId(null);
                            void onPeerCommand("mute_peer", peer.peer_id);
                          }}
                        >
                          {t("mutePeerBtn")}
                        </button>
                        <button
                          type="button"
                          data-testid={`peer-ask-unmute-${peer.display_name}`}
                          onClick={() => {
                            setOpenMenuPeerId(null);
                            void onPeerCommand("ask_unmute", peer.peer_id);
                          }}
                        >
                          {t("askToUnmuteBtn")}
                        </button>
                        <button
                          type="button"
                          data-testid={`peer-toggle-camera-${peer.display_name}`}
                          onClick={() => {
                            setOpenMenuPeerId(null);
                            void onPeerCommand("update_peer_permissions", peer.peer_id, {
                              camera_allowed: !camAllowed,
                            });
                          }}
                        >
                          {camAllowed ? t("peerBlockCamera") : t("peerAllowCamera")}
                        </button>
                        <button
                          type="button"
                          data-testid={`peer-ask-camera-${peer.display_name}`}
                          onClick={() => {
                            setOpenMenuPeerId(null);
                            void onPeerCommand("ask_enable_camera", peer.peer_id);
                          }}
                        >
                          {t("askToEnableCameraBtn")}
                        </button>
                        <button
                          type="button"
                          data-testid={`peer-toggle-screen-${peer.display_name}`}
                          onClick={() => {
                            setOpenMenuPeerId(null);
                            void onPeerCommand("update_peer_permissions", peer.peer_id, {
                              screen_share_allowed: !shareAllowed,
                            });
                          }}
                        >
                          {shareAllowed ? t("peerBlockScreen") : t("peerAllowScreen")}
                        </button>
                        <button
                          type="button"
                          data-testid={`peer-toggle-chat-${peer.display_name}`}
                          onClick={() => {
                            setOpenMenuPeerId(null);
                            void onPeerCommand("update_peer_permissions", peer.peer_id, {
                              chat_allowed: !chatAllowed,
                            });
                          }}
                        >
                          {chatAllowed ? t("peerBlockChat") : t("peerAllowChat")}
                        </button>
                        {isHost && effRole === "participant" && (
                          <button
                            type="button"
                            data-testid={`peer-make-cohost-${peer.display_name}`}
                            onClick={() => {
                              setOpenMenuPeerId(null);
                              void onPeerCommand("assign_cohost", peer.peer_id);
                            }}
                          >
                            {t("makeCohost")}
                          </button>
                        )}
                        {isHost && effRole === "cohost" && (
                          <button
                            type="button"
                            data-testid={`peer-remove-cohost-${peer.display_name}`}
                            onClick={() => {
                              setOpenMenuPeerId(null);
                              void onPeerCommand("revoke_cohost", peer.peer_id);
                            }}
                          >
                            {t("removeCohost")}
                          </button>
                        )}
                        {isHost && (
                          <button
                            type="button"
                            data-testid={`peer-make-host-${peer.display_name}`}
                            onClick={() => {
                              setOpenMenuPeerId(null);
                              if (
                                window.confirm(
                                  t("transferHostConfirm", { name: peer.display_name })
                                )
                              ) {
                                void onPeerCommand("transfer_host", peer.peer_id, {
                                  old_host_role: "cohost",
                                });
                              }
                            }}
                          >
                            {t("makeHost")}
                          </button>
                        )}
                        <button
                          type="button"
                          data-testid={`peer-move-waiting-${peer.display_name}`}
                          onClick={() => {
                            setOpenMenuPeerId(null);
                            void onPeerCommand("move_to_waiting_room", peer.peer_id);
                          }}
                        >
                          {t("moveToWaitingRoom")}
                        </button>
                        <button
                          type="button"
                          className="danger-item"
                          data-testid={`peer-kick-${peer.display_name}`}
                          onClick={() => {
                            setOpenMenuPeerId(null);
                            void onPeerCommand("kick", peer.peer_id);
                          }}
                        >
                          {t("removeParticipantBtn")}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {muteAllModalOpen && (
        <div className="modal-backdrop" onClick={() => setMuteAllModalOpen(false)}>
          <div
            className="modal-card"
            data-testid="mute-all-modal"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="modal-header">
              <h2>{t("muteAllBtn")}</h2>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("close")}
                onClick={() => setMuteAllModalOpen(false)}
              >
                <XIcon size={16} />
              </button>
            </div>
            <p>{t("muteAllConfirm")}</p>
            <label className="checkbox-row">
              <input
                type="checkbox"
                data-testid="mute-all-allow-self-checkbox"
                checked={muteAllAllowSelf}
                onChange={(e) => setMuteAllAllowSelf(e.target.checked)}
              />
              <span>{t("muteAllAllowSelfUnmute")}</span>
            </label>
            <div className="modal-footer">
              <button type="button" onClick={() => setMuteAllModalOpen(false)}>
                {t("cancel")}
              </button>
              <button
                type="button"
                className="primary"
                data-testid="mute-all-confirm-btn"
                onClick={() => {
                  setMuteAllModalOpen(false);
                  void onMuteAll(muteAllAllowSelf);
                }}
              >
                {t("muteAllBtn")}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};

export interface HostLeaveModalProps {
  open: boolean;
  otherPeers: PeerState[];
  t: TranslateFn;
  onClose: () => void;
  onEndForAll: () => void;
  onTransferAndLeave: (targetPeerId?: string) => void;
}

export const HostLeaveModal: React.FC<HostLeaveModalProps> = ({
  open,
  otherPeers,
  t,
  onClose,
  onEndForAll,
  onTransferAndLeave,
}) => {
  const [selectedPeerId, setSelectedPeerId] = useState("");
  useEffect(() => {
    if (open && otherPeers.length > 0 && !otherPeers.some((p) => p.peer_id === selectedPeerId)) {
      setSelectedPeerId(otherPeers[0].peer_id);
    }
  }, [open, otherPeers, selectedPeerId]);

  if (!open) return null;

  return (
    <div className="modal-backdrop" onClick={onClose}>
      <div
        className="modal-card"
        data-testid="host-leave-modal"
        role="dialog"
        aria-modal="true"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-header">
          <h2>{t("hostLeaveModalTitle")}</h2>
          <button type="button" className="icon-btn" aria-label={t("close")} onClick={onClose}>
            <XIcon size={16} />
          </button>
        </div>

        {otherPeers.length > 0 && (
          <div className="security-section">
            <label className="field">
              <span>{t("hostLeaveTransferLabel")}</span>
              <select
                data-testid="host-leave-transfer-select"
                value={selectedPeerId}
                onChange={(e) => setSelectedPeerId(e.target.value)}
              >
                {otherPeers.map((p) => (
                  <option key={p.peer_id} value={p.peer_id}>
                    {p.display_name}
                  </option>
                ))}
              </select>
            </label>
            <button
              type="button"
              className="primary"
              data-testid="host-transfer-and-leave-btn"
              onClick={() => onTransferAndLeave(selectedPeerId || undefined)}
            >
              {t("hostLeaveTransferBtn")}
            </button>
          </div>
        )}

        <div className="modal-footer">
          <button type="button" onClick={onClose}>
            {t("cancel")}
          </button>
          {otherPeers.length === 0 && (
            <button
              type="button"
              data-testid="host-leave-only-btn"
              onClick={() => onTransferAndLeave(undefined)}
            >
              {t("leaveMeetingBtn")}
            </button>
          )}
          <button
            type="button"
            className="danger"
            data-testid="end-meeting-for-all-btn"
            onClick={onEndForAll}
          >
            {t("endMeetingForAllBtn")}
          </button>
        </div>
      </div>
    </div>
  );
};
