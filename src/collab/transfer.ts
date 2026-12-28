import type { CertifiedManagerReceipt } from "./proof";
import {
  BOARD_EXPORT_FORMAT,
  BOARD_EXPORT_VERSION,
  MAX_SNAPSHOT_CHUNKS,
  MAX_SNAPSHOT_CHUNK_BYTES,
  MAX_SNAPSHOT_TRANSFER_BYTES,
  SNAPSHOT_TRANSFER_TIMEOUT_MS,
  type BoardShapeItem,
  type CollabBoardSnapshot,
  type CollabFeatureFlag,
  type CollabPeerCapabilities,
  type NormalizedPoint,
  type SnapshotWireEncoding,
} from "./types";

const utf8Encoder = new TextEncoder();

export function utf8ByteLength(str: string): number {
  return utf8Encoder.encode(str).byteLength;
}

export function splitStringByUtf8Bytes(input: string, maxChunkBytes: number): string[] {
  if (input.length === 0) return [""];
  const chunks: string[] = [];
  let start = 0;
  while (start < input.length) {
    let end = Math.min(input.length, start + Math.max(1, Math.floor(maxChunkBytes / 3)));
    while (end < input.length) {
      let candidateEnd = Math.min(input.length, end + 1024);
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

const RETRYABLE_REJECTION_REASONS = new Set<string>([
  "total_bytes_mismatch",
  "decode_failed",
  "invalid_chunk_metadata",
  "chunk_header_mismatch",
  "missing_chunk_index",
  "transfer_byte_limit_exceeded",
]);

export function isRetryableSyncRejectionReason(reason: string | undefined): boolean {
  return Boolean(reason && RETRYABLE_REJECTION_REASONS.has(reason));
}

interface CompactWireShape {
  id: string;
  pg: string;
  opg?: string;
  au: string;
  an: string;
  tl: BoardShapeItem["tool"];
  cl: string;
  w: number;
  op: number;
  pts: number[];
  tx?: string;
  ts: number;
  rv?: number;
  mb?: string;
  oo?: string;
  cpf?: string;
  pf?: string;
  mr?: CertifiedManagerReceipt;
  be?: number;
  bc?: string;
  pe?: number;
  pc?: string;
  del?: 1;
  db?: string;
}

interface CompactWireSnapshot {
  v: typeof BOARD_EXPORT_VERSION;
  f: typeof BOARD_EXPORT_FORMAT;
  t: string;
  ce: number;
  ci?: string;
  cb?: string;
  cp?: string;
  cmr?: CertifiedManagerReceipt;
  pcw?: CollabBoardSnapshot["pageClearWatermarks"];
  dp?: CollabBoardSnapshot["deletedPages"];
  pages: CollabBoardSnapshot["pages"];
  ap: string;
  apt?: string;
  apr?: number;
  apc?: string;
  sh: CompactWireShape[];
}

export function encodeSnapshotCompact(snapshot: CollabBoardSnapshot): string {
  const sh: CompactWireShape[] = snapshot.shapes.map((s) => {
    const pts: number[] = new Array(s.points.length * 2);
    for (let i = 0; i < s.points.length; i += 1) {
      pts[i * 2] = Math.round(Math.min(1, Math.max(0, s.points[i].x)) * 10000);
      pts[i * 2 + 1] = Math.round(Math.min(1, Math.max(0, s.points[i].y)) * 10000);
    }
    return {
      id: s.id,
      pg: s.pageId,
      ...(s.originPageId && s.originPageId !== s.pageId ? { opg: s.originPageId } : {}),
      au: s.authorPeerId,
      an: s.authorName,
      tl: s.tool,
      cl: s.color,
      w: Math.round(s.width * 100000) / 100000,
      op: Math.round(s.opacity * 100) / 100,
      pts,
      ...(s.text !== undefined ? { tx: s.text } : {}),
      ts: s.createdAtMs,
      ...(s.rev && s.rev > 1 ? { rv: s.rev } : {}),
      ...(s.lastModifiedByPeerId && s.lastModifiedByPeerId !== s.authorPeerId
        ? { mb: s.lastModifiedByPeerId }
        : {}),
      ...(s.originOpId ? { oo: s.originOpId } : {}),
      ...(s.createProof ? { cpf: s.createProof } : {}),
      ...(s.originProof ? { pf: s.originProof } : {}),
      ...(s.managerReceipt ? { mr: s.managerReceipt } : {}),
      ...(s.boardEpoch && s.boardEpoch > 1 ? { be: s.boardEpoch } : {}),
      ...(s.boardClearId ? { bc: s.boardClearId } : {}),
      ...(s.pageClearEpoch ? { pe: s.pageClearEpoch } : {}),
      ...(s.pageClearId ? { pc: s.pageClearId } : {}),
      ...(s.deleted ? { del: 1 } : {}),
      ...(s.deletedByPeerId ? { db: s.deletedByPeerId } : {}),
    };
  });

  const compact: CompactWireSnapshot = {
    v: snapshot.version,
    f: snapshot.format,
    t: snapshot.targetId,
    ce: snapshot.clearEpoch,
    ...(snapshot.clearId ? { ci: snapshot.clearId } : {}),
    ...(snapshot.clearByPeerId ? { cb: snapshot.clearByPeerId } : {}),
    ...(snapshot.clearOriginProof ? { cp: snapshot.clearOriginProof } : {}),
    ...(snapshot.clearManagerReceipt ? { cmr: snapshot.clearManagerReceipt } : {}),
    ...(snapshot.pageClearWatermarks && Object.keys(snapshot.pageClearWatermarks).length > 0
      ? { pcw: snapshot.pageClearWatermarks }
      : {}),
    ...(snapshot.deletedPages && Object.keys(snapshot.deletedPages).length > 0
      ? { dp: snapshot.deletedPages }
      : {}),
    pages: snapshot.pages,
    ap: snapshot.activePageId,
    ...(snapshot.sharedActivePageTargetId ? { apt: snapshot.sharedActivePageTargetId } : {}),
    ...(snapshot.sharedActivePageRev ? { apr: snapshot.sharedActivePageRev } : {}),
    ...(snapshot.sharedActivePageClock ? { apc: snapshot.sharedActivePageClock } : {}),
    sh,
  };
  return JSON.stringify(compact);
}

export function decodeSnapshotWire(
  rawJson: string,
  encoding?: SnapshotWireEncoding
): unknown | null {
  if (
    !rawJson ||
    rawJson.includes("__proto__") ||
    rawJson.includes('"constructor"') ||
    rawJson.includes('"prototype"')
  ) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }
  if (encoding !== "compact_v1" && !("sh" in (parsed as Record<string, unknown>))) {
    return parsed;
  }
  const c = parsed as Record<string, unknown>;
  if (c.f !== BOARD_EXPORT_FORMAT || c.v !== BOARD_EXPORT_VERSION || !Array.isArray(c.sh)) {
    return null;
  }
  const shapes: unknown[] = [];
  for (const rawItem of c.sh) {
    if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
      return null;
    }
    const item = rawItem as Record<string, unknown>;
    if (!Array.isArray(item.pts) || item.pts.length === 0 || item.pts.length % 2 !== 0) {
      return null;
    }
    const points: NormalizedPoint[] = [];
    for (let i = 0; i < item.pts.length; i += 2) {
      const rx = item.pts[i];
      const ry = item.pts[i + 1];
      if (typeof rx !== "number" || typeof ry !== "number" || !Number.isFinite(rx) || !Number.isFinite(ry)) {
        return null;
      }
      points.push({ x: rx / 10000, y: ry / 10000 });
    }
    shapes.push({
      id: item.id,
      pageId: item.pg,
      ...(typeof item.opg === "string" ? { originPageId: item.opg } : {}),
      authorPeerId: item.au,
      authorName: item.an,
      tool: item.tl,
      color: item.cl,
      width: item.w,
      opacity: item.op,
      points,
      ...(item.tx !== undefined ? { text: item.tx } : {}),
      createdAtMs: item.ts,
      rev: typeof item.rv === "number" ? item.rv : 1,
      ...(typeof item.mb === "string" ? { lastModifiedByPeerId: item.mb } : {}),
      ...(typeof item.oo === "string" ? { originOpId: item.oo } : {}),
      ...(typeof item.cpf === "string" ? { createProof: item.cpf } : {}),
      ...(typeof item.pf === "string" ? { originProof: item.pf } : {}),
      ...(item.mr && typeof item.mr === "object" ? { managerReceipt: item.mr } : {}),
      boardEpoch: typeof item.be === "number" ? item.be : 1,
      boardClearId: typeof item.bc === "string" ? item.bc : "",
      pageClearEpoch: typeof item.pe === "number" ? item.pe : 0,
      pageClearId: typeof item.pc === "string" ? item.pc : "",
      deleted: item.del === 1,
      ...(typeof item.db === "string" ? { deletedByPeerId: item.db } : {}),
    });
  }

  return {
    version: c.v,
    format: c.f,
    targetId: c.t,
    clearEpoch: c.ce,
    clearId: c.ci,
    clearByPeerId: c.cb,
    clearOriginProof: c.cp,
    clearManagerReceipt: c.cmr,
    pageClearWatermarks: c.pcw,
    deletedPages: c.dp,
    pages: c.pages,
    activePageId: c.ap,
    sharedActivePageTargetId: c.apt,
    sharedActivePageRev: c.apr,
    sharedActivePageClock: c.apc,
    shapes,
  };
}

export interface IncomingChunkTransfer {
  transferId: string;
  fromPeerId: string;
  inReplyToRequestId?: string;
  isBoardReplace: boolean;
  encoding: SnapshotWireEncoding;
  totalChunks: number;
  totalBytes: number;
  chunks: Map<number, string>;
  receivedBytes: number;
  startedAtMs: number;
  lastChunkAtMs: number;
}

export interface OutboundChunkTransfer {
  transferId: string;
  /** P2-03 (v0.7.17): Stable logical sync session ID preserved across retransmits with new transferIds! */
  logicalSessionId: string;
  targetPeerId?: string;
  inReplyToRequestId?: string;
  isBoardReplace: boolean;
  /** M26-02 (v0.7.27): Protects active restore-fallback transfers from normal 16-entry LRU eviction */
  protectedForRestore?: boolean;
  encoding: SnapshotWireEncoding;
  totalBytes: number;
  chunks: string[];
  ackedPeers: Set<string>;
  createdAtMs: number;
}

export interface LogicalSessionRetryBudget {
  attempts: number;
  totalBytesSent: number;
  lastAttemptAtMs: number;
  lastReason: string;
}

export interface PendingSyncRequest {
  syncRequestId: string;
  targetPeerId?: string;
  createdAtMs: number;
  respondedPeers: Set<string>;
}

export interface PendingResyncSchedule {
  peerId: string;
  attempts: number;
  nextAttemptAtMs: number;
  lastReason: string;
}

const MAX_PENDING_INCOMING_TRANSFERS = 16;
const MAX_CACHED_OUTBOUND_TRANSFERS = 16;
const MAX_PROTECTED_OUTBOUND_TRANSFERS = 64;
export const MAX_NACK_RECOVERY_ATTEMPTS = 3;
export const MAX_LOGICAL_SESSION_BYTES_BUDGET = MAX_SNAPSHOT_TRANSFER_BYTES * 4;

export class CollabTransferManager {
  private pendingSyncRequests = new Map<string, PendingSyncRequest>();
  private incomingTransfers = new Map<string, IncomingChunkTransfer>();
  private outboundTransfers = new Map<string, OutboundChunkTransfer>();
  private logicalRetryBySessionPeer = new Map<string, LogicalSessionRetryBudget>();
  private peerCapabilities = new Map<string, CollabPeerCapabilities>();
  private pendingResyncByPeer = new Map<string, PendingResyncSchedule>();

  public recordPeerCapabilities(
    peerId: string,
    capVersion: number,
    encodings: SnapshotWireEncoding[],
    features?: CollabFeatureFlag[]
  ): void {
    const cleanEncodings: SnapshotWireEncoding[] = encodings.filter(
      (e): e is SnapshotWireEncoding => e === "json" || e === "compact_v1"
    );
    if (cleanEncodings.length === 0) cleanEncodings.push("json");
    const ver = Math.max(1, Math.floor(capVersion));
    const cleanFeatures: CollabFeatureFlag[] = Array.isArray(features)
      ? features.filter((f): f is CollabFeatureFlag => f === "shape_add_batch_v1")
      : [];
    if (ver >= 3 && !cleanFeatures.includes("shape_add_batch_v1")) {
      cleanFeatures.push("shape_add_batch_v1");
    }
    this.peerCapabilities.set(peerId, {
      capVersion: ver,
      encodings: cleanEncodings,
      features: cleanFeatures,
    });
  }

  /** M22-07 (v0.7.23): Checks whether `peerId` explicitly supports `shape_add_batch` (capVersion >= 3 / feature flag) */
  public peerSupportsShapeAddBatch(peerId: string): boolean {
    const caps = this.peerCapabilities.get(peerId);
    if (!caps) return false;
    return caps.capVersion >= 3 || caps.features.includes("shape_add_batch_v1");
  }

  public peerSupportsCompactEncoding(peerId: string | undefined): boolean {
    if (!peerId) {
      if (this.peerCapabilities.size === 0) return false;
      for (const caps of this.peerCapabilities.values()) {
        if (!caps.encodings.includes("compact_v1")) return false;
      }
      return true;
    }
    const caps = this.peerCapabilities.get(peerId);
    return Boolean(caps && caps.encodings.includes("compact_v1"));
  }

  public getPeerCapabilities(peerId: string): CollabPeerCapabilities | undefined {
    return this.peerCapabilities.get(peerId);
  }

  public registerSyncRequest(syncRequestId: string, targetPeerId?: string, nowMs = Date.now()): void {
    this.pendingSyncRequests.set(syncRequestId, {
      syncRequestId,
      targetPeerId,
      createdAtMs: nowMs,
      respondedPeers: new Set(),
    });
    while (this.pendingSyncRequests.size > 32) {
      const oldest = this.pendingSyncRequests.keys().next().value;
      if (oldest) this.pendingSyncRequests.delete(oldest);
    }
  }

  public canPeerReplyToSyncRequest(syncRequestId: string | undefined, fromPeerId: string): boolean {
    if (!syncRequestId) return false;
    const req = this.pendingSyncRequests.get(syncRequestId);
    if (!req) return false;
    if (req.targetPeerId && req.targetPeerId !== fromPeerId) return false;
    return !req.respondedPeers.has(fromPeerId);
  }

  public markPeerRespondedToSyncRequest(syncRequestId: string | undefined, fromPeerId: string): void {
    this.pendingResyncByPeer.delete(fromPeerId);
    if (!syncRequestId) return;
    const req = this.pendingSyncRequests.get(syncRequestId);
    if (!req) return;
    req.respondedPeers.add(fromPeerId);
    if (req.targetPeerId && req.targetPeerId === fromPeerId) {
      this.pendingSyncRequests.delete(syncRequestId);
    }
  }

  public schedulePeerResync(
    peerId: string,
    reason: string,
    nowMs: number
  ): { scheduled: boolean; exhausted: boolean; attempts: number } {
    const prev = this.pendingResyncByPeer.get(peerId);
    const nextAttempts = (prev?.attempts ?? 0) + 1;
    if (nextAttempts > MAX_NACK_RECOVERY_ATTEMPTS) {
      this.pendingResyncByPeer.delete(peerId);
      return { scheduled: false, exhausted: true, attempts: nextAttempts };
    }
    const backoffMs = 1500 * Math.pow(2, nextAttempts - 1);
    this.pendingResyncByPeer.set(peerId, {
      peerId,
      attempts: nextAttempts,
      nextAttemptAtMs: nowMs + backoffMs,
      lastReason: reason,
    });
    return { scheduled: true, exhausted: false, attempts: nextAttempts };
  }

  public clearPeerResync(peerId: string): void {
    this.pendingResyncByPeer.delete(peerId);
  }

  public takeDueResyncPeers(nowMs: number): PendingResyncSchedule[] {
    const due: PendingResyncSchedule[] = [];
    for (const entry of Array.from(this.pendingResyncByPeer.values())) {
      if (nowMs >= entry.nextAttemptAtMs) {
        due.push({ ...entry });
        if (entry.attempts >= MAX_NACK_RECOVERY_ATTEMPTS) {
          this.pendingResyncByPeer.delete(entry.peerId);
        } else {
          entry.attempts += 1;
          entry.nextAttemptAtMs = nowMs + 1500 * Math.pow(2, entry.attempts - 1);
        }
      }
    }
    return due;
  }

  public getPendingResyncCount(): number {
    return this.pendingResyncByPeer.size;
  }

  /**
   * M26-02 (v0.7.27): Evicts ONLY non-protected transfers when above 16 so active restore-fallback
   * transfers are NEVER discarded before their ACK arrives (hard ceiling 64 for memory safety).
   */
  public storeOutboundTransfer(tx: OutboundChunkTransfer): void {
    this.outboundTransfers.set(tx.transferId, tx);
    while (this.outboundTransfers.size > MAX_CACHED_OUTBOUND_TRANSFERS) {
      let evictedKey: string | null = null;
      for (const [tid, entry] of this.outboundTransfers.entries()) {
        if (tid === tx.transferId) continue;
        if (!entry.protectedForRestore) {
          evictedKey = tid;
          break;
        }
      }
      if (evictedKey) {
        this.outboundTransfers.delete(evictedKey);
        continue;
      }
      if (this.outboundTransfers.size > MAX_PROTECTED_OUTBOUND_TRANSFERS) {
        const oldest = this.outboundTransfers.keys().next().value;
        if (oldest && oldest !== tx.transferId) {
          this.outboundTransfers.delete(oldest);
          continue;
        }
      }
      break;
    }
  }

  public getOutboundTransfer(transferId: string): OutboundChunkTransfer | undefined {
    return this.outboundTransfers.get(transferId);
  }

  public extendOutboundTransferLease(transferId: string, nowMs: number): void {
    const tx = this.outboundTransfers.get(transferId);
    if (tx) {
      tx.createdAtMs = Math.max(tx.createdAtMs, nowMs);
    }
  }

  public releaseProtectedOutboundTransfer(transferId: string): void {
    const tx = this.outboundTransfers.get(transferId);
    if (tx) {
      tx.protectedForRestore = false;
    }
  }

  public deleteOutboundTransfer(transferId: string): void {
    this.outboundTransfers.delete(transferId);
  }

  /**
   * M28-03 / S27-C2 (v0.7.29): Shared logical-session retry & byte budget consumer used by BOTH
   * legacy `missing_key_or_receipt` delayed retries and standard retryable NACKs so mixed error
   * reasons cannot multiply retries past MAX_NACK_RECOVERY_ATTEMPTS or MAX_LOGICAL_SESSION_BYTES_BUDGET.
   */
  public consumeLogicalSessionRetryBudget(params: {
    logicalSessionId: string;
    fromPeerId: string;
    transferBytes: number;
    reason: string;
    nowMs?: number;
  }): { allowed: boolean; attempts: number; totalBytesSent: number } {
    const key = `${params.logicalSessionId}:${params.fromPeerId}`;
    const prev = this.logicalRetryBySessionPeer.get(key);
    const attempts = (prev?.attempts ?? 0) + 1;
    const totalBytesSent = (prev?.totalBytesSent ?? params.transferBytes) + params.transferBytes;
    this.logicalRetryBySessionPeer.set(key, {
      attempts,
      totalBytesSent,
      lastAttemptAtMs: params.nowMs ?? Date.now(),
      lastReason: params.reason || "rejected",
    });
    while (this.logicalRetryBySessionPeer.size > 64) {
      const oldest = this.logicalRetryBySessionPeer.keys().next().value;
      if (oldest) this.logicalRetryBySessionPeer.delete(oldest);
    }
    return {
      allowed: attempts <= MAX_NACK_RECOVERY_ATTEMPTS && totalBytesSent <= MAX_LOGICAL_SESSION_BYTES_BUDGET,
      attempts,
      totalBytesSent,
    };
  }

  public recordOutboundAck(transferId: string, fromPeerId: string): void {
    const tx = this.outboundTransfers.get(transferId);
    if (!tx) return;
    tx.ackedPeers.add(fromPeerId);
    this.logicalRetryBySessionPeer.delete(`${tx.logicalSessionId}:${fromPeerId}`);
    if (tx.targetPeerId && tx.targetPeerId === fromPeerId) {
      this.outboundTransfers.delete(transferId);
    }
  }

  /**
   * P2-03 (v0.7.17): Enforces retry ceiling (`MAX_NACK_RECOVERY_ATTEMPTS = 3`) and total byte budget
   * across the *logical sync session ID*, surviving new `transferId` generations!
   */
  public recordOutboundNack(
    transferId: string,
    fromPeerId: string,
    reason: string,
    nowMs = Date.now()
  ): {
    retryable: boolean;
    shouldRetransmit: boolean;
    attempts: number;
    logicalSessionId: string;
  } {
    const tx = this.outboundTransfers.get(transferId);
    const retryable = isRetryableSyncRejectionReason(reason);
    if (!tx) {
      return { retryable, shouldRetransmit: false, attempts: 0, logicalSessionId: "" };
    }
    const key = `${tx.logicalSessionId}:${fromPeerId}`;
    const prev = this.logicalRetryBySessionPeer.get(key);
    const attempts = (prev?.attempts ?? 0) + 1;
    const totalBytesSent = (prev?.totalBytesSent ?? tx.totalBytes) + (retryable ? tx.totalBytes : 0);

    this.logicalRetryBySessionPeer.set(key, {
      attempts,
      totalBytesSent,
      lastAttemptAtMs: nowMs,
      lastReason: reason || "rejected",
    });
    while (this.logicalRetryBySessionPeer.size > 64) {
      const oldest = this.logicalRetryBySessionPeer.keys().next().value;
      if (oldest) this.logicalRetryBySessionPeer.delete(oldest);
    }

    if (tx.targetPeerId && tx.targetPeerId === fromPeerId) {
      this.outboundTransfers.delete(transferId);
    }

    if (
      !retryable ||
      attempts > MAX_NACK_RECOVERY_ATTEMPTS ||
      totalBytesSent > MAX_LOGICAL_SESSION_BYTES_BUDGET
    ) {
      return { retryable, shouldRetransmit: false, attempts, logicalSessionId: tx.logicalSessionId };
    }
    return { retryable: true, shouldRetransmit: true, attempts, logicalSessionId: tx.logicalSessionId };
  }

  public receiveChunk(params: {
    fromPeerId: string;
    transferId: string;
    inReplyToRequestId?: string;
    isBoardReplace: boolean;
    encoding: SnapshotWireEncoding;
    chunkIndex: number;
    totalChunks: number;
    totalBytes: number;
    data: string;
    nowMs: number;
  }): {
    status: "invalid" | "buffered" | "complete";
    reason?: string;
    fullJson?: string;
    transfer?: IncomingChunkTransfer;
  } {
    if (
      !params.transferId ||
      params.totalChunks < 1 ||
      params.totalChunks > MAX_SNAPSHOT_CHUNKS ||
      params.chunkIndex < 0 ||
      params.chunkIndex >= params.totalChunks ||
      params.totalBytes <= 0 ||
      params.totalBytes > MAX_SNAPSHOT_TRANSFER_BYTES ||
      typeof params.data !== "string" ||
      utf8ByteLength(params.data) > MAX_SNAPSHOT_CHUNK_BYTES + 1024
    ) {
      return { status: "invalid", reason: "invalid_chunk_metadata" };
    }

    const key = `${params.fromPeerId}:${params.transferId}`;
    let tr = this.incomingTransfers.get(key);
    if (!tr) {
      if (this.incomingTransfers.size >= MAX_PENDING_INCOMING_TRANSFERS) {
        const oldest = this.incomingTransfers.keys().next().value;
        if (oldest) this.incomingTransfers.delete(oldest);
      }
      tr = {
        transferId: params.transferId,
        fromPeerId: params.fromPeerId,
        inReplyToRequestId: params.inReplyToRequestId,
        isBoardReplace: params.isBoardReplace,
        encoding: params.encoding,
        totalChunks: params.totalChunks,
        totalBytes: params.totalBytes,
        chunks: new Map(),
        receivedBytes: 0,
        startedAtMs: params.nowMs,
        lastChunkAtMs: params.nowMs,
      };
      this.incomingTransfers.set(key, tr);
    }

    if (
      tr.totalChunks !== params.totalChunks ||
      tr.totalBytes !== params.totalBytes ||
      tr.encoding !== params.encoding ||
      tr.isBoardReplace !== params.isBoardReplace
    ) {
      return { status: "invalid", reason: "chunk_header_mismatch" };
    }

    if (!tr.chunks.has(params.chunkIndex)) {
      const chunkBytes = utf8ByteLength(params.data);
      if (tr.receivedBytes + chunkBytes > MAX_SNAPSHOT_TRANSFER_BYTES) {
        this.incomingTransfers.delete(key);
        return { status: "invalid", reason: "transfer_byte_limit_exceeded" };
      }
      tr.chunks.set(params.chunkIndex, params.data);
      tr.receivedBytes += chunkBytes;
    }
    tr.lastChunkAtMs = params.nowMs;

    if (tr.chunks.size === tr.totalChunks) {
      const ordered: string[] = [];
      for (let i = 0; i < tr.totalChunks; i += 1) {
        const part = tr.chunks.get(i);
        if (part === undefined) {
          this.incomingTransfers.delete(key);
          return { status: "invalid", reason: "missing_chunk_index" };
        }
        ordered.push(part);
      }
      const fullJson = ordered.join("");
      this.incomingTransfers.delete(key);

      const actualBytes = utf8ByteLength(fullJson);
      if (actualBytes !== tr.totalBytes || tr.receivedBytes !== tr.totalBytes) {
        return { status: "invalid", reason: "total_bytes_mismatch", transfer: tr };
      }
      return { status: "complete", fullJson, transfer: tr };
    }

    return { status: "buffered", transfer: tr };
  }

  public collectMissingChunks(): Array<{ transfer: IncomingChunkTransfer; missingIndices: number[] }> {
    const out: Array<{ transfer: IncomingChunkTransfer; missingIndices: number[] }> = [];
    for (const tr of this.incomingTransfers.values()) {
      const missingIndices: number[] = [];
      for (let i = 0; i < tr.totalChunks; i += 1) {
        if (!tr.chunks.has(i)) missingIndices.push(i);
      }
      if (missingIndices.length > 0) {
        out.push({ transfer: tr, missingIndices });
      }
    }
    return out;
  }

  public handlePeerDisconnected(peerId: string): void {
    this.peerCapabilities.delete(peerId);
    this.pendingResyncByPeer.delete(peerId);
    for (const [key, tr] of Array.from(this.incomingTransfers.entries())) {
      if (tr.fromPeerId === peerId) {
        this.incomingTransfers.delete(key);
      }
    }
    for (const key of Array.from(this.logicalRetryBySessionPeer.keys())) {
      if (key.endsWith(`:${peerId}`)) {
        this.logicalRetryBySessionPeer.delete(key);
      }
    }
  }

  public pruneExpired(nowMs = Date.now()): void {
    for (const [key, tr] of Array.from(this.incomingTransfers.entries())) {
      if (nowMs - tr.lastChunkAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS) {
        this.incomingTransfers.delete(key);
      }
    }
    for (const [tid, tr] of Array.from(this.outboundTransfers.entries())) {
      if (nowMs - tr.createdAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS * 2) {
        this.outboundTransfers.delete(tid);
      }
    }
    for (const [rid, req] of Array.from(this.pendingSyncRequests.entries())) {
      if (nowMs - req.createdAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS * 2) {
        this.pendingSyncRequests.delete(rid);
      }
    }
    for (const [key, rec] of Array.from(this.logicalRetryBySessionPeer.entries())) {
      if (nowMs - rec.lastAttemptAtMs > SNAPSHOT_TRANSFER_TIMEOUT_MS * 4) {
        this.logicalRetryBySessionPeer.delete(key);
      }
    }
  }
}
