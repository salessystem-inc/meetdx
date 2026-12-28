import {
  canPeerAcceptSnapshotEnvelope,
  canPeerMutateShapeDeletion,
  verifyManagerOpInSnapshot,
  type CollabAuthzContext,
  type OriginVerificationCallbacks,
} from "./authz";
import {
  buildCanonicalCollabProofPayload,
  buildCanonicalManagerReceiptKey,
  computeShapeContentDigest,
  signCollabProof,
  verifyCollabProof,
  verifySignedAuthorityReceipt,
  type CertifiedManagerReceipt,
  type CertifiedPeerKey,
  type CollabKeyPair,
} from "./proof";
import {
  clamp01,
  comparePageNavRegister,
  compareShapeVersions,
  compareWatermarks,
  isShapeSuperseded,
  isValidColor,
  makeDeterministicRecoveryPage,
  projectEffectivePageId,
  reconcilePagesProtected,
  reconcileShapesConvergent,
  sanitizeLabel,
  sanitizeManagerReceipt,
  sanitizePageMetaStrict,
  sanitizeShape,
  sortPagesCanonical,
  validateAndStageSnapshot,
  type PageNavRegister,
  type ShapeVersionTuple,
  type StagedBoardState,
} from "./state";
import {
  computeSpillShapeIdsDigest,
  decodeAndVerifySpillSegment,
  encodeSpillSegmentEnvelope,
  type DetachedSpillSegmentRef,
} from "./collabSessionHelpers";
import {
  CollabTransferManager,
  decodeSnapshotWire,
  encodeSnapshotCompact,
  isRetryableSyncRejectionReason,
  splitStringByUtf8Bytes,
  utf8ByteLength,
} from "./transfer";
import {
  BOARD_EXPORT_FORMAT,
  BOARD_EXPORT_VERSION,
  COLLAB_CAPABILITY_VERSION,
  COLLAB_PROTOCOL_VERSION,
  MAX_BOARD_IMPORT_BYTES,
  MAX_OPS_PER_BOARD,
  MAX_OVERFLOW_ARCHIVE_SHAPES,
  MAX_ORIGIN_PROOF_CHARS,
  MAX_PAGES_PER_WHITEBOARD,
  MAX_SNAPSHOT_CHUNKS,
  MAX_SNAPSHOT_CHUNK_BYTES,
  MAX_SNAPSHOT_TRANSFER_BYTES,
  SNAPSHOT_TRANSFER_TIMEOUT_MS,
  type BoardShapeItem,
  type ClearWatermark,
  type CollabBoardSnapshot,
  type CollabFeatureFlag,
  type CollabWireMessage,
  type ContentRect,
  type LaserPointerState,
  type NormalizedPoint,
  type PageDeletionTombstone,
  type ShapeTool,
  type SnapshotWireEncoding,
  type WhiteboardPageMeta,
} from "./types";

export { compareWatermarks, splitStringByUtf8Bytes, utf8ByteLength };

const LASER_TTL_MS = 1600;
const LASER_THROTTLE_MS = 32;
const MAX_OPS_PER_PEER_PER_SEC = 120;
const MAX_SNAPSHOT_CHUNKS_PER_PEER_PER_SEC = 240;
const INLINE_SNAPSHOT_MAX_BYTES = 20 * 1024;
const MAX_DEFERRED_SNAPSHOTS = 8;
const MAX_CONCURRENT_LEGACY_FALLBACK_TRANSFERS = 12;
let nextCollabEngineInstanceSeq = 0;
const SUPPORTED_ENCODINGS: SnapshotWireEncoding[] = ["json", "compact_v1"];
const SUPPORTED_FEATURES: CollabFeatureFlag[] = ["shape_add_batch_v1"];

export const COLLAB_COLOR_PRESETS = [
  "#ef4444",
  "#2563eb",
  "#16a34a",
  "#f59e0b",
  "#9333ea",
  "#111827",
  "#ffffff",
] as const;

export const COLLAB_WIDTH_PRESETS = [
  { labelKey: "thin", value: 0.004 },
  { labelKey: "medium", value: 0.008 },
  { labelKey: "thick", value: 0.015 },
] as const;

export function computeContainedContentRect(
  containerWidth: number,
  containerHeight: number,
  contentWidth: number,
  contentHeight: number
): ContentRect {
  if (containerWidth <= 0 || containerHeight <= 0) {
    return { x: 0, y: 0, width: 0, height: 0 };
  }
  if (contentWidth <= 0 || contentHeight <= 0) {
    return { x: 0, y: 0, width: containerWidth, height: containerHeight };
  }
  const containerAspect = containerWidth / containerHeight;
  const contentAspect = contentWidth / contentHeight;
  if (contentAspect > containerAspect) {
    const h = containerWidth / contentAspect;
    return { x: 0, y: (containerHeight - h) / 2, width: containerWidth, height: h };
  }
  const w = containerHeight * contentAspect;
  return { x: (containerWidth - w) / 2, y: 0, width: w, height: containerHeight };
}

export function clientPointToNormalized(
  localX: number,
  localY: number,
  contentRect: ContentRect
): NormalizedPoint | null {
  if (contentRect.width <= 0 || contentRect.height <= 0) return null;
  const nx = (localX - contentRect.x) / contentRect.width;
  const ny = (localY - contentRect.y) / contentRect.height;
  if (!Number.isFinite(nx) || !Number.isFinite(ny)) return null;
  return {
    x: Math.min(1, Math.max(0, nx)),
    y: Math.min(1, Math.max(0, ny)),
  };
}

export function normalizedToCanvasPoint(
  pt: NormalizedPoint,
  contentRect: ContentRect
): { x: number; y: number } {
  return {
    x: contentRect.x + pt.x * contentRect.width,
    y: contentRect.y + pt.y * contentRect.height,
  };
}

export function renderBoardToCanvas(
  ctx: CanvasRenderingContext2D,
  contentRect: ContentRect,
  shapes: BoardShapeItem[],
  lasers: LaserPointerState[],
  options?: {
    pageId?: string;
    backgroundFill?: string | null;
    nowMs?: number;
  }
): void {
  const nowMs = options?.nowMs ?? Date.now();
  if (options?.backgroundFill) {
    ctx.save();
    ctx.fillStyle = options.backgroundFill;
    ctx.fillRect(contentRect.x, contentRect.y, contentRect.width, contentRect.height);
    ctx.restore();
  }

  const minDim = Math.max(1, Math.min(contentRect.width, contentRect.height));
  const targetPage = options?.pageId;

  for (const sh of shapes) {
    if (sh.deleted) continue;
    if (targetPage && sh.pageId !== targetPage) continue;
    if (sh.points.length === 0) continue;

    ctx.save();
    ctx.globalAlpha = sh.tool === "highlighter" ? Math.min(0.45, sh.opacity) : sh.opacity;
    ctx.strokeStyle = sh.color;
    ctx.fillStyle = sh.color;
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    const strokePx = Math.max(1.5, sh.width * minDim * (sh.tool === "highlighter" ? 2.8 : 1));
    ctx.lineWidth = strokePx;

    const p0 = normalizedToCanvasPoint(sh.points[0], contentRect);
    const pLast = normalizedToCanvasPoint(sh.points[sh.points.length - 1], contentRect);

    if (sh.tool === "pen" || sh.tool === "highlighter") {
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      if (sh.points.length === 1) {
        ctx.lineTo(p0.x + 0.1, p0.y + 0.1);
      } else {
        for (let i = 1; i < sh.points.length; i += 1) {
          const pi = normalizedToCanvasPoint(sh.points[i], contentRect);
          ctx.lineTo(pi.x, pi.y);
        }
      }
      ctx.stroke();
    } else if (sh.tool === "line" || sh.tool === "arrow") {
      ctx.beginPath();
      ctx.moveTo(p0.x, p0.y);
      ctx.lineTo(pLast.x, pLast.y);
      ctx.stroke();
      if (sh.tool === "arrow") {
        const angle = Math.atan2(pLast.y - p0.y, pLast.x - p0.x);
        const headLen = Math.max(10, strokePx * 3.5);
        ctx.beginPath();
        ctx.moveTo(pLast.x, pLast.y);
        ctx.lineTo(
          pLast.x - headLen * Math.cos(angle - Math.PI / 6),
          pLast.y - headLen * Math.sin(angle - Math.PI / 6)
        );
        ctx.moveTo(pLast.x, pLast.y);
        ctx.lineTo(
          pLast.x - headLen * Math.cos(angle + Math.PI / 6),
          pLast.y - headLen * Math.sin(angle + Math.PI / 6)
        );
        ctx.stroke();
      }
    } else if (sh.tool === "rect") {
      ctx.strokeRect(
        Math.min(p0.x, pLast.x),
        Math.min(p0.y, pLast.y),
        Math.abs(pLast.x - p0.x),
        Math.abs(pLast.y - p0.y)
      );
    } else if (sh.tool === "ellipse") {
      const cx = (p0.x + pLast.x) / 2;
      const cy = (p0.y + pLast.y) / 2;
      const rx = Math.abs(pLast.x - p0.x) / 2;
      const ry = Math.abs(pLast.y - p0.y) / 2;
      if (rx > 0.5 && ry > 0.5) {
        ctx.beginPath();
        ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
        ctx.stroke();
      }
    } else if (sh.tool === "text" && sh.text) {
      const fontSize = Math.max(12, Math.round(strokePx * 4.2));
      ctx.font = `600 ${fontSize}px system-ui, -apple-system, sans-serif`;
      ctx.textBaseline = "top";
      ctx.fillText(sh.text, p0.x, p0.y);
    }
    ctx.restore();
  }

  for (const lz of lasers) {
    if (targetPage && lz.pageId !== targetPage) continue;
    const age = nowMs - lz.updatedAtMs;
    if (age > LASER_TTL_MS || age < 0) continue;
    const fade = Math.max(0.15, 1 - age / LASER_TTL_MS);
    const pos = normalizedToCanvasPoint({ x: lz.x, y: lz.y }, contentRect);

    ctx.save();
    ctx.globalAlpha = fade;
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, 10, 0, Math.PI * 2);
    ctx.fillStyle = lz.color;
    ctx.fill();
    ctx.beginPath();
    ctx.arc(pos.x, pos.y, 4, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();

    if (lz.displayName) {
      ctx.font = "600 11px system-ui, -apple-system, sans-serif";
      const label = lz.displayName.slice(0, 18);
      const metrics = ctx.measureText(label);
      const padX = 6;
      const boxW = metrics.width + padX * 2;
      const boxH = 18;
      ctx.fillStyle = "rgba(15, 23, 42, 0.85)";
      ctx.fillRect(pos.x + 12, pos.y - 9, boxW, boxH);
      ctx.fillStyle = "#ffffff";
      ctx.textBaseline = "middle";
      ctx.fillText(label, pos.x + 12 + padX, pos.y);
    }
    ctx.restore();
  }
}

interface DeferredSnapshotEntry {
  fromPeerId: string;
  rawSnap: unknown;
  isBoardReplace: boolean;
  inReplyToRequestId?: string;
  /** S26-C2 (v0.7.27): Original chunked transferId so late replay completion can emit snapshot_ack(complete=true) */
  transferId?: string;
  missingPeerIds: string[];
  missingReceiptIds: string[];
  requestedPeerIds: Set<string>;
  requestedReceiptIds: Set<string>;
  receivedAtMs: number;
}

interface DeferredLiveOpEntry {
  opId: string;
  fromPeerId: string;
  rawJson: string;
  missingPeerIds: string[];
  missingReceiptIds: string[];
  requestedPeerIds: Set<string>;
  requestedReceiptIds: Set<string>;
  receivedAtMs: number;
}

interface OutboundRestoreBatch {
  batchId: string;
  pageId: string;
  boardEpoch: number;
  boardClearId: string;
  pageClearEpoch: number;
  pageClearId: string;
  chunks: BoardShapeItem[][];
  /** M22-03 (v0.7.23): Per-recipient completion tracking across all connected peers */
  expectedPeers: Set<string>;
  ackedPeers: Set<string>;
  failedPeers: Map<string, string>;
  /** M22-07 (v0.7.23): Legacy peers synced via fallback snapshot transfer */
  legacyFallbackPeers: Set<string>;
  /** S24-C1 (v0.7.25): Exact fallback snapshot logicalSessionId bound per legacy peer */
  legacyFallbackSessionByPeer: Map<string, string>;
  /** M27-01 (v0.7.28): Currently live outbound transferId per active legacy peer (for exact slot & timeout tracking) */
  legacyFallbackTransferIdByPeer: Map<string, string>;
  /** M26-02 (v0.7.27): Queued legacy peers awaiting a free active transfer slot (<=12 concurrent) */
  queuedLegacyPeers: string[];
  fallbackSnapshot?: CollabBoardSnapshot;
  /** S27-C2 & M28-03 (v0.7.29): Transient retry schedule; attempt & byte budgets unified in CollabTransferManager */
  deferredLegacyRetryAtByPeer: Map<string, number>;
  status: "pending" | "failed";
  errorNotified: boolean;
  createdAtMs: number;
  lastSentAtMs: number;
  retries: number;
}

interface IncomingRestoreBatch {
  batchId: string;
  fromPeerId: string;
  totalBatches: number;
  receivedIndices: Set<number>;
  archivedOverflowCount: number;
  unhandledShapeCount: number;
  lastActivityAtMs: number;
}

export interface OverflowStorageAdapter {
  /** M22-01 (v0.7.23): Returns `false` (or throws) when storage fails so engine retains inline backup */
  writeSegment: (key: string, payload: string) => boolean | void;
  readSegment: (key: string) => string | null;
  deleteSegment: (key: string) => void;
}

export type SpillSegmentDescriptor = DetachedSpillSegmentRef;

export interface OverflowExportPackage {
  json: string;
  shapeCount: number;
  expectedCount: number;
  missingCount: number;
  complete: boolean;
  exceedsImportLimit: boolean;
  /** M27-02 (v0.7.28): Unreadable external spill segment descriptors retained for detached UI retry */
  unreadableSpillSegments: SpillSegmentDescriptor[];
}

/** M24-01 (v0.7.25): Lightweight recovery state summary for UI without serializing full JSON */
export interface OverflowRecoveryStatus {
  archivedCount: number;
  pendingRestoreCount: number;
  failedRestoreCount: number;
  recoverableCount: number;
  hasUnsavedOverflow: boolean;
  canRestore: boolean;
  hasPendingOrFailed: boolean;
}

/** M24-02 (v0.7.25): Explicitly separates local restoration outcome from remote sync delivery status */
export interface RestoreOverflowResult {
  ok: boolean;
  restoredCount: number;
  pageId?: string;
  batchId?: string;
  syncStatus?: "synced" | "dispatched_unconfirmed" | "pending" | "partial_failed" | "failed";
  dispatchedUnconfirmedPeers?: string[];
  failedPeers?: Array<{ peerId: string; reason: string }>;
  legacyUpgradeRequired?: boolean;
  error?: string;
}

export interface CollabBoardEngineOptions {
  roomId: string;
  targetId: string;
  localPeerId: string;
  localDisplayName: string;
  canPeerAnnotate: (peerId: string) => boolean;
  canPeerClearAll: (peerId: string) => boolean;
  localKeyPair?: CollabKeyPair;
  initialCertifiedKeys?: CertifiedPeerKey[];
  initialCertifiedReceipts?: CertifiedManagerReceipt[];
  /** Optional trusted room authority public key for verifying offline-signed manager receipts */
  authorityPublicKeyHex?: string;
  /** Optional synchronous authority receipt issuer (for tests / offline authority) */
  issueManagerReceipt?: (params: {
    action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
    epoch: number;
    detail: string;
  }) => CertifiedManagerReceipt | undefined;
  /** P1-02 (v0.7.19): Server-first async manager authorization BEFORE mutating local board state */
  authorizeManagerOpAsync?: (params: {
    targetId: string;
    action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
    epoch: number;
    detail: string;
  }) => Promise<CertifiedManagerReceipt>;
  /** P1-02 (v0.7.19): Require verified receipt even for direct manager ops on receivers */
  requireReceiptForDirectOps?: boolean;
  /** P2-02 (v0.7.19): Triggered when a valid signed op/snapshot is deferred awaiting server keys/receipts */
  onMissingCredentialsNeeded?: (params: { peerIds: string[]; receiptIds: string[] }) => void;
  onBroadcast: (wireJson: string, targetPeerId?: string) => boolean | void;
  onChange?: () => void;
  onSyncCompleted?: () => void;
  onCompatibilityWarning?: (peerId: string, reason: string) => void;
  onBoardLimitReached?: (kind: "shapes" | "pages") => void;
  onShapesArchived?: (archivedCount: number) => void;
  /** M20-05 (v0.7.21): Optional persistent storage adapter for spilled overflow segments */
  overflowStorage?: OverflowStorageAdapter;
  onSyncError?: (peerId: string, reason: string, retryable: boolean) => void;
  now?: () => number;
  randomToken?: () => string;
}

/**
 * Collaboration Board Engine (v0.7.17 Collaboration Authorization).
 * Separates peer identity (`room_collab_keys`) from time- and target-scoped manager
 * authorization (`room_collab_receipts`), enforces signature/receipt verification even on
 * initial sync (P1-02), cryptographically proves new shape authorship (P2-01), converges
 * symmetrically at 2,000 shapes with overflow archiving (P2-02), and caps logical NACK retries (P2-03).
 */
export class CollabBoardEngine {
  private readonly engineInstanceId: string;
  private readonly roomId: string;
  private readonly targetId: string;
  private readonly localPeerId: string;
  private readonly localDisplayName: string;
  private readonly canPeerAnnotateFn: (peerId: string) => boolean;
  private readonly canPeerClearAllFn: (peerId: string) => boolean;
  private readonly localKeyPair?: CollabKeyPair;
  private readonly authorityPublicKeyHex?: string;
  private readonly issueManagerReceiptFn?: CollabBoardEngineOptions["issueManagerReceipt"];
  private readonly authorizeManagerOpAsyncFn?: CollabBoardEngineOptions["authorizeManagerOpAsync"];
  private readonly requireReceiptForDirectOps: boolean;
  private readonly onMissingCredentialsNeededFn?: CollabBoardEngineOptions["onMissingCredentialsNeeded"];
  private readonly onBroadcastFn: (wireJson: string, targetPeerId?: string) => boolean | void;
  private readonly onChangeFn?: () => void;
  private readonly onSyncCompletedFn?: () => void;
  private readonly onCompatibilityWarningFn?: (peerId: string, reason: string) => void;
  private readonly onBoardLimitReachedFn?: (kind: "shapes" | "pages") => void;
  private readonly onShapesArchivedFn?: (archivedCount: number) => void;
  private readonly overflowStorage?: OverflowStorageAdapter;
  private readonly onSyncErrorFn?: (peerId: string, reason: string, retryable: boolean) => void;
  private readonly nowFn: () => number;
  private readonly randomTokenFn: () => string;

  private readonly transfer = new CollabTransferManager();
  /** Pure identity registry: peerId -> compressed secp256k1 publicKeyHex (NO sticky manager flag!) */
  private certifiedKeysByPeer = new Map<string, string>();
  /** Server-certified manager op receipts keyed by canonical tuple */
  private certifiedManagerReceipts = new Map<string, CertifiedManagerReceipt>();
  /** Deferred snapshots awaiting key/receipt sync (P1-02 & P2-02) */
  private deferredSnapshots: DeferredSnapshotEntry[] = [];
  /** Deferred live manager ops awaiting server receipt verification (P1-02 & P2-02) */
  private deferredLiveOps: DeferredLiveOpEntry[] = [];
  /** M20-05 (v0.7.21): Hot overflow cache (<=2000 live objects) + compact persisted spillover segments (0 silent data loss) */
  private overflowArchiveById = new Map<string, BoardShapeItem>();
  private overflowSpillSegments: Array<DetachedSpillSegmentRef & { inlineCompact?: string }> = [];
  private overflowSpillSeq = 0;
  private unsavedOverflow = false;
  private outboundRestoreBatches = new Map<string, OutboundRestoreBatch>();
  private incomingRestoreBatches = new Map<string, IncomingRestoreBatch>();
  private knownRemotePeers = new Set<string>();
  private managerOpInFlight = false;

