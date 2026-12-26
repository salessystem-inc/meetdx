import {
  canPeerAcceptSnapshotEnvelope,
  canPeerMutateShapeDeletion,
  type CollabAuthzContext,
} from "./authz";
import {
  clamp01,
  compareWatermarks,
  isShapeSuperseded,
  isValidColor,
  reconcilePagesDeterministic,
  sanitizeLabel,
  sanitizePageMetaStrict,
  sanitizeShape,
  validateAndStageSnapshot,
  type StagedBoardState,
} from "./state";
import {
  CollabTransferManager,
  decodeSnapshotWire,
  encodeSnapshotCompact,
  splitStringByUtf8Bytes,
  utf8ByteLength,
} from "./transfer";
import {
  BOARD_EXPORT_FORMAT,
  BOARD_EXPORT_VERSION,
  COLLAB_PROTOCOL_VERSION,
  MAX_BOARD_IMPORT_BYTES,
  MAX_OPS_PER_BOARD,
  MAX_PAGES_PER_WHITEBOARD,
  MAX_SNAPSHOT_CHUNKS,
  MAX_SNAPSHOT_CHUNK_BYTES,
  MAX_SNAPSHOT_TRANSFER_BYTES,
  type BoardShapeItem,
  type ClearWatermark,
  type CollabBoardSnapshot,
  type CollabWireMessage,
  type ContentRect,
  type LaserPointerState,
  type NormalizedPoint,
  type PageDeletionTombstone,
  type ShapeTool,
  type WhiteboardPageMeta,
} from "./types";

export { compareWatermarks, splitStringByUtf8Bytes, utf8ByteLength };

const LASER_TTL_MS = 1600;
const LASER_THROTTLE_MS = 32;
const MAX_OPS_PER_PEER_PER_SEC = 120;
const MAX_SNAPSHOT_CHUNKS_PER_PEER_PER_SEC = 240;
const INLINE_SNAPSHOT_MAX_BYTES = 20 * 1024;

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

export interface CollabBoardEngineOptions {
  roomId: string;
  targetId: string;
  localPeerId: string;
  localDisplayName: string;
  canPeerAnnotate: (peerId: string) => boolean;
  canPeerClearAll: (peerId: string) => boolean;
  onBroadcast: (wireJson: string, targetPeerId?: string) => boolean | void;
  onChange?: () => void;
  onSyncCompleted?: () => void;
}

/**
 * Collaboration Board Engine (v0.7.10 Collaboration Reliability).
 * Orchestrates Authorization (`authz.ts`), Transactional State (`state.ts`), and
 * Chunked Multi-Peer Transfer/Sync (`transfer.ts`).
 */
export class CollabBoardEngine {
  private readonly roomId: string;
  private readonly targetId: string;
  private readonly localPeerId: string;
  private readonly localDisplayName: string;
  private readonly canPeerAnnotateFn: (peerId: string) => boolean;
  private readonly canPeerClearAllFn: (peerId: string) => boolean;
  private readonly onBroadcastFn: (wireJson: string, targetPeerId?: string) => boolean | void;
  private readonly onChangeFn?: () => void;
  private readonly onSyncCompletedFn?: () => void;

  private readonly transfer = new CollabTransferManager();
  private state: StagedBoardState = {
    clearWatermark: { epoch: 1, clearId: "" },
    pageClearWatermarks: new Map(),
    deletedPages: new Map(),
    pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
    activePageId: "page-1",
    sharedActivePageId: "page-1",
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
    this.onBroadcastFn = options.onBroadcast;
    this.onChangeFn = options.onChange;
    this.onSyncCompletedFn = options.onSyncCompleted;
  }

  public get boardTargetId(): string { return this.targetId; }
  public get currentClearEpoch(): number { return this.state.clearWatermark.epoch; }
  public get currentClearId(): string { return this.state.clearWatermark.clearId; }
  public get currentPages(): WhiteboardPageMeta[] { return [...this.state.pages]; }
  public get currentActivePageId(): string { return this.state.activePageId; }
  public get currentSharedActivePageId(): string { return this.state.sharedActivePageId; }
  public get isFollowingSharedPage(): boolean { return this.followSharedPage; }
  public get isSynced(): boolean { return this.hasReceivedInitialSync; }
  public get canUndo(): boolean { return this.undoStack.length > 0; }
  public get canRedo(): boolean { return this.redoStack.length > 0; }

