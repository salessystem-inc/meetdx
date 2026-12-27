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
const SUPPORTED_ENCODINGS: SnapshotWireEncoding[] = ["json", "compact_v1"];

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
  missingPeerId?: string;
  missingReceiptId?: string;
  receivedAtMs: number;
}

interface DeferredLiveOpEntry {
  fromPeerId: string;
  rawJson: string;
  missingPeerId?: string;
  missingReceiptId?: string;
  receivedAtMs: number;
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
  /** Overflow archive preserving any shapes displaced during >2,000 partition merges (P2-02 & P2-04) */
  private overflowArchiveById = new Map<string, BoardShapeItem>();
  private unsavedOverflow = false;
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
    this.onSyncErrorFn = options.onSyncError;
    this.nowFn = options.now ?? (() => Date.now());
    this.randomTokenFn = options.randomToken ?? (() => Math.random().toString(36).slice(2, 6));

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
  public get hasUnsavedOverflow(): boolean { return this.unsavedOverflow && this.overflowArchiveById.size > 0; }
  public get isManagerOpPending(): boolean { return this.managerOpInFlight; }
  public get canUndo(): boolean { return this.undoStack.length > 0; }
  public get canRedo(): boolean { return this.redoStack.length > 0; }

  /** P2-02 & P2-04 (v0.7.19): Bounded overflow archive access, export tracking, and safe restoration */
  private archiveOverflowShapes(shapes: BoardShapeItem[]): void {
    if (shapes.length === 0) return;
    for (const ov of shapes) {
      this.overflowArchiveById.set(ov.id, { ...ov, points: ov.points.map((p) => ({ ...p })) });
    }
    while (this.overflowArchiveById.size > MAX_OVERFLOW_ARCHIVE_SHAPES) {
      const oldest = this.overflowArchiveById.keys().next().value;
      if (oldest) this.overflowArchiveById.delete(oldest);
    }
    this.unsavedOverflow = true;
    this.onShapesArchivedFn?.(shapes.length);
  }

  public getOverflowShapes(): BoardShapeItem[] {
    return Array.from(this.overflowArchiveById.values());
  }

  public markOverflowExported(): void {
    this.unsavedOverflow = false;
    this.onChangeFn?.();
  }

  public exportOverflowJsonString(): string {
    return JSON.stringify(
      {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: this.targetId,
        clearEpoch: this.state.clearWatermark.epoch,
        pages: this.state.pages.map((p) => ({ ...p })),
        activePageId: this.state.sharedActivePageId,
        shapes: this.getOverflowShapes(),
      },
      null,
      2
    );
  }