  private localIssuedShapeIds = new Set<string>();
  private localIssuedShapeRevs = new Map<string, number>();
  private localIssuedClearIds = new Set<string>();
  private localIssuedPageDeleteIds = new Set<string>();

  private state: StagedBoardState = {
    clearWatermark: { epoch: 1, clearId: "" },
    pageClearWatermarks: new Map(),
    deletedPages: new Map(),
    confirmedPageIds: new Set(["page-1"]),
    pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
    activePageId: "page-1",
    sharedActivePageId: "page-1",
    sharedActivePageTargetId: "page-1",
    sharedActivePageRev: 0,
    sharedActivePageClock: "",
    shapesById: new Map(),
    shapeOrder: [],
    clearUndoRedo: false,
  };

  private seq = 0;
  private followSharedPage = true;
  private hasReceivedInitialSync = false;
  private seenOpIds = new Set<string>();
  private seenOpIdOrder: string[] = [];
  private undoStack: Array<{ shapeId: string; prevDeleted: boolean; nextDeleted: boolean }> = [];
  private redoStack: Array<{ shapeId: string; prevDeleted: boolean; nextDeleted: boolean }> = [];
  private lasersByPeer = new Map<string, LaserPointerState>();
  private lastLaserSentAtMs = 0;
  private peerRateWindow = new Map<string, { windowStartMs: number; count: number }>();
  private peerChunkRateWindow = new Map<string, { windowStartMs: number; count: number }>();

  constructor(options: CollabBoardEngineOptions) {
    this.roomId = options.roomId;
    this.targetId = options.targetId;
    this.localPeerId = options.localPeerId;
    this.localDisplayName = options.localDisplayName;
    this.canPeerAnnotateFn = options.canPeerAnnotate;
    this.canPeerClearAllFn = options.canPeerClearAll;
    this.localKeyPair = options.localKeyPair;
    this.authorityPublicKeyHex = options.authorityPublicKeyHex?.toLowerCase();
    this.issueManagerReceiptFn = options.issueManagerReceipt;
    this.authorizeManagerOpAsyncFn = options.authorizeManagerOpAsync;
    this.requireReceiptForDirectOps = Boolean(options.requireReceiptForDirectOps);
    this.onMissingCredentialsNeededFn = options.onMissingCredentialsNeeded;
    this.onBroadcastFn = options.onBroadcast;
    this.onChangeFn = options.onChange;
    this.onSyncCompletedFn = options.onSyncCompleted;
    this.onCompatibilityWarningFn = options.onCompatibilityWarning;
    this.onBoardLimitReachedFn = options.onBoardLimitReached;
    this.onShapesArchivedFn = options.onShapesArchived;
    this.overflowStorage = options.overflowStorage;
    this.onSyncErrorFn = options.onSyncError;
    this.nowFn = options.now ?? (() => Date.now());
    this.randomTokenFn = options.randomToken ?? (() => Math.random().toString(36).slice(2, 6));
    this.engineInstanceId = `eng_${++nextCollabEngineInstanceSeq}_${this.nowFn().toString(36)}_${this.randomTokenFn()}`;

    if (options.initialCertifiedKeys) {
      this.syncCertifiedPeerKeys(options.initialCertifiedKeys);
    }
    if (options.initialCertifiedReceipts) {
      this.syncCertifiedManagerReceipts(options.initialCertifiedReceipts);
    }
    if (this.localKeyPair) {
      this.registerCertifiedPeerKey({
        peerId: this.localPeerId,
        publicKeyHex: this.localKeyPair.publicKeyHex,
      });
    }
  }

  public get boardTargetId(): string { return this.targetId; }
  public get currentClearEpoch(): number { return this.state.clearWatermark.epoch; }
  public get currentClearId(): string { return this.state.clearWatermark.clearId; }
  public get currentPages(): WhiteboardPageMeta[] { return [...this.state.pages]; }
  public get currentActivePageId(): string { return this.state.activePageId; }
  public get currentSharedActivePageId(): string { return this.state.sharedActivePageId; }
  public get currentSharedActivePageRev(): number { return this.state.sharedActivePageRev; }
  public get currentSharedActivePageClock(): string { return this.state.sharedActivePageClock; }
  public get deletedPageIds(): string[] { return Array.from(this.state.deletedPages.keys()).sort(); }
  public get isFollowingSharedPage(): boolean { return this.followSharedPage; }
  public get isSynced(): boolean { return this.hasReceivedInitialSync; }
  public get isAtShapeLimit(): boolean { return this.state.shapeOrder.length >= MAX_OPS_PER_BOARD; }
  public get isAtPageLimit(): boolean { return this.state.pages.length >= MAX_PAGES_PER_WHITEBOARD; }
  public get pendingResyncCount(): number { return this.transfer.getPendingResyncCount(); }
  public get deferredSnapshotCount(): number { return this.deferredSnapshots.length; }
  public get deferredLiveOpCount(): number { return this.deferredLiveOps.length; }
  public get hotOverflowCacheCount(): number { return this.overflowArchiveById.size; }
  public get spilledOverflowCount(): number { return this.overflowSpillSegments.reduce((acc, seg) => acc + seg.count, 0); }
  public get pendingRestoreBatchCount(): number {
    let count = 0;
    for (const b of this.outboundRestoreBatches.values()) {
      if (b.status === "pending") count += 1;
    }
    return count;
  }
  public get failedRestoreBatchCount(): number {
    let count = 0;
    for (const b of this.outboundRestoreBatches.values()) {
      if (b.status === "failed") count += 1;
    }
    return count;
  }
  public get queuedLegacyFallbackCount(): number {
    let count = 0;
    for (const b of this.outboundRestoreBatches.values()) {
      if (b.status === "pending") {
        count += b.queuedLegacyPeers.length;
      }
    }
    return count;
  }
  public get hasUnsavedOverflow(): boolean {
    return (
      (this.unsavedOverflow && (this.overflowArchiveById.size > 0 || this.overflowSpillSegments.length > 0)) ||
      this.outboundRestoreBatches.size > 0
    );
  }

  public registerRemotePeer(peerId: string): void {
    if (peerId && peerId !== this.localPeerId) {
      this.knownRemotePeers.add(peerId);
    }
  }
  public get isManagerOpPending(): boolean { return this.managerOpInFlight; }
  public get canUndo(): boolean { return this.undoStack.length > 0; }
  public get canRedo(): boolean { return this.redoStack.length > 0; }

  /**
   * M20-05 (v0.7.21): Bounded hot overflow cache (<=2,000 live objects in RAM) with
   * lossless spillover to compact serialized/persisted segments — NEVER silently deletes unsaved drawings!
   */
  private spillExcessHotOverflow(): void {
    if (this.overflowArchiveById.size <= MAX_OVERFLOW_ARCHIVE_SHAPES) return;
    const excessCount = this.overflowArchiveById.size - MAX_OVERFLOW_ARCHIVE_SHAPES;
    const toSpill: BoardShapeItem[] = [];
    for (const [id, sh] of this.overflowArchiveById.entries()) {
      toSpill.push(sh);
      this.overflowArchiveById.delete(id);
      if (toSpill.length >= excessCount) break;
    }
    if (toSpill.length === 0) return;

    // Only discard excess when user already explicitly exported/saved everything
    if (!this.unsavedOverflow) {
      return;
    }

    const compactPayload = encodeSnapshotCompact({
      version: BOARD_EXPORT_VERSION,
      format: BOARD_EXPORT_FORMAT,
      targetId: this.targetId,
      clearEpoch: this.state.clearWatermark.epoch,
      pages: this.state.pages.map((p) => ({ ...p })),
      activePageId: this.state.sharedActivePageId,
      shapes: toSpill,
    });
    // M28-01 (v0.7.29): Per-engine-generation unique spill key + ownership envelope + shape-IDs digest!
    const seqNum = ++this.overflowSpillSeq;
    const segmentId = `${this.engineInstanceId}:${seqNum}`;
    const segKey = `meetdx_ovf_${this.roomId}_${this.targetId}_${this.engineInstanceId}_${seqNum}`;
    const shapeIdsDigest = computeSpillShapeIdsDigest(toSpill.map((s) => s.id));
    const envelopePayload = encodeSpillSegmentEnvelope({
      ownerId: this.engineInstanceId,
      segmentId,
      roomId: this.roomId,
      targetId: this.targetId,
      count: toSpill.length,
      shapeIdsDigest,
      compactPayload,
    });
    let persistedExternally = false;
    if (this.overflowStorage) {
      try {
        const writeRes = this.overflowStorage.writeSegment(segKey, envelopePayload);
        // M22-01 (v0.7.23): Treat `false`, thrown error, OR failed read-back verification as write failure!
        if (writeRes !== false) {
          const readBack = this.overflowStorage.readSegment(segKey);
          persistedExternally = readBack === envelopePayload;
        }
      } catch {
        persistedExternally = false;
      }
    }
    this.overflowSpillSegments.push({
      key: segKey,
      count: toSpill.length,
      ownerId: this.engineInstanceId,
      segmentId,
      roomId: this.roomId,
      targetId: this.targetId,
      shapeIdsDigest,
      ...(persistedExternally ? {} : { inlineCompact: envelopePayload }),
    });
  }

  private readSpilledSegmentShapes(
    seg: DetachedSpillSegmentRef & { inlineCompact?: string }
  ): { ok: boolean; shapes: BoardShapeItem[] } {
    let raw: string | null = seg.inlineCompact ?? null;
    if (raw === null && this.overflowStorage) {
      try {
        raw = this.overflowStorage.readSegment(seg.key);
      } catch {
        raw = null;
      }
    }
    const verified = decodeAndVerifySpillSegment({
      raw,
      expected: seg,
      fallbackAuthorPeerId: this.localPeerId,
    });
    return { ok: verified.ok, shapes: verified.shapes };
  }

  private hydrateSpillSegmentsIntoHotCache(): void {
    while (this.overflowSpillSegments.length > 0 && this.overflowArchiveById.size < MAX_OVERFLOW_ARCHIVE_SHAPES) {
      const seg = this.overflowSpillSegments.pop()!;
      const res = this.readSpilledSegmentShapes(seg);
      if (!res.ok) {
        // Keep unreadable segment record intact rather than silently deleting it
        this.overflowSpillSegments.push(seg);
        break;
      }
      this.overflowStorage?.deleteSegment(seg.key);
      for (const sh of res.shapes) {
        if (!this.overflowArchiveById.has(sh.id)) {
          this.overflowArchiveById.set(sh.id, sh);
        }
      }
      if (this.overflowArchiveById.size > MAX_OVERFLOW_ARCHIVE_SHAPES) {
        this.spillExcessHotOverflow();
        break;
      }
    }
  }

  private archiveOverflowShapes(shapes: BoardShapeItem[]): void {
    if (shapes.length === 0) return;
    this.unsavedOverflow = true;
    for (const ov of shapes) {
      this.overflowArchiveById.set(ov.id, { ...ov, points: ov.points.map((p) => ({ ...p })) });
    }
    this.spillExcessHotOverflow();
    this.onShapesArchivedFn?.(shapes.length);
  }

  public getTotalOverflowCount(): number {
    return this.overflowArchiveById.size + this.spilledOverflowCount;
  }

  /** M24-01 (v0.7.25): O(batches) recovery status covering un-restored overflow AND pending/failed restore batches */
  public getOverflowRecoveryStatus(): OverflowRecoveryStatus {
    const archivedCount = this.getTotalOverflowCount();
    let pendingRestoreCount = 0;
    let failedRestoreCount = 0;
    for (const batch of this.outboundRestoreBatches.values()) {
      let count = 0;
      for (const chunk of batch.chunks) {
        count += chunk.length;
      }
      if (batch.status === "failed") {
        failedRestoreCount += count;
      } else {
        pendingRestoreCount += count;
      }
    }
    const recoverableCount = archivedCount + pendingRestoreCount + failedRestoreCount;
    return {
      archivedCount,
      pendingRestoreCount,
      failedRestoreCount,
      recoverableCount,
      hasUnsavedOverflow: this.hasUnsavedOverflow,
      canRestore: archivedCount > 0,
      hasPendingOrFailed: pendingRestoreCount > 0 || failedRestoreCount > 0,
    };
  }

  public getOverflowShapes(): BoardShapeItem[] {
    const byId = new Map<string, BoardShapeItem>();
    for (const seg of this.overflowSpillSegments) {
      for (const sh of this.readSpilledSegmentShapes(seg).shapes) {
        byId.set(sh.id, sh);
      }
    }
    for (const [id, sh] of this.overflowArchiveById.entries()) {
      byId.set(id, sh);
    }
    return Array.from(byId.values());
  }

  public markOverflowExported(): void {
    this.unsavedOverflow = false;
    // Clear failed restore batches once explicitly saved by the user; keep still-pending batches retrying
    for (const [bid, batch] of Array.from(this.outboundRestoreBatches.entries())) {
      if (batch.status === "failed") {
        this.outboundRestoreBatches.delete(bid);
      }
    }
    this.onChangeFn?.();
  }

  /**
   * S26-P3-01 (v0.7.27): Releases all external `meetdx_ovf_*` spill segments owned by this engine
   * after confirmed handoff to detached recovery storage or explicit discard.
   */
  public disposeOverflowStorage(): number {
    let deletedCount = 0;
    for (const seg of this.overflowSpillSegments) {
      try {
        this.overflowStorage?.deleteSegment(seg.key);
        deletedCount += 1;
      } catch {
        // ignore storage errors during disposal
      }
    }
    this.overflowSpillSegments = [];
    this.overflowArchiveById.clear();
    this.outboundRestoreBatches.clear();
    this.unsavedOverflow = false;
    return deletedCount;
  }

  /**
   * M22-01 & M22-04 (v0.7.23): Builds the complete recovery JSON package combining:
   *  1. All spilled overflow segments (verifying readability!),
   *  2. All hot overflow cache shapes, AND
   *  3. All unacknowledged or failed restored shapes (ALWAYS merged, even when archive > 0!).
   * Reports `complete: false` and `missingCount > 0` if any external segment was unreadable.
   */
  public exportOverflowPackage(): OverflowExportPackage {
    const byId = new Map<string, BoardShapeItem>();
    let missingCount = 0;
    const unreadableSpillSegments: SpillSegmentDescriptor[] = [];

    for (const seg of this.overflowSpillSegments) {
      const readRes = this.readSpilledSegmentShapes(seg);
      if (!readRes.ok) {
        missingCount += Math.max(0, seg.count - readRes.shapes.length);
        unreadableSpillSegments.push({
          key: seg.key,
          count: seg.count,
          ...(seg.ownerId ? { ownerId: seg.ownerId } : {}),
          ...(seg.segmentId ? { segmentId: seg.segmentId } : {}),
          ...(seg.roomId ? { roomId: seg.roomId } : {}),
          ...(seg.targetId ? { targetId: seg.targetId } : {}),
          ...(seg.shapeIdsDigest ? { shapeIdsDigest: seg.shapeIdsDigest } : {}),
        });
      }
      for (const sh of readRes.shapes) {
        byId.set(sh.id, sh);
      }
    }
    for (const [id, sh] of this.overflowArchiveById.entries()) {
      byId.set(id, sh);
    }
    // M22-04 (v0.7.23): ALWAYS include pending/failed restore batch shapes (never gated on shapes.length === 0!)
    for (const batch of this.outboundRestoreBatches.values()) {
      for (const chunk of batch.chunks) {
        for (const sh of chunk) {
          if (!byId.has(sh.id)) {
            byId.set(sh.id, sh);
          }
        }
      }
    }

    const shapes = Array.from(byId.values());
    const json = JSON.stringify(
      {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: this.targetId,
        clearEpoch: this.state.clearWatermark.epoch,
        pages: this.state.pages.map((p) => ({ ...p })),
        activePageId: this.state.sharedActivePageId,
        shapes,
      },
      null,
      2
    );
    return {
      json,
      shapeCount: shapes.length,
      expectedCount: shapes.length + missingCount,
      missingCount,
      complete: missingCount === 0,
      exceedsImportLimit: utf8ByteLength(json) > MAX_BOARD_IMPORT_BYTES,
      unreadableSpillSegments,
    };
  }

  public exportOverflowJsonString(): string {
    return this.exportOverflowPackage().json;
  }

  private emitRestoreBatchChunks(batch: OutboundRestoreBatch, indices?: number[], targetPeerId?: string): void {
    const sendList = indices ?? batch.chunks.map((_, idx) => idx);
    for (const idx of sendList) {
      if (idx < 0 || idx >= batch.chunks.length) continue;
      const opId = this.nextOpId();
      this.rememberOpId(opId);
      this.emitWire(
        {
          v: COLLAB_PROTOCOL_VERSION,
          roomId: this.roomId,
          targetId: this.targetId,
          boardEpoch: batch.boardEpoch,
          boardClearId: batch.boardClearId,
          pageClearEpoch: batch.pageClearEpoch,
          pageClearId: batch.pageClearId,
          opId,
          seq: this.seq,
          kind: "shape_add_batch",
          batchId: batch.batchId,
          batchIndex: idx,
          totalBatches: batch.chunks.length,
          shapes: batch.chunks[idx],
        },
        targetPeerId
      );
    }
  }

  /**
   * M20-04 (v0.7.21): Restores archived overflow shapes via reliable chunked `shape_add_batch`
   * (<=25 shapes & <=20 KiB per message, well under rate limits) with `shape_batch_ack` tracking
   * and automatic retry — never loses shapes to 120 ops/s rate limiting!
   */
  /**
   * M27-01 (v0.7.28): Counts ONLY live, unacknowledged transfers belonging to `pending` batches.
   * Failed batches and expired transfers NEVER occupy execution slots!
   */
  private countActiveLegacyFallbackTransfers(): number {
    let active = 0;
    for (const batch of this.outboundRestoreBatches.values()) {
      if (batch.status !== "pending") continue;
      for (const [pid, tid] of batch.legacyFallbackTransferIdByPeer.entries()) {
        if (batch.ackedPeers.has(pid) || batch.failedPeers.has(pid)) continue;
        if (this.transfer.getOutboundTransfer(tid)) {
          active += 1;
        }
      }
    }
    return active;
  }

  /**
   * M27-01 (v0.7.28): Settles a pending restore batch once all targeted peers have either ACKed or failed,
   * deleting it if 100% succeeded, or transitioning to `failed` (preserving recovery chunks with 0 active slots).
   */
  private settleOutboundRestoreBatch(bid: string, batch: OutboundRestoreBatch): void {
    if (batch.status !== "pending") return;
    if (batch.expectedPeers.size === 0 && batch.legacyFallbackPeers.size === 0) {
      // Handle 0-known-peers broadcast or all-peers-disconnected edge case cleanly
      if (batch.failedPeers.size > 0) {
        batch.queuedLegacyPeers = [];
        batch.deferredLegacyRetryAtByPeer.clear();
        batch.status = "failed";
      } else if (batch.ackedPeers.size > 0) {
        this.outboundRestoreBatches.delete(bid);
      }
      return;
    }

    const hasPendingExpected = Array.from(batch.expectedPeers).some(
      (pid) => !batch.ackedPeers.has(pid) && !batch.failedPeers.has(pid)
    );
    const hasPendingLegacy =
      batch.queuedLegacyPeers.length > 0 ||
      batch.deferredLegacyRetryAtByPeer.size > 0 ||
      Array.from(batch.legacyFallbackPeers).some(
        (pid) => !batch.ackedPeers.has(pid) && !batch.failedPeers.has(pid)
      );
    if (hasPendingExpected || hasPendingLegacy) return;

    if (batch.failedPeers.size === 0) {
      this.outboundRestoreBatches.delete(bid);
    } else {
      for (const tid of batch.legacyFallbackTransferIdByPeer.values()) {
        this.transfer.releaseProtectedOutboundTransfer(tid);
        this.transfer.deleteOutboundTransfer(tid);
      }
      batch.legacyFallbackTransferIdByPeer.clear();
      batch.queuedLegacyPeers = [];
      batch.deferredLegacyRetryAtByPeer.clear();
      batch.status = "failed";
    }
  }

