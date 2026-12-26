export type MeetingLayoutMode = "grid" | "presenter" | "spotlight";

export interface ActiveSpeakerState {
  activeSpeakerPeerId: string | null;
  sinceMs: number;
  lastAboveThresholdMs: number;
}

export const SPEAKER_ON_THRESHOLD = 0.14;
export const SPEAKER_OFF_THRESHOLD = 0.06;
export const SPEAKER_MIN_HOLD_MS = 1800;

export function createInitialActiveSpeakerState(): ActiveSpeakerState {
  return {
    activeSpeakerPeerId: null,
    sinceMs: 0,
    lastAboveThresholdMs: 0,
  };
}

export function evaluateActiveSpeaker(params: {
  prev: ActiveSpeakerState;
  levelsByPeerId: Record<string, number>;
  mutedPeerIds: Set<string>;
  presentPeerIds: Set<string>;
  nowMs: number;
  onThreshold?: number;
  offThreshold?: number;
  minHoldMs?: number;
}): ActiveSpeakerState {
  const onTh = params.onThreshold ?? SPEAKER_ON_THRESHOLD;
  const offTh = params.offThreshold ?? SPEAKER_OFF_THRESHOLD;
  const minHold = params.minHoldMs ?? SPEAKER_MIN_HOLD_MS;
  const { prev, nowMs } = params;

  const currentId =
    prev.activeSpeakerPeerId &&
    params.presentPeerIds.has(prev.activeSpeakerPeerId) &&
    !params.mutedPeerIds.has(prev.activeSpeakerPeerId)
      ? prev.activeSpeakerPeerId
      : null;

  const currentLevel = currentId ? (params.levelsByPeerId[currentId] ?? 0) : 0;

  let loudestId: string | null = null;
  let loudestLevel = 0;
  for (const [peerId, level] of Object.entries(params.levelsByPeerId)) {
    if (!params.presentPeerIds.has(peerId) || params.mutedPeerIds.has(peerId)) continue;
    if (level > loudestLevel) {
      loudestLevel = level;
      loudestId = peerId;
    }
  }

  if (currentId && currentLevel >= offTh) {
    return {
      activeSpeakerPeerId: currentId,
      sinceMs: prev.sinceMs || nowMs,
      lastAboveThresholdMs: nowMs,
    };
  }

  if (currentId && nowMs - prev.sinceMs < minHold) {
    return {
      activeSpeakerPeerId: currentId,
      sinceMs: prev.sinceMs,
      lastAboveThresholdMs: prev.lastAboveThresholdMs,
    };
  }

  if (loudestId && loudestLevel >= onTh) {
    return {
      activeSpeakerPeerId: loudestId,
      sinceMs: loudestId === currentId ? prev.sinceMs : nowMs,
      lastAboveThresholdMs: nowMs,
    };
  }

  if (currentId && nowMs - prev.lastAboveThresholdMs < minHold) {
    return {
      activeSpeakerPeerId: currentId,
      sinceMs: prev.sinceMs,
      lastAboveThresholdMs: prev.lastAboveThresholdMs,
    };
  }

  return {
    activeSpeakerPeerId: null,
    sinceMs: 0,
    lastAboveThresholdMs: 0,
  };
}

export interface StageResolutionInput {
  pinnedPeerId: string | null;
  presenterMode: boolean;
  autoSpeakerSpotlight: boolean;
  activeSpeakerPeerId: string | null;
  hasScreenShare: boolean;
  screenPresenterPeerId: string | null;
  whiteboardOpen: boolean;
  presentPeerIds: Set<string>;
}

export interface StageResolution {
  effectiveMode: MeetingLayoutMode;
  effectivePinnedPeerId: string | null;
  featuredPeerId: string | null;
  showPrimaryStage: boolean;
}

export function resolveMeetingStage(input: StageResolutionInput): StageResolution {
  const effectivePinnedPeerId =
    input.pinnedPeerId && input.presentPeerIds.has(input.pinnedPeerId)
      ? input.pinnedPeerId
      : null;

  if (effectivePinnedPeerId) {
    return {
      effectiveMode:
        input.presenterMode && (input.hasScreenShare || input.whiteboardOpen)
          ? "presenter"
          : "spotlight",
      effectivePinnedPeerId,
      featuredPeerId: effectivePinnedPeerId,
      showPrimaryStage: true,
    };
  }

  if (input.presenterMode && (input.hasScreenShare || input.whiteboardOpen)) {
    const presenterId =
      input.screenPresenterPeerId && input.presentPeerIds.has(input.screenPresenterPeerId)
        ? input.screenPresenterPeerId
        : input.activeSpeakerPeerId && input.presentPeerIds.has(input.activeSpeakerPeerId)
          ? input.activeSpeakerPeerId
          : null;
    return {
      effectiveMode: "presenter",
      effectivePinnedPeerId: null,
      featuredPeerId: presenterId,
      showPrimaryStage: true,
    };
  }

  if (
    input.autoSpeakerSpotlight &&
    input.activeSpeakerPeerId &&
    input.presentPeerIds.has(input.activeSpeakerPeerId)
  ) {
    return {
      effectiveMode: "spotlight",
      effectivePinnedPeerId: null,
      featuredPeerId: input.activeSpeakerPeerId,
      showPrimaryStage: true,
    };
  }

  return {
    effectiveMode: "grid",
    effectivePinnedPeerId: null,
    featuredPeerId: null,
    showPrimaryStage: input.hasScreenShare || input.whiteboardOpen,
  };
}
