import {
  extractActorFromClearId,
  isAuthorizedRelayedManagerOp,
  isAuthorizedShapeMutationInSnapshot,
  type CollabAuthzContext,
  type OriginVerificationCallbacks,
} from "./authz";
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

/**
 * Simple deterministic 32-bit FNV-1a hex hash (synchronous, zero dependencies)
 * used to derive an identical non-tombstoned recovery page ID across peers when all pages are deleted (P2-03).
 */
export function deterministicShortHash(input: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b9;
  for (let i = 0; i < input.length; i += 1) {
    const c = input.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= c + i;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return ((h1 >>> 0).toString(16).padStart(8, "0") + (h2 >>> 0).toString(16).padStart(8, "0")).slice(0, 12);
}

/**
 * P2-03 (v0.7.12): Creates a deterministic, fresh, non-tombstoned recovery page ID
 * derived strictly from the set of tombstoned page IDs so all peers generate the EXACT SAME
 * drawable page when concurrent deletions remove every existing page!
 */
export function makeDeterministicRecoveryPage(
  deletedPages: Map<string, PageDeletionTombstone>
): WhiteboardPageMeta {
  if (!deletedPages.has("page-1")) {
    return { id: "page-1", title: "Page 1", createdAtMs: 0 };
  }
  const keySig = Array.from(deletedPages.keys()).sort().join("|");
  let suffix = deterministicShortHash(keySig);
  let candidateId = `page_recovery_${suffix}`;
  let nonce = 1;
  while (deletedPages.has(candidateId)) {
    suffix = deterministicShortHash(`${keySig}#${nonce}`);
    candidateId = `page_recovery_${suffix}`;
    nonce += 1;
  }
  return { id: candidateId, title: "Page 1", createdAtMs: 0 };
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
      : 0;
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
  const deletedByPeerId =
    typeof obj.deletedByPeerId === "string" ? sanitizeLabel(obj.deletedByPeerId, 64) : undefined;
  const lastModifiedByPeerId =
    typeof obj.lastModifiedByPeerId === "string"
      ? sanitizeLabel(obj.lastModifiedByPeerId, 64)
      : deletedByPeerId || authoritativeAuthorId;
  const originOpId =
    typeof obj.originOpId === "string" ? sanitizeLabel(obj.originOpId, 128) : undefined;
  const originProof =
    typeof obj.originProof === "string" ? sanitizeLabel(obj.originProof, 256) : undefined;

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
    lastModifiedByPeerId,
    ...(originOpId ? { originOpId } : {}),
    ...(originProof ? { originProof } : {}),
    boardEpoch,
    boardClearId,
    pageClearEpoch,
    pageClearId,
    deleted: Boolean(obj.deleted),
    ...(deletedByPeerId ? { deletedByPeerId } : {}),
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
  const createdByPeerId =
    typeof obj.createdByPeerId === "string" ? sanitizeLabel(obj.createdByPeerId, 64) : undefined;
  const parentLastPageId =
    typeof obj.parentLastPageId === "string" ? sanitizeLabel(obj.parentLastPageId, 80) : undefined;
  return {
    id,
    title,
    createdAtMs,
    ...(createdByPeerId ? { createdByPeerId } : {}),
    ...(parentLastPageId ? { parentLastPageId } : {}),
  };
}

/**
 * P2-02 (v0.7.12): Join-semilattice deterministic shape cap reconciliation.
 * Under total order `(createdAtMs ASC, id ASC)`, keeping the earliest `MAX_OPS_PER_BOARD` shapes
 * satisfies `K(K(A) U K(B)) = K(A U B)` — guaranteeing 100% identical convergence across all peers
 * even when every peer holds 2,000 completely different shapes!
 */
export function reconcileShapesDeterministic(
  shapesMap: Map<string, BoardShapeItem>,
  maxOps = MAX_OPS_PER_BOARD
): { shapesById: Map<string, BoardShapeItem>; shapeOrder: string[] } {
  const all = Array.from(shapesMap.values());
  all.sort((a, b) => {
    if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  const kept = all.length > maxOps ? all.slice(0, maxOps) : all;
  const outMap = new Map<string, BoardShapeItem>();
  const outOrder: string[] = [];
  for (const sh of kept) {
    outMap.set(sh.id, sh);
    outOrder.push(sh.id);
  }
  return { shapesById: outMap, shapeOrder: outOrder };
}

/**
 * P1-02 + P2-03 (v0.7.12): Confirmed-page-safe deterministic page reconciliation!
 *  - Protected/confirmed pages (existing pages that have drawings, were synced/confirmed,
 *    or are NOT unconfirmed frontier candidates) are NEVER evicted by a non-manager's backdated page!
 *  - Unconfirmed concurrent frontier candidates (e.g. two peers simultaneously adding a 20th page
 *    on top of 19 confirmed pages) compete deterministically by `(isManager DESC, id ASC)` —
 *    NEVER trusting an attacker-controlled `createdAtMs`!
 *  - If all pages are deleted, generates a deterministic non-tombstoned recovery page (P2-03).
 */
export function sortPagesCanonical(pages: WhiteboardPageMeta[]): WhiteboardPageMeta[] {
  return [...pages].sort((a, b) => {
    if (a.id === "page-1" && b.id !== "page-1") return -1;
    if (b.id === "page-1" && a.id !== "page-1") return 1;
    if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

export function reconcilePagesProtected(params: {
  existingPages: WhiteboardPageMeta[];
  incomingPages: WhiteboardPageMeta[];
  confirmedPageIds: Set<string>;
  occupiedPageIds: Set<string>;
  deletedPages: Map<string, PageDeletionTombstone>;
  canPeerClearAll: (peerId: string) => boolean;
  isManagerReplace?: boolean;
  senderIsManager?: boolean;
  maxPages?: number;
}): { pages: WhiteboardPageMeta[]; evictedPageIds: string[] } {
  const maxPages = params.maxPages ?? MAX_PAGES_PER_WHITEBOARD;

  if (params.isManagerReplace) {
    const byId = new Map<string, WhiteboardPageMeta>();
    for (const p of params.incomingPages) {
      if (!p.id || params.deletedPages.has(p.id)) continue;
      if (!byId.has(p.id)) byId.set(p.id, { ...p });
    }
    const list = Array.from(byId.values()).slice(0, maxPages);
    if (list.length === 0) {
      return { pages: [makeDeterministicRecoveryPage(params.deletedPages)], evictedPageIds: [] };
    }
    return { pages: list, evictedPageIds: [] };
  }

  // Partition into locked (confirmed or occupied) vs frontier candidates
  const lockedById = new Map<string, WhiteboardPageMeta>();
  const frontierById = new Map<string, WhiteboardPageMeta>();

  for (const p of params.existingPages) {
    if (!p.id || params.deletedPages.has(p.id)) continue;
    // Non-managers can NEVER evict confirmed or occupied existing pages (P1-02);
    // Manager-to-manager snapshot reconciliation resolves partitioned 20-page races deterministically!
    const isLocked =
      p.id === "page-1" ||
      (!params.senderIsManager && (params.confirmedPageIds.has(p.id) || params.occupiedPageIds.has(p.id)));
    if (isLocked) {
      lockedById.set(p.id, { ...p });
    } else {
      frontierById.set(p.id, { ...p });
    }
  }

  for (const p of params.incomingPages) {
    if (!p.id || params.deletedPages.has(p.id)) continue;
    if (lockedById.has(p.id)) continue;
    if (!frontierById.has(p.id)) {
      frontierById.set(p.id, { ...p });
    }
  }

  // Sort locked pages deterministically
  const lockedSorted = Array.from(lockedById.values()).sort((a, b) => {
    if (a.id === "page-1" && b.id !== "page-1") return -1;
    if (b.id === "page-1" && a.id !== "page-1") return 1;
    if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  // Sort frontier candidates deterministically WITHOUT trusting backdated createdAtMs:
  // manager-created frontier pages win first, then lexicographic `id`!
  const frontierSorted = Array.from(frontierById.values()).sort((a, b) => {
    const aMgr = a.createdByPeerId ? (params.canPeerClearAll(a.createdByPeerId) ? 1 : 0) : 0;
    const bMgr = b.createdByPeerId ? (params.canPeerClearAll(b.createdByPeerId) ? 1 : 0) : 0;
    if (aMgr !== bMgr) return bMgr - aMgr;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const combined = [...lockedSorted, ...frontierSorted];
  if (combined.length === 0) {
    return {
      pages: [makeDeterministicRecoveryPage(params.deletedPages)],
      evictedPageIds: [],
    };
  }

  const kept = sortPagesCanonical(combined.slice(0, maxPages));
  const evictedPageIds = combined.slice(maxPages).map((p) => p.id);
  return { pages: kept, evictedPageIds };
}

export interface StagedBoardState {
  clearWatermark: ClearWatermark;
  pageClearWatermarks: Map<string, ClearWatermark>;
  deletedPages: Map<string, PageDeletionTombstone>;
  confirmedPageIds: Set<string>;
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
 * Transactional Snapshot Validator & Stager (v0.7.12).
 * Enforces P1-01 (immutable ownership + rev/delete authz), P1-02 (confirmed page protection),
 * P2-01 (relayed manager provenance), P2-02 (deterministic 2,000-shape cap),
 * P2-03 (non-tombstoned recovery page), and P2-06 (100% atomic staging before commit).
 */
export function validateAndStageSnapshot(params: {
  current: StagedBoardState;
  localPeerId: string;
  hasReceivedInitialSync: boolean;
  followSharedPage: boolean;
  expectedTargetId: string;
  fromPeerId: string;
  rawSnap: unknown;
  isBoardReplace: boolean;
  authz: CollabAuthzContext;
  originCallbacks: OriginVerificationCallbacks;
  localIssuedShapeRevs: Map<string, number>;
  localIssuedClearIds: Set<string>;
  localIssuedPageDeleteIds: Set<string>;
}): { ok: true; next: StagedBoardState } | { ok: false; reason: string } {
  const { current, localPeerId, rawSnap, fromPeerId, isBoardReplace, authz, originCallbacks } = params;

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

  // 1. Validate EVERY page entry strictly before any mutation (P2-06)
  const parsedPages: WhiteboardPageMeta[] = [];
  for (const rawPage of snap.pages) {
    const cleanPage = sanitizePageMetaStrict(rawPage);
    if (!cleanPage) {
      return { ok: false, reason: "malformed_page_entry" };
    }
    parsedPages.push(cleanPage);
  }

  // 2. Validate clearEpoch & clearWatermark provenance (P2-01)
  if (typeof snap.clearEpoch !== "number" || !Number.isFinite(snap.clearEpoch) || snap.clearEpoch < 1) {
    return { ok: false, reason: "invalid_clear_epoch" };
  }
  const clearId = typeof snap.clearId === "string" ? sanitizeLabel(snap.clearId, 128) : "";
  const clearByPeerId =
    (typeof snap.clearByPeerId === "string" ? sanitizeLabel(snap.clearByPeerId, 64) : "") ||
    extractActorFromClearId(clearId) ||
    (authz.canClearAll ? fromPeerId : "");
  const clearOriginProof =
    typeof snap.clearOriginProof === "string" ? sanitizeLabel(snap.clearOriginProof, 256) : undefined;

  const incWm: ClearWatermark = {
    epoch: Math.floor(snap.clearEpoch),
    clearId,
    ...(clearByPeerId ? { clearByPeerId } : {}),
    ...(clearOriginProof ? { originProof: clearOriginProof } : {}),
  };
  const wmCmp = compareWatermarks(incWm, current.clearWatermark);
  if (wmCmp < 0) {
    return { ok: false, reason: "stale_clear_watermark" };
  }

  const isFreshEmptyReceiver = current.shapeOrder.length === 0 && !params.hasReceivedInitialSync;
  if (wmCmp > 0) {
    const clearAuthorized =
      isFreshEmptyReceiver ||
      isAuthorizedRelayedManagerOp({
        localPeerId,
        fromPeerId,
        fromAuthz: authz,
        originActorId: clearByPeerId,
        canonicalPayload: `clear:${incWm.epoch}:${incWm.clearId}`,
        originProof: clearOriginProof,
        localIssuedCheck: () => Boolean(incWm.clearId && params.localIssuedClearIds.has(incWm.clearId)),
        callbacks: originCallbacks,
      });
    if (!clearAuthorized) {
      return { ok: false, reason: "unauthorized_clear_epoch_advance" };
    }
  }

  // 3. Validate pageClearWatermarks strictly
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
      const pClearId = typeof wmObj.clearId === "string" ? sanitizeLabel(wmObj.clearId, 128) : "";
      const pActor =
        (typeof wmObj.clearByPeerId === "string" ? sanitizeLabel(wmObj.clearByPeerId, 64) : "") ||
        extractActorFromClearId(pClearId) ||
        (authz.canClearAll ? fromPeerId : "");
      const pProof =
        typeof wmObj.originProof === "string" ? sanitizeLabel(wmObj.originProof, 256) : undefined;
      parsedPageClears.set(cleanPid, {
        epoch: Math.floor(wmObj.epoch),
        clearId: pClearId,
        ...(pActor ? { clearByPeerId: pActor } : {}),
        ...(pProof ? { originProof: pProof } : {}),
      });
    }
  }

  // 4. Validate deletedPages tombstones strictly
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
      const delBy = sanitizeLabel(tObj.deletedByPeerId, 64);
      const delAt = typeof tObj.deletedAtMs === "number" && Number.isFinite(tObj.deletedAtMs) ? tObj.deletedAtMs : 0;
      const delProof = typeof tObj.originProof === "string" ? sanitizeLabel(tObj.originProof, 256) : undefined;
      if (!delId || !delBy) {
        return { ok: false, reason: "malformed_deleted_page_fields" };
      }
      parsedDeletedPages.set(cleanPid, {
        pageId: cleanPid,
        deletedByPeerId: delBy,
        deleteId: delId,
        deletedAtMs: delAt,
        ...(delProof ? { originProof: delProof } : {}),
      });
    }
  }

  // 5. Validate EVERY shape entry strictly (including immutable ownership check!) BEFORE mutating anything (P1-01 + P2-06)
  const parsedShapes: BoardShapeItem[] = [];
  for (const rawSh of snap.shapes) {
    if (!rawSh || typeof rawSh !== "object" || Array.isArray(rawSh)) {
      return { ok: false, reason: "malformed_shape_entry" };
    }
    const rawAuthor = sanitizeLabel((rawSh as Record<string, unknown>).authorPeerId, 64);
    if (!rawAuthor) {
      return { ok: false, reason: "missing_shape_author" };
    }
    const cleanSh = sanitizeShape(rawSh, rawAuthor);
    if (!cleanSh) {
      return { ok: false, reason: "invalid_shape_fields" };
    }
    // P1-01 (v0.7.12): Existing shape's `authorPeerId` is STRICTLY IMMUTABLE!
    if (!isBoardReplace && wmCmp === 0) {
      const curExisting = current.shapesById.get(cleanSh.id);
      if (curExisting && curExisting.authorPeerId !== cleanSh.authorPeerId) {
        return { ok: false, reason: "shape_author_spoofed" };
      }
    }
    parsedShapes.push(cleanSh);
  }

  // --- Construct staged next state in temporary copies ---
  const nextClearWatermark: ClearWatermark = wmCmp > 0 ? incWm : { ...current.clearWatermark };
  const nextPageClearWatermarks = new Map<string, ClearWatermark>(
    isBoardReplace || wmCmp > 0
      ? []
      : Array.from(current.pageClearWatermarks.entries()).map(([k, v]) => [k, { ...v }])
  );
  for (const [pid, pWm] of parsedPageClears.entries()) {
    const cur = nextPageClearWatermarks.get(pid) ?? { epoch: 0, clearId: "" };
    if (compareWatermarks(pWm, cur) <= 0) continue;
    const allowed =
      isFreshEmptyReceiver ||
      isAuthorizedRelayedManagerOp({
        localPeerId,
        fromPeerId,
        fromAuthz: authz,
        originActorId: pWm.clearByPeerId ?? "",
        canonicalPayload: `page_clear:${pid}:${pWm.epoch}:${pWm.clearId}`,
        originProof: pWm.originProof,
        localIssuedCheck: () => Boolean(pWm.clearId && params.localIssuedClearIds.has(pWm.clearId)),
        callbacks: originCallbacks,
      });
    if (allowed) {
      nextPageClearWatermarks.set(pid, pWm);
    }
  }

  // Merge deletedPages tombstones with relayed manager provenance check (P2-01 + P2-02)
  const nextDeletedPages = new Map<string, PageDeletionTombstone>(
    isBoardReplace ? [] : Array.from(current.deletedPages.entries()).map(([k, v]) => [k, { ...v }])
  );
  for (const [pid, tomb] of parsedDeletedPages.entries()) {
    if (nextDeletedPages.has(pid)) continue;
    const allowed =
      isFreshEmptyReceiver ||
      isAuthorizedRelayedManagerOp({
        localPeerId,
        fromPeerId,
        fromAuthz: authz,
        originActorId: tomb.deletedByPeerId,
        canonicalPayload: `page_delete:${pid}:${tomb.deleteId}`,
        originProof: tomb.originProof,
        localIssuedCheck: () => params.localIssuedPageDeleteIds.has(tomb.deleteId),
        callbacks: originCallbacks,
      });
    if (allowed) {
      nextDeletedPages.set(pid, tomb);
    }
  }

  // Determine which existing pages have active drawings (P1-02 protection)
  const occupiedPageIds = new Set<string>();
  if (!isBoardReplace && wmCmp === 0) {
    for (const sh of current.shapesById.values()) {
      if (!sh.deleted && !nextDeletedPages.has(sh.pageId)) {
        occupiedPageIds.add(sh.pageId);
      }
    }
  }

  // Reconcile pages protecting confirmed/occupied pages (P1-02 + P2-03)
  const nextConfirmedPageIds = new Set<string>(isBoardReplace ? [] : current.confirmedPageIds);
  const { pages: nextPages } = reconcilePagesProtected({
    existingPages: isBoardReplace || wmCmp > 0 || isFreshEmptyReceiver ? [] : current.pages,
    incomingPages: parsedPages,
    confirmedPageIds: nextConfirmedPageIds,
    occupiedPageIds,
    deletedPages: nextDeletedPages,
    canPeerClearAll: (pid) => originCallbacks.canPeerClearAll(pid) || originCallbacks.isKnownManager(pid),
    isManagerReplace: isBoardReplace,
    senderIsManager: authz.canClearAll,
    maxPages: MAX_PAGES_PER_WHITEBOARD,
  });
  const validPageIds = new Set(nextPages.map((p) => p.id));
  // Mark all pages present in the reconciled synced board as confirmed!
  for (const p of nextPages) {
    nextConfirmedPageIds.add(p.id);
  }

  // Reconcile shared active page navigation
  let nextSharedActivePageRev = isBoardReplace ? 0 : current.sharedActivePageRev;
  let nextSharedActivePageClock = isBoardReplace ? "" : current.sharedActivePageClock;
  let nextSharedActivePageId = validPageIds.has(current.sharedActivePageId)
    ? current.sharedActivePageId
    : nextPages[0].id;
  let nextActivePageId = validPageIds.has(current.activePageId)
    ? current.activePageId
    : nextPages[0].id;

  const snapActivePageId = typeof snap.activePageId === "string" ? sanitizeLabel(snap.activePageId, 80) : "";
  const snapNavRev =
    typeof snap.sharedActivePageRev === "number" && Number.isFinite(snap.sharedActivePageRev)
      ? Math.floor(snap.sharedActivePageRev)
      : 0;
  const snapNavClock =
    typeof snap.sharedActivePageClock === "string" ? sanitizeLabel(snap.sharedActivePageClock, 128) : "";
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

  // Stage shapes with strict ownership & mutation provenance checks (P1-01 + P2-01 + P2-02)
  const workingShapes = new Map<string, BoardShapeItem>();
  if (!isBoardReplace && wmCmp === 0) {
    for (const id of current.shapeOrder) {
      const existing = current.shapesById.get(id);
      if (
        existing &&
        !isShapeSuperseded(existing, nextClearWatermark, nextPageClearWatermarks, nextDeletedPages, validPageIds)
      ) {
        workingShapes.set(id, { ...existing, points: existing.points.map((p) => ({ ...p })) });
      }
    }
  }

  for (const sh of parsedShapes) {
    if (isShapeSuperseded(sh, nextClearWatermark, nextPageClearWatermarks, nextDeletedPages, validPageIds)) {
      continue;
    }
    const existing = workingShapes.get(sh.id);
    const modifierId = sh.lastModifiedByPeerId || (sh.deleted ? sh.deletedByPeerId : sh.authorPeerId) || fromPeerId;

    if (!existing) {
      if (sh.deleted) {
        const canInsertDeleted = isAuthorizedShapeMutationInSnapshot({
          localPeerId,
          fromPeerId,
          fromAuthz: authz,
          existingAuthorId: sh.authorPeerId,
          modifierPeerId: sh.deletedByPeerId || modifierId,
          shapeId: sh.id,
          nextRev: sh.rev ?? 1,
          nextDeleted: true,
          originProof: sh.originProof,
          localIssuedShapeRev: params.localIssuedShapeRevs.get(sh.id) ?? 0,
          callbacks: originCallbacks,
        });
        if (!canInsertDeleted) continue;
      }
      workingShapes.set(sh.id, sh);
    } else {
      // Double-check immutable author
      if (existing.authorPeerId !== sh.authorPeerId) {
        return { ok: false, reason: "shape_author_spoofed" };
      }
      const curRev = existing.rev ?? 1;
      const incRev = sh.rev ?? 1;
      const hasMutation =
        incRev > curRev ||
        (incRev === curRev && Boolean(sh.deleted) !== Boolean(existing.deleted));

      if (!hasMutation) continue;

      // P1-01 + P2-01: Verify authorization for EVERY rev/deletion update against `existing.authorPeerId`!
      const mutationAuthorized = isAuthorizedShapeMutationInSnapshot({
        localPeerId,
        fromPeerId,
        fromAuthz: authz,
        existingAuthorId: existing.authorPeerId,
        modifierPeerId: sh.deleted ? (sh.deletedByPeerId || modifierId) : modifierId,
        shapeId: existing.id,
        nextRev: incRev,
        nextDeleted: Boolean(sh.deleted),
        originProof: sh.originProof,
        localIssuedShapeRev: params.localIssuedShapeRevs.get(existing.id) ?? 0,
        callbacks: originCallbacks,
      });
      if (!mutationAuthorized) {
        // Reject snapshot atomically if a peer attempted unauthorized tampering on an existing shape!
        return { ok: false, reason: "unauthorized_shape_mutation" };
      }

      if (incRev > curRev || (incRev === curRev && Boolean(sh.deleted) && !Boolean(existing.deleted))) {
        existing.deleted = Boolean(sh.deleted);
        existing.deletedByPeerId = sh.deletedByPeerId;
        existing.lastModifiedByPeerId = modifierId;
        existing.rev = incRev;
        if (sh.originOpId) existing.originOpId = sh.originOpId;
        if (sh.originProof) existing.originProof = sh.originProof;
      }
    }
  }

  // P2-02: Apply deterministic join-semilattice shape cap (2,000 shapes converge identically!)
  const { shapesById: finalShapesById, shapeOrder: finalShapeOrder } = reconcileShapesDeterministic(
    workingShapes,
    MAX_OPS_PER_BOARD
  );

  return {
    ok: true,
    next: {
      clearWatermark: nextClearWatermark,
      pageClearWatermarks: nextPageClearWatermarks,
      deletedPages: nextDeletedPages,
      confirmedPageIds: nextConfirmedPageIds,
      pages: nextPages,
      activePageId: nextActivePageId,
      sharedActivePageId: nextSharedActivePageId,
      sharedActivePageRev: nextSharedActivePageRev,
      sharedActivePageClock: nextSharedActivePageClock,
      shapesById: finalShapesById,
      shapeOrder: finalShapeOrder,
      clearUndoRedo: isBoardReplace || wmCmp > 0,
    },
  };
}