  private dispatchLegacyFallbackForPeer(
    batch: OutboundRestoreBatch,
    legacyPid: string
  ): { legacyUpgradeRequired: boolean } {
    if (batch.status !== "pending") return { legacyUpgradeRequired: false };
    // Release any previous transfer record for this peer before creating a replacement transfer
    const prevTid = batch.legacyFallbackTransferIdByPeer.get(legacyPid);
    if (prevTid) {
      this.transfer.releaseProtectedOutboundTransfer(prevTid);
      this.transfer.deleteOutboundTransfer(prevTid);
      batch.legacyFallbackTransferIdByPeer.delete(legacyPid);
    }

    const snap = batch.fallbackSnapshot ?? this.exportSnapshot();
    const fallbackSessionId = `restore_${batch.batchId}_${legacyPid}`;
    const txRes = this.transmitSnapshot(snap, {
      targetPeerId: legacyPid,
      logicalSessionId: fallbackSessionId,
      forceChunked: true,
      protectedForRestore: true,
    });
    if (txRes.mode === "chunked" && txRes.logicalSessionId && txRes.transferId && !txRes.sendFailed) {
      batch.legacyFallbackSessionByPeer.set(legacyPid, txRes.logicalSessionId);
      batch.legacyFallbackTransferIdByPeer.set(legacyPid, txRes.transferId);
      return { legacyUpgradeRequired: false };
    }
    if (txRes.transferId) {
      this.transfer.releaseProtectedOutboundTransfer(txRes.transferId);
      this.transfer.deleteOutboundTransfer(txRes.transferId);
    }
    const reason = txRes.sendFailed
      ? "legacy_peer_snapshot_send_failed"
      : "legacy_peer_upgrade_required_for_large_board";
    batch.failedPeers.set(legacyPid, reason);
    batch.deferredLegacyRetryAtByPeer.delete(legacyPid);
    batch.errorNotified = true;
    this.settleOutboundRestoreBatch(batch.batchId, batch);
    this.onSyncErrorFn?.(legacyPid, reason, Boolean(txRes.sendFailed));
    return { legacyUpgradeRequired: !txRes.sendFailed };
  }

  /**
   * M26-02 & M27-01 (v0.7.28): Drains queued legacy fallback peers ONLY for `pending` batches
   * into active protected outbound slots (<= MAX_CONCURRENT_LEGACY_FALLBACK_TRANSFERS = 12).
   */
  private pumpQueuedLegacyFallbacks(): { legacyUpgradeRequired: boolean } {
    let anyUpgradeRequired = false;
    for (const batch of Array.from(this.outboundRestoreBatches.values())) {
      if (batch.status !== "pending") continue;
      while (
        batch.status === "pending" &&
        batch.queuedLegacyPeers.length > 0 &&
        this.countActiveLegacyFallbackTransfers() < MAX_CONCURRENT_LEGACY_FALLBACK_TRANSFERS
      ) {
        const nextPid = batch.queuedLegacyPeers.shift()!;
        if (batch.ackedPeers.has(nextPid) || batch.failedPeers.has(nextPid)) continue;
        const res = this.dispatchLegacyFallbackForPeer(batch, nextPid);
        if (res.legacyUpgradeRequired) anyUpgradeRequired = true;
      }
    }
    return { legacyUpgradeRequired: anyUpgradeRequired };
  }

  public restoreOverflowShapesToNewPage(): RestoreOverflowResult {
    if (!this.canPeerAnnotateFn(this.localPeerId)) {
      return { ok: false, restoredCount: 0, error: "Annotation permission required." };
    }
    if (this.overflowArchiveById.size === 0 && this.overflowSpillSegments.length > 0) {
      this.hydrateSpillSegmentsIntoHotCache();
    }
    const hotArchived = Array.from(this.overflowArchiveById.values());
    if (hotArchived.length === 0) {
      return { ok: false, restoredCount: 0, error: "No archived overflow shapes available." };
    }
    const availableSlots = MAX_OPS_PER_BOARD - this.state.shapeOrder.length;
    if (availableSlots <= 0) {
      this.onBoardLimitReachedFn?.("shapes");
      return { ok: false, restoredCount: 0, error: "Board is currently at the 2,000-shape limit. Clear unused shapes first." };
    }
    const targetPage =
      this.state.pages.length < MAX_PAGES_PER_WHITEBOARD
        ? (this.addPage()?.id ?? this.state.activePageId)
        : this.state.activePageId;

    const pageWm = this.getPageClearWatermark(targetPage);
    const createdShapes: BoardShapeItem[] = [];
    for (const srcSh of hotArchived.slice(0, availableSlots)) {
      if (this.state.shapeOrder.length + createdShapes.length >= MAX_OPS_PER_BOARD) break;
      const opId = this.nextOpId();
      const shapeId = `sh_${opId}`;
      const shape = sanitizeShape(
        {
          id: shapeId,
          pageId: targetPage,
          authorPeerId: this.localPeerId,
          authorName: this.localDisplayName,
          tool: srcSh.tool,
          color: srcSh.color,
          width: srcSh.width,
          opacity: srcSh.opacity,
          points: srcSh.points,
          text: srcSh.text,
          rev: 1,
          lastModifiedByPeerId: this.localPeerId,
          originOpId: opId,
          boardEpoch: this.state.clearWatermark.epoch,
          boardClearId: this.state.clearWatermark.clearId,
          pageClearEpoch: pageWm.epoch,
          pageClearId: pageWm.clearId,
          createdAtMs: this.nowFn(),
          deleted: false,
        },
        this.localPeerId
      );
      if (!shape) continue;
      const digest = computeShapeContentDigest(shape);
      const createProof = this.signLocalOperation({
        roleAtOp: "author",
        epoch: shape.boardEpoch ?? 1,
        action: "shape_create",
        detail: `${shape.id}:${digest}`,
      });
      if (createProof) shape.createProof = createProof;
      this.state.shapesById.set(shape.id, shape);
      this.localIssuedShapeIds.add(shape.id);
      this.localIssuedShapeRevs.set(shape.id, 1);
      this.overflowArchiveById.delete(srcSh.id);
      createdShapes.push(shape);
    }

    if (createdShapes.length === 0) {
      return { ok: false, restoredCount: 0, error: "Failed to restore archived shapes." };
    }

    const ordered = reconcileShapesConvergent({
      shapesMap: this.state.shapesById,
      maxOps: MAX_OPS_PER_BOARD,
    });
    this.state.shapesById = ordered.shapesById;
    this.state.shapeOrder = ordered.shapeOrder;

    // Hydrate any remaining spilled segments back into hot cache so remaining overflow stays visible
    this.hydrateSpillSegmentsIntoHotCache();

    // Pack into <=25 shapes & <=20 KiB UTF-8 wire batches so receivers never hit 120 ops/s or 64 KiB DC caps!
    const chunks: BoardShapeItem[][] = [];
    let currentChunk: BoardShapeItem[] = [];
    let currentBytes = 0;
    for (const sh of createdShapes) {
      const shBytes = utf8ByteLength(JSON.stringify(sh));
      if (currentChunk.length > 0 && (currentChunk.length >= 25 || currentBytes + shBytes > 20 * 1024)) {
        chunks.push(currentChunk);
        currentChunk = [];
        currentBytes = 0;
      }
      currentChunk.push(sh);
      currentBytes += shBytes;
    }
    if (currentChunk.length > 0) chunks.push(currentChunk);

    // M22-03 & M22-07 (v0.7.23): Partition connected peers by `shape_add_batch_v1` capability!
    const batchCapablePeers: string[] = [];
    const legacyPeers: string[] = [];
    for (const pid of this.knownRemotePeers) {
      if (this.transfer.peerSupportsShapeAddBatch(pid)) {
        batchCapablePeers.push(pid);
      } else {
        legacyPeers.push(pid);
      }
    }

    const batchId = `rb_${this.nextOpId()}`;
    const now = this.nowFn();
    const localCanClear = this.canPeerClearAllFn(this.localPeerId);

    const outBatch: OutboundRestoreBatch = {
      batchId,
      pageId: targetPage,
      boardEpoch: this.state.clearWatermark.epoch,
      boardClearId: this.state.clearWatermark.clearId,
      pageClearEpoch: pageWm.epoch,
      pageClearId: pageWm.clearId,
      chunks,
      expectedPeers: new Set(batchCapablePeers),
      ackedPeers: new Set(),
      failedPeers: new Map(),
      legacyFallbackPeers: new Set(),
      legacyFallbackSessionByPeer: new Map(),
      legacyFallbackTransferIdByPeer: new Map(),
      queuedLegacyPeers: [],
      deferredLegacyRetryAtByPeer: new Map(),
      status: "pending",
      errorNotified: false,
      createdAtMs: now,
      lastSentAtMs: now,
      retries: 0,
    };

    // 1. Send `shape_add_batch` to capable peers (or broadcast if no remote peers have exchanged caps yet)
    if (batchCapablePeers.length > 0 && legacyPeers.length === 0) {
      this.outboundRestoreBatches.set(batchId, outBatch);
      this.emitRestoreBatchChunks(outBatch);
    } else if (batchCapablePeers.length > 0 && legacyPeers.length > 0) {
      this.outboundRestoreBatches.set(batchId, outBatch);
      for (const pid of batchCapablePeers) {
        this.emitRestoreBatchChunks(outBatch, undefined, pid);
      }
    } else if (this.knownRemotePeers.size === 0) {
      this.outboundRestoreBatches.set(batchId, outBatch);
      this.emitRestoreBatchChunks(outBatch);
    }

    // 2. M26-01 + M26-02 + S24-C1/C2 (v0.7.27): Compatible fallback for legacy peers with bounded queue & send-result checks!
    let legacyUpgradeRequired = false;
    const dispatchedUnconfirmedPeers: string[] = [];
    if (legacyPeers.length > 0) {
      if (localCanClear) {
        outBatch.fallbackSnapshot = this.exportSnapshot();
        for (const legacyPid of legacyPeers) {
          this.onCompatibilityWarningFn?.(legacyPid, "legacy_peer_shape_batch_fallback_snapshot");
          outBatch.legacyFallbackPeers.add(legacyPid);
          outBatch.queuedLegacyPeers.push(legacyPid);
        }
        this.outboundRestoreBatches.set(batchId, outBatch);
        const pumpRes = this.pumpQueuedLegacyFallbacks();
        if (pumpRes.legacyUpgradeRequired) legacyUpgradeRequired = true;
      } else if (createdShapes.length <= 100) {
        // M26-01 (v0.7.27): Check EVERY `emitWire` boolean return value for single-op legacy fallback!
        for (const legacyPid of legacyPeers) {
          this.onCompatibilityWarningFn?.(legacyPid, "legacy_peer_shape_batch_fallback_single_ops");
          let failedSendCount = 0;
          for (const sh of createdShapes) {
            const singleOpId = this.nextOpId();
            this.rememberOpId(singleOpId);
            const accepted = this.emitWire(
              {
                v: COLLAB_PROTOCOL_VERSION,
                roomId: this.roomId,
                targetId: this.targetId,
                boardEpoch: this.state.clearWatermark.epoch,
                boardClearId: this.state.clearWatermark.clearId,
                pageClearEpoch: pageWm.epoch,
                pageClearId: pageWm.clearId,
                opId: singleOpId,
                seq: this.seq,
                kind: "shape_add",
                shape: sh,
              },
              legacyPid
            );
            if (!accepted) {
              failedSendCount += 1;
            }
          }
          if (failedSendCount > 0) {
            // FIX-01 / M30-01 (v0.8.0): Record per-peer failure and settle uniformly so unacked modern peers keep retrying!
            outBatch.failedPeers.set(legacyPid, "legacy_peer_single_op_send_failed");
            outBatch.errorNotified = true;
            this.outboundRestoreBatches.set(batchId, outBatch);
            this.settleOutboundRestoreBatch(batchId, outBatch);
            this.onSyncErrorFn?.(legacyPid, "legacy_peer_single_op_send_failed", true);
          } else {
            dispatchedUnconfirmedPeers.push(legacyPid);
          }
        }
      } else {
        for (const legacyPid of legacyPeers) {
          // FIX-01 / M30-01 (v0.8.0): Record per-peer failure and settle uniformly so unacked modern peers keep retrying!
          legacyUpgradeRequired = true;
          outBatch.failedPeers.set(legacyPid, "legacy_peer_upgrade_required_for_bulk_restore");
          outBatch.errorNotified = true;
          this.outboundRestoreBatches.set(batchId, outBatch);
          this.settleOutboundRestoreBatch(batchId, outBatch);
          this.onCompatibilityWarningFn?.(legacyPid, "legacy_peer_upgrade_required_for_bulk_restore");
          this.onSyncErrorFn?.(legacyPid, "legacy_peer_upgrade_required_for_bulk_restore", false);
        }
      }
    }

    // Keep unsavedOverflow true if more overflow remains OR until batch ACK confirms shared restore!
    if (this.overflowArchiveById.size === 0 && this.overflowSpillSegments.length === 0) {
      this.unsavedOverflow = false;
    }
    this.onChangeFn?.();

    const failedPeers = Array.from(outBatch.failedPeers.entries()).map(([peerId, reason]) => ({ peerId, reason }));
    const hasHealthyProgress =
      batchCapablePeers.length > 0 ||
      outBatch.legacyFallbackSessionByPeer.size > 0 ||
      outBatch.queuedLegacyPeers.length > 0 ||
      dispatchedUnconfirmedPeers.length > 0;
    const syncStatus: RestoreOverflowResult["syncStatus"] =
      failedPeers.length > 0
        ? (hasHealthyProgress ? "partial_failed" : "failed")
        : this.outboundRestoreBatches.has(batchId)
          ? "pending"
          : dispatchedUnconfirmedPeers.length > 0
            ? "dispatched_unconfirmed"
            : "synced";

    return {
      ok: true,
      restoredCount: createdShapes.length,
      pageId: targetPage,
      batchId,
      syncStatus,
      ...(dispatchedUnconfirmedPeers.length > 0 ? { dispatchedUnconfirmedPeers } : {}),
      ...(failedPeers.length > 0 ? { failedPeers } : {}),
      ...(legacyUpgradeRequired ? { legacyUpgradeRequired: true } : {}),
    };
  }

  public registerCertifiedPeerKey(entry: CertifiedPeerKey): void {
    if (!entry.peerId || !entry.publicKeyHex) return;
    this.certifiedKeysByPeer.set(entry.peerId, entry.publicKeyHex.toLowerCase());
  }

  public syncCertifiedPeerKeys(keys: CertifiedPeerKey[]): void {
    for (const k of keys) {
      this.registerCertifiedPeerKey(k);
    }
    this.replayDeferredSnapshots();
  }

  public syncCertifiedManagerReceipts(receipts: CertifiedManagerReceipt[]): void {
    for (const r of receipts) {
      if (r.roomId !== this.roomId || r.targetId !== this.targetId) continue;
      const key = buildCanonicalManagerReceiptKey({
        roomId: r.roomId,
        targetId: r.targetId,
        actorPeerId: r.actorPeerId,
        action: r.action,
        epoch: r.epoch,
        detail: r.detail,
      });
      this.certifiedManagerReceipts.set(key, r);
    }
    this.replayDeferredSnapshots();
  }

  /** P2-02 (v0.7.19): Discards deferred ops/snapshots whose receipt IDs were confirmed nonexistent on the server */
  private emitDeferredSnapshotAck(
    entry: DeferredSnapshotEntry,
    outcome: { complete: true } | { complete: false; reason: string }
  ): void {
    if (!entry.transferId) return;
    const ackOpId = this.nextOpId();
    this.rememberOpId(ackOpId);
    this.emitWire(
      {
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.state.clearWatermark.epoch,
        opId: ackOpId,
        seq: this.seq,
        kind: "snapshot_ack",
        transferId: entry.transferId,
        inReplyToRequestId: entry.inReplyToRequestId,
        complete: outcome.complete,
        ...(!outcome.complete ? { rejected: true, reason: outcome.reason } : {}),
      },
      entry.fromPeerId
    );
  }

  public rejectMissingCredentials(params: { receiptIds?: string[] }): void {
    const missingSet = new Set(params.receiptIds ?? []);
    if (missingSet.size === 0) return;
    this.deferredSnapshots = this.deferredSnapshots.filter((entry) => {
      if (entry.missingReceiptIds.some((id) => missingSet.has(id))) {
        this.emitDeferredSnapshotAck(entry, { complete: false, reason: "receipt_not_found_on_server" });
        this.onSyncErrorFn?.(entry.fromPeerId, "receipt_not_found_on_server", false);
        return false;
      }
      return true;
    });
    this.deferredLiveOps = this.deferredLiveOps.filter((entry) => {
      if (entry.missingReceiptIds.some((id) => missingSet.has(id))) {
        this.onSyncErrorFn?.(entry.fromPeerId, "receipt_not_found_on_server", false);
        return false;
      }
      return true;
    });
  }

  /**
   * M20-01 & M20-03 (v0.7.21): Replays deferred live ops & snapshots safely!
   *  - NEVER drops entries that are still awaiting other credentials (e.g., keys updated before receipts arrive!).
   *  - Automatically requests any newly discovered missing peerIds / receiptIds (chained credential discovery!).
   */
  private replayDeferredSnapshots(): void {
    const now = this.nowFn();
    for (let pass = 0; pass < 4; pass += 1) {
      let anyCommitted = false;

      if (this.deferredLiveOps.length > 0) {
        const livePending = this.deferredLiveOps.splice(0, this.deferredLiveOps.length);
        for (const entry of livePending) {
          if (now - entry.receivedAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS) continue;
          const ok = this.applyRemotePayloadInternal(entry.fromPeerId, entry.rawJson, now, entry);
          if (ok) anyCommitted = true;
        }
      }

      if (this.deferredSnapshots.length > 0) {
        const pending = this.deferredSnapshots.splice(0, this.deferredSnapshots.length);
        for (const entry of pending) {
          if (now - entry.receivedAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS) {
            this.emitDeferredSnapshotAck(entry, { complete: false, reason: "deferred_snapshot_timeout" });
            continue;
          }
          const res = this.commitValidatedSnapshot(entry.fromPeerId, entry.rawSnap, {
            isBoardReplace: entry.isBoardReplace,
            inReplyToRequestId: entry.inReplyToRequestId,
            transferId: entry.transferId,
            isReplay: true,
          });
          if (res.ok) {
            anyCommitted = true;
            // S26-C2 (v0.7.27): Send late completion ACK bound to original transferId!
            this.emitDeferredSnapshotAck(entry, { complete: true });
          } else if (res.deferrable) {
            const nextPeers = res.missingPeerIds ?? (res.missingPeerId ? [res.missingPeerId] : []);
            const nextReceipts = res.missingReceiptIds ?? (res.missingReceiptId ? [res.missingReceiptId] : []);
            const newlyNeededPeers = nextPeers.filter((id) => !entry.requestedPeerIds.has(id));
            const newlyNeededReceipts = nextReceipts.filter((id) => !entry.requestedReceiptIds.has(id));
            for (const id of newlyNeededPeers) entry.requestedPeerIds.add(id);
            for (const id of newlyNeededReceipts) entry.requestedReceiptIds.add(id);
            entry.missingPeerIds = nextPeers;
            entry.missingReceiptIds = nextReceipts;
            this.deferredSnapshots.push(entry);
            if (newlyNeededPeers.length > 0 || newlyNeededReceipts.length > 0) {
              this.onMissingCredentialsNeededFn?.({
                peerIds: newlyNeededPeers,
                receiptIds: newlyNeededReceipts,
              });
            }
          } else {
            this.emitDeferredSnapshotAck(entry, { complete: false, reason: res.reason });
          }
        }
      }

      if (!anyCommitted) break;
    }
  }

