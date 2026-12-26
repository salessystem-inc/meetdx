import { canSnapshotPeerAssertShapeDeletion, type CollabAuthzContext } from "./authz";
import {
  BOARD_EXPORT_FORMAT,
  BOARD_EXPORT_VERSION,
  MAX_OPS_PER_BOARD,
  MAX_PAGES_PER_WHITEBOARD,
  MAX_POINTS_PER_STROKE,
  MAX_TEXT_ITEM_CHARS,
  type BoardShapeItem,
  type ClearWatermark,
  type NormalizedPoint,
  type PageDeletionTombstone,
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

export function clamp01(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

export function sanitizeLabel(input: unknown, maxLen: number): string {
  if (typeof input !== "string") return "";
  return input.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, maxLen);
}

export function isValidColor(c: unknown): c is string {
  return typeof c === "string" && HEX_COLOR_RE.test(c);
}

export function compareWatermarks(a: ClearWatermark, b: ClearWatermark): number {
  if (a.epoch !== b.epoch) return a.epoch > b.epoch ? 1 : -1;
  if (a.clearId === b.clearId) return 0;
  return a.clearId > b.clearId ? 1 : -1;
}

export function sanitizeShape(raw: unknown, authoritativeAuthorId: string): BoardShapeItem | null {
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
    if (!pt || typeof pt !== "object" || Array.isArray(pt)) return null;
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

export function sanitizePageMetaStrict(raw: unknown): WhiteboardPageMeta | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const id = sanitizeLabel(obj.id, 80);
  if (!id) return null;
  const title = sanitizeLabel(obj.title, 40) || "Page";
  const createdAtMs =
    typeof obj.createdAtMs === "number" && Number.isFinite(obj.createdAtMs)
      ? obj.createdAtMs
      : 0;
  return { id, title, createdAtMs };
}

/**
 * P2-03 (v0.7.10): Deterministic total ordering & bounded eviction for whiteboard pages.
 * Guarantees that concurrent page additions at the 20-page ceiling (e.g., 19 -> 20 by Peer A & Peer B)
 * ALWAYS converge to the EXACT SAME 20 page IDs on every peer regardless of arrival order!
 */
export function reconcilePagesDeterministic(
  candidates: WhiteboardPageMeta[],
  deletedPages: Map<string, PageDeletionTombstone>,
  maxPages = MAX_PAGES_PER_WHITEBOARD
): { pages: WhiteboardPageMeta[]; evictedPageIds: string[] } {
  const byId = new Map<string, WhiteboardPageMeta>();
  for (const p of candidates) {
    if (!p.id || deletedPages.has(p.id)) continue;
    const prev = byId.get(p.id);
    if (!prev || p.createdAtMs < prev.createdAtMs) {
      byId.set(p.id, { ...p });
    }
  }

  const ordered = Array.from(byId.values()).sort((a, b) => {
    // Always keep default "page-1" first if present
    if (a.id === "page-1" && b.id !== "page-1") return -1;
    if (b.id === "page-1" && a.id !== "page-1") return 1;
    if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  if (ordered.length === 0) {
    return {
      pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
      evictedPageIds: [],
    };
  }

  if (ordered.length <= maxPages) {
    return { pages: ordered, evictedPageIds: [] };
  }

  const kept = ordered.slice(0, maxPages);
  const evictedPageIds = ordered.slice(maxPages).map((p) => p.id);
  return { pages: kept, evictedPageIds };
}

export interface StagedBoardState {
  clearWatermark: ClearWatermark;
  pageClearWatermarks: Map<string, ClearWatermark>;
  deletedPages: Map<string, PageDeletionTombstone>;
  pages: WhiteboardPageMeta[];
  activePageId: string;
  sharedActivePageId: string;
  sharedActivePageRev: number;
  sharedActivePageClock: string;
  shapesById: Map<string, BoardShapeItem>;
  shapeOrder: string[];
  clearUndoRedo: boolean;
}

export function isShapeSuperseded(
  sh: BoardShapeItem,
  clearWatermark: ClearWatermark,
  pageClearWatermarks: Map<string, ClearWatermark>,
  deletedPages: Map<string, PageDeletionTombstone>,
  validPageIds?: Set<string>
): boolean {
  if (deletedPages.has(sh.pageId)) return true;
  if (validPageIds && !validPageIds.has(sh.pageId)) return true;
  const shBoardWm: ClearWatermark = {
    epoch: sh.boardEpoch ?? 1,
    clearId: sh.boardClearId ?? "",
  };
  if (compareWatermarks(shBoardWm, clearWatermark) < 0) return true;
  const pageWm = pageClearWatermarks.get(sh.pageId);
  if (pageWm) {
    const shPageWm: ClearWatermark = {
      epoch: sh.pageClearEpoch ?? 0,
      clearId: sh.pageClearId ?? "",
    };
    if (compareWatermarks(shPageWm, pageWm) < 0) return true;
  }
  return false;
}

/**
 * P2-06 + P1-01 + P2-02 + P2-03 (v0.7.10): Fully transactional snapshot validator & stager!
 * Validates EVERY field (pages, watermarks, deletedPages, shapes, permissions) and constructs
 * a complete candidate state in temporary collections WITHOUT mutating `current`.
 * If ANY check fails (e.g. `null` page entry, malformed shape, unauthorized foreign deletion),
 * returns `{ ok: false }` leaving `current` 100% untouched!
 */
export function validateAndStageSnapshot(params: {
  current: StagedBoardState;
  hasReceivedInitialSync: boolean;
  followSharedPage: boolean;
  expectedTargetId: string;
  fromPeerId: string;
  rawSnap: unknown;
  isBoardReplace: boolean;
  authz: CollabAuthzContext;
}): { ok: true; next: StagedBoardState } | { ok: false; reason: string } {
  const { current, rawSnap, fromPeerId, isBoardReplace, authz } = params;

  if (!rawSnap || typeof rawSnap !== "object" || Array.isArray(rawSnap)) {
    return { ok: false, reason: "snapshot_not_object" };
  }
  const snap = rawSnap as Record<string, unknown>;
  if (
    snap.format !== BOARD_EXPORT_FORMAT ||
    snap.version !== BOARD_EXPORT_VERSION ||
    snap.targetId !== params.expectedTargetId ||
    !Array.isArray(snap.shapes) ||
    snap.shapes.length > MAX_OPS_PER_BOARD ||
    !Array.isArray(snap.pages) ||
    snap.pages.length === 0 ||
    snap.pages.length > MAX_PAGES_PER_WHITEBOARD
  ) {
    return { ok: false, reason: "invalid_snapshot_header" };
  }

  // Strictly validate EVERY page element BEFORE mutating anything (P2-06!)
  const parsedPages: WhiteboardPageMeta[] = [];
  for (const rawPage of snap.pages) {
    const cleanPage = sanitizePageMetaStrict(rawPage);
    if (!cleanPage) {
      return { ok: false, reason: "malformed_page_entry" };
    }
    parsedPages.push(cleanPage);
  }

  // Strictly validate clearEpoch & clearId
  if (typeof snap.clearEpoch !== "number" || !Number.isFinite(snap.clearEpoch) || snap.clearEpoch < 1) {
    return { ok: false, reason: "invalid_clear_epoch" };
  }
  const incWm: ClearWatermark = {
    epoch: Math.floor(snap.clearEpoch),
    clearId: typeof snap.clearId === "string" ? sanitizeLabel(snap.clearId, 128) : "",
  };
  const wmCmp = compareWatermarks(incWm, current.clearWatermark);
  if (wmCmp < 0) {
    return { ok: false, reason: "stale_clear_watermark" };
  }

  const isFreshEmptyReceiver = current.shapeOrder.length === 0 && !params.hasReceivedInitialSync;
  const canAdvanceClearWatermark = authz.canClearAll || isFreshEmptyReceiver;

  if (wmCmp > 0 && !canAdvanceClearWatermark) {
    return { ok: false, reason: "unauthorized_clear_epoch_advance" };
  }

  // Strictly validate pageClearWatermarks if provided
  const parsedPageClears = new Map<string, ClearWatermark>();
  if (snap.pageClearWatermarks !== undefined) {
    if (!snap.pageClearWatermarks || typeof snap.pageClearWatermarks !== "object" || Array.isArray(snap.pageClearWatermarks)) {
      return { ok: false, reason: "invalid_page_clear_watermarks" };
    }
    for (const [pid, rawWm] of Object.entries(snap.pageClearWatermarks as Record<string, unknown>)) {
      const cleanPid = sanitizeLabel(pid, 80);
      if (!cleanPid || !rawWm || typeof rawWm !== "object" || Array.isArray(rawWm)) {
        return { ok: false, reason: "malformed_page_clear_entry" };
      }
      const wmObj = rawWm as Record<string, unknown>;
      if (typeof wmObj.epoch !== "number" || !Number.isFinite(wmObj.epoch) || wmObj.epoch < 0) {
        return { ok: false, reason: "malformed_page_clear_epoch" };
      }
      parsedPageClears.set(cleanPid, {
        epoch: Math.floor(wmObj.epoch),
        clearId: typeof wmObj.clearId === "string" ? sanitizeLabel(wmObj.clearId, 128) : "",
      });
    }
  }

  // Strictly validate deletedPages if provided
  const parsedDeletedPages = new Map<string, PageDeletionTombstone>();
  if (snap.deletedPages !== undefined) {
    if (!snap.deletedPages || typeof snap.deletedPages !== "object" || Array.isArray(snap.deletedPages)) {
      return { ok: false, reason: "invalid_deleted_pages" };
    }
    for (const [pid, rawTomb] of Object.entries(snap.deletedPages as Record<string, unknown>)) {
      const cleanPid = sanitizeLabel(pid, 80);
      if (!cleanPid || !rawTomb || typeof rawTomb !== "object" || Array.isArray(rawTomb)) {
        return { ok: false, reason: "malformed_deleted_page_entry" };
      }
      const tObj = rawTomb as Record<string, unknown>;
      const delId = sanitizeLabel(tObj.deleteId, 128);
      const delBy = sanitizeLabel(tObj.deletedByPeerId, 64) || fromPeerId;
      const delAt = typeof tObj.deletedAtMs === "number" && Number.isFinite(tObj.deletedAtMs) ? tObj.deletedAtMs : 0;
      if (!delId) {
        return { ok: false, reason: "malformed_deleted_page_id" };
      }
      parsedDeletedPages.set(cleanPid, {
        pageId: cleanPid,
        deletedByPeerId: delBy,
        deleteId: delId,
        deletedAtMs: delAt,
      });
    }
  }

  // Strictly validate EVERY shape element BEFORE mutating anything (P2-06!)
  const parsedShapes: BoardShapeItem[] = [];
  for (const rawSh of snap.shapes) {
    if (!rawSh || typeof rawSh !== "object" || Array.isArray(rawSh)) {
      return { ok: false, reason: "malformed_shape_entry" };
    }
    const rawAuthor = sanitizeLabel((rawSh as Record<string, unknown>).authorPeerId, 64) || fromPeerId;
    const cleanSh = sanitizeShape(rawSh, rawAuthor);
    if (!cleanSh) {
      return { ok: false, reason: "invalid_shape_fields" };
    }
    parsedShapes.push(cleanSh);
  }

  // --- Stage candidate state in temporary copies ---
  const nextClearWatermark: ClearWatermark = wmCmp > 0 ? incWm : { ...current.clearWatermark };
  const nextPageClearWatermarks = new Map<string, ClearWatermark>(
    isBoardReplace || wmCmp > 0 ? [] : Array.from(current.pageClearWatermarks.entries()).map(([k, v]) => [k, { ...v }])
  );
  if (canAdvanceClearWatermark) {
    for (const [pid, pWm] of parsedPageClears.entries()) {
      const cur = nextPageClearWatermarks.get(pid) ?? { epoch: 0, clearId: "" };
      if (compareWatermarks(pWm, cur) > 0) {
        nextPageClearWatermarks.set(pid, pWm);
      }
    }
  }

  // P2-02: Preserve existing deletedPages tombstones & merge authorized incoming deletedPages tombstones
  const nextDeletedPages = new Map<string, PageDeletionTombstone>(
    isBoardReplace ? [] : Array.from(current.deletedPages.entries()).map(([k, v]) => [k, { ...v }])
  );
  if (canAdvanceClearWatermark) {
    for (const [pid, tomb] of parsedDeletedPages.entries()) {
      if (!nextDeletedPages.has(pid)) {
        nextDeletedPages.set(pid, tomb);
      }
    }
  }

  // Reconcile pages deterministically (P2-02 deleted tombstones + P2-03 max-page cap!)
  const candidatePages =
    isBoardReplace || wmCmp > 0 || isFreshEmptyReceiver
      ? parsedPages
      : [...current.pages, ...parsedPages];
  const { pages: nextPages } = reconcilePagesDeterministic(
    candidatePages,
    nextDeletedPages,
    MAX_PAGES_PER_WHITEBOARD
  );
  const validPageIds = new Set(nextPages.map((p) => p.id));

  // Active page navigation convergence (P2-08)
  let nextSharedActivePageRev = isBoardReplace ? 0 : current.sharedActivePageRev;
  let nextSharedActivePageClock = isBoardReplace ? "" : current.sharedActivePageClock;
  let nextSharedActivePageId = validPageIds.has(current.sharedActivePageId)
    ? current.sharedActivePageId
    : nextPages[0].id;
  let nextActivePageId = validPageIds.has(current.activePageId)
    ? current.activePageId
    : nextPages[0].id;

  const snapActivePageId = typeof snap.activePageId === "string" ? sanitizeLabel(snap.activePageId, 80) : "";
  const snapNavRev = typeof snap.sharedActivePageRev === "number" && Number.isFinite(snap.sharedActivePageRev)
    ? Math.floor(snap.sharedActivePageRev)
    : 0;
  const snapNavClock = typeof snap.sharedActivePageClock === "string" ? sanitizeLabel(snap.sharedActivePageClock, 128) : "";
  const shouldUpdateNav =
    isBoardReplace ||
    isFreshEmptyReceiver ||
    snapNavRev > nextSharedActivePageRev ||
    (snapNavRev === nextSharedActivePageRev && snapNavClock > nextSharedActivePageClock);

  if (shouldUpdateNav && snapActivePageId && validPageIds.has(snapActivePageId)) {
    nextSharedActivePageRev = Math.max(nextSharedActivePageRev, snapNavRev);
    nextSharedActivePageClock = snapNavClock || nextSharedActivePageClock;
    nextSharedActivePageId = snapActivePageId;
    if (params.followSharedPage || isFreshEmptyReceiver || isBoardReplace) {
      nextActivePageId = snapActivePageId;
    }
  }

  // Stage shapes map
  const nextShapesById = new Map<string, BoardShapeItem>();
  const nextShapeOrder: string[] = [];
  if (!isBoardReplace && wmCmp === 0) {
    for (const id of current.shapeOrder) {
      const existing = current.shapesById.get(id);
      if (
        existing &&
        !isShapeSuperseded(existing, nextClearWatermark, nextPageClearWatermarks, nextDeletedPages, validPageIds)
      ) {
        nextShapesById.set(id, { ...existing, points: existing.points.map((p) => ({ ...p })) });
        nextShapeOrder.push(id);
      }
    }
  }

  for (const sh of parsedShapes) {
    if (isShapeSuperseded(sh, nextClearWatermark, nextPageClearWatermarks, nextDeletedPages, validPageIds)) {
      continue;
    }
    const existing = nextShapesById.get(sh.id);
    const canAssertDeletion = canSnapshotPeerAssertShapeDeletion(fromPeerId, sh.authorPeerId, authz);

    if (!existing) {
      // P1-01: Non-manager cannot inject a foreign tombstone (`deleted: true`) for another peer's shape!
      if (sh.deleted && !canAssertDeletion) {
        continue;
      }
      nextShapesById.set(sh.id, sh);
      nextShapeOrder.push(sh.id);
    } else {
      const curRev = existing.rev ?? 1;
      const incRev = sh.rev ?? 1;
      // P1-01: Only the shape's author OR a manager (`canClearAll`) can flip `deleted` on an existing shape!
      if (Boolean(sh.deleted) !== Boolean(existing.deleted) && !canAssertDeletion) {
        continue;
      }
      if (incRev > curRev || (incRev === curRev && Boolean(sh.deleted) && !Boolean(existing.deleted))) {
        existing.deleted = Boolean(sh.deleted);
        existing.deletedByPeerId = sh.deletedByPeerId;
        existing.rev = incRev;
      }
    }
  }

  while (nextShapeOrder.length > MAX_OPS_PER_BOARD) {
    const oldest = nextShapeOrder.shift();
    if (oldest) nextShapesById.delete(oldest);
  }

  return {
    ok: true,
    next: {
      clearWatermark: nextClearWatermark,
      pageClearWatermarks: nextPageClearWatermarks,
      deletedPages: nextDeletedPages,
      pages: nextPages,
      activePageId: nextActivePageId,
      sharedActivePageId: nextSharedActivePageId,
      sharedActivePageRev: nextSharedActivePageRev,
      sharedActivePageClock: nextSharedActivePageClock,
      shapesById: nextShapesById,
      shapeOrder: nextShapeOrder,
      clearUndoRedo: isBoardReplace || wmCmp > 0,
    },
  };
}
