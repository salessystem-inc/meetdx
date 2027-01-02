import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import logoDarkUrl from "./assets/logo_darkmode.png";
import logoLightUrl from "./assets/logo_lightmode.png";
import {
  CheckIcon,
  ChevronUpIcon,
  ClockIcon,
  CopyIcon,
  DownloadIcon,
  HandIcon,
  LockIcon,
  MessageSquareIcon,
  MicIcon,
  MicOffIcon,
  NetworkIcon,
  PaperclipIcon,
  PhoneOffIcon,
  PlusIcon,
  RecordIcon,
  RefreshIcon,
  ScreenShareIcon,
  SendIcon,
  ShieldCheckIcon,
  SlidersIcon,
  SparklesIcon,
  UnlockIcon,
  UsersIcon,
  VideoIcon,
  VideoOffIcon,
  VolumeIcon,
  XIcon,
} from "./components/Icons";
import { CollabBoardEngine, utf8ByteLength, type OverflowStorageAdapter } from "./collab/collabBoardEngine";
import {
  CollabReceiptBackfillTracker,
  ScreenShareRegistrationController,
  appendDetachedOverflowArchive,
  clearDetachedOverflowStorageKeys,
  deleteOwnedSpillSegment,
  loadDetachedOverflowArchivesWithStatus,
  partitionDetachedOverflowForSave,
  persistDetachedOverflowArchives,
  type DetachedOverflowArchiveEntry,
} from "./collab/collabSessionHelpers";
import { MAX_BOARD_IMPORT_BYTES } from "./collab/types";
import { generateCollabKeyPair, type CertifiedManagerReceipt, type CollabKeyPair } from "./collab/proof";
import {
  createInitialActiveSpeakerState,
  evaluateActiveSpeaker,
  resolveMeetingStage,
  type ActiveSpeakerState,
} from "./collab/layoutController";
import { CollaborationOverlay } from "./components/CollaborationOverlay";
import { LanguageThemeBar } from "./components/LanguageThemeBar";
import {
  RecordingControlModal,
  type RecordingCaptureMode,
} from "./components/RecordingControlModal";
import {
  COMPOSITE_QUALITY_PRESETS,
  MeetingCompositeSource,
  type CompositeQualityPresetId,
} from "./media/meetingCompositeRecorder";
import { RemoteAudioLevelMonitor } from "./media/remoteAudioLevelMonitor";
import { NetworkPolicyModal } from "./components/NetworkPolicyModal";
import {
  HostLeaveModal,
  ParticipantsPanel,
  SecurityMenuModal,
  WaitingRoomScreen,
} from "./components/MeetingControlPanels";
import { VideoEffectsModal } from "./components/VideoEffectsModal";
import {
  exportLanguageTemplate,
  importLanguagePackJson,
  openLanguagesFolder,
  reloadExternalLanguages,
} from "./i18n/languageManager";
import {
  detectInitialLocale,
  getAvailableLanguages,
  saveLocale,
  translate,
  type LanguageOption,
  type Locale,
  type MessageKey,
} from "./i18n/messages";
import {
  CallMediaController,
  type MediaLifecyclePhase,
} from "./media/callMediaController";
import {
  applySpeakerDevice,
  createMicLevelMonitor,
  enumerateAvDevices,
  MediaAcquireTimeoutError,
  type MediaDeviceList,
} from "./media/deviceManager";
import { createPageLeaveHandlers } from "./media/pageLeaveGuard";
import {
  fetchRuntimeInfo,
  getScreenShareSources,
  recoverIncompleteRecordings,
  type ActiveScreenShare,
  type RuntimeInfo,
} from "./media/platformMedia";
import {
  RecordingController,
  type PendingSalvageInfo,
  type RecordingPhase,
  type RecordingSourceKind,
  type RetainedWebRecording,
} from "./media/recordingController";
import {
  ScreenShareController,
  type ScreenSharePhase,
} from "./media/screenShareController";
import {
  buildInviteUrl,
  loadPersistedSettings,
  savePersistedSettings,
} from "./media/settingsStore";
import {
  applyThemeToDocument,
  detectInitialTheme,
  normalizeTheme,
  saveTheme,
  type ThemeMode,
} from "./media/themeStore";
import {
  addCustomBackgroundFiles,
  deleteCustomBackgrounds,
  listCustomBackgroundsWithStatus,
  renameCustomBackground,
} from "./media/videoEffects/BackgroundImageStore";
import { findBuiltinBackground } from "./media/videoEffects/builtinBackgrounds";
import {
  createInitialAudioRuntimeStatus,
  type AudioProcessingRuntimeStatus,
  type AudioProcessingSettings,
} from "./media/audio/audioTypes";
import {
  loadAudioProcessingSettings,
  saveAudioProcessingSettingsLocal,
} from "./media/audio/AudioSettingsStore";
import { isCameraRecordingAudioModeToggleBlocked, MicAudioProcessor } from "./media/audio/MicAudioProcessor";
import { composeEffectiveCameraStream } from "./media/mediaComposer";
import {
  loadVideoEffectsSettings,
  saveVideoEffectsSettingsLocal,
} from "./media/videoEffects/EffectsSettingsStore";
import {
  areVideoEffectsSettingsEqual,
  computeVisualSettingsRevisionKey,
  createDefaultVideoEffectsSettings,
  getActiveChromaHex,
  isEffectActive,
  needsBackgroundPrivacy,
  needsPrimaryMask,
  needsPrimarySelection,
  normalizeVideoEffectsSettings,
  type CustomBackgroundItem,
  type CustomBackgroundsLoadStatus,
  type VideoEffectsFailureInfo,
  type VideoEffectsSettings,
  type VideoEffectsTelemetry,
} from "./media/videoEffects/types";
import type { ApplyOutcomeDiagnostic } from "./media/videoEffects/diagnosticsFormatter";
import {
  PrimarySubjectCoordinator,
  type ApplySubjectSnapshot,
  type LiveProductionSubjectObservation,
} from "./media/videoEffects/primarySubjectCoordinator";
import {
  isCameraRecordingEffectToggleBlocked,
  VideoEffectsEngine,
} from "./media/videoEffects/VideoEffectsEngine";
import { reconcileMutedConfigureCompletion } from "./media/videoEffects/recordingMuteReconciler";
import type { CaptureSourceInfo } from "./media/tauriNativeShare";
import {
  DEFAULT_MAX_HISTORY_ITEMS,
  FileTransferController,
  type FileTransferItem,
} from "./rtc/fileTransfer";
import {
  disposeOwnedFileTransferController,
  installOwnedFileTransferController,
} from "./rtc/fileTransferOwnership";
import { loadCoreRuntime } from "./rtc/coreAdapter";
import {
  classifyWaitingRoomError,
  createDefaultMeetingControlSnapshot,
} from "./rtc/meetingControlController";
import { MeetClient } from "./rtc/meetClient";
import {
  NetworkPolicySyncController,
  type NetworkPolicySyncState,
} from "./rtc/networkPolicySync";
import { SignalingClient, SignalingHttpError } from "./rtc/signalingClient";
import type {
  ChatPermissionScope,
  DataChannelMessage,
  JoinRoomResponse,
  MeetingControlPolicy,
  MeetingControlSnapshot,
  MovedToWaitingRoomHandoff,
  NetworkRoutingMode,
  PeerSnapshot,
  PeerState,
  PeerTelemetry,
  PollCadence,
  SaveNetworkConfigRequest,
  SessionTerminationReason,
  StreamKind,
  TriPermissionScope,
  WaitingRoomRequest,
} from "./rtc/types";

type ChatItem = Extract<DataChannelMessage, { type: "chat" }>;

interface ReactionToast {
  id: string;
  senderName: string;
  emoji: string;
}

function formatElapsedDuration(totalSec: number): string {
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const mm = String(m).padStart(2, "0");
  const ss = String(s).padStart(2, "0");
  return h > 0 ? `${String(h).padStart(2, "0")}:${mm}:${ss}` : `${mm}:${ss}`;
}

function getInitialGlyph(label: string): string {
  const clean = label.replace(/\(.*?\)/g, "").trim();
  if (!clean) return "M";
  return Array.from(clean)[0]?.toUpperCase() ?? "M";
}