  private getPeerAuthz(peerId: string): CollabAuthzContext {
    return {
      canAnnotate: this.canPeerAnnotateFn(peerId),
      canClearAll: this.canPeerClearAllFn(peerId),
    };
  }

  public setFollowSharedPage(follow: boolean): void {
    this.followSharedPage = follow;
    if (follow && this.state.pages.some((p) => p.id === this.state.sharedActivePageId)) {
      this.state.activePageId = this.state.sharedActivePageId;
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

  public getActiveLasers(nowMs = Date.now()): LaserPointerState[] {
    const out: LaserPointerState[] = [];
    for (const [peerId, lz] of Array.from(this.lasersByPeer.entries())) {
      if (nowMs - lz.updatedAtMs > LASER_TTL_MS) {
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

  public pruneExpiredTransfers(nowMs = Date.now()): void {
    this.transfer.pruneExpired(nowMs);
  }

  public requestMissingSnapshotChunks(nowMs = Date.now()): number {
    this.transfer.pruneExpired(nowMs);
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

  private nextOpId(): string {
    this.seq += 1;
    return `${this.localPeerId}_${this.state.clearWatermark.epoch}_${this.seq}_${Math.random().toString(36).slice(2, 6)}`;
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

  private trimBoundedHistory(): void {
    while (this.state.shapeOrder.length > MAX_OPS_PER_BOARD) {
      const oldest = this.state.shapeOrder.shift();
      if (oldest) this.state.shapesById.delete(oldest);
    }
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
    const pageId = params.pageId ?? this.state.activePageId;
    if (this.state.deletedPages.has(pageId) || !this.state.pages.some((p) => p.id === pageId)) {
      return null;
    }
    const pageWm = this.getPageClearWatermark(pageId);
    const shape = sanitizeShape(
      {
        id: `sh_${this.nextOpId()}`,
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
        boardEpoch: this.state.clearWatermark.epoch,
        boardClearId: this.state.clearWatermark.clearId,
        pageClearEpoch: pageWm.epoch,
        pageClearId: pageWm.clearId,
        createdAtMs: Date.now(),
        deleted: false,
      },
      this.localPeerId
    );
    if (!shape) return null;

    this.state.shapesById.set(shape.id, shape);
    this.state.shapeOrder.push(shape.id);
    this.trimBoundedHistory();
    this.undoStack.push({ shapeId: shape.id, prevDeleted: true, nextDeleted: false });
    this.redoStack = [];

    const opId = this.nextOpId();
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

  public eraseShapeById(shapeId: string): boolean {
    const sh = this.state.shapesById.get(shapeId);
    if (!sh || sh.deleted) return false;
    const authz = this.getPeerAuthz(this.localPeerId);
    if (!canPeerMutateShapeDeletion(this.localPeerId, sh.authorPeerId, authz)) {
      return false;
    }
    const isOwn = sh.authorPeerId === this.localPeerId;
    sh.deleted = true;
    sh.deletedByPeerId = this.localPeerId;
    sh.rev = (sh.rev ?? 1) + 1;
    if (isOwn) {
      this.undoStack.push({ shapeId, prevDeleted: false, nextDeleted: true });
      this.redoStack = [];
    }
    const opId = this.nextOpId();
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
      shapeRev: sh.rev,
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
      sh.deleted = entry.prevDeleted;
      sh.rev = (sh.rev ?? 1) + 1;
      this.redoStack.push(entry);
      const opId = this.nextOpId();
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
        shapeRev: sh.rev,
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
      sh.deleted = entry.nextDeleted;
      sh.rev = (sh.rev ?? 1) + 1;
      this.undoStack.push(entry);
      const opId = this.nextOpId();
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
        shapeRev: sh.rev,
      });
      this.onChangeFn?.();
      return true;
    }
    return false;
  }

  public clearBoard(pageId?: string): boolean {
    if (!this.canPeerClearAllFn(this.localPeerId)) return false;
    const opId = this.nextOpId();
    this.rememberOpId(opId);

    if (pageId) {
      const cur = this.getPageClearWatermark(pageId);
      const nextPageEpoch = cur.epoch + 1;
      const nextPageClearId = `${nextPageEpoch}:${this.localPeerId}:${opId}`;
      this.state.pageClearWatermarks.set(pageId, { epoch: nextPageEpoch, clearId: nextPageClearId });
      this.pruneSupersededShapes();
      this.undoStack = this.undoStack.filter((e) => this.state.shapesById.has(e.shapeId));
      this.redoStack = this.redoStack.filter((e) => this.state.shapesById.has(e.shapeId));
      this.emitWire({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.state.clearWatermark.epoch,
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
    this.state.clearWatermark = { epoch: nextEpoch, clearId: nextClearId };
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
      opId,
      seq: this.seq,
      kind: "board_clear",
    });
    this.onChangeFn?.();
    return true;
  }

  public addPage(): WhiteboardPageMeta | null {
    if (!this.canPeerAnnotateFn(this.localPeerId)) return null;
    if (this.state.pages.length >= MAX_PAGES_PER_WHITEBOARD) return null;
    const num = this.state.pages.length + 1;
    const opId = this.nextOpId();
    this.rememberOpId(opId);
    const page: WhiteboardPageMeta = {
      id: `page_${this.localPeerId}_${Date.now()}_${this.seq}_${Math.random().toString(36).slice(2, 6)}`,
      title: `Page ${num}`,
      createdAtMs: Date.now(),
    };
    const reconciled = reconcilePagesDeterministic(
      [...this.state.pages, page],
      this.state.deletedPages,
      MAX_PAGES_PER_WHITEBOARD
    );
    this.state.pages = reconciled.pages;
    if (!this.state.pages.some((p) => p.id === page.id)) {
      return null;
    }
    this.state.sharedActivePageRev += 1;
    this.state.sharedActivePageClock = `${this.state.sharedActivePageRev}:${this.localPeerId}:${opId}`;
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

  public deletePage(pageId: string): boolean {
    if (!this.canPeerClearAllFn(this.localPeerId)) return false;
    if (this.state.pages.length <= 1) return false;
    const idx = this.state.pages.findIndex((p) => p.id === pageId);
    if (idx < 0) return false;

    const opId = this.nextOpId();
    this.rememberOpId(opId);
    const deleteId = `del_${this.localPeerId}_${opId}`;

    // P2-02 (v0.7.10): Persist permanent page deletion tombstone!
    this.state.deletedPages.set(pageId, {
      pageId,
      deletedByPeerId: this.localPeerId,
      deleteId,
      deletedAtMs: Date.now(),
    });
    this.state.pages.splice(idx, 1);
    this.state.pageClearWatermarks.delete(pageId);
    this.pruneSupersededShapes();
    this.undoStack = this.undoStack.filter((e) => this.state.shapesById.has(e.shapeId));
    this.redoStack = this.redoStack.filter((e) => this.state.shapesById.has(e.shapeId));

    const nextActive = this.state.pages[Math.max(0, idx - 1)].id;
    this.state.sharedActivePageRev += 1;
    this.state.sharedActivePageClock = `${this.state.sharedActivePageRev}:${this.localPeerId}:${opId}`;
    this.state.sharedActivePageId = nextActive;
    if (this.state.activePageId === pageId || this.followSharedPage) {
      this.state.activePageId = nextActive;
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
      nextActivePageId: nextActive,
      pageNavRev: this.state.sharedActivePageRev,
      pageNavClock: this.state.sharedActivePageClock,
    });
    this.onChangeFn?.();
    return true;
  }

  public moveLocalLaser(pt: NormalizedPoint | null, color: string, nowMs = Date.now()): void {
    if (!this.canPeerAnnotateFn(this.localPeerId)) return;
    if (pt !== null && nowMs - this.lastLaserSentAtMs < LASER_THROTTLE_MS) return;
    this.lastLaserSentAtMs = nowMs;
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
        updatedAtMs: nowMs,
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
    this.transfer.registerSyncRequest(syncRequestId, targetPeerId, Date.now());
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
      pageClearWatermarks: pageClearObj,
      deletedPages: deletedPagesObj,
      pages: this.state.pages.map((p) => ({ ...p })),
      activePageId: this.state.sharedActivePageId,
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
    }
  ): void {
    const serializedStandard = JSON.stringify(snapshot);
    const stdBytes = utf8ByteLength(serializedStandard);

    // Small snapshots fit safely in a single inline wire message (< 20 KiB)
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

    // P2-01 (v0.7.10): Use compact wire encoding + UTF-8 <= 24 KiB chunks (handles >2 MiB raw high-density boards!)
    const compactPayload = encodeSnapshotCompact(snapshot);
    const totalBytes = utf8ByteLength(compactPayload);
    if (totalBytes > MAX_SNAPSHOT_TRANSFER_BYTES) {
      return;
    }
    const chunks = splitStringByUtf8Bytes(compactPayload, MAX_SNAPSHOT_CHUNK_BYTES);
    if (chunks.length > MAX_SNAPSHOT_CHUNKS) {
      return;
    }
    const transferId = `tx_${this.nextOpId()}`;
    this.transfer.storeOutboundTransfer({
      transferId,
      targetPeerId: options.targetPeerId,
      inReplyToRequestId: options.inReplyToRequestId,
      isBoardReplace: Boolean(options.isBoardReplace),
      encoding: "compact_v1",
      totalBytes,
      chunks,
      ackedPeers: new Set(),
      createdAtMs: Date.now(),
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
          encoding: "compact_v1",
          chunkIndex: i,
          totalChunks: chunks.length,
          totalBytes,
          data: chunks[i],
        },
        options.targetPeerId
      );
    }
  }

  public importJsonString(rawJson: string): { ok: true; shapeCount: number } | { ok: false; error: string } {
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

    const opId = this.nextOpId();
    const nextEpoch = this.state.clearWatermark.epoch + 1;
    const nextClearId = `${nextEpoch}:${this.localPeerId}:${opId}`;

    const importedShapes: BoardShapeItem[] = [];
    for (const rawSh of obj.shapes) {
      const sh = sanitizeShape(rawSh, this.localPeerId);
      if (!sh) return { ok: false, error: "Malformed shape entry found in board JSON." };
      if (!validPageIds.has(sh.pageId)) sh.pageId = validPages[0].id;
      sh.boardEpoch = nextEpoch;
      sh.boardClearId = nextClearId;
      sh.pageClearEpoch = 0;
      sh.pageClearId = "";
      importedShapes.push(sh);
    }

    const targetActive =
      typeof obj.activePageId === "string" && validPageIds.has(obj.activePageId)
        ? obj.activePageId
        : validPages[0].id;

    // Atomic commit after 100% validation passed
    const nextShapesById = new Map<string, BoardShapeItem>();
    const nextShapeOrder: string[] = [];
    for (const sh of importedShapes) {
      nextShapesById.set(sh.id, sh);
      nextShapeOrder.push(sh.id);
    }
    this.state = {
      clearWatermark: { epoch: nextEpoch, clearId: nextClearId },
      pageClearWatermarks: new Map(),
      deletedPages: new Map(),
      pages: validPages,
      activePageId: targetActive,
      sharedActivePageId: targetActive,
      sharedActivePageRev: this.state.sharedActivePageRev + 1,
      sharedActivePageClock: `${this.state.sharedActivePageRev + 1}:${this.localPeerId}:${opId}`,
      shapesById: nextShapesById,
      shapeOrder: nextShapeOrder,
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
    options: { isBoardReplace: boolean; inReplyToRequestId?: string }
  ): boolean {
    const authz = this.getPeerAuthz(fromPeerId);
    const isSolicited = this.transfer.canPeerReplyToSyncRequest(options.inReplyToRequestId, fromPeerId);
    if (!canPeerAcceptSnapshotEnvelope({ isBoardReplace: options.isBoardReplace, isSolicited, authz })) {
      return false;
    }

    const staged = validateAndStageSnapshot({
      current: this.state,
      hasReceivedInitialSync: this.hasReceivedInitialSync,
      followSharedPage: this.followSharedPage,
      expectedTargetId: this.targetId,
      fromPeerId,
      rawSnap,
      isBoardReplace: options.isBoardReplace,
      authz,
    });
    if (!staged.ok) {
      return false;
    }

    // Atomic swap ONLY after full validation & staging succeeded (P2-06!)
    this.state = staged.next;
    if (staged.next.clearUndoRedo) {
      this.undoStack = [];
      this.redoStack = [];
    }
    if (!options.isBoardReplace && options.inReplyToRequestId) {
      this.transfer.markPeerRespondedToSyncRequest(options.inReplyToRequestId, fromPeerId);
    }
    this.hasReceivedInitialSync = true;
    this.onSyncCompletedFn?.();
    this.onChangeFn?.();
    return true;
  }

  private applyPageNavUpdate(
    targetPageId: string,
    rev: number | undefined,
    clock: string | undefined,
    forceSwitch = false
  ): void {
    if (this.state.deletedPages.has(targetPageId) || !this.state.pages.some((p) => p.id === targetPageId)) {
      return;
    }
    const incRev = typeof rev === "number" && Number.isFinite(rev) ? rev : this.state.sharedActivePageRev + 1;
    const incClock = typeof clock === "string" ? clock : `${incRev}:${targetPageId}`;
    const wins =
      forceSwitch ||
      incRev > this.state.sharedActivePageRev ||
      (incRev === this.state.sharedActivePageRev && incClock >= this.state.sharedActivePageClock);
    if (wins) {
      this.state.sharedActivePageRev = Math.max(this.state.sharedActivePageRev, incRev);
      this.state.sharedActivePageClock = incClock;
      this.state.sharedActivePageId = targetPageId;
      if (this.followSharedPage) {
        this.state.activePageId = targetPageId;
      }
    }
  }

  public applyRemotePayload(fromPeerId: string, rawJson: string, nowMs = Date.now()): boolean {
    if (!fromPeerId || fromPeerId === this.localPeerId) return false;
    this.transfer.pruneExpired(nowMs);

    let msg: CollabWireMessage;
    try {
      msg = JSON.parse(rawJson) as CollabWireMessage;
    } catch {
      return false;
    }
    const isChunkMsg = msg?.kind === "snapshot_chunk" || msg?.kind === "snapshot_ack";
    if (!this.checkPeerRateLimit(fromPeerId, nowMs, isChunkMsg)) return false;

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

    // Ephemeral laser pointer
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
          updatedAtMs: nowMs,
        });
      }
      this.onChangeFn?.();
      return true;
    }

    // Snapshot request
    if (msg.kind === "snapshot_request") {
      if (!this.canPeerAnnotateFn(this.localPeerId) && !this.canPeerClearAllFn(this.localPeerId)) {
        return true;
      }
      if (
        this.state.shapeOrder.length > 0 ||
        this.state.clearWatermark.epoch > 1 ||
        this.state.pages.length > 1 ||
        this.state.pageClearWatermarks.size > 0 ||
        this.state.deletedPages.size > 0
      ) {
        this.transmitSnapshot(this.exportSnapshot(), {
          inReplyToRequestId: msg.syncRequestId,
          targetPeerId: fromPeerId,
        });
      }
      return true;
    }

    // Snapshot ACK / missing-chunk retransmit (P2-04: per-recipient!)
    if (msg.kind === "snapshot_ack") {
      const outTx = this.transfer.getOutboundTransfer(msg.transferId);
      if (!outTx) return true;
      if (msg.complete) {
        this.transfer.recordOutboundAck(msg.transferId, fromPeerId);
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

    if (!this.rememberOpId(msg.opId)) return false;

    // Chunked snapshot transfer (P1-01 + P2-01 + P2-04 + P2-05 + P2-06)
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
        nowMs,
      });
      if (res.status === "invalid") return false;
      if (res.status === "buffered") return true;

      const decoded = decodeSnapshotWire(res.fullJson!, res.transfer!.encoding);
      const applied =
        decoded !== null &&
        this.commitValidatedSnapshot(fromPeerId, decoded, {
          isBoardReplace: res.transfer!.isBoardReplace,
          inReplyToRequestId: res.transfer!.inReplyToRequestId,
        });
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
          complete: true,
        },
        fromPeerId
      );
      return applied;
    }

    if (msg.kind === "board_replace") {
      return this.commitValidatedSnapshot(fromPeerId, msg.snapshot, { isBoardReplace: true });
    }

    if (msg.kind === "snapshot_state") {
      return this.commitValidatedSnapshot(fromPeerId, msg.snapshot, {
        isBoardReplace: false,
        inReplyToRequestId: msg.inReplyToRequestId,
      });
    }

    if (msg.boardEpoch < this.state.clearWatermark.epoch) {
      return false;
    }

    if (msg.kind === "board_clear") {
      if (!authz.canClearAll) return false;
      if (msg.pageId) {
        const incPageWm: ClearWatermark = {
          epoch: typeof msg.pageClearEpoch === "number" ? Math.floor(msg.pageClearEpoch) : 1,
          clearId:
            typeof msg.pageClearId === "string" && msg.pageClearId
              ? sanitizeLabel(msg.pageClearId, 128)
              : `${msg.pageClearEpoch ?? 1}:${fromPeerId}:${msg.opId}`,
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
      const sh = sanitizeShape(msg.shape, fromPeerId);
      if (!sh) return false;
      // P1-01: A `shape_add` can NEVER inject a pre-deleted shape or overwrite another peer's existing shape!
      sh.deleted = false;
      sh.deletedByPeerId = undefined;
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
      this.state.shapeOrder.push(sh.id);
      this.trimBoundedHistory();
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "shape_set_deleted") {
      const sh = this.state.shapesById.get(msg.shapeId);
      if (!sh) return false;
      if (!canPeerMutateShapeDeletion(fromPeerId, sh.authorPeerId, authz)) {
        return false;
      }
      const curRev = sh.rev ?? 1;
      const incRev = typeof msg.shapeRev === "number" ? Math.floor(msg.shapeRev) : curRev + 1;
      if (incRev < curRev) return false;
      sh.deleted = Boolean(msg.deleted);
      sh.rev = incRev;
      if (sh.deleted) sh.deletedByPeerId = fromPeerId;
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "page_add") {
      const cleanPage = sanitizePageMetaStrict(msg.page);
      if (!cleanPage) return false;
      // P2-02: Never resurrect a tombstoned deleted page!
      if (this.state.deletedPages.has(cleanPage.id)) return false;
      if (this.state.pages.some((p) => p.id === cleanPage.id)) return false;

      // P2-03: Deterministic reconciliation at page cap (19 -> 20 concurrent adds converge identically!)
      const reconciled = reconcilePagesDeterministic(
        [...this.state.pages, cleanPage],
        this.state.deletedPages,
        MAX_PAGES_PER_WHITEBOARD
      );
      this.state.pages = reconciled.pages;
      if (reconciled.evictedPageIds.length > 0) {
        this.pruneSupersededShapes();
        if (!this.state.pages.some((p) => p.id === this.state.activePageId)) {
          this.state.activePageId = this.state.pages[this.state.pages.length - 1].id;
        }
        if (!this.state.pages.some((p) => p.id === this.state.sharedActivePageId)) {
          this.state.sharedActivePageId = this.state.pages[this.state.pages.length - 1].id;
        }
      }
      if (this.state.pages.some((p) => p.id === cleanPage.id) && msg.switchToPage !== false) {
        this.applyPageNavUpdate(cleanPage.id, msg.pageNavRev, msg.pageNavClock);
      }
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "page_select") {
      if (!this.state.deletedPages.has(msg.pageId) && this.state.pages.some((p) => p.id === msg.pageId)) {
        this.applyPageNavUpdate(msg.pageId, msg.pageNavRev, msg.pageNavClock);
        this.onChangeFn?.();
        return true;
      }
      return false;
    }

    if (msg.kind === "page_delete") {
      if (!authz.canClearAll) return false;
      if (this.state.pages.length <= 1 && this.state.pages[0]?.id === msg.pageId) {
        return false;
      }
      const deleteId =
        typeof msg.deleteId === "string" && msg.deleteId
          ? sanitizeLabel(msg.deleteId, 128)
          : `del_${fromPeerId}_${msg.opId}`;
      this.state.deletedPages.set(msg.pageId, {
        pageId: msg.pageId,
        deletedByPeerId: fromPeerId,
        deleteId,
        deletedAtMs: nowMs,
      });
      const idx = this.state.pages.findIndex((p) => p.id === msg.pageId);
      if (idx >= 0) {
        this.state.pages.splice(idx, 1);
      }
      if (this.state.pages.length === 0) {
        this.state.pages.push({ id: "page-1", title: "Page 1", createdAtMs: 0 });
      }
      this.state.pageClearWatermarks.delete(msg.pageId);
      this.pruneSupersededShapes();
      this.undoStack = this.undoStack.filter((e) => this.state.shapesById.has(e.shapeId));
      this.redoStack = this.redoStack.filter((e) => this.state.shapesById.has(e.shapeId));

      const fallback = this.state.pages.some((p) => p.id === msg.nextActivePageId)
        ? msg.nextActivePageId
        : this.state.pages[0].id;
      this.applyPageNavUpdate(fallback, msg.pageNavRev, msg.pageNavClock, this.state.activePageId === msg.pageId);
      if (!this.state.pages.some((p) => p.id === this.state.activePageId)) {
        this.state.activePageId = fallback;
      }
      this.onChangeFn?.();
      return true;
    }

    return false;
  }
}
