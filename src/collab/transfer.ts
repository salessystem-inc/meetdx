import {
  BOARD_EXPORT_FORMAT,
  BOARD_EXPORT_VERSION,
  MAX_SNAPSHOT_CHUNKS,
  MAX_SNAPSHOT_CHUNK_BYTES,
  MAX_SNAPSHOT_TRANSFER_BYTES,
  SNAPSHOT_TRANSFER_TIMEOUT_MS,
  type BoardShapeItem,
  type CollabBoardSnapshot,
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

interface CompactWireShape {
  id: string;
  pg: string;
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
  pf?: string;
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
  pcw?: CollabBoardSnapshot["pageClearWatermarks"];
  dp?: CollabBoardSnapshot["deletedPages"];
  pages: CollabBoardSnapshot["pages"];
  ap: string;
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
      ...(s.originProof ? { pf: s.originProof } : {}),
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
    ...(snapshot.pageClearWatermarks && Object.keys(snapshot.pageClearWatermarks).length > 0
      ? { pcw: snapshot.pageClearWatermarks }
      : {}),
    ...(snapshot.deletedPages && Object.keys(snapshot.deletedPages).length > 0
      ? { dp: snapshot.deletedPages }
      : {}),
    pages: snapshot.pages,
    ap: snapshot.activePageId,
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
      ...(typeof item.pf === "string" ? { originProof: item.pf } : {}),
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
    pageClearWatermarks: c.pcw,
    deletedPages: c.dp,
    pages: c.pages,
    activePageId: c.ap,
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
  targetPeerId?: string;
  inReplyToRequestId?: string;
  isBoardReplace: boolean;
  encoding: SnapshotWireEncoding;
  totalBytes: number;
  chunks: string[];
  ackedPeers: Set<string>;
  rejectedPeers: Map<string, string>;
  createdAtMs: number;
}

export interface PendingSyncRequest {
  syncRequestId: string;
  targetPeerId?: string;
  createdAtMs: number;
  respondedPeers: Set<string>;
}

const MAX_PENDING_INCOMING_TRANSFERS = 16;
const MAX_CACHED_OUTBOUND_TRANSFERS = 16;

export class CollabTransferManager {
  private pendingSyncRequests = new Map<string, PendingSyncRequest>();
  private incomingTransfers = new Map<string, IncomingChunkTransfer>();
  private outboundTransfers = new Map<string, OutboundChunkTransfer>();
  private peerCapabilities = new Map<string, CollabPeerCapabilities>();

  public recordPeerCapabilities(peerId: string, capVersion: number, encodings: SnapshotWireEncoding[]): void {
    const cleanEncodings: SnapshotWireEncoding[] = encodings.filter(
      (e): e is SnapshotWireEncoding => e === "json" || e === "compact_v1"
    );
    if (cleanEncodings.length === 0) cleanEncodings.push("json");
    this.peerCapabilities.set(peerId, {
      capVersion: Math.max(1, Math.floor(capVersion)),
      encodings: cleanEncodings,
    });
  }

  public peerSupportsCompactEncoding(peerId: string | undefined): boolean {
    if (!peerId) {
      // For broadcast: use compact_v1 ONLY if we have seen at least one peer and ALL known peers support it!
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
    if (!syncRequestId) return;
    const req = this.pendingSyncRequests.get(syncRequestId);
    if (!req) return;
    req.respondedPeers.add(fromPeerId);
    if (req.targetPeerId && req.targetPeerId === fromPeerId) {
      this.pendingSyncRequests.delete(syncRequestId);
    }
  }

  public storeOutboundTransfer(tx: OutboundChunkTransfer): void {
    this.outboundTransfers.set(tx.transferId, tx);
    while (this.outboundTransfers.size > MAX_CACHED_OUTBOUND_TRANSFERS) {
      const oldest = this.outboundTransfers.keys().next().value;
      if (oldest) this.outboundTransfers.delete(oldest);
    }
  }

  public getOutboundTransfer(transferId: string): OutboundChunkTransfer | undefined {
    return this.outboundTransfers.get(transferId);
  }

  public recordOutboundAck(transferId: string, fromPeerId: string): void {
    const tx = this.outboundTransfers.get(transferId);
    if (!tx) return;
    tx.ackedPeers.add(fromPeerId);
    tx.rejectedPeers.delete(fromPeerId);
    if (tx.targetPeerId && tx.targetPeerId === fromPeerId) {
      this.outboundTransfers.delete(transferId);
    }
  }

  public recordOutboundNack(transferId: string, fromPeerId: string, reason: string): void {
    const tx = this.outboundTransfers.get(transferId);
    if (!tx) return;
    tx.rejectedPeers.set(fromPeerId, reason || "rejected");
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

      // P2-05 (v0.7.12): Strictly verify actual reassembled UTF-8 byte length against declared `totalBytes`!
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
    for (const [key, tr] of Array.from(this.incomingTransfers.entries())) {
      if (tr.fromPeerId === peerId) {
        this.incomingTransfers.delete(key);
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
  }
}
