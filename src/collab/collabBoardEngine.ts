import {
  BOARD_EXPORT_FORMAT,
  BOARD_EXPORT_VERSION,
  COLLAB_PROTOCOL_VERSION,
  MAX_BOARD_IMPORT_BYTES,
  MAX_OPS_PER_BOARD,
  MAX_PAGES_PER_WHITEBOARD,
  MAX_POINTS_PER_STROKE,
  MAX_SNAPSHOT_CHUNKS,
  MAX_SNAPSHOT_CHUNK_BYTES,
  MAX_TEXT_ITEM_CHARS,
  SNAPSHOT_TRANSFER_TIMEOUT_MS,
  type BoardShapeItem,
  type ClearWatermark,
  type CollabBoardSnapshot,
  type CollabWireMessage,
  type ContentRect,
  type LaserPointerState,
  type NormalizedPoint,
  type ShapeTool,
  type WhiteboardPageMeta,
} from "./types";

const VALID_SHAPE_TOOLS = new Set<ShapeTool>([
  "pen",
  "highlighter",
  "line",
  "arrow",
  "rect",
  "ellipse",
  "text",
]);

const HEX_COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const LASER_TTL_MS = 1600;
const LASER_THROTTLE_MS = 32;
const MAX_OPS_PER_PEER_PER_SEC = 120;
const MAX_SNAPSHOT_CHUNKS_PER_PEER_PER_SEC = 240;
const MAX_PENDING_INCOMING_TRANSFERS = 8;
const MAX_CACHED_OUTBOUND_TRANSFERS = 4;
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

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(str: string): number {
  return utf8Encoder.encode(str).byteLength;
}

/**
 * Splits a string into UTF-8 byte-bounded chunks without splitting surrogate pairs.
 */
export function splitStringByUtf8Bytes(input: string, maxChunkBytes: number): string[] {
  if (input.length === 0) return [""];
  const chunks: string[] = [];
  let start = 0;
  while (start < input.length) {
    // Fast estimate: UTF-8 is at most 3 bytes per UTF-16 code unit (4 for surrogate pair)
    let end = Math.min(input.length, start + Math.max(1, Math.floor(maxChunkBytes / 3)));
    // Expand greedily while under byte limit
    while (end < input.length) {
      const nextStep = Math.min(input.length, end + 1024);
      let candidateEnd = nextStep;
      // Avoid splitting a surrogate pair
      if (candidateEnd < input.length) {
        const code = input.charCodeAt(candidateEnd - 1);
        if (code >= 0xd800 && code <= 0xdbff) {
          candidateEnd -= 1;
        }
      }
      if (utf8ByteLength(input.slice(start, candidateEnd)) <= maxChunkBytes) {
        end = candidateEnd;
      } else {
        break;
      }
    }
    // Fine-grain expand if still room
    while (end < input.length) {
      let nextEnd = end + 1;
      const code = input.charCodeAt(end);
      if (code >= 0xd800 && code <= 0xdbff && end + 1 < input.length) {
        nextEnd = end + 2;
      }
      if (utf8ByteLength(input.slice(start, nextEnd)) <= maxChunkBytes) {
        end = nextEnd;
      } else {
        break;
      }
    }
    if (end <= start) {
      end = Math.min(input.length, start + 1);
    }
    chunks.push(input.slice(start, end));
    start = end;
  }
  return chunks;
}

export function compareWatermarks(a: ClearWatermark, b: ClearWatermark): number {
  if (a.epoch !== b.epoch) return a.epoch > b.epoch ? 1 : -1;
  if (a.clearId === b.clearId) return 0;
  return a.clearId > b.clearId ? 1 : -1;
}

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

function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

function sanitizeLabel(input: unknown, maxLen: number): string {
  if (typeof input !== "string") return "";
  return input.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, maxLen);
}

function isValidColor(c: unknown): c is string {
  return typeof c === "string" && HEX_COLOR_RE.test(c);
}