  private getPeerAuthz(peerId: string): CollabAuthzContext {
    return {
      canAnnotate: this.canPeerAnnotateFn(peerId),
      canClearAll: this.canPeerClearAllFn(peerId),
    };
  }

  private getOriginCallbacks(): OriginVerificationCallbacks {
    return {
      roomId: this.roomId,
      targetId: this.targetId,
      canPeerAnnotate: (pid) => this.canPeerAnnotateFn(pid),
      canPeerClearAll: (pid) => this.canPeerClearAllFn(pid),
      requireReceiptForDirectOps: this.requireReceiptForDirectOps,
      hasCertifiedKey: (pid) => this.certifiedKeysByPeer.has(pid),
      verifyIdentityProof: (actorPeerId, canonicalPayload, proof) => {
        const pk = this.certifiedKeysByPeer.get(actorPeerId);
        if (!pk) return false;
        return verifyCollabProof(pk, canonicalPayload, proof);
      },
      verifyManagerReceipt: ({ actorPeerId, action, epoch, detail, embeddedReceipt }) => {
        const key = buildCanonicalManagerReceiptKey({
          roomId: this.roomId,
          targetId: this.targetId,
          actorPeerId,
          action,
          epoch,
          detail,
        });
        if (this.certifiedManagerReceipts.has(key)) {
          return "verified";
        }
        if (embeddedReceipt && embeddedReceipt.authorityProof) {
          if (
            this.authorityPublicKeyHex &&
            embeddedReceipt.roomId === this.roomId &&
            embeddedReceipt.targetId === this.targetId &&
            embeddedReceipt.actorPeerId === actorPeerId &&
            embeddedReceipt.action === action &&
            embeddedReceipt.epoch === epoch &&
            embeddedReceipt.detail === detail &&
            verifySignedAuthorityReceipt(this.authorityPublicKeyHex, embeddedReceipt)
          ) {
            this.certifiedManagerReceipts.set(key, embeddedReceipt);
            return "verified";
          }
          return "invalid";
        }
        return "missing";
      },
    };
  }

  private signLocalOperation(params: {
    roleAtOp: "manager" | "author";
    epoch: number;
    action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate" | "shape_create";
    detail: string;
  }): string | undefined {
    if (!this.localKeyPair) return undefined;
    const canonical = buildCanonicalCollabProofPayload({
      roomId: this.roomId,
      targetId: this.targetId,
      actorPeerId: this.localPeerId,
      roleAtOp: params.roleAtOp,
      epoch: params.epoch,
      action: params.action,
      detail: params.detail,
    });
    return signCollabProof(this.localKeyPair, canonical);
  }

  private obtainLocalManagerReceipt(params: {
    action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
    epoch: number;
    detail: string;
  }): CertifiedManagerReceipt | undefined {
    const receipt = this.issueManagerReceiptFn?.(params);
    if (receipt) {
      this.syncCertifiedManagerReceipts([receipt]);
    }
    return receipt;
  }

  public setFollowSharedPage(follow: boolean): void {
    this.followSharedPage = follow;
    if (follow) {
      this.state.activePageId = projectEffectivePageId(this.state.sharedActivePageTargetId, this.state.pages);
    }
    this.onChangeFn?.();
  }

  public getPageClearWatermark(pageId: string): ClearWatermark {
    return this.state.pageClearWatermarks.get(pageId) ?? { epoch: 0, clearId: "" };
  }

  public getVisibleShapes(pageId?: string): BoardShapeItem[] {
    const pid = pageId ?? this.state.activePageId;
    const out: BoardShapeItem[] = [];
    for (const id of this.state.shapeOrder) {
      const sh = this.state.shapesById.get(id);
      if (sh && !sh.deleted && sh.pageId === pid) out.push(sh);
    }
    return out;
  }

  public getAllShapes(): BoardShapeItem[] {
    const out: BoardShapeItem[] = [];
    for (const id of this.state.shapeOrder) {
      const sh = this.state.shapesById.get(id);
      if (sh) out.push(sh);
    }
    return out;
  }

  public getActiveLasers(nowMs?: number): LaserPointerState[] {
    const now = nowMs ?? this.nowFn();
    const out: LaserPointerState[] = [];
    for (const [peerId, lz] of Array.from(this.lasersByPeer.entries())) {
      if (now - lz.updatedAtMs > LASER_TTL_MS) {
        this.lasersByPeer.delete(peerId);
      } else {
        out.push(lz);
      }
    }
    return out;
  }

  public handlePeerDisconnected(peerId: string): void {
    const laserRemoved = this.lasersByPeer.delete(peerId);
    this.peerRateWindow.delete(peerId);
    this.peerChunkRateWindow.delete(peerId);
    this.knownRemotePeers.delete(peerId);
    this.transfer.handlePeerDisconnected(peerId);
    // M22-03 (v0.7.23): Remove departed peer from expected restore recipients; finalize if all remaining peers ACKed!
    let batchChanged = false;
    for (const [bid, out] of Array.from(this.outboundRestoreBatches.entries())) {
      const removedExp = out.expectedPeers.delete(peerId);
      const removedLeg = out.legacyFallbackPeers.delete(peerId);
      out.legacyFallbackSessionByPeer.delete(peerId);
      const liveTid = out.legacyFallbackTransferIdByPeer.get(peerId);
      if (liveTid) {
        this.transfer.releaseProtectedOutboundTransfer(liveTid);
        this.transfer.deleteOutboundTransfer(liveTid);
        out.legacyFallbackTransferIdByPeer.delete(peerId);
      }
      out.deferredLegacyRetryAtByPeer.delete(peerId);
      const prevQLen = out.queuedLegacyPeers.length;
      if (prevQLen > 0) {
        out.queuedLegacyPeers = out.queuedLegacyPeers.filter((p) => p !== peerId);
      }
      if (removedExp || removedLeg || liveTid || out.queuedLegacyPeers.length !== prevQLen) {
        batchChanged = true;
        this.settleOutboundRestoreBatch(bid, out);
      }
    }
    this.pumpQueuedLegacyFallbacks();
    if (laserRemoved || batchChanged) this.onChangeFn?.();
  }

  public pruneExpiredTransfers(nowMs?: number): void {
    const now = nowMs ?? this.nowFn();
    this.transfer.pruneExpired(now);
    this.deferredSnapshots = this.deferredSnapshots.filter((entry) => {
      if (now - entry.receivedAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS) {
        this.emitDeferredSnapshotAck(entry, { complete: false, reason: "deferred_snapshot_timeout" });
        return false;
      }
      return true;
    });
    this.deferredLiveOps = this.deferredLiveOps.filter(
      (entry) => now - entry.receivedAtMs <= SNAPSHOT_TRANSFER_TIMEOUT_MS
    );
    for (const [k, inc] of Array.from(this.incomingRestoreBatches.entries())) {
      if (now - inc.lastActivityAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS) {
        this.incomingRestoreBatches.delete(k);
      }
    }
    // M22-03 & M27-01 (v0.7.28): Separate execution slot lifetime from recovery data lifetime!
    // Release expired transfers/slots cleanly while preserving unconfirmed shapes for export!
    for (const [bid, out] of Array.from(this.outboundRestoreBatches.entries())) {
      if (out.status !== "pending") continue;

      if (now - out.createdAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS * 4) {
        for (const tid of out.legacyFallbackTransferIdByPeer.values()) {
          this.transfer.releaseProtectedOutboundTransfer(tid);
          this.transfer.deleteOutboundTransfer(tid);
        }
        for (const pid of out.expectedPeers) {
          if (!out.ackedPeers.has(pid) && !out.failedPeers.has(pid)) {
            out.failedPeers.set(pid, "restore_batch_delivery_timeout");
          }
        }
        for (const pid of out.legacyFallbackPeers) {
          if (!out.ackedPeers.has(pid) && !out.failedPeers.has(pid)) {
            out.failedPeers.set(pid, "restore_batch_delivery_timeout");
          }
        }
        out.legacyFallbackTransferIdByPeer.clear();
        out.queuedLegacyPeers = [];
        out.deferredLegacyRetryAtByPeer.clear();
        out.status = "failed";
        if (!out.errorNotified) {
          out.errorNotified = true;
          this.onSyncErrorFn?.("*", "restore_batch_delivery_timeout", true);
        }
        this.onChangeFn?.();
        continue;
      }

      // Check individual legacy fallback transfers whose 30s transfer lease expired -> free their slots!
      let peerTimedOut = false;
      for (const [pid, tid] of Array.from(out.legacyFallbackTransferIdByPeer.entries())) {
        if (out.ackedPeers.has(pid) || out.failedPeers.has(pid)) {
          out.legacyFallbackTransferIdByPeer.delete(pid);
          continue;
        }
        if (!this.transfer.getOutboundTransfer(tid) && !out.deferredLegacyRetryAtByPeer.has(pid)) {
          out.legacyFallbackTransferIdByPeer.delete(pid);
          out.failedPeers.set(pid, "legacy_peer_transfer_timeout");
          peerTimedOut = true;
          if (!out.errorNotified) {
            out.errorNotified = true;
            this.onSyncErrorFn?.(pid, "legacy_peer_transfer_timeout", true);
          }
        }
      }
      if (peerTimedOut) {
        this.settleOutboundRestoreBatch(bid, out);
        this.onChangeFn?.();
      }
    }
  }

  public requestMissingSnapshotChunks(nowMs?: number): number {
    this.transfer.pruneExpired(nowMs ?? this.nowFn());
    const missingList = this.transfer.collectMissingChunks();
    let requestedCount = 0;
    for (const { transfer: tr, missingIndices } of missingList) {
      requestedCount += missingIndices.length;
      const opId = this.nextOpId();
      this.emitWire(
        {
          v: COLLAB_PROTOCOL_VERSION,
          roomId: this.roomId,
          targetId: this.targetId,
          boardEpoch: this.state.clearWatermark.epoch,
          opId,
          seq: this.seq,
          kind: "snapshot_ack",
          transferId: tr.transferId,
          inReplyToRequestId: tr.inReplyToRequestId,
          complete: false,
          missingIndices,
        },
        tr.fromPeerId
      );
    }
    for (const inc of this.incomingRestoreBatches.values()) {
      const missingIndices: number[] = [];
      for (let i = 0; i < inc.totalBatches; i += 1) {
        if (!inc.receivedIndices.has(i)) missingIndices.push(i);
      }
      if (missingIndices.length > 0) {
        requestedCount += missingIndices.length;
        const opId = this.nextOpId();
        this.emitWire(
          {
            v: COLLAB_PROTOCOL_VERSION,
            roomId: this.roomId,
            targetId: this.targetId,
            boardEpoch: this.state.clearWatermark.epoch,
            opId,
            seq: this.seq,
            kind: "shape_batch_ack",
            batchId: inc.batchId,
            complete: false,
            missingIndices,
          },
          inc.fromPeerId
        );
      }
    }
    return requestedCount;
  }

  public processPendingSyncRecoveries(nowMs?: number): number {
    const now = nowMs ?? this.nowFn();
    this.pruneExpiredTransfers(now);
    const duePeers = this.transfer.takeDueResyncPeers(now);
    let sent = 0;
    for (const entry of duePeers) {
      if (this.requestSnapshotSync(entry.peerId)) {
        sent += 1;
      }
    }
    // S27-C2 (v0.7.28): Process due delayed legacy `missing_key_or_receipt` retries WITHOUT erasing persistent attempt count!
    for (const batch of Array.from(this.outboundRestoreBatches.values())) {
      if (batch.status !== "pending") continue;
      for (const [pid, nextRetryAtMs] of Array.from(batch.deferredLegacyRetryAtByPeer.entries())) {
        if (now >= nextRetryAtMs && !batch.ackedPeers.has(pid) && !batch.failedPeers.has(pid)) {
          batch.deferredLegacyRetryAtByPeer.delete(pid);
          if (this.countActiveLegacyFallbackTransfers() < MAX_CONCURRENT_LEGACY_FALLBACK_TRANSFERS) {
            this.dispatchLegacyFallbackForPeer(batch, pid);
            sent += 1;
          } else if (!batch.queuedLegacyPeers.includes(pid)) {
            batch.queuedLegacyPeers.push(pid);
          }
        }
      }
    }

    // M26-02 & M27-01 (v0.7.28): Dispatch queued legacy peers into any freed active transfer slots
    this.pumpQueuedLegacyFallbacks();

    // M20-04, M22-03 & M28-03 (v0.7.29): Bounded per-peer retry for unacknowledged modern restore peers!
    // In mixed modern+legacy batches, exhausting retries for modern peers marks ONLY those peers failed
    // and settles via `settleOutboundRestoreBatch()`, allowing queued legacy peers to finish cleanly!
    for (const [bid, batch] of Array.from(this.outboundRestoreBatches.entries())) {
      if (batch.status !== "pending") continue;
      const unackedExpected = Array.from(batch.expectedPeers).filter(
        (pid) => !batch.ackedPeers.has(pid) && !batch.failedPeers.has(pid)
      );
      const isBroadcastOnly =
        batch.expectedPeers.size === 0 &&
        batch.legacyFallbackPeers.size === 0 &&
        batch.ackedPeers.size === 0 &&
        batch.failedPeers.size === 0;
      const needsRetry = (batch.expectedPeers.size > 0 && unackedExpected.length > 0) || isBroadcastOnly;
      if (!needsRetry) continue;
      if (now - batch.lastSentAtMs < 3000) continue;

      if (batch.retries < 3) {
        batch.retries += 1;
        batch.lastSentAtMs = now;
        if (unackedExpected.length > 0) {
          for (const pid of unackedExpected) {
            this.emitRestoreBatchChunks(batch, undefined, pid);
          }
        } else {
          this.emitRestoreBatchChunks(batch);
        }
        sent += 1;
      } else {
        if (unackedExpected.length > 0) {
          for (const pid of unackedExpected) {
            batch.failedPeers.set(pid, "restore_batch_delivery_failed");
          }
        } else {
          batch.failedPeers.set("*", "restore_batch_delivery_failed");
        }
        if (!batch.errorNotified) {
          batch.errorNotified = true;
          this.onSyncErrorFn?.(unackedExpected[0] ?? "*", "restore_batch_delivery_failed", true);
        }
        this.settleOutboundRestoreBatch(bid, batch);
        this.onChangeFn?.();
      }
    }
    return sent;
  }

  private nextOpId(): string {
    this.seq += 1;
    return `${this.localPeerId}_${this.state.clearWatermark.epoch}_${this.seq}_${this.randomTokenFn()}`;
  }

  private rememberOpId(opId: string): boolean {
    if (this.seenOpIds.has(opId)) return false;
    this.seenOpIds.add(opId);
    this.seenOpIdOrder.push(opId);
    while (this.seenOpIdOrder.length > MAX_OPS_PER_BOARD * 4) {
      const old = this.seenOpIdOrder.shift();
      if (old) this.seenOpIds.delete(old);
    }
    return true;
  }

  private checkPeerRateLimit(peerId: string, nowMs: number, isChunkMsg = false): boolean {
    const map = isChunkMsg ? this.peerChunkRateWindow : this.peerRateWindow;
    const limit = isChunkMsg ? MAX_SNAPSHOT_CHUNKS_PER_PEER_PER_SEC : MAX_OPS_PER_PEER_PER_SEC;
    const rec = map.get(peerId);
    if (!rec || nowMs - rec.windowStartMs >= 1000) {
      map.set(peerId, { windowStartMs: nowMs, count: 1 });
      return true;
    }
    rec.count += 1;
    return rec.count <= limit;
  }

  private pruneSupersededShapes(): void {
    const validPageIds = new Set(this.state.pages.map((p) => p.id));
    for (const [id, sh] of Array.from(this.state.shapesById.entries())) {
      if (
        isShapeSuperseded(
          sh,
          this.state.clearWatermark,
          this.state.pageClearWatermarks,
          this.state.deletedPages,
          validPageIds
        )
      ) {
        this.state.shapesById.delete(id);
      }
    }
    this.state.shapeOrder = this.state.shapeOrder.filter((id) => this.state.shapesById.has(id));
  }

  private emitWire(msg: CollabWireMessage, targetPeerId?: string): boolean {
    const res = this.onBroadcastFn(JSON.stringify(msg), targetPeerId);
    return res !== false;
  }

  public sendCapabilitiesHello(targetPeerId?: string): boolean {
    const opId = this.nextOpId();
    this.rememberOpId(opId);
    return this.emitWire(
      {
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.state.clearWatermark.epoch,
        opId,
        seq: this.seq,
        kind: "collab_hello",
        capVersion: COLLAB_CAPABILITY_VERSION,
        encodings: SUPPORTED_ENCODINGS,
        features: SUPPORTED_FEATURES,
      },
      targetPeerId
    );
  }

