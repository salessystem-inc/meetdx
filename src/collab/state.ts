import {
  extractActorFromClearId,
  verifyManagerOpInSnapshot,
  verifyNewShapeCreationInSnapshot,
  verifyShapeMutationInSnapshot,
  type CollabAuthzContext,
  type OriginVerificationCallbacks,
} from "./authz";
import type { CertifiedManagerReceipt } from "./proof";
import {
  BOARD_EXPORT_FORMAT,
  BOARD_EXPORT_VERSION,
  MAX_OPS_PER_BOARD,
  MAX_ORIGIN_PROOF_CHARS,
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

const VALID_RECEIPT_ROLES = new Set(["host", "cohost", "presenter"]);
const VALID_RECEIPT_ACTIONS = new Set(["board_clear", "page_clear", "page_delete", "shape_mutate"]);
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

export function sanitizeManagerReceipt(raw: unknown): CertifiedManagerReceipt | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const receiptId = sanitizeLabel(obj.receiptId, 128);
  const roomId = sanitizeLabel(obj.roomId, 80);
  const targetId = sanitizeLabel(obj.targetId, 120);
  const actorPeerId = sanitizeLabel(obj.actorPeerId, 64);
  const roleAtOp = typeof obj.roleAtOp === "string" && VALID_RECEIPT_ROLES.has(obj.roleAtOp)
    ? (obj.roleAtOp as CertifiedManagerReceipt["roleAtOp"])
    : null;
  const action = typeof obj.action === "string" && VALID_RECEIPT_ACTIONS.has(obj.action)
    ? (obj.action as CertifiedManagerReceipt["action"])
    : null;
  const epoch = typeof obj.epoch === "number" && Number.isFinite(obj.epoch) ? Math.floor(obj.epoch) : -1;
  const detail = sanitizeLabel(obj.detail, 256);
  const authzEpoch =
    typeof obj.authzEpoch === "number" && Number.isFinite(obj.authzEpoch) && obj.authzEpoch >= 1
      ? Math.floor(obj.authzEpoch)
      : 1;
  const authorityProof =
    typeof obj.authorityProof === "string" ? sanitizeLabel(obj.authorityProof, MAX_ORIGIN_PROOF_CHARS) : undefined;
  if (!receiptId || !roomId || !targetId || !actorPeerId || !roleAtOp || !action || epoch < 0) {
    return undefined;
  }
  return {
    receiptId,
    roomId,
    targetId,
    actorPeerId,
    roleAtOp,
    action,
    epoch,
    detail,
    authzEpoch,
    ...(authorityProof ? { authorityProof } : {}),
  };
}

export interface ShapeVersionTuple {
  rev: number;
  deleted: boolean;
  originOpId: string;
  lastModifiedByPeerId: string;
}

export function compareShapeVersions(a: ShapeVersionTuple, b: ShapeVersionTuple): number {
  if (a.rev !== b.rev) return a.rev > b.rev ? 1 : -1;
  const aDel = a.deleted ? 1 : 0;
  const bDel = b.deleted ? 1 : 0;
  if (aDel !== bDel) return aDel > bDel ? 1 : -1;
  if (a.originOpId !== b.originOpId) return a.originOpId > b.originOpId ? 1 : -1;
  if (a.lastModifiedByPeerId !== b.lastModifiedByPeerId) {
    return a.lastModifiedByPeerId > b.lastModifiedByPeerId ? 1 : -1;
  }
  return 0;
}

export interface PageNavRegister {
  rev: number;
  clock: string;
  targetPageId: string;
}

export function comparePageNavRegister(a: PageNavRegister, b: PageNavRegister): number {
  if (a.rev !== b.rev) return a.rev > b.rev ? 1 : -1;
  if (a.clock !== b.clock) return a.clock > b.clock ? 1 : -1;
  if (a.targetPageId !== b.targetPageId) return a.targetPageId > b.targetPageId ? 1 : -1;
  return 0;
}