function sanitizeShape(raw: unknown, authoritativeAuthorId: string): BoardShapeItem | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = sanitizeLabel(obj.id, 80);
  const pageId = sanitizeLabel(obj.pageId, 80);
  const tool = obj.tool;
  if (!id || !pageId || typeof tool !== "string" || !VALID_SHAPE_TOOLS.has(tool as ShapeTool)) {
    return null;
  }
  const color = isValidColor(obj.color) ? obj.color : "#ef4444";
  const width =
    typeof obj.width === "number" && Number.isFinite(obj.width)
      ? Math.min(0.05, Math.max(0.001, obj.width))
      : 0.006;
  const opacity =
    typeof obj.opacity === "number" && Number.isFinite(obj.opacity)
      ? Math.min(1, Math.max(0.1, obj.opacity))
      : 1;
  if (!Array.isArray(obj.points) || obj.points.length === 0 || obj.points.length > MAX_POINTS_PER_STROKE) {
    return null;
  }
  const points: NormalizedPoint[] = [];
  for (const pt of obj.points) {
    if (!pt || typeof pt !== "object") return null;
    const px = (pt as Record<string, unknown>).x;
    const py = (pt as Record<string, unknown>).y;
    if (typeof px !== "number" || typeof py !== "number" || !Number.isFinite(px) || !Number.isFinite(py)) {
      return null;
    }
    points.push({ x: clamp01(px), y: clamp01(py) });
  }
  const text = tool === "text" ? sanitizeLabel(obj.text, MAX_TEXT_ITEM_CHARS) : undefined;
  if (tool === "text" && !text) return null;
  const authorName = sanitizeLabel(obj.authorName, 40) || authoritativeAuthorId.slice(0, 8);
  const createdAtMs =
    typeof obj.createdAtMs === "number" && Number.isFinite(obj.createdAtMs)
      ? obj.createdAtMs
      : Date.now();
  const rev =
    typeof obj.rev === "number" && Number.isFinite(obj.rev) && obj.rev >= 1
      ? Math.floor(obj.rev)
      : 1;
  const boardEpoch =
    typeof obj.boardEpoch === "number" && Number.isFinite(obj.boardEpoch) && obj.boardEpoch >= 1
      ? Math.floor(obj.boardEpoch)
      : 1;
  const boardClearId = typeof obj.boardClearId === "string" ? sanitizeLabel(obj.boardClearId, 128) : "";
  const pageClearEpoch =
    typeof obj.pageClearEpoch === "number" && Number.isFinite(obj.pageClearEpoch) && obj.pageClearEpoch >= 0
      ? Math.floor(obj.pageClearEpoch)
      : 0;
  const pageClearId = typeof obj.pageClearId === "string" ? sanitizeLabel(obj.pageClearId, 128) : "";

  return {
    id,
    pageId,
    authorPeerId: authoritativeAuthorId,
    authorName,
    tool: tool as ShapeTool,
    color,
    width,
    opacity,
    points,
    ...(text !== undefined ? { text } : {}),
    rev,
    boardEpoch,
    boardClearId,
    pageClearEpoch,
    pageClearId,
    deleted: Boolean(obj.deleted),
    ...(typeof obj.deletedByPeerId === "string"
      ? { deletedByPeerId: sanitizeLabel(obj.deletedByPeerId, 64) }
      : {}),
    createdAtMs,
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

interface IncomingChunkTransfer {
  transferId: string;
  fromPeerId: string;
  inReplyToRequestId?: string;
  isBoardReplace: boolean;
  totalChunks: number;
  totalBytes: number;
  chunks: Map<number, string>;
  receivedBytes: number;
  startedAtMs: number;
  lastChunkAtMs: number;
}

interface OutboundChunkTransfer {
  transferId: string;
  inReplyToRequestId?: string;
  isBoardReplace: boolean;
  totalBytes: number;
  chunks: string[];
  createdAtMs: number;
}

export interface CollabBoardEngineOptions {
  roomId: string;
  targetId: string;
  localPeerId: string;
  localDisplayName: string;
  canPeerAnnotate: (peerId: string) => boolean;
  canPeerClearAll: (peerId: string) => boolean;
  /** Returns true if sent to at least one open peer DataChannel (supports optional targetPeerId unicast) */
  onBroadcast: (wireJson: string, targetPeerId?: string) => boolean | void;
  onChange?: () => void;
  onSyncCompleted?: () => void;
}

/**
 * Hardened Collaboration Board Engine (v0.7.6 Collaboration Stability).
 *
 * Key Guarantees:
 *  - P1-01: Rejects unauthorized `snapshot_state` / `snapshot_chunk` / `board_replace` / `board_clear`;
 *    `importJsonString()` & `board_replace` strictly require `canPeerClearAll`.
 *  - P2-01: Automatically splits snapshots > 20 KiB into UTF-8 bounded chunks (`<= 24 KiB` each),
 *    well below the 64 KiB Rust Core DataChannel cap, with ACK, missing-chunk retransmit, and 2 MiB ceiling.
 *  - P2-02: Per-shape monotonic `rev` + tombstone convergence guarantees Undo/Redo/Erase consistency after reconnect.
 *  - P2-03: LWW `(clearEpoch, clearId)` converges identically across concurrent Clear Alls, and per-page
 *    clear watermarks never clobber other pages.
 *  - P2-04: `requestSnapshotSync()` tracks pending request IDs, returns delivery success, and confirms via ACK.
 *  - P2-08: Collision-free page IDs + Follow Shared Page vs Independent View modes with LWW active-page sync.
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

  private clearWatermark: ClearWatermark = { epoch: 1, clearId: "" };
  private pageClearWatermarks = new Map<string, ClearWatermark>();
  private seq = 0;
  private pages: WhiteboardPageMeta[] = [
    { id: "page-1", title: "Page 1", createdAtMs: Date.now() },
  ];
  private activePageId = "page-1";
  private sharedActivePageId = "page-1";
  private sharedActivePageRev = 0;
  private sharedActivePageClock = "";
  private followSharedPage = true;

  private shapesById = new Map<string, BoardShapeItem>();
  private shapeOrder: string[] = [];
  private seenOpIds = new Set<string>();
  private seenOpIdOrder: string[] = [];
  private undoStack: Array<{ shapeId: string; prevDeleted: boolean; nextDeleted: boolean }> = [];
  private redoStack: Array<{ shapeId: string; prevDeleted: boolean; nextDeleted: boolean }> = [];
  private lasersByPeer = new Map<string, LaserPointerState>();
  private lastLaserSentAtMs = 0;
  private peerRateWindow = new Map<string, { windowStartMs: number; count: number }>();
  private peerChunkRateWindow = new Map<string, { windowStartMs: number; count: number }>();

  // P2-01 & P2-04 sync/chunk tracking
  private pendingSyncRequests = new Map<string, number>(); // syncRequestId -> createdAtMs
  private hasReceivedInitialSync = false;
  private incomingTransfers = new Map<string, IncomingChunkTransfer>();
  private outboundTransfers = new Map<string, OutboundChunkTransfer>();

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
  public get currentClearEpoch(): number { return this.clearWatermark.epoch; }
  public get currentClearId(): string { return this.clearWatermark.clearId; }
  public get currentPages(): WhiteboardPageMeta[] { return [...this.pages]; }
  public get currentActivePageId(): string { return this.activePageId; }
  public get currentSharedActivePageId(): string { return this.sharedActivePageId; }
  public get isFollowingSharedPage(): boolean { return this.followSharedPage; }
  public get isSynced(): boolean { return this.hasReceivedInitialSync; }
  public get canUndo(): boolean { return this.undoStack.length > 0; }
  public get canRedo(): boolean { return this.redoStack.length > 0; }

  public setFollowSharedPage(follow: boolean): void {
    this.followSharedPage = follow;
    if (follow && this.pages.some((p) => p.id === this.sharedActivePageId)) {
      this.activePageId = this.sharedActivePageId;
    }
    this.onChangeFn?.();
  }

  public getPageClearWatermark(pageId: string): ClearWatermark {
    return this.pageClearWatermarks.get(pageId) ?? { epoch: 0, clearId: "" };
  }

  public getVisibleShapes(pageId?: string): BoardShapeItem[] {
    const pid = pageId ?? this.activePageId;
    const out: BoardShapeItem[] = [];
    for (const id of this.shapeOrder) {
      const sh = this.shapesById.get(id);
      if (sh && !sh.deleted && sh.pageId === pid) out.push(sh);
    }
    return out;
  }

  public getAllShapes(): BoardShapeItem[] {
    const out: BoardShapeItem[] = [];
    for (const id of this.shapeOrder) {
      const sh = this.shapesById.get(id);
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
    let changed = false;
    if (this.lasersByPeer.delete(peerId)) {
      changed = true;
    }
    this.peerRateWindow.delete(peerId);
    this.peerChunkRateWindow.delete(peerId);
    for (const [tid, tr] of Array.from(this.incomingTransfers.entries())) {
      if (tr.fromPeerId === peerId) {
        this.incomingTransfers.delete(tid);
      }
    }
    if (changed) this.onChangeFn?.();
  }

  public pruneExpiredTransfers(nowMs = Date.now()): void {
    for (const [tid, tr] of Array.from(this.incomingTransfers.entries())) {
      if (nowMs - tr.lastChunkAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS) {
        this.incomingTransfers.delete(tid);
      }
    }
    for (const [tid, tr] of Array.from(this.outboundTransfers.entries())) {
      if (nowMs - tr.createdAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS * 2) {
        this.outboundTransfers.delete(tid);
      }
    }
    for (const [rid, ts] of Array.from(this.pendingSyncRequests.entries())) {
      if (nowMs - ts > SNAPSHOT_TRANSFER_TIMEOUT_MS * 2) {
        this.pendingSyncRequests.delete(rid);
      }
    }
  }

  /**
   * Explicitly requests retransmission of any missing chunks for in-progress chunked snapshot transfers.
   */
  public requestMissingSnapshotChunks(nowMs = Date.now()): number {
    this.pruneExpiredTransfers(nowMs);
    let requestedCount = 0;
    for (const tr of this.incomingTransfers.values()) {
      const missing: number[] = [];
      for (let i = 0; i < tr.totalChunks; i += 1) {
        if (!tr.chunks.has(i)) missing.push(i);
      }
      if (missing.length > 0) {
        requestedCount += missing.length;
        const opId = this.nextOpId();
        this.emitWire(
          {
            v: COLLAB_PROTOCOL_VERSION,
            roomId: this.roomId,
            targetId: this.targetId,
            boardEpoch: this.clearWatermark.epoch,
            opId,
            seq: this.seq,
            kind: "snapshot_ack",
            transferId: tr.transferId,
            inReplyToRequestId: tr.inReplyToRequestId,
            complete: false,
            missingIndices: missing,
          },
          tr.fromPeerId
        );
      }
    }
    return requestedCount;
  }

  private nextOpId(): string {
    this.seq += 1;
    return `${this.localPeerId}_${this.clearWatermark.epoch}_${this.seq}_${Math.random().toString(36).slice(2, 6)}`;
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
    while (this.shapeOrder.length > MAX_OPS_PER_BOARD) {
      const oldest = this.shapeOrder.shift();
      if (oldest) this.shapesById.delete(oldest);
    }
  }

  private emitWire(msg: CollabWireMessage, targetPeerId?: string): boolean {
    const res = this.onBroadcastFn(JSON.stringify(msg), targetPeerId);
    return res !== false;
  }

  private isShapeSupersededByClear(sh: BoardShapeItem): boolean {
    const shBoardWm: ClearWatermark = {
      epoch: sh.boardEpoch ?? 1,
      clearId: sh.boardClearId ?? "",
    };
    if (compareWatermarks(shBoardWm, this.clearWatermark) < 0) {
      return true;
    }
    const pageWm = this.pageClearWatermarks.get(sh.pageId);
    if (pageWm) {
      const shPageWm: ClearWatermark = {
        epoch: sh.pageClearEpoch ?? 0,
        clearId: sh.pageClearId ?? "",
      };
      if (compareWatermarks(shPageWm, pageWm) < 0) {
        return true;
      }
    }
    return false;
  }

  private pruneSupersededShapes(): void {
    for (const [id, sh] of Array.from(this.shapesById.entries())) {
      if (this.isShapeSupersededByClear(sh)) {
        this.shapesById.delete(id);
      }
    }
    this.shapeOrder = this.shapeOrder.filter((id) => this.shapesById.has(id));
  }

  private upsertShapeDeterministic(sh: BoardShapeItem): boolean {
    if (this.isShapeSupersededByClear(sh)) return false;
    const existing = this.shapesById.get(sh.id);
    if (!existing) {
      this.shapesById.set(sh.id, sh);
      this.shapeOrder.push(sh.id);
      return true;
    }
    const curRev = existing.rev ?? 1;
    const incRev = sh.rev ?? 1;
    if (incRev > curRev || (incRev === curRev && Boolean(sh.deleted) && !Boolean(existing.deleted))) {
      existing.deleted = Boolean(sh.deleted);
      existing.deletedByPeerId = sh.deletedByPeerId;
      existing.rev = incRev;
      return true;
    }
    return false;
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
    const pageId = params.pageId ?? this.activePageId;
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
        boardEpoch: this.clearWatermark.epoch,
        boardClearId: this.clearWatermark.clearId,
        pageClearEpoch: pageWm.epoch,
        pageClearId: pageWm.clearId,
        createdAtMs: Date.now(),
        deleted: false,
      },
      this.localPeerId
    );
    if (!shape) return null;

    this.shapesById.set(shape.id, shape);
    this.shapeOrder.push(shape.id);
    this.trimBoundedHistory();
    this.undoStack.push({ shapeId: shape.id, prevDeleted: true, nextDeleted: false });
    this.redoStack = [];

    const opId = this.nextOpId();
    this.rememberOpId(opId);
    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.clearWatermark.epoch,
      boardClearId: this.clearWatermark.clearId,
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
    const sh = this.shapesById.get(shapeId);
    if (!sh || sh.deleted) return false;
    const isOwn = sh.authorPeerId === this.localPeerId;
    if (!isOwn && !this.canPeerClearAllFn(this.localPeerId)) return false;
    if (!this.canPeerAnnotateFn(this.localPeerId) && !this.canPeerClearAllFn(this.localPeerId)) return false;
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
      boardEpoch: this.clearWatermark.epoch,
      boardClearId: this.clearWatermark.clearId,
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
      const sh = this.shapesById.get(entry.shapeId);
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
        boardEpoch: this.clearWatermark.epoch,
        boardClearId: this.clearWatermark.clearId,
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
      const sh = this.shapesById.get(entry.shapeId);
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
        boardEpoch: this.clearWatermark.epoch,
        boardClearId: this.clearWatermark.clearId,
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

  /**
   * P2-03 (v0.7.6): Separates per-page clear from whole-board clear and uses deterministic
   * LWW `(epoch, clearId)` watermarks so concurrent clears converge to the EXACT same epoch!
   */
  public clearBoard(pageId?: string): boolean {
    if (!this.canPeerClearAllFn(this.localPeerId)) return false;
    const opId = this.nextOpId();
    this.rememberOpId(opId);

    if (pageId) {
      const cur = this.getPageClearWatermark(pageId);
      const nextPageEpoch = cur.epoch + 1;
      const nextPageClearId = `${nextPageEpoch}:${this.localPeerId}:${opId}`;
      this.pageClearWatermarks.set(pageId, { epoch: nextPageEpoch, clearId: nextPageClearId });
      this.pruneSupersededShapes();
      this.undoStack = this.undoStack.filter((e) => this.shapesById.has(e.shapeId));
      this.redoStack = this.redoStack.filter((e) => this.shapesById.has(e.shapeId));

      this.emitWire({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.clearWatermark.epoch,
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

    const nextEpoch = this.clearWatermark.epoch + 1;
    const nextClearId = `${nextEpoch}:${this.localPeerId}:${opId}`;
    this.clearWatermark = { epoch: nextEpoch, clearId: nextClearId };
    this.pageClearWatermarks.clear();
    this.shapesById.clear();
    this.shapeOrder = [];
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

  /** P2-08 (v0.7.6): Collision-free page ID + synchronized shared active page navigation */
  public addPage(): WhiteboardPageMeta | null {
    if (!this.canPeerAnnotateFn(this.localPeerId)) return null;
    if (this.pages.length >= MAX_PAGES_PER_WHITEBOARD) return null;
    const num = this.pages.length + 1;
    const opId = this.nextOpId();
    this.rememberOpId(opId);
    const page: WhiteboardPageMeta = {
      id: `page_${this.localPeerId}_${Date.now()}_${this.seq}_${Math.random().toString(36).slice(2, 6)}`,
      title: `Page ${num}`,
      createdAtMs: Date.now(),
    };
    this.pages.push(page);
    this.sharedActivePageRev += 1;
    this.sharedActivePageClock = `${this.sharedActivePageRev}:${this.localPeerId}:${opId}`;
    this.sharedActivePageId = page.id;
    this.activePageId = page.id;

    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.clearWatermark.epoch,
      opId,
      seq: this.seq,
      kind: "page_add",
      page,
      switchToPage: true,
      pageNavRev: this.sharedActivePageRev,
      pageNavClock: this.sharedActivePageClock,
    });
    this.onChangeFn?.();
    return page;
  }

  public selectPage(pageId: string, broadcast = true): boolean {
    if (!this.pages.some((p) => p.id === pageId)) return false;
    this.activePageId = pageId;
    if (broadcast && this.followSharedPage && this.canPeerAnnotateFn(this.localPeerId)) {
      const opId = this.nextOpId();
      this.rememberOpId(opId);
      this.sharedActivePageRev += 1;
      this.sharedActivePageClock = `${this.sharedActivePageRev}:${this.localPeerId}:${opId}`;
      this.sharedActivePageId = pageId;
      this.emitWire({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.clearWatermark.epoch,
        opId,
        seq: this.seq,
        kind: "page_select",
        pageId,
        pageNavRev: this.sharedActivePageRev,
        pageNavClock: this.sharedActivePageClock,
      });
    }
    this.onChangeFn?.();
    return true;
  }

  public deletePage(pageId: string): boolean {
    if (!this.canPeerClearAllFn(this.localPeerId)) return false;
    if (this.pages.length <= 1) return false;
    const idx = this.pages.findIndex((p) => p.id === pageId);
    if (idx < 0) return false;
    this.pages.splice(idx, 1);
    for (const [id, sh] of Array.from(this.shapesById.entries())) {
      if (sh.pageId === pageId) this.shapesById.delete(id);
    }
    this.shapeOrder = this.shapeOrder.filter((id) => this.shapesById.has(id));
    this.pageClearWatermarks.delete(pageId);

    const nextActive = this.pages[Math.max(0, idx - 1)].id;
    const opId = this.nextOpId();
    this.rememberOpId(opId);
    this.sharedActivePageRev += 1;
    this.sharedActivePageClock = `${this.sharedActivePageRev}:${this.localPeerId}:${opId}`;
    this.sharedActivePageId = nextActive;
    if (this.activePageId === pageId || this.followSharedPage) {
      this.activePageId = nextActive;
    }

    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.clearWatermark.epoch,
      opId,
      seq: this.seq,
      kind: "page_delete",
      pageId,
      nextActivePageId: nextActive,
      pageNavRev: this.sharedActivePageRev,
      pageNavClock: this.sharedActivePageClock,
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
        pageId: this.activePageId,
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
      boardEpoch: this.clearWatermark.epoch,
      opId,
      seq: this.seq,
      kind: "laser",
      pageId: this.activePageId,
      x: pt ? clamp01(pt.x) : 0,
      y: pt ? clamp01(pt.y) : 0,
      color: isValidColor(color) ? color : "#ef4444",
      displayName: this.localDisplayName,
      active: pt !== null,
    });
    this.onChangeFn?.();
  }

  /**
   * P2-04 (v0.7.6): Sends an authenticated snapshot sync request (optionally unicast to a newly connected peer)
   * and returns `true` ONLY if delivered to at least one open DataChannel.
   */
  public requestSnapshotSync(targetPeerId?: string): boolean {
    const opId = this.nextOpId();
    const syncRequestId = `sr_${opId}`;
    this.rememberOpId(opId);
    this.pendingSyncRequests.set(syncRequestId, Date.now());
    while (this.pendingSyncRequests.size > 16) {
      const firstKey = this.pendingSyncRequests.keys().next().value;
      if (firstKey) this.pendingSyncRequests.delete(firstKey);
    }
    return this.emitWire(
      {
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.clearWatermark.epoch,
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
    for (const [pid, wm] of this.pageClearWatermarks.entries()) {
      pageClearObj[pid] = { ...wm };
    }
    return {
      version: BOARD_EXPORT_VERSION,
      format: BOARD_EXPORT_FORMAT,
      targetId: this.targetId,
      clearEpoch: this.clearWatermark.epoch,
      clearId: this.clearWatermark.clearId,
      pageClearWatermarks: pageClearObj,
      pages: this.pages.map((p) => ({ ...p })),
      activePageId: this.sharedActivePageId,
      sharedActivePageRev: this.sharedActivePageRev,
      sharedActivePageClock: this.sharedActivePageClock,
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
    const serializedSnap = JSON.stringify(snapshot);
    const totalBytes = utf8ByteLength(serializedSnap);
    if (totalBytes > MAX_BOARD_IMPORT_BYTES) {
      return;
    }

    // Small snapshots fit safely in a single inline wire message (< 20 KiB)
    if (totalBytes <= INLINE_SNAPSHOT_MAX_BYTES) {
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

    // P2-01 (v0.7.6): Large snapshots (> 20 KiB, up to 2 MiB / 2,000 shapes) are chunked <= 24 KiB UTF-8!
    const chunks = splitStringByUtf8Bytes(serializedSnap, MAX_SNAPSHOT_CHUNK_BYTES);
    if (chunks.length > MAX_SNAPSHOT_CHUNKS) {
      return;
    }
    const transferId = `tx_${this.nextOpId()}`;
    this.outboundTransfers.set(transferId, {
      transferId,
      inReplyToRequestId: options.inReplyToRequestId,
      isBoardReplace: Boolean(options.isBoardReplace),
      totalBytes,
      chunks,
      createdAtMs: Date.now(),
    });
    while (this.outboundTransfers.size > MAX_CACHED_OUTBOUND_TRANSFERS) {
      const oldestKey = this.outboundTransfers.keys().next().value;
      if (oldestKey) this.outboundTransfers.delete(oldestKey);
    }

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
          chunkIndex: i,
          totalChunks: chunks.length,
          totalBytes,
          data: chunks[i],
        },
        options.targetPeerId
      );
    }
  }

  /**
   * P1-01 (v0.7.6): Importing/replacing the entire shared board STRICTLY requires `canPeerClearAll`
   * (Host / Co-host / Presenter management privilege), NEVER mere drawing permission!
   */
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
        if (rawP && typeof rawP === "object") {
          const id = sanitizeLabel((rawP as Record<string, unknown>).id, 80);
          const title = sanitizeLabel((rawP as Record<string, unknown>).title, 40) || "Page";
          if (id) validPages.push({ id, title, createdAtMs: Date.now() });
        }
      }
    }
    if (validPages.length === 0) {
      validPages.push({ id: "page-1", title: "Page 1", createdAtMs: Date.now() });
    }
    const validPageIds = new Set(validPages.map((p) => p.id));

    const opId = this.nextOpId();
    const nextEpoch = this.clearWatermark.epoch + 1;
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

    this.clearWatermark = { epoch: nextEpoch, clearId: nextClearId };
    this.pageClearWatermarks.clear();
    this.pages = validPages;
    const targetActive =
      typeof obj.activePageId === "string" && validPageIds.has(obj.activePageId)
        ? obj.activePageId
        : validPages[0].id;
    this.sharedActivePageRev += 1;
    this.sharedActivePageClock = `${this.sharedActivePageRev}:${this.localPeerId}:${opId}`;
    this.sharedActivePageId = targetActive;
    this.activePageId = targetActive;

    this.shapesById.clear();
    this.shapeOrder = [];
    for (const sh of importedShapes) {
      this.shapesById.set(sh.id, sh);
      this.shapeOrder.push(sh.id);
    }
    this.undoStack = [];
    this.redoStack = [];

    this.transmitSnapshot(this.exportSnapshot(), { isBoardReplace: true });
    this.onChangeFn?.();
    return { ok: true, shapeCount: importedShapes.length };
  }

  private applyValidatedSnapshot(
    fromPeerId: string,
    snap: CollabBoardSnapshot,
    options: { isBoardReplace: boolean; inReplyToRequestId?: string; nowMs: number }
  ): boolean {
    if (
      !snap ||
      typeof snap !== "object" ||
      snap.format !== BOARD_EXPORT_FORMAT ||
      snap.version !== BOARD_EXPORT_VERSION ||
      snap.targetId !== this.targetId ||
      !Array.isArray(snap.shapes) ||
      snap.shapes.length > MAX_OPS_PER_BOARD
    ) {
      return false;
    }

    const senderCanClear = this.canPeerClearAllFn(fromPeerId);
    const senderCanAnnotate = this.canPeerAnnotateFn(fromPeerId);

    // P1-01 (v0.7.6): STRICT authorization enforcement!
    if (options.isBoardReplace) {
      if (!senderCanClear) return false;
    } else {
      // Drawing-banned peers can NEVER send snapshots to alter other peers' boards!
      if (!senderCanAnnotate && !senderCanClear) return false;
      const isSolicited =
        Boolean(options.inReplyToRequestId && this.pendingSyncRequests.has(options.inReplyToRequestId));
      // Unsolicited snapshots from non-clear-authorized peers are strictly rejected!
      if (!isSolicited && !senderCanClear) return false;
      if (options.inReplyToRequestId) {
        this.pendingSyncRequests.delete(options.inReplyToRequestId);
      }
    }

    const incWm: ClearWatermark = {
      epoch: typeof snap.clearEpoch === "number" && snap.clearEpoch >= 1 ? Math.floor(snap.clearEpoch) : 1,
      clearId: typeof snap.clearId === "string" ? sanitizeLabel(snap.clearId, 128) : "",
    };
    const wmCmp = compareWatermarks(incWm, this.clearWatermark);
    if (wmCmp < 0) return false;

    const isFreshEmptyReceiver = this.shapeOrder.length === 0 && !this.hasReceivedInitialSync;
    const canAdvanceClearWatermark = senderCanClear || isFreshEmptyReceiver;

    if (wmCmp > 0) {
      if (!canAdvanceClearWatermark) {
        // Non-clear-authorized peer CANNOT wipe an already-populated board via higher clearEpoch!
        return false;
      }
      this.clearWatermark = incWm;
      this.shapesById.clear();
      this.shapeOrder = [];
      this.undoStack = [];
      this.redoStack = [];
    }

    // Merge per-page clear watermarks (only if authorized or fresh empty receiver)
    if (canAdvanceClearWatermark && snap.pageClearWatermarks && typeof snap.pageClearWatermarks === "object") {
      for (const [pid, rawWm] of Object.entries(snap.pageClearWatermarks)) {
        const cleanPid = sanitizeLabel(pid, 80);
        if (!cleanPid || !rawWm || typeof rawWm !== "object") continue;
        const pWm: ClearWatermark = {
          epoch: typeof rawWm.epoch === "number" && rawWm.epoch >= 0 ? Math.floor(rawWm.epoch) : 0,
          clearId: typeof rawWm.clearId === "string" ? sanitizeLabel(rawWm.clearId, 128) : "",
        };
        const curPWm = this.getPageClearWatermark(cleanPid);
        if (compareWatermarks(pWm, curPWm) > 0) {
          this.pageClearWatermarks.set(cleanPid, pWm);
        }
      }
    }

    // Merge / replace pages
    if (Array.isArray(snap.pages) && snap.pages.length > 0) {
      if (options.isBoardReplace || wmCmp > 0 || isFreshEmptyReceiver) {
        this.pages = snap.pages.slice(0, MAX_PAGES_PER_WHITEBOARD).map((p) => ({
          id: sanitizeLabel(p.id, 80) || "page-1",
          title: sanitizeLabel(p.title, 40) || "Page",
          createdAtMs: typeof p.createdAtMs === "number" ? p.createdAtMs : options.nowMs,
        }));
      } else {
        for (const p of snap.pages) {
          if (this.pages.length >= MAX_PAGES_PER_WHITEBOARD) break;
          const pid = sanitizeLabel(p.id, 80);
          if (pid && !this.pages.some((cur) => cur.id === pid)) {
            this.pages.push({
              id: pid,
              title: sanitizeLabel(p.title, 40) || "Page",
              createdAtMs: typeof p.createdAtMs === "number" ? p.createdAtMs : options.nowMs,
            });
          }
        }
      }
      const snapNavRev = typeof snap.sharedActivePageRev === "number" ? snap.sharedActivePageRev : 0;
      const snapNavClock = typeof snap.sharedActivePageClock === "string" ? snap.sharedActivePageClock : "";
      const shouldUpdateNav =
        options.isBoardReplace ||
        isFreshEmptyReceiver ||
        snapNavRev > this.sharedActivePageRev ||
        (snapNavRev === this.sharedActivePageRev && snapNavClock > this.sharedActivePageClock);
      if (shouldUpdateNav && this.pages.some((p) => p.id === snap.activePageId)) {
        this.sharedActivePageRev = Math.max(this.sharedActivePageRev, snapNavRev);
        this.sharedActivePageClock = snapNavClock || this.sharedActivePageClock;
        this.sharedActivePageId = snap.activePageId;
        if (this.followSharedPage || isFreshEmptyReceiver || options.isBoardReplace) {
          this.activePageId = snap.activePageId;
        }
      }
    }

    // Prune superseded shapes before merging incoming shapes
    this.pruneSupersededShapes();

    // P2-02 (v0.7.6): Merge shapes WITH per-shape rev & tombstone updates so Undo/Redo converges!
    for (const rawSh of snap.shapes) {
      const author = sanitizeLabel((rawSh as BoardShapeItem)?.authorPeerId, 64) || fromPeerId;
      const sh = sanitizeShape(rawSh, author);
      if (!sh) continue;
      this.upsertShapeDeterministic(sh);
    }
    this.trimBoundedHistory();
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
    if (!this.pages.some((p) => p.id === targetPageId)) return;
    const incRev = typeof rev === "number" && Number.isFinite(rev) ? rev : this.sharedActivePageRev + 1;
    const incClock = typeof clock === "string" ? clock : `${incRev}:${targetPageId}`;
    const wins =
      forceSwitch ||
      incRev > this.sharedActivePageRev ||
      (incRev === this.sharedActivePageRev && incClock >= this.sharedActivePageClock);
    if (wins) {
      this.sharedActivePageRev = Math.max(this.sharedActivePageRev, incRev);
      this.sharedActivePageClock = incClock;
      this.sharedActivePageId = targetPageId;
      if (this.followSharedPage) {
        this.activePageId = targetPageId;
      }
    }
  }

  public applyRemotePayload(fromPeerId: string, rawJson: string, nowMs = Date.now()): boolean {
    if (!fromPeerId || fromPeerId === this.localPeerId) return false;
    this.pruneExpiredTransfers(nowMs);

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

    // Ephemeral laser pointer
    if (msg.kind === "laser") {
      if (!this.canPeerAnnotateFn(fromPeerId)) return false;
      if (!msg.active) {
        this.lasersByPeer.delete(fromPeerId);
      } else {
        this.lasersByPeer.set(fromPeerId, {
          peerId: fromPeerId,
          displayName: sanitizeLabel(msg.displayName, 40) || fromPeerId.slice(0, 8),
          color: isValidColor(msg.color) ? msg.color : "#ef4444",
          targetId: this.targetId,
          pageId: sanitizeLabel(msg.pageId, 80) || this.activePageId,
          x: clamp01(msg.x),
          y: clamp01(msg.y),
          updatedAtMs: nowMs,
        });
      }
      this.onChangeFn?.();
      return true;
    }

    // Snapshot request: ANY authenticated peer (even read-only viewer) may request current board state;
    // only peers with annotation/clear privilege respond so receivers accept the snapshot cleanly!
    if (msg.kind === "snapshot_request") {
      if (!this.canPeerAnnotateFn(this.localPeerId) && !this.canPeerClearAllFn(this.localPeerId)) {
        return true;
      }
      if (
        this.shapeOrder.length > 0 ||
        this.clearWatermark.epoch > 1 ||
        this.pages.length > 1 ||
        this.pageClearWatermarks.size > 0
      ) {
        this.transmitSnapshot(this.exportSnapshot(), {
          inReplyToRequestId: msg.syncRequestId,
          targetPeerId: fromPeerId,
        });
      }
      return true;
    }

    // Snapshot ACK / missing-chunk retransmit request (P2-01)
    if (msg.kind === "snapshot_ack") {
      const outTx = this.outboundTransfers.get(msg.transferId);
      if (!outTx) return true;
      if (msg.complete) {
        this.outboundTransfers.delete(msg.transferId);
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
                boardEpoch: this.clearWatermark.epoch,
                opId: resendOpId,
                seq: this.seq,
                kind: "snapshot_chunk",
                transferId: outTx.transferId,
                inReplyToRequestId: outTx.inReplyToRequestId,
                isBoardReplace: outTx.isBoardReplace,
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

    // P2-01: Chunked snapshot assembly (with P1-01 authorization gate BEFORE buffering!)
    if (msg.kind === "snapshot_chunk") {
      const senderCanClear = this.canPeerClearAllFn(fromPeerId);
      const senderCanAnnotate = this.canPeerAnnotateFn(fromPeerId);
      if (msg.isBoardReplace) {
        if (!senderCanClear) return false;
      } else {
        if (!senderCanAnnotate && !senderCanClear) return false;
        const solicited = Boolean(msg.inReplyToRequestId && this.pendingSyncRequests.has(msg.inReplyToRequestId));
        if (!solicited && !senderCanClear) return false;
      }
      if (
        typeof msg.transferId !== "string" ||
        !msg.transferId ||
        typeof msg.chunkIndex !== "number" ||
        typeof msg.totalChunks !== "number" ||
        msg.totalChunks < 1 ||
        msg.totalChunks > MAX_SNAPSHOT_CHUNKS ||
        msg.chunkIndex < 0 ||
        msg.chunkIndex >= msg.totalChunks ||
        typeof msg.totalBytes !== "number" ||
        msg.totalBytes <= 0 ||
        msg.totalBytes > MAX_BOARD_IMPORT_BYTES ||
        typeof msg.data !== "string" ||
        utf8ByteLength(msg.data) > MAX_SNAPSHOT_CHUNK_BYTES + 1024
      ) {
        return false;
      }
      const key = `${fromPeerId}:${msg.transferId}`;
      let tr = this.incomingTransfers.get(key);
      if (!tr) {
        if (this.incomingTransfers.size >= MAX_PENDING_INCOMING_TRANSFERS) {
          const oldest = this.incomingTransfers.keys().next().value;
          if (oldest) this.incomingTransfers.delete(oldest);
        }
        tr = {
          transferId: msg.transferId,
          fromPeerId,
          inReplyToRequestId: msg.inReplyToRequestId,
          isBoardReplace: Boolean(msg.isBoardReplace),
          totalChunks: msg.totalChunks,
          totalBytes: msg.totalBytes,
          chunks: new Map(),
          receivedBytes: 0,
          startedAtMs: nowMs,
          lastChunkAtMs: nowMs,
        };
        this.incomingTransfers.set(key, tr);
      }
      if (tr.totalChunks !== msg.totalChunks || tr.totalBytes !== msg.totalBytes) {
        return false;
      }
      if (!tr.chunks.has(msg.chunkIndex)) {
        const chunkBytes = utf8ByteLength(msg.data);
        if (tr.receivedBytes + chunkBytes > MAX_BOARD_IMPORT_BYTES) {
          this.incomingTransfers.delete(key);
          return false;
        }
        tr.chunks.set(msg.chunkIndex, msg.data);
        tr.receivedBytes += chunkBytes;
      }
      tr.lastChunkAtMs = nowMs;

      if (tr.chunks.size === tr.totalChunks) {
        const ordered: string[] = [];
        for (let i = 0; i < tr.totalChunks; i += 1) {
          const part = tr.chunks.get(i);
          if (part === undefined) return false;
          ordered.push(part);
        }
        const fullJson = ordered.join("");
        this.incomingTransfers.delete(key);

        if (fullJson.includes("__proto__") || fullJson.includes('"constructor"') || fullJson.includes('"prototype"')) {
          return false;
        }
        let parsedSnap: CollabBoardSnapshot;
        try {
          parsedSnap = JSON.parse(fullJson) as CollabBoardSnapshot;
        } catch {
          return false;
        }
        const applied = this.applyValidatedSnapshot(fromPeerId, parsedSnap, {
          isBoardReplace: tr.isBoardReplace,
          inReplyToRequestId: tr.inReplyToRequestId,
          nowMs,
        });
        // Send completion ACK back to sender so sender drops cached chunks
        const ackOpId = this.nextOpId();
        this.rememberOpId(ackOpId);
        this.emitWire(
          {
            v: COLLAB_PROTOCOL_VERSION,
            roomId: this.roomId,
            targetId: this.targetId,
            boardEpoch: this.clearWatermark.epoch,
            opId: ackOpId,
            seq: this.seq,
            kind: "snapshot_ack",
            transferId: tr.transferId,
            inReplyToRequestId: tr.inReplyToRequestId,
            complete: true,
          },
          fromPeerId
        );
        return applied;
      }
      return true;
    }

    if (msg.kind === "board_replace") {
      return this.applyValidatedSnapshot(fromPeerId, msg.snapshot, {
        isBoardReplace: true,
        nowMs,
      });
    }

    if (msg.kind === "snapshot_state") {
      return this.applyValidatedSnapshot(fromPeerId, msg.snapshot, {
        isBoardReplace: false,
        inReplyToRequestId: msg.inReplyToRequestId,
        nowMs,
      });
    }

    // Reject stale-epoch operations relative to whole-board clear watermark
    if (msg.boardEpoch < this.clearWatermark.epoch) {
      return false;
    }

    if (msg.kind === "board_clear") {
      if (!this.canPeerClearAllFn(fromPeerId)) return false;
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
        this.pageClearWatermarks.set(msg.pageId, incPageWm);
        this.pruneSupersededShapes();
        this.undoStack = this.undoStack.filter((e) => this.shapesById.has(e.shapeId));
        this.redoStack = this.redoStack.filter((e) => this.shapesById.has(e.shapeId));
        this.onChangeFn?.();
        return true;
      }

      // P2-03 (v0.7.6): Convergent LWW whole-board clear — NEVER does `this.epoch + 1` on remote receipt!
      const incWm: ClearWatermark = {
        epoch: Math.floor(msg.boardEpoch),
        clearId:
          typeof msg.clearId === "string" && msg.clearId
            ? sanitizeLabel(msg.clearId, 128)
            : `${msg.boardEpoch}:${fromPeerId}:${msg.opId}`,
      };
      if (compareWatermarks(incWm, this.clearWatermark) <= 0) {
        return false;
      }
      this.clearWatermark = incWm;
      this.pageClearWatermarks.clear();
      this.pruneSupersededShapes();
      this.undoStack = this.undoStack.filter((e) => this.shapesById.has(e.shapeId));
      this.redoStack = this.redoStack.filter((e) => this.shapesById.has(e.shapeId));
      this.onChangeFn?.();
      return true;
    }

    if (!this.canPeerAnnotateFn(fromPeerId)) return false;

    if (msg.kind === "shape_add") {
      const sh = sanitizeShape(msg.shape, fromPeerId);
      if (!sh) return false;
      sh.boardEpoch = msg.boardEpoch;
      if (typeof msg.boardClearId === "string") sh.boardClearId = sanitizeLabel(msg.boardClearId, 128);
      if (typeof msg.pageClearEpoch === "number") sh.pageClearEpoch = Math.floor(msg.pageClearEpoch);
      if (typeof msg.pageClearId === "string") sh.pageClearId = sanitizeLabel(msg.pageClearId, 128);
      if (!this.upsertShapeDeterministic(sh)) return false;
      this.trimBoundedHistory();
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "shape_set_deleted") {
      const sh = this.shapesById.get(msg.shapeId);
      if (!sh) return false;
      const isAuthor = sh.authorPeerId === fromPeerId;
      if (!isAuthor && !this.canPeerClearAllFn(fromPeerId)) return false;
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
      if (this.pages.length >= MAX_PAGES_PER_WHITEBOARD) return false;
      const id = sanitizeLabel(msg.page?.id, 80);
      const title = sanitizeLabel(msg.page?.title, 40) || `Page ${this.pages.length + 1}`;
      if (!id || this.pages.some((p) => p.id === id)) return false;
      this.pages.push({ id, title, createdAtMs: nowMs });
      // P2-08 (v0.7.6): Synchronize active page in Follow/Shared mode!
      if (msg.switchToPage !== false) {
        this.applyPageNavUpdate(id, msg.pageNavRev, msg.pageNavClock);
      }
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "page_select") {
      if (this.pages.some((p) => p.id === msg.pageId)) {
        this.applyPageNavUpdate(msg.pageId, msg.pageNavRev, msg.pageNavClock);
        this.onChangeFn?.();
        return true;
      }
      return false;
    }

    if (msg.kind === "page_delete") {
      if (!this.canPeerClearAllFn(fromPeerId)) return false;
      if (this.pages.length <= 1) return false;
      const idx = this.pages.findIndex((p) => p.id === msg.pageId);
      if (idx < 0) return false;
      this.pages.splice(idx, 1);
      for (const [id, sh] of Array.from(this.shapesById.entries())) {
        if (sh.pageId === msg.pageId) this.shapesById.delete(id);
      }
      this.shapeOrder = this.shapeOrder.filter((id) => this.shapesById.has(id));
      this.pageClearWatermarks.delete(msg.pageId);
      const fallback = this.pages.some((p) => p.id === msg.nextActivePageId)
        ? msg.nextActivePageId
        : this.pages[0].id;
      this.applyPageNavUpdate(fallback, msg.pageNavRev, msg.pageNavClock, this.activePageId === msg.pageId);
      if (!this.pages.some((p) => p.id === this.activePageId)) {
        this.activePageId = fallback;
      }
      this.onChangeFn?.();
      return true;
    }

    return false;
  }
}