  public addLocalShape(params: {
    tool: ShapeTool;
    color: string;
    width: number;
    opacity: number;
    points: NormalizedPoint[];
    text?: string;
    pageId?: string;
  }): BoardShapeItem | null {
    if (!this.canPeerAnnotateFn(this.localPeerId)) return null;
    if (this.state.shapeOrder.length >= MAX_OPS_PER_BOARD) {
      this.onBoardLimitReachedFn?.("shapes");
      return null;
    }
    const pageId = params.pageId ?? this.state.activePageId;
    if (this.state.deletedPages.has(pageId) || !this.state.pages.some((p) => p.id === pageId)) {
      return null;
    }
    const pageWm = this.getPageClearWatermark(pageId);
    const opId = this.nextOpId();
    const shapeId = `sh_${opId}`;
    const shape = sanitizeShape(
      {
        id: shapeId,
        pageId,
        authorPeerId: this.localPeerId,
        authorName: this.localDisplayName,
        tool: params.tool,
        color: params.color,
        width: params.width,
        opacity: params.opacity,
        points: params.points,
        text: params.text,
        rev: 1,
        lastModifiedByPeerId: this.localPeerId,
        originOpId: opId,
        boardEpoch: this.state.clearWatermark.epoch,
        boardClearId: this.state.clearWatermark.clearId,
        pageClearEpoch: pageWm.epoch,
        pageClearId: pageWm.clearId,
        createdAtMs: this.nowFn(),
        deleted: false,
      },
      this.localPeerId
    );
    if (!shape) return null;

    // P2-01 (v0.7.17): Cryptographically sign shape creation & content digest!
    const digest = computeShapeContentDigest(shape);
    const createProof = this.signLocalOperation({
      roleAtOp: "author",
      epoch: shape.boardEpoch ?? 1,
      action: "shape_create",
      detail: `${shape.id}:${digest}`,
    });
    if (createProof) {
      shape.createProof = createProof;
    }

    this.state.shapesById.set(shape.id, shape);
    const ordered = reconcileShapesConvergent({
      shapesMap: this.state.shapesById,
      maxOps: MAX_OPS_PER_BOARD,
    });
    this.state.shapesById = ordered.shapesById;
    this.state.shapeOrder = ordered.shapeOrder;
    this.localIssuedShapeIds.add(shape.id);
    this.localIssuedShapeRevs.set(shape.id, 1);
    this.undoStack.push({ shapeId: shape.id, prevDeleted: true, nextDeleted: false });
    this.redoStack = [];

    this.rememberOpId(opId);
    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.state.clearWatermark.epoch,
      boardClearId: this.state.clearWatermark.clearId,
      pageClearEpoch: pageWm.epoch,
      pageClearId: pageWm.clearId,
      opId,
      seq: this.seq,
      kind: "shape_add",
      shape,
    });
    this.onChangeFn?.();
    return shape;
  }

  /** P1-02 (v0.7.19): Server-first authorized shape deletion (waits for PHP receipt BEFORE deleting foreign shape!) */
  public async eraseShapeByIdAuthorized(shapeId: string): Promise<{ ok: boolean; error?: string }> {
    const sh = this.state.shapesById.get(shapeId);
    if (!sh || sh.deleted) return { ok: false, error: "Shape not found." };
    const authz = this.getPeerAuthz(this.localPeerId);
    if (!canPeerMutateShapeDeletion(this.localPeerId, sh.authorPeerId, authz)) {
      return { ok: false, error: "Permission denied." };
    }
    const isOwn = sh.authorPeerId === this.localPeerId;
    if (isOwn || !this.authorizeManagerOpAsyncFn) {
      return { ok: this.eraseShapeById(shapeId) };
    }
    if (this.managerOpInFlight) return { ok: false, error: "Another manager operation is already pending." };
    const nextRev = (sh.rev ?? 1) + 1;
    const epoch = this.state.clearWatermark.epoch;
    const detail = `${shapeId}:${nextRev}:1`;
    this.managerOpInFlight = true;
    try {
      const receipt = await this.authorizeManagerOpAsyncFn({
        targetId: this.targetId,
        action: "shape_mutate",
        epoch,
        detail,
      });
      this.syncCertifiedManagerReceipts([receipt]);
      // M20-02 (v0.7.21): Abort if board epoch or shape rev changed concurrently while awaiting receipt!
      const curSh = this.state.shapesById.get(shapeId);
      if (
        !curSh ||
        curSh.deleted ||
        !this.canPeerClearAllFn(this.localPeerId) ||
        this.state.clearWatermark.epoch !== epoch ||
        (curSh.rev ?? 1) + 1 !== nextRev ||
        receipt.epoch !== epoch ||
        receipt.detail !== detail
      ) {
        return { ok: false, error: "Shape or board state changed concurrently during authorization. Please retry." };
      }
      const ok = this.eraseShapeById(shapeId, receipt);
      return ok ? { ok: true } : { ok: false, error: "Shape state changed during authorization." };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onSyncErrorFn?.(this.localPeerId, msg, false);
      return { ok: false, error: msg };
    } finally {
      this.managerOpInFlight = false;
    }
  }

  public eraseShapeById(shapeId: string, preAuthorizedReceipt?: CertifiedManagerReceipt): boolean {
    const sh = this.state.shapesById.get(shapeId);
    if (!sh || sh.deleted) return false;
    const authz = this.getPeerAuthz(this.localPeerId);
    if (!canPeerMutateShapeDeletion(this.localPeerId, sh.authorPeerId, authz)) {
      return false;
    }
    const isOwn = sh.authorPeerId === this.localPeerId;
    const nextRev = (sh.rev ?? 1) + 1;
    const opId = this.nextOpId();
    const isManagerOp = !isOwn && authz.canClearAll;
    const detail = `${shapeId}:${nextRev}:1`;
    if (
      preAuthorizedReceipt &&
      (preAuthorizedReceipt.epoch !== this.state.clearWatermark.epoch || preAuthorizedReceipt.detail !== detail)
    ) {
      return false;
    }
    const proof = this.signLocalOperation({
      roleAtOp: isManagerOp ? "manager" : "author",
      epoch: this.state.clearWatermark.epoch,
      action: "shape_mutate",
      detail,
    });
    const managerReceipt = isManagerOp
      ? (preAuthorizedReceipt ??
        this.obtainLocalManagerReceipt({
          action: "shape_mutate",
          epoch: this.state.clearWatermark.epoch,
          detail,
        }))
      : undefined;

    sh.deleted = true;
    sh.deletedByPeerId = this.localPeerId;
    sh.lastModifiedByPeerId = this.localPeerId;
    sh.originOpId = opId;
    if (proof) sh.originProof = proof;
    if (managerReceipt) sh.managerReceipt = managerReceipt;
    sh.rev = nextRev;
    this.localIssuedShapeRevs.set(shapeId, nextRev);

    if (isOwn) {
      this.undoStack.push({ shapeId, prevDeleted: false, nextDeleted: true });
      this.redoStack = [];
    }
    this.rememberOpId(opId);
    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.state.clearWatermark.epoch,
      boardClearId: this.state.clearWatermark.clearId,
      opId,
      seq: this.seq,
      kind: "shape_set_deleted",
      shapeId,
      deleted: true,
      shapeRev: nextRev,
      ...(proof ? { originProof: proof } : {}),
      ...(managerReceipt ? { managerReceipt } : {}),
    });
    this.onChangeFn?.();
    return true;
  }

  public findShapeAtPoint(pt: NormalizedPoint, radius = 0.025, pageId?: string): BoardShapeItem | null {
    const visible = this.getVisibleShapes(pageId);
    const r2 = radius * radius;
    for (let i = visible.length - 1; i >= 0; i -= 1) {
      const sh = visible[i];
      for (const p of sh.points) {
        const dx = p.x - pt.x;
        const dy = p.y - pt.y;
        if (dx * dx + dy * dy <= r2) return sh;
      }
      if (sh.points.length >= 2) {
        const a = sh.points[0];
        const b = sh.points[sh.points.length - 1];
        if (
          pt.x >= Math.min(a.x, b.x) - radius &&
          pt.x <= Math.max(a.x, b.x) + radius &&
          pt.y >= Math.min(a.y, b.y) - radius &&
          pt.y <= Math.max(a.y, b.y) + radius
        ) {
          if (sh.tool === "rect" || sh.tool === "ellipse" || sh.tool === "line" || sh.tool === "arrow") {
            return sh;
          }
        }
      }
    }
    return null;
  }

  public undoSelf(): boolean {
    if (!this.canPeerAnnotateFn(this.localPeerId)) return false;
    while (this.undoStack.length > 0) {
      const entry = this.undoStack.pop()!;
      const sh = this.state.shapesById.get(entry.shapeId);
      if (!sh || sh.authorPeerId !== this.localPeerId) continue;
      const nextRev = (sh.rev ?? 1) + 1;
      const opId = this.nextOpId();
      const proof = this.signLocalOperation({
        roleAtOp: "author",
        epoch: this.state.clearWatermark.epoch,
        action: "shape_mutate",
        detail: `${entry.shapeId}:${nextRev}:${entry.prevDeleted ? 1 : 0}`,
      });

      sh.deleted = entry.prevDeleted;
      sh.deletedByPeerId = entry.prevDeleted ? this.localPeerId : undefined;
      sh.lastModifiedByPeerId = this.localPeerId;
      sh.originOpId = opId;
      if (proof) sh.originProof = proof;
      sh.managerReceipt = undefined;
      sh.rev = nextRev;
      this.localIssuedShapeRevs.set(entry.shapeId, nextRev);
      this.redoStack.push(entry);

      this.rememberOpId(opId);
      this.emitWire({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.state.clearWatermark.epoch,
        boardClearId: this.state.clearWatermark.clearId,
        opId,
        seq: this.seq,
        kind: "shape_set_deleted",
        shapeId: entry.shapeId,
        deleted: entry.prevDeleted,
        shapeRev: nextRev,
        ...(proof ? { originProof: proof } : {}),
      });
      this.onChangeFn?.();
      return true;
    }
    return false;
  }

  public redoSelf(): boolean {
    if (!this.canPeerAnnotateFn(this.localPeerId)) return false;
    while (this.redoStack.length > 0) {
      const entry = this.redoStack.pop()!;
      const sh = this.state.shapesById.get(entry.shapeId);
      if (!sh || sh.authorPeerId !== this.localPeerId) continue;
      const nextRev = (sh.rev ?? 1) + 1;
      const opId = this.nextOpId();
      const proof = this.signLocalOperation({
        roleAtOp: "author",
        epoch: this.state.clearWatermark.epoch,
        action: "shape_mutate",
        detail: `${entry.shapeId}:${nextRev}:${entry.nextDeleted ? 1 : 0}`,
      });

      sh.deleted = entry.nextDeleted;
      sh.deletedByPeerId = entry.nextDeleted ? this.localPeerId : undefined;
      sh.lastModifiedByPeerId = this.localPeerId;
      sh.originOpId = opId;
      if (proof) sh.originProof = proof;
      sh.managerReceipt = undefined;
      sh.rev = nextRev;
      this.localIssuedShapeRevs.set(entry.shapeId, nextRev);
      this.undoStack.push(entry);

      this.rememberOpId(opId);
      this.emitWire({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.state.clearWatermark.epoch,
        boardClearId: this.state.clearWatermark.clearId,
        opId,
        seq: this.seq,
        kind: "shape_set_deleted",
        shapeId: entry.shapeId,
        deleted: entry.nextDeleted,
        shapeRev: nextRev,
        ...(proof ? { originProof: proof } : {}),
      });
      this.onChangeFn?.();
      return true;
    }
    return false;
  }

  /** P1-02 (v0.7.19): Server-first authorized Clear All (NO local mutation or broadcast until server returns receipt!) */
  public async clearBoardAuthorized(pageId?: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.canPeerClearAllFn(this.localPeerId)) {
      return { ok: false, error: "Manager or presenter permission required." };
    }
    if (!this.authorizeManagerOpAsyncFn) {
      return { ok: this.clearBoard(pageId) };
    }
    if (this.managerOpInFlight) return { ok: false, error: "Another manager operation is already pending." };

    const opId = this.nextOpId();
    const action: "board_clear" | "page_clear" = pageId ? "page_clear" : "board_clear";
    const expectedPrevBoardWm = { ...this.state.clearWatermark };
    const expectedPrevPageWm = pageId ? { ...this.getPageClearWatermark(pageId) } : null;
    const epoch = pageId ? expectedPrevPageWm!.epoch + 1 : expectedPrevBoardWm.epoch + 1;
    const clearId = `${epoch}:${this.localPeerId}:${opId}`;
    const detail = pageId ? `${pageId}:${clearId}` : clearId;

    this.managerOpInFlight = true;
    try {
      const receipt = await this.authorizeManagerOpAsyncFn({
        targetId: this.targetId,
        action,
        epoch,
        detail,
      });
      this.syncCertifiedManagerReceipts([receipt]);
      // M20-02 (v0.7.21): Verify board/page watermark did NOT change concurrently while awaiting server receipt!
      const boardWmMatches = compareWatermarks(this.state.clearWatermark, expectedPrevBoardWm) === 0;
      const pageWmMatches =
        !pageId ||
        (!this.state.deletedPages.has(pageId) &&
          this.state.pages.some((p) => p.id === pageId) &&
          compareWatermarks(this.getPageClearWatermark(pageId), expectedPrevPageWm!) === 0);
      if (
        !this.canPeerClearAllFn(this.localPeerId) ||
        !boardWmMatches ||
        !pageWmMatches ||
        receipt.epoch !== epoch ||
        receipt.detail !== detail
      ) {
        return { ok: false, error: "Board state changed concurrently during authorization. Please retry." };
      }
      const ok = this.clearBoard(pageId, { opId, receipt });
      return ok ? { ok: true } : { ok: false, error: "Clear failed after authorization." };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onSyncErrorFn?.(this.localPeerId, msg, false);
      return { ok: false, error: msg };
    } finally {
      this.managerOpInFlight = false;
    }
  }

  public clearBoard(
    pageId?: string,
    preAuth?: { opId: string; receipt: CertifiedManagerReceipt }
  ): boolean {
    if (!this.canPeerClearAllFn(this.localPeerId)) return false;
    const opId = preAuth?.opId ?? this.nextOpId();
    this.rememberOpId(opId);

    if (pageId) {
      const cur = this.getPageClearWatermark(pageId);
      const nextPageEpoch = cur.epoch + 1;
      const nextPageClearId = `${nextPageEpoch}:${this.localPeerId}:${opId}`;
      const detail = `${pageId}:${nextPageClearId}`;
      if (preAuth && (preAuth.receipt.epoch !== nextPageEpoch || preAuth.receipt.detail !== detail)) {
        return false;
      }
      const proof = this.signLocalOperation({
        roleAtOp: "manager",
        epoch: nextPageEpoch,
        action: "page_clear",
        detail,
      });
      const managerReceipt =
        preAuth?.receipt ??
        this.obtainLocalManagerReceipt({
          action: "page_clear",
          epoch: nextPageEpoch,
          detail,
        });
      this.localIssuedClearIds.add(nextPageClearId);
      this.state.pageClearWatermarks.set(pageId, {
        epoch: nextPageEpoch,
        clearId: nextPageClearId,
        clearByPeerId: this.localPeerId,
        ...(proof ? { originProof: proof } : {}),
        ...(managerReceipt ? { managerReceipt } : {}),
      });
      this.pruneSupersededShapes();
      this.undoStack = this.undoStack.filter((e) => this.state.shapesById.has(e.shapeId));
      this.redoStack = this.redoStack.filter((e) => this.state.shapesById.has(e.shapeId));
      this.emitWire({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.state.clearWatermark.epoch,
        clearByPeerId: this.localPeerId,
        ...(proof ? { originProof: proof } : {}),
        ...(managerReceipt ? { managerReceipt } : {}),
        opId,
        seq: this.seq,
        kind: "board_clear",
        pageId,
        pageClearEpoch: nextPageEpoch,
        pageClearId: nextPageClearId,
      });
      this.onChangeFn?.();
      return true;
    }

    const nextEpoch = this.state.clearWatermark.epoch + 1;
    const nextClearId = `${nextEpoch}:${this.localPeerId}:${opId}`;
    if (preAuth && (preAuth.receipt.epoch !== nextEpoch || preAuth.receipt.detail !== nextClearId)) {
      return false;
    }
    const proof = this.signLocalOperation({
      roleAtOp: "manager",
      epoch: nextEpoch,
      action: "board_clear",
      detail: nextClearId,
    });
    const managerReceipt =
      preAuth?.receipt ??
      this.obtainLocalManagerReceipt({
        action: "board_clear",
        epoch: nextEpoch,
        detail: nextClearId,
      });
    this.localIssuedClearIds.add(nextClearId);
    this.state.clearWatermark = {
      epoch: nextEpoch,
      clearId: nextClearId,
      clearByPeerId: this.localPeerId,
      ...(proof ? { originProof: proof } : {}),
      ...(managerReceipt ? { managerReceipt } : {}),
    };
    this.state.pageClearWatermarks.clear();
    this.state.shapesById.clear();
    this.state.shapeOrder = [];
    this.undoStack = [];
    this.redoStack = [];
    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: nextEpoch,
      clearId: nextClearId,
      clearByPeerId: this.localPeerId,
      ...(proof ? { originProof: proof } : {}),
      ...(managerReceipt ? { managerReceipt } : {}),
      opId,
      seq: this.seq,
      kind: "board_clear",
    });
    this.onChangeFn?.();
    return true;
  }

  public addPage(): WhiteboardPageMeta | null {
    if (!this.canPeerAnnotateFn(this.localPeerId)) return null;
    if (this.state.pages.length >= MAX_PAGES_PER_WHITEBOARD) {
      this.onBoardLimitReachedFn?.("pages");
      return null;
    }
    const num = this.state.pages.length + 1;
    const opId = this.nextOpId();
    this.rememberOpId(opId);
    const parentLastPageId = this.state.pages[this.state.pages.length - 1]?.id ?? "page-1";
    const pageNow = this.nowFn();
    const seqPad = String(this.seq).padStart(4, "0");
    const page: WhiteboardPageMeta = {
      id: `page_${this.localPeerId}_${pageNow}_${seqPad}_${this.randomTokenFn()}`,
      title: `Page ${num}`,
      createdAtMs: pageNow,
      createdByPeerId: this.localPeerId,
      parentLastPageId,
    };

    for (const prev of this.state.pages) {
      this.state.confirmedPageIds.add(prev.id);
    }
    this.state.pages = sortPagesCanonical([...this.state.pages, page]);
    if (this.state.pages.length < MAX_PAGES_PER_WHITEBOARD || this.canPeerClearAllFn(this.localPeerId)) {
      this.state.confirmedPageIds.add(page.id);
    }

    this.state.sharedActivePageRev += 1;
    this.state.sharedActivePageClock = `${this.state.sharedActivePageRev}:${this.localPeerId}:${opId}`;
    this.state.sharedActivePageTargetId = page.id;
    this.state.sharedActivePageId = page.id;
    this.state.activePageId = page.id;

    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.state.clearWatermark.epoch,
      opId,
      seq: this.seq,
      kind: "page_add",
      page,
      switchToPage: true,
      pageNavRev: this.state.sharedActivePageRev,
      pageNavClock: this.state.sharedActivePageClock,
    });
    this.onChangeFn?.();
    return page;
  }

  public selectPage(pageId: string, broadcast = true): boolean {
    if (this.state.deletedPages.has(pageId) || !this.state.pages.some((p) => p.id === pageId)) {
      return false;
    }
    this.state.activePageId = pageId;
    if (broadcast && this.followSharedPage && this.canPeerAnnotateFn(this.localPeerId)) {
      const opId = this.nextOpId();
      this.rememberOpId(opId);
      this.state.sharedActivePageRev += 1;
      this.state.sharedActivePageClock = `${this.state.sharedActivePageRev}:${this.localPeerId}:${opId}`;
      this.state.sharedActivePageTargetId = pageId;
      this.state.sharedActivePageId = pageId;
      this.emitWire({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.state.clearWatermark.epoch,
        opId,
        seq: this.seq,
        kind: "page_select",
        pageId,
        pageNavRev: this.state.sharedActivePageRev,
        pageNavClock: this.state.sharedActivePageClock,
      });
    }
    this.onChangeFn?.();
    return true;
  }

  /** P1-02 (v0.7.19): Server-first authorized page deletion */
  public async deletePageAuthorized(pageId: string): Promise<{ ok: boolean; error?: string }> {
    if (!this.canPeerClearAllFn(this.localPeerId)) {
      return { ok: false, error: "Manager permission required." };
    }
    if (this.state.pages.length <= 1 || !this.state.pages.some((p) => p.id === pageId)) {
      return { ok: false, error: "Cannot delete page." };
    }
    if (!this.authorizeManagerOpAsyncFn) {
      return { ok: this.deletePage(pageId) };
    }
    if (this.managerOpInFlight) return { ok: false, error: "Another manager operation is already pending." };

    const opId = this.nextOpId();
    const deleteId = `del_${this.localPeerId}_${opId}`;
    const epoch = this.state.clearWatermark.epoch;
    const detail = `${pageId}:${deleteId}`;

    this.managerOpInFlight = true;
    try {
      const receipt = await this.authorizeManagerOpAsyncFn({
        targetId: this.targetId,
        action: "page_delete",
        epoch,
        detail,
      });
      this.syncCertifiedManagerReceipts([receipt]);
      // M20-02 (v0.7.21): Verify epoch & page still match the authorized receipt!
      if (
        !this.canPeerClearAllFn(this.localPeerId) ||
        this.state.clearWatermark.epoch !== epoch ||
        this.state.pages.length <= 1 ||
        !this.state.pages.some((p) => p.id === pageId) ||
        receipt.epoch !== epoch ||
        receipt.detail !== detail
      ) {
        return { ok: false, error: "Page or board state changed concurrently during authorization. Please retry." };
      }
      const ok = this.deletePage(pageId, { opId, receipt });
      return ok ? { ok: true } : { ok: false, error: "Page state changed during authorization." };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onSyncErrorFn?.(this.localPeerId, msg, false);
      return { ok: false, error: msg };
    } finally {
      this.managerOpInFlight = false;
    }
  }

  public deletePage(
    pageId: string,
    preAuth?: { opId: string; receipt: CertifiedManagerReceipt }
  ): boolean {
    if (!this.canPeerClearAllFn(this.localPeerId)) return false;
    if (this.state.pages.length <= 1) return false;
    const idx = this.state.pages.findIndex((p) => p.id === pageId);
    if (idx < 0) return false;

    const opId = preAuth?.opId ?? this.nextOpId();
    this.rememberOpId(opId);
    const deleteId = `del_${this.localPeerId}_${opId}`;
    const detail = `${pageId}:${deleteId}`;
    if (preAuth && (preAuth.receipt.epoch !== this.state.clearWatermark.epoch || preAuth.receipt.detail !== detail)) {
      return false;
    }
    const proof = this.signLocalOperation({
      roleAtOp: "manager",
      epoch: this.state.clearWatermark.epoch,
      action: "page_delete",
      detail,
    });
    const managerReceipt =
      preAuth?.receipt ??
      this.obtainLocalManagerReceipt({
        action: "page_delete",
        epoch: this.state.clearWatermark.epoch,
        detail,
      });
    this.localIssuedPageDeleteIds.add(deleteId);

    this.state.deletedPages.set(pageId, {
      pageId,
      deletedByPeerId: this.localPeerId,
      deleteId,
      deletedAtMs: this.nowFn(),
      boardEpoch: this.state.clearWatermark.epoch,
      ...(proof ? { originProof: proof } : {}),
      ...(managerReceipt ? { managerReceipt } : {}),
    });
    this.state.pages.splice(idx, 1);
    this.state.confirmedPageIds.delete(pageId);
    this.state.pageClearWatermarks.delete(pageId);
    this.pruneSupersededShapes();
    this.undoStack = this.undoStack.filter((e) => this.state.shapesById.has(e.shapeId));
    this.redoStack = this.redoStack.filter((e) => this.state.shapesById.has(e.shapeId));

    const nextActive = this.state.pages[Math.max(0, idx - 1)].id;
    this.state.sharedActivePageRev += 1;
    this.state.sharedActivePageClock = `${this.state.sharedActivePageRev}:${this.localPeerId}:${opId}`;
    this.state.sharedActivePageTargetId = nextActive;
    this.state.sharedActivePageId = projectEffectivePageId(nextActive, this.state.pages);
    if (this.state.activePageId === pageId || this.followSharedPage) {
      this.state.activePageId = this.state.sharedActivePageId;
    }

    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.state.clearWatermark.epoch,
      opId,
      seq: this.seq,
      kind: "page_delete",
      pageId,
      deleteId,
      ...(proof ? { originProof: proof } : {}),
      ...(managerReceipt ? { managerReceipt } : {}),
      nextActivePageId: nextActive,
      pageNavRev: this.state.sharedActivePageRev,
      pageNavClock: this.state.sharedActivePageClock,
    });
    this.onChangeFn?.();
    return true;
  }

  public moveLocalLaser(pt: NormalizedPoint | null, color: string, nowMs?: number): void {
    const now = nowMs ?? this.nowFn();
    if (!this.canPeerAnnotateFn(this.localPeerId)) return;
    if (pt !== null && now - this.lastLaserSentAtMs < LASER_THROTTLE_MS) return;
    this.lastLaserSentAtMs = now;
    if (pt === null) {
      this.lasersByPeer.delete(this.localPeerId);
    } else {
      this.lasersByPeer.set(this.localPeerId, {
        peerId: this.localPeerId,
        displayName: this.localDisplayName,
        color: isValidColor(color) ? color : "#ef4444",
        targetId: this.targetId,
        pageId: this.state.activePageId,
        x: clamp01(pt.x),
        y: clamp01(pt.y),
        updatedAtMs: now,
      });
    }
    const opId = this.nextOpId();
    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.state.clearWatermark.epoch,
      opId,
      seq: this.seq,
      kind: "laser",
      pageId: this.state.activePageId,
      x: pt ? clamp01(pt.x) : 0,
      y: pt ? clamp01(pt.y) : 0,
      color: isValidColor(color) ? color : "#ef4444",
      displayName: this.localDisplayName,
      active: pt !== null,
    });
    this.onChangeFn?.();
  }

  public requestSnapshotSync(targetPeerId?: string): boolean {
    const opId = this.nextOpId();
    const syncRequestId = `sr_${opId}`;
    this.rememberOpId(opId);
    this.transfer.registerSyncRequest(syncRequestId, targetPeerId, this.nowFn());
    return this.emitWire(
      {
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.state.clearWatermark.epoch,
        opId,
        seq: this.seq,
        kind: "snapshot_request",
        syncRequestId,
        capVersion: COLLAB_CAPABILITY_VERSION,
        encodings: SUPPORTED_ENCODINGS,
        features: SUPPORTED_FEATURES,
      },
      targetPeerId
    );
  }

  public exportSnapshot(): CollabBoardSnapshot {
    const pageClearObj: Record<string, ClearWatermark> = {};
    for (const [pid, wm] of this.state.pageClearWatermarks.entries()) {
      pageClearObj[pid] = { ...wm };
    }
    const deletedPagesObj: Record<string, PageDeletionTombstone> = {};
    for (const [pid, tomb] of this.state.deletedPages.entries()) {
      deletedPagesObj[pid] = { ...tomb };
    }
    return {
      version: BOARD_EXPORT_VERSION,
      format: BOARD_EXPORT_FORMAT,
      targetId: this.targetId,
      clearEpoch: this.state.clearWatermark.epoch,
      clearId: this.state.clearWatermark.clearId,
      ...(this.state.clearWatermark.clearByPeerId
        ? { clearByPeerId: this.state.clearWatermark.clearByPeerId }
        : {}),
      ...(this.state.clearWatermark.originProof
        ? { clearOriginProof: this.state.clearWatermark.originProof }
        : {}),
      ...(this.state.clearWatermark.managerReceipt
        ? { clearManagerReceipt: this.state.clearWatermark.managerReceipt }
        : {}),
      pageClearWatermarks: pageClearObj,
      deletedPages: deletedPagesObj,
      pages: this.state.pages.map((p) => ({ ...p })),
      activePageId: this.state.sharedActivePageId,
      sharedActivePageTargetId: this.state.sharedActivePageTargetId,
      sharedActivePageRev: this.state.sharedActivePageRev,
      sharedActivePageClock: this.state.sharedActivePageClock,
      shapes: this.getAllShapes().map((s) => ({ ...s, points: s.points.map((p) => ({ ...p })) })),
    };
  }

  public exportJsonString(): string {
    return JSON.stringify(this.exportSnapshot(), null, 2);
  }

  private transmitSnapshot(
    snapshot: CollabBoardSnapshot,
    options: {
      inReplyToRequestId?: string;
      isBoardReplace?: boolean;
      targetPeerId?: string;
      logicalSessionId?: string;
      /** S24-C2 (v0.7.25): Force chunked `snapshot_chunk` transfer even <=20 KiB so receiver returns `snapshot_ack` */
      forceChunked?: boolean;
      /** M26-02 (v0.7.27): Protect active restore fallback transfer from 16-entry LRU eviction */
      protectedForRestore?: boolean;
    }
  ): { mode: "inline" | "chunked" | "skipped"; sendFailed?: boolean; transferId?: string; logicalSessionId?: string } {
    const serializedStandard = JSON.stringify(snapshot);
    const stdBytes = utf8ByteLength(serializedStandard);

    if (!options.forceChunked && stdBytes <= INLINE_SNAPSHOT_MAX_BYTES) {
      const opId = this.nextOpId();
      this.rememberOpId(opId);
      if (options.isBoardReplace) {
        this.emitWire(
          {
            v: COLLAB_PROTOCOL_VERSION,
            roomId: this.roomId,
            targetId: this.targetId,
            boardEpoch: snapshot.clearEpoch,
            clearId: snapshot.clearId,
            opId,
            seq: this.seq,
            kind: "board_replace",
            snapshot,
          },
          options.targetPeerId
        );
      } else {
        this.emitWire(
          {
            v: COLLAB_PROTOCOL_VERSION,
            roomId: this.roomId,
            targetId: this.targetId,
            boardEpoch: snapshot.clearEpoch,
            opId,
            seq: this.seq,
            kind: "snapshot_state",
            inReplyToRequestId: options.inReplyToRequestId,
            snapshot,
          },
          options.targetPeerId
        );
      }
      return { mode: "inline" };
    }

    const peerSupportsCompact = this.transfer.peerSupportsCompactEncoding(options.targetPeerId);
    let encoding: SnapshotWireEncoding;
    let payloadStr: string;
    let totalBytes: number;

    if (peerSupportsCompact) {
      encoding = "compact_v1";
      payloadStr = encodeSnapshotCompact(snapshot);
      totalBytes = utf8ByteLength(payloadStr);
      if (totalBytes > MAX_SNAPSHOT_TRANSFER_BYTES) return { mode: "skipped" };
    } else if (stdBytes <= MAX_BOARD_IMPORT_BYTES) {
      encoding = "json";
      payloadStr = serializedStandard;
      totalBytes = stdBytes;
    } else {
      this.onCompatibilityWarningFn?.(
        options.targetPeerId ?? "*",
        "legacy_peer_upgrade_required_for_large_board"
      );
      return { mode: "skipped" };
    }

    const chunks = splitStringByUtf8Bytes(payloadStr, MAX_SNAPSHOT_CHUNK_BYTES);
    if (chunks.length > MAX_SNAPSHOT_CHUNKS) {
      return { mode: "skipped" };
    }
    const transferId = `tx_${this.nextOpId()}`;
    const logicalSessionId =
      options.logicalSessionId ||
      options.inReplyToRequestId ||
      (options.isBoardReplace
        ? `replace_${snapshot.clearEpoch}_${snapshot.clearId || transferId}`
        : `sync_${options.targetPeerId ?? "*"}_${transferId}`);

    this.transfer.storeOutboundTransfer({
      transferId,
      logicalSessionId,
      targetPeerId: options.targetPeerId,
      inReplyToRequestId: options.inReplyToRequestId,
      isBoardReplace: Boolean(options.isBoardReplace),
      protectedForRestore: Boolean(options.protectedForRestore),
      encoding,
      totalBytes,
      chunks,
      ackedPeers: new Set(),
      createdAtMs: this.nowFn(),
    });

    let anySendFailed = false;
    for (let i = 0; i < chunks.length; i += 1) {
      const opId = this.nextOpId();
      this.rememberOpId(opId);
      const sentOk = this.emitWire(
        {
          v: COLLAB_PROTOCOL_VERSION,
          roomId: this.roomId,
          targetId: this.targetId,
          boardEpoch: snapshot.clearEpoch,
          opId,
          seq: this.seq,
          kind: "snapshot_chunk",
          transferId,
          inReplyToRequestId: options.inReplyToRequestId,
          isBoardReplace: Boolean(options.isBoardReplace),
          encoding,
          chunkIndex: i,
          totalChunks: chunks.length,
          totalBytes,
          data: chunks[i],
        },
        options.targetPeerId
      );
      if (!sentOk) anySendFailed = true;
    }
    return { mode: "chunked", sendFailed: anySendFailed, transferId, logicalSessionId };
  }

  /** P1-02 (v0.7.19): Server-first authorized JSON board replacement */
  public async importJsonStringAuthorized(
    rawJson: string
  ): Promise<{ ok: true; shapeCount: number } | { ok: false; error: string }> {
    if (!this.canPeerClearAllFn(this.localPeerId)) {
      return { ok: false, error: "Board management (Host/Co-host/Presenter) permission required to import/replace board." };
    }
    if (!this.authorizeManagerOpAsyncFn) {
      return this.importJsonString(rawJson);
    }
    if (this.managerOpInFlight) return { ok: false, error: "Another manager operation is already pending." };

    const opId = this.nextOpId();
    const nextEpoch = this.state.clearWatermark.epoch + 1;
    const nextClearId = `${nextEpoch}:${this.localPeerId}:${opId}`;

    this.managerOpInFlight = true;
    try {
      const receipt = await this.authorizeManagerOpAsyncFn({
        targetId: this.targetId,
        action: "board_clear",
        epoch: nextEpoch,
        detail: nextClearId,
      });
      this.syncCertifiedManagerReceipts([receipt]);
      if (
        !this.canPeerClearAllFn(this.localPeerId) ||
        this.state.clearWatermark.epoch + 1 !== nextEpoch ||
        receipt.epoch !== nextEpoch ||
        receipt.detail !== nextClearId
      ) {
        return { ok: false, error: "Board state changed concurrently during authorization. Please retry." };
      }
      return this.importJsonString(rawJson, { opId, receipt });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.onSyncErrorFn?.(this.localPeerId, msg, false);
      return { ok: false, error: msg };
    } finally {
      this.managerOpInFlight = false;
    }
  }

  public importJsonString(
    rawJson: string,
    preAuth?: { opId: string; receipt: CertifiedManagerReceipt }
  ): { ok: true; shapeCount: number } | { ok: false; error: string } {
    if (!this.canPeerClearAllFn(this.localPeerId)) {
      return { ok: false, error: "Board management (Host/Co-host/Presenter) permission required to import/replace board." };
    }
    if (utf8ByteLength(rawJson) > MAX_BOARD_IMPORT_BYTES) {
      return { ok: false, error: "Board JSON exceeds maximum 2 MiB size limit." };
    }
    if (rawJson.includes("__proto__") || rawJson.includes('"constructor"') || rawJson.includes('"prototype"')) {
      return { ok: false, error: "Unsafe keys detected in board JSON." };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      return { ok: false, error: "Invalid JSON syntax." };
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { ok: false, error: "Board JSON must be an object." };
    }
    const obj = parsed as Record<string, unknown>;
    if (obj.format !== BOARD_EXPORT_FORMAT || obj.version !== BOARD_EXPORT_VERSION) {
      return { ok: false, error: "Unsupported board JSON format or version." };
    }
    if (!Array.isArray(obj.shapes) || obj.shapes.length > MAX_OPS_PER_BOARD) {
      return { ok: false, error: "Invalid or oversized shapes list." };
    }
    const validPages: WhiteboardPageMeta[] = [];
    if (Array.isArray(obj.pages)) {
      for (const rawP of obj.pages.slice(0, MAX_PAGES_PER_WHITEBOARD)) {
        const cleanP = sanitizePageMetaStrict(rawP);
        if (!cleanP) return { ok: false, error: "Malformed page entry found in board JSON." };
        validPages.push(cleanP);
      }
    }
    if (validPages.length === 0) {
      validPages.push({ id: "page-1", title: "Page 1", createdAtMs: 0 });
    }
    const validPageIds = new Set(validPages.map((p) => p.id));

    const opId = preAuth?.opId ?? this.nextOpId();
    const nextEpoch = this.state.clearWatermark.epoch + 1;
    const nextClearId = `${nextEpoch}:${this.localPeerId}:${opId}`;
    if (preAuth && (preAuth.receipt.epoch !== nextEpoch || preAuth.receipt.detail !== nextClearId)) {
      return { ok: false, error: "Board state changed concurrently during authorization. Please retry." };
    }
    const proof = this.signLocalOperation({
      roleAtOp: "manager",
      epoch: nextEpoch,
      action: "board_clear",
      detail: nextClearId,
    });
    const managerReceipt =
      preAuth?.receipt ??
      this.obtainLocalManagerReceipt({
        action: "board_clear",
        epoch: nextEpoch,
        detail: nextClearId,
      });

    const importedShapes: BoardShapeItem[] = [];
    for (const rawSh of obj.shapes) {
      const sh = sanitizeShape(rawSh, this.localPeerId);
      if (!sh) return { ok: false, error: "Malformed shape entry found in board JSON." };
      if (!validPageIds.has(sh.pageId)) sh.pageId = validPages[0].id;
      sh.boardEpoch = nextEpoch;
      sh.boardClearId = nextClearId;
      sh.pageClearEpoch = 0;
      sh.pageClearId = "";
      sh.lastModifiedByPeerId = this.localPeerId;
      const cProof = this.signLocalOperation({
        roleAtOp: "author",
        epoch: nextEpoch,
        action: "shape_create",
        detail: `${sh.id}:${computeShapeContentDigest(sh)}`,
      });
      if (cProof) sh.createProof = cProof;
      importedShapes.push(sh);
    }

    const targetActive =
      typeof obj.activePageId === "string" && validPageIds.has(obj.activePageId)
        ? obj.activePageId
        : validPages[0].id;

    const nextShapesMap = new Map<string, BoardShapeItem>();
    for (const sh of importedShapes) {
      nextShapesMap.set(sh.id, sh);
      this.localIssuedShapeIds.add(sh.id);
    }
    const { shapesById: orderedMap, shapeOrder } = reconcileShapesConvergent({
      shapesMap: nextShapesMap,
      maxOps: MAX_OPS_PER_BOARD,
    });

    this.localIssuedClearIds.add(nextClearId);
    const nextNavRev = this.state.sharedActivePageRev + 1;
    this.state = {
      clearWatermark: {
        epoch: nextEpoch,
        clearId: nextClearId,
        clearByPeerId: this.localPeerId,
        ...(proof ? { originProof: proof } : {}),
        ...(managerReceipt ? { managerReceipt } : {}),
      },
      pageClearWatermarks: new Map(),
      deletedPages: new Map(),
      confirmedPageIds: new Set(validPages.map((p) => p.id)),
      pages: sortPagesCanonical(validPages),
      activePageId: targetActive,
      sharedActivePageId: targetActive,
      sharedActivePageTargetId: targetActive,
      sharedActivePageRev: nextNavRev,
      sharedActivePageClock: `${nextNavRev}:${this.localPeerId}:${opId}`,
      shapesById: orderedMap,
      shapeOrder,
      clearUndoRedo: true,
    };
    this.undoStack = [];
    this.redoStack = [];

    this.transmitSnapshot(this.exportSnapshot(), { isBoardReplace: true });
    this.onChangeFn?.();
    return { ok: true, shapeCount: importedShapes.length };
  }

  private commitValidatedSnapshot(
    fromPeerId: string,
    rawSnap: unknown,
    options: { isBoardReplace: boolean; inReplyToRequestId?: string; transferId?: string; isReplay?: boolean }
  ): {
    ok: true;
  } | {
    ok: false;
    reason: string;
    deferrable?: boolean;
    missingPeerId?: string;
    missingReceiptId?: string;
    missingPeerIds?: string[];
    missingReceiptIds?: string[];
  } {
    const authz = this.getPeerAuthz(fromPeerId);
    const isSolicited =
      Boolean(options.isReplay) ||
      this.transfer.canPeerReplyToSyncRequest(options.inReplyToRequestId, fromPeerId);
    if (!canPeerAcceptSnapshotEnvelope({ isBoardReplace: options.isBoardReplace, isSolicited, authz })) {
      return { ok: false, reason: "unauthorized_snapshot_envelope" };
    }

    const staged = validateAndStageSnapshot({
      current: this.state,
      localPeerId: this.localPeerId,
      hasReceivedInitialSync: this.hasReceivedInitialSync,
      followSharedPage: this.followSharedPage,
      expectedTargetId: this.targetId,
      fromPeerId,
      rawSnap,
      isBoardReplace: options.isBoardReplace,
      authz,
      originCallbacks: this.getOriginCallbacks(),
      localIssuedShapeIds: this.localIssuedShapeIds,
      localIssuedShapeRevs: this.localIssuedShapeRevs,
      localIssuedClearIds: this.localIssuedClearIds,
      localIssuedPageDeleteIds: this.localIssuedPageDeleteIds,
    });
    if (!staged.ok) {
      const mPeers = staged.missingPeerIds ?? (staged.missingPeerId ? [staged.missingPeerId] : []);
      const mReceipts = staged.missingReceiptIds ?? (staged.missingReceiptId ? [staged.missingReceiptId] : []);
      if (staged.deferrable && !options.isReplay) {
        if (this.deferredSnapshots.length >= MAX_DEFERRED_SNAPSHOTS) {
          this.deferredSnapshots.shift();
        }
        this.deferredSnapshots.push({
          fromPeerId,
          rawSnap,
          isBoardReplace: options.isBoardReplace,
          inReplyToRequestId: options.inReplyToRequestId,
          transferId: options.transferId,
          missingPeerIds: mPeers,
          missingReceiptIds: mReceipts,
          requestedPeerIds: new Set(mPeers),
          requestedReceiptIds: new Set(mReceipts),
          receivedAtMs: this.nowFn(),
        });
        if (mPeers.length > 0 || mReceipts.length > 0) {
          this.onMissingCredentialsNeededFn?.({
            peerIds: mPeers,
            receiptIds: mReceipts,
          });
        }
      }
      return {
        ok: false,
        reason: staged.reason,
        deferrable: staged.deferrable,
        missingPeerId: mPeers[0],
        missingReceiptId: mReceipts[0],
        missingPeerIds: mPeers,
        missingReceiptIds: mReceipts,
      };
    }

    this.state = staged.next;
    if (staged.overflowShapes.length > 0) {
      this.archiveOverflowShapes(staged.overflowShapes);
    }
    if (staged.next.clearUndoRedo) {
      this.undoStack = [];
      this.redoStack = [];
    }
    if (!options.isBoardReplace && options.inReplyToRequestId) {
      this.transfer.markPeerRespondedToSyncRequest(options.inReplyToRequestId, fromPeerId);
    }
    this.transfer.clearPeerResync(fromPeerId);
    this.hasReceivedInitialSync = true;
    this.onSyncCompletedFn?.();
    this.onChangeFn?.();
    return { ok: true };
  }

  private applyPageNavUpdate(
    targetPageId: string,
    rev: number | undefined,
    clock: string | undefined,
    forceProjectCurrent = false
  ): void {
    const incReg: PageNavRegister = {
      rev: typeof rev === "number" && Number.isFinite(rev) ? Math.floor(rev) : this.state.sharedActivePageRev + 1,
      clock: typeof clock === "string" ? sanitizeLabel(clock, 128) : `${this.state.sharedActivePageRev + 1}:${targetPageId}`,
      targetPageId,
    };
    const curReg: PageNavRegister = {
      rev: this.state.sharedActivePageRev,
      clock: this.state.sharedActivePageClock,
      targetPageId: this.state.sharedActivePageTargetId || this.state.sharedActivePageId,
    };
    if (comparePageNavRegister(incReg, curReg) > 0) {
      this.state.sharedActivePageRev = incReg.rev;
      this.state.sharedActivePageClock = incReg.clock;
      this.state.sharedActivePageTargetId = incReg.targetPageId;
    }
    this.state.sharedActivePageId = projectEffectivePageId(this.state.sharedActivePageTargetId, this.state.pages);
    if (this.followSharedPage || forceProjectCurrent) {
      this.state.activePageId = this.state.sharedActivePageId;
    } else {
      this.state.activePageId = projectEffectivePageId(this.state.activePageId, this.state.pages);
    }
  }

  public applyRemotePayload(fromPeerId: string, rawJson: string, nowMs?: number): boolean {
    return this.applyRemotePayloadInternal(fromPeerId, rawJson, nowMs ?? this.nowFn(), null);
  }

  /**
   * M20-01 (v0.7.21): Always retains a live manager op while waiting for keys or receipts,
   * even across multiple partial replays (`syncCertifiedPeerKeys` before `syncCertifiedManagerReceipts`).
   */
  private deferLiveManagerOp(params: {
    opId: string;
    fromPeerId: string;
    rawJson: string;
    missingPeerId?: string;
    missingReceiptId?: string;
    receivedAtMs: number;
    existingEntry: DeferredLiveOpEntry | null;
  }): void {
    const mPeers = params.missingPeerId ? [params.missingPeerId] : [];
    const mReceipts = params.missingReceiptId ? [params.missingReceiptId] : [];
    if (params.existingEntry) {
      const entry = params.existingEntry;
      const newPeers = mPeers.filter((id) => !entry.requestedPeerIds.has(id));
      const newReceipts = mReceipts.filter((id) => !entry.requestedReceiptIds.has(id));
      for (const id of newPeers) entry.requestedPeerIds.add(id);
      for (const id of newReceipts) entry.requestedReceiptIds.add(id);
      entry.missingPeerIds = mPeers;
      entry.missingReceiptIds = mReceipts;
      this.deferredLiveOps.push(entry);
      if (newPeers.length > 0 || newReceipts.length > 0) {
        this.onMissingCredentialsNeededFn?.({ peerIds: newPeers, receiptIds: newReceipts });
      }
      return;
    }

    if (this.deferredLiveOps.some((e) => e.opId === params.opId && e.fromPeerId === params.fromPeerId)) {
      return;
    }
    if (this.deferredLiveOps.length >= MAX_DEFERRED_SNAPSHOTS * 2) {
      this.deferredLiveOps.shift();
    }
    this.deferredLiveOps.push({
      opId: params.opId,
      fromPeerId: params.fromPeerId,
      rawJson: params.rawJson,
      missingPeerIds: mPeers,
      missingReceiptIds: mReceipts,
      requestedPeerIds: new Set(mPeers),
      requestedReceiptIds: new Set(mReceipts),
      receivedAtMs: params.receivedAtMs,
    });
    if (mPeers.length > 0 || mReceipts.length > 0) {
      this.onMissingCredentialsNeededFn?.({ peerIds: mPeers, receiptIds: mReceipts });
    }
  }

  private applyRemotePayloadInternal(
    fromPeerId: string,
    rawJson: string,
    now: number,
    replayEntry: DeferredLiveOpEntry | null
  ): boolean {
    if (!fromPeerId || fromPeerId === this.localPeerId) return false;
    this.transfer.pruneExpired(now);

    let msg: CollabWireMessage;
    try {
      msg = JSON.parse(rawJson) as CollabWireMessage;
    } catch {
      return false;
    }
    const isChunkMsg =
      msg?.kind === "snapshot_chunk" ||
      msg?.kind === "snapshot_ack" ||
      msg?.kind === "shape_add_batch" ||
      msg?.kind === "shape_batch_ack";
    if (!replayEntry && !this.checkPeerRateLimit(fromPeerId, now, isChunkMsg)) return false;

    if (
      !msg ||
      typeof msg !== "object" ||
      msg.v !== COLLAB_PROTOCOL_VERSION ||
      msg.roomId !== this.roomId ||
      msg.targetId !== this.targetId ||
      typeof msg.boardEpoch !== "number" ||
      !Number.isFinite(msg.boardEpoch) ||
      typeof msg.opId !== "string"
    ) {
      return false;
    }

    this.knownRemotePeers.add(fromPeerId);
    const authz = this.getPeerAuthz(fromPeerId);

    if (msg.kind === "collab_hello") {
      if (typeof msg.capVersion === "number" && Array.isArray(msg.encodings)) {
        this.transfer.recordPeerCapabilities(fromPeerId, msg.capVersion, msg.encodings, msg.features);
      }
      return true;
    }

    if (msg.kind === "laser") {
      if (!authz.canAnnotate) return false;
      if (!msg.active) {
        this.lasersByPeer.delete(fromPeerId);
      } else {
        this.lasersByPeer.set(fromPeerId, {
          peerId: fromPeerId,
          displayName: sanitizeLabel(msg.displayName, 40) || fromPeerId.slice(0, 8),
          color: isValidColor(msg.color) ? msg.color : "#ef4444",
          targetId: this.targetId,
          pageId: sanitizeLabel(msg.pageId, 80) || this.state.activePageId,
          x: clamp01(msg.x),
          y: clamp01(msg.y),
          updatedAtMs: now,
        });
      }
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "snapshot_request") {
      if (typeof msg.capVersion === "number" && Array.isArray(msg.encodings)) {
        this.transfer.recordPeerCapabilities(fromPeerId, msg.capVersion, msg.encodings, msg.features);
      } else {
        this.transfer.recordPeerCapabilities(fromPeerId, 1, ["json"], []);
      }
      if (!this.canPeerAnnotateFn(this.localPeerId) && !this.canPeerClearAllFn(this.localPeerId)) {
        return true;
      }
      if (
        this.state.shapeOrder.length > 0 ||
        this.state.clearWatermark.epoch > 1 ||
        this.state.pages.length > 1 ||
        this.state.pageClearWatermarks.size > 0 ||
        this.state.deletedPages.size > 0 ||
        this.state.sharedActivePageRev > 0
      ) {
        this.transmitSnapshot(this.exportSnapshot(), {
          inReplyToRequestId: msg.syncRequestId,
          targetPeerId: fromPeerId,
        });
      }
      return true;
    }

    if (msg.kind === "shape_batch_ack") {
      const outBatch = this.outboundRestoreBatches.get(msg.batchId);
      if (!outBatch) return true;
      if (msg.rejected) {
        // M22-02 & M28-03 (v0.7.29): Record rejection per peer and settle uniformly without freezing queued legacy peers!
        const reason = msg.reason ?? "restore_batch_rejected";
        outBatch.failedPeers.set(fromPeerId, reason);
        if (!outBatch.errorNotified) {
          outBatch.errorNotified = true;
          this.onSyncErrorFn?.(fromPeerId, reason, false);
        }
        if (reason === "receiver_shape_limit_overflow") {
          this.requestSnapshotSync(fromPeerId);
        }
        this.settleOutboundRestoreBatch(msg.batchId, outBatch);
        this.pumpQueuedLegacyFallbacks();
        this.onChangeFn?.();
        return true;
      }
      if (msg.complete) {
        outBatch.ackedPeers.add(fromPeerId);
        // M22-03 & M28-03 (v0.7.29): Unified batch settlement across expected modern + legacy peers!
        this.settleOutboundRestoreBatch(msg.batchId, outBatch);
        this.onChangeFn?.();
        return true;
      }
      if (Array.isArray(msg.missingIndices) && msg.missingIndices.length > 0) {
        outBatch.lastSentAtMs = now;
        this.emitRestoreBatchChunks(outBatch, msg.missingIndices, fromPeerId);
      }
      return true;
    }

    if (msg.kind === "snapshot_ack") {
      const outTx = this.transfer.getOutboundTransfer(msg.transferId);
      if (!outTx) return true;
      if (msg.complete) {
        this.transfer.recordOutboundAck(msg.transferId, fromPeerId);
        // S24-C1 & M27-01 (v0.7.28): Only complete a legacy fallback peer when `logicalSessionId` matches!
        for (const [bid, outBatch] of Array.from(this.outboundRestoreBatches.entries())) {
          if (
            outBatch.legacyFallbackPeers.has(fromPeerId) &&
            outBatch.legacyFallbackSessionByPeer.get(fromPeerId) === outTx.logicalSessionId
          ) {
            outBatch.ackedPeers.add(fromPeerId);
            outBatch.legacyFallbackTransferIdByPeer.delete(fromPeerId);
            outBatch.deferredLegacyRetryAtByPeer.delete(fromPeerId);
            this.settleOutboundRestoreBatch(bid, outBatch);
            this.onChangeFn?.();
          }
        }
        // M26-02 (v0.7.27): Free active slot immediately dispatches next queued legacy peer!
        this.pumpQueuedLegacyFallbacks();
        return true;
      }
      if (msg.deferred) {
        // S26-C2 (v0.7.27): Receiver deferred snapshot while fetching keys/receipts -> keep transfer & batch alive!
        this.transfer.extendOutboundTransferLease(msg.transferId, now);
        for (const outBatch of this.outboundRestoreBatches.values()) {
          if (outBatch.legacyFallbackSessionByPeer.get(fromPeerId) === outTx.logicalSessionId) {
            outBatch.lastSentAtMs = now;
          }
        }
        return true;
      }
      if (msg.rejected) {
        const reason = msg.reason ?? "rejected";
        // S27-C2 & M28-03 (v0.7.29): Legacy v0.7.20 `missing_key_or_receipt` retry using the SHARED
        // logical-session retry & byte budget in CollabTransferManager (shared with normal NACKs)!
        if (reason === "missing_key_or_receipt") {
          let handledAsDeferredRetry = false;
          for (const outBatch of this.outboundRestoreBatches.values()) {
            if (
              outBatch.status === "pending" &&
              outBatch.legacyFallbackSessionByPeer.get(fromPeerId) === outTx.logicalSessionId
            ) {
              const budget = this.transfer.consumeLogicalSessionRetryBudget({
                logicalSessionId: outTx.logicalSessionId,
                fromPeerId,
                transferBytes: outTx.totalBytes,
                reason,
                nowMs: now,
              });
              // Always release & remove the rejected old transfer so active slots & cache never leak!
              this.transfer.releaseProtectedOutboundTransfer(msg.transferId);
              this.transfer.deleteOutboundTransfer(msg.transferId);
              outBatch.legacyFallbackTransferIdByPeer.delete(fromPeerId);
              if (budget.allowed) {
                outBatch.deferredLegacyRetryAtByPeer.set(fromPeerId, now + 2000);
                outBatch.lastSentAtMs = now;
                handledAsDeferredRetry = true;
              }
            }
          }
          if (handledAsDeferredRetry) {
            this.pumpQueuedLegacyFallbacks();
            return true;
          }
        }
        // P2-03 (v0.7.17): Enforce retry ceiling across the stable logicalSessionId!
        const nackRes = this.transfer.recordOutboundNack(msg.transferId, fromPeerId, reason, now);
        if (nackRes.shouldRetransmit) {
          const matchingBatch = Array.from(this.outboundRestoreBatches.values()).find(
            (b) => b.status === "pending" && b.legacyFallbackSessionByPeer.get(fromPeerId) === outTx.logicalSessionId
          );
          const isRestoreFallback = Boolean(matchingBatch);
          const txRes = this.transmitSnapshot(
            matchingBatch?.fallbackSnapshot ?? this.exportSnapshot(),
            {
              inReplyToRequestId: outTx.inReplyToRequestId,
              isBoardReplace: outTx.isBoardReplace,
              targetPeerId: fromPeerId,
              logicalSessionId: nackRes.logicalSessionId,
              forceChunked: isRestoreFallback,
              protectedForRestore: isRestoreFallback,
            }
          );
          if (matchingBatch && txRes.transferId) {
            matchingBatch.legacyFallbackTransferIdByPeer.set(fromPeerId, txRes.transferId);
          }
        } else {
          this.transfer.releaseProtectedOutboundTransfer(msg.transferId);
          this.transfer.deleteOutboundTransfer(msg.transferId);
          for (const [bid, outBatch] of Array.from(this.outboundRestoreBatches.entries())) {
            if (outBatch.legacyFallbackSessionByPeer.get(fromPeerId) === outTx.logicalSessionId) {
              outBatch.failedPeers.set(fromPeerId, reason);
              outBatch.legacyFallbackTransferIdByPeer.delete(fromPeerId);
              outBatch.deferredLegacyRetryAtByPeer.delete(fromPeerId);
              outBatch.errorNotified = true;
              this.settleOutboundRestoreBatch(bid, outBatch);
              this.onChangeFn?.();
            }
          }
          this.pumpQueuedLegacyFallbacks();
          this.onSyncErrorFn?.(fromPeerId, reason, nackRes.retryable);
        }
        return true;
      }
      if (Array.isArray(msg.missingIndices)) {
        const toResend = msg.missingIndices.slice(0, MAX_SNAPSHOT_CHUNKS);
        for (const idx of toResend) {
          if (typeof idx === "number" && idx >= 0 && idx < outTx.chunks.length) {
            const resendOpId = this.nextOpId();
            this.rememberOpId(resendOpId);
            this.emitWire(
              {
                v: COLLAB_PROTOCOL_VERSION,
                roomId: this.roomId,
                targetId: this.targetId,
                boardEpoch: this.state.clearWatermark.epoch,
                opId: resendOpId,
                seq: this.seq,
                kind: "snapshot_chunk",
                transferId: outTx.transferId,
                inReplyToRequestId: outTx.inReplyToRequestId,
                isBoardReplace: outTx.isBoardReplace,
                encoding: outTx.encoding,
                chunkIndex: idx,
                totalChunks: outTx.chunks.length,
                totalBytes: outTx.totalBytes,
                data: outTx.chunks[idx],
              },
              fromPeerId
            );
          }
        }
      }
      return true;
    }

    if (!replayEntry && !this.rememberOpId(msg.opId)) return false;

    if (msg.kind === "snapshot_chunk") {
      const isSolicited = this.transfer.canPeerReplyToSyncRequest(msg.inReplyToRequestId, fromPeerId);
      if (!canPeerAcceptSnapshotEnvelope({ isBoardReplace: Boolean(msg.isBoardReplace), isSolicited, authz })) {
        return false;
      }
      const res = this.transfer.receiveChunk({
        fromPeerId,
        transferId: msg.transferId,
        inReplyToRequestId: msg.inReplyToRequestId,
        isBoardReplace: Boolean(msg.isBoardReplace),
        encoding: msg.encoding === "compact_v1" ? "compact_v1" : "json",
        chunkIndex: msg.chunkIndex,
        totalChunks: msg.totalChunks,
        totalBytes: msg.totalBytes,
        data: msg.data,
        nowMs: now,
      });
      if (res.status === "buffered") return true;

      if (res.status === "invalid") {
        const reason = res.reason ?? "invalid_transfer";
        if (res.transfer) {
          const nackOpId = this.nextOpId();
          this.rememberOpId(nackOpId);
          this.emitWire(
            {
              v: COLLAB_PROTOCOL_VERSION,
              roomId: this.roomId,
              targetId: this.targetId,
              boardEpoch: this.state.clearWatermark.epoch,
              opId: nackOpId,
              seq: this.seq,
              kind: "snapshot_ack",
              transferId: res.transfer.transferId,
              inReplyToRequestId: res.transfer.inReplyToRequestId,
              complete: false,
              rejected: true,
              reason,
            },
            fromPeerId
          );
          if (isRetryableSyncRejectionReason(reason)) {
            const sched = this.transfer.schedulePeerResync(fromPeerId, reason, now);
            if (sched.exhausted) {
              this.onSyncErrorFn?.(fromPeerId, reason, true);
            }
          } else {
            this.onSyncErrorFn?.(fromPeerId, reason, false);
          }
        }
        return false;
      }

      const decoded = decodeSnapshotWire(res.fullJson!, res.transfer!.encoding);
      const commitRes: { ok: true } | { ok: false; reason: string; deferrable?: boolean } =
        decoded !== null
          ? this.commitValidatedSnapshot(fromPeerId, decoded, {
              isBoardReplace: res.transfer!.isBoardReplace,
              inReplyToRequestId: res.transfer!.inReplyToRequestId,
              transferId: res.transfer!.transferId,
            })
          : { ok: false, reason: "decode_failed", deferrable: false };

      const ackOpId = this.nextOpId();
      this.rememberOpId(ackOpId);
      // S26-C2 (v0.7.27): Emit `deferred: true` (NOT `rejected: true`) when snapshot is safely deferred awaiting credentials!
      this.emitWire(
        {
          v: COLLAB_PROTOCOL_VERSION,
          roomId: this.roomId,
          targetId: this.targetId,
          boardEpoch: this.state.clearWatermark.epoch,
          opId: ackOpId,
          seq: this.seq,
          kind: "snapshot_ack",
          transferId: res.transfer!.transferId,
          inReplyToRequestId: res.transfer!.inReplyToRequestId,
          complete: commitRes.ok,
          ...(!commitRes.ok && commitRes.deferrable
            ? { deferred: true, reason: commitRes.reason }
            : !commitRes.ok
              ? { rejected: true, reason: commitRes.reason }
              : {}),
        },
        fromPeerId
      );
      if (!commitRes.ok && !commitRes.deferrable) {
        if (isRetryableSyncRejectionReason(commitRes.reason)) {
          const sched = this.transfer.schedulePeerResync(fromPeerId, commitRes.reason, now);
          if (sched.exhausted) {
            this.onSyncErrorFn?.(fromPeerId, commitRes.reason, true);
          }
        } else {
          this.onSyncErrorFn?.(fromPeerId, commitRes.reason, false);
        }
      }
      return commitRes.ok;
    }

    if (msg.kind === "board_replace") {
      return this.commitValidatedSnapshot(fromPeerId, msg.snapshot, { isBoardReplace: true }).ok;
    }

    if (msg.kind === "snapshot_state") {
      return this.commitValidatedSnapshot(fromPeerId, msg.snapshot, {
        isBoardReplace: false,
        inReplyToRequestId: msg.inReplyToRequestId,
      }).ok;
    }

    if (msg.boardEpoch < this.state.clearWatermark.epoch) {
      return false;
    }

    if (msg.kind === "board_clear") {
      if (!authz.canClearAll) return false;
      const receipt = sanitizeManagerReceipt(msg.managerReceipt);
      if (this.requireReceiptForDirectOps) {
        const expectedEpoch = msg.pageId ? (typeof msg.pageClearEpoch === "number" ? Math.floor(msg.pageClearEpoch) : 1) : Math.floor(msg.boardEpoch);
        const expectedClearId = msg.pageId
          ? (typeof msg.pageClearId === "string" && msg.pageClearId ? sanitizeLabel(msg.pageClearId, 128) : `${msg.pageClearEpoch ?? 1}:${fromPeerId}:${msg.opId}`)
          : (typeof msg.clearId === "string" && msg.clearId ? sanitizeLabel(msg.clearId, 128) : `${msg.boardEpoch}:${fromPeerId}:${msg.opId}`);
        const check = verifyManagerOpInSnapshot({
          localPeerId: this.localPeerId,
          fromPeerId,
          fromAuthz: authz,
          originActorId: fromPeerId,
          epoch: expectedEpoch,
          action: msg.pageId ? "page_clear" : "board_clear",
          detail: msg.pageId ? `${msg.pageId}:${expectedClearId}` : expectedClearId,
          originProof: typeof msg.originProof === "string" ? sanitizeLabel(msg.originProof, MAX_ORIGIN_PROOF_CHARS) : undefined,
          embeddedReceipt: receipt,
          localIssuedCheck: () => false,
          callbacks: this.getOriginCallbacks(),
        });
        if (check.status === "missing_key_or_receipt") {
          this.deferLiveManagerOp({
            opId: msg.opId,
            fromPeerId,
            rawJson,
            missingPeerId: check.missingPeerId,
            missingReceiptId: check.missingReceiptId,
            receivedAtMs: replayEntry?.receivedAtMs ?? now,
            existingEntry: replayEntry,
          });
          return false;
        }
        if (check.status !== "ok") return false;
      }
      if (msg.pageId) {
        const incPageWm: ClearWatermark = {
          epoch: typeof msg.pageClearEpoch === "number" ? Math.floor(msg.pageClearEpoch) : 1,
          clearId:
            typeof msg.pageClearId === "string" && msg.pageClearId
              ? sanitizeLabel(msg.pageClearId, 128)
              : `${msg.pageClearEpoch ?? 1}:${fromPeerId}:${msg.opId}`,
          clearByPeerId: fromPeerId,
          ...(typeof msg.originProof === "string"
            ? { originProof: sanitizeLabel(msg.originProof, MAX_ORIGIN_PROOF_CHARS) }
            : {}),
          ...(receipt ? { managerReceipt: receipt } : {}),
        };
        const curPageWm = this.getPageClearWatermark(msg.pageId);
        if (compareWatermarks(incPageWm, curPageWm) <= 0) return false;
        this.state.pageClearWatermarks.set(msg.pageId, incPageWm);
        this.pruneSupersededShapes();
        this.undoStack = this.undoStack.filter((e) => this.state.shapesById.has(e.shapeId));
        this.redoStack = this.redoStack.filter((e) => this.state.shapesById.has(e.shapeId));
        this.onChangeFn?.();
        return true;
      }

      const incWm: ClearWatermark = {
        epoch: Math.floor(msg.boardEpoch),
        clearId:
          typeof msg.clearId === "string" && msg.clearId
            ? sanitizeLabel(msg.clearId, 128)
            : `${msg.boardEpoch}:${fromPeerId}:${msg.opId}`,
        clearByPeerId: fromPeerId,
        ...(typeof msg.originProof === "string"
          ? { originProof: sanitizeLabel(msg.originProof, MAX_ORIGIN_PROOF_CHARS) }
          : {}),
        ...(receipt ? { managerReceipt: receipt } : {}),
      };
      if (compareWatermarks(incWm, this.state.clearWatermark) <= 0) return false;
      this.state.clearWatermark = incWm;
      this.state.pageClearWatermarks.clear();
      this.pruneSupersededShapes();
      this.undoStack = this.undoStack.filter((e) => this.state.shapesById.has(e.shapeId));
      this.redoStack = this.redoStack.filter((e) => this.state.shapesById.has(e.shapeId));
      this.onChangeFn?.();
      return true;
    }

    if (!authz.canAnnotate) return false;

    if (msg.kind === "shape_add_batch") {
      if (!Array.isArray(msg.shapes) || msg.shapes.length === 0 || msg.shapes.length > 100) {
        return false;
      }
      const validPageIds = new Set(this.state.pages.map((p) => p.id));
      const working = new Map<string, BoardShapeItem>(this.state.shapesById);
      let insertedAny = false;
      let unhandledInChunk = 0;

      // M22-02 (v0.7.23): NEVER truncate early at MAX_OPS_PER_BOARD!
      // Stage ALL valid incoming shapes, run symmetric `reconcileShapesConvergent`, and archive ALL displaced/excess shapes!
      for (const rawSh of msg.shapes) {
        const sh = sanitizeShape(rawSh, fromPeerId);
        if (!sh) {
          unhandledInChunk += 1;
          continue;
        }
        sh.deleted = false;
        sh.deletedByPeerId = undefined;
        sh.lastModifiedByPeerId = fromPeerId;
        sh.originOpId = sh.originOpId || msg.opId;
        sh.rev = 1;
        sh.boardEpoch = msg.boardEpoch;
        if (typeof msg.boardClearId === "string") sh.boardClearId = sanitizeLabel(msg.boardClearId, 128);
        if (typeof msg.pageClearEpoch === "number") sh.pageClearEpoch = Math.floor(msg.pageClearEpoch);
        if (typeof msg.pageClearId === "string") sh.pageClearId = sanitizeLabel(msg.pageClearId, 128);
        if (
          isShapeSuperseded(
            sh,
            this.state.clearWatermark,
            this.state.pageClearWatermarks,
            this.state.deletedPages,
            validPageIds
          )
        ) {
          unhandledInChunk += 1;
          continue;
        }
        if (working.has(sh.id)) continue;
        working.set(sh.id, sh);
        insertedAny = true;
      }

      let archivedInChunk = 0;
      if (insertedAny) {
        const ordered = reconcileShapesConvergent({
          shapesMap: working,
          maxOps: MAX_OPS_PER_BOARD,
        });
        this.state.shapesById = ordered.shapesById;
        this.state.shapeOrder = ordered.shapeOrder;
        if (ordered.overflowShapes.length > 0) {
          archivedInChunk = ordered.overflowShapes.length;
          this.archiveOverflowShapes(ordered.overflowShapes);
        }
        this.onChangeFn?.();
      }

      const bKey = `${fromPeerId}:${msg.batchId}`;
      let inc = this.incomingRestoreBatches.get(bKey);
      if (!inc) {
        inc = {
          batchId: msg.batchId,
          fromPeerId,
          totalBatches: Math.max(1, Math.floor(msg.totalBatches)),
          receivedIndices: new Set(),
          archivedOverflowCount: 0,
          unhandledShapeCount: 0,
          lastActivityAtMs: now,
        };
        this.incomingRestoreBatches.set(bKey, inc);
      }
      inc.receivedIndices.add(Math.floor(msg.batchIndex));
      inc.archivedOverflowCount += archivedInChunk;
      inc.unhandledShapeCount += unhandledInChunk;
      inc.lastActivityAtMs = now;

      if (inc.receivedIndices.size >= inc.totalBatches) {
        this.incomingRestoreBatches.delete(bKey);
        const ackOpId = this.nextOpId();
        this.rememberOpId(ackOpId);
        // M22-02 (v0.7.23): Only send clean `complete: true` when ALL shapes fit cleanly with zero overflow or rejections!
        if (inc.unhandledShapeCount > 0) {
          this.emitWire(
            {
              v: COLLAB_PROTOCOL_VERSION,
              roomId: this.roomId,
              targetId: this.targetId,
              boardEpoch: this.state.clearWatermark.epoch,
              opId: ackOpId,
              seq: this.seq,
              kind: "shape_batch_ack",
              batchId: msg.batchId,
              complete: false,
              rejected: true,
              reason: "batch_shapes_rejected",
              archivedOverflowCount: inc.archivedOverflowCount,
            },
            fromPeerId
          );
        } else if (inc.archivedOverflowCount > 0) {
          this.emitWire(
            {
              v: COLLAB_PROTOCOL_VERSION,
              roomId: this.roomId,
              targetId: this.targetId,
              boardEpoch: this.state.clearWatermark.epoch,
              opId: ackOpId,
              seq: this.seq,
              kind: "shape_batch_ack",
              batchId: msg.batchId,
              complete: false,
              rejected: true,
              reason: "receiver_shape_limit_overflow",
              archivedOverflowCount: inc.archivedOverflowCount,
            },
            fromPeerId
          );
        } else {
          this.emitWire(
            {
              v: COLLAB_PROTOCOL_VERSION,
              roomId: this.roomId,
              targetId: this.targetId,
              boardEpoch: this.state.clearWatermark.epoch,
              opId: ackOpId,
              seq: this.seq,
              kind: "shape_batch_ack",
              batchId: msg.batchId,
              complete: true,
            },
            fromPeerId
          );
        }
      }
      return true;
    }

    if (msg.kind === "shape_add") {
      if (this.state.shapeOrder.length >= MAX_OPS_PER_BOARD) {
        return false;
      }
      const sh = sanitizeShape(msg.shape, fromPeerId);
      if (!sh) return false;
      sh.deleted = false;
      sh.deletedByPeerId = undefined;
      sh.lastModifiedByPeerId = fromPeerId;
      sh.originOpId = msg.opId;
      sh.rev = 1;
      sh.boardEpoch = msg.boardEpoch;
      if (typeof msg.boardClearId === "string") sh.boardClearId = sanitizeLabel(msg.boardClearId, 128);
      if (typeof msg.pageClearEpoch === "number") sh.pageClearEpoch = Math.floor(msg.pageClearEpoch);
      if (typeof msg.pageClearId === "string") sh.pageClearId = sanitizeLabel(msg.pageClearId, 128);

      const validPageIds = new Set(this.state.pages.map((p) => p.id));
      if (
        isShapeSuperseded(
          sh,
          this.state.clearWatermark,
          this.state.pageClearWatermarks,
          this.state.deletedPages,
          validPageIds
        )
      ) {
        return false;
      }
      if (this.state.shapesById.has(sh.id)) {
        return false;
      }
      this.state.shapesById.set(sh.id, sh);
      const ordered = reconcileShapesConvergent({
        shapesMap: this.state.shapesById,
        maxOps: MAX_OPS_PER_BOARD,
      });
      this.state.shapesById = ordered.shapesById;
      this.state.shapeOrder = ordered.shapeOrder;
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "shape_set_deleted") {
      const sh = this.state.shapesById.get(msg.shapeId);
      if (!sh) return false;
      if (!canPeerMutateShapeDeletion(fromPeerId, sh.authorPeerId, authz)) {
        return false;
      }
      if (this.requireReceiptForDirectOps && sh.authorPeerId !== fromPeerId) {
        const incRevCheck = typeof msg.shapeRev === "number" ? Math.floor(msg.shapeRev) : (sh.rev ?? 1) + 1;
        const receipt = sanitizeManagerReceipt(msg.managerReceipt);
        const check = verifyManagerOpInSnapshot({
          localPeerId: this.localPeerId,
          fromPeerId,
          fromAuthz: authz,
          originActorId: fromPeerId,
          epoch: Math.floor(msg.boardEpoch),
          action: "shape_mutate",
          detail: `${msg.shapeId}:${incRevCheck}:${msg.deleted ? 1 : 0}`,
          originProof: typeof msg.originProof === "string" ? sanitizeLabel(msg.originProof, MAX_ORIGIN_PROOF_CHARS) : undefined,
          embeddedReceipt: receipt,
          localIssuedCheck: () => false,
          callbacks: this.getOriginCallbacks(),
        });
        if (check.status === "missing_key_or_receipt") {
          this.deferLiveManagerOp({
            opId: msg.opId,
            fromPeerId,
            rawJson,
            missingPeerId: check.missingPeerId,
            missingReceiptId: check.missingReceiptId,
            receivedAtMs: replayEntry?.receivedAtMs ?? now,
            existingEntry: replayEntry,
          });
          return false;
        }
        if (check.status !== "ok") return false;
      }
      const curTuple: ShapeVersionTuple = {
        rev: sh.rev ?? 1,
        deleted: Boolean(sh.deleted),
        originOpId: sh.originOpId ?? "",
        lastModifiedByPeerId: sh.lastModifiedByPeerId ?? sh.authorPeerId,
      };
      const incRev = typeof msg.shapeRev === "number" ? Math.floor(msg.shapeRev) : curTuple.rev + 1;
      const incTuple: ShapeVersionTuple = {
        rev: incRev,
        deleted: Boolean(msg.deleted),
        originOpId: msg.opId,
        lastModifiedByPeerId: fromPeerId,
      };
      if (compareShapeVersions(incTuple, curTuple) <= 0) {
        return false;
      }
      sh.deleted = incTuple.deleted;
      sh.rev = incTuple.rev;
      sh.lastModifiedByPeerId = fromPeerId;
      sh.originOpId = msg.opId;
      sh.originProof =
        typeof msg.originProof === "string"
          ? sanitizeLabel(msg.originProof, MAX_ORIGIN_PROOF_CHARS)
          : undefined;
      sh.managerReceipt = sanitizeManagerReceipt(msg.managerReceipt);
      sh.deletedByPeerId = sh.deleted ? fromPeerId : undefined;
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "page_add") {
      const cleanPage = sanitizePageMetaStrict(msg.page);
      if (!cleanPage) return false;
      cleanPage.createdByPeerId = fromPeerId;
      if (this.state.deletedPages.has(cleanPage.id)) return false;
      if (this.state.pages.some((p) => p.id === cleanPage.id)) return false;

      const reconciled = reconcilePagesProtected({
        existingPages: this.state.pages,
        incomingPages: [cleanPage],
        confirmedPageIds: this.state.confirmedPageIds,
        deletedPages: this.state.deletedPages,
        canPeerClearAll: (pid) => this.canPeerClearAllFn(pid),
        senderIsManager: false,
        maxPages: MAX_PAGES_PER_WHITEBOARD,
      });

      const acceptedNewPage = reconciled.pages.some((p) => p.id === cleanPage.id);
      if (!acceptedNewPage) {
        return false;
      }

      this.state.pages = reconciled.pages;
      if (this.state.pages.length < MAX_PAGES_PER_WHITEBOARD || authz.canClearAll) {
        this.state.confirmedPageIds.add(cleanPage.id);
      }
      if (reconciled.evictedPageIds.length > 0) {
        const evictedSet = new Set(reconciled.evictedPageIds);
        for (const evId of reconciled.evictedPageIds) {
          this.state.confirmedPageIds.delete(evId);
        }
        if (reconciled.winningFrontierPageId) {
          for (const sh of this.state.shapesById.values()) {
            if (evictedSet.has(sh.pageId) && !this.state.deletedPages.has(sh.pageId)) {
              sh.originPageId = sh.originPageId ?? sh.pageId;
              sh.pageId = reconciled.winningFrontierPageId;
            }
          }
        }
        this.pruneSupersededShapes();
      }
      if (msg.switchToPage !== false) {
        this.applyPageNavUpdate(cleanPage.id, msg.pageNavRev, msg.pageNavClock);
      } else {
        this.state.sharedActivePageId = projectEffectivePageId(this.state.sharedActivePageTargetId, this.state.pages);
        this.state.activePageId = projectEffectivePageId(this.state.activePageId, this.state.pages);
      }
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "page_select") {
      const targetPid = sanitizeLabel(msg.pageId, 80);
      if (!targetPid) return false;
      this.applyPageNavUpdate(targetPid, msg.pageNavRev, msg.pageNavClock);
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "page_delete") {
      if (!authz.canClearAll) return false;
      const deleteId =
        typeof msg.deleteId === "string" && msg.deleteId
          ? sanitizeLabel(msg.deleteId, 128)
          : `del_${fromPeerId}_${msg.opId}`;
      const receipt = sanitizeManagerReceipt(msg.managerReceipt);
      if (this.requireReceiptForDirectOps) {
        const check = verifyManagerOpInSnapshot({
          localPeerId: this.localPeerId,
          fromPeerId,
          fromAuthz: authz,
          originActorId: fromPeerId,
          epoch: Math.floor(msg.boardEpoch),
          action: "page_delete",
          detail: `${msg.pageId}:${deleteId}`,
          originProof: typeof msg.originProof === "string" ? sanitizeLabel(msg.originProof, MAX_ORIGIN_PROOF_CHARS) : undefined,
          embeddedReceipt: receipt,
          localIssuedCheck: () => false,
          callbacks: this.getOriginCallbacks(),
        });
        if (check.status === "missing_key_or_receipt") {
          this.deferLiveManagerOp({
            opId: msg.opId,
            fromPeerId,
            rawJson,
            missingPeerId: check.missingPeerId,
            missingReceiptId: check.missingReceiptId,
            receivedAtMs: replayEntry?.receivedAtMs ?? now,
            existingEntry: replayEntry,
          });
          return false;
        }
        if (check.status !== "ok") return false;
      }
      this.state.deletedPages.set(msg.pageId, {
        pageId: msg.pageId,
        deletedByPeerId: fromPeerId,
        deleteId,
        deletedAtMs: now,
        boardEpoch: Math.floor(msg.boardEpoch),
        ...(typeof msg.originProof === "string"
          ? { originProof: sanitizeLabel(msg.originProof, MAX_ORIGIN_PROOF_CHARS) }
          : {}),
        ...(receipt ? { managerReceipt: receipt } : {}),
      });
      const idx = this.state.pages.findIndex((p) => p.id === msg.pageId);
      if (idx >= 0) {
        this.state.pages.splice(idx, 1);
      }
      this.state.confirmedPageIds.delete(msg.pageId);
      if (this.state.pages.length === 0) {
        const recoveryPage = makeDeterministicRecoveryPage(this.state.deletedPages);
        this.state.pages.push(recoveryPage);
        this.state.confirmedPageIds.add(recoveryPage.id);
      }
      this.state.pageClearWatermarks.delete(msg.pageId);
      this.pruneSupersededShapes();
      this.undoStack = this.undoStack.filter((e) => this.state.shapesById.has(e.shapeId));
      this.redoStack = this.redoStack.filter((e) => this.state.shapesById.has(e.shapeId));

      const fallback = this.state.pages.some((p) => p.id === msg.nextActivePageId)
        ? msg.nextActivePageId
        : this.state.pages[0].id;
      this.applyPageNavUpdate(fallback, msg.pageNavRev, msg.pageNavClock, this.state.activePageId === msg.pageId);
      this.onChangeFn?.();
      return true;
    }

    return false;
  }
}