export function projectEffectivePageId(targetPageId: string, pages: WhiteboardPageMeta[]): string {
  if (targetPageId && pages.some((p) => p.id === targetPageId)) {
    return targetPageId;
  }
  return pages[0]?.id ?? "page-1";
}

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
  const originPageId = typeof obj.originPageId === "string" ? sanitizeLabel(obj.originPageId, 80) : undefined;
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
  const createProof =
    typeof obj.createProof === "string" ? sanitizeLabel(obj.createProof, MAX_ORIGIN_PROOF_CHARS) : undefined;
  const originProof =
    typeof obj.originProof === "string" ? sanitizeLabel(obj.originProof, MAX_ORIGIN_PROOF_CHARS) : undefined;
  const managerReceipt = sanitizeManagerReceipt(obj.managerReceipt);

  return {
    id,
    pageId,
    ...(originPageId && originPageId !== pageId ? { originPageId } : {}),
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
    ...(createProof ? { createProof } : {}),
    ...(originProof ? { originProof } : {}),
    ...(managerReceipt ? { managerReceipt } : {}),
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

export function sortPagesCanonical(pages: WhiteboardPageMeta[]): WhiteboardPageMeta[] {
  return [...pages].sort((a, b) => {
    if (a.id === "page-1" && b.id !== "page-1") return -1;
    if (b.id === "page-1" && a.id !== "page-1") return 1;
    if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/**
 * P1-02 + P2-02 (v0.7.17): Symmetric join-semilattice 2,000-shape reconciliation + overflow archive!
 *  - Satisfies `K(K(A) U K(B)) = K(A U B)` identically across ALL peers (ZERO dependence on local
 *    `confirmedShapeIds` or forgeable `createdAtMs`!).
 *  - Tier 1 (manager-authored shapes) strictly outranks Tier 2 (non-manager shapes), preventing
 *    regular participants from displacing Host/Co-host drawings.
 *  - Any shapes beyond `MAX_OPS_PER_BOARD` are returned in `overflowShapes` so they can be archived
 *    and exported safely rather than silently discarded!
 */
/**
 * P2-05 (v0.7.19): Strictly role-independent, immutable join-semilattice 2,000-shape cap!
 * Depends ONLY on immutable `(id, authorPeerId)` — NEVER on mutable current manager roles
 * or forgeable `createdAtMs` — guaranteeing identical convergence across role grants/revocations!
 */
export function reconcileShapesConvergent(params: {
  shapesMap: Map<string, BoardShapeItem>;
  maxOps?: number;
}): {
  shapesById: Map<string, BoardShapeItem>;
  shapeOrder: string[];
  overflowShapes: BoardShapeItem[];
} {
  const maxOps = params.maxOps ?? MAX_OPS_PER_BOARD;
  const all = Array.from(params.shapesMap.values());

  const sortDisplay = (list: BoardShapeItem[]) =>
    list.sort((a, b) => {
      if (a.createdAtMs !== b.createdAtMs) return a.createdAtMs - b.createdAtMs;
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });

  if (all.length <= maxOps) {
    const ordered = sortDisplay(all);
    const outMap = new Map<string, BoardShapeItem>();
    const outOrder: string[] = [];
    for (const sh of ordered) {
      outMap.set(sh.id, sh);
      outOrder.push(sh.id);
    }
    return { shapesById: outMap, shapeOrder: outOrder, overflowShapes: [] };
  }

  const ranked = [...all].sort((a, b) => {
    const aHash = deterministicShortHash(`${a.id}|${a.authorPeerId}`);
    const bHash = deterministicShortHash(`${b.id}|${b.authorPeerId}`);
    if (aHash !== bHash) return aHash < bHash ? -1 : 1;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  const kept = sortDisplay(ranked.slice(0, maxOps));
  const overflowShapes = ranked.slice(maxOps);
  const outMap = new Map<string, BoardShapeItem>();
  const outOrder: string[] = [];
  for (const sh of kept) {
    outMap.set(sh.id, sh);
    outOrder.push(sh.id);
  }
  return { shapesById: outMap, shapeOrder: outOrder, overflowShapes };
}

export function reconcilePagesProtected(params: {
  existingPages: WhiteboardPageMeta[];
  incomingPages: WhiteboardPageMeta[];
  confirmedPageIds: Set<string>;
  deletedPages: Map<string, PageDeletionTombstone>;
  canPeerClearAll: (peerId: string) => boolean;
  isManagerReplace?: boolean;
  senderIsManager?: boolean;
  maxPages?: number;
}): {
  pages: WhiteboardPageMeta[];
  evictedPageIds: string[];
  winningFrontierPageId: string | null;
} {
  const maxPages = params.maxPages ?? MAX_PAGES_PER_WHITEBOARD;

  if (params.isManagerReplace) {
    const byId = new Map<string, WhiteboardPageMeta>();
    for (const p of params.incomingPages) {
      if (!p.id || params.deletedPages.has(p.id)) continue;
      if (!byId.has(p.id)) byId.set(p.id, { ...p });
    }
    const list = sortPagesCanonical(Array.from(byId.values()).slice(0, maxPages));
    if (list.length === 0) {
      return {
        pages: [makeDeterministicRecoveryPage(params.deletedPages)],
        evictedPageIds: [],
        winningFrontierPageId: null,
      };
    }
    return { pages: list, evictedPageIds: [], winningFrontierPageId: null };
  }

  const lockedById = new Map<string, WhiteboardPageMeta>();
  const frontierById = new Map<string, WhiteboardPageMeta>();

  for (const p of params.existingPages) {
    if (!p.id || params.deletedPages.has(p.id)) continue;
    const isLocked =
      p.id === "page-1" ||
      (!params.senderIsManager && params.confirmedPageIds.has(p.id));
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

  const lockedSorted = sortPagesCanonical(Array.from(lockedById.values()));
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
      winningFrontierPageId: null,
    };
  }

  const kept = sortPagesCanonical(combined.slice(0, maxPages));
  const evictedPageIds = combined.slice(maxPages).map((p) => p.id);
  const winningFrontierPageId =
    evictedPageIds.length > 0 ? (frontierSorted[0]?.id ?? kept[kept.length - 1]?.id ?? null) : null;
  return { pages: kept, evictedPageIds, winningFrontierPageId };
}

export interface StagedBoardState {
  clearWatermark: ClearWatermark;
  pageClearWatermarks: Map<string, ClearWatermark>;
  deletedPages: Map<string, PageDeletionTombstone>;
  confirmedPageIds: Set<string>;
  pages: WhiteboardPageMeta[];
  activePageId: string;
  sharedActivePageId: string;
  sharedActivePageTargetId: string;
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
 * Transactional Snapshot Validator & Stager (v0.7.17).
 *  - P1-02: NO `isFreshEmptyReceiver` authorization bypass — initial sync verifies ALL signatures & receipts!
 *  - P1-01: Uses time- & target-scoped manager receipts + Schnorr identity proofs.
 *  - P2-01: Verifies `createProof` on relayed new shapes.
 *  - P2-02: Convergent join-semilattice 2,000-shape cap + safe overflow archive.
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
  localIssuedShapeIds: Set<string>;
  localIssuedShapeRevs: Map<string, number>;
  localIssuedClearIds: Set<string>;
  localIssuedPageDeleteIds: Set<string>;
}):
  | { ok: true; next: StagedBoardState; overflowShapes: BoardShapeItem[] }
  | { ok: false; reason: string; deferrable?: boolean; missingPeerId?: string; missingReceiptId?: string } {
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

  const parsedPages: WhiteboardPageMeta[] = [];
  for (const rawPage of snap.pages) {
    const cleanPage = sanitizePageMetaStrict(rawPage);
    if (!cleanPage) {
      return { ok: false, reason: "malformed_page_entry" };
    }
    parsedPages.push(cleanPage);
  }

  if (typeof snap.clearEpoch !== "number" || !Number.isFinite(snap.clearEpoch) || snap.clearEpoch < 1) {
    return { ok: false, reason: "invalid_clear_epoch" };
  }
  const clearId = typeof snap.clearId === "string" ? sanitizeLabel(snap.clearId, 128) : "";
  const clearByPeerId =
    (typeof snap.clearByPeerId === "string" ? sanitizeLabel(snap.clearByPeerId, 64) : "") ||
    extractActorFromClearId(clearId) ||
    (authz.canClearAll ? fromPeerId : "");
  const clearOriginProof =
    typeof snap.clearOriginProof === "string" ? sanitizeLabel(snap.clearOriginProof, MAX_ORIGIN_PROOF_CHARS) : undefined;
  const clearManagerReceipt = sanitizeManagerReceipt(snap.clearManagerReceipt);

  const incWm: ClearWatermark = {
    epoch: Math.floor(snap.clearEpoch),
    clearId,
    ...(clearByPeerId ? { clearByPeerId } : {}),
    ...(clearOriginProof ? { originProof: clearOriginProof } : {}),
    ...(clearManagerReceipt ? { managerReceipt: clearManagerReceipt } : {}),
  };
  const wmCmp = compareWatermarks(incWm, current.clearWatermark);
  if (wmCmp < 0) {
    return { ok: false, reason: "stale_clear_watermark" };
  }

  // P1-02 (v0.7.17): ALWAYS verify clearEpoch advance — NO `isFreshEmptyReceiver` bypass!
  if (wmCmp > 0) {
    const clearStatus = verifyManagerOpInSnapshot({
      localPeerId,
      fromPeerId,
      fromAuthz: authz,
      originActorId: clearByPeerId,
      epoch: incWm.epoch,
      action: "board_clear",
      detail: incWm.clearId,
      originProof: clearOriginProof,
      embeddedReceipt: clearManagerReceipt,
      localIssuedCheck: () => Boolean(incWm.clearId && params.localIssuedClearIds.has(incWm.clearId)),
      callbacks: originCallbacks,
    });
    if (clearStatus.status !== "ok") {
      return {
        ok: false,
        reason: clearStatus.status === "missing_key_or_receipt" ? "missing_key_or_receipt" : "unauthorized_clear_epoch_advance",
        deferrable: clearStatus.status === "missing_key_or_receipt",
        missingPeerId: clearStatus.missingPeerId,
        missingReceiptId: clearStatus.missingReceiptId,
      };
    }
  }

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
        typeof wmObj.originProof === "string" ? sanitizeLabel(wmObj.originProof, MAX_ORIGIN_PROOF_CHARS) : undefined;
      const pReceipt = sanitizeManagerReceipt(wmObj.managerReceipt);
      parsedPageClears.set(cleanPid, {
        epoch: Math.floor(wmObj.epoch),
        clearId: pClearId,
        ...(pActor ? { clearByPeerId: pActor } : {}),
        ...(pProof ? { originProof: pProof } : {}),
        ...(pReceipt ? { managerReceipt: pReceipt } : {}),
      });
    }
  }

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
      const delEpoch =
        typeof tObj.boardEpoch === "number" && Number.isFinite(tObj.boardEpoch) && tObj.boardEpoch >= 1
          ? Math.floor(tObj.boardEpoch)
          : undefined;
      const delProof =
        typeof tObj.originProof === "string" ? sanitizeLabel(tObj.originProof, MAX_ORIGIN_PROOF_CHARS) : undefined;
      const delReceipt = sanitizeManagerReceipt(tObj.managerReceipt);
      if (!delId || !delBy) {
        return { ok: false, reason: "malformed_deleted_page_fields" };
      }
      parsedDeletedPages.set(cleanPid, {
        pageId: cleanPid,
        deletedByPeerId: delBy,
        deleteId: delId,
        deletedAtMs: delAt,
        ...(delEpoch !== undefined ? { boardEpoch: delEpoch } : {}),
        ...(delProof ? { originProof: delProof } : {}),
        ...(delReceipt ? { managerReceipt: delReceipt } : {}),
      });
    }
  }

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
    if (!isBoardReplace && wmCmp === 0) {
      const curExisting = current.shapesById.get(cleanSh.id);
      if (curExisting && curExisting.authorPeerId !== cleanSh.authorPeerId) {
        return { ok: false, reason: "shape_author_spoofed" };
      }
    }
    parsedShapes.push(cleanSh);
  }

  const isFreshEmptyReceiver = current.shapeOrder.length === 0 && !params.hasReceivedInitialSync;

  // Verify pageClearWatermarks strictly (NO isFreshEmptyReceiver bypass!)
  const nextClearWatermark: ClearWatermark = wmCmp > 0 ? incWm : { ...current.clearWatermark };
  const nextPageClearWatermarks = new Map<string, ClearWatermark>(
    isBoardReplace || wmCmp > 0
      ? []
      : Array.from(current.pageClearWatermarks.entries()).map(([k, v]) => [k, { ...v }])
  );
  for (const [pid, pWm] of parsedPageClears.entries()) {
    const cur = nextPageClearWatermarks.get(pid) ?? { epoch: 0, clearId: "" };
    if (compareWatermarks(pWm, cur) <= 0) continue;
    const pStatus = verifyManagerOpInSnapshot({
      localPeerId,
      fromPeerId,
      fromAuthz: authz,
      originActorId: pWm.clearByPeerId ?? "",
      epoch: pWm.epoch,
      action: "page_clear",
      detail: `${pid}:${pWm.clearId}`,
      originProof: pWm.originProof,
      embeddedReceipt: pWm.managerReceipt,
      localIssuedCheck: () => Boolean(pWm.clearId && params.localIssuedClearIds.has(pWm.clearId)),
      callbacks: originCallbacks,
    });
    if (pStatus.status === "missing_key_or_receipt") {
      return {
        ok: false,
        reason: "missing_key_or_receipt",
        deferrable: true,
        missingPeerId: pStatus.missingPeerId,
        missingReceiptId: pStatus.missingReceiptId,
      };
    }
    if (pStatus.status !== "ok") {
      return { ok: false, reason: "unauthorized_page_clear" };
    }
    nextPageClearWatermarks.set(pid, pWm);
  }

  // Verify deletedPages tombstones strictly (NO isFreshEmptyReceiver bypass!)
  const nextDeletedPages = new Map<string, PageDeletionTombstone>(
    isBoardReplace ? [] : Array.from(current.deletedPages.entries()).map(([k, v]) => [k, { ...v }])
  );
  for (const [pid, tomb] of parsedDeletedPages.entries()) {
    if (nextDeletedPages.has(pid)) continue;
    const dStatus = verifyManagerOpInSnapshot({
      localPeerId,
      fromPeerId,
      fromAuthz: authz,
      originActorId: tomb.deletedByPeerId,
      epoch: tomb.boardEpoch ?? nextClearWatermark.epoch,
      action: "page_delete",
      detail: `${pid}:${tomb.deleteId}`,
      originProof: tomb.originProof,
      embeddedReceipt: tomb.managerReceipt,
      localIssuedCheck: () => params.localIssuedPageDeleteIds.has(tomb.deleteId),
      callbacks: originCallbacks,
    });
    if (dStatus.status === "missing_key_or_receipt") {
      return {
        ok: false,
        reason: "missing_key_or_receipt",
        deferrable: true,
        missingPeerId: dStatus.missingPeerId,
        missingReceiptId: dStatus.missingReceiptId,
      };
    }
    if (dStatus.status !== "ok") {
      return { ok: false, reason: "unauthorized_page_delete" };
    }
    nextDeletedPages.set(pid, tomb);
  }

  const nextConfirmedPageIds = new Set<string>(isBoardReplace ? [] : current.confirmedPageIds);
  const pageRec = reconcilePagesProtected({
    existingPages: isBoardReplace || wmCmp > 0 || isFreshEmptyReceiver ? [] : current.pages,
    incomingPages: parsedPages,
    confirmedPageIds: nextConfirmedPageIds,
    deletedPages: nextDeletedPages,
    canPeerClearAll: (pid) => originCallbacks.canPeerClearAll(pid),
    isManagerReplace: isBoardReplace,
    senderIsManager: authz.canClearAll,
    maxPages: MAX_PAGES_PER_WHITEBOARD,
  });
  const nextPages = pageRec.pages;
  const validPageIds = new Set(nextPages.map((p) => p.id));
  const evictedSet = new Set(pageRec.evictedPageIds);
  const incomingPageIdSet = new Set(parsedPages.map((p) => p.id));
  for (const p of nextPages) {
    if (
      nextPages.length < MAX_PAGES_PER_WHITEBOARD ||
      isBoardReplace ||
      authz.canClearAll ||
      (current.pages.some((cp) => cp.id === p.id) && incomingPageIdSet.has(p.id))
    ) {
      nextConfirmedPageIds.add(p.id);
    }
  }

  let navReg: PageNavRegister = isBoardReplace
    ? { rev: 0, clock: "", targetPageId: nextPages[0].id }
    : {
        rev: current.sharedActivePageRev,
        clock: current.sharedActivePageClock,
        targetPageId: current.sharedActivePageTargetId || current.sharedActivePageId,
      };

  const snapRawTarget =
    (typeof snap.sharedActivePageTargetId === "string" ? sanitizeLabel(snap.sharedActivePageTargetId, 80) : "") ||
    (typeof snap.activePageId === "string" ? sanitizeLabel(snap.activePageId, 80) : "");
  const snapNavRev =
    typeof snap.sharedActivePageRev === "number" && Number.isFinite(snap.sharedActivePageRev)
      ? Math.floor(snap.sharedActivePageRev)
      : 0;
  const snapNavClock =
    typeof snap.sharedActivePageClock === "string" ? sanitizeLabel(snap.sharedActivePageClock, 128) : "";

  if (snapRawTarget) {
    const incNavReg: PageNavRegister = {
      rev: snapNavRev,
      clock: snapNavClock,
      targetPageId: snapRawTarget,
    };
    if (isBoardReplace || isFreshEmptyReceiver || comparePageNavRegister(incNavReg, navReg) > 0) {
      navReg = incNavReg;
    }
  }

  const nextSharedActivePageId = projectEffectivePageId(navReg.targetPageId, nextPages);
  const nextActivePageId =
    params.followSharedPage || isFreshEmptyReceiver || isBoardReplace
      ? nextSharedActivePageId
      : projectEffectivePageId(current.activePageId, nextPages);

  const workingShapes = new Map<string, BoardShapeItem>();
  if (!isBoardReplace && wmCmp === 0) {
    for (const id of current.shapeOrder) {
      const existing = current.shapesById.get(id);
      if (!existing) continue;
      if (
        evictedSet.has(existing.pageId) &&
        !nextDeletedPages.has(existing.pageId) &&
        pageRec.winningFrontierPageId &&
        validPageIds.has(pageRec.winningFrontierPageId)
      ) {
        workingShapes.set(id, {
          ...existing,
          originPageId: existing.originPageId ?? existing.pageId,
          pageId: pageRec.winningFrontierPageId,
          points: existing.points.map((p) => ({ ...p })),
        });
        continue;
      }
      if (!isShapeSuperseded(existing, nextClearWatermark, nextPageClearWatermarks, nextDeletedPages, validPageIds)) {
        workingShapes.set(id, { ...existing, points: existing.points.map((p) => ({ ...p })) });
      }
    }
  }

  for (const sh of parsedShapes) {
    // Reject shapes whose immutable originPageId was tombstoned/deleted!
    if (sh.originPageId && nextDeletedPages.has(sh.originPageId)) {
      continue;
    }
    const effectiveSh: BoardShapeItem =
      evictedSet.has(sh.pageId) &&
      !nextDeletedPages.has(sh.pageId) &&
      pageRec.winningFrontierPageId &&
      validPageIds.has(pageRec.winningFrontierPageId)
        ? { ...sh, originPageId: sh.originPageId ?? sh.pageId, pageId: pageRec.winningFrontierPageId }
        : sh;

    if (isShapeSuperseded(effectiveSh, nextClearWatermark, nextPageClearWatermarks, nextDeletedPages, validPageIds)) {
      continue;
    }
    const existing = workingShapes.get(effectiveSh.id);
    const modifierId =
      effectiveSh.lastModifiedByPeerId ||
      (effectiveSh.deleted ? effectiveSh.deletedByPeerId : effectiveSh.authorPeerId) ||
      fromPeerId;

    if (!existing) {
      // P2-01 (v0.7.17): Verify creation provenance on EVERY new shape (blocks creator spoofing!)
      const createStatus = verifyNewShapeCreationInSnapshot({
        localPeerId,
        fromPeerId,
        shape: sh, // verify against original signed shape fields (before frontier page remap)
        localIssuedShapeIds: params.localIssuedShapeIds,
        callbacks: originCallbacks,
      });
      if (createStatus.status === "missing_key_or_receipt") {
        return {
          ok: false,
          reason: "missing_key_or_receipt",
          deferrable: true,
          missingPeerId: createStatus.missingPeerId,
          missingReceiptId: createStatus.missingReceiptId,
        };
      }
      if (createStatus.status !== "ok") {
        return { ok: false, reason: "unauthorized_shape_creation" };
      }

      // If the new shape arrives already mutated (`deleted` or `rev > 1`), verify mutation provenance too!
      if (effectiveSh.deleted || (effectiveSh.rev ?? 1) > 1) {
        const mutStatus = verifyShapeMutationInSnapshot({
          localPeerId,
          fromPeerId,
          fromAuthz: authz,
          existingAuthorId: effectiveSh.authorPeerId,
          modifierPeerId: effectiveSh.deleted ? (effectiveSh.deletedByPeerId || modifierId) : modifierId,
          shapeId: effectiveSh.id,
          epoch: nextClearWatermark.epoch,
          nextRev: effectiveSh.rev ?? 1,
          nextDeleted: Boolean(effectiveSh.deleted),
          originProof: effectiveSh.originProof,
          embeddedReceipt: effectiveSh.managerReceipt,
          localIssuedShapeRev: params.localIssuedShapeRevs.get(effectiveSh.id) ?? 0,
          callbacks: originCallbacks,
        });
        if (mutStatus.status === "missing_key_or_receipt") {
          return {
            ok: false,
            reason: "missing_key_or_receipt",
            deferrable: true,
            missingPeerId: mutStatus.missingPeerId,
            missingReceiptId: mutStatus.missingReceiptId,
          };
        }
        if (mutStatus.status !== "ok") {
          return { ok: false, reason: "unauthorized_shape_mutation" };
        }
      }
      workingShapes.set(effectiveSh.id, effectiveSh);
    } else {
      if (existing.authorPeerId !== effectiveSh.authorPeerId) {
        return { ok: false, reason: "shape_author_spoofed" };
      }

      const curTuple: ShapeVersionTuple = {
        rev: existing.rev ?? 1,
        deleted: Boolean(existing.deleted),
        originOpId: existing.originOpId ?? "",
        lastModifiedByPeerId: existing.lastModifiedByPeerId ?? existing.authorPeerId,
      };
      const incTuple: ShapeVersionTuple = {
        rev: effectiveSh.rev ?? 1,
        deleted: Boolean(effectiveSh.deleted),
        originOpId: effectiveSh.originOpId ?? "",
        lastModifiedByPeerId: modifierId,
      };
      const cmp = compareShapeVersions(incTuple, curTuple);
      if (cmp <= 0) {
        continue;
      }

      const mutStatus = verifyShapeMutationInSnapshot({
        localPeerId,
        fromPeerId,
        fromAuthz: authz,
        existingAuthorId: existing.authorPeerId,
        modifierPeerId: effectiveSh.deleted ? (effectiveSh.deletedByPeerId || modifierId) : modifierId,
        shapeId: existing.id,
        epoch: nextClearWatermark.epoch,
        nextRev: effectiveSh.rev ?? 1,
        nextDeleted: Boolean(effectiveSh.deleted),
        originProof: effectiveSh.originProof,
        embeddedReceipt: effectiveSh.managerReceipt,
        localIssuedShapeRev: params.localIssuedShapeRevs.get(existing.id) ?? 0,
        callbacks: originCallbacks,
      });
      if (mutStatus.status === "missing_key_or_receipt") {
        return {
          ok: false,
          reason: "missing_key_or_receipt",
          deferrable: true,
          missingPeerId: mutStatus.missingPeerId,
          missingReceiptId: mutStatus.missingReceiptId,
        };
      }
      if (mutStatus.status !== "ok") {
        return { ok: false, reason: "unauthorized_shape_mutation" };
      }

      existing.deleted = Boolean(effectiveSh.deleted);
      existing.deletedByPeerId = effectiveSh.deletedByPeerId;
      existing.lastModifiedByPeerId = modifierId;
      existing.rev = effectiveSh.rev ?? 1;
      existing.originOpId = effectiveSh.originOpId;
      existing.originProof = effectiveSh.originProof;
      existing.managerReceipt = effectiveSh.managerReceipt;
    }
  }

  // P2-02 (v0.7.17): Symmetric join-semilattice 2,000-shape cap + safe overflow archive!
  const { shapesById: finalShapesById, shapeOrder: finalShapeOrder, overflowShapes } = reconcileShapesConvergent({
    shapesMap: workingShapes,
    maxOps: MAX_OPS_PER_BOARD,
  });

  return {
    ok: true,
    overflowShapes,
    next: {
      clearWatermark: nextClearWatermark,
      pageClearWatermarks: nextPageClearWatermarks,
      deletedPages: nextDeletedPages,
      confirmedPageIds: nextConfirmedPageIds,
      pages: nextPages,
      activePageId: nextActivePageId,
      sharedActivePageId: nextSharedActivePageId,
      sharedActivePageTargetId: navReg.targetPageId,
      sharedActivePageRev: navReg.rev,
      sharedActivePageClock: navReg.clock,
      shapesById: finalShapesById,
      shapeOrder: finalShapeOrder,
      clearUndoRedo: isBoardReplace || wmCmp > 0,
    },
  };
}
