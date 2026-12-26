import {
  BOARD_EXPORT_FORMAT,
  BOARD_EXPORT_VERSION,
  COLLAB_PROTOCOL_VERSION,
  MAX_BOARD_IMPORT_BYTES,
  MAX_OPS_PER_BOARD,
  MAX_PAGES_PER_WHITEBOARD,
  MAX_POINTS_PER_STROKE,
  MAX_TEXT_ITEM_CHARS,
  type BoardShapeItem,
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
  const pageId = sanitizeLabel(obj.pageId, 64);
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

export interface CollabBoardEngineOptions {
  roomId: string;
  targetId: string;
  localPeerId: string;
  localDisplayName: string;
  canPeerAnnotate: (peerId: string) => boolean;
  canPeerClearAll: (peerId: string) => boolean;
  onBroadcast: (wireJson: string) => void;
  onChange?: () => void;
}

export class CollabBoardEngine {
  private readonly roomId: string;
  private readonly targetId: string;
  private readonly localPeerId: string;
  private readonly localDisplayName: string;
  private readonly canPeerAnnotateFn: (peerId: string) => boolean;
  private readonly canPeerClearAllFn: (peerId: string) => boolean;
  private readonly onBroadcastFn: (wireJson: string) => void;
  private readonly onChangeFn?: () => void;

  private clearEpoch = 1;
  private seq = 0;
  private pages: WhiteboardPageMeta[] = [
    { id: "page-1", title: "Page 1", createdAtMs: Date.now() },
  ];
  private activePageId = "page-1";
  private shapesById = new Map<string, BoardShapeItem>();
  private shapeOrder: string[] = [];
  private seenOpIds = new Set<string>();
  private seenOpIdOrder: string[] = [];
  private undoStack: Array<{ shapeId: string; prevDeleted: boolean; nextDeleted: boolean }> = [];
  private redoStack: Array<{ shapeId: string; prevDeleted: boolean; nextDeleted: boolean }> = [];
  private lasersByPeer = new Map<string, LaserPointerState>();
  private lastLaserSentAtMs = 0;
  private peerRateWindow = new Map<string, { windowStartMs: number; count: number }>();

  constructor(options: CollabBoardEngineOptions) {
    this.roomId = options.roomId;
    this.targetId = options.targetId;
    this.localPeerId = options.localPeerId;
    this.localDisplayName = options.localDisplayName;
    this.canPeerAnnotateFn = options.canPeerAnnotate;
    this.canPeerClearAllFn = options.canPeerClearAll;
    this.onBroadcastFn = options.onBroadcast;
    this.onChangeFn = options.onChange;
  }

  public get boardTargetId(): string { return this.targetId; }
  public get currentClearEpoch(): number { return this.clearEpoch; }
  public get currentPages(): WhiteboardPageMeta[] { return [...this.pages]; }
  public get currentActivePageId(): string { return this.activePageId; }
  public get canUndo(): boolean { return this.undoStack.length > 0; }
  public get canRedo(): boolean { return this.redoStack.length > 0; }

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
    if (this.lasersByPeer.delete(peerId)) {
      this.onChangeFn?.();
    }
    this.peerRateWindow.delete(peerId);
  }

  private nextOpId(): string {
    this.seq += 1;
    return `${this.localPeerId}_${this.clearEpoch}_${this.seq}_${Math.random().toString(36).slice(2, 6)}`;
  }

  private rememberOpId(opId: string): boolean {
    if (this.seenOpIds.has(opId)) return false;
    this.seenOpIds.add(opId);
    this.seenOpIdOrder.push(opId);
    while (this.seenOpIdOrder.length > MAX_OPS_PER_BOARD * 2) {
      const old = this.seenOpIdOrder.shift();
      if (old) this.seenOpIds.delete(old);
    }
    return true;
  }

  private checkPeerRateLimit(peerId: string, nowMs: number): boolean {
    const rec = this.peerRateWindow.get(peerId);
    if (!rec || nowMs - rec.windowStartMs >= 1000) {
      this.peerRateWindow.set(peerId, { windowStartMs: nowMs, count: 1 });
      return true;
    }
    rec.count += 1;
    return rec.count <= MAX_OPS_PER_PEER_PER_SEC;
  }

  private trimBoundedHistory(): void {
    while (this.shapeOrder.length > MAX_OPS_PER_BOARD) {
      const oldest = this.shapeOrder.shift();
      if (oldest) this.shapesById.delete(oldest);
    }
  }

  private emitWire(msg: CollabWireMessage): void {
    this.onBroadcastFn(JSON.stringify(msg));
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
    const shape = sanitizeShape(
      {
        id: `sh_${this.nextOpId()}`,
        pageId: params.pageId ?? this.activePageId,
        authorPeerId: this.localPeerId,
        authorName: this.localDisplayName,
        tool: params.tool,
        color: params.color,
        width: params.width,
        opacity: params.opacity,
        points: params.points,
        text: params.text,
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
      boardEpoch: this.clearEpoch,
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
      boardEpoch: this.clearEpoch,
      opId,
      seq: this.seq,
      kind: "shape_set_deleted",
      shapeId,
      deleted: true,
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
      this.redoStack.push(entry);
      const opId = this.nextOpId();
      this.rememberOpId(opId);
      this.emitWire({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.clearEpoch,
        opId,
        seq: this.seq,
        kind: "shape_set_deleted",
        shapeId: entry.shapeId,
        deleted: entry.prevDeleted,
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
      this.undoStack.push(entry);
      const opId = this.nextOpId();
      this.rememberOpId(opId);
      this.emitWire({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.clearEpoch,
        opId,
        seq: this.seq,
        kind: "shape_set_deleted",
        shapeId: entry.shapeId,
        deleted: entry.nextDeleted,
      });
      this.onChangeFn?.();
      return true;
    }
    return false;
  }

  public clearBoard(pageId?: string): boolean {
    if (!this.canPeerClearAllFn(this.localPeerId)) return false;
    this.clearEpoch += 1;
    if (pageId) {
      for (const [id, sh] of Array.from(this.shapesById.entries())) {
        if (sh.pageId === pageId) this.shapesById.delete(id);
      }
      this.shapeOrder = this.shapeOrder.filter((id) => this.shapesById.has(id));
    } else {
      this.shapesById.clear();
      this.shapeOrder = [];
    }
    this.undoStack = [];
    this.redoStack = [];
    const opId = this.nextOpId();
    this.rememberOpId(opId);
    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.clearEpoch,
      opId,
      seq: this.seq,
      kind: "board_clear",
      ...(pageId ? { pageId } : {}),
    });
    this.onChangeFn?.();
    return true;
  }

  public addPage(): WhiteboardPageMeta | null {
    if (!this.canPeerAnnotateFn(this.localPeerId)) return null;
    if (this.pages.length >= MAX_PAGES_PER_WHITEBOARD) return null;
    const num = this.pages.length + 1;
    const page: WhiteboardPageMeta = {
      id: `page-${Date.now()}-${num}`,
      title: `Page ${num}`,
      createdAtMs: Date.now(),
    };
    this.pages.push(page);
    this.activePageId = page.id;
    const opId = this.nextOpId();
    this.rememberOpId(opId);
    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.clearEpoch,
      opId,
      seq: this.seq,
      kind: "page_add",
      page,
    });
    this.onChangeFn?.();
    return page;
  }

  public selectPage(pageId: string, broadcast = true): boolean {
    if (!this.pages.some((p) => p.id === pageId)) return false;
    this.activePageId = pageId;
    if (broadcast && this.canPeerAnnotateFn(this.localPeerId)) {
      const opId = this.nextOpId();
      this.rememberOpId(opId);
      this.emitWire({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: this.roomId,
        targetId: this.targetId,
        boardEpoch: this.clearEpoch,
        opId,
        seq: this.seq,
        kind: "page_select",
        pageId,
      });
    }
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
      boardEpoch: this.clearEpoch,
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

  public requestSnapshotSync(): void {
    const opId = this.nextOpId();
    this.rememberOpId(opId);
    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.clearEpoch,
      opId,
      seq: this.seq,
      kind: "snapshot_request",
    });
  }

  public exportSnapshot(): CollabBoardSnapshot {
    return {
      version: BOARD_EXPORT_VERSION,
      format: BOARD_EXPORT_FORMAT,
      targetId: this.targetId,
      clearEpoch: this.clearEpoch,
      pages: this.pages.map((p) => ({ ...p })),
      activePageId: this.activePageId,
      shapes: this.getAllShapes().map((s) => ({ ...s, points: s.points.map((p) => ({ ...p })) })),
    };
  }

  public exportJsonString(): string {
    return JSON.stringify(this.exportSnapshot(), null, 2);
  }

  public importJsonString(rawJson: string): { ok: true; shapeCount: number } | { ok: false; error: string } {
    if (!this.canPeerClearAllFn(this.localPeerId) && !this.canPeerAnnotateFn(this.localPeerId)) {
      return { ok: false, error: "Annotation permission required to import board." };
    }
    if (rawJson.length > MAX_BOARD_IMPORT_BYTES) {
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
          const id = sanitizeLabel((rawP as Record<string, unknown>).id, 64);
          const title = sanitizeLabel((rawP as Record<string, unknown>).title, 40) || "Page";
          if (id) validPages.push({ id, title, createdAtMs: Date.now() });
        }
      }
    }
    if (validPages.length === 0) {
      validPages.push({ id: "page-1", title: "Page 1", createdAtMs: Date.now() });
    }
    const validPageIds = new Set(validPages.map((p) => p.id));
    const importedShapes: BoardShapeItem[] = [];
    for (const rawSh of obj.shapes) {
      const sh = sanitizeShape(rawSh, this.localPeerId);
      if (!sh) return { ok: false, error: "Malformed shape entry found in board JSON." };
      if (!validPageIds.has(sh.pageId)) sh.pageId = validPages[0].id;
      importedShapes.push(sh);
    }

    this.clearEpoch += 1;
    this.pages = validPages;
    this.activePageId =
      typeof obj.activePageId === "string" && validPageIds.has(obj.activePageId)
        ? obj.activePageId
        : validPages[0].id;
    this.shapesById.clear();
    this.shapeOrder = [];
    for (const sh of importedShapes) {
      this.shapesById.set(sh.id, sh);
      this.shapeOrder.push(sh.id);
    }
    this.undoStack = [];
    this.redoStack = [];

    const opId = this.nextOpId();
    this.rememberOpId(opId);
    this.emitWire({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: this.roomId,
      targetId: this.targetId,
      boardEpoch: this.clearEpoch,
      opId,
      seq: this.seq,
      kind: "snapshot_state",
      snapshot: this.exportSnapshot(),
    });
    this.onChangeFn?.();
    return { ok: true, shapeCount: importedShapes.length };
  }

  public applyRemotePayload(fromPeerId: string, rawJson: string, nowMs = Date.now()): boolean {
    if (!fromPeerId || fromPeerId === this.localPeerId) return false;
    if (!this.checkPeerRateLimit(fromPeerId, nowMs)) return false;

    let msg: CollabWireMessage;
    try {
      msg = JSON.parse(rawJson) as CollabWireMessage;
    } catch {
      return false;
    }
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
          pageId: sanitizeLabel(msg.pageId, 64) || this.activePageId,
          x: clamp01(msg.x),
          y: clamp01(msg.y),
          updatedAtMs: nowMs,
        });
      }
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "snapshot_request") {
      if (this.shapeOrder.length > 0 || this.clearEpoch > 1 || this.pages.length > 1) {
        const snapOpId = this.nextOpId();
        this.rememberOpId(snapOpId);
        this.emitWire({
          v: COLLAB_PROTOCOL_VERSION,
          roomId: this.roomId,
          targetId: this.targetId,
          boardEpoch: this.clearEpoch,
          opId: snapOpId,
          seq: this.seq,
          kind: "snapshot_state",
          snapshot: this.exportSnapshot(),
        });
      }
      return true;
    }

    if (!this.rememberOpId(msg.opId)) return false;
    if (msg.boardEpoch < this.clearEpoch) return false;

    if (msg.kind === "board_clear") {
      if (!this.canPeerClearAllFn(fromPeerId)) return false;
      this.clearEpoch = Math.max(this.clearEpoch + 1, msg.boardEpoch);
      if (msg.pageId) {
        for (const [id, sh] of Array.from(this.shapesById.entries())) {
          if (sh.pageId === msg.pageId) this.shapesById.delete(id);
        }
        this.shapeOrder = this.shapeOrder.filter((id) => this.shapesById.has(id));
      } else {
        this.shapesById.clear();
        this.shapeOrder = [];
      }
      this.undoStack = [];
      this.redoStack = [];
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "snapshot_state") {
      const snap = msg.snapshot;
      if (
        !snap ||
        snap.format !== BOARD_EXPORT_FORMAT ||
        snap.version !== BOARD_EXPORT_VERSION ||
        snap.targetId !== this.targetId ||
        !Array.isArray(snap.shapes) ||
        snap.shapes.length > MAX_OPS_PER_BOARD
      ) {
        return false;
      }
      if (snap.clearEpoch < this.clearEpoch) return false;
      const isNewerEpoch = snap.clearEpoch > this.clearEpoch;
      if (isNewerEpoch || this.shapeOrder.length === 0) {
        this.clearEpoch = snap.clearEpoch;
        if (Array.isArray(snap.pages) && snap.pages.length > 0) {
          this.pages = snap.pages.slice(0, MAX_PAGES_PER_WHITEBOARD).map((p) => ({
            id: sanitizeLabel(p.id, 64) || "page-1",
            title: sanitizeLabel(p.title, 40) || "Page",
            createdAtMs: typeof p.createdAtMs === "number" ? p.createdAtMs : nowMs,
          }));
          if (this.pages.some((p) => p.id === snap.activePageId)) {
            this.activePageId = snap.activePageId;
          }
        }
        if (isNewerEpoch) {
          this.shapesById.clear();
          this.shapeOrder = [];
        }
      } else if (Array.isArray(snap.pages) && snap.pages.length > 0) {
        for (const p of snap.pages) {
          if (this.pages.length >= MAX_PAGES_PER_WHITEBOARD) break;
          const pid = sanitizeLabel(p.id, 64);
          if (pid && !this.pages.some((cur) => cur.id === pid)) {
            this.pages.push({
              id: pid,
              title: sanitizeLabel(p.title, 40) || "Page",
              createdAtMs: typeof p.createdAtMs === "number" ? p.createdAtMs : nowMs,
            });
          }
        }
      }
      for (const rawSh of snap.shapes) {
        const author = sanitizeLabel((rawSh as BoardShapeItem)?.authorPeerId, 64) || fromPeerId;
        const sh = sanitizeShape(rawSh, author);
        if (!sh) continue;
        if (!this.shapesById.has(sh.id)) {
          this.shapesById.set(sh.id, sh);
          this.shapeOrder.push(sh.id);
        }
      }
      this.trimBoundedHistory();
      this.onChangeFn?.();
      return true;
    }

    if (!this.canPeerAnnotateFn(fromPeerId)) return false;

    if (msg.kind === "shape_add") {
      const sh = sanitizeShape(msg.shape, fromPeerId);
      if (!sh) return false;
      if (!this.shapesById.has(sh.id)) {
        this.shapesById.set(sh.id, sh);
        this.shapeOrder.push(sh.id);
        this.trimBoundedHistory();
        this.onChangeFn?.();
      }
      return true;
    }

    if (msg.kind === "shape_set_deleted") {
      const sh = this.shapesById.get(msg.shapeId);
      if (!sh) return false;
      const isAuthor = sh.authorPeerId === fromPeerId;
      if (!isAuthor && !this.canPeerClearAllFn(fromPeerId)) return false;
      sh.deleted = Boolean(msg.deleted);
      if (sh.deleted) sh.deletedByPeerId = fromPeerId;
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "page_add") {
      if (this.pages.length >= MAX_PAGES_PER_WHITEBOARD) return false;
      const id = sanitizeLabel(msg.page?.id, 64);
      const title = sanitizeLabel(msg.page?.title, 40) || `Page ${this.pages.length + 1}`;
      if (!id || this.pages.some((p) => p.id === id)) return false;
      this.pages.push({ id, title, createdAtMs: nowMs });
      this.onChangeFn?.();
      return true;
    }

    if (msg.kind === "page_select") {
      if (this.pages.some((p) => p.id === msg.pageId)) {
        this.activePageId = msg.pageId;
        this.onChangeFn?.();
        return true;
      }
      return false;
    }

    return false;
  }
}