const VideoTile: React.FC<{
  stream: MediaStream | null;
  label: string;
  placeholderText: string;
  tileTestId?: string;
  peerGeneration?: number;
  peerDcConnected?: boolean;
  isScreen?: boolean;
  muted?: boolean;
  forceVideoOff?: boolean;
  speakerId?: string;
  badges?: string[];
  featured?: boolean;
  speaking?: boolean;
  pinLabel?: string;
  pinTestId?: string;
  isPinned?: boolean;
  onTogglePin?: () => void;
  overlay?: React.ReactNode;
  renderOverlay?: (dims: { width: number; height: number }) => React.ReactNode;
  actionLabel?: string;
  actionTestId?: string;
  onAction?: () => void;
  onAutoplayBlocked?: () => void;
}> = ({
  stream,
  label,
  placeholderText,
  tileTestId,
  peerGeneration,
  peerDcConnected,
  isScreen = false,
  muted = false,
  forceVideoOff = false,
  speakerId = "",
  badges = [],
  featured = false,
  speaking = false,
  pinLabel,
  pinTestId,
  isPinned = false,
  onTogglePin,
  overlay,
  renderOverlay,
  actionLabel,
  actionTestId,
  onAction,
  onAutoplayBlocked,
}) => {
  const ref = useRef<HTMLVideoElement | null>(null);
  const [videoDims, setVideoDims] = useState<{ width: number; height: number }>({
    width: 16,
    height: 9,
  });

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.srcObject = stream;
    const syncDims = () => {
      if (el.videoWidth > 0 && el.videoHeight > 0) {
        setVideoDims((prev) =>
          prev.width === el.videoWidth && prev.height === el.videoHeight
            ? prev
            : { width: el.videoWidth, height: el.videoHeight }
        );
      }
    };
    el.addEventListener("loadedmetadata", syncDims);
    el.addEventListener("resize", syncDims);
    syncDims();
    if (stream) {
      void el.play().catch(() => {
        if (!muted) onAutoplayBlocked?.();
      });
    }
    return () => {
      el.removeEventListener("loadedmetadata", syncDims);
      el.removeEventListener("resize", syncDims);
    };
  }, [stream, muted, onAutoplayBlocked]);

  useEffect(() => {
    if (!muted && speakerId) {
      void applySpeakerDevice(ref.current, speakerId);
    }
  }, [muted, speakerId, stream]);

  const hasVideo =
    !forceVideoOff &&
    Boolean(
      stream && stream.getVideoTracks().some((tr) => tr.readyState === "live" && tr.enabled)
    );

  return (
    <div
      className={`video-tile${isScreen ? " video-tile--screen" : ""}${featured ? " video-tile--featured" : ""}${speaking ? " video-tile--speaking" : ""}`}
      data-testid={tileTestId}
      data-tile-kind={isScreen ? "screen" : "camera"}
      data-featured={featured ? "true" : undefined}
      data-pinned={isPinned ? "true" : undefined}
      data-peer-generation={peerGeneration !== undefined ? String(peerGeneration) : undefined}
      data-peer-dc-connected={peerDcConnected !== undefined ? String(peerDcConnected) : undefined}
    >
      {stream ? (
        <video
          ref={ref}
          autoPlay
          playsInline
          muted={muted}
          className={hasVideo ? "" : "video-audio-only"}
        />
      ) : null}
      {!hasVideo && (
        <div className="video-placeholder">
          <div className="avatar-circle">{getInitialGlyph(label)}</div>
          <span>{placeholderText}</span>
        </div>
      )}
      {renderOverlay ? renderOverlay(videoDims) : overlay}
      <div className="tile-footer">
        <span className="tile-label">{label}</span>
        <div className="tile-badges">
          {badges.map((b) => (
            <span key={b} className="badge">
              {b}
            </span>
          ))}
          {pinLabel && onTogglePin && (
            <button
              type="button"
              className={`tile-pin-btn${isPinned ? " is-pinned" : ""}`}
              data-testid={pinTestId}
              aria-pressed={isPinned}
              onClick={onTogglePin}
            >
              {pinLabel}
            </button>
          )}
          {actionLabel && onAction && (
            <button
              type="button"
              className="tile-action-btn"
              data-testid={actionTestId}
              onClick={onAction}
            >
              {actionLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
};

export const App: React.FC = () => {
  const initialRoomFromUrl = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return params.get("room") ?? "";
  }, []);

  const [locale, setLocale] = useState<Locale>(() => detectInitialLocale());
  const [availableLanguages, setAvailableLanguages] = useState<LanguageOption[]>(
    () => getAvailableLanguages()
  );
  const [langRevision, setLangRevision] = useState(0);
  const [theme, setTheme] = useState<ThemeMode>(() => detectInitialTheme());
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inviteCopied, setInviteCopied] = useState(false);
  const [callSeconds, setCallSeconds] = useState(0);
  const t = useCallback(
    (key: MessageKey, params?: Record<string, string | number>) =>
      translate(locale, key, params),
    [locale, langRevision]
  );

  const [runtime, setRuntime] = useState<RuntimeInfo | null>(null);
  const [coreIsWasm, setCoreIsWasm] = useState<boolean>(false);
  const [apiBaseUrl, setApiBaseUrl] = useState("./api");
  const [displayName, setDisplayName] = useState("Guest");
  const [roomId, setRoomId] = useState(initialRoomFromUrl);
  const [passcode, setPasscode] = useState("");
  const [hostSecret, setHostSecret] = useState("");
  const [hostSecretRoomId, setHostSecretRoomId] = useState("");
  const [hostSecretRejected, setHostSecretRejected] = useState(false);
  const hostRecoveryKeyRef = useRef<{ roomId: string; secret: string; key: string } | null>(null);

  const [whiteboardOpen, setWhiteboardOpen] = useState(false);
  const [annotatingScreen, setAnnotatingScreen] = useState(false);
  const [collabRevision, setCollabRevision] = useState(0);
  const [pinnedPeerId, setPinnedPeerId] = useState<string | null>(null);
  const [presenterMode, setPresenterMode] = useState(false);
  const [autoSpeakerSpotlight, setAutoSpeakerSpotlight] = useState(true);
  const [activeSpeakerState, setActiveSpeakerState] = useState<ActiveSpeakerState>(() =>
    createInitialActiveSpeakerState()
  );
  const [recModalOpen, setRecModalOpen] = useState(false);
  const [recCaptureMode, setRecCaptureMode] = useState<RecordingCaptureMode>("screen_or_camera");
  const [recQualityPreset, setRecQualityPreset] = useState<CompositeQualityPresetId>("standard");
  const [recSelectedMime, setRecSelectedMime] = useState("");
  const [recPaused, setRecPaused] = useState(false);
  const [recElapsedSec, setRecElapsedSec] = useState(0);

  const whiteboardEngineRef = useRef<CollabBoardEngine | null>(null);
  const screenAnnotEnginesByTargetRef = useRef<Map<string, CollabBoardEngine>>(new Map());
  const compositeSourceRef = useRef<MeetingCompositeSource | null>(null);
  const deferredCompositeSourcesRef = useRef<Map<string, MeetingCompositeSource>>(new Map());
  const localCollabKeyPairRef = useRef<CollabKeyPair | null>(null);
  const receiptBackfillRef = useRef<CollabReceiptBackfillTracker>(new CollabReceiptBackfillTracker());
  const screenShareRegRef = useRef<ScreenShareRegistrationController>(new ScreenShareRegistrationController());
  const initialDetachedLoadRef = useRef(loadDetachedOverflowArchivesWithStatus());
  const detachedLoadFailedRef = useRef<boolean>(initialDetachedLoadRef.current.status === "read_failed");
  const [detachedOverflowArchives, setDetachedOverflowArchives] = useState<DetachedOverflowArchiveEntry[]>(
    () => initialDetachedLoadRef.current.entries
  );
  const detachedOverflowArchivesRef = useRef<DetachedOverflowArchiveEntry[]>(detachedOverflowArchives);
  useEffect(() => {
    detachedOverflowArchivesRef.current = detachedOverflowArchives;
    // C30-01 (v0.8.0): Do NOT overwrite persisted index with empty array after a transient startup read failure!
    if (detachedLoadFailedRef.current && detachedOverflowArchives.length === 0) {
      return;
    }
    detachedLoadFailedRef.current = false;
    persistDetachedOverflowArchives(detachedOverflowArchives);
  }, [detachedOverflowArchives]);

  const browserOverflowStorageRef = useRef<OverflowStorageAdapter>({
    writeSegment: (key, payload) => {
      try {
        if (typeof sessionStorage === "undefined") return false;
        sessionStorage.setItem(key, payload);
        return sessionStorage.getItem(key) === payload;
      } catch {
        // M22-01 (v0.7.23): Explicitly signal failure so engine retains `inlineCompact` backup!
        return false;
      }
    },
    readSegment: (key) => {
      try {
        return typeof sessionStorage !== "undefined" ? sessionStorage.getItem(key) : null;
      } catch {
        return null;
      }
    },
    deleteSegment: (key) => {
      try {
        if (typeof sessionStorage !== "undefined") sessionStorage.removeItem(key);
      } catch {
        // ignore
      }
    },
  });

  const hasAnyUnsavedCollabOverflow = useCallback((): boolean => {
    if (whiteboardEngineRef.current?.hasUnsavedOverflow) return true;
    for (const saEng of screenAnnotEnginesByTargetRef.current.values()) {
      if (saEng.hasUnsavedOverflow) return true;
    }
    return detachedOverflowArchivesRef.current.length > 0;
  }, []);

  const preserveDetachedOverflowFromEngine = useCallback(
    (tid: string, eng: CollabBoardEngine, options?: { releaseEngineSpillAfterHandoff?: boolean }) => {
      const pkg = eng.exportOverflowPackage();
      if (!eng.hasUnsavedOverflow && pkg.shapeCount === 0 && pkg.missingCount === 0) return;
      const entry: DetachedOverflowArchiveEntry = {
        id: `det_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        targetId: tid,
        count: Math.max(pkg.shapeCount, pkg.expectedCount),
        json: pkg.json,
        complete: pkg.complete,
        missingCount: pkg.missingCount,
        ...(pkg.unreadableSpillSegments.length > 0
          ? {
              pendingSpillSegments: pkg.unreadableSpillSegments,
              ownedSpillSegments: pkg.unreadableSpillSegments,
            }
          : {}),
        createdAtMs: Date.now(),
      };
      // M22-06 (v0.7.23): NEVER silently drop older unsaved archives!
      setDetachedOverflowArchives((prev) => appendDetachedOverflowArchive(prev, entry));
      // S26-P3-01 (v0.7.27): Release engine-owned `meetdx_ovf_*` spill keys ONLY after complete handoff!
      if (options?.releaseEngineSpillAfterHandoff && pkg.complete) {
        eng.disposeOverflowStorage();
      }
    },
    []
  );
  const recordingPolicyRevRef = useRef(0);
  const recordingAuthInFlightRef = useRef(false);
  const remoteAudioMonitorRef = useRef<RemoteAudioLevelMonitor | null>(null);
  const collabSyncRetryTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const remoteStreamsRef = useRef<Record<string, MediaStream[]>>({});
  const streamKindsRef = useRef<Record<string, StreamKind>>({});

  const [devices, setDevices] = useState<MediaDeviceList>({
    cameras: [],
    microphones: [],
    speakers: [],
  });
  const [selectedCameraId, setSelectedCameraId] = useState("");
  const [selectedMicId, setSelectedMicId] = useState("");
  const [selectedSpeakerId, setSelectedSpeakerId] = useState("");
  const [joinMutedAudio, setJoinMutedAudio] = useState(false);
  const [joinMutedVideo, setJoinMutedVideo] = useState(false);
  const joinMutedAudioRef = useRef(false);
  const joinMutedVideoRef = useRef(false);
  joinMutedAudioRef.current = joinMutedAudio;
  joinMutedVideoRef.current = joinMutedVideo;
  const [micLevel, setMicLevel] = useState(0);

  const [inCall, setInCall] = useState(false);
  const [mediaPhase, setMediaPhase] = useState<MediaLifecyclePhase>("lobby");
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [terminationNotice, setTerminationNotice] = useState("");
  const [audioBlocked, setAudioBlocked] = useState(false);

  const [peers, setPeers] = useState<PeerState[]>([]);
  const [roomLocked, setRoomLocked] = useState(false);
  const [isHost, setIsHost] = useState(false);
  const [meetingControl, setMeetingControl] = useState<MeetingControlSnapshot>(() =>
    createDefaultMeetingControlSnapshot()
  );
  const [peerSnapshots, setPeerSnapshots] = useState<PeerSnapshot[]>([]);
  const [sidebarTab, setSidebarTab] = useState<"chat" | "participants">("chat");
  const [securityModalOpen, setSecurityModalOpen] = useState(false);
  const [securitySaving, setSecuritySaving] = useState(false);
  const [hostLeaveModalOpen, setHostLeaveModalOpen] = useState(false);
  const [hostUnmutePrompt, setHostUnmutePrompt] = useState(false);
  const [hostCameraPrompt, setHostCameraPrompt] = useState(false);
  const [authLeaseSuspended, setAuthLeaseSuspended] = useState(false);
  const [waitingToast, setWaitingToast] = useState<WaitingRoomRequest | null>(null);
  const [waitingSession, setWaitingSession] = useState<{
    roomId: string;
    title: string;
    requestId: string;
    waitingToken: string;
    redeemKey: string;
    statusMessage?: string;
    terminalError?: string;
  } | null>(null);
  const [createAdvancedOpen, setCreateAdvancedOpen] = useState(false);
  const [createWaitingRoom, setCreateWaitingRoom] = useState(false);
  const [createMuteOnEntry, setCreateMuteOnEntry] = useState(false);
  const [createScreenSharePerm, setCreateScreenSharePerm] = useState<TriPermissionScope>("all");
  const [createChatPerm, setCreateChatPerm] = useState<ChatPermissionScope>("all");
  const [createCameraPerm, setCreateCameraPerm] = useState<TriPermissionScope>("all");
  const [createRequireStrictMc, setCreateRequireStrictMc] = useState(false);
  const meetingControlRef = useRef<MeetingControlSnapshot>(meetingControl);
  meetingControlRef.current = meetingControl;
  const sidebarOpenRef = useRef(false);
  const sidebarTabRef = useRef<"chat" | "participants">("chat");
  sidebarOpenRef.current = sidebarOpen;
  sidebarTabRef.current = sidebarTab;
  const [cadence, setCadence] = useState<PollCadence>("fast_signaling");
  const [remoteStreams, setRemoteStreams] = useState<Record<string, MediaStream[]>>({});
  const [streamKinds, setStreamKinds] = useState<Record<string, StreamKind>>({});
  const [telemetry, setTelemetry] = useState<Record<string, PeerTelemetry>>({});
  const [chatLog, setChatLog] = useState<ChatItem[]>([]);
  const [chatInput, setChatInput] = useState("");
  const [transfers, setTransfers] = useState<FileTransferItem[]>([]);
  const [reactions, setReactions] = useState<ReactionToast[]>([]);

  const [localCameraStream, setLocalCameraStream] = useState<MediaStream | null>(null);
  const [audioMuted, setAudioMuted] = useState(false);
  const [videoMuted, setVideoMuted] = useState(false);
  const [handRaised, setHandRaised] = useState(false);

  const [activeShare, setActiveShare] = useState<ActiveScreenShare | null>(null);
  const [screenSharePhase, setScreenSharePhase] = useState<ScreenSharePhase>("idle");
  const [sharePickerOpen, setSharePickerOpen] = useState(false);
  const [devicesModalOpen, setDevicesModalOpen] = useState(false);
  const [effectsModalOpen, setEffectsModalOpen] = useState(false);
  const [cameraMenuOpen, setCameraMenuOpen] = useState(false);
  const [videoEffectsSettings, setVideoEffectsSettings] = useState<VideoEffectsSettings>(() =>
    createDefaultVideoEffectsSettings()
  );
  const [audioSettings, setAudioSettings] = useState<AudioProcessingSettings>(() =>
    loadAudioProcessingSettings().settings
  );
  const [audioRuntimeStatus, setAudioRuntimeStatus] = useState<AudioProcessingRuntimeStatus>(() =>
    createInitialAudioRuntimeStatus("auto")
  );
  const [effectsTelemetry, setEffectsTelemetry] = useState<VideoEffectsTelemetry | null>(null);
  const [customBackgrounds, setCustomBackgrounds] = useState<CustomBackgroundItem[]>([]);
  const [customBackgroundsStatus, setCustomBackgroundsStatus] = useState<CustomBackgroundsLoadStatus>("loading");
  const [customBackgroundsError, setCustomBackgroundsError] = useState<string>("");
  const [processedCameraStream, setProcessedCameraStream] = useState<MediaStream | null>(null);
  const [effectsFailure, setEffectsFailure] = useState<VideoEffectsFailureInfo | null>(null);
  const effectsEngineRef = useRef<VideoEffectsEngine | null>(null);
  const subjectCoordinatorRef = useRef<PrimarySubjectCoordinator | null>(null);
  if (!subjectCoordinatorRef.current) {
    subjectCoordinatorRef.current = new PrimarySubjectCoordinator();
  }
  const [committedSubjectRevision, setCommittedSubjectRevision] = useState(0);
  const applyTransactionInFlightRef = useRef(false);
  const applyOwnerTokenRef = useRef(0);
  const pendingApplySettingsRef = useRef<VideoEffectsSettings | null>(null);
  const pendingDeleteBackgroundIdsRef = useRef<Map<string, number>>(new Map());
  const deletedBackgroundIdsRef = useRef<Set<string>>(new Set());
  const uncertainBackgroundIdsRef = useRef<Set<string>>(new Set());
  const customBgRefreshSeqRef = useRef(0);
  const lastDirectAppliedSigRef = useRef("");
  const [lastApplyOutcome, setLastApplyOutcome] = useState<ApplyOutcomeDiagnostic>({
    status: "idle",
    reason: null,
    applyRequestId: null,
    cameraSourceEpoch: null,
    occurredAtMs: null,
  });
  const micProcessorRef = useRef<MicAudioProcessor | null>(null);
  const effectiveMicTrackRef = useRef<MediaStreamTrack | null>(null);
  const effectiveMicStreamRef = useRef<MediaStream | null>(null);
  const effectsApplySeqRef = useRef(0);
  const videoEffectsSettingsRef = useRef<VideoEffectsSettings>(videoEffectsSettings);
  const audioSettingsRef = useRef<AudioProcessingSettings>(audioSettings);
  const customBackgroundsRef = useRef<CustomBackgroundItem[]>(customBackgrounds);
  videoEffectsSettingsRef.current = videoEffectsSettings;
  audioSettingsRef.current = audioSettings;
  customBackgroundsRef.current = customBackgrounds;
  const videoFutureVersionRef = useRef(false);
  const audioFutureVersionRef = useRef(false);
  const rawFutureVideoPayloadRef = useRef<unknown>(undefined);
  const rawFutureAudioPayloadRef = useRef<unknown>(undefined);
  const lastAudioConfigKeyRef = useRef<string>("");
  const [netSyncState, setNetSyncState] = useState<NetworkPolicySyncState>({
    policy: null,
    corruptInfo: null,
    verificationStatus: "idle",
    loading: false,
    saving: false,
    error: "",
  });
  const [networkModalOpen, setNetworkModalOpen] = useState(false);
  const netSyncRef = useRef<NetworkPolicySyncController | null>(null);
  if (!netSyncRef.current) {
    netSyncRef.current = new NetworkPolicySyncController({
      onStateChange: setNetSyncState,
    });
  }
  const networkPolicy = netSyncState.policy;
  const networkCorruptInfo = netSyncState.corruptInfo;
  const networkVerificationStatus = netSyncState.verificationStatus;
  const networkPolicyLoading = netSyncState.loading;
  const networkModalSaving = netSyncState.saving;
  const networkModalError = netSyncState.error;
  const [captureSources, setCaptureSources] = useState<CaptureSourceInfo[]>([]);
  const [includeSystemAudio, setIncludeSystemAudio] = useState(true);
  const [recordingPhase, setRecordingPhase] = useState<RecordingPhase>("idle");
  const [recordingSourceKind, setRecordingSourceKind] = useState<RecordingSourceKind | null>(null);
  const [switchingDevices, setSwitchingDevices] = useState(false);
  const [pendingSalvageItems, setPendingSalvageItems] = useState<PendingSalvageInfo[]>([]);
  const [retainedRecordings, setRetainedRecordings] = useState<RetainedWebRecording[]>([]);

  const clientRef = useRef<MeetClient | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const screenShareCtrlRef = useRef<ScreenShareController | null>(null);
  if (!screenShareCtrlRef.current) {
    screenShareCtrlRef.current = new ScreenShareController(
      {
        onPhaseChange: setScreenSharePhase,
        onShareChange: setActiveShare,
      },
      {
        canShareScreen: () =>
          meetingControlRef.current.self_permissions.can_screen_share
            ? true
            : {
                allowed: false,
                reason: translate(detectInitialLocale(), "screenShareRestrictedNotice"),
              },
      }
    );
  }
  /**
   * P2-06 (v0.7.12): Safely disposes a MeetingCompositeSource ONLY if it matches the expected recording
   * session AND `allowImmediateDisposal !== false`. When a detached recording stop is still finalizing
   * (`allowImmediateTrackDisposal === false`), defers disposal until `onRecordingHoldReleased(holdKey)`!
   */
  const releaseCompositeSourceSafely = useCallback(
    (
      expectedSource: MeetingCompositeSource | null,
      options?: { allowImmediateDisposal?: boolean; holdKey?: string }
    ) => {
      if (!expectedSource) return;
      if (compositeSourceRef.current === expectedSource) {
        compositeSourceRef.current = null;
      }
      const holdKey = options?.holdKey;
      if (options?.allowImmediateDisposal === false && holdKey) {
        if (recCtrlRef.current?.isHoldResolved(holdKey)) {
          expectedSource.dispose();
        } else {
          deferredCompositeSourcesRef.current.set(holdKey, expectedSource);
        }
        return;
      }
      expectedSource.dispose();
    },
    []
  );

  const syncReceiptsToAllEngines = useCallback((wireReceipts: Array<{
    seq?: number;
    receipt_id: string;
    room_id: string;
    target_id: string;
    actor_peer_id: string;
    role_at_op: "host" | "cohost" | "presenter";
    action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
    board_epoch: number;
    detail: string;
    authz_epoch: number;
  }>) => {
    if (wireReceipts.length === 0) return;
    const mapped: CertifiedManagerReceipt[] = wireReceipts.map((r) => ({
      receiptId: r.receipt_id,
      roomId: r.room_id,
      targetId: r.target_id,
      actorPeerId: r.actor_peer_id,
      roleAtOp: r.role_at_op,
      action: r.action,
      epoch: r.board_epoch,
      detail: r.detail,
      authzEpoch: r.authz_epoch,
    }));
    whiteboardEngineRef.current?.syncCertifiedManagerReceipts(mapped);
    for (const saEng of screenAnnotEnginesByTargetRef.current.values()) {
      saEng.syncCertifiedManagerReceipts(mapped);
    }
  }, []);

  const fetchMissingCollabCredentials = useCallback(
    async (cli: MeetClient, params: { peerIds: string[]; receiptIds: string[] }) => {
      if (params.receiptIds.length > 0) {
        try {
          const res = await cli.fetchCollabReceipts({ receiptIds: params.receiptIds });
          if (res?.receipts && res.receipts.length > 0) {
            syncReceiptsToAllEngines(res.receipts);
          }
          if (res?.missing_ids && res.missing_ids.length > 0) {
            whiteboardEngineRef.current?.rejectMissingCredentials({ receiptIds: res.missing_ids });
            for (const saEng of screenAnnotEnginesByTargetRef.current.values()) {
              saEng.rejectMissingCredentials({ receiptIds: res.missing_ids });
            }
          }
        } catch {
          // transient error resolves on next poll or timeout
        }
      }
      if (params.peerIds.length > 0) {
        try {
          await cli.refreshMeetingPolicy();
        } catch {
          // ignore
        }
      }
    },
    [syncReceiptsToAllEngines]
  );

  const presentRecordingOutcome = useCallback(
    (
      res: {
        outcome: string;
        location: string;
        totalBytes: number;
        error?: string;
      },
      reason?: string
    ) => {
      const sizeMb = (res.totalBytes / 1024 / 1024).toFixed(2);
      const loc = detectInitialLocale();
      if (res.outcome === "saved" && res.location) {
        setNotice(
          reason
            ? translate(loc, "recordingAutoStoppedNotice", {
                reason,
                location: res.location,
              })
            : translate(loc, "recordingSavedNotice", {
                location: res.location,
                sizeMb,
              })
        );
      } else if (res.outcome === "download_started" && res.location) {
        setNotice(
          translate(loc, "recordingDownloadStartedNotice", {
            location: res.location,
            sizeMb,
          })
        );
      } else if (res.outcome === "partial_download_started" && res.location) {
        setNotice(
          translate(loc, "recordingPartialDownloadStartedNotice", {
            reason: res.error ?? reason ?? "partial",
            location: res.location,
            sizeMb,
          })
        );
      } else if (res.outcome === "partial" && res.location) {
        setNotice(
          translate(loc, "recordingPartialNotice", {
            reason: res.error ?? reason ?? "partial",
            location: res.location,
            sizeMb,
          })
        );
      } else if (res.outcome === "pending_salvage") {
        setNotice(
          translate(loc, "recordingPendingSalvageNotice", {
            reason: res.error ?? reason ?? "disk busy",
          })
        );
      } else if (res.outcome === "failed_recoverable" && res.location) {
        setError(
          translate(loc, "recordingFailedRecoverableError", {
            reason: res.error ?? reason ?? "finalize failed",
            location: res.location,
            sizeMb,
          })
        );
      } else {
        setError(
          translate(loc, "recordingFailedError", {
            reason: res.error ?? reason ?? "no data saved",
          })
        );
      }
    },
    []
  );

  const recCtrlRef = useRef<RecordingController | null>(null);
  if (!recCtrlRef.current) {
    recCtrlRef.current = new RecordingController({
      onPhaseChange: setRecordingPhase,
      onSourceKindChange: setRecordingSourceKind,
      onAutoStop: (reason, res) => {
        releaseCompositeSourceSafely(compositeSourceRef.current);
        setRecPaused(false);
        void clientRef.current?.setRecordingStatus(false).catch(() => {});
        presentRecordingOutcome(res, reason);
      },
      onSalvageResolved: (res) => presentRecordingOutcome(res),
      onRecordingHoldReleased: (holdKey) => {
        mediaCtrlRef.current?.releaseDeferredStreams(holdKey);
        const deferredComp = deferredCompositeSourcesRef.current.get(holdKey);
        if (deferredComp) {
          deferredCompositeSourcesRef.current.delete(holdKey);
          deferredComp.dispose();
        }
      },
      onPendingSalvageDetailsChange: setPendingSalvageItems,
      onRetainedRecordingsChange: setRetainedRecordings,
      onError: (err) => setError(err.message),
    }, {
      canStartCameraRecording: () =>
        mediaCtrlRef.current?.isSwitchingDevices
          ? { allowed: false, reason: translate(detectInitialLocale(), "recordingBlockedDuringDeviceSwitch") }
          : true,
    });
  }
  const peerNameRef = useRef<Record<string, string>>({});
  const fileTransferRef = useRef<FileTransferController | null>(null);
  const mediaCtrlRef = useRef<CallMediaController | null>(null);
  if (!mediaCtrlRef.current) {
    mediaCtrlRef.current = new CallMediaController({
      onStreamChange: setLocalCameraStream,
      onMuteChange: ({ audioMuted: a, videoMuted: v }) => {
        micProcessorRef.current?.setMuted(a);
        setAudioMuted(a);
        setVideoMuted(v);
        clientRef.current?.syncRawCameraTransmitMute(v);
      },
      onPhaseChange: setMediaPhase,
      onDeviceResolved: (info) => {
        if (info.cameraFallback) {
          setSelectedCameraId(info.cameraId);
        }
        if (info.microphoneFallback) {
          setSelectedMicId(info.microphoneId);
        }
        if (info.cameraFallback || info.microphoneFallback) {
          setNotice(translate(detectInitialLocale(), "deviceFallbackNotice"));
        }
      },
      onDeviceRollback: (prevCam, prevMic) => {
        setSelectedCameraId(prevCam);
        setSelectedMicId(prevMic);
      },
      onDeviceSwitchStateChange: setSwitchingDevices,
      onDeferredLeaseExpired: () => {
        setNotice(translate(detectInitialLocale(), "recordingDeferredTimeoutNotice"));
      },
      onBeforeDeviceSwitch: async (reason, oldStream) => {
        // P2-01 & P2-02 (v0.5.20): Protect ALL non-idle camera recording phases AND hold `oldStream`
        // ONLY when the active recording actually references `oldStream` (intermediate streams from
        // repeated recoveries are disposed cleanly while the original recording stream remains protected).
        const recCtrl = recCtrlRef.current;
        if (reason !== "manual" && recCtrl && recCtrl.isCameraRecordingLocked) {
          const guard = await recCtrl.abortOrStopForDeviceSwitch({
            roomId: roomId || "room",
            reason,
            getCallEpoch: () => mediaCtrlRef.current?.currentEpoch ?? 0,
          });
          const recoveryLabel = translate(detectInitialLocale(), "recordingAutoStoppedDeviceRecovery");
          if (guard.output) {
            if (guard.output.outcome === "failed" || guard.status === "detached_pending" || guard.status === "failed_timeout") {
              setError(guard.error ?? guard.output.error ?? recoveryLabel);
            } else {
              presentRecordingOutcome(guard.output, recoveryLabel);
            }
          }
          setNotice(recoveryLabel);
          const mustHoldOld = Boolean(
            !guard.allowImmediateTrackDisposal &&
              guard.holdKey &&
              (!oldStream || recCtrl.doesHoldReferenceStream(guard.holdKey, oldStream))
          );
          return {
            proceed: guard.allowDeviceRecovery,
            deferOldStreamStop: mustHoldOld,
            ...(mustHoldOld && guard.holdKey ? { deferHoldKey: guard.holdKey } : {}),
            ...(guard.error ? { error: guard.error } : {}),
          };
        }
        return { proceed: true, deferOldStreamStop: false };
      },
      onBeforeDeviceSwitchCommit: async ({ oldStream }) => {
        // P2-01 & P2-02 (v0.5.20): Re-check actual recording track references right BEFORE disposing oldStream!
        const recCtrl = recCtrlRef.current;
        if (!recCtrl) return { deferOldStreamStop: false };
        const activeHoldKey = recCtrl.findActiveHoldForStream(oldStream);
        if (activeHoldKey) {
          return { deferOldStreamStop: true, deferHoldKey: activeHoldKey };
        }
        return { deferOldStreamStop: false };
      },
      transformOutboundStream: async (rawStream) => {
        clientRef.current?.registerRawCameraStream(rawStream);
        const audioMutedNow = Boolean(mediaCtrlRef.current?.isAudioMuted);
        const videoMutedNow = Boolean(mediaCtrlRef.current?.isVideoMuted);
        // A-01 (v0.8.1): Always configure effective mic BEFORE composing outbound tracks (even when video effects are OFF!)
        if (!micProcessorRef.current) {
          micProcessorRef.current = new MicAudioProcessor({
            onStatusChange: (st) => setAudioRuntimeStatus(st),
          });
        }
        const micRes = await micProcessorRef.current.configure(
          rawStream,
          audioSettingsRef.current.noiseSuppressionMode,
          { isMuted: audioMutedNow }
        );
        effectiveMicTrackRef.current = micRes.effectiveTrack;
        effectiveMicStreamRef.current =
          micRes.effectiveTrack && typeof MediaStream !== "undefined"
            ? new MediaStream([micRes.effectiveTrack])
            : null;
        setAudioRuntimeStatus(micRes.status);
        effectsEngineRef.current?.setEffectiveMicTrack(micRes.effectiveTrack);

        const curSettings = videoEffectsSettingsRef.current;
        const active = isEffectActive(curSettings);
        clientRef.current?.setCameraEffectsRequired(active);
        if (!active) {
          const composedAudio = composeEffectiveCameraStream({
            rawStream,
            effectiveVideoStream: null,
            effectiveMicTrack: micRes.effectiveTrack,
            videoProcessingRequired: false,
            backgroundPrivacyRequired: false,
            videoMuted: videoMutedNow,
            audioMuted: audioMutedNow,
          });
          return composedAudio.stream ?? rawStream;
        }
        const mySeq = ++effectsApplySeqRef.current;
        const eng = effectsEngineRef.current;
        const processed = eng
          ? await eng.configure(rawStream, curSettings, customBackgroundsRef.current)
          : null;
        if (processed) {
          clientRef.current?.registerProcessedCameraStream(processed);
        }
        if (effectsApplySeqRef.current === mySeq) {
          setProcessedCameraStream(processed);
        }
        const composed = composeEffectiveCameraStream({
          rawStream,
          effectiveVideoStream: processed,
          effectiveMicTrack: micRes.effectiveTrack,
          videoProcessingRequired: true,
          backgroundPrivacyRequired: needsBackgroundPrivacy(curSettings),
          videoMuted: videoMutedNow,
          audioMuted: audioMutedNow,
        });
        return composed.stream ?? new MediaStream(micRes.effectiveTrack ? [micRes.effectiveTrack] : rawStream.getAudioTracks().slice(0, 1));
      },
      onError: (err) =>
        setError(
          err instanceof MediaAcquireTimeoutError
            ? translate(detectInitialLocale(), "deviceAcquireTimeoutError")
            : err.message
        ),
    }, {
      getNoiseSuppressionMode: () => audioSettingsRef.current.noiseSuppressionMode,
    });
  }

  const createFileTransferController = useCallback((myEpoch: number): FileTransferController => {
    const controller = new FileTransferController(
      (updated) => {
        // Ignore any stale callback belonging to a previous meeting epoch
        if (mediaCtrlRef.current?.currentEpoch !== myEpoch) return;
        setTransfers((prev) => {
          const idx = prev.findIndex((item) => item.id === updated.id);
          let next: FileTransferItem[];
          if (idx >= 0) {
            next = [...prev];
            next[idx] = updated;
          } else {
            next = [...prev, updated];
          }
          // P2-05: Bound UI transfer history without dropping items that still hold an active downloadUrl
          if (next.length > DEFAULT_MAX_HISTORY_ITEMS) {
            const pruned: FileTransferItem[] = [];
            let excess = next.length - DEFAULT_MAX_HISTORY_ITEMS;
            for (const entry of next) {
              const canPrune =
                excess > 0 &&
                !entry.downloadUrl &&
                (entry.status === "failed" ||
                  entry.status === "released" ||
                  entry.status === "verified" ||
                  entry.status === "download_started" ||
                  entry.status === "saved");
              if (canPrune) {
                excess -= 1;
                continue;
              }
              pruned.push(entry);
            }
            return pruned;
          }
          return next;
        });
      },
      {
        getChannelForPeer: (peerId) =>
          clientRef.current?.getTransferChannelForPeer(peerId) ?? null,
      }
    );
    return installOwnedFileTransferController(fileTransferRef, controller);
  }, []);

  const peerNameMap = useMemo(() => {
    const map: Record<string, string> = {};
    for (const p of peers) map[p.peer_id] = p.display_name;
    return map;
  }, [peers]);

  useEffect(() => {
    peerNameRef.current = peerNameMap;
  }, [peerNameMap]);

  useEffect(() => {
    remoteStreamsRef.current = remoteStreams;
  }, [remoteStreams]);

  useEffect(() => {
    streamKindsRef.current = streamKinds;
  }, [streamKinds]);

  // M20-07 (v0.7.21): State-machine screen-share ownership registration with bounded retry & failure notice
  useEffect(() => {
    const cli = clientRef.current;
    const nextTarget = inCall && activeShare ? `screen:${activeShare.stream.id}` : null;
    if (!cli) {
      if (!inCall) screenShareRegRef.current.reset();
      return;
    }
    void screenShareRegRef.current.syncTarget({
      nextTargetId: nextTarget,
      registerFn: async (tid) => {
        await cli.registerScreenShare(tid);
      },
      endFn: async (tid) => {
        await cli.endScreenShare(tid);
      },
      onFailed: () => {
        setNotice(translate(detectInitialLocale(), "collabScreenShareRegisterFailed"));
      },
    });
  }, [inCall, activeShare]);

  // P2-05 (v0.7.14) & A-01 (v0.8.0): Release remaining composite sources & mic DSP graph on full App unmount
  useEffect(() => {
    return () => {
      micProcessorRef.current?.dispose();
      micProcessorRef.current = null;
      effectiveMicTrackRef.current = null;
      for (const comp of deferredCompositeSourcesRef.current.values()) {
        comp.dispose();
      }
      deferredCompositeSourcesRef.current.clear();
    };
  }, []);

  /**
   * Shared full cleanup for normal leave AND forced session termination (P1-04 / P2-04).
   */
  /**
   * P1-01 (v0.2.16): Instantaneous synchronous teardown of all active call media & epoch invalidation.
   * Recording finalization runs detached with a bounded timeout so camera, mic, screen share,
   * and WebRTC connections stop on the exact tick the user leaves or is kicked.
   */
  const cleanupCallResources = useCallback((options?: { discardUnsavedOverflow?: boolean }) => {
    // 1. Invalidate call epoch, detach old device-switch queue, and synchronously stop camera/mic tracks
    effectsApplySeqRef.current += 1;
    effectsEngineRef.current?.stop();
    setProcessedCameraStream(null);
    micProcessorRef.current?.stop();
    lastAudioConfigKeyRef.current = "";
    effectiveMicTrackRef.current = null;
    effectiveMicStreamRef.current = null;
    mediaCtrlRef.current?.leaveCall();

    // 2. Detach & finalize recording asynchronously (returns active holdKey so composite tracks stay protected until save finishes!)
    const detachedRecHoldKey = recCtrlRef.current?.forceStopDetached(10_000) ?? null;

    // 3. Synchronously stop all screen-share tracks & cancel any in-flight share permission
    screenShareCtrlRef.current?.forceStop();

    // 4. Dispose file transfers
    disposeOwnedFileTransferController(fileTransferRef, fileTransferRef.current);

    setInCall(false);
    setIsHost(false);
    setRoomLocked(false);
    setMeetingControl(createDefaultMeetingControlSnapshot());
    setPeerSnapshots([]);
    setSecurityModalOpen(false);
    setHostLeaveModalOpen(false);
    setHostUnmutePrompt(false);
    setHostCameraPrompt(false);
    setAuthLeaseSuspended(false);
    setWaitingToast(null);
    setWhiteboardOpen(false);
    setAnnotatingScreen(false);
    setPinnedPeerId(null);
    setPresenterMode(false);
    setRecModalOpen(false);
    setRecPaused(false);
    setRecElapsedSec(0);
    setActiveSpeakerState(createInitialActiveSpeakerState());
    if (collabSyncRetryTimerRef.current !== null) {
      clearInterval(collabSyncRetryTimerRef.current);
      collabSyncRetryTimerRef.current = null;
    }
    remoteAudioMonitorRef.current?.dispose();
    remoteAudioMonitorRef.current = null;
    recordingPolicyRevRef.current += 1;
    recordingAuthInFlightRef.current = false;
    // P2-05 (v0.7.14): Decouple recording finalization lifecycle from meeting teardown!
    // Transfer active composite source into `deferredCompositeSourcesRef` under `detachedRecHoldKey`,
    // and NEVER dispose already-deferred recording sources until `onRecordingHoldReleased(holdKey)` fires!
    if (compositeSourceRef.current) {
      if (detachedRecHoldKey) {
        releaseCompositeSourceSafely(compositeSourceRef.current, {
          allowImmediateDisposal: false,
          holdKey: detachedRecHoldKey,
        });
      } else {
        releaseCompositeSourceSafely(compositeSourceRef.current);
      }
    }
    // M22-05 (v0.7.23): Preserve unsaved whiteboard & screen-annotation overflow BEFORE releasing engine refs
    // on meeting_ended, kicked, move_to_waiting_room, or host end-meeting (unless user explicitly confirmed discard)!
    if (!options?.discardUnsavedOverflow) {
      const wbEng = whiteboardEngineRef.current;
      if (wbEng && (wbEng.hasUnsavedOverflow || wbEng.getTotalOverflowCount() > 0)) {
        preserveDetachedOverflowFromEngine("whiteboard", wbEng, { releaseEngineSpillAfterHandoff: true });
      }
      for (const [tid, saEng] of screenAnnotEnginesByTargetRef.current.entries()) {
        if (saEng.hasUnsavedOverflow || saEng.getTotalOverflowCount() > 0) {
          preserveDetachedOverflowFromEngine(tid, saEng, { releaseEngineSpillAfterHandoff: true });
        }
      }
    } else {
      whiteboardEngineRef.current?.disposeOverflowStorage();
      for (const saEng of screenAnnotEnginesByTargetRef.current.values()) {
        saEng.disposeOverflowStorage();
      }
    }
    localCollabKeyPairRef.current = null;
    screenShareRegRef.current.reset();
    receiptBackfillRef.current.reset();
    whiteboardEngineRef.current = null;
    screenAnnotEnginesByTargetRef.current.clear();
    setSidebarTab("chat");
    setAudioBlocked(false);
    setSharePickerOpen(false);
    setDevicesModalOpen(false);
    setPeers([]);
    setRemoteStreams({});
    setStreamKinds({});
    setTelemetry({});
    setChatLog([]);
    setTransfers([]);
    setReactions([]);
  }, [preserveDetachedOverflowFromEngine]);

  const persistCurrentSettings = useCallback(
    (overrides?: {
      locale?: Locale;
      theme?: ThemeMode;
      serverUrl?: string;
      displayName?: string;
    }) => {
      void savePersistedSettings({
        display_name: overrides?.displayName ?? displayName,
        server_url: overrides?.serverUrl ?? apiBaseUrl,
        theme: overrides?.theme ?? theme,
        locale: overrides?.locale ?? locale,
        default_audio_muted: joinMutedAudio,
        default_video_muted: joinMutedVideo,
        preferred_audio_device_id: selectedMicId || null,
        preferred_video_device_id: selectedCameraId || null,
        preferred_speaker_device_id: selectedSpeakerId || null,
        video_effects:
          videoFutureVersionRef.current && rawFutureVideoPayloadRef.current !== undefined
            ? rawFutureVideoPayloadRef.current
            : videoEffectsSettingsRef.current.rememberSettings
              ? videoEffectsSettingsRef.current
              : { ...createDefaultVideoEffectsSettings(), rememberSettings: false },
        audio_processing:
          audioFutureVersionRef.current && rawFutureAudioPayloadRef.current !== undefined
            ? rawFutureAudioPayloadRef.current
            : audioSettingsRef.current,
      });
    },
    [
      apiBaseUrl,
      displayName,
      joinMutedAudio,
      joinMutedVideo,
      locale,
      selectedCameraId,
      selectedMicId,
      selectedSpeakerId,
      theme,
    ]
  );

  const handleSelectLocale = useCallback(
    (next: Locale) => {
      const normalized = next.trim().toLowerCase() || "ja";
      setLocale(normalized);
      saveLocale(normalized);
      persistCurrentSettings({ locale: normalized });
    },
    [persistCurrentSettings]
  );

  const handleSelectTheme = useCallback(
    (next: ThemeMode) => {
      setTheme(next);
      saveTheme(next);
      persistCurrentSettings({ theme: next });
    },
    [persistCurrentSettings]
  );

  const handleImportLanguageFile = useCallback(
    async (file: File) => {
      setError("");
      try {
        const rawJson = await file.text();
        const { pack, languages } = await importLanguagePackJson(rawJson, file.name);
        setAvailableLanguages(languages);
        setLangRevision((v) => v + 1);
        setLocale(pack.code);
        saveLocale(pack.code);
        persistCurrentSettings({ locale: pack.code });
        setNotice(
          translate(pack.code, "langAddedNotice", {
            name: pack.name,
            code: pack.code,
          })
        );
      } catch (err) {
        setError(
          t("langImportError", {
            detail: err instanceof Error ? err.message : String(err),
          })
        );
      }
    },
    [persistCurrentSettings, t]
  );

  const handleExportLanguageTemplate = useCallback(async () => {
    setError("");
    try {
      const base = locale === "ja" ? "ja" : "en";
      const out = await exportLanguageTemplate(base);
      setNotice(t("langTemplateExportedNotice", { path: out.path }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [locale, t]);

  const handleOpenLanguagesFolder = useCallback(async () => {
    setError("");
    try {
      const res = await openLanguagesFolder();
      if (res.opened && res.path) {
        setNotice(t("langFolderOpenedNotice", { path: res.path }));
      } else {
        setNotice(t("langWebFolderHint"));
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [t]);

  const handleReloadLanguages = useCallback(async () => {
    setError("");
    try {
      const languages = await reloadExternalLanguages();
      setAvailableLanguages(languages);
      setLangRevision((v) => v + 1);
      setNotice(t("langReloadedNotice", { count: languages.length }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, [t]);

  useEffect(() => {
    applyThemeToDocument(theme);
  }, [theme]);

  useEffect(() => {
    if (recordingPhase !== "recording") {
      if (recordingPhase === "idle") {
        setRecElapsedSec(0);
        setRecPaused(false);
        if (compositeSourceRef.current) {
          compositeSourceRef.current.dispose();
          compositeSourceRef.current = null;
        }
      }
      return;
    }
    if (recPaused) return;
    const tmr = window.setInterval(() => {
      setRecElapsedSec((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(tmr);
  }, [recordingPhase, recPaused]);

  useEffect(() => {
    if (!inCall) {
      setCallSeconds(0);
      return;
    }
    const timer = window.setInterval(() => {
      setCallSeconds((prev) => prev + 1);
    }, 1000);
    return () => window.clearInterval(timer);
  }, [inCall]);

  // P2-06 (v0.7.6): Monitor ONLY remote camera/mic streams (strictly excluding screen-share system audio!)
  useEffect(() => {
    if (!inCall) {
      remoteAudioMonitorRef.current?.dispose();
      remoteAudioMonitorRef.current = null;
      return;
    }
    if (!remoteAudioMonitorRef.current) {
      remoteAudioMonitorRef.current = new RemoteAudioLevelMonitor();
    }
    const camStreamsByPeer: Record<string, MediaStream | null> = {};
    for (const [pid, list] of Object.entries(remoteStreams)) {
      let camStream: MediaStream | null = null;
      for (let i = 0; i < list.length; i += 1) {
        const st = list[i];
        const kind = streamKinds[st.id] ?? (i === 0 ? "camera" : "screen");
        if (kind !== "screen") {
          camStream = st;
          break;
        }
      }
      camStreamsByPeer[pid] = camStream;
    }
    remoteAudioMonitorRef.current.syncRemoteCameraStreams(camStreamsByPeer);
  }, [inCall, remoteStreams, streamKinds]);

  useEffect(() => {
    if (!inCall) return;
    let active = true;
    const sampleAndEvaluate = async () => {
      const cli = clientRef.current;
      const localId = cli?.peerId ?? "";
      if (!localId || !active) return;

      const excludedScreenAudioByPeer: Record<string, Set<string>> = {};
      for (const [pid, list] of Object.entries(remoteStreamsRef.current)) {
        const excluded = new Set<string>();
        for (let i = 0; i < list.length; i += 1) {
          const st = list[i];
          const kind = streamKindsRef.current[st.id] ?? (i === 0 ? "camera" : "screen");
          if (kind === "screen") {
            for (const at of st.getAudioTracks()) {
              if (at.id) excluded.add(at.id);
            }
          }
        }
        if (excluded.size > 0) excludedScreenAudioByPeer[pid] = excluded;
      }

      const analyserLevels = remoteAudioMonitorRef.current?.sampleLevels() ?? {};
      const statsLevels = cli ? await cli.sampleRemoteAudioLevels(excludedScreenAudioByPeer) : {};
      if (!active) return;

      const present = new Set<string>([localId]);
      const mutedSet = new Set<string>();
      const levels: Record<string, number> = { [localId]: audioMuted ? 0 : micLevel };
      if (audioMuted) mutedSet.add(localId);

      for (const p of peers) {
        present.add(p.peer_id);
        if (p.audio_muted) mutedSet.add(p.peer_id);
        if (p.peer_id !== localId) {
          levels[p.peer_id] = p.audio_muted
            ? 0
            : Math.max(analyserLevels[p.peer_id] ?? 0, statsLevels[p.peer_id] ?? 0);
        }
      }

      setActiveSpeakerState((prev) =>
        evaluateActiveSpeaker({
          prev,
          levelsByPeerId: levels,
          mutedPeerIds: mutedSet,
          presentPeerIds: present,
          nowMs: Date.now(),
        })
      );
    };

    const id = window.setInterval(() => void sampleAndEvaluate(), 400);
    return () => {
      active = false;
      window.clearInterval(id);
    };
  }, [inCall, audioMuted, micLevel, peers]);

  useEffect(() => {
    if (!sharePickerOpen && !devicesModalOpen && !networkModalOpen && !effectsModalOpen && !cameraMenuOpen && !recModalOpen) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      if (ev.key === "Escape") {
        setSharePickerOpen(false);
        setDevicesModalOpen(false);
        setNetworkModalOpen(false);
        if (!applyTransactionInFlightRef.current) {
          setEffectsModalOpen(false);
        }
        setCameraMenuOpen(false);
        setRecModalOpen(false);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [sharePickerOpen, devicesModalOpen, networkModalOpen, effectsModalOpen, cameraMenuOpen, recModalOpen]);

  const refreshNetworkPolicy = useCallback(async (baseUrl: string) => {
    await netSyncRef.current?.refresh(baseUrl);
  }, []);

  useEffect(() => {
    if (inCall) return;
    const trimmed = apiBaseUrl.trim();
    netSyncRef.current?.setApiBaseUrl(trimmed);
    if (!trimmed) {
      return;
    }
    const timer = window.setTimeout(() => {
      void netSyncRef.current?.refresh(trimmed);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [apiBaseUrl, inCall]);

  useEffect(() => {
    return () => {
      netSyncRef.current?.dispose();
    };
  }, []);

  const networkModeLabel = useCallback(
    (mode: NetworkRoutingMode): string => {
      if (mode === "private") return t("networkModePrivate");
      if (mode === "closed") return t("networkModeClosed");
      return t("networkModeStandard");
    },
    [t]
  );

  const handleOpenNetworkModal = () => {
    setNetworkModalOpen(true);
    if (apiBaseUrl.trim()) {
      void refreshNetworkPolicy(apiBaseUrl);
    }
  };

  const handleSaveNetworkPolicy = async (payload: SaveNetworkConfigRequest) => {
    const sync = netSyncRef.current;
    if (!sync || !apiBaseUrl.trim()) {
      setError(t("missingFieldsError"));
      return;
    }
    try {
      const updated = await sync.save(apiBaseUrl, payload);
      setNetworkModalOpen(false);
      setNotice(
        sync.snapshot.verificationStatus === "unverified"
          ? t("networkSavedUnverifiedNotice")
          : payload.reset_to_config
            ? t("networkResetDoneNotice")
            : t("networkSavedNotice", { mode: networkModeLabel(updated.mode) })
      );
    } catch {
      // Error is already surfaced in netSyncState.error inside the modal
    }
  };

  useEffect(() => {
    void fetchRuntimeInfo().then(setRuntime);
    void loadCoreRuntime().then((core) => setCoreIsWasm(core.isWasm));
    void reloadExternalLanguages().then((langs) => {
      setAvailableLanguages(langs);
      setLangRevision((v) => v + 1);
    });
    void loadPersistedSettings().then((saved) => {
      if (saved.server_url) setApiBaseUrl(saved.server_url);
      else if (typeof window !== "undefined" && "__TAURI_INTERNALS__" in window) {
        setApiBaseUrl("");
      }
      if (saved.display_name) setDisplayName(saved.display_name);
      if (saved.locale && saved.locale.trim() !== "") {
        const restoredLocale = saved.locale.trim().toLowerCase();
        setLocale(restoredLocale);
        saveLocale(restoredLocale);
      }
      if (saved.theme === "light" || saved.theme === "dark") {
        const restoredTheme = normalizeTheme(saved.theme);
        setTheme(restoredTheme);
        saveTheme(restoredTheme);
      }
      setJoinMutedAudio(saved.default_audio_muted);
      setJoinMutedVideo(saved.default_video_muted);
      if (saved.preferred_video_device_id) setSelectedCameraId(saved.preferred_video_device_id);
      if (saved.preferred_audio_device_id) setSelectedMicId(saved.preferred_audio_device_id);
      if (saved.preferred_speaker_device_id) setSelectedSpeakerId(saved.preferred_speaker_device_id);

      const loadedAudio = loadAudioProcessingSettings(saved.audio_processing);
      if (loadedAudio.status === "future_version") {
        audioFutureVersionRef.current = true;
        rawFutureAudioPayloadRef.current = loadedAudio.rawPayload ?? saved.audio_processing;
      } else {
        audioSettingsRef.current = loadedAudio.settings;
        setAudioSettings(loadedAudio.settings);
      }
      if (detachedLoadFailedRef.current) {
        setNotice(translate(detectInitialLocale(), "collabOverflowLoadFailedNotice"));
      }
      const loadedEffects = loadVideoEffectsSettings(saved.video_effects);
      if (loadedEffects.futureVersionDetected) {
        videoFutureVersionRef.current = true;
        rawFutureVideoPayloadRef.current = loadedEffects.rawPayload ?? saved.video_effects;
      }
      if (loadedEffects.corrupted) {
        setJoinMutedVideo(true);
        setVideoMuted(true);
        setEffectsFailure({
          code: "SETTINGS_CORRUPTED",
          message: loadedEffects.error ?? "Background effect settings were corrupted.",
          occurredAtMs: Date.now(),
        });
      } else {
        setVideoEffectsSettings(loadedEffects.settings);
      }
    });
    void listCustomBackgroundsWithStatus().then((res) => {
      setCustomBackgrounds(res.items);
      setCustomBackgroundsStatus(res.status);
      setCustomBackgroundsError(res.error ?? "");
    });

    void recoverIncompleteRecordings().then((list) => {
      if (list.length > 0) {
        setNotice(
          `前回中断された録画 ${list.length} 件を自動復旧しました (${list[0].recovered_path})`
        );
      }
    });
    if (recCtrlRef.current && recCtrlRef.current.pendingSalvageCount > 0) {
      setPendingSalvageItems(recCtrlRef.current.pendingSalvageDetails);
      void recCtrlRef.current.recheckPendingSalvages();
    }

    // P2-01 (v0.2.37): Warn in `beforeunload` ONLY; tear down meeting & transfers only on confirmed `pagehide`
    const pageLeaveHandlers = createPageLeaveHandlers({
      hasUnsavedOrActiveRecording: () => {
        const rec = recCtrlRef.current;
        if (!rec) return false;
        return (
          rec.retainedRecordings.length > 0 ||
          rec.isRecording ||
          rec.isBusy ||
          rec.reservedWebBytes > 0
        );
      },
      hasUnsavedCollabOverflow: () => hasAnyUnsavedCollabOverflow(),
      disposeFileTransfer: () => {
        fileTransferRef.current?.dispose();
      },
      stopRecordingOnUnload: () => {
        recCtrlRef.current?.forceStopDetached(1000);
      },
      leaveMeetingOnUnload: () => {
        clientRef.current?.leaveOnUnload();
      },
      onBfcacheRestore: () => {
        void enumerateAvDevices().then(setDevices).catch(() => {});
      },
    });
    const onDeviceChange = () => {
      void enumerateAvDevices().then(setDevices).catch(() => {});
      mediaCtrlRef.current?.handleDevicesChanged();
    };
    window.addEventListener("beforeunload", pageLeaveHandlers.onBeforeUnload);
    window.addEventListener("pagehide", pageLeaveHandlers.onPageHide);
    window.addEventListener("pageshow", pageLeaveHandlers.onPageShow);
    navigator.mediaDevices?.addEventListener?.("devicechange", onDeviceChange);
    return () => {
      window.removeEventListener("beforeunload", pageLeaveHandlers.onBeforeUnload);
      window.removeEventListener("pagehide", pageLeaveHandlers.onPageHide);
      window.removeEventListener("pageshow", pageLeaveHandlers.onPageShow);
      navigator.mediaDevices?.removeEventListener?.("devicechange", onDeviceChange);
      fileTransferRef.current?.dispose();
      effectsEngineRef.current?.dispose();
      effectsEngineRef.current = null;
      recCtrlRef.current?.dispose();
      mediaCtrlRef.current?.dispose();
    };
  }, []);

  // P2-03 (v0.2.19): Lobby preview is strictly owned by CallMediaController while mediaPhase === "lobby".
  // Clicking Join transitions to "joining" immediately, cancelling any in-flight preview acquisition.
  useEffect(() => {
    if (mediaPhase !== "lobby" || terminationNotice) return;
    const ctrl = mediaCtrlRef.current;
    if (!ctrl) return;
    let cancelled = false;
    let stopMeter: (() => void) | null = null;

    void ctrl
      .requestLobbyPreview({
        cameraId: selectedCameraId || undefined,
        microphoneId: selectedMicId || undefined,
        audioMuted: joinMutedAudio,
        videoMuted: joinMutedVideo,
      })
      .then(async (stream) => {
        if (cancelled || ctrl.currentPhase !== "lobby") {
          return;
        }
        const list = await enumerateAvDevices();
        if (!cancelled) {
          setDevices(list);
        }
        if (stream) {
          stopMeter = createMicLevelMonitor(stream, (lvl) => {
            if (!cancelled) setMicLevel(lvl);
          });
        } else {
          setMicLevel(0);
        }
      });

    return () => {
      cancelled = true;
      ctrl.cancelLobbyPreview();
      stopMeter?.();
    };
  }, [mediaPhase, terminationNotice, selectedCameraId, selectedMicId, joinMutedAudio, joinMutedVideo]);

  const handlePreflightCheck = async () => {
    if (!apiBaseUrl.trim()) {
      setError(t("missingFieldsError"));
      return;
    }
    setError("");
    setBusy(true);
    try {
      const api = new SignalingClient({ apiBaseUrl: apiBaseUrl.trim() });
      const res = await api.preflight();
      if (res.network_policy) {
        netSyncRef.current?.applyServerPolicy(apiBaseUrl, res.network_policy);
      }
      if (res.ready) {
        setNotice(t("serverReady", { php: res.checks.php_version.value }));
        persistCurrentSettings();
      } else {
        const detail =
          res.checks.storage_protection?.ok === false
            ? res.checks.storage_protection.note
            : res.checks.sqlite_wal.error || "Check HTTPS / PHP 8.2 / SQLite WAL";
        setError(t("serverNotReady", { detail }));
      }
    } catch (e) {
      setError(
        t("serverNotReady", { detail: e instanceof Error ? e.message : String(e) })
      );
    } finally {
      setBusy(false);
    }
  };

  const handleCreateRoom = async () => {
    if (!apiBaseUrl.trim()) {
      setError(t("missingFieldsError"));
      return;
    }
    setError("");
    setTerminationNotice("");
    setBusy(true);
    try {
      const api = new SignalingClient({ apiBaseUrl: apiBaseUrl.trim() });
      const created = await api.createRoom({
        title: `${displayName || "Host"} Meeting`,
        passcode: passcode.trim() || undefined,
        meetingOptions: {
          waiting_room_enabled: createWaitingRoom,
          mute_on_entry: createMuteOnEntry,
          screen_share_permission: createScreenSharePerm,
          chat_permission: createChatPerm,
          camera_permission: createCameraPerm,
          require_meeting_control_protocol: createRequireStrictMc,
        },
      });
      setRoomId(created.room_id);
      setHostSecret(created.host_secret);
      setHostSecretRoomId(created.room_id);
      setHostSecretRejected(false);
      hostRecoveryKeyRef.current = null;
      setNotice(t("roomCreatedNotice", { roomId: created.room_id }));
      persistCurrentSettings();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const handleCopyInvite = async () => {
    if (!roomId.trim()) return;
    const invite = buildInviteUrl(apiBaseUrl, roomId);
    try {
      await navigator.clipboard.writeText(invite);
      setNotice(`${t("inviteCopied")}: ${invite}`);
    } catch {
      setNotice(invite);
    }
    setInviteCopied(true);
    window.setTimeout(() => setInviteCopied(false), 2000);
  };

  const handleUnlockAudio = () => {
    document.querySelectorAll("video").forEach((el) => {
      if (!el.muted) {
        void el.play().catch(() => {});
      }
    });
    setAudioBlocked(false);
  };

  const handleSessionTerminated = useCallback(
    (reason: SessionTerminationReason, serverMsg: string) => {
      clientRef.current = null;
      const msgKey: MessageKey =
        reason === "kicked"
          ? "terminatedKicked"
          : reason === "meeting_ended"
            ? "terminatedMeetingEnded"
            : reason === "client_upgrade_required"
              ? "terminatedUpgradeRequired"
              : reason === "moved_to_waiting_room"
                ? "terminatedMovedToWaiting"
              : reason === "room_closed"
                ? "terminatedRoomClosed"
                : reason === "policy_changed"
                  ? "terminatedPolicyChanged"
                  : "terminatedUnauthorized";
      const displayMsg = `${t(msgKey)}${serverMsg ? ` (${serverMsg})` : ""}`;
      cleanupCallResources();
      setTerminationNotice(displayMsg);
      setError("");
      setNotice("");
      if (reason === "policy_changed" && apiBaseUrl.trim()) {
        void refreshNetworkPolicy(apiBaseUrl);
      }
    },
    [apiBaseUrl, cleanupCallResources, refreshNetworkPolicy, t]
  );

  const ensureProductionEffectsEngine = useCallback((): VideoEffectsEngine => {
    if (!effectsEngineRef.current) {
      effectsEngineRef.current = new VideoEffectsEngine({
        isPreview: false,
        privacyPausedLabel: t("effectsFailClosedTitle"),
        callbacks: {
          onFrameRendered: () => {
            const eng = effectsEngineRef.current;
            const coord = subjectCoordinatorRef.current;
            if (!eng || !coord) return;
            coord.syncProductionObservation({
              cameraSourceEpoch: coord.currentCameraSourceEpoch,
              status: eng.currentPrimarySubjectStatus,
              anchorGeometry: eng.currentPrimarySubjectAnchor,
              colorHist: eng.currentPrimarySubjectColorHist,
              observedAtMs: Date.now(),
              reselectionRequired: eng.isPrimarySubjectReselectionRequired,
            });
          },
          onTelemetry: (tm) => setEffectsTelemetry(tm),
          onOptionalStageDegraded: (info) => {
            if (info.stage === "face_tracker") {
              setNotice(t("effectsOptionalFaceUnavailable"));
            }
          },
          onFailure: (info) => {
            setEffectsFailure(info);
            const eng = effectsEngineRef.current;
            const raw = mediaCtrlRef.current?.stream ?? null;
            const composed = composeEffectiveCameraStream({
              rawStream: raw,
              effectiveVideoStream: eng?.processedStream ?? null,
              effectiveMicTrack: effectiveMicTrackRef.current,
              videoProcessingRequired: isEffectActive(
                pendingApplySettingsRef.current ?? videoEffectsSettingsRef.current
              ),
              backgroundPrivacyRequired: needsBackgroundPrivacy(
                pendingApplySettingsRef.current ?? videoEffectsSettingsRef.current
              ),
              videoMuted: Boolean(mediaCtrlRef.current?.isVideoMuted),
              audioMuted: Boolean(mediaCtrlRef.current?.isAudioMuted),
            });
            setProcessedCameraStream(eng?.processedStream ?? null);
            if (clientRef.current && composed.stream) {
              void clientRef.current.replaceLocalStreamTracks("camera", composed.stream);
            }
          },
        },
      });
    }
    effectsEngineRef.current.setPrivacyPausedLabel(t("effectsFailClosedTitle"));
    effectsEngineRef.current.setCustomBackgrounds(customBackgroundsRef.current);
    return effectsEngineRef.current;
  }, [t]);

  useEffect(() => {
    if (localCameraStream) {
      clientRef.current?.registerRawCameraStream(localCameraStream);
    }
    const camTrackKey = localCameraStream
      ? `${localCameraStream.id}:${localCameraStream
          .getVideoTracks()
          .filter((tr) => tr.readyState === "live")
          .map((tr) => tr.id)
          .join(",")}`
      : "";
    subjectCoordinatorRef.current?.syncCameraSource(camTrackKey);
    const effectEnabled = isEffectActive(videoEffectsSettings);
    clientRef.current?.setCameraEffectsRequired(effectEnabled);

    const camOff = inCall ? videoMuted : joinMutedVideo;
    if (effectEnabled && camOff && recCtrlRef.current?.isCameraRecordingLocked && effectsEngineRef.current?.processedStream) {
      // P2-03 (v0.5.16): Keep outputVideoTrack alive on camera OFF during recording AND sync
      // any updated background/blur/chroma settings to take effect automatically on camera ON!
      effectsApplySeqRef.current += 1;
      effectsEngineRef.current.updatePendingSettingsWhilePaused(videoEffectsSettings, customBackgrounds);
      const keptStream = effectsEngineRef.current.isPausedForCameraOff
        ? effectsEngineRef.current.processedStream
        : effectsEngineRef.current.pauseForCameraOff(t("effectsCameraOffFrameLabel"));
      if (keptStream) {
        setProcessedCameraStream(keptStream);
        return;
      }
    }
    if (!effectEnabled || camOff || !localCameraStream) {
      if (!effectEnabled && effectsFailure) {
        // Keep fail-closed privacy frame & banner alive after a failed Apply until user explicitly retries, turns off, or mutes camera!
        return;
      }
      effectsApplySeqRef.current += 1;
      effectsEngineRef.current?.stop();
      setProcessedCameraStream(null);
      if (!effectEnabled && effectsFailure?.code !== "SETTINGS_CORRUPTED") {
        setEffectsFailure(null);
      }
      return;
    }

    if (
      videoEffectsSettings.effect === "virtual_background" &&
      videoEffectsSettings.backgroundId &&
      !findBuiltinBackground(videoEffectsSettings.backgroundId) &&
      customBackgroundsStatus === "loading"
    ) {
      return;
    }

    if (applyTransactionInFlightRef.current) {
      return;
    }
    const committedNow = subjectCoordinatorRef.current?.committedIntent ?? null;
    const desiredSig = `${computeVisualSettingsRevisionKey(videoEffectsSettings)}#${camTrackKey}#${committedNow?.selectionRevision ?? 0}#${committedNow?.handoffNonce ?? 0}`;
    if (
      lastDirectAppliedSigRef.current === desiredSig &&
      effectsEngineRef.current?.currentPhase === "active" &&
      effectsEngineRef.current?.processedStream
    ) {
      return;
    }
    const mySeq = ++effectsApplySeqRef.current;
    const engine = ensureProductionEffectsEngine();

    if (inCall && clientRef.current && !engine.processedStream) {
      void clientRef.current.haltRawCameraVideoImmediately();
    }

    void engine
      .configure(localCameraStream, videoEffectsSettings, customBackgrounds, {
        selectionIntent: subjectCoordinatorRef.current?.committedIntent ?? null,
      })
      .then(async (processed) => {
        if (effectsApplySeqRef.current !== mySeq) return;
        const camMutedNow = inCall
          ? Boolean(mediaCtrlRef.current?.isVideoMuted)
          : joinMutedVideoRef.current;
        const muteOutcome = reconcileMutedConfigureCompletion({
          camMutedNow,
          effectActive: isEffectActive(videoEffectsSettingsRef.current),
          isCameraRecordingLocked: Boolean(recCtrlRef.current?.isCameraRecordingLocked),
          engine,
          configuredStream: processed,
          latestSettings: videoEffectsSettingsRef.current,
          customBackgrounds,
          cameraOffLabel: t("effectsCameraOffFrameLabel"),
        });
        if (muteOutcome.handledAsMuted) {
          setProcessedCameraStream(muteOutcome.keptStream);
          return;
        }
        if (processed) {
          clientRef.current?.registerProcessedCameraStream(processed);
        }
        setProcessedCameraStream(processed);
        if (engine.currentPhase === "active") {
          setEffectsFailure(null);
        }
        if (inCall && clientRef.current) {
          const composed = composeEffectiveCameraStream({
            rawStream: localCameraStream,
            effectiveVideoStream: processed,
            effectiveMicTrack: effectiveMicTrackRef.current,
            videoProcessingRequired: true,
            backgroundPrivacyRequired: needsBackgroundPrivacy(videoEffectsSettingsRef.current),
            videoMuted: Boolean(mediaCtrlRef.current?.isVideoMuted),
            audioMuted: Boolean(mediaCtrlRef.current?.isAudioMuted),
          });
          if (composed.stream) {
            await clientRef.current.replaceLocalStreamTracks("camera", composed.stream);
          }
        }
      });

    return () => {
      if (!applyTransactionInFlightRef.current) {
        effectsApplySeqRef.current += 1;
      }
    };
  }, [
    inCall,
    videoMuted,
    joinMutedVideo,
    localCameraStream,
    videoEffectsSettings,
    committedSubjectRevision,
    customBackgrounds,
    customBackgroundsStatus,
    ensureProductionEffectsEngine,
    effectsFailure?.code,
  ]);

  // P1-01 (v0.5.4): When effects are active, NEVER fall back to raw localCameraStream!
  const effectiveLocalCameraStream = isEffectActive(videoEffectsSettings)
    ? processedCameraStream
    : localCameraStream;

  const isRecordingCamera = recordingSourceKind === "camera" && recordingPhase !== "idle";

  const activeAppliedBackgroundId =
    isEffectActive(videoEffectsSettings) && videoEffectsSettings.effect === "virtual_background"
      ? videoEffectsSettings.backgroundId
      : null;

  const activeEffectTooltip = useMemo(() => {
    if (!isEffectActive(videoEffectsSettings)) return t("effectsTitle");
    if (videoEffectsSettings.detectionMode === "chroma_key") {
      const ck = videoEffectsSettings.chromaKey;
      const colorName =
        ck.colorPreset === "green"
          ? t("effectsChromaGreen")
          : ck.colorPreset === "blue"
            ? t("effectsChromaBlue")
            : getActiveChromaHex(ck);
      return t("effectsTooltipChroma", { color: colorName });
    }
    if (videoEffectsSettings.effect === "blur") {
      const presetLabel =
        videoEffectsSettings.blurPreset === "light"
          ? t("effectsBlurLight")
          : videoEffectsSettings.blurPreset === "standard"
            ? t("effectsBlurStandard")
            : t("effectsBlurStrong");
      return t("effectsTooltipBlur", { preset: presetLabel });
    }
    const builtin = findBuiltinBackground(videoEffectsSettings.backgroundId);
    const custom = customBackgrounds.find((b) => b.id === videoEffectsSettings.backgroundId);
    const bgName = builtin ? t(builtin.labelKey as MessageKey) : custom?.name ?? t("effectsVirtualBg");
    return t("effectsTooltipVirtualBg", { name: bgName });
  }, [videoEffectsSettings, customBackgrounds, t]);

  const getLiveProductionSubjectObservation = useCallback((): LiveProductionSubjectObservation | null => {
    const eng = effectsEngineRef.current;
    const coord = subjectCoordinatorRef.current;
    if (!eng || !coord || eng.currentPhase !== "active") return null;
    return {
      cameraSourceEpoch: coord.currentCameraSourceEpoch,
      status: eng.currentPrimarySubjectStatus,
      anchorGeometry: eng.currentPrimarySubjectAnchor,
      colorHist: eng.currentPrimarySubjectColorHist,
      observedAtMs: Date.now(),
      reselectionRequired: eng.isPrimarySubjectReselectionRequired,
    };
  }, []);

  const handleApplyVideoEffects = async (
    next: VideoEffectsSettings,
    applySubject?: ApplySubjectSnapshot | null
  ) => {
    const normalized = normalizeVideoEffectsSettings(next);

    // P2-02 (v0.5.4): Prevent toggling none <-> active while recording camera stream
    if (
      isCameraRecordingEffectToggleBlocked({
        isRecordingCamera,
        currentSettings: videoEffectsSettingsRef.current,
        nextSettings: normalized,
      })
    ) {
      throw new Error(t("effectsRecordingToggleLocked"));
    }

    const raw = mediaCtrlRef.current?.stream ?? localCameraStream;
    const camOff = inCall ? videoMuted : joinMutedVideo;
    const camTrackKey = raw
      ? `${raw.id}:${raw
          .getVideoTracks()
          .filter((tr) => tr.readyState === "live")
          .map((tr) => tr.id)
          .join(",")}`
      : "";
    const currentEpoch = subjectCoordinatorRef.current?.syncCameraSource(camTrackKey) ?? 0;

    const wasActive = isEffectActive(videoEffectsSettingsRef.current);
    const willBeActive = isEffectActive(normalized);
    const requiresLiveConfigure = Boolean(willBeActive && !camOff && raw);
    const reqId = applySubject?.applyRequestId ?? Date.now();

    // M919-02 (P2): Reject Apply if target custom background is currently pending deletion or missing!
    const targetCustomBgId =
      normalized.effect === "virtual_background" &&
      normalized.backgroundId &&
      !findBuiltinBackground(normalized.backgroundId)
        ? normalized.backgroundId
        : null;
    if (targetCustomBgId) {
      const deletingTarget = (pendingDeleteBackgroundIdsRef.current.get(targetCustomBgId) ?? 0) > 0;
      const deletedTarget = deletedBackgroundIdsRef.current.has(targetCustomBgId);
      const uncertainTarget = uncertainBackgroundIdsRef.current.has(targetCustomBgId);
      const missingTarget =
        customBackgroundsStatus !== "loading" &&
        !customBackgroundsRef.current.some((b) => b.id === targetCustomBgId);
      if (deletingTarget || deletedTarget || uncertainTarget || missingTarget) {
        setLastApplyOutcome({
          status: "rejected",
          reason: deletingTarget
            ? "background_delete_in_progress"
            : deletedTarget
              ? "background_already_deleted"
              : uncertainTarget
                ? "background_delete_uncertain"
                : "background_asset_missing",
          applyRequestId: reqId,
          cameraSourceEpoch: currentEpoch,
          occurredAtMs: Date.now(),
        });
        throw new Error(t("effectsCustomBgMissingNotice"));
      }
    }

    // M092-01-D (v0.9.3): Validate Apply snapshot BEFORE mutating settings or committing coordinator!
    if (applySubject && subjectCoordinatorRef.current) {
      const isExplicitSubject =
        applySubject.selectionIntent.mode === "explicit_point" ||
        applySubject.selectionIntent.mode === "reselect";
      if (requiresLiveConfigure) {
        const validity = subjectCoordinatorRef.current.validateApplySnapshot(applySubject);
        if (!validity.ok) {
          setLastApplyOutcome({
            status: "rejected",
            reason: validity.reason ?? "stale_apply_snapshot",
            applyRequestId: reqId,
            cameraSourceEpoch: currentEpoch,
            occurredAtMs: Date.now(),
          });
          throw new Error(t("effectsApplySubjectStale"));
        }
      } else if (isExplicitSubject && (camOff || !raw)) {
        // 3.3 / T20: Camera OFF allows normal settings save, but never commits a brand-new explicit subject while OFF!
        if (areVideoEffectsSettingsEqual(normalized, videoEffectsSettingsRef.current)) {
          setLastApplyOutcome({
            status: "deferred",
            reason: "camera_off_explicit_subject_deferred",
            applyRequestId: reqId,
            cameraSourceEpoch: currentEpoch,
            occurredAtMs: Date.now(),
          });
          throw new Error(t("effectsApplySubjectStale"));
        }
      }
    }

    const commitSettingsState = (committedSnapshot?: ApplySubjectSnapshot | null) => {
      if (committedSnapshot && subjectCoordinatorRef.current) {
        const committedOk = subjectCoordinatorRef.current.commitApplySnapshot(committedSnapshot);
        if (!committedOk) {
          return false;
        }
        setCommittedSubjectRevision(subjectCoordinatorRef.current.committedIntent.selectionRevision);
      }
      videoEffectsSettingsRef.current = normalized;
      setVideoEffectsSettings(normalized);
      setEffectsFailure(null);
      videoFutureVersionRef.current = false;
      rawFutureVideoPayloadRef.current = undefined;
      saveVideoEffectsSettingsLocal(normalized);
      persistCurrentSettings();
      return true;
    };

    if (raw) {
      clientRef.current?.registerRawCameraStream(raw);
    }

    // P2-03 (v0.5.16): Camera OFF during active camera recording keeps outputVideoTrack alive
    if (
      willBeActive &&
      camOff &&
      recCtrlRef.current?.isCameraRecordingLocked &&
      effectsEngineRef.current?.processedStream
    ) {
      effectsApplySeqRef.current += 1;
      clientRef.current?.setCameraEffectsRequired(true);
      commitSettingsState(null);
      effectsEngineRef.current.updatePendingSettingsWhilePaused(
        normalized,
        customBackgroundsRef.current
      );
      const keptStream = effectsEngineRef.current.isPausedForCameraOff
        ? effectsEngineRef.current.processedStream
        : effectsEngineRef.current.pauseForCameraOff(t("effectsCameraOffFrameLabel"));
      if (keptStream) {
        setProcessedCameraStream(keptStream);
        setLastApplyOutcome({
          status: "deferred",
          reason: "camera_off_recording_kept",
          applyRequestId: reqId,
          cameraSourceEpoch: currentEpoch,
          occurredAtMs: Date.now(),
        });
        return;
      }
    }

    // Non-live apply (effects OFF, camera OFF, or no raw stream): commit cleanly without waiting for non-existent frames (T20 / T27)
    if (!requiresLiveConfigure || !raw) {
      effectsApplySeqRef.current += 1;
      clientRef.current?.setCameraEffectsRequired(willBeActive);
      commitSettingsState(null);
      effectsEngineRef.current?.stop();
      setProcessedCameraStream(null);
      lastDirectAppliedSigRef.current = "";
      if (inCall && clientRef.current && raw && !willBeActive) {
        const composed = composeEffectiveCameraStream({
          rawStream: raw,
          effectiveVideoStream: null,
          effectiveMicTrack: effectiveMicTrackRef.current,
          videoProcessingRequired: false,
          backgroundPrivacyRequired: false,
          videoMuted: Boolean(mediaCtrlRef.current?.isVideoMuted),
          audioMuted: Boolean(mediaCtrlRef.current?.isAudioMuted),
        });
        await clientRef.current.replaceLocalStreamTracks("camera", composed.stream ?? raw);
      }
      setLastApplyOutcome({
        status: willBeActive ? "deferred" : "applied",
        reason: willBeActive ? "camera_off_saved_for_next_on" : "effects_disabled",
        applyRequestId: reqId,
        cameraSourceEpoch: currentEpoch,
        occurredAtMs: Date.now(),
      });
      return;
    }

    // Live active effect Apply transaction: configure & VERIFY production output BEFORE committing settings/coordinator!
    const mySeq = ++effectsApplySeqRef.current;
    const myApplyToken = ++applyOwnerTokenRef.current;
    const prevSettings = videoEffectsSettingsRef.current;
    const prevCommittedIntent = subjectCoordinatorRef.current?.committedIntent ?? null;
    const existingEngine = effectsEngineRef.current;
    const prevEngineSubjectSnap =
      wasActive &&
      existingEngine &&
      typeof existingEngine.capturePrimarySubjectSnapshot === "function"
        ? existingEngine.capturePrimarySubjectSnapshot()
        : null;

    applyTransactionInFlightRef.current = true;
    pendingApplySettingsRef.current = normalized;
    setLastApplyOutcome({
      status: "pending",
      reason: null,
      applyRequestId: reqId,
      cameraSourceEpoch: currentEpoch,
      occurredAtMs: Date.now(),
    });

    const restoreProductionOnFailure = async (eng: VideoEffectsEngine) => {
      if (effectsApplySeqRef.current !== mySeq) return;
      if (wasActive && raw) {
        try {
          if (
            prevEngineSubjectSnap &&
            typeof eng.restorePrimarySubjectSnapshot === "function"
          ) {
            eng.restorePrimarySubjectSnapshot(prevEngineSubjectSnap);
          }
          const restored = await eng.configure(raw, prevSettings, customBackgroundsRef.current, {
            selectionIntent: prevCommittedIntent,
            awaitRenderedFrame: false,
          });
          if (
            prevEngineSubjectSnap &&
            typeof eng.restorePrimarySubjectSnapshot === "function"
          ) {
            eng.restorePrimarySubjectSnapshot(prevEngineSubjectSnap);
          }
          if (restored) {
            clientRef.current?.registerProcessedCameraStream(restored);
            setProcessedCameraStream(restored);
          }
        } catch {
          // Keep fail-closed privacy protection if rollback itself fails (never fall back to raw!)
        }
      } else if (eng.currentPhase !== "failed_closed") {
        eng.stop();
        setProcessedCameraStream(null);
        clientRef.current?.setCameraEffectsRequired(false);
      }
    };

    try {
      clientRef.current?.setCameraEffectsRequired(true);
      if (inCall && clientRef.current && !wasActive) {
        await clientRef.current.haltRawCameraVideoImmediately();
        if (effectsApplySeqRef.current !== mySeq) {
          setLastApplyOutcome({
            status: "cancelled",
            reason: "superseded_before_configure",
            applyRequestId: reqId,
            cameraSourceEpoch: currentEpoch,
            occurredAtMs: Date.now(),
          });
          throw new Error(t("effectsApplySubjectStale"));
        }
      }

      const candidateIntent =
        applySubject?.selectionIntent ?? subjectCoordinatorRef.current?.committedIntent ?? null;
      const engine = ensureProductionEffectsEngine();
      const processed = await engine.configure(raw, normalized, customBackgroundsRef.current, {
        requestId: reqId,
        selectionIntent: candidateIntent,
        awaitRenderedFrame: true,
      });

      if (effectsApplySeqRef.current !== mySeq) {
        setLastApplyOutcome({
          status: "cancelled",
          reason: "superseded_during_configure",
          applyRequestId: reqId,
          cameraSourceEpoch: currentEpoch,
          occurredAtMs: Date.now(),
        });
        throw new Error(t("effectsApplySubjectStale"));
      }

      const camMutedAfterApply = inCall
        ? Boolean(mediaCtrlRef.current?.isVideoMuted)
        : joinMutedVideoRef.current;
      const applyMuteOutcome = reconcileMutedConfigureCompletion({
        camMutedNow: camMutedAfterApply,
        effectActive: willBeActive,
        isCameraRecordingLocked: Boolean(recCtrlRef.current?.isCameraRecordingLocked),
        engine,
        configuredStream: processed,
        latestSettings: normalized,
        customBackgrounds: customBackgroundsRef.current,
        cameraOffLabel: t("effectsCameraOffFrameLabel"),
      });
      if (applyMuteOutcome.handledAsMuted) {
        commitSettingsState(null);
        setProcessedCameraStream(applyMuteOutcome.keptStream);
        setLastApplyOutcome({
          status: "deferred",
          reason: "camera_muted_during_apply",
          applyRequestId: reqId,
          cameraSourceEpoch: currentEpoch,
          occurredAtMs: Date.now(),
        });
        return;
      }

      if (!processed || engine.currentPhase === "failed_closed") {
        if (wasActive) {
          await restoreProductionOnFailure(engine);
        }
        setLastApplyOutcome({
          status: "rejected",
          reason: engine.currentLastFailure?.code ?? "production_stream_unavailable",
          applyRequestId: reqId,
          cameraSourceEpoch: currentEpoch,
          occurredAtMs: Date.now(),
        });
        throw new Error(engine.currentLastFailure?.message || t("effectsApplyProductionFailed"));
      }

      // M910-01 (A01, A02, A04) & v0.9.14: Verify request-matched production frame & resolved target confirmation!
      const requiresPrimaryMask = needsPrimaryMask(normalized);
      const requiresPrimarySel = needsPrimarySelection(normalized);
      const nextSettingsKey = computeVisualSettingsRevisionKey(normalized);
      const hasResolvedTarget = Boolean(
        applySubject &&
          (applySubject.hasResolvedTarget ||
            applySubject.targetLost ||
            applySubject.explicitlySelectedByUser ||
            applySubject.selectionIntent.preserveLostLock ||
            applySubject.selectionIntent.mode === "explicit_point" ||
            (applySubject.selectionIntent.mode === "handoff_target" &&
              Boolean(applySubject.selectionIntent.anchorGeometry)) ||
            applySubject.selectionIntent.mode === "reselect")
      );

      let completedMeta =
        typeof engine.getCompletedFrameMeta === "function" ? engine.getCompletedFrameMeta() : null;
      let hasMatchedRenderedFrame =
        typeof engine.getCompletedFrameMeta === "function"
          ? Boolean(
              completedMeta &&
                completedMeta.requestId === reqId &&
                completedMeta.settingsKey === nextSettingsKey &&
                completedMeta.frameId > 0
            )
          : engine.currentFrameCounter > 0;
      let prodSubjectStatus = completedMeta ? completedMeta.subjectStatus : engine.currentPrimarySubjectStatus;

      const needsConfirmationWait =
        typeof engine.waitForRequestConfirmation === "function" &&
        (!hasMatchedRenderedFrame ||
          ((requiresPrimaryMask || requiresPrimarySel) &&
            hasResolvedTarget &&
            prodSubjectStatus === "acquiring"));

      if (needsConfirmationWait) {
        completedMeta = await engine.waitForRequestConfirmation({
          requestId: reqId,
          settingsKey: nextSettingsKey,
          requireTracking: Boolean((requiresPrimaryMask || requiresPrimarySel) && hasResolvedTarget),
          timeoutMs: hasResolvedTarget ? 5_000 : 6_000,
        });
        if (effectsApplySeqRef.current !== mySeq) {
          setLastApplyOutcome({
            status: "cancelled",
            reason: "superseded_during_configure",
            applyRequestId: reqId,
            cameraSourceEpoch: currentEpoch,
            occurredAtMs: Date.now(),
          });
          throw new Error(t("effectsApplySubjectStale"));
        }
        if ((engine.currentPhase as string) === "failed_closed") {
          if (wasActive) {
            await restoreProductionOnFailure(engine);
          }
          setLastApplyOutcome({
            status: "rejected",
            reason: engine.currentLastFailure?.code ?? "production_stream_unavailable",
            applyRequestId: reqId,
            cameraSourceEpoch: currentEpoch,
            occurredAtMs: Date.now(),
          });
          throw new Error(engine.currentLastFailure?.message || t("effectsApplyProductionFailed"));
        }
        hasMatchedRenderedFrame = Boolean(
          completedMeta &&
            completedMeta.requestId === reqId &&
            completedMeta.settingsKey === nextSettingsKey &&
            completedMeta.frameId > 0
        );
        prodSubjectStatus = completedMeta ? completedMeta.subjectStatus : engine.currentPrimarySubjectStatus;
      }

      const prodObservedSubjects =
        (completedMeta ? completedMeta.observedSubjectCount : engine.currentObservedSubjectCount) ?? 0;
      const prodSignificantObservedSubjects =
        completedMeta && typeof completedMeta.significantObservedSubjectCount === "number"
          ? completedMeta.significantObservedSubjectCount
          : prodObservedSubjects;

      // v0.9.30, v0.10.4 & v0.10.10: Permit settings-only Apply (e.g. switching to Strong Blur) while lost ONLY when
      // ZERO real subjects/strangers are in frame and either:
      //  (a) lost-lock was already preserved (`targetLost && !anchorGeometry` with `prodObservedSubjects === 0`), OR
      //  (b) an auto-origin (never explicitly clicked) transient subject vanished with zero significant subjects (`prodSignificantObservedSubjects === 0`).
      // Explicit clicks (`explicitlySelectedByUser`), `reselect`, unconfirmed frames, and ANY scene with
      // a real person/stranger present (M925-04 / M930-02) remain strictly rejected!
      const allowEmptySceneLostLockSettingsApply = Boolean(
        applySubject &&
          !applySubject.selectionIntent.rawPoint &&
          applySubject.selectionIntent.mode !== "reselect" &&
          hasMatchedRenderedFrame &&
          prodSubjectStatus === "lost" &&
          ((applySubject.targetLost &&
            !applySubject.selectionIntent.anchorGeometry &&
            prodObservedSubjects === 0) ||
            (!applySubject.explicitlySelectedByUser && prodSignificantObservedSubjects === 0))
      );

      if (requiresPrimaryMask) {
        const resolvedTargetUnconfirmed =
          hasResolvedTarget &&
          !allowEmptySceneLostLockSettingsApply &&
          (!hasMatchedRenderedFrame || prodSubjectStatus !== "tracking");
        const autoTargetFailedWithPersonPresent =
          !hasResolvedTarget && prodSignificantObservedSubjects > 0 && prodSubjectStatus === "lost";
        if (resolvedTargetUnconfirmed || autoTargetFailedWithPersonPresent) {
          await restoreProductionOnFailure(engine);
          const rejectReason = !hasMatchedRenderedFrame
            ? "production_frame_unconfirmed"
            : `production_subject_${prodSubjectStatus}`;
          setLastApplyOutcome({
            status: "rejected",
            reason: rejectReason,
            applyRequestId: reqId,
            cameraSourceEpoch: currentEpoch,
            occurredAtMs: Date.now(),
          });
          throw new Error(t("effectsApplySubjectUnresolved"));
        }
      }

      if (
        requiresPrimarySel &&
        !requiresPrimaryMask &&
        hasResolvedTarget &&
        (!hasMatchedRenderedFrame || prodSubjectStatus === "lost")
      ) {
        await restoreProductionOnFailure(engine);
        setLastApplyOutcome({
          status: "rejected",
          reason: !hasMatchedRenderedFrame
            ? "production_frame_unconfirmed"
            : "production_face_subject_unresolved",
          applyRequestId: reqId,
          cameraSourceEpoch: currentEpoch,
          occurredAtMs: Date.now(),
        });
        throw new Error(t("effectsApplySubjectUnresolved"));
      }

      if (
        targetCustomBgId &&
        ((pendingDeleteBackgroundIdsRef.current.get(targetCustomBgId) ?? 0) > 0 ||
          deletedBackgroundIdsRef.current.has(targetCustomBgId) ||
          uncertainBackgroundIdsRef.current.has(targetCustomBgId) ||
          !customBackgroundsRef.current.some((b) => b.id === targetCustomBgId))
      ) {
        await restoreProductionOnFailure(engine);
        setLastApplyOutcome({
          status: "rejected",
          reason: "background_deleted_during_apply",
          applyRequestId: reqId,
          cameraSourceEpoch: currentEpoch,
          occurredAtMs: Date.now(),
        });
        throw new Error(t("effectsCustomBgMissingNotice"));
      }

      const snapshotToCommit: ApplySubjectSnapshot | null =
        applySubject &&
        allowEmptySceneLostLockSettingsApply &&
        applySubject.selectionIntent.anchorGeometry
          ? {
              ...applySubject,
              targetLost: true,
              selectionIntent: {
                ...applySubject.selectionIntent,
                mode: "auto",
                rawPoint: null,
                anchorGeometry: null,
                colorHist: null,
                preserveLostLock: true,
              },
            }
          : applySubject ?? null;
      const committedOk = commitSettingsState(snapshotToCommit);
      if (!committedOk) {
        await restoreProductionOnFailure(engine);
        setLastApplyOutcome({
          status: "cancelled",
          reason: "camera_or_draft_cancelled_during_apply",
          applyRequestId: reqId,
          cameraSourceEpoch: subjectCoordinatorRef.current?.currentCameraSourceEpoch ?? currentEpoch,
          occurredAtMs: Date.now(),
        });
        throw new Error(t("effectsApplySubjectStale"));
      }

      const finalCommitted = subjectCoordinatorRef.current?.committedIntent ?? null;
      lastDirectAppliedSigRef.current = `${nextSettingsKey}#${camTrackKey}#${finalCommitted?.selectionRevision ?? 0}#${finalCommitted?.handoffNonce ?? 0}`;

      clientRef.current?.registerProcessedCameraStream(processed);
      setProcessedCameraStream(processed);

      if (inCall && clientRef.current) {
        const composed = composeEffectiveCameraStream({
          rawStream: raw,
          effectiveVideoStream: processed,
          effectiveMicTrack: effectiveMicTrackRef.current,
          videoProcessingRequired: true,
          backgroundPrivacyRequired: needsBackgroundPrivacy(normalized),
          videoMuted: Boolean(mediaCtrlRef.current?.isVideoMuted),
          audioMuted: Boolean(mediaCtrlRef.current?.isAudioMuted),
        });
        if (composed.stream) {
          await clientRef.current.replaceLocalStreamTracks("camera", composed.stream);
        }
      }

      setLastApplyOutcome({
        status:
          requiresPrimarySel && !requiresPrimaryMask && prodSubjectStatus !== "tracking"
            ? "applied_no_face"
            : "applied",
        reason:
          requiresPrimaryMask && !hasResolvedTarget && prodSubjectStatus === "acquiring"
            ? "auto_acquiring_subject"
            : null,
        applyRequestId: reqId,
        cameraSourceEpoch: currentEpoch,
        occurredAtMs: Date.now(),
      });
    } finally {
      if (applyOwnerTokenRef.current === myApplyToken) {
        pendingApplySettingsRef.current = null;
        applyTransactionInFlightRef.current = false;
      }
    }
  };

  const ensureMicProcessor = useCallback((): MicAudioProcessor => {
    if (!micProcessorRef.current) {
      micProcessorRef.current = new MicAudioProcessor({
        onStatusChange: (st) => setAudioRuntimeStatus(st),
      });
    }
    return micProcessorRef.current;
  }, []);

  // A-01 (v0.8.1): Reconfigure MicAudioProcessor ONLY when raw stream or noiseSuppressionMode changes
  // (NEVER tear down AudioContext/Worklet on mute/unmute or camera toggle!)
  useEffect(() => {
    const rawAudioId = localCameraStream?.getAudioTracks().find((tr) => tr.readyState === "live")?.id ?? "";
    const cfgKey = `${rawAudioId}:${audioSettings.noiseSuppressionMode}`;
    const curEff = effectiveMicTrackRef.current;
    const curEffLive = Boolean(curEff && curEff.readyState === "live");
    // A87-02 (v0.8.8): Skip ONLY when cfgKey was ALREADY committed AND effective track is live!
    if (lastAudioConfigKeyRef.current === cfgKey && (!rawAudioId || curEffLive)) {
      return;
    }
    let cancelled = false;
    const proc = ensureMicProcessor();
    const micMutedNow = Boolean(mediaCtrlRef.current?.isAudioMuted);
    const prevEffectiveTrack = effectiveMicTrackRef.current;
    void proc
      .configure(localCameraStream, audioSettings.noiseSuppressionMode, { isMuted: micMutedNow })
      .then(({ effectiveTrack, status }) => {
        if (cancelled) return;
        lastAudioConfigKeyRef.current = cfgKey;
        effectiveMicTrackRef.current = effectiveTrack;
        effectiveMicStreamRef.current =
          effectiveTrack && typeof MediaStream !== "undefined"
            ? new MediaStream([effectiveTrack])
            : null;
        setAudioRuntimeStatus(status);
        effectsEngineRef.current?.setEffectiveMicTrack(effectiveTrack);
        if (
          inCall &&
          clientRef.current &&
          localCameraStream &&
          effectiveTrack &&
          effectiveTrack !== prevEffectiveTrack &&
          !isEffectActive(videoEffectsSettingsRef.current)
        ) {
          const composed = composeEffectiveCameraStream({
            rawStream: localCameraStream,
            effectiveVideoStream: null,
            effectiveMicTrack: effectiveTrack,
            videoProcessingRequired: false,
            backgroundPrivacyRequired: false,
            videoMuted: Boolean(mediaCtrlRef.current?.isVideoMuted),
            audioMuted: Boolean(mediaCtrlRef.current?.isAudioMuted),
          });
          if (composed.stream) {
            void clientRef.current.replaceLocalStreamTracks("camera", composed.stream);
          }
        }
      });
    return () => {
      cancelled = true;
    };
  }, [localCameraStream, audioSettings.noiseSuppressionMode, inCall, ensureMicProcessor]);

  // Synchronous mute propagation into MicAudioProcessor & in-flight join (A88-01, zero AudioContext rebuild)
  useEffect(() => {
    joinMutedAudioRef.current = joinMutedAudio;
    const micMutedNow = inCall ? audioMuted : joinMutedAudio;
    micProcessorRef.current?.setMuted(micMutedNow);
    if (!inCall && mediaCtrlRef.current?.currentPhase === "joining") {
      mediaCtrlRef.current.setAudioMuted(joinMutedAudio);
    }
  }, [inCall, audioMuted, joinMutedAudio]);

  // Synchronous camera mute propagation during in-flight join (V89-01)
  useEffect(() => {
    joinMutedVideoRef.current = joinMutedVideo;
    if (!inCall && mediaCtrlRef.current?.currentPhase === "joining") {
      mediaCtrlRef.current.setVideoMuted(joinMutedVideo);
      if (joinMutedVideo) {
        effectsApplySeqRef.current += 1;
        effectsEngineRef.current?.stop();
        setProcessedCameraStream(null);
      }
    }
  }, [inCall, joinMutedVideo]);

  const handleApplyAudioSettings = async (nextAudio: AudioProcessingSettings) => {
    if (
      isCameraRecordingAudioModeToggleBlocked({
        isRecordingCamera,
        currentMode: audioSettingsRef.current.noiseSuppressionMode,
        nextMode: nextAudio.noiseSuppressionMode,
      })
    ) {
      throw new Error(t("audioRecordingToggleLocked"));
    }
    const clean: AudioProcessingSettings = {
      schemaVersion: 1,
      noiseSuppressionMode: nextAudio.noiseSuppressionMode,
    };
    const raw = mediaCtrlRef.current?.stream ?? localCameraStream;
    const rawAudioId = raw?.getAudioTracks().find((tr) => tr.readyState === "live")?.id ?? "";
    lastAudioConfigKeyRef.current = `${rawAudioId}:${clean.noiseSuppressionMode}`;
    audioFutureVersionRef.current = false;
    rawFutureAudioPayloadRef.current = undefined;
    audioSettingsRef.current = clean;
    setAudioSettings(clean);
    saveAudioProcessingSettingsLocal(clean);
    persistCurrentSettings();

    const micMuted = inCall ? audioMuted : joinMutedAudio;
    const proc = ensureMicProcessor();
    const { effectiveTrack, status } = await proc.configure(raw, clean.noiseSuppressionMode, {
      isMuted: micMuted,
    });
    effectiveMicTrackRef.current = effectiveTrack;
    effectiveMicStreamRef.current =
      effectiveTrack && typeof MediaStream !== "undefined"
        ? new MediaStream([effectiveTrack])
        : null;
    setAudioRuntimeStatus(status);
    effectsEngineRef.current?.setEffectiveMicTrack(effectiveTrack);

    if (inCall && clientRef.current && raw) {
      const composed = composeEffectiveCameraStream({
        rawStream: raw,
        effectiveVideoStream: effectsEngineRef.current?.processedStream ?? processedCameraStream,
        effectiveMicTrack: effectiveTrack,
        videoProcessingRequired: isEffectActive(videoEffectsSettingsRef.current),
        backgroundPrivacyRequired: needsBackgroundPrivacy(videoEffectsSettingsRef.current),
        videoMuted: Boolean(mediaCtrlRef.current?.isVideoMuted),
        audioMuted: micMuted,
      });
      if (composed.stream) {
        await clientRef.current.replaceLocalStreamTracks("camera", composed.stream);
      }
    }
  };

  const handleRetryVideoEffect = async () => {
    setEffectsFailure(null);
    await handleApplyVideoEffects(videoEffectsSettingsRef.current);
  };

  const handleFallbackToRawVideo = async () => {
    if (!window.confirm(t("effectsFailClosedRawConfirm"))) return;
    const code = effectsFailure?.code;
    if (code === "CANVAS_UNSUPPORTED" || code === "GPU_CONTEXT_LOST" || code === "ENGINE_ERROR") {
      await handleApplyVideoEffects({
        ...createDefaultVideoEffectsSettings(),
        rememberSettings: videoEffectsSettingsRef.current.rememberSettings,
      });
      return;
    }
    await handleApplyVideoEffects({ ...videoEffectsSettingsRef.current, effect: "none" });
  };

  const refreshCustomBackgrounds = async (): Promise<{ ok: boolean; error?: string }> => {
    const myRefreshSeq = ++customBgRefreshSeqRef.current;
    const res = await listCustomBackgroundsWithStatus();
    if (customBgRefreshSeqRef.current !== myRefreshSeq) {
      return { ok: res.status === "ready", error: res.error };
    }
    if (res.status === "ready") {
      const liveItems = res.items.filter((item) => !deletedBackgroundIdsRef.current.has(item.id));
      const liveIdSet = new Set(liveItems.map((item) => item.id));
      for (const uid of Array.from(uncertainBackgroundIdsRef.current)) {
        uncertainBackgroundIdsRef.current.delete(uid);
        if (!liveIdSet.has(uid)) {
          deletedBackgroundIdsRef.current.add(uid);
        }
      }
      customBackgroundsRef.current = liveItems;
      setCustomBackgrounds(liveItems);
      setCustomBackgroundsStatus("ready");
      setCustomBackgroundsError("");
      return { ok: true };
    }
    const pruned = customBackgroundsRef.current.filter(
      (item) =>
        !deletedBackgroundIdsRef.current.has(item.id) &&
        !uncertainBackgroundIdsRef.current.has(item.id)
    );
    if (pruned.length !== customBackgroundsRef.current.length) {
      customBackgroundsRef.current = pruned;
      setCustomBackgrounds(pruned);
    }
    setCustomBackgroundsStatus("failed");
    setCustomBackgroundsError(res.error ?? "");
    return { ok: false, error: res.error };
  };

  const handleRetryLoadCustomBackgrounds = async () => {
    setCustomBackgroundsStatus("loading");
    setCustomBackgroundsError("");
    await refreshCustomBackgrounds();
  };

  const handleAddBackgroundFiles = async (files: File[]) => {
    const res = await addCustomBackgroundFiles(files);
    if (res.added.length > 0) {
      for (const item of res.added) {
        deletedBackgroundIdsRef.current.delete(item.id);
        uncertainBackgroundIdsRef.current.delete(item.id);
      }
      await refreshCustomBackgrounds();
    }
    return res;
  };

  const handleRenameBackground = async (id: string, newName: string) => {
    await renameCustomBackground(id, newName);
    await refreshCustomBackgrounds();
  };

  const handleDeleteBackgrounds = async (ids: string[]) => {
    const cur = videoEffectsSettingsRef.current;
    const inUseId =
      isEffectActive(cur) && cur.effect === "virtual_background" ? cur.backgroundId : null;
    const pendingCand =
      applyTransactionInFlightRef.current &&
      pendingApplySettingsRef.current &&
      isEffectActive(pendingApplySettingsRef.current) &&
      pendingApplySettingsRef.current.effect === "virtual_background"
        ? pendingApplySettingsRef.current.backgroundId
        : null;
    const deletable = ids.filter((id) => id !== inUseId && id !== pendingCand);
    if (deletable.length === 0) {
      throw new Error(t("effectsDeleteBlockedInUse"));
    }
    for (const id of deletable) {
      pendingDeleteBackgroundIdsRef.current.set(
        id,
        (pendingDeleteBackgroundIdsRef.current.get(id) ?? 0) + 1
      );
    }
    try {
      await deleteCustomBackgrounds(deletable);
      const deletedSet = new Set(deletable);
      for (const id of deletable) {
        uncertainBackgroundIdsRef.current.delete(id);
        deletedBackgroundIdsRef.current.add(id);
      }
      const nextItems = customBackgroundsRef.current.filter((item) => !deletedSet.has(item.id));
      customBackgroundsRef.current = nextItems;
      setCustomBackgrounds(nextItems);
      await refreshCustomBackgrounds();
    } catch (delErr) {
      // M925-03 (P2): Mark failed delete targets uncertain & immediately verify via fresh listing!
      for (const id of deletable) {
        uncertainBackgroundIdsRef.current.add(id);
      }
      try {
        await refreshCustomBackgrounds();
      } catch {
        const pruned = customBackgroundsRef.current.filter(
          (item) =>
            !deletedBackgroundIdsRef.current.has(item.id) &&
            !uncertainBackgroundIdsRef.current.has(item.id)
        );
        customBackgroundsRef.current = pruned;
        setCustomBackgrounds(pruned);
      }
      throw delErr;
    } finally {
      for (const id of deletable) {
        const nextCount = (pendingDeleteBackgroundIdsRef.current.get(id) ?? 1) - 1;
        if (nextCount <= 0) {
          pendingDeleteBackgroundIdsRef.current.delete(id);
        } else {
          pendingDeleteBackgroundIdsRef.current.set(id, nextCount);
        }
      }
    }
    if (deletable.length < ids.length) {
      throw new Error(t("effectsDeleteBlockedInUse"));
    }
  };

  const renderEffectsFailClosedBanner = () => {
    if (!effectsFailure) return null;
    return (
      <div className="banner error effects-fail-banner" data-testid="effects-fail-closed-banner">
        <div className="effects-fail-text">
          <strong>
            {effectsFailure.code === "SETTINGS_CORRUPTED"
              ? t("effectsSettingsCorruptedNotice")
              : t("effectsFailClosedTitle")}
          </strong>
          <span className="effects-fail-detail">{effectsFailure.message}</span>
        </div>
        <div className="effects-fail-actions">
          {effectsFailure.code !== "SETTINGS_CORRUPTED" && (
            <button type="button" className="small-btn" data-testid="effects-fail-retry-btn" onClick={() => void handleRetryVideoEffect()}>
              {t("effectsFailClosedRetry")}
            </button>
          )}
          <button type="button" className="small-btn" data-testid="effects-fail-change-btn" onClick={() => setEffectsModalOpen(true)}>
            {t("effectsFailClosedChange")}
          </button>
          <button
            type="button"
            className="small-btn"
            data-testid="effects-fail-camoff-btn"
            onClick={() => {
              if (inCall) mediaCtrlRef.current?.setVideoMuted(true);
              else setJoinMutedVideo(true);
              setEffectsFailure(null);
            }}
          >
            {t("effectsFailClosedCamOff")}
          </button>
          <button type="button" className="small-btn danger-outline" data-testid="effects-fail-raw-btn" onClick={() => void handleFallbackToRawVideo()}>
            {t("effectsFailClosedFallbackRaw")}
          </button>
        </div>
      </div>
    );
  };

  const enterCallWithAdmittedSession = async (
    joined: JoinRoomResponse,
    existingMedia?: { epoch: number; stream: MediaStream | null; acquiredInJoin: boolean }
  ) => {
    const mediaCtrl = mediaCtrlRef.current;
    if (!mediaCtrl) return;

    let joinEpoch = existingMedia?.epoch ?? 0;
    let camStream = existingMedia?.stream ?? null;
    let acquiredInJoin = existingMedia?.acquiredInJoin ?? false;
    let ownedFileTransfer: FileTransferController | null = null;
    let activeJoinClient: MeetClient | null = null;

    try {
      const hostForcedMuteAudio =
        joined.meeting_control?.self_permissions.audio_moderation_state === "muted_by_host";
      const hostBlockedCamera =
        joined.meeting_control?.self_permissions.can_camera === false;
      // V89-01 & A88-01 (v0.8.10): Host restrictions ALWAYS override user intent,
      // while user ON/OFF toggles during join wait read the LATEST ref (never stuck on stale Controller mute!).
      const resolveLatestJoinMuteAudio = (): boolean =>
        Boolean(hostForcedMuteAudio || joinMutedAudioRef.current);
      const resolveLatestJoinMuteVideo = (): boolean =>
        Boolean(hostBlockedCamera || joinMutedVideoRef.current);
      const syncJoinMuteToController = (): { audioMuted: boolean; videoMuted: boolean } => {
        const nextAudioMuted = resolveLatestJoinMuteAudio();
        const nextVideoMuted = resolveLatestJoinMuteVideo();
        if (mediaCtrl.isAudioMuted !== nextAudioMuted) {
          mediaCtrl.setAudioMuted(nextAudioMuted);
        }
        if (mediaCtrl.isVideoMuted !== nextVideoMuted) {
          mediaCtrl.setVideoMuted(nextVideoMuted);
        }
        return { audioMuted: nextAudioMuted, videoMuted: nextVideoMuted };
      };

      const initialMuteAudio = resolveLatestJoinMuteAudio();
      const initialMuteVideo = resolveLatestJoinMuteVideo();

      if (!existingMedia) {
        const joinMedia = await mediaCtrl.beginJoin({
          cameraId: selectedCameraId || undefined,
          microphoneId: selectedMicId || undefined,
          audioMuted: initialMuteAudio,
          videoMuted: initialMuteVideo,
        });
        joinEpoch = joinMedia.epoch;
        camStream = joinMedia.stream;
        acquiredInJoin = joinMedia.acquiredInJoin;
      } else {
        syncJoinMuteToController();
      }

      if (mediaCtrl.currentEpoch !== joinEpoch || mediaCtrl.currentPhase !== "joining") {
        mediaCtrl.failJoin(joinEpoch, acquiredInJoin, camStream);
        return;
      }
      syncJoinMuteToController();

      let joinEffectiveMicTrack = effectiveMicTrackRef.current;
      if (camStream) {
        const micProc = ensureMicProcessor();
        const micRes = await micProc.configure(
          camStream,
          audioSettingsRef.current.noiseSuppressionMode,
          { isMuted: resolveLatestJoinMuteAudio() }
        );
        if (mediaCtrl.currentEpoch !== joinEpoch || mediaCtrl.currentPhase !== "joining") {
          mediaCtrl.failJoin(joinEpoch, acquiredInJoin, camStream);
          return;
        }
        // A88-01 & V89-01 (v0.8.10): Reconcile BOTH latest audio & video mute intent after awaiting mic init!
        const syncedAfterMic = syncJoinMuteToController();
        micProc.setMuted(syncedAfterMic.audioMuted);
        const joinRawAudioId = camStream.getAudioTracks().find((tr) => tr.readyState === "live")?.id ?? "";
        lastAudioConfigKeyRef.current = `${joinRawAudioId}:${audioSettingsRef.current.noiseSuppressionMode}`;
        joinEffectiveMicTrack = micRes.effectiveTrack;
        effectiveMicTrackRef.current = joinEffectiveMicTrack;
        effectiveMicStreamRef.current =
          joinEffectiveMicTrack && typeof MediaStream !== "undefined"
            ? new MediaStream([joinEffectiveMicTrack])
            : null;
        setAudioRuntimeStatus(micRes.status);
      }

      const preEffectSynced = syncJoinMuteToController();
      let outboundJoinStream: MediaStream | null = camStream;
      if (camStream && !preEffectSynced.videoMuted && isEffectActive(videoEffectsSettingsRef.current)) {
        const myJoinEffectsSeq = ++effectsApplySeqRef.current;
        const eng = ensureProductionEffectsEngine();
        eng.setEffectiveMicTrack(joinEffectiveMicTrack);
        const processed = await eng.configure(
          camStream,
          videoEffectsSettingsRef.current,
          customBackgroundsRef.current
        );
        if (mediaCtrl.currentEpoch !== joinEpoch || mediaCtrl.currentPhase !== "joining") {
          mediaCtrl.failJoin(joinEpoch, acquiredInJoin, camStream);
          // A812-C1 (v0.8.13): Only stop shared engine if THIS join still owns effectsApplySeqRef and recording is not locked!
          if (
            effectsApplySeqRef.current === myJoinEffectsSeq &&
            !recCtrlRef.current?.isCameraRecordingLocked
          ) {
            eng.stop();
            setProcessedCameraStream(null);
          }
          return;
        }
        const postEffectSynced = syncJoinMuteToController();
        micProcessorRef.current?.setMuted(postEffectSynced.audioMuted);
        if (postEffectSynced.videoMuted) {
          // V89-01 & A812-C1: User turned camera OFF while video effects were initializing -> halt owned engine & emit muted stream!
          if (
            effectsApplySeqRef.current === myJoinEffectsSeq &&
            !recCtrlRef.current?.isCameraRecordingLocked
          ) {
            effectsApplySeqRef.current += 1;
            eng.stop();
            setProcessedCameraStream(null);
          }
          outboundJoinStream = composeEffectiveCameraStream({
            rawStream: camStream,
            effectiveVideoStream: null,
            effectiveMicTrack: joinEffectiveMicTrack,
            videoProcessingRequired: false,
            backgroundPrivacyRequired: false,
            videoMuted: true,
            audioMuted: postEffectSynced.audioMuted,
          }).stream;
        } else {
          if (effectsApplySeqRef.current === myJoinEffectsSeq) {
            setProcessedCameraStream(processed);
          }
          outboundJoinStream = composeEffectiveCameraStream({
            rawStream: camStream,
            effectiveVideoStream: processed,
            effectiveMicTrack: joinEffectiveMicTrack,
            videoProcessingRequired: true,
            backgroundPrivacyRequired: needsBackgroundPrivacy(videoEffectsSettingsRef.current),
            videoMuted: false,
            audioMuted: postEffectSynced.audioMuted,
          }).stream;
        }
      } else if (camStream) {
        if (preEffectSynced.videoMuted) {
          effectsApplySeqRef.current += 1;
          effectsEngineRef.current?.stop();
          setProcessedCameraStream(null);
        }
        micProcessorRef.current?.setMuted(preEffectSynced.audioMuted);
        outboundJoinStream = composeEffectiveCameraStream({
          rawStream: camStream,
          effectiveVideoStream: null,
          effectiveMicTrack: joinEffectiveMicTrack,
          videoProcessingRequired: false,
          backgroundPrivacyRequired: false,
          videoMuted: preEffectSynced.videoMuted,
          audioMuted: preEffectSynced.audioMuted,
        }).stream;
      }

      ownedFileTransfer = createFileTransferController(joinEpoch);

      const client = new MeetClient({
        apiBaseUrl: apiBaseUrl.trim(),
        events: {
          onPeersChanged: setPeers,
          onCadenceChanged: setCadence,
          onRoomLockedChanged: setRoomLocked,
          onMeetingControlChanged: (snap) => {
            setMeetingControl(snap);
            const nowHost = snap.self_role === "host";
            setIsHost(nowHost);
            if (!nowHost) {
              setHostSecret("");
              setHostSecretRoomId("");
            }
            setRoomLocked(snap.policy.room_locked);
            const snaps = client.getMeetingControlPeerSnapshots();
            if (snaps.length > 0) setPeerSnapshots(snaps);
            if (snap.collab_keys && snap.collab_keys.length > 0) {
              const certKeys = snap.collab_keys.map((k) => ({
                peerId: k.peer_id,
                publicKeyHex: k.public_key,
              }));
              whiteboardEngineRef.current?.syncCertifiedPeerKeys(certKeys);
              for (const saEng of screenAnnotEnginesByTargetRef.current.values()) {
                saEng.syncCertifiedPeerKeys(certKeys);
              }
            }
            if (snap.collab_receipts && snap.collab_receipts.length > 0) {
              syncReceiptsToAllEngines(snap.collab_receipts);
            }
            void receiptBackfillRef.current.observeSnapshotAndBackfill({
              snapshotReceipts: snap.collab_receipts ?? [],
              totalReceipts: snap.collab_receipts_total ?? (snap.collab_receipts?.length ?? 0),
              latestServerSeq: snap.collab_receipts_latest_seq ?? 0,
              onReceiptsBatch: (batch) => syncReceiptsToAllEngines(batch),
              fetchPage: async (afterSeq, limit) => {
                const res = await client.fetchCollabReceipts({ afterSeq, limit }).catch(() => null);
                if (!res || !res.receipts) return null;
                return {
                  receipts: res.receipts,
                  nextAfterSeq: res.next_after_seq ?? afterSeq,
                  hasMore: Boolean(res.has_more),
                };
              },
              isStillActive: () => clientRef.current === client,
            });
            mediaCtrlRef.current?.applyModerationPolicy({
              selfUnmuteAllowed: snap.self_permissions.can_self_unmute,
              cameraAllowed: snap.self_permissions.can_camera,
              forceMuteAudioNow:
                snap.self_permissions.audio_moderation_state === "muted_by_host" &&
                !snap.self_permissions.can_self_unmute,
            });
            screenShareCtrlRef.current?.enforceScreenSharePolicy(
              snap.self_permissions.can_screen_share,
              clientRef.current
            );
            // P1-02 (v0.7.10): Cancel in-flight auth AND force-cancel/stop `starting` or `recording` safely!
            if (snap.self_permissions.can_record === false) {
              recordingPolicyRevRef.current += 1;
              const recCtrl = recCtrlRef.current;
              if (recCtrl && recCtrl.currentPhase !== "idle") {
                const capturedComp = compositeSourceRef.current;
                void recCtrl
                  .forceCancelOrStopForPolicy({
                    roomId: joined.room_id,
                    reason: "recording_permission_revoked",
                    getCallEpoch: () => mediaCtrlRef.current?.currentEpoch ?? 0,
                  })
                  .then((guard) => {
                    releaseCompositeSourceSafely(capturedComp, {
                      allowImmediateDisposal: guard.allowImmediateTrackDisposal,
                      holdKey: guard.holdKey,
                    });
                    setRecPaused(false);
                    void clientRef.current?.setRecordingStatus(false).catch(() => {});
                    if (guard.output) {
                      presentRecordingOutcome(guard.output, translate(detectInitialLocale(), "recRevokedAutoStopped"));
                    } else {
                      setNotice(translate(detectInitialLocale(), "recRevokedAutoStopped"));
                    }
                  })
                  .catch(() => {
                    releaseCompositeSourceSafely(capturedComp);
                  });
              }
            }
          },
          onForceMuteAudio: () => {
            micProcessorRef.current?.setMuted(true);
            mediaCtrlRef.current?.setAudioMuted(true);
            setNotice(translate(detectInitialLocale(), "selfUnmuteRestrictedNotice"));
          },
          onUnmuteRequestedByHost: () => {
            setHostUnmutePrompt(true);
          },
          onCameraRestricted: () => {
            mediaCtrlRef.current?.setVideoMuted(true);
            setNotice(translate(detectInitialLocale(), "cameraRestrictedNotice"));
          },
          onCameraEnableRequestedByHost: () => {
            setHostCameraPrompt(true);
          },
          onScreenShareRestricted: () => {
            screenShareCtrlRef.current?.enforceScreenSharePolicy(false, clientRef.current);
            setNotice(translate(detectInitialLocale(), "screenShareRestrictedNotice"));
          },
          onWaitingRequestArrived: (req) => {
            if (!sidebarOpenRef.current || sidebarTabRef.current !== "participants") {
              setWaitingToast(req);
            }
          },
          onHostRecoveryTokenReceived: (recoveryTok) => {
            setHostSecret(recoveryTok);
            setHostSecretRoomId(joined.room_id);
          },
          onAuthLeaseChanged: (suspended) => {
            setAuthLeaseSuspended(suspended);
            if (suspended) {
              setRemoteStreams({});
              // P1-02 (v0.7.10): Cancel in-flight auth AND force-cancel/stop `starting` or `recording` on lease expiry!
              recordingPolicyRevRef.current += 1;
              const recCtrl = recCtrlRef.current;
              if (recCtrl && recCtrl.currentPhase !== "idle") {
                const capturedComp = compositeSourceRef.current;
                void recCtrl
                  .forceCancelOrStopForPolicy({
                    roomId: joined.room_id,
                    reason: "auth_lease_suspended",
                    getCallEpoch: () => mediaCtrlRef.current?.currentEpoch ?? 0,
                  })
                  .then((guard) => {
                    releaseCompositeSourceSafely(capturedComp, {
                      allowImmediateDisposal: guard.allowImmediateTrackDisposal,
                      holdKey: guard.holdKey,
                    });
                    setRecPaused(false);
                    if (guard.output) {
                      presentRecordingOutcome(guard.output, translate(detectInitialLocale(), "recLeaseSuspendedStopped"));
                    } else {
                      setNotice(translate(detectInitialLocale(), "recLeaseSuspendedStopped"));
                    }
                  })
                  .catch(() => {
                    releaseCompositeSourceSafely(capturedComp);
                  });
              }
            }
          },
          onMovedToWaitingRoom: (handoff: MovedToWaitingRoomHandoff) => {
            clientRef.current = null;
            cleanupCallResources();
            setWaitingSession({
              roomId: handoff.room_id,
              title: handoff.title,
              requestId: handoff.request_id,
              waitingToken: handoff.waiting_token,
              redeemKey: `rk_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
              statusMessage: translate(detectInitialLocale(), "waitingRoomMovedNotice"),
            });
          },
          onSessionTerminated: handleSessionTerminated,
          onRemoteStream: (peerId, stream) => {
            setRemoteStreams((prev) => {
              const list = prev[peerId] ?? [];
              if (list.some((s) => s.id === stream.id)) {
                return prev;
              }
              return { ...prev, [peerId]: [...list, stream] };
            });
          },
          onRemoteTrackEnded: (peerId) => {
            setRemoteStreams((prev) => {
              const list = prev[peerId];
              if (!list) return prev;
              const alive = list.filter((s) =>
                s.getTracks().some((tr) => tr.readyState === "live")
              );
              return { ...prev, [peerId]: alive };
            });
          },
          onStreamMeta: (meta) => {
            setStreamKinds((prev) => ({ ...prev, [meta.stream_id]: meta.kind }));
            if (!meta.active && meta.kind === "screen") {
              setRemoteStreams((prev) => {
                const list = prev[meta.peer_id];
                if (!list) return prev;
                return {
                  ...prev,
                  [meta.peer_id]: list.filter((s) => s.id !== meta.stream_id),
                };
              });
            }
          },
          onChatMessage: (msg) => setChatLog((prev) => [...prev, msg]),
          onCollabPayload: (fromPeerId, payload) => {
            let handled = Boolean(whiteboardEngineRef.current?.applyRemotePayload(fromPeerId, payload));
            for (const saEng of screenAnnotEnginesByTargetRef.current.values()) {
              if (saEng.applyRemotePayload(fromPeerId, payload)) {
                handled = true;
              }
            }
            if (handled) {
              setCollabRevision((r) => r + 1);
            }
          },
          onPeerDataChannelConnected: (peerId) => {
            // P2-04 (v0.7.12): Advertise protocol capabilities AND request sync on DataChannel open/reconnect!
            if (mediaCtrlRef.current?.currentEpoch !== joinEpoch) return;
            whiteboardEngineRef.current?.registerRemotePeer(peerId);
            whiteboardEngineRef.current?.sendCapabilitiesHello(peerId);
            whiteboardEngineRef.current?.requestSnapshotSync(peerId);
            for (const saEng of screenAnnotEnginesByTargetRef.current.values()) {
              saEng.registerRemotePeer(peerId);
              saEng.sendCapabilitiesHello(peerId);
              saEng.requestSnapshotSync(peerId);
            }
          },
          onPeerDisconnected: (peerId) => {
            whiteboardEngineRef.current?.handlePeerDisconnected(peerId);
            for (const saEng of screenAnnotEnginesByTargetRef.current.values()) {
              saEng.handlePeerDisconnected(peerId);
            }
            setCollabRevision((r) => r + 1);
          },
          onReaction: (msg) => {
            const toastId = `${msg.peer_id}-${msg.sent_at_ms}-${Math.random()}`;
            const senderName =
              peerNameRef.current[msg.peer_id] ?? msg.peer_id.slice(0, 6);
            setReactions((prev) => [
              ...prev.slice(-4),
              { id: toastId, senderName, emoji: msg.emoji },
            ]);
            setTimeout(() => {
              setReactions((prev) => prev.filter((r) => r.id !== toastId));
            }, 3500);
          },
          onTransferMessage: (peerId, data) => {
            ownedFileTransfer?.handleIncoming(peerId, data);
          },
          onTransferPeerDisconnected: (peerId, reason) => {
            ownedFileTransfer?.handlePeerDisconnected(peerId, reason);
          },
          onPeerTelemetry: (tm) =>
            setTelemetry((prev) => ({ ...prev, [tm.peerId]: tm })),
          onPeerRecovery: (peerId, gen, reason) => {
            setRemoteStreams((prev) => {
              if (!prev[peerId] || prev[peerId].length === 0) return prev;
              return { ...prev, [peerId]: [] };
            });
            setTelemetry((prev) => ({
              ...prev,
              [peerId]: {
                peerId,
                generation: gen,
                connectionState: "connecting",
                iceConnectionState: "checking",
                dcConnected: false,
                routeClass: "unknown",
                currentRoundTripTimeMs: null,
              },
            }));
            setNotice(`Peer ${peerId.slice(0, 6)} recovery #${gen} (${reason})`);
          },
          onPeerUnrecoverable: (peerId, reason) =>
            setError(t("peerUnrecoverableError", { peer: peerId.slice(0, 6), reason })),
          onError: (err) => setError(err.message),
        },
      });

      const collabKeyPair = generateCollabKeyPair();
      localCollabKeyPairRef.current = collabKeyPair;
      const initialCertKeys = (joined.meeting_control?.collab_keys ?? []).map((k) => ({
        peerId: k.peer_id,
        publicKeyHex: k.public_key,
      }));
      const initialCertReceipts: CertifiedManagerReceipt[] = (joined.meeting_control?.collab_receipts ?? []).map((r) => ({
        receiptId: r.receipt_id,
        roomId: r.room_id,
        targetId: r.target_id,
        actorPeerId: r.actor_peer_id,
        roleAtOp: r.role_at_op,
        action: r.action,
        epoch: r.board_epoch,
        detail: r.detail,
        authzEpoch: r.authz_epoch,
      }));
      whiteboardEngineRef.current = new CollabBoardEngine({
        roomId: joined.room_id,
        targetId: "whiteboard",
        localPeerId: joined.peer_id,
        localDisplayName: displayName.trim(),
        canPeerAnnotate: (pid) => client.isPeerAllowedToAnnotate(pid),
        canPeerClearAll: (pid) => client.isPeerAllowedToClearBoard(pid),
        localKeyPair: collabKeyPair,
        initialCertifiedKeys: initialCertKeys,
        initialCertifiedReceipts: initialCertReceipts,
        requireReceiptForDirectOps: true,
        authorizeManagerOpAsync: async (op) => {
          const res = await client.authorizeCollabOp({
            targetId: op.targetId,
            action: op.action,
            boardEpoch: op.epoch,
            detail: op.detail,
          });
          const r = res?.receipt;
          if (!r) {
            throw new Error("Server did not return an authorization receipt");
          }
          syncReceiptsToAllEngines([r]);
          return {
            receiptId: r.receipt_id,
            roomId: r.room_id,
            targetId: r.target_id,
            actorPeerId: r.actor_peer_id,
            roleAtOp: r.role_at_op,
            action: r.action,
            epoch: r.board_epoch,
            detail: r.detail,
            authzEpoch: r.authz_epoch,
          };
        },
        onMissingCredentialsNeeded: (missing) => {
          void fetchMissingCollabCredentials(client, missing);
        },
        onBroadcast: (wire, targetPeerId) => client.sendCollabPayload(wire, targetPeerId),
        onChange: () => setCollabRevision((r) => r + 1),
        onCompatibilityWarning: () => setNotice(translate(detectInitialLocale(), "collabLegacyUpgradeRequired")),
        onBoardLimitReached: (kind) => {
          if (kind === "shapes") setNotice(translate(detectInitialLocale(), "collabShapeLimitReached"));
        },
        overflowStorage: browserOverflowStorageRef.current,
        onShapesArchived: () => setNotice(translate(detectInitialLocale(), "collabShapesArchivedNotice")),
        onSyncError: () => setNotice(translate(detectInitialLocale(), "collabSyncFailedNotice")),
      });
      activeJoinClient = client;
      await client.joinWithSession(joined, {
        initialStreams: outboundJoinStream ? { camera: outboundJoinStream } : undefined,
        cameraEffectsRequired: isEffectActive(videoEffectsSettingsRef.current),
        rawCameraStream: camStream,
        initialMediaFlags: {
          audioMuted: resolveLatestJoinMuteAudio(),
          videoMuted: resolveLatestJoinMuteVideo(),
          screenSharing: false,
        },
      });

      if (mediaCtrl.currentEpoch !== joinEpoch || mediaCtrl.currentPhase !== "joining") {
        mediaCtrl.failJoin(joinEpoch, acquiredInJoin, camStream);
        disposeOwnedFileTransferController(fileTransferRef, ownedFileTransfer);
        await client.leave().catch(() => {});
        return;
      }

      // V89-01 & A88-01 (v0.8.10): Sync any lobby audio/video toggles made during joinWithSession BEFORE completeJoin!
      const preCompleteSynced = syncJoinMuteToController();
      micProcessorRef.current?.setMuted(preCompleteSynced.audioMuted);
      if (preCompleteSynced.videoMuted && !recCtrlRef.current?.isCameraRecordingLocked) {
        effectsApplySeqRef.current += 1;
        effectsEngineRef.current?.stop();
        setProcessedCameraStream(null);
      }
      client.updateLocalMediaState({
        audioMuted: preCompleteSynced.audioMuted,
        videoMuted: preCompleteSynced.videoMuted,
      });

      if (!mediaCtrl.completeJoin(joinEpoch, client)) {
        mediaCtrl.failJoin(joinEpoch, acquiredInJoin, camStream);
        disposeOwnedFileTransferController(fileTransferRef, ownedFileTransfer);
        await client.leave().catch(() => {});
        return;
      }

      clientRef.current = client;
      hostRecoveryKeyRef.current = null;
      if (joined.meeting_control) {
        const mcJoin = joined.meeting_control;
        void receiptBackfillRef.current.observeSnapshotAndBackfill({
          snapshotReceipts: mcJoin.collab_receipts ?? [],
          totalReceipts: mcJoin.collab_receipts_total ?? (mcJoin.collab_receipts?.length ?? 0),
          latestServerSeq: mcJoin.collab_receipts_latest_seq ?? 0,
          onReceiptsBatch: (batch) => syncReceiptsToAllEngines(batch),
          fetchPage: async (afterSeq, limit) => {
            const res = await client.fetchCollabReceipts({ afterSeq, limit }).catch(() => null);
            if (!res || !res.receipts) return null;
            return {
              receipts: res.receipts,
              nextAfterSeq: res.next_after_seq ?? afterSeq,
              hasMore: Boolean(res.has_more),
            };
          },
          isStillActive: () => clientRef.current === client,
        });
      }
      if (localCollabKeyPairRef.current) {
        const pubHex = localCollabKeyPairRef.current.publicKeyHex;
        void (async () => {
          for (let attempt = 0; attempt < 3; attempt += 1) {
            if (mediaCtrlRef.current?.currentEpoch !== joinEpoch) return;
            try {
              await client.registerCollabKey(pubHex);
              return;
            } catch {
              if (attempt < 2) {
                await new Promise((r) => setTimeout(r, 1000 * (attempt + 1)));
              }
            }
          }
          if (mediaCtrlRef.current?.currentEpoch === joinEpoch) {
            setNotice(translate(detectInitialLocale(), "collabKeyRegisterFailed"));
          }
        })();
      }
      if (collabSyncRetryTimerRef.current !== null) {
        clearInterval(collabSyncRetryTimerRef.current);
      }
      let syncAttempts = 0;
      collabSyncRetryTimerRef.current = setInterval(() => {
        if (mediaCtrlRef.current?.currentEpoch !== joinEpoch) {
          if (collabSyncRetryTimerRef.current !== null) {
            clearInterval(collabSyncRetryTimerRef.current);
            collabSyncRetryTimerRef.current = null;
          }
          return;
        }
        const wb = whiteboardEngineRef.current;
        if (wb) {
          wb.requestMissingSnapshotChunks();
          wb.processPendingSyncRecoveries();
          if (!wb.isSynced && syncAttempts < 5) {
            wb.requestSnapshotSync();
          }
        }
        for (const saEng of screenAnnotEnginesByTargetRef.current.values()) {
          saEng.requestMissingSnapshotChunks();
          saEng.processPendingSyncRecoveries();
        }
        syncAttempts += 1;
      }, 1500);
      setCoreIsWasm(client.isCoreWasm);
      if (joined.network_policy) {
        netSyncRef.current?.applyServerPolicy(apiBaseUrl, joined.network_policy);
      }
      setRoomLocked(joined.locked);
      setIsHost(joined.role === "host");
      if (joined.host_recovery_token) {
        setHostSecret(joined.host_recovery_token);
        setHostSecretRoomId(joined.room_id);
      }
      if (joined.meeting_control) {
        setMeetingControl(joined.meeting_control);
        mediaCtrl.applyModerationPolicy({
          selfUnmuteAllowed: joined.meeting_control.self_permissions.can_self_unmute,
          cameraAllowed: joined.meeting_control.self_permissions.can_camera,
          forceMuteAudioNow:
            joined.meeting_control.self_permissions.audio_moderation_state === "muted_by_host",
        });
        screenShareCtrlRef.current?.enforceScreenSharePolicy(
          joined.meeting_control.self_permissions.can_screen_share,
          client
        );
      }
      setPeerSnapshots(joined.peers);
      setWaitingSession(null);
      setInCall(true);
      setNotice("");
      persistCurrentSettings();
    } catch (e) {
      mediaCtrl.failJoin(joinEpoch, acquiredInJoin, camStream);
      disposeOwnedFileTransferController(fileTransferRef, ownedFileTransfer);
      if (activeJoinClient && clientRef.current !== activeJoinClient) {
        void activeJoinClient.leave().catch(() => {});
      }
      if (joinEpoch === 0 || mediaCtrl.currentEpoch === joinEpoch) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  };

  useEffect(() => {
    if (!waitingSession || waitingSession.terminalError) return;
    let cancelled = false;
    const abortCtrl = new AbortController();
    const api = new SignalingClient({ apiBaseUrl: apiBaseUrl.trim() });

    const tick = async () => {
      if (cancelled) return;
      try {
        const st = await api.waitingStatus({
          roomId: waitingSession.roomId,
          requestId: waitingSession.requestId,
          waitingToken: waitingSession.waitingToken,
          signal: abortCtrl.signal,
        });
        if (cancelled) return;
        if (
          st.admission_status === "approved" ||
          (st.admission_status === "redeemed" && st.redeem_recoverable !== false)
        ) {
          const redeemed = await api.redeemAdmission({
            roomId: waitingSession.roomId,
            requestId: waitingSession.requestId,
            waitingToken: waitingSession.waitingToken,
            idempotencyKey: waitingSession.redeemKey,
          });
          if (cancelled) {
            void api.leaveRoom(redeemed.room_id, redeemed.peer_id, redeemed.token).catch(() => {});
            return;
          }
          await enterCallWithAdmittedSession(redeemed);
          return;
        }
        if (st.admission_status === "rejected") {
          setWaitingSession((prev) =>
            prev ? { ...prev, terminalError: t("waitingRoomDenied") } : null
          );
          return;
        }
        if (st.admission_status === "expired") {
          setWaitingSession((prev) =>
            prev ? { ...prev, terminalError: t("waitingRoomExpired") } : null
          );
          return;
        }
        if (st.admission_status === "ended") {
          setWaitingSession((prev) =>
            prev ? { ...prev, terminalError: t("waitingRoomMeetingEnded") } : null
          );
          return;
        }
        if (st.admission_status === "cancelled") {
          setWaitingSession(null);
          return;
        }
      } catch (err) {
        if (cancelled || (err instanceof DOMException && err.name === "AbortError")) return;
        const termKind = classifyWaitingRoomError(err);
        if (termKind) {
          const errKey: MessageKey =
            termKind === "ended"
              ? "waitingRoomMeetingEnded"
              : termKind === "denied"
                ? "waitingRoomDenied"
                : termKind === "locked"
                  ? "waitingRoomLockedError"
                  : termKind === "full"
                    ? "waitingRoomFullError"
                    : termKind === "upgrade_required"
                      ? "waitingRoomUpgradeRequired"
                      : termKind === "unauthorized"
                        ? "waitingRoomUnauthorized"
                        : "waitingRoomExpired";
          setWaitingSession((prev) => (prev ? { ...prev, terminalError: t(errKey) } : null));
          return;
        }
      }
      if (!cancelled) {
        timer = window.setTimeout(() => void tick(), 1500);
      }
    };

    let timer = window.setTimeout(() => void tick(), 1000);
    return () => {
      cancelled = true;
      abortCtrl.abort();
      window.clearTimeout(timer);
    };
  }, [waitingSession?.requestId, waitingSession?.terminalError, apiBaseUrl]);

  const handleCancelWaitingRoom = async () => {
    const cur = waitingSession;
    setWaitingSession(null);
    // F815-01 / FT815-03 & FT815-07 (v0.8.16): Synchronously invalidate any in-flight joining
    // admission BEFORE awaiting server cancelJoin so a cancelled join cannot resurrect a call
    // AND a delayed cancelJoin reply can never cancel a newer join epoch!
    const cancelledJoinEpoch = mediaCtrlRef.current?.cancelPendingJoin() ?? null;
    if (cancelledJoinEpoch !== null) {
      disposeOwnedFileTransferController(fileTransferRef, fileTransferRef.current);
      if (!recCtrlRef.current?.isCameraRecordingLocked) {
        effectsApplySeqRef.current += 1;
        effectsEngineRef.current?.stop();
        setProcessedCameraStream(null);
      }
    }
    if (cur && !cur.terminalError) {
      const api = new SignalingClient({ apiBaseUrl: apiBaseUrl.trim() });
      await api
        .cancelJoin({
          roomId: cur.roomId,
          requestId: cur.requestId,
          waitingToken: cur.waitingToken,
        })
        .catch(() => {});
    }
  };

  const handleUpdateMeetingPolicy = async (patch: Partial<MeetingControlPolicy>) => {
    if (!clientRef.current) return;
    setSecuritySaving(true);
    try {
      await clientRef.current.executeMeetingControl(
        "update_meeting_policy",
        undefined,
        patch as Record<string, unknown>
      );
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSecuritySaving(false);
    }
  };

  const handleMeetingControlCommand = async (
    command: string,
    targetPeerId?: string,
    extra?: Record<string, unknown>
  ) => {
    if (!clientRef.current) return;
    setSecuritySaving(true);
    try {
      await clientRef.current.executeMeetingControl(command, targetPeerId, extra);
      if (command === "approve_join" || command === "reject_join") {
        setWaitingToast((cur) =>
          cur && cur.request_id === (extra?.request_id ?? targetPeerId) ? null : cur
        );
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSecuritySaving(false);
    }
  };

  const handleJoin = async (opts?: { forceParticipant?: boolean }) => {
    if (!apiBaseUrl.trim() || !roomId.trim() || !displayName.trim()) {
      setError(t("missingFieldsError"));
      return;
    }
    setError("");
    setTerminationNotice("");
    setHostSecretRejected(false);
    setBusy(true);

    const effectiveRoomId = roomId.trim();
    const effectiveHostSecret = opts?.forceParticipant
      ? ""
      : hostSecretRoomId && hostSecretRoomId !== effectiveRoomId
        ? ""
        : hostSecret.trim();

    if (opts?.forceParticipant) {
      setHostSecret("");
      setHostSecretRoomId("");
    }

    try {
      const api = new SignalingClient({ apiBaseUrl: apiBaseUrl.trim() });
      let recoveryKey: string | undefined = undefined;
      if (effectiveHostSecret.startsWith("hrt_")) {
        const cur = hostRecoveryKeyRef.current;
        if (cur && cur.roomId === effectiveRoomId && cur.secret === effectiveHostSecret) {
          recoveryKey = cur.key;
        } else {
          recoveryKey = `hrk_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
          hostRecoveryKeyRef.current = {
            roomId: effectiveRoomId,
            secret: effectiveHostSecret,
            key: recoveryKey,
          };
        }
      }
      const res = await api.requestJoin({
        roomId: effectiveRoomId,
        displayName: displayName.trim(),
        passcode: passcode.trim() || undefined,
        hostSecret: effectiveHostSecret || undefined,
        recoveryIdempotencyKey: recoveryKey,
      });

      if ("admission_status" in res && res.admission_status === "waiting") {
        setWaitingSession({
          roomId: res.room_id,
          title: res.title,
          requestId: res.request_id,
          waitingToken: res.waiting_token,
          redeemKey: `rk_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`,
        });
        persistCurrentSettings();
        return;
      }

      await enterCallWithAdmittedSession(res as JoinRoomResponse);
    } catch (e) {
      if (
        e instanceof SignalingHttpError &&
        effectiveHostSecret !== "" &&
        (e.errorCode === "INVALID_HOST_SECRET" || e.errorCode === "POLICY_CONFLICT")
      ) {
        setHostSecretRejected(true);
      }
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const executeLeaveNow = async (transferToPeerId?: string, discardUnsavedOverflow = false) => {
    setHostLeaveModalOpen(false);
    const client = clientRef.current;
    clientRef.current = null;
    cleanupCallResources({ discardUnsavedOverflow });
    await client?.leave(transferToPeerId);
  };

  const executeEndMeetingForAll = async () => {
    setHostLeaveModalOpen(false);
    const client = clientRef.current;
    clientRef.current = null;
    try {
      await client?.endMeeting();
    } finally {
      cleanupCallResources();
    }
  };

  const handleLeave = async () => {
    let confirmedDiscard = false;
    if (hasAnyUnsavedCollabOverflow()) {
      if (!window.confirm(t("collabLeaveUnsavedOverflowConfirm"))) {
        return;
      }
      confirmedDiscard = true;
    }
    if (isHost && peers.length > 1) {
      setHostLeaveModalOpen(true);
      return;
    }
    await executeLeaveNow(undefined, confirmedDiscard);
  };

  /**
   * P1-02 + P2-01 + P2-04 (v0.2.19): Delegated to CallMediaController for authoritative mute state
   * and per-meeting isolated device-switch queue.
   */
  const handleSwitchInCallDevices = (nextCamId: string, nextMicId: string) => {
    // P2-03 (v0.5.8): Guard against disruptive camera/mic switches while actively recording camera
    if (recCtrlRef.current?.isCameraRecordingLocked) {
      setNotice(t("effectsRecordingToggleLocked"));
      return;
    }
    setSelectedCameraId(nextCamId);
    setSelectedMicId(nextMicId);
    void mediaCtrlRef.current?.switchDevices(nextCamId, nextMicId);
  };

  const toggleAudio = () => {
    const ctrl = mediaCtrlRef.current;
    if (!ctrl) return;
    if (ctrl.isAudioMuted && !meetingControl.self_permissions.can_self_unmute) {
      setNotice(t("selfUnmuteRestrictedNotice"));
      return;
    }
    const nextMuted = !ctrl.isAudioMuted;
    micProcessorRef.current?.setMuted(nextMuted);
    ctrl.setAudioMuted(nextMuted);
  };

  const toggleVideo = () => {
    const ctrl = mediaCtrlRef.current;
    if (!ctrl) return;
    if (ctrl.isVideoMuted && !meetingControl.self_permissions.can_camera) {
      setNotice(t("cameraRestrictedNotice"));
      return;
    }
    ctrl.setVideoMuted(!ctrl.isVideoMuted);
  };

  const toggleHand = () => {
    const next = !handRaised;
    setHandRaised(next);
    clientRef.current?.setHandRaised(next);
  };

  const toggleRoomLock = async () => {
    try {
      await clientRef.current?.setRoomLocked(!roomLocked);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const handleKickPeer = async (targetPeerId: string) => {
    try {
      await clientRef.current?.kickPeer(targetPeerId);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const openOrStopScreenShare = async () => {
    const shareCtrl = screenShareCtrlRef.current;
    if (!shareCtrl) return;

    if (shareCtrl.currentPhase === "sharing") {
      await shareCtrl.stop(clientRef.current);
      return;
    }
    if (shareCtrl.isBusy) {
      return;
    }

    const myEpoch = mediaCtrlRef.current?.currentEpoch ?? 0;
    const myClient = clientRef.current;
    if (!myClient) return;

    if (runtime?.isTauri && runtime.captureBackend !== "webview_standard") {
      try {
        const sources = await getScreenShareSources();
        if ((mediaCtrlRef.current?.currentEpoch ?? 0) !== myEpoch || clientRef.current !== myClient) {
          return;
        }
        if (sources.length > 0) {
          setCaptureSources(sources);
          setSharePickerOpen(true);
          return;
        }
      } catch {
        // seamlessly fall through to standard getDisplayMedia
      }
    }

    try {
      await shareCtrl.start({
        options: { includeSystemAudio },
        client: myClient,
        getClient: () => clientRef.current,
        getCallEpoch: () => mediaCtrlRef.current?.currentEpoch ?? 0,
      });
    } catch (e) {
      if ((mediaCtrlRef.current?.currentEpoch ?? 0) === myEpoch) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const startNativeSource = async (sourceId: string) => {
    setSharePickerOpen(false);
    setError("");
    const shareCtrl = screenShareCtrlRef.current;
    const myClient = clientRef.current;
    const myEpoch = mediaCtrlRef.current?.currentEpoch ?? 0;
    if (!shareCtrl || !myClient) return;

    try {
      await shareCtrl.start({
        options: {
          sourceId,
          includeSystemAudio,
          isolateWindowAudio: sourceId.startsWith("window:"),
        },
        client: myClient,
        getClient: () => clientRef.current,
        getCallEpoch: () => mediaCtrlRef.current?.currentEpoch ?? 0,
      });
    } catch (e) {
      if ((mediaCtrlRef.current?.currentEpoch ?? 0) === myEpoch) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const buildCompositeSceneSnapshot = useCallback(() => {
    const localId = clientRef.current?.peerId ?? "local";
    const participants: Array<{
      peerId: string;
      displayName: string;
      videoStream: MediaStream | null;
      audioStream: MediaStream | null;
      videoMuted: boolean;
      audioMuted: boolean;
      isActiveSpeaker: boolean;
    }> = [
      {
        peerId: localId,
        displayName: `${displayName} ${t("youSuffix")}`,
        videoStream: effectiveLocalCameraStream,
        audioStream: effectiveMicStreamRef.current ?? localCameraStream,
        videoMuted,
        audioMuted,
        isActiveSpeaker: activeSpeakerState.activeSpeakerPeerId === localId,
      },
    ];

    let activeRemoteScreen: MediaStream | null = null;
    for (const peer of peers) {
      if (peer.peer_id === localId) continue;
      const pStreams = remoteStreams[peer.peer_id] ?? [];
      let camSt: MediaStream | null = null;
      for (let i = 0; i < pStreams.length; i += 1) {
        const st = pStreams[i];
        const kind = streamKinds[st.id] ?? (i === 0 ? "camera" : "screen");
        if (kind === "screen") {
          activeRemoteScreen = st;
        } else if (!camSt) {
          camSt = st;
        }
      }
      participants.push({
        peerId: peer.peer_id,
        displayName: peer.display_name,
        videoStream: camSt,
        audioStream: camSt,
        videoMuted: peer.video_muted,
        audioMuted: peer.audio_muted,
        isActiveSpeaker: activeSpeakerState.activeSpeakerPeerId === peer.peer_id,
      });
    }

    const screenStream = screenShareCtrlRef.current?.currentShare?.stream ?? activeRemoteScreen;
    const saEng = screenStream
      ? (screenAnnotEnginesByTargetRef.current.get(`screen:${screenStream.id}`) ?? null)
      : null;
    const wbEng = whiteboardEngineRef.current;
    return {
      participants,
      screenStream,
      screenAnnotations: saEng
        ? {
            shapes: saEng.getVisibleShapes(),
            lasers: saEng.getActiveLasers(),
            pageId: saEng.currentActivePageId,
          }
        : null,
      whiteboard: wbEng
        ? {
            open: whiteboardOpen,
            shapes: wbEng.getVisibleShapes(),
            lasers: wbEng.getActiveLasers(),
            pageId: wbEng.currentActivePageId,
          }
        : null,
    };
  }, [
    displayName,
    t,
    effectiveLocalCameraStream,
    localCameraStream,
    videoMuted,
    audioMuted,
    activeSpeakerState.activeSpeakerPeerId,
    peers,
    remoteStreams,
    streamKinds,
    whiteboardOpen,
  ]);

  const compositeSceneRef = useRef(buildCompositeSceneSnapshot);
  compositeSceneRef.current = buildCompositeSceneSnapshot;

  const toggleRecording = async (overrideMode?: RecordingCaptureMode) => {
    const recCtrl = recCtrlRef.current;
    if (!recCtrl) return;
    const myEpoch = mediaCtrlRef.current?.currentEpoch ?? 0;

    if (recCtrl.currentPhase === "idle" && meetingControl.self_permissions.can_record === false) {
      setError(t("recRestrictedByHost"));
      return;
    }

    const effectiveMode = overrideMode ?? recCaptureMode;
    const shareStream = screenShareCtrlRef.current?.currentShare?.stream ?? null;

    if (recCtrl.currentPhase === "recording") {
      const capturedComp = compositeSourceRef.current;
      try {
        const res = await recCtrl.toggle({
          roomId: roomId || "room",
          targetStream: null,
          sourceKind: recCtrl.currentSourceKind ?? "camera",
          getCallEpoch: () => mediaCtrlRef.current?.currentEpoch ?? 0,
        });
        releaseCompositeSourceSafely(capturedComp);
        setRecPaused(false);
        void clientRef.current?.setRecordingStatus(false).catch(() => {});
        if (res.kind === "stopped" && !res.detachedNotified) {
          presentRecordingOutcome(res);
        }
      } catch (e) {
        if ((mediaCtrlRef.current?.currentEpoch ?? 0) === myEpoch) {
          setError(e instanceof Error ? e.message : String(e));
        }
      }
      return;
    }

    if (recordingAuthInFlightRef.current || recCtrl.currentPhase !== "idle") {
      return;
    }
    const cli = clientRef.current;
    if (!cli || cli.isAuthLeaseSuspended) {
      setError(t("authLeaseSuspendedBanner"));
      return;
    }
    if (effectiveMode !== "composite" && !shareStream && mediaCtrlRef.current?.isSwitchingDevices) {
      setNotice(t("recordingBlockedDuringDeviceSwitch"));
      return;
    }

    // P1-02 (v0.7.10): Obtain server recording authorization BEFORE local start,
    // guarded by `recordingPolicyRevRef` so mid-auth revocation aborts cleanly!
    const myPolicyRev = recordingPolicyRevRef.current;
    recordingAuthInFlightRef.current = true;
    try {
      const authRes = await cli.setRecordingStatus(true);
      if (
        !authRes ||
        (mediaCtrlRef.current?.currentEpoch ?? 0) !== myEpoch ||
        recordingPolicyRevRef.current !== myPolicyRev ||
        clientRef.current !== cli ||
        cli.isAuthLeaseSuspended
      ) {
        void cli.setRecordingStatus(false).catch(() => {});
        return;
      }
      if (authRes.meeting_control?.self_permissions.can_record === false) {
        setError(t("recRestrictedByHost"));
        return;
      }
    } catch (authErr) {
      if ((mediaCtrlRef.current?.currentEpoch ?? 0) === myEpoch) {
        setError(
          authErr instanceof SignalingHttpError && authErr.errorCode === "RECORDING_RESTRICTED"
            ? t("recRestrictedByHost")
            : authErr instanceof Error
              ? authErr.message
              : String(authErr)
        );
      }
      return;
    } finally {
      recordingAuthInFlightRef.current = false;
    }

    if (
      recordingPolicyRevRef.current !== myPolicyRev ||
      (mediaCtrlRef.current?.currentEpoch ?? 0) !== myEpoch
    ) {
      void cli.setRecordingStatus(false).catch(() => {});
      return;
    }

    let sourceKind: RecordingSourceKind;
    let targetStream: MediaStream | null;
    let recOptions:
      | {
          preferredMimeType?: string;
          videoBitsPerSecond?: number;
          audioBitsPerSecond?: number;
        }
      | undefined;

    let startedComp: MeetingCompositeSource | null = null;
    try {
      if (effectiveMode === "composite") {
        sourceKind = "composite";
        releaseCompositeSourceSafely(compositeSourceRef.current);
        const comp = new MeetingCompositeSource(recQualityPreset, () => compositeSceneRef.current());
        startedComp = comp;
        compositeSourceRef.current = comp;
        targetStream = comp.start();
        const preset = COMPOSITE_QUALITY_PRESETS[recQualityPreset];
        recOptions = {
          preferredMimeType: recSelectedMime || undefined,
          videoBitsPerSecond: preset.videoBitsPerSecond,
          audioBitsPerSecond: preset.audioBitsPerSecond,
        };
      } else {
        sourceKind = shareStream ? "screen" : "camera";
        const cameraRecStream = isEffectActive(videoEffectsSettingsRef.current)
          ? (effectsEngineRef.current?.createRecordingStreamSnapshot(
              localCameraStream,
              effectiveMicTrackRef.current
            ) ?? effectiveLocalCameraStream)
          : (composeEffectiveCameraStream({
              rawStream: localCameraStream,
              effectiveVideoStream: effectiveLocalCameraStream,
              effectiveMicTrack: effectiveMicTrackRef.current,
              videoProcessingRequired: false,
              backgroundPrivacyRequired: false,
              videoMuted,
              audioMuted,
            }).stream ?? effectiveLocalCameraStream);
        targetStream = shareStream ?? cameraRecStream;
        recOptions = recSelectedMime ? { preferredMimeType: recSelectedMime } : undefined;
      }

      const res = await recCtrl.toggle({
        roomId: roomId || "room",
        targetStream,
        sourceKind,
        associatedRawStream: sourceKind === "camera" ? localCameraStream : null,
        getCallEpoch: () => mediaCtrlRef.current?.currentEpoch ?? 0,
        options: recOptions,
      });
      if (res.kind === "started") {
        if (recordingPolicyRevRef.current !== myPolicyRev) {
          void recCtrl
            .forceCancelOrStopForPolicy({
              roomId: roomId || "room",
              reason: "policy_revoked_during_start",
              getCallEpoch: () => mediaCtrlRef.current?.currentEpoch ?? 0,
            })
            .then((guard) => {
              releaseCompositeSourceSafely(startedComp, {
                allowImmediateDisposal: guard.allowImmediateTrackDisposal,
                holdKey: guard.holdKey,
              });
            })
            .catch(() => {
              releaseCompositeSourceSafely(startedComp);
            })
            .finally(() => {
              void clientRef.current?.setRecordingStatus(false).catch(() => {});
            });
          return;
        }
        setRecPaused(false);
        setRecElapsedSec(0);
      } else {
        releaseCompositeSourceSafely(startedComp);
        void clientRef.current?.setRecordingStatus(false).catch(() => {});
        if (res.kind === "stopped" && !res.detachedNotified) {
          presentRecordingOutcome(res);
        }
      }
    } catch (e) {
      releaseCompositeSourceSafely(startedComp);
      void clientRef.current?.setRecordingStatus(false).catch(() => {});
      if ((mediaCtrlRef.current?.currentEpoch ?? 0) === myEpoch) {
        setError(e instanceof Error ? e.message : String(e));
      }
    }
  };

  const handleTogglePauseRecording = () => {
    const recCtrl = recCtrlRef.current;
    if (!recCtrl || !recCtrl.isRecording) return;
    if (recPaused) {
      if (recCtrl.resumeRecording()) setRecPaused(false);
    } else {
      if (recCtrl.pauseRecording()) setRecPaused(true);
    }
  };

  const handleSendChat = (ev: React.FormEvent) => {
    ev.preventDefault();
    const text = chatInput.trim();
    if (!text || !clientRef.current) return;
    if (!meetingControl.self_permissions.can_chat) {
      setError(t("chatRestrictedNotice"));
      return;
    }
    try {
      clientRef.current.sendChat(text);
      setChatInput("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleFileSelected = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    const client = clientRef.current;
    const transferCtrl = fileTransferRef.current;
    if (!client || !transferCtrl || transferCtrl.isDisposed) {
      console.warn("[MeetDX] File transfer is unavailable: client or transfer controller is not ready.");
      setError(t("fileTransferUnavailable"));
      return;
    }
    const channels = client.getTransferChannels();
    if (channels.size === 0) {
      setError(t("noConnectedPeersForFile"));
      return;
    }
    try {
      await transferCtrl.sendFileToPeers(file, channels);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  const editionText = runtime?.isTauri
    ? `${t("editionDesktop", { version: runtime.version })}${
        runtime.isPortable ? ` (${t("portableTag")})` : ""
      }`
    : t("editionWeb");

  const renderRecordingActionBanners = () => (
    <>
      {pendingSalvageItems.length > 0 && (
        <div className="banner info banner-actions" data-testid="recording-salvage-banner">
          <span>
            {t("recordingSalvageBanner", { count: String(pendingSalvageItems.length) })}
          </span>
          <span className="banner-retained-actions">
            <button
              type="button"
              className="small-btn"
              data-testid="recheck-salvage-btn"
              onClick={() => {
                void recCtrlRef.current?.recheckPendingSalvages();
              }}
            >
              {t("recordingRecheckBtn")}
            </button>
            {pendingSalvageItems.some((item) => item.statusUnknown) && (
              <button
                type="button"
                className="small-btn"
                data-testid="dismiss-unknown-salvage-btn"
                onClick={() => {
                  for (const item of pendingSalvageItems) {
                    if (item.statusUnknown) {
                      recCtrlRef.current?.dismissPendingSalvage(item.recordingId);
                    }
                  }
                }}
              >
                {t("recordingDismissPendingBtn")}
              </button>
            )}
          </span>
        </div>
      )}
      {retainedRecordings.length > 0 && (
        <div className="banner info banner-retained" data-testid="retained-recordings-banner">
          {retainedRecordings.map((rec) => (
            <div key={rec.id} className="banner-retained-row">
              <span>
                {t("recordingRetainedLabel", {
                  kind: rec.partial ? t("recordingKindPartial") : t("recordingKindFull"),
                  filename: rec.filename,
                  sizeMb: (rec.totalBytes / 1024 / 1024).toFixed(2),
                })}
              </span>
              <span className="banner-retained-actions">
                <a
                  href={rec.downloadUrl}
                  download={rec.filename}
                  className="small-btn link-btn"
                  data-testid="recording-redownload-btn"
                >
                  {t("recordingRedownloadBtn")}
                </a>
                <button
                  type="button"
                  className="small-btn"
                  data-testid="recording-release-btn"
                  onClick={() => {
                    if (!window.confirm(t("recordingReleaseConfirm"))) {
                      return;
                    }
                    recCtrlRef.current?.releaseRetainedRecording(rec.id);
                  }}
                >
                  {t("recordingDismissBtn")}
                </button>
              </span>
            </div>
          ))}
        </div>
      )}
    </>
  );

  // M22-05 & M22-06 (v0.7.23): Reusable recovery banner accessible in Call, Waiting Room, AND Lobby!
  const detachedOverflowBanner =
    detachedOverflowArchives.length > 0 ? (
      <div className="banner notice banner-actions" data-testid="detached-overflow-banner">
        <span>
          {t("collabDetachedOverflowBanner", {
            count: detachedOverflowArchives.reduce((sum, item) => sum + item.count, 0),
          })}
        </span>
        <span className="banner-retained-actions">
          <button
            type="button"
            className="small-btn primary"
            data-testid="save-detached-overflow-btn"
            onClick={() => {
              // M28-01 & M28-02 (v0.7.29): Evaluate each archive independently with ownership-verified
              // rehydration so complete archives are rescued immediately while incomplete ones stay protected!
              const partitioned = partitionDetachedOverflowForSave(
                detachedOverflowArchives,
                browserOverflowStorageRef.current.readSegment
              );
              if (partitioned.readyToSave.length === 0) {
                setNotice(t("collabExportOverflowIncomplete", { missing: partitioned.totalMissingShapes }));
                return;
              }
              let anyLarge = false;
              for (const item of partitioned.readyToSave) {
                if (utf8ByteLength(item.payload) > MAX_BOARD_IMPORT_BYTES) {
                  anyLarge = true;
                }
                const blob = new Blob([item.payload], { type: "application/json" });
                const url = URL.createObjectURL(blob);
                const a = document.createElement("a");
                a.href = url;
                a.download = `meetdx_archived_${item.rehydrated.targetId.replace(/[^a-zA-Z0-9_-]/g, "_")}_${item.rehydrated.createdAtMs}.json`;
                a.click();
                window.setTimeout(() => URL.revokeObjectURL(url), 5000);
              }
              clearDetachedOverflowStorageKeys(
                partitioned.readyToSave.map((item) => item.original),
                browserOverflowStorageRef.current.deleteSegment,
                browserOverflowStorageRef.current.readSegment
              );
              for (const item of partitioned.readyToSave) {
                for (const spillSeg of item.recoveredSpillSegments) {
                  deleteOwnedSpillSegment(
                    spillSeg,
                    browserOverflowStorageRef.current.deleteSegment,
                    browserOverflowStorageRef.current.readSegment
                  );
                }
              }
              setDetachedOverflowArchives(partitioned.remainingIncomplete);
              if (partitioned.remainingIncomplete.length > 0) {
                setNotice(
                  t("collabExportedOverflowPartial", {
                    saved: partitioned.readyToSave.length,
                    remaining: partitioned.remainingIncomplete.length,
                    missing: partitioned.totalMissingShapes,
                  })
                );
              } else {
                setNotice(anyLarge ? t("collabExportedOverflowLargeWarning") : t("collabExportedOverflow"));
              }
            }}
          >
            {t("collabSaveOverflowBtn")}
          </button>
          <button
            type="button"
            className="small-btn"
            data-testid="dismiss-detached-overflow-btn"
            onClick={() => {
              clearDetachedOverflowStorageKeys(
                detachedOverflowArchives,
                browserOverflowStorageRef.current.deleteSegment,
                browserOverflowStorageRef.current.readSegment
              );
              setDetachedOverflowArchives([]);
            }}
          >
            {t("collabDismissOverflowBtn")}
          </button>
        </span>
      </div>
    ) : null;

  if (!inCall && waitingSession) {
    return (
      <>
        {detachedOverflowBanner}
        <WaitingRoomScreen
        roomId={waitingSession.roomId}
        roomTitle={waitingSession.title}
        displayName={displayName}
        localPreviewStream={effectiveLocalCameraStream}
        statusMessage={waitingSession.statusMessage}
        terminalError={waitingSession.terminalError}
        t={t}
        onCancel={() => void handleCancelWaitingRoom()}
        />
      </>
    );
  }

  if (!inCall) {
    return (
      <div className="lobby-shell" data-testid="lobby-screen" data-core-wasm={coreIsWasm ? "true" : "false"}>
        <header className="lobby-topbar">
          <div className="brand-group">
            <div className="brand-titles">
              <h1 className="brand-heading">
                <img
                  src={theme === "dark" ? logoDarkUrl : logoLightUrl}
                  alt={t("appTitle")}
                  className="brand-wordmark brand-wordmark--lobby"
                  data-testid="brand-logo"
                />
              </h1>
              <span className="brand-tagline">{t("brandTagline")}</span>
            </div>
          </div>
          <div className="lobby-header-right">
            <span className="runtime-pill">{editionText}</span>
            <span className="status-chip wasm">
              <ShieldCheckIcon size={14} />
              {coreIsWasm ? "Rust WASM" : "TS Core"}
            </span>
            <LanguageThemeBar
              locale={locale}
              languages={availableLanguages}
              theme={theme}
              t={t}
              onSelectLocale={handleSelectLocale}
              onImportLanguageFile={handleImportLanguageFile}
              onExportTemplate={handleExportLanguageTemplate}
              onOpenLanguagesFolder={handleOpenLanguagesFolder}
              onReloadLanguages={handleReloadLanguages}
              onSelectTheme={handleSelectTheme}
            />
          </div>
        </header>

        {detachedOverflowBanner}
        <div className="lobby-layout">
          <section className="lobby-preview-panel">
            <div className="panel-heading">
              <h2>
                <VideoIcon size={17} />
                {t("previewStudioTitle")}
              </h2>
            </div>

            <div className="preview-stage-wrap">
              <div className="preview-quick-controls">
                <button
                  type="button"
                  className={`preview-quick-btn${joinMutedAudio ? " is-off" : ""}`}
                  title={joinMutedAudio ? t("micOn") : t("micOff")}
                  onClick={() => {
                    const next = !joinMutedAudioRef.current;
                    joinMutedAudioRef.current = next;
                    setJoinMutedAudio(next);
                    micProcessorRef.current?.setMuted(next);
                    if (mediaCtrlRef.current?.currentPhase === "joining") {
                      mediaCtrlRef.current.setAudioMuted(next);
                    }
                  }}
                >
                  {joinMutedAudio ? <MicOffIcon size={15} /> : <MicIcon size={15} />}
                </button>
                <button
                  type="button"
                  className={`preview-quick-btn${joinMutedVideo ? " is-off" : ""}`}
                  title={joinMutedVideo ? t("camOn") : t("camOff")}
                  onClick={() => {
                    const next = !joinMutedVideoRef.current;
                    joinMutedVideoRef.current = next;
                    setJoinMutedVideo(next);
                    if (mediaCtrlRef.current?.currentPhase === "joining") {
                      mediaCtrlRef.current.setVideoMuted(next);
                      if (next) {
                        effectsApplySeqRef.current += 1;
                        effectsEngineRef.current?.stop();
                        setProcessedCameraStream(null);
                      }
                    }
                  }}
                >
                  {joinMutedVideo ? <VideoOffIcon size={15} /> : <VideoIcon size={15} />}
                </button>
                <button
                  type="button"
                  className={`preview-quick-btn preview-quick-btn--effects${isEffectActive(videoEffectsSettings) ? " is-effect-on" : ""}`}
                  data-testid="lobby-effects-btn"
                  title={activeEffectTooltip}
                  onClick={() => setEffectsModalOpen(true)}
                >
                  <SparklesIcon size={15} />
                  <span>{t("effectsTitle")}</span>
                </button>
              </div>
              <VideoTile
                stream={effectiveLocalCameraStream}
                label={`${displayName || "Guest"} ${t("youSuffix")}`}
                placeholderText={t("videoOff")}
                tileTestId="lobby-preview-tile"
                muted
                forceVideoOff={joinMutedVideo}
                badges={[
                  ...(joinMutedAudio ? [t("mutedBadge")] : []),
                  ...(joinMutedVideo ? [t("videoOff")] : []),
                ]}
              />
            </div>

            <div className="mic-meter-row">
              <MicIcon size={15} />
              <span>{t("micLevelLabel")}</span>
              <div className="mic-meter-track">
                <div
                  className="mic-meter-fill"
                  style={{ width: `${Math.round(micLevel * 100)}%` }}
                />
              </div>
            </div>

            <div className="device-grid">
              <label className="field">
                <span className="field-label">
                  <VideoIcon size={14} />
                  {t("cameraLabel")}
                </span>
                <select
                  value={selectedCameraId}
                  onChange={(e) => setSelectedCameraId(e.target.value)}
                >
                  <option value="">{t("defaultDevice")}</option>
                  {devices.cameras.map((d, i) => (
                    <option key={d.deviceId} value={d.deviceId}>
                      {d.label || `Camera ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span className="field-label">
                  <MicIcon size={14} />
                  {t("micLabel")}
                </span>
                <select
                  value={selectedMicId}
                  onChange={(e) => setSelectedMicId(e.target.value)}
                >
                  <option value="">{t("defaultDevice")}</option>
                  {devices.microphones.map((d, i) => (
                    <option key={d.deviceId} value={d.deviceId}>
                      {d.label || `Mic ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>

              <label className="field">
                <span className="field-label">
                  <VolumeIcon size={14} />
                  {t("speakerLabel")}
                </span>
                <select
                  value={selectedSpeakerId}
                  onChange={(e) => setSelectedSpeakerId(e.target.value)}
                >
                  <option value="">{t("defaultDevice")}</option>
                  {devices.speakers.map((d, i) => (
                    <option key={d.deviceId} value={d.deviceId}>
                      {d.label || `Speaker ${i + 1}`}
                    </option>
                  ))}
                </select>
              </label>
            </div>

            <div className="toggle-row">
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={joinMutedAudio}
                  onChange={(e) => {
                    const next = e.target.checked;
                    joinMutedAudioRef.current = next;
                    setJoinMutedAudio(next);
                    micProcessorRef.current?.setMuted(next);
                    if (mediaCtrlRef.current?.currentPhase === "joining") {
                      mediaCtrlRef.current.setAudioMuted(next);
                    }
                  }}
                />
                <span>{t("joinMutedAudio")}</span>
              </label>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  checked={joinMutedVideo}
                  onChange={(e) => {
                    const next = e.target.checked;
                    joinMutedVideoRef.current = next;
                    setJoinMutedVideo(next);
                    if (mediaCtrlRef.current?.currentPhase === "joining") {
                      mediaCtrlRef.current.setVideoMuted(next);
                      if (next) {
                        effectsApplySeqRef.current += 1;
                        effectsEngineRef.current?.stop();
                        setProcessedCameraStream(null);
                      }
                    }
                  }}
                />
                <span>{t("joinMutedVideo")}</span>
              </label>
            </div>
          </section>

          <section className="lobby-card">
            <div className="panel-heading">
              <h2>
                <UsersIcon size={17} />
                {t("joinCardTitle")}
              </h2>
            </div>

            {runtime?.isTauri && !apiBaseUrl.trim() && (
              <div className="banner info">{t("desktopServerHint")}</div>
            )}
            {terminationNotice && (
              <div className="banner error" data-testid="termination-banner">
                {terminationNotice}
              </div>
            )}
            {notice && <div className="banner info" data-testid="notice-banner">{notice}</div>}
            {error && <div className="banner error" data-testid="error-banner">{error}</div>}
            {renderEffectsFailClosedBanner()}
            {renderRecordingActionBanners()}

            <label className="field">
              <span>{t("apiUrlLabel")}</span>
              <div className="inline-input">
                <input
                  data-testid="api-url-input"
                  value={apiBaseUrl}
                  onChange={(e) => setApiBaseUrl(e.target.value)}
                  placeholder={
                    runtime?.isTauri
                      ? "https://example.com/meet/api"
                      : "./api"
                  }
                />
                <button
                  type="button"
                  data-testid="preflight-btn"
                  onClick={handlePreflightCheck}
                  disabled={busy}
                >
                  <RefreshIcon size={14} />
                  {t("checkServer")}
                </button>
              </div>
            </label>

            <div
              className={`net-status-card${networkPolicy ? ` is-${networkPolicy.mode}` : ""}`}
              data-testid="network-route-card"
              data-network-mode={networkPolicy?.mode ?? "unknown"}
            >
              <div className="net-status-head">
                <div className="net-status-title-row">
                  <NetworkIcon size={15} />
                  <strong>{t("networkCardTitle")}</strong>
                  {networkPolicy && (
                    <span
                      className={`net-mode-pill is-${networkPolicy.mode}`}
                      data-testid="network-current-mode-pill"
                    >
                      {networkModeLabel(networkPolicy.mode)}
                    </span>
                  )}
                  {networkPolicy && networkVerificationStatus === "unverified" && (
                    <span className="net-mode-tag is-warn" data-testid="network-unverified-badge">
                      {t("networkUnverifiedBadge")}
                    </span>
                  )}
                  {networkPolicy && (
                    <span className={`net-mode-tag ${networkPolicy.external_stun_used ? "is-warn" : "is-ok"}`}>
                      {networkPolicy.ice_transport_policy === "relay"
                        ? t("networkRelayForcedBadge")
                        : networkPolicy.external_stun_used
                          ? t("networkGoogleStunBadge")
                          : t("networkNoExternalBadge")}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="small-btn"
                  data-testid="network-config-btn"
                  disabled={!apiBaseUrl.trim() || busy}
                  onClick={handleOpenNetworkModal}
                >
                  <SlidersIcon size={13} />
                  {t("networkConfigureBtn")}
                </button>
              </div>

              {networkPolicy ? (
                <>
                  <div className="net-flow-row net-flow-row--compact">
                    <div className="net-flow-node">
                      <span className="net-flow-k">{t("networkRouteSignalingLabel")}</span>
                      <strong className="net-flow-v">{t("networkValSelfHosted")}</strong>
                    </div>
                    <span className="net-flow-arrow" aria-hidden="true">→</span>
                    <div className={`net-flow-node${networkPolicy.summary.stun === "google" ? " is-external" : " is-safe"}`}>
                      <span className="net-flow-k">{t("networkRouteStunLabel")}</span>
                      <strong className="net-flow-v">
                        {networkPolicy.summary.stun === "google"
                          ? t("networkValGoogleStun")
                          : networkPolicy.summary.stun === "self_hosted"
                            ? t("networkValSelfStun")
                            : t("networkValDisabled")}
                      </strong>
                    </div>
                    <span className="net-flow-arrow" aria-hidden="true">→</span>
                    <div className={`net-flow-node${networkPolicy.summary.media === "turn_relay_forced" ? " is-relay" : " is-safe"}`}>
                      <span className="net-flow-k">{t("networkRouteMediaLabel")}</span>
                      <strong className="net-flow-v">
                        {networkPolicy.summary.media === "turn_relay_forced"
                          ? t("networkValTurnForced")
                          : networkPolicy.summary.media === "p2p_with_turn"
                            ? t("networkValP2pWithTurn")
                            : t("networkValP2pDirect")}
                      </strong>
                    </div>
                  </div>
                  <div className="net-status-foot">
                    <span>
                      {networkPolicy.source === "database"
                        ? t("networkSourceDb")
                        : t("networkSourceConfig")}
                    </span>
                  </div>
                </>
              ) : networkCorruptInfo ? (
                <div className="banner error" data-testid="network-corrupt-card-banner">
                  <strong>{t("networkCorruptTitle")}</strong>
                  <div>{t("networkCorruptHint")}</div>
                </div>
              ) : (
                <div className="net-status-empty">
                  {networkPolicyLoading
                    ? t("networkLoadPending")
                    : t("networkLoadUnavailable")}
                </div>
              )}
            </div>

            <label className="field">
              <span>{t("displayNameLabel")}</span>
              <input
                data-testid="display-name-input"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                maxLength={40}
              />
            </label>

            <label className="field">
              <span>{t("roomIdLabel")}</span>
              <div className="inline-input">
                <input
                  data-testid="room-id-input"
                  value={roomId}
                  onChange={(e) => {
                    const nextRoom = e.target.value;
                    setRoomId(nextRoom);
                    if (hostSecretRoomId && nextRoom.trim() !== hostSecretRoomId) {
                      setHostSecret("");
                      setHostSecretRoomId("");
                      setHostSecretRejected(false);
                      hostRecoveryKeyRef.current = null;
                    }
                  }}
                  placeholder="abc-1234-xyz"
                />
                {roomId.trim() && (
                  <button type="button" onClick={handleCopyInvite}>
                    {inviteCopied ? <CheckIcon size={14} /> : <CopyIcon size={14} />}
                    {inviteCopied ? t("copiedBadge") : t("copyInvite")}
                  </button>
                )}
              </div>
            </label>

            <label className="field">
              <span>{t("passcodeLabel")}</span>
              <input
                data-testid="passcode-input"
                type="password"
                value={passcode}
                onChange={(e) => setPasscode(e.target.value)}
              />
            </label>

            <div className="lobby-mc-options">
              <button
                type="button"
                className="lobby-mc-toggle-btn"
                data-testid="lobby-meeting-options-toggle"
                onClick={() => setCreateAdvancedOpen((v) => !v)}
              >
                <ShieldCheckIcon size={15} />
                <span>{t("lobbyAdvancedMeetingOptions")}</span>
                <span>{createAdvancedOpen ? "▾" : "▸"}</span>
              </button>
              {createAdvancedOpen && (
                <div className="lobby-mc-body" data-testid="lobby-meeting-options-body">
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      data-testid="create-waiting-room-checkbox"
                      checked={createWaitingRoom}
                      onChange={(e) => setCreateWaitingRoom(e.target.checked)}
                    />
                    <span>{t("waitingRoomToggle")}</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      data-testid="create-mute-on-entry-checkbox"
                      checked={createMuteOnEntry}
                      onChange={(e) => setCreateMuteOnEntry(e.target.checked)}
                    />
                    <span>{t("muteOnEntryLabel")}</span>
                  </label>
                  <label className="checkbox-row">
                    <input
                      type="checkbox"
                      data-testid="create-strict-mc-checkbox"
                      checked={createRequireStrictMc}
                      onChange={(e) => setCreateRequireStrictMc(e.target.checked)}
                    />
                    <span>{t("strictMcProtocolLabel")}</span>
                  </label>
                  <label className="field">
                    <span>{t("lobbyHostRecoveryLabel")}</span>
                    <input
                      type="password"
                      data-testid="host-secret-input"
                      value={hostSecret}
                      placeholder={t("lobbyHostRecoveryPlaceholder")}
                      onChange={(e) => {
                        setHostSecret(e.target.value);
                        setHostSecretRoomId(roomId.trim());
                        setHostSecretRejected(false);
                      }}
                    />
                  </label>
                  <label className="field">
                    <span>{t("allowScreenShareLabel")}</span>
                    <select
                      data-testid="create-screen-share-perm-select"
                      value={createScreenSharePerm}
                      onChange={(e) => setCreateScreenSharePerm(e.target.value as TriPermissionScope)}
                    >
                      <option value="all">{t("permScopeAll")}</option>
                      <option value="host_cohost">{t("permScopeHostCohost")}</option>
                      <option value="host_only">{t("permScopeHostOnly")}</option>
                    </select>
                  </label>
                  <label className="field">
                    <span>{t("allowChatLabel")}</span>
                    <select
                      data-testid="create-chat-perm-select"
                      value={createChatPerm}
                      onChange={(e) => setCreateChatPerm(e.target.value as ChatPermissionScope)}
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
                      data-testid="create-camera-perm-select"
                      value={createCameraPerm}
                      onChange={(e) => setCreateCameraPerm(e.target.value as TriPermissionScope)}
                    >
                      <option value="all">{t("permScopeAll")}</option>
                      <option value="host_cohost">{t("permScopeHostCohost")}</option>
                      <option value="host_only">{t("permScopeHostOnly")}</option>
                    </select>
                  </label>
                </div>
              )}
            </div>

            <div className="lobby-actions">
              <button
                type="button"
                data-testid="create-room-btn"
                onClick={handleCreateRoom}
                disabled={busy}
              >
                <PlusIcon size={16} />
                {t("createRoom")}
              </button>
              <button
                type="button"
                data-testid="join-room-btn"
                className="primary"
                onClick={() => void handleJoin()}
                disabled={busy}
              >
                <VideoIcon size={16} />
                {t("joinRoom")}
              </button>
            </div>
            {hostSecretRejected && (
              <div className="banner info banner-actions" data-testid="host-secret-rejected-banner">
                <button
                  type="button"
                  className="small-btn primary"
                  data-testid="clear-host-secret-btn"
                  onClick={() => void handleJoin({ forceParticipant: true })}
                >
                  {t("clearHostSecretAndJoinBtn")}
                </button>
              </div>
            )}
          </section>
        </div>
        <NetworkPolicyModal
          open={networkModalOpen}
          policy={networkPolicy}
          corruptInfo={networkCorruptInfo}
          saving={networkModalSaving}
          error={networkModalError}
          t={t}
          onClose={() => setNetworkModalOpen(false)}
          onSave={handleSaveNetworkPolicy}
        />
        <VideoEffectsModal
          open={effectsModalOpen}
          inCall={false}
          rawCameraStream={localCameraStream}
          effectiveMicTrack={effectiveMicTrackRef.current}
          cameraOff={joinMutedVideo}
          micLevel={micLevel}
          appliedSettings={videoEffectsSettings}
          appliedAudioSettings={audioSettings}
          audioRuntimeStatus={audioRuntimeStatus}
          effectsTelemetry={effectsTelemetry}
          activeBackgroundId={activeAppliedBackgroundId}
          isRecordingCamera={false}
          customBackgrounds={customBackgrounds}
          customBackgroundsStatus={customBackgroundsStatus}
          customBackgroundsError={customBackgroundsError}
          onRetryLoadBackgrounds={handleRetryLoadCustomBackgrounds}
          subjectCoordinator={subjectCoordinatorRef.current}
          getLiveProductionSubject={getLiveProductionSubjectObservation}
          applyOutcome={lastApplyOutcome}
          appVersion={runtime?.version ?? "0.10.21"}
          runtimeOs={runtime?.os ?? "web"}
          t={t}
          onClose={() => setEffectsModalOpen(false)}
          onApply={handleApplyVideoEffects}
          onApplyAudio={handleApplyAudioSettings}
          onAddBackgroundFiles={handleAddBackgroundFiles}
          onRenameBackground={handleRenameBackground}
          onDeleteBackgrounds={handleDeleteBackgrounds}
        />
      </div>
    );
  }

  const remotePeerList = peers.filter(
    (p) => p.peer_id !== clientRef.current?.peerId
  );
  const remoteScreenActive = remotePeerList.some((peer) =>
    (remoteStreams[peer.peer_id] ?? []).some(
      (st, idx) => (streamKinds[st.id] ?? (idx === 0 ? "camera" : "screen")) === "screen"
    )
  );
  const hasAnyScreen = Boolean(activeShare) || remoteScreenActive;
  const totalVisibleTiles =
    1 +
    (activeShare ? 1 : 0) +
    remotePeerList.reduce(
      (sum, peer) => sum + Math.max(1, (remoteStreams[peer.peer_id] ?? []).length),
      0
    );
  const tileCountBucket =
    totalVisibleTiles <= 1 ? "1" : totalVisibleTiles === 2 ? "2" : "many";
  const sidebarBadgeCount = chatLog.length + transfers.length;

  return (
    <div className="call-shell" data-testid="call-screen" data-core-wasm={coreIsWasm ? "true" : "false"}>
      <header className="call-header">
        <div className="call-header-left">
          <img
            src={theme === "dark" ? logoDarkUrl : logoLightUrl}
            alt={t("appTitle")}
            className="brand-wordmark brand-wordmark--call"
            data-testid="call-brand-logo"
          />
          <span className="room-code" data-testid="active-room-id">
            Room: {roomId}
          </span>
          <button type="button" className="small-btn" onClick={handleCopyInvite}>
            {inviteCopied ? <CheckIcon size={13} /> : <CopyIcon size={13} />}
            {inviteCopied ? t("copiedBadge") : t("copyInvite")}
          </button>
          {isHost && (
            <button
              type="button"
              className="small-btn"
              data-testid="toggle-lock-btn"
              onClick={() => void toggleRoomLock()}
            >
              {roomLocked ? <UnlockIcon size={13} /> : <LockIcon size={13} />}
              {roomLocked ? t("unlockRoom") : t("lockRoom")}
            </button>
          )}
        </div>
        <div className="header-status">
          <span className="status-chip">
            <ClockIcon size={13} />
            {formatElapsedDuration(callSeconds)}
          </span>
          {roomLocked && (
            <span className="status-chip locked">
              <LockIcon size={13} />
              {t("roomLockedBadge")}
            </span>
          )}
          {networkPolicy && (
            <span
              className={`status-chip net-header-chip is-${networkPolicy.mode}`}
              data-testid="network-mode-chip"
              data-network-mode={networkPolicy.mode}
              data-ice-policy={networkPolicy.ice_transport_policy}
            >
              {networkPolicy.mode === "closed" ? (
                <LockIcon size={12} />
              ) : (
                <ShieldCheckIcon size={12} />
              )}
              {networkModeLabel(networkPolicy.mode)}
              {networkPolicy.ice_transport_policy === "relay" ? " (Relay)" : ""}
            </span>
          )}
          <span
            className="status-chip"
            data-testid="cadence-chip"
            data-cadence={cadence}
          >
            <span
              className={`status-dot ${cadence === "idle_heartbeat" ? "stable" : "connecting"}`}
            />
            {cadence === "idle_heartbeat" ? t("statusStable") : t("statusConnecting")}
          </span>
          <span
            className="status-chip wasm"
            data-testid="core-runtime-chip"
            data-core-wasm={coreIsWasm ? "true" : "false"}
          >
            {coreIsWasm ? "Rust WASM" : "TS Core"}
          </span>
          <span className="status-chip" data-testid="participants-chip">
            <UsersIcon size={13} />
            {t("participantsCount", { count: peers.length })}
          </span>
          {recordingPhase === "recording" && <span className="status-chip rec">● REC</span>}
          <button
            type="button"
            className="small-btn"
            data-testid="toggle-sidebar-btn"
            onClick={() => setSidebarOpen((v) => !v)}
          >
            <MessageSquareIcon size={13} />
            {t("toggleChatBtn")}
            {sidebarBadgeCount > 0 ? ` (${sidebarBadgeCount})` : ""}
          </button>
          <LanguageThemeBar
            locale={locale}
            languages={availableLanguages}
            theme={theme}
            t={t}
            onSelectLocale={handleSelectLocale}
            onImportLanguageFile={handleImportLanguageFile}
            onExportTemplate={handleExportLanguageTemplate}
            onOpenLanguagesFolder={handleOpenLanguagesFolder}
            onReloadLanguages={handleReloadLanguages}
            onSelectTheme={handleSelectTheme}
          />
        </div>
      </header>

      {audioBlocked && (
        <button type="button" className="banner audio-unlock" onClick={handleUnlockAudio}>
          <VolumeIcon size={16} />
          {t("enableAudioPrompt")}
        </button>
      )}
      <div className="banner-stack">
        {notice && <div className="banner info" data-testid="notice-banner">{notice}</div>}
        {error && <div className="banner error" data-testid="error-banner">{error}</div>}
        {renderEffectsFailClosedBanner()}
        {renderRecordingActionBanners()}
        {authLeaseSuspended && (
          <div className="banner error" data-testid="auth-lease-suspended-banner">
            {t("authLeaseSuspendedBanner")}
          </div>
        )}
        {(meetingControl.active_recorders?.length ?? 0) > 0 && (
          <div className="banner info" data-testid="active-recorders-banner">
            <RecordIcon size={14} />{" "}
            {t("recordingActiveBanner", {
              names: (meetingControl.active_recorders ?? []).map((r) => r.display_name).join(", "),
            })}
          </div>
        )}
        {hostUnmutePrompt && (
          <div className="banner info banner-actions" data-testid="host-unmute-prompt-banner">
            <span>{t("hostAskedUnmuteBanner")}</span>
            <span className="banner-retained-actions">
              <button
                type="button"
                className="small-btn primary"
                data-testid="accept-host-unmute-btn"
                onClick={() => {
                  setHostUnmutePrompt(false);
                  mediaCtrlRef.current?.setAudioMuted(false);
                  void handleMeetingControlCommand("clear_host_prompts", undefined, {
                    clear_unmute_prompt: true,
                  });
                }}
              >
                {t("acceptUnmuteBtn")}
              </button>
              <button
                type="button"
                className="small-btn"
                data-testid="decline-host-unmute-btn"
                onClick={() => {
                  setHostUnmutePrompt(false);
                  void handleMeetingControlCommand("clear_host_prompts", undefined, {
                    clear_unmute_prompt: true,
                  });
                }}
              >
                {t("keepMutedBtn")}
              </button>
            </span>
          </div>
        )}
        {hostCameraPrompt && (
          <div className="banner info banner-actions" data-testid="host-camera-prompt-banner">
            <span>{t("hostAskedCameraBanner")}</span>
            <span className="banner-retained-actions">
              <button
                type="button"
                className="small-btn primary"
                data-testid="accept-host-camera-btn"
                onClick={() => {
                  setHostCameraPrompt(false);
                  mediaCtrlRef.current?.setVideoMuted(false);
                  void handleMeetingControlCommand("clear_host_prompts", undefined, {
                    clear_camera_prompt: true,
                  });
                }}
              >
                {t("acceptCameraBtn")}
              </button>
              <button
                type="button"
                className="small-btn"
                data-testid="decline-host-camera-btn"
                onClick={() => {
                  setHostCameraPrompt(false);
                  void handleMeetingControlCommand("clear_host_prompts", undefined, {
                    clear_camera_prompt: true,
                  });
                }}
              >
                {t("keepCameraOffBtn")}
              </button>
            </span>
          </div>
        )}
        {detachedOverflowBanner}
        {waitingToast && (meetingControl.self_role === "host" || meetingControl.self_role === "cohost") && (
          <div className="banner info banner-actions" data-testid="waiting-room-toast">
            <span>{t("waitingRoomToastMsg", { name: waitingToast.display_name })}</span>
            <span className="banner-retained-actions">
              <button
                type="button"
                className="small-btn primary"
                data-testid="toast-admit-btn"
                onClick={() =>
                  void handleMeetingControlCommand("approve_join", undefined, {
                    request_id: waitingToast.request_id,
                    allow_locked_override: roomLocked,
                  })
                }
              >
                {t("admitBtn")}
              </button>
              <button
                type="button"
                className="small-btn"
                data-testid="toast-deny-btn"
                onClick={() =>
                  void handleMeetingControlCommand("reject_join", undefined, {
                    request_id: waitingToast.request_id,
                  })
                }
              >
                {t("denyBtn")}
              </button>
              <button
                type="button"
                className="small-btn"
                data-testid="toast-open-waiting-btn"
                onClick={() => {
                  setWaitingToast(null);
                  setSidebarTab("participants");
                  setSidebarOpen(true);
                }}
              >
                {t("waitingRoomOpenBtn")}
              </button>
            </span>
          </div>
        )}
      </div>

      {(() => {
        const localPeerId = clientRef.current?.peerId ?? "";
        const presentIds = new Set<string>([localPeerId, ...remotePeerList.map((p) => p.peer_id)]);
        // P2-07 (v0.7.6): Maintain an isolated CollabBoardEngine per active screen-share stream ID!
        const activeScreenTargets = new Map<string, string>();
        let screenPresenterPeerId: string | null = null;
        if (activeShare) {
          activeScreenTargets.set(`screen:${activeShare.stream.id}`, localPeerId);
          screenPresenterPeerId = localPeerId;
        }
        for (const rp of remotePeerList) {
          const pSt = remoteStreams[rp.peer_id] ?? [];
          for (let i = 0; i < pSt.length; i += 1) {
            const kind = streamKinds[pSt[i].id] ?? (i === 0 ? "camera" : "screen");
            if (kind === "screen") {
              activeScreenTargets.set(`screen:${pSt[i].id}`, rp.peer_id);
              if (!screenPresenterPeerId) screenPresenterPeerId = rp.peer_id;
            }
          }
        }
        const engMap = screenAnnotEnginesByTargetRef.current;
        for (const existingTarget of Array.from(engMap.keys())) {
          if (!activeScreenTargets.has(existingTarget)) {
            const staleEng = engMap.get(existingTarget);
            engMap.delete(existingTarget);
            if (staleEng && (staleEng.hasUnsavedOverflow || staleEng.getTotalOverflowCount() > 0)) {
              window.queueMicrotask(() =>
                preserveDetachedOverflowFromEngine(existingTarget, staleEng, { releaseEngineSpillAfterHandoff: true })
              );
            } else {
              staleEng?.disposeOverflowStorage();
            }
          }
        }
        if (clientRef.current) {
          const cli = clientRef.current;
          for (const [tid, presId] of activeScreenTargets.entries()) {
            if (!engMap.has(tid)) {
              const newEng = new CollabBoardEngine({
                roomId: roomId.trim() || "room",
                targetId: tid,
                localPeerId,
                localDisplayName: displayName.trim(),
                canPeerAnnotate: (pid) => cli.isPeerAllowedToAnnotate(pid, presId),
                canPeerClearAll: (pid) => cli.isPeerAllowedToClearBoard(pid, presId),
                localKeyPair: localCollabKeyPairRef.current ?? undefined,
                initialCertifiedKeys: (meetingControl.collab_keys ?? []).map((k) => ({
                  peerId: k.peer_id,
                  publicKeyHex: k.public_key,
                })),
                initialCertifiedReceipts: (meetingControl.collab_receipts ?? []).map((r) => ({
                  receiptId: r.receipt_id,
                  roomId: r.room_id,
                  targetId: r.target_id,
                  actorPeerId: r.actor_peer_id,
                  roleAtOp: r.role_at_op,
                  action: r.action,
                  epoch: r.board_epoch,
                  detail: r.detail,
                  authzEpoch: r.authz_epoch,
                })),
                overflowStorage: browserOverflowStorageRef.current,
                requireReceiptForDirectOps: true,
                authorizeManagerOpAsync: async (op) => {
                  if (presId === localPeerId && screenShareRegRef.current.registrationStatus !== "registered") {
                    await screenShareRegRef.current.syncTarget({
                      nextTargetId: tid,
                      registerFn: async (target) => {
                        await cli.registerScreenShare(target);
                      },
                      endFn: async (target) => {
                        await cli.endScreenShare(target);
                      },
                      retryDelaysMs: [0, 500],
                    });
                  }
                  const res = await cli.authorizeCollabOp({
                    targetId: op.targetId,
                    action: op.action,
                    boardEpoch: op.epoch,
                    detail: op.detail,
                  });
                  const r = res?.receipt;
                  if (!r) {
                    throw new Error("Server did not return an authorization receipt");
                  }
                  syncReceiptsToAllEngines([r]);
                  return {
                    receiptId: r.receipt_id,
                    roomId: r.room_id,
                    targetId: r.target_id,
                    actorPeerId: r.actor_peer_id,
                    roleAtOp: r.role_at_op,
                    action: r.action,
                    epoch: r.board_epoch,
                    detail: r.detail,
                    authzEpoch: r.authz_epoch,
                  };
                },
                onMissingCredentialsNeeded: (missing) => {
                  void fetchMissingCollabCredentials(cli, missing);
                },
                onBroadcast: (wire, targetPeerId) => cli.sendCollabPayload(wire, targetPeerId),
                onChange: () => setCollabRevision((r) => r + 1),
                onCompatibilityWarning: () => setNotice(translate(detectInitialLocale(), "collabLegacyUpgradeRequired")),
                onBoardLimitReached: (kind) => {
                  if (kind === "shapes") setNotice(translate(detectInitialLocale(), "collabShapeLimitReached"));
                },
                onShapesArchived: () => setNotice(translate(detectInitialLocale(), "collabShapesArchivedNotice")),
                onSyncError: () => setNotice(translate(detectInitialLocale(), "collabSyncFailedNotice")),
              });
              engMap.set(tid, newEng);
              newEng.requestSnapshotSync();
            }
          }
        }

        const stageRes = resolveMeetingStage({
          pinnedPeerId,
          presenterMode,
          autoSpeakerSpotlight,
          activeSpeakerPeerId: activeSpeakerState.activeSpeakerPeerId,
          hasScreenShare: hasAnyScreen,
          screenPresenterPeerId,
          whiteboardOpen,
          presentPeerIds: presentIds,
        });
        const localCanAnnotate =
          clientRef.current?.isPeerAllowedToAnnotate(localPeerId, screenPresenterPeerId) ?? true;
        const localCanClear =
          clientRef.current?.isPeerAllowedToClearBoard(localPeerId, screenPresenterPeerId) ?? false;

        const makeScreenOverlayRenderer = (streamId: string, presenterId: string) => {
          const tid = `screen:${streamId}`;
          const eng = engMap.get(tid);
          if (!eng) return undefined;
          const canAnn = clientRef.current?.isPeerAllowedToAnnotate(localPeerId, presenterId) ?? true;
          const canClr = clientRef.current?.isPeerAllowedToClearBoard(localPeerId, presenterId) ?? false;
          return (dims: { width: number; height: number }) => (
            <CollaborationOverlay
              mode="screen_annotation"
              engine={eng}
              revision={collabRevision}
              canAnnotate={canAnn}
              canClearAll={canClr}
              interactive={annotatingScreen}
              contentAspectWidth={dims.width}
              contentAspectHeight={dims.height}
              t={t}
              onClose={() => setAnnotatingScreen(false)}
              onNotice={setNotice}
            />
          );
        };

        return (
      <div className={`call-body${sidebarOpen ? "" : " sidebar-closed"}`}>
        <main
          className="stage-grid"
          data-tile-count={tileCountBucket}
          data-has-screen={hasAnyScreen ? "true" : "false"}
          data-layout-mode={stageRes.effectiveMode}
        >
          {whiteboardOpen && whiteboardEngineRef.current && (
            <CollaborationOverlay
              mode="whiteboard"
              engine={whiteboardEngineRef.current}
              revision={collabRevision}
              canAnnotate={localCanAnnotate}
              canClearAll={localCanClear}
              interactive={true}
              t={t}
              onClose={() => setWhiteboardOpen(false)}
              onNotice={setNotice}
            />
          )}
          {activeShare && (
            <VideoTile
              stream={activeShare.stream}
              label={t("screenShareLabel", {
                mode: activeShare.isNative ? "Native" : "Web",
              })}
              placeholderText={t("videoOff")}
              tileTestId="local-screen-tile"
              isScreen
              featured={stageRes.effectiveMode === "presenter"}
              muted
              renderOverlay={makeScreenOverlayRenderer(activeShare.stream.id, localPeerId)}
            />
          )}
          <VideoTile
            stream={effectiveLocalCameraStream}
            label={`${displayName} ${t("youSuffix")}`}
            placeholderText={t("videoOff")}
            tileTestId="local-video-tile"
            muted
            forceVideoOff={videoMuted}
            featured={stageRes.featuredPeerId === localPeerId}
            speaking={activeSpeakerState.activeSpeakerPeerId === localPeerId}
            pinLabel={stageRes.effectivePinnedPeerId === localPeerId ? t("unpinTileBtn") : t("pinTileBtn")}
            pinTestId="pin-btn-self"
            isPinned={stageRes.effectivePinnedPeerId === localPeerId}
            onTogglePin={() =>
              setPinnedPeerId((cur) => (cur === localPeerId ? null : localPeerId))
            }
            badges={[
              ...(stageRes.effectivePinnedPeerId === localPeerId ? [t("pinnedBadge")] : []),
              ...(activeSpeakerState.activeSpeakerPeerId === localPeerId ? [t("activeSpeakerBadge")] : []),
              ...(audioMuted ? [t("mutedBadge")] : []),
              ...(handRaised ? [t("handBadge")] : []),
            ]}
          />
          {remotePeerList.flatMap((peer) => {
            const streams = remoteStreams[peer.peer_id] ?? [];
            const tm = telemetry[peer.peer_id];
            const badges: string[] = [];
            if (peer.audio_muted) badges.push(t("mutedBadge"));
            if (peer.hand_raised) badges.push(t("handBadge"));
            if (tm && tm.routeClass !== "unknown") {
              badges.push(
                tm.currentRoundTripTimeMs !== null
                  ? `${tm.routeClass} ${tm.currentRoundTripTimeMs}ms`
                  : tm.routeClass
              );
            }
            if (stageRes.effectivePinnedPeerId === peer.peer_id) badges.unshift(t("pinnedBadge"));
            if (activeSpeakerState.activeSpeakerPeerId === peer.peer_id) badges.unshift(t("activeSpeakerBadge"));
            if (streams.length === 0) {
              return [
                <VideoTile
                  key={peer.peer_id}
                  stream={null}
                  label={peer.display_name}
                  placeholderText={t("videoOff")}
                  tileTestId="remote-video-tile"
                  peerGeneration={tm?.generation ?? 0}
                  peerDcConnected={peer.dc_connected}
                  speakerId={selectedSpeakerId}
                  featured={stageRes.featuredPeerId === peer.peer_id}
                  speaking={activeSpeakerState.activeSpeakerPeerId === peer.peer_id}
                  pinLabel={stageRes.effectivePinnedPeerId === peer.peer_id ? t("unpinTileBtn") : t("pinTileBtn")}
                  pinTestId={`pin-btn-${peer.display_name}`}
                  isPinned={stageRes.effectivePinnedPeerId === peer.peer_id}
                  onTogglePin={() =>
                    setPinnedPeerId((cur) => (cur === peer.peer_id ? null : peer.peer_id))
                  }
                  badges={badges}
                  actionLabel={isHost ? t("kickPeer") : undefined}
                  actionTestId={`kick-btn-${peer.display_name}`}
                  onAction={isHost ? () => void handleKickPeer(peer.peer_id) : undefined}
                />,
              ];
            }
            const peerSnap = peerSnapshots.find((s) => s.peer_id === peer.peer_id);
            const remoteCamAllowed = peerSnap?.can_camera ?? true;
            const remoteScreenAllowed = peerSnap?.can_screen_share ?? true;
            const remoteAudioBlocked =
              peerSnap?.role === "participant" &&
              peerSnap.audio_moderation_state === "muted_by_host" &&
              peerSnap.can_self_unmute === false;
            return streams.map((st, idx) => {
              const declaredKind = streamKinds[st.id];
              const kind: StreamKind = declaredKind ?? (idx === 0 ? "camera" : "screen");
              const isScreen = kind === "screen";
              const videoRestricted =
                (!remoteCamAllowed && !remoteScreenAllowed) ||
                (!isScreen && !remoteCamAllowed) ||
                (isScreen && !remoteScreenAllowed);
              return (
                <VideoTile
                  key={`${peer.peer_id}_${st.id}`}
                  stream={st}
                  label={
                    isScreen
                      ? `${peer.display_name} (${t("shareStart")})`
                      : peer.display_name
                  }
                  placeholderText={t("videoOff")}
                  tileTestId={isScreen ? "remote-screen-tile" : "remote-video-tile"}
                  peerGeneration={!isScreen ? (tm?.generation ?? 0) : undefined}
                  peerDcConnected={!isScreen ? peer.dc_connected : undefined}
                  isScreen={isScreen}
                  featured={isScreen ? stageRes.effectiveMode === "presenter" : stageRes.featuredPeerId === peer.peer_id}
                  speaking={!isScreen && activeSpeakerState.activeSpeakerPeerId === peer.peer_id}
                  pinLabel={!isScreen ? (stageRes.effectivePinnedPeerId === peer.peer_id ? t("unpinTileBtn") : t("pinTileBtn")) : undefined}
                  pinTestId={!isScreen ? `pin-btn-${peer.display_name}` : undefined}
                  isPinned={!isScreen && stageRes.effectivePinnedPeerId === peer.peer_id}
                  onTogglePin={
                    !isScreen
                      ? () => setPinnedPeerId((cur) => (cur === peer.peer_id ? null : peer.peer_id))
                      : undefined
                  }
                  renderOverlay={isScreen ? makeScreenOverlayRenderer(st.id, peer.peer_id) : undefined}
                  muted={remoteAudioBlocked}
                  forceVideoOff={videoRestricted || (!isScreen && peer.video_muted)}
                  speakerId={selectedSpeakerId}
                  badges={!isScreen ? badges : []}
                  actionLabel={!isScreen && isHost ? t("kickPeer") : undefined}
                  actionTestId={`kick-btn-${peer.display_name}`}
                  onAction={
                    !isScreen && isHost
                      ? () => void handleKickPeer(peer.peer_id)
                      : undefined
                  }
                  onAutoplayBlocked={() => setAudioBlocked(true)}
                />
              );
            });
          })}

          {reactions.length > 0 && (
            <div className="reaction-overlay">
              {reactions.map((r) => (
                <div key={r.id} className="reaction-toast">
                  <span>{r.emoji}</span>
                  <span>{r.senderName}</span>
                </div>
              ))}
            </div>
          )}
        </main>

        {sidebarOpen && (
          <aside className="chat-panel">
            <div className="chat-header sidebar-tabs">
              <button
                type="button"
                className={`sidebar-tab-btn${sidebarTab === "chat" ? " is-active" : ""}`}
                data-testid="sidebar-tab-chat"
                onClick={() => setSidebarTab("chat")}
              >
                <MessageSquareIcon size={14} />
                <span>{t("chatHeader")}</span>
                {sidebarBadgeCount > 0 && (
                  <span className="chat-count-pill">{sidebarBadgeCount}</span>
                )}
              </button>
              <button
                type="button"
                className={`sidebar-tab-btn${sidebarTab === "participants" ? " is-active" : ""}`}
                data-testid="sidebar-tab-participants"
                onClick={() => {
                  setSidebarTab("participants");
                  setWaitingToast(null);
                }}
              >
                <UsersIcon size={14} />
                <span>{t("participantsBtn")}</span>
                <span className="chat-count-pill">{peers.length}</span>
                {meetingControl.waiting_count > 0 && (
                  <span className="waiting-pill" data-testid="waiting-count-badge">
                    +{meetingControl.waiting_count}
                  </span>
                )}
              </button>
            </div>
            {sidebarTab === "participants" ? (
              <ParticipantsPanel
                localPeerId={clientRef.current?.peerId ?? ""}
                peers={peers}
                peerSnapshots={peerSnapshots}
                meetingControl={meetingControl}
                busy={securitySaving}
                t={t}
                onApproveWaiting={(rid, ov) =>
                  handleMeetingControlCommand("approve_join", undefined, {
                    request_id: rid,
                    allow_locked_override: ov,
                  })
                }
                onRejectWaiting={(rid) =>
                  handleMeetingControlCommand("reject_join", undefined, { request_id: rid })
                }
                onApproveAllWaiting={(ov) =>
                  handleMeetingControlCommand("approve_all_waiting", undefined, {
                    allow_locked_override: ov,
                  })
                }
                onRejectAllWaiting={() => handleMeetingControlCommand("reject_all_waiting")}
                onMuteAll={(allowSelf) =>
                  handleMeetingControlCommand("mute_all", undefined, {
                    allow_self_unmute: allowSelf,
                  })
                }
                onPeerCommand={(cmd, pid, extra) =>
                  handleMeetingControlCommand(cmd, pid, extra)
                }
              />
            ) : (
            <>
            <div className="chat-messages" data-testid="chat-messages">
              {chatLog.length === 0 && transfers.length === 0 && (
                <div className="chat-empty">
                  <MessageSquareIcon size={26} />
                  <span>{t("emptyChatHint")}</span>
                </div>
              )}
              {chatLog.map((m) => {
                const isSelf = m.sender_id === clientRef.current?.peerId;
                return (
                  <div
                    key={m.id}
                    className={`chat-item${isSelf ? " chat-item--self" : ""}`}
                    data-testid="chat-item"
                  >
                    <div className="chat-sender">
                      {peerNameMap[m.sender_id] ?? m.sender_id.slice(0, 6)}
                    </div>
                    <div className="chat-text">{m.text}</div>
                  </div>
                );
              })}
              {transfers.map((ft) => {
                const pct = ft.size > 0 ? Math.round((ft.transferred / ft.size) * 100) : 100;
                return (
                  <div
                    key={ft.id}
                    className="transfer-card"
                    data-testid={`transfer-card-${ft.direction}`}
                    data-status={ft.status}
                  >
                    <div className="transfer-title">
                      <strong>{ft.name}</strong>
                      <span>
                        {ft.status === "queued"
                          ? t("fileQueued")
                          : ft.direction === "send"
                            ? `${t("fileSending")} (${pct}%)`
                            : `${t("fileReceiving")} (${pct}%)`}
                      </span>
                    </div>
                    <div className="transfer-progress-bar">
                      <div
                        className="transfer-progress-fill"
                        style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
                      />
                    </div>
                    <div className="transfer-meta">
                      {ft.status === "awaiting_ack" && (
                        <span className="pending-text">{t("fileAwaitingAck")}</span>
                      )}
                      {ft.status === "verified" && (
                        <span className="ok-text" data-testid="transfer-verified">
                          {t("fileVerified")}
                        </span>
                      )}
                      {ft.status === "download_started" && (
                        <span className="ok-text" data-testid="transfer-download-started">
                          {t("fileDownloadStarted")}
                        </span>
                      )}
                      {ft.status === "saved" && (
                        <span className="ok-text" data-testid="transfer-saved">
                          {t("fileSaved")}
                        </span>
                      )}
                      {ft.status === "released" && (
                        <span className="pending-text" data-testid="transfer-released">
                          {t("fileReleased")}
                        </span>
                      )}
                      {ft.status === "failed" && (
                        <span className="err-text">
                          {t("fileFailed", { error: ft.error ?? "error" })}
                        </span>
                      )}
                      {ft.savedPath && <div className="saved-path">{ft.savedPath}</div>}
                      {ft.downloadUrl && (
                        <div className="transfer-actions">
                          <a
                            href={ft.downloadUrl}
                            download={ft.name}
                            className="download-link"
                            onClick={() => fileTransferRef.current?.markDownloadStarted(ft.id)}
                          >
                            <DownloadIcon size={13} />
                            {t("fileDownload")}
                          </a>
                          <button
                            type="button"
                            className="small-btn"
                            onClick={() => {
                              const ctrl = fileTransferRef.current;
                              if (!ctrl) return;
                              const confirmMsg = ctrl.isDownloadStarted(ft.id)
                                ? t("fileReleaseConfirmStarted")
                                : t("fileReleaseConfirm");
                              if (!window.confirm(confirmMsg)) {
                                return;
                              }
                              ctrl.releaseDownloadUrl(ft.id);
                            }}
                          >
                            {t("fileReleaseBtn")}
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
            {!meetingControl.self_permissions.can_chat && (
              <div className="mc-chat-restricted" data-testid="chat-restricted-banner">
                {t("chatRestrictedNotice")}
              </div>
            )}
            <form className="chat-form" onSubmit={handleSendChat}>
              <input
                data-testid="chat-input"
                value={chatInput}
                onChange={(e) => setChatInput(e.target.value)}
                placeholder={
                  meetingControl.self_permissions.can_chat
                    ? t("chatPlaceholder")
                    : t("chatRestrictedNotice")
                }
                disabled={!meetingControl.self_permissions.can_chat}
              />
              <button
                type="submit"
                className="primary"
                data-testid="chat-send-btn"
                disabled={!meetingControl.self_permissions.can_chat}
              >
                <SendIcon size={15} />
                {t("send")}
              </button>
            </form>
            </>
            )}
          </aside>
        )}
      </div>
        );
      })()}

      <footer className="control-bar">
        <div className="control-group">
          <button
            type="button"
            className={`ctrl-btn${audioMuted ? " is-muted" : ""}`}
            onClick={toggleAudio}
          >
            {audioMuted ? <MicOffIcon size={17} /> : <MicIcon size={17} />}
            {audioMuted ? t("micOn") : t("micOff")}
          </button>
          <div className="ctrl-split-wrap">
            <button
              type="button"
              className={`ctrl-btn ctrl-btn--split-main${videoMuted ? " is-muted" : ""}`}
              data-testid="call-video-toggle-btn"
              onClick={toggleVideo}
            >
              {videoMuted ? <VideoOffIcon size={17} /> : <VideoIcon size={17} />}
              {videoMuted ? t("camOn") : t("camOff")}
              {isEffectActive(videoEffectsSettings) && !videoMuted && (
                <span
                  className="ctrl-effect-dot"
                  data-testid="call-effect-indicator"
                  title={activeEffectTooltip}
                >
                  <SparklesIcon size={12} />
                </span>
              )}
            </button>
            <button
              type="button"
              className={`ctrl-btn ctrl-btn--split-caret${cameraMenuOpen ? " is-active" : ""}`}
              data-testid="call-camera-menu-btn"
              aria-label={t("effectsCameraMenuLabel")}
              aria-expanded={cameraMenuOpen}
              title={activeEffectTooltip}
              onClick={() => setCameraMenuOpen((v) => !v)}
            >
              <ChevronUpIcon size={14} />
            </button>
            {cameraMenuOpen && (
              <div className="camera-popover-menu" data-testid="call-camera-menu">
                <div className="camera-popover-section">{t("cameraLabel")}</div>
                <button
                  type="button"
                  className={`camera-popover-item${selectedCameraId === "" ? " is-selected" : ""}`}
                  onClick={() => {
                    handleSwitchInCallDevices("", selectedMicId);
                    setCameraMenuOpen(false);
                  }}
                >
                  <span>{t("defaultDevice")}</span>
                  {selectedCameraId === "" && <CheckIcon size={13} />}
                </button>
                {devices.cameras.map((d, i) => (
                  <button
                    key={d.deviceId}
                    type="button"
                    className={`camera-popover-item${selectedCameraId === d.deviceId ? " is-selected" : ""}`}
                    onClick={() => {
                      handleSwitchInCallDevices(d.deviceId, selectedMicId);
                      setCameraMenuOpen(false);
                    }}
                  >
                    <span>{d.label || `Camera ${i + 1}`}</span>
                    {selectedCameraId === d.deviceId && <CheckIcon size={13} />}
                  </button>
                ))}
                <div className="camera-popover-divider" />
                <button
                  type="button"
                  className="camera-popover-item is-accent"
                  data-testid="call-menu-effects-btn"
                  onClick={() => {
                    setCameraMenuOpen(false);
                    setEffectsModalOpen(true);
                  }}
                >
                  <SparklesIcon size={14} />
                  <span>{t("effectsTitle")}</span>
                </button>
              </div>
            )}
          </div>
          <button
            type="button"
            className="ctrl-btn"
            onClick={() => setDevicesModalOpen(true)}
          >
            <SlidersIcon size={17} />
            {t("devicesBtn")}
          </button>
        </div>

        <span className="control-divider" aria-hidden="true" />

        <div className="control-group">
          <button
            type="button"
            className={`ctrl-btn${screenSharePhase === "sharing" ? " is-active" : ""}`}
            data-testid="screen-share-btn"
            disabled={screenSharePhase === "starting" || screenSharePhase === "stopping"}
            onClick={openOrStopScreenShare}
          >
            <ScreenShareIcon size={17} />
            {screenSharePhase === "sharing" ? t("shareStop") : t("shareStart")}
          </button>
          <div className="ctrl-split-wrap">
            <button
              type="button"
              className={`ctrl-btn ctrl-btn--split-main${recordingPhase === "recording" ? " is-recording" : ""}`}
              data-testid="record-btn"
              disabled={recordingPhase === "starting" || recordingPhase === "stopping" || (recordingPhase === "idle" && !activeShare && switchingDevices)}
              onClick={() => void toggleRecording()}
            >
              <RecordIcon size={17} />
              {recordingPhase === "recording"
                ? `${t("recStop")} (${formatElapsedDuration(recElapsedSec)})`
                : t("recStart")}
            </button>
            <button
              type="button"
              className="ctrl-btn ctrl-btn--split-caret"
              data-testid="record-options-btn"
              aria-label={t("recModalTitle")}
              disabled={recordingPhase !== "idle"}
              onClick={() => setRecModalOpen(true)}
            >
              <ChevronUpIcon size={14} />
            </button>
          </div>
          {recordingPhase === "recording" && recCtrlRef.current?.canPauseActiveRecording && (
            <button
              type="button"
              className={`ctrl-btn${recPaused ? " is-active" : ""}`}
              data-testid="record-pause-btn"
              onClick={handleTogglePauseRecording}
            >
              {recPaused ? t("recResumeBtn") : t("recPauseBtn")}
            </button>
          )}
          <button
            type="button"
            className={`ctrl-btn${whiteboardOpen ? " is-active" : ""}`}
            data-testid="whiteboard-btn"
            onClick={() => setWhiteboardOpen((v) => !v)}
          >
            {t("whiteboardBtn")}
          </button>
          {hasAnyScreen && (
            <button
              type="button"
              className={`ctrl-btn${annotatingScreen ? " is-active" : ""}`}
              data-testid="annotate-screen-btn"
              onClick={() => setAnnotatingScreen((v) => !v)}
            >
              {t("annotateBtn")}
            </button>
          )}
          <button
            type="button"
            className={`ctrl-btn${presenterMode ? " is-active" : ""}`}
            data-testid="presenter-mode-btn"
            onClick={() => setPresenterMode((v) => !v)}
          >
            {t("presenterModeBtn")}
          </button>
          <button
            type="button"
            className={`ctrl-btn${autoSpeakerSpotlight ? " is-active" : ""}`}
            data-testid="auto-speaker-btn"
            onClick={() => setAutoSpeakerSpotlight((v) => !v)}
          >
            {t("autoSpeakerBtn")}
          </button>
          <button
            type="button"
            className="ctrl-btn"
            onClick={() => fileInputRef.current?.click()}
          >
            <PaperclipIcon size={17} />
            {t("sendFile")}
          </button>
          <input
            ref={fileInputRef}
            data-testid="file-upload-input"
            type="file"
            style={{ display: "none" }}
            onChange={handleFileSelected}
          />
          <button
            type="button"
            className={`ctrl-btn${handRaised ? " is-hand" : ""}`}
            onClick={toggleHand}
          >
            <HandIcon size={17} />
            {handRaised ? t("handLower") : t("handRaise")}
          </button>
          <div className="reaction-bar">
            {["👍", "👏", "🎉"].map((emoji) => (
              <button
                key={emoji}
                type="button"
                className="reaction-btn"
                onClick={() => clientRef.current?.sendReaction(emoji)}
              >
                {emoji}
              </button>
            ))}
          </div>
        </div>

        <span className="control-divider" aria-hidden="true" />

        <div className="control-group">
          {(meetingControl.self_role === "host" || meetingControl.self_role === "cohost") && (
            <button
              type="button"
              className="ctrl-btn"
              data-testid="security-btn"
              onClick={() => setSecurityModalOpen(true)}
            >
              <ShieldCheckIcon size={17} />
              {t("securityBtn")}
            </button>
          )}
          <button
            type="button"
            className={`ctrl-btn${sidebarOpen && sidebarTab === "participants" ? " is-active" : ""}`}
            data-testid="participants-btn"
            onClick={() => {
              if (sidebarOpen && sidebarTab === "participants") {
                setSidebarOpen(false);
              } else {
                setSidebarTab("participants");
                setSidebarOpen(true);
                setWaitingToast(null);
              }
            }}
          >
            <UsersIcon size={17} />
            {t("participantsBtn")}
            {meetingControl.waiting_count > 0 && (
              <span className="waiting-pill" data-testid="ctrl-waiting-badge">
                {meetingControl.waiting_count}
              </span>
            )}
          </button>
          {audioMuted && !meetingControl.self_permissions.can_self_unmute && (
            <button
              type="button"
              className="ctrl-btn"
              data-testid="request-unmute-btn"
              onClick={() => {
                void handleMeetingControlCommand("request_self_unmute");
                setNotice(t("unmuteRequestSentNotice"));
              }}
            >
              {t("requestUnmuteBtn")}
            </button>
          )}
          {!meetingControl.self_permissions.can_screen_share && screenSharePhase === "idle" && (
            <button
              type="button"
              className="ctrl-btn"
              data-testid="request-screen-share-btn"
              onClick={() => {
                void handleMeetingControlCommand("request_self_screen_share");
                setNotice(t("screenShareRequestSentNotice"));
              }}
            >
              {t("requestScreenShareBtn")}
            </button>
          )}
          <button
            type="button"
            className="danger ctrl-leave"
            data-testid="leave-btn"
            onClick={handleLeave}
          >
            <PhoneOffIcon size={17} />
            {t("leave")}
          </button>
        </div>
      </footer>

      {sharePickerOpen && (
        <div className="modal-backdrop" onClick={() => setSharePickerOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>{t("pickerTitle")}</h2>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("close")}
                onClick={() => setSharePickerOpen(false)}
              >
                <XIcon size={16} />
              </button>
            </div>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={includeSystemAudio}
                onChange={(e) => setIncludeSystemAudio(e.target.checked)}
              />
              <span>{t("pickerAudioOpt")}</span>
            </label>
            <div className="source-list">
              {captureSources.map((src) => (
                <button
                  key={src.id}
                  type="button"
                  className="source-item"
                  onClick={() => void startNativeSource(src.id)}
                >
                  <strong>{src.title}</strong>
                  <span>
                    {src.kind} / {src.width}×{src.height}
                  </span>
                </button>
              ))}
            </div>
            <div className="modal-footer">
              <button type="button" onClick={() => setSharePickerOpen(false)}>
                {t("cancel")}
              </button>
            </div>
          </div>
        </div>
      )}

      {devicesModalOpen && (
        <div className="modal-backdrop" onClick={() => setDevicesModalOpen(false)}>
          <div className="modal-card" onClick={(e) => e.stopPropagation()}>
            <div className="modal-header">
              <h2>{t("devicesModalTitle")}</h2>
              <button
                type="button"
                className="icon-btn"
                aria-label={t("close")}
                onClick={() => setDevicesModalOpen(false)}
              >
                <XIcon size={16} />
              </button>
            </div>
            <label className="field">
              <span className="field-label">
                <VideoIcon size={14} />
                {t("cameraLabel")}
              </span>
              <select
                value={selectedCameraId}
                onChange={(e) =>
                  handleSwitchInCallDevices(e.target.value, selectedMicId)
                }
              >
                <option value="">{t("defaultDevice")}</option>
                {devices.cameras.map((d, i) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Camera ${i + 1}`}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">
                <MicIcon size={14} />
                {t("micLabel")}
              </span>
              <select
                value={selectedMicId}
                onChange={(e) =>
                  handleSwitchInCallDevices(selectedCameraId, e.target.value)
                }
              >
                <option value="">{t("defaultDevice")}</option>
                {devices.microphones.map((d, i) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Mic ${i + 1}`}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span className="field-label">
                <VolumeIcon size={14} />
                {t("speakerLabel")}
              </span>
              <select
                value={selectedSpeakerId}
                onChange={(e) => setSelectedSpeakerId(e.target.value)}
              >
                <option value="">{t("defaultDevice")}</option>
                {devices.speakers.map((d, i) => (
                  <option key={d.deviceId} value={d.deviceId}>
                    {d.label || `Speaker ${i + 1}`}
                  </option>
                ))}
              </select>
            </label>
            <div className="modal-footer modal-footer--split">
              <button
                type="button"
                className="small-btn"
                data-testid="devices-modal-effects-btn"
                onClick={() => {
                  setDevicesModalOpen(false);
                  setEffectsModalOpen(true);
                }}
              >
                <SparklesIcon size={14} />
                {t("effectsTitle")}
              </button>
              <button type="button" className="primary" onClick={() => setDevicesModalOpen(false)}>
                {t("close")}
              </button>
            </div>
          </div>
        </div>
      )}

      <SecurityMenuModal
        open={securityModalOpen}
        policy={meetingControl.policy}
        waitingCount={meetingControl.waiting_count}
        saving={securitySaving}
        isHost={isHost}
        hostRecoveryCode={isHost ? hostSecret : ""}
        t={t}
        onClose={() => setSecurityModalOpen(false)}
        onUpdatePolicy={handleUpdateMeetingPolicy}
      />

      <HostLeaveModal
        open={hostLeaveModalOpen}
        otherPeers={peers.filter((p) => p.peer_id !== clientRef.current?.peerId)}
        t={t}
        onClose={() => setHostLeaveModalOpen(false)}
        onEndForAll={() => void executeEndMeetingForAll()}
        onTransferAndLeave={(targetId) => void executeLeaveNow(targetId)}
      />

      <RecordingControlModal
        open={recModalOpen}
        canRecord={meetingControl.self_permissions.can_record !== false}
        isTauri={Boolean(runtime?.isTauri)}
        dataDir={runtime?.dataDir ?? ""}
        captureMode={recCaptureMode}
        qualityPreset={recQualityPreset}
        selectedMimeType={recSelectedMime}
        onChangeCaptureMode={setRecCaptureMode}
        onChangeQualityPreset={setRecQualityPreset}
        onChangeMimeType={setRecSelectedMime}
        onConfirmStart={() => {
          setRecModalOpen(false);
          void toggleRecording(recCaptureMode);
        }}
        onClose={() => setRecModalOpen(false)}
        t={t}
      />

      <VideoEffectsModal
        open={effectsModalOpen}
        inCall={true}
        rawCameraStream={localCameraStream}
        effectiveMicTrack={effectiveMicTrackRef.current}
        cameraOff={videoMuted}
        micLevel={micLevel}
        appliedSettings={videoEffectsSettings}
        appliedAudioSettings={audioSettings}
        audioRuntimeStatus={audioRuntimeStatus}
        effectsTelemetry={effectsTelemetry}
        activeBackgroundId={activeAppliedBackgroundId}
        isRecordingCamera={isRecordingCamera}
        customBackgrounds={customBackgrounds}
        customBackgroundsStatus={customBackgroundsStatus}
        customBackgroundsError={customBackgroundsError}
        onRetryLoadBackgrounds={handleRetryLoadCustomBackgrounds}
        subjectCoordinator={subjectCoordinatorRef.current}
        getLiveProductionSubject={getLiveProductionSubjectObservation}
        applyOutcome={lastApplyOutcome}
        appVersion={runtime?.version ?? "0.10.21"}
        runtimeOs={runtime?.os ?? "web"}
        t={t}
        onClose={() => setEffectsModalOpen(false)}
        onApply={handleApplyVideoEffects}
        onApplyAudio={handleApplyAudioSettings}
        onAddBackgroundFiles={handleAddBackgroundFiles}
        onRenameBackground={handleRenameBackground}
        onDeleteBackgrounds={handleDeleteBackgrounds}
      />
    </div>
  );
};