  /**
   * P2-04 (v0.7.19): Restores as many archived overflow shapes as fit within MAX_OPS_PER_BOARD
   * onto a fresh page (or current page if at 20-page limit) and broadcasts them cleanly.
   */
  public restoreOverflowShapesToNewPage(): { ok: boolean; restoredCount: number; pageId?: string; error?: string } {
    if (!this.canPeerAnnotateFn(this.localPeerId)) {
      return { ok: false, restoredCount: 0, error: "Annotation permission required." };
    }
    const archived = this.getOverflowShapes();
    if (archived.length === 0) {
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

    let restoredCount = 0;
    for (const sh of archived.slice(0, availableSlots)) {
      const added = this.addLocalShape({
        tool: sh.tool,
        color: sh.color,
        width: sh.width,
        opacity: sh.opacity,
        points: sh.points,
        text: sh.text,
        pageId: targetPage,
      });
      if (added) {
        this.overflowArchiveById.delete(sh.id);
        restoredCount += 1;
      }
    }
    if (this.overflowArchiveById.size === 0) {
      this.unsavedOverflow = false;
    }
    this.onChangeFn?.();
    return { ok: restoredCount > 0, restoredCount, pageId: targetPage };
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
  public rejectMissingCredentials(params: { receiptIds?: string[] }): void {
    const missingSet = new Set(params.receiptIds ?? []);
    if (missingSet.size === 0) return;
    this.deferredSnapshots = this.deferredSnapshots.filter((entry) => {
      if (entry.missingReceiptId && missingSet.has(entry.missingReceiptId)) {
        this.onSyncErrorFn?.(entry.fromPeerId, "receipt_not_found_on_server", false);
        return false;
      }
      return true;
    });
    this.deferredLiveOps = this.deferredLiveOps.filter((entry) => {
      if (entry.missingReceiptId && missingSet.has(entry.missingReceiptId)) {
        this.onSyncErrorFn?.(entry.fromPeerId, "receipt_not_found_on_server", false);
        return false;
      }
      return true;
    });
  }

  private replayDeferredSnapshots(): void {
    const now = this.nowFn();
    if (this.deferredLiveOps.length > 0) {
      const livePending = this.deferredLiveOps.splice(0, this.deferredLiveOps.length);
      for (const entry of livePending) {
        if (now - entry.receivedAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS) continue;
        this.applyRemotePayloadInternal(entry.fromPeerId, entry.rawJson, now, true);
      }
    }
    if (this.deferredSnapshots.length > 0) {
      const pending = this.deferredSnapshots.splice(0, this.deferredSnapshots.length);
      for (const entry of pending) {
        if (now - entry.receivedAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS) continue;
        const res = this.commitValidatedSnapshot(entry.fromPeerId, entry.rawSnap, {
          isBoardReplace: entry.isBoardReplace,
          inReplyToRequestId: entry.inReplyToRequestId,
          isReplay: true,
        });
        if (!res.ok && res.deferrable) {
          this.deferredSnapshots.push({
            ...entry,
            missingPeerId: res.missingPeerId,
            missingReceiptId: res.missingReceiptId,
          });
        }
      }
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
    this.transfer.handlePeerDisconnected(peerId);
    if (laserRemoved) this.onChangeFn?.();
  }

  public pruneExpiredTransfers(nowMs?: number): void {
    const now = nowMs ?? this.nowFn();
    this.transfer.pruneExpired(now);
    this.deferredSnapshots = this.deferredSnapshots.filter(
      (entry) => now - entry.receivedAtMs <= SNAPSHOT_TRANSFER_TIMEOUT_MS
    );
    this.deferredLiveOps = this.deferredLiveOps.filter(
      (entry) => now - entry.receivedAtMs <= SNAPSHOT_TRANSFER_TIMEOUT_MS
    );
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
    const epoch = pageId ? this.getPageClearWatermark(pageId).epoch + 1 : this.state.clearWatermark.epoch + 1;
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
    }
  ): void {
    const serializedStandard = JSON.stringify(snapshot);
    const stdBytes = utf8ByteLength(serializedStandard);

    if (stdBytes <= INLINE_SNAPSHOT_MAX_BYTES) {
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
      return;
    }

    const peerSupportsCompact = this.transfer.peerSupportsCompactEncoding(options.targetPeerId);
    let encoding: SnapshotWireEncoding;
    let payloadStr: string;
    let totalBytes: number;

    if (peerSupportsCompact) {
      encoding = "compact_v1";
      payloadStr = encodeSnapshotCompact(snapshot);
      totalBytes = utf8ByteLength(payloadStr);
      if (totalBytes > MAX_SNAPSHOT_TRANSFER_BYTES) return;
    } else if (stdBytes <= MAX_BOARD_IMPORT_BYTES) {
      encoding = "json";
      payloadStr = serializedStandard;
      totalBytes = stdBytes;
    } else {
      this.onCompatibilityWarningFn?.(
        options.targetPeerId ?? "*",
        "legacy_peer_upgrade_required_for_large_board"
      );
      return;
    }

    const chunks = splitStringByUtf8Bytes(payloadStr, MAX_SNAPSHOT_CHUNK_BYTES);
    if (chunks.length > MAX_SNAPSHOT_CHUNKS) {
      return;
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
      encoding,
      totalBytes,
      chunks,
      ackedPeers: new Set(),
      createdAtMs: this.nowFn(),
    });

    for (let i = 0; i < chunks.length; i += 1) {
      const opId = this.nextOpId();
      this.rememberOpId(opId);
      this.emitWire(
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
    }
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
    options: { isBoardReplace: boolean; inReplyToRequestId?: string; isReplay?: boolean }
  ): { ok: true } | { ok: false; reason: string; deferrable?: boolean; missingPeerId?: string; missingReceiptId?: string } {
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
      if (staged.deferrable && !options.isReplay) {
        if (this.deferredSnapshots.length >= MAX_DEFERRED_SNAPSHOTS) {
          this.deferredSnapshots.shift();
        }
        this.deferredSnapshots.push({
          fromPeerId,
          rawSnap,
          isBoardReplace: options.isBoardReplace,
          inReplyToRequestId: options.inReplyToRequestId,
          missingPeerId: staged.missingPeerId,
          missingReceiptId: staged.missingReceiptId,
          receivedAtMs: this.nowFn(),
        });
        this.onMissingCredentialsNeededFn?.({
          peerIds: staged.missingPeerId ? [staged.missingPeerId] : [],
          receiptIds: staged.missingReceiptId ? [staged.missingReceiptId] : [],
        });
      }
      return {
        ok: false,
        reason: staged.reason,
        deferrable: staged.deferrable,
        missingPeerId: staged.missingPeerId,
        missingReceiptId: staged.missingReceiptId,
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
    return this.applyRemotePayloadInternal(fromPeerId, rawJson, nowMs ?? this.nowFn(), false);
  }

  private deferLiveManagerOp(entry: DeferredLiveOpEntry): void {
    if (this.deferredLiveOps.length >= MAX_DEFERRED_SNAPSHOTS * 2) {
      this.deferredLiveOps.shift();
    }
    this.deferredLiveOps.push(entry);
    this.onMissingCredentialsNeededFn?.({
      peerIds: entry.missingPeerId ? [entry.missingPeerId] : [],
      receiptIds: entry.missingReceiptId ? [entry.missingReceiptId] : [],
    });
  }

  private applyRemotePayloadInternal(
    fromPeerId: string,
    rawJson: string,
    now: number,
    isReplay: boolean
  ): boolean {
    if (!fromPeerId || fromPeerId === this.localPeerId) return false;
    this.transfer.pruneExpired(now);

    let msg: CollabWireMessage;
    try {
      msg = JSON.parse(rawJson) as CollabWireMessage;
    } catch {
      return false;
    }
    const isChunkMsg = msg?.kind === "snapshot_chunk" || msg?.kind === "snapshot_ack";
    if (!this.checkPeerRateLimit(fromPeerId, now, isChunkMsg)) return false;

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

    const authz = this.getPeerAuthz(fromPeerId);

    if (msg.kind === "collab_hello") {
      if (typeof msg.capVersion === "number" && Array.isArray(msg.encodings)) {
        this.transfer.recordPeerCapabilities(fromPeerId, msg.capVersion, msg.encodings);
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
        this.transfer.recordPeerCapabilities(fromPeerId, msg.capVersion, msg.encodings);
      } else {
        this.transfer.recordPeerCapabilities(fromPeerId, 1, ["json"]);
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

    if (msg.kind === "snapshot_ack") {
      const outTx = this.transfer.getOutboundTransfer(msg.transferId);
      if (!outTx) return true;
      if (msg.complete) {
        this.transfer.recordOutboundAck(msg.transferId, fromPeerId);
        return true;
      }
      if (msg.rejected) {
        const reason = msg.reason ?? "rejected";
        // P2-03 (v0.7.17): Enforce retry ceiling across the stable logicalSessionId!
        const nackRes = this.transfer.recordOutboundNack(msg.transferId, fromPeerId, reason, now);
        if (nackRes.shouldRetransmit) {
          this.transmitSnapshot(this.exportSnapshot(), {
            inReplyToRequestId: outTx.inReplyToRequestId,
            isBoardReplace: outTx.isBoardReplace,
            targetPeerId: fromPeerId,
            logicalSessionId: nackRes.logicalSessionId,
          });
        } else {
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

    if (!isReplay && !this.rememberOpId(msg.opId)) return false;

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
            })
          : { ok: false, reason: "decode_failed", deferrable: false };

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
          transferId: res.transfer!.transferId,
          inReplyToRequestId: res.transfer!.inReplyToRequestId,
          complete: commitRes.ok,
          ...(!commitRes.ok ? { rejected: true, reason: commitRes.reason } : {}),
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
          if (!isReplay) {
            this.deferLiveManagerOp({
              fromPeerId,
              rawJson,
              missingPeerId: check.missingPeerId,
              missingReceiptId: check.missingReceiptId,
              receivedAtMs: now,
            });
          }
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
          if (!isReplay) {
            this.deferLiveManagerOp({
              fromPeerId,
              rawJson,
              missingPeerId: check.missingPeerId,
              missingReceiptId: check.missingReceiptId,
              receivedAtMs: now,
            });
          }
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
          if (!isReplay) {
            this.deferLiveManagerOp({
              fromPeerId,
              rawJson,
              missingPeerId: check.missingPeerId,
              missingReceiptId: check.missingReceiptId,
              receivedAtMs: now,
            });
          }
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
