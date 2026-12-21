import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../media/platformMedia";

export const TRANSFER_CHUNK_BYTES = 32 * 1024;
export const MAX_TRANSFER_FILE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_INCOMING = 4;
export const DEFAULT_MAX_CONCURRENT_INCOMING_PER_PEER = 2;
export const DEFAULT_MAX_TOTAL_BYTES_PER_PEER = 1024 * 1024 * 1024; // 1 GiB
export const DEFAULT_MAX_TOTAL_SESSION_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_MAX_WEB_RETAINED_BLOB_BYTES = 512 * 1024 * 1024; // 512 MiB
export const DEFAULT_ACK_TIMEOUT_MS = 30_000;
export const DEFAULT_INCOMING_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_SEND_DRAIN_TIMEOUT_MS = 15_000;

const HIGH_WATER_MARK = 512 * 1024;
const MAX_CONTROL_JSON_BYTES = 64 * 1024;
const CHUNK_MAGIC = 0x5458444d; // "MDXT" (LE)
const CHUNK_FIXED_HEADER_BYTES = 10; // 4B magic + 4B seq + 2B idLen
const TRANSFER_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

export type FileTransferStatus =
  | "queued"
  | "transferring"
  | "awaiting_ack"
  | "verified"
  | "failed";

export interface FileTransferItem {
  /** Globally unique UI ID: `${direction}:${peerId}:${transferId}` (P2-03) */
  id: string;
  transferId: string;
  direction: "send" | "receive";
  peerId: string;
  name: string;
  size: number;
  transferred: number;
  sha256: string;
  status: FileTransferStatus;
  savedPath?: string;
  downloadUrl?: string;
  error?: string;
}

interface TransferBeginWire {
  type: "transfer_begin";
  id: string;
  name: string;
  size: number;
  sha256: string;
  mime: string;
}

interface TransferEndWire {
  type: "transfer_end";
  id: string;
}

interface TransferAckWire {
  type: "transfer_ack";
  id: string;
  status: "verified" | "failed";
  sha256?: string;
  error?: string;
}

type TransferControlWire = TransferBeginWire | TransferEndWire | TransferAckWire;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function makeUiTransferId(
  direction: "send" | "receive",
  peerId: string,
  transferId: string
): string {
  return `${direction}:${peerId}:${transferId}`;
}

/**
 * P2-04: Strict runtime validation of incoming DataChannel JSON control messages.
 * Returns null on any malformed JSON, primitive/null payload, or schema mismatch.
 */
export function parseTransferControlWire(raw: string): TransferControlWire | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > MAX_CONTROL_JSON_BYTES) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return null;
  }

  const obj = parsed as Record<string, unknown>;
  const kind = obj.type;
  if (typeof kind !== "string") {
    return null;
  }

  if (kind === "transfer_begin") {
    const id = obj.id;
    const name = obj.name;
    const size = obj.size;
    const sha256 = obj.sha256;
    const mime = obj.mime;

    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    if (typeof name !== "string" || name.trim().length === 0 || name.length > 255) {
      return null;
    }
    if (
      typeof size !== "number" ||
      !Number.isInteger(size) ||
      size < 0 ||
      size > MAX_TRANSFER_FILE_BYTES
    ) {
      return null;
    }
    if (typeof sha256 !== "string" || !SHA256_HEX_RE.test(sha256)) return null;
    if (mime !== undefined && (typeof mime !== "string" || mime.length > 128)) {
      return null;
    }

    return {
      type: "transfer_begin",
      id,
      name,
      size,
      sha256: sha256.toLowerCase(),
      mime: typeof mime === "string" && mime.trim().length > 0 ? mime : "application/octet-stream",
    };
  }

  if (kind === "transfer_end") {
    const id = obj.id;
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    return { type: "transfer_end", id };
  }

  if (kind === "transfer_ack") {
    const id = obj.id;
    const status = obj.status;
    const sha256 = obj.sha256;
    const error = obj.error;
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    if (status !== "verified" && status !== "failed") return null;
    if (sha256 !== undefined && typeof sha256 !== "string") return null;
    if (error !== undefined && typeof error !== "string") return null;
    return {
      type: "transfer_ack",
      id,
      status,
      ...(sha256 !== undefined ? { sha256 } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  }

  return null;
}

export function encodeTransferChunk(
  transferId: string,
  seq: number,
  payload: ArrayBuffer
): ArrayBuffer {
  const idBytes = textEncoder.encode(transferId);
  if (idBytes.byteLength === 0 || idBytes.byteLength > 256) {
    throw new Error("Invalid transferId length for chunk header");
  }
  const out = new ArrayBuffer(
    CHUNK_FIXED_HEADER_BYTES + idBytes.byteLength + payload.byteLength
  );
  const dv = new DataView(out);
  const u8 = new Uint8Array(out);
  dv.setUint32(0, CHUNK_MAGIC, true);
  dv.setUint32(4, seq >>> 0, true);
  dv.setUint16(8, idBytes.byteLength, true);
  u8.set(idBytes, CHUNK_FIXED_HEADER_BYTES);
  u8.set(new Uint8Array(payload), CHUNK_FIXED_HEADER_BYTES + idBytes.byteLength);
  return out;
}

export function decodeTransferChunk(
  frame: ArrayBuffer
): { transferId: string; seq: number; payload: ArrayBuffer } | null {
  if (!(frame instanceof ArrayBuffer) || frame.byteLength < CHUNK_FIXED_HEADER_BYTES + 1) {
    return null;
  }
  const dv = new DataView(frame);
  if (dv.getUint32(0, true) !== CHUNK_MAGIC) {
    return null;
  }
  const seq = dv.getUint32(4, true);
  const idLen = dv.getUint16(8, true);
  const payloadOffset = CHUNK_FIXED_HEADER_BYTES + idLen;
  if (idLen === 0 || payloadOffset > frame.byteLength) {
    return null;
  }
  const transferId = textDecoder.decode(
    new Uint8Array(frame, CHUNK_FIXED_HEADER_BYTES, idLen)
  );
  if (!TRANSFER_ID_RE.test(transferId)) {
    return null;
  }
  const payload = frame.slice(payloadOffset);
  return { transferId, seq, payload };
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const hashBuf = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * P2-05: Timeout-bounded & cancellable buffer drain waiter.
 * Prevents stalled DataChannels from deadlocking a peer's send queue.
 */
function waitForBufferDrain(
  dc: RTCDataChannel,
  timeoutMs: number,
  abortSignal: AbortSignal
): Promise<void> {
  if (abortSignal.aborted) {
    return Promise.reject(new Error("Transfer cancelled"));
  }
  if (dc.readyState !== "open") {
    return Promise.reject(new Error("Transfer channel closed while sending"));
  }
  if (dc.bufferedAmount <= HIGH_WATER_MARK) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Transfer send buffer stalled (timeout)"));
    }, timeoutMs);

    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Transfer channel closed while sending"));
    };
    const onAbort = () => {
      cleanup();
      reject(new Error("Transfer cancelled"));
    };

    const cleanup = () => {
      clearTimeout(timer);
      dc.removeEventListener("bufferedamountlow", onLow);
      dc.removeEventListener("close", onClose);
      abortSignal.removeEventListener("abort", onAbort);
    };

    dc.addEventListener("bufferedamountlow", onLow);
    dc.addEventListener("close", onClose);
    abortSignal.addEventListener("abort", onAbort, { once: true });
  });
}

interface IncomingSession {
  key: string;
  uiId: string;
  id: string;
  peerId: string;
  name: string;
  size: number;
  expectedSha256: string;
  mime: string;
  receivedBytes: number;
  expectedSeq: number;
  useTauriDisk: boolean;
  chunks: ArrayBuffer[];
  writeChain: Promise<void>;
  replyChannel: RTCDataChannel | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  /** P2-02: Remains true during async SHA-256 + disk/Blob save so dispose() can cancel cleanly */
  finalizing: boolean;
  aborted: boolean;
}

interface PendingAckWaiter {
  peerId: string;
  item: FileTransferItem;
  resolve: (ack: TransferAckWire) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface RetainedWebBlob {
  uiId: string;
  url: string;
  size: number;
  item: FileTransferItem;
}

export interface FileTransferControllerOptions {
  ackTimeoutMs?: number;
  incomingIdleTimeoutMs?: number;
  sendDrainTimeoutMs?: number;
  maxFileBytes?: number;
  maxConcurrentIncoming?: number;
  maxConcurrentIncomingPerPeer?: number;
  maxTotalBytesPerPeer?: number;
  maxTotalSessionBytes?: number;
  maxWebRetainedBlobBytes?: number;
  getChannelForPeer?: (peerId: string) => RTCDataChannel | null;
}

export class FileTransferController {
  private readonly onUpdate: (item: FileTransferItem) => void;
  private readonly ackTimeoutMs: number;
  private readonly incomingIdleTimeoutMs: number;
  private readonly sendDrainTimeoutMs: number;
  private readonly maxFileBytes: number;
  private readonly maxConcurrentIncoming: number;
  private readonly maxConcurrentIncomingPerPeer: number;
  private readonly maxTotalBytesPerPeer: number;
  private readonly maxTotalSessionBytes: number;
  private readonly maxWebRetainedBlobBytes: number;
  private readonly getChannelForPeer?: (peerId: string) => RTCDataChannel | null;

  private incomingByKey = new Map<string, IncomingSession>();
  private sendQueuesByPeer = new Map<string, Promise<void>>();
  private sendAbortsByPeer = new Map<string, AbortController>();
  private pendingAcks = new Map<string, PendingAckWaiter>();

  // P1-03: Cumulative byte accounting across active & completed incoming transfers
  private receivedBytesByPeer = new Map<string, number>();
  private totalReceivedSessionBytes = 0;

  // P1-03: Bounded LRU retention of Web downloadable Blob ObjectURLs
  private retainedWebBlobs: RetainedWebBlob[] = [];
  private retainedWebBlobBytes = 0;
  private disposed = false;

  constructor(
    onUpdate: (item: FileTransferItem) => void,
    options: FileTransferControllerOptions = {}
  ) {
    this.onUpdate = onUpdate;
    this.ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.incomingIdleTimeoutMs =
      options.incomingIdleTimeoutMs ?? DEFAULT_INCOMING_IDLE_TIMEOUT_MS;
    this.sendDrainTimeoutMs =
      options.sendDrainTimeoutMs ?? DEFAULT_SEND_DRAIN_TIMEOUT_MS;
    this.maxFileBytes = options.maxFileBytes ?? MAX_TRANSFER_FILE_BYTES;
    this.maxConcurrentIncoming =
      options.maxConcurrentIncoming ?? DEFAULT_MAX_CONCURRENT_INCOMING;
    this.maxConcurrentIncomingPerPeer =
      options.maxConcurrentIncomingPerPeer ?? DEFAULT_MAX_CONCURRENT_INCOMING_PER_PEER;
    this.maxTotalBytesPerPeer =
      options.maxTotalBytesPerPeer ?? DEFAULT_MAX_TOTAL_BYTES_PER_PEER;
    this.maxTotalSessionBytes =
      options.maxTotalSessionBytes ?? DEFAULT_MAX_TOTAL_SESSION_BYTES;
    this.maxWebRetainedBlobBytes =
      options.maxWebRetainedBlobBytes ?? DEFAULT_MAX_WEB_RETAINED_BLOB_BYTES;
    this.getChannelForPeer = options.getChannelForPeer;
  }

  public get activeIncomingCount(): number {
    return this.incomingByKey.size;
  }

  public get retainedBlobTotalBytes(): number {
    return this.retainedWebBlobBytes;
  }

  public async sendFileToPeers(
    file: File,
    channelsByPeer: Map<string, RTCDataChannel>
  ): Promise<void> {
    if (this.disposed) {
      throw new Error("FileTransferController is disposed");
    }
    if (file.size > this.maxFileBytes) {
      throw new Error(`File size exceeds ${Math.round(this.maxFileBytes / (1024 * 1024))} MiB limit`);
    }

    const rawBuffer = await file.arrayBuffer();
    const digest = await sha256Hex(rawBuffer);
    const transferId = `ft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const tasks: Promise<void>[] = [];
    for (const [peerId, dc] of channelsByPeer.entries()) {
      if (dc.readyState !== "open") continue;

      const uiId = makeUiTransferId("send", peerId, transferId);
      const item: FileTransferItem = {
        id: uiId,
        transferId,
        direction: "send",
        peerId,
        name: file.name,
        size: file.size,
        transferred: 0,
        sha256: digest,
        status: "queued",
      };
      this.onUpdate({ ...item });

      const prevQueue = this.sendQueuesByPeer.get(peerId) ?? Promise.resolve();
      const nextTask = prevQueue
        .catch(() => {})
        .then(() =>
          this.sendToSinglePeer(peerId, dc, transferId, file, rawBuffer, digest, item)
        );
      this.sendQueuesByPeer.set(peerId, nextTask);
      tasks.push(nextTask);
    }

    await Promise.all(tasks);
  }

  private getPeerSendAbort(peerId: string): AbortController {
    let ctrl = this.sendAbortsByPeer.get(peerId);
    if (!ctrl || ctrl.signal.aborted) {
      ctrl = new AbortController();
      this.sendAbortsByPeer.set(peerId, ctrl);
    }
    return ctrl;
  }

  private async sendToSinglePeer(
    peerId: string,
    dc: RTCDataChannel,
    transferId: string,
    file: File,
    rawBuffer: ArrayBuffer,
    sha256: string,
    item: FileTransferItem
  ): Promise<void> {
    if (this.disposed || dc.readyState !== "open") {
      item.status = "failed";
      item.error = "Transfer channel is closed";
      this.onUpdate({ ...item });
      return;
    }

    const abortCtrl = this.getPeerSendAbort(peerId);
    item.status = "transferring";
    this.onUpdate({ ...item });

    const ackKey = `${peerId}:${transferId}`;
    try {
      const begin: TransferBeginWire = {
        type: "transfer_begin",
        id: transferId,
        name: file.name,
        size: file.size,
        sha256,
        mime: file.type || "application/octet-stream",
      };
      dc.send(JSON.stringify(begin));

      let seq = 0;
      for (let offset = 0; offset < rawBuffer.byteLength; offset += TRANSFER_CHUNK_BYTES) {
        if (this.disposed || abortCtrl.signal.aborted || dc.readyState !== "open") {
          throw new Error("Transfer channel closed during send");
        }
        await waitForBufferDrain(dc, this.sendDrainTimeoutMs, abortCtrl.signal);
        const end = Math.min(offset + TRANSFER_CHUNK_BYTES, rawBuffer.byteLength);
        const frame = encodeTransferChunk(
          transferId,
          seq,
          rawBuffer.slice(offset, end)
        );
        dc.send(frame);
        seq += 1;
        item.transferred = end;
        this.onUpdate({ ...item });
      }

      await waitForBufferDrain(dc, this.sendDrainTimeoutMs, abortCtrl.signal);
      const ackPromise = this.registerAckWaiter(ackKey, peerId, item);

      const finish: TransferEndWire = { type: "transfer_end", id: transferId };
      dc.send(JSON.stringify(finish));

      item.status = "awaiting_ack";
      this.onUpdate({ ...item });

      const ack = await ackPromise;
      // P2-01: Require verified status AND exact SHA-256 match with the sent file digest
      if (
        ack.status === "verified" &&
        typeof ack.sha256 === "string" &&
        ack.sha256.toLowerCase() === sha256.toLowerCase()
      ) {
        item.status = "verified";
      } else if (ack.status === "verified") {
        item.status = "failed";
        item.error = "Receiver ACK SHA-256 mismatch";
      } else {
        item.status = "failed";
        item.error = ack.error || "Receiver verification failed";
      }
      this.onUpdate({ ...item });
    } catch (err) {
      this.clearAckWaiter(ackKey);
      item.status = "failed";
      item.error = err instanceof Error ? err.message : String(err);
      this.onUpdate({ ...item });
    }
  }

  private registerAckWaiter(
    ackKey: string,
    peerId: string,
    item: FileTransferItem
  ): Promise<TransferAckWire> {
    return new Promise<TransferAckWire>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAcks.delete(ackKey);
        reject(new Error("Receiver verification ACK timed out"));
      }, this.ackTimeoutMs);
      this.pendingAcks.set(ackKey, { peerId, item, resolve, reject, timer });
    });
  }

  private clearAckWaiter(ackKey: string): void {
    const waiter = this.pendingAcks.get(ackKey);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.pendingAcks.delete(ackKey);
  }

  /**
   * Releases a Web Blob ObjectURL explicitly (e.g. after user downloads or dismisses it).
   */
  public releaseDownloadUrl(uiId: string): void {
    const idx = this.retainedWebBlobs.findIndex((b) => b.uiId === uiId);
    if (idx < 0) return;
    const [entry] = this.retainedWebBlobs.splice(idx, 1);
    this.retainedWebBlobBytes = Math.max(0, this.retainedWebBlobBytes - entry.size);
    try {
      URL.revokeObjectURL(entry.url);
    } catch {
      // ignore
    }
    this.onUpdate({ ...entry.item, downloadUrl: undefined });
  }

  private trackRetainedWebBlob(item: FileTransferItem, url: string, size: number): void {
    this.retainedWebBlobs.push({ uiId: item.id, url, size, item: { ...item, downloadUrl: url } });
    this.retainedWebBlobBytes += size;

    // Evict oldest retained ObjectURLs if Web browser memory budget is exceeded
    while (
      this.retainedWebBlobs.length > 1 &&
      this.retainedWebBlobBytes > this.maxWebRetainedBlobBytes
    ) {
      const oldest = this.retainedWebBlobs.shift();
      if (!oldest) break;
      this.retainedWebBlobBytes = Math.max(0, this.retainedWebBlobBytes - oldest.size);
      try {
        URL.revokeObjectURL(oldest.url);
      } catch {
        // ignore
      }
      this.onUpdate({ ...oldest.item, downloadUrl: undefined });
    }
  }

  public handleIncoming(
    peerId: string,
    data: string | ArrayBuffer,
    replyChannel?: RTCDataChannel | null
  ): void {
    if (this.disposed) return;

    const dc = replyChannel ?? this.getChannelForPeer?.(peerId) ?? null;

    if (typeof data === "string") {
      // P2-04: Strict runtime validation (never throws on null/primitive/malformed JSON)
      const parsed = parseTransferControlWire(data);
      if (!parsed) return;

      if (parsed.type === "transfer_begin") {
        this.startIncoming(peerId, parsed, dc);
      } else if (parsed.type === "transfer_end") {
        this.finishIncoming(peerId, parsed.id, dc);
      } else if (parsed.type === "transfer_ack") {
        this.handleIncomingAck(peerId, parsed);
      }
      return;
    }

    if (!(data instanceof ArrayBuffer)) {
      return;
    }

    const decoded = decodeTransferChunk(data);
    if (!decoded) return;

    const key = `${peerId}:${decoded.transferId}`;
    const session = this.incomingByKey.get(key);
    if (!session || session.aborted || session.finalizing) return;

    this.resetIncomingIdleTimer(session);

    if (decoded.seq !== session.expectedSeq) {
      this.abortSession(
        session,
        `Out-of-order chunk seq=${decoded.seq} (expected ${session.expectedSeq})`,
        dc
      );
      return;
    }
    session.expectedSeq += 1;

    session.receivedBytes += decoded.payload.byteLength;
    if (
      session.receivedBytes > session.size ||
      session.receivedBytes > this.maxFileBytes
    ) {
      this.abortSession(session, "Size limit exceeded", dc);
      return;
    }

    if (session.useTauriDisk) {
      const chunkBuf = decoded.payload;
      session.writeChain = session.writeChain.then(async () => {
        if (session.aborted || this.disposed) return;
        await invoke("transfer_receive_chunk", chunkBuf, {
          headers: { "x-transfer-id": session.key },
        });
      });
    } else {
      session.chunks.push(decoded.payload);
    }

    this.onUpdate({
      id: session.uiId,
      transferId: session.id,
      direction: "receive",
      peerId,
      name: session.name,
      size: session.size,
      transferred: session.receivedBytes,
      sha256: session.expectedSha256,
      status: "transferring",
    });
  }

  private handleIncomingAck(peerId: string, ack: TransferAckWire): void {
    const ackKey = `${peerId}:${ack.id}`;
    const waiter = this.pendingAcks.get(ackKey);
    if (!waiter || waiter.peerId !== peerId) return;
    clearTimeout(waiter.timer);
    this.pendingAcks.delete(ackKey);
    waiter.resolve(ack);
  }

  private sendAck(
    dc: RTCDataChannel | null,
    transferId: string,
    status: "verified" | "failed",
    extra?: { sha256?: string; error?: string }
  ): void {
    if (!dc || dc.readyState !== "open") return;
    const msg: TransferAckWire = {
      type: "transfer_ack",
      id: transferId,
      status,
      ...(extra?.sha256 ? { sha256: extra.sha256 } : {}),
      ...(extra?.error ? { error: extra.error } : {}),
    };
    try {
      dc.send(JSON.stringify(msg));
    } catch {
      // ignore if channel closed simultaneously
    }
  }

  private resetIncomingIdleTimer(session: IncomingSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
    if (session.aborted || session.finalizing || this.disposed) return;

    session.idleTimer = setTimeout(() => {
      session.idleTimer = null;
      if (!session.aborted && !session.finalizing && !this.disposed) {
        this.abortSession(session, "Incoming transfer timed out (no data)", null);
      }
    }, this.incomingIdleTimeoutMs);
  }

  private clearIncomingIdleTimer(session: IncomingSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  }

  private startIncoming(
    peerId: string,
    begin: TransferBeginWire,
    replyChannel: RTCDataChannel | null
  ): void {
    const uiId = makeUiTransferId("receive", peerId, begin.id);
    const rejectBegin = (reason: string) => {
      this.sendAck(replyChannel, begin.id, "failed", { error: reason });
      this.onUpdate({
        id: uiId,
        transferId: begin.id,
        direction: "receive",
        peerId,
        name: begin.name,
        size: begin.size,
        transferred: 0,
        sha256: begin.sha256,
        status: "failed",
        error: reason,
      });
    };

    if (begin.size > this.maxFileBytes) {
      rejectBegin("File exceeds maximum per-file size limit");
      return;
    }

    const key = `${peerId}:${begin.id}`;
    if (this.incomingByKey.has(key)) {
      this.sendAck(replyChannel, begin.id, "failed", {
        error: "Duplicate active transfer ID",
      });
      return;
    }

    // P1-03: Enforce concurrent session limits (total & per-peer)
    if (this.incomingByKey.size >= this.maxConcurrentIncoming) {
      rejectBegin("Too many concurrent incoming file transfers");
      return;
    }
    let peerActive = 0;
    let peerInFlightBytes = 0;
    let totalInFlightBytes = 0;
    for (const active of this.incomingByKey.values()) {
      totalInFlightBytes += active.size;
      if (active.peerId === peerId) {
        peerActive += 1;
        peerInFlightBytes += active.size;
      }
    }
    if (peerActive >= this.maxConcurrentIncomingPerPeer) {
      rejectBegin("Too many concurrent incoming transfers from this peer");
      return;
    }

    // P1-03: Enforce cumulative byte quotas (per-peer & whole session)
    const peerCommitted = this.receivedBytesByPeer.get(peerId) ?? 0;
    if (peerCommitted + peerInFlightBytes + begin.size > this.maxTotalBytesPerPeer) {
      rejectBegin("Per-peer total received file quota exceeded");
      return;
    }
    if (
      this.totalReceivedSessionBytes + totalInFlightBytes + begin.size >
      this.maxTotalSessionBytes
    ) {
      rejectBegin("Session total received file quota exceeded");
      return;
    }

    const useTauriDisk = isTauriRuntime();
    const session: IncomingSession = {
      key,
      uiId,
      id: begin.id,
      peerId,
      name: begin.name,
      size: begin.size,
      expectedSha256: begin.sha256.toLowerCase(),
      mime: begin.mime,
      receivedBytes: 0,
      expectedSeq: 0,
      useTauriDisk,
      chunks: [],
      writeChain: Promise.resolve(),
      replyChannel,
      idleTimer: null,
      finalizing: false,
      aborted: false,
    };

    if (useTauriDisk) {
      session.writeChain = invoke("transfer_receive_begin", {
        req: {
          transfer_id: session.key,
          file_name: begin.name,
          expected_size: begin.size,
          expected_sha256: begin.sha256,
        },
      }).then(() => {});
    }

    this.incomingByKey.set(key, session);
    this.resetIncomingIdleTimer(session);

    this.onUpdate({
      id: session.uiId,
      transferId: session.id,
      direction: "receive",
      peerId,
      name: session.name,
      size: session.size,
      transferred: 0,
      sha256: session.expectedSha256,
      status: "transferring",
    });
  }

  private finishIncoming(
    peerId: string,
    transferId: string,
    replyChannel: RTCDataChannel | null
  ): void {
    const key = `${peerId}:${transferId}`;
    const session = this.incomingByKey.get(key);
    if (!session || session.aborted || session.finalizing) return;

    // P2-02: Keep session registered under `finalizing = true` until async verification completes!
    session.finalizing = true;
    this.clearIncomingIdleTimer(session);

    const dc =
      replyChannel ?? session.replyChannel ?? this.getChannelForPeer?.(peerId) ?? null;

    void session.writeChain
      .then(async () => {
        if (session.aborted || this.disposed) return;

        if (session.useTauriDisk) {
          const res = await invoke<{
            saved_path: string;
            bytes_written: number;
            sha256: string;
          }>("transfer_receive_finish", { transferId: session.key });

          if (session.aborted || this.disposed) return;

          this.recordCompletedBytes(peerId, res.bytes_written);
          this.sendAck(dc, session.id, "verified", { sha256: res.sha256 });
          this.onUpdate({
            id: session.uiId,
            transferId: session.id,
            direction: "receive",
            peerId,
            name: session.name,
            size: session.size,
            transferred: res.bytes_written,
            sha256: res.sha256,
            status: "verified",
            savedPath: res.saved_path,
          });
          return;
        }

        const blob = new Blob(session.chunks, { type: session.mime });
        session.chunks = [];
        const actualSha = await sha256Hex(await blob.arrayBuffer());

        // Re-check cancellation right after async hashing BEFORE creating any ObjectURL
        if (session.aborted || this.disposed) return;

        if (blob.size !== session.size || actualSha !== session.expectedSha256) {
          throw new Error("SHA-256 verification failed");
        }

        const downloadUrl = URL.createObjectURL(blob);
        this.recordCompletedBytes(peerId, blob.size);

        const verifiedItem: FileTransferItem = {
          id: session.uiId,
          transferId: session.id,
          direction: "receive",
          peerId,
          name: session.name,
          size: session.size,
          transferred: blob.size,
          sha256: actualSha,
          status: "verified",
          downloadUrl,
        };
        this.trackRetainedWebBlob(verifiedItem, downloadUrl, blob.size);
        this.sendAck(dc, session.id, "verified", { sha256: actualSha });
        this.onUpdate(verifiedItem);
      })
      .catch((err) => {
        if (session.aborted || this.disposed) return;
        const msg = err instanceof Error ? err.message : String(err);
        if (session.useTauriDisk) {
          void invoke("transfer_receive_abort", { transferId: session.key }).catch(() => {});
        }
        session.chunks = [];
        this.sendAck(dc, session.id, "failed", { error: msg });
        this.onUpdate({
          id: session.uiId,
          transferId: session.id,
          direction: "receive",
          peerId,
          name: session.name,
          size: session.size,
          transferred: session.receivedBytes,
          sha256: session.expectedSha256,
          status: "failed",
          error: msg,
        });
      })
      .finally(() => {
        if (this.incomingByKey.get(key) === session) {
          this.incomingByKey.delete(key);
        }
      });
  }

  private recordCompletedBytes(peerId: string, bytes: number): void {
    const prev = this.receivedBytesByPeer.get(peerId) ?? 0;
    this.receivedBytesByPeer.set(peerId, prev + bytes);
    this.totalReceivedSessionBytes += bytes;
  }

  private abortSession(
    session: IncomingSession,
    reason: string,
    replyChannel?: RTCDataChannel | null
  ): void {
    if (session.aborted) return;
    session.aborted = true;
    this.clearIncomingIdleTimer(session);
    if (this.incomingByKey.get(session.key) === session) {
      this.incomingByKey.delete(session.key);
    }
    session.chunks = [];

    if (session.useTauriDisk) {
      void invoke("transfer_receive_abort", { transferId: session.key }).catch(() => {});
    }
    const dc =
      replyChannel ?? session.replyChannel ?? this.getChannelForPeer?.(session.peerId) ?? null;
    this.sendAck(dc, session.id, "failed", { error: reason });

    if (!this.disposed) {
      this.onUpdate({
        id: session.uiId,
        transferId: session.id,
        direction: "receive",
        peerId: session.peerId,
        name: session.name,
        size: session.size,
        transferred: session.receivedBytes,
        sha256: session.expectedSha256,
        status: "failed",
        error: reason,
      });
    }
  }

  public handlePeerDisconnected(peerId: string, reason = "Peer disconnected"): void {
    // Cancel any in-progress send buffer waits for this peer (P2-05)
    const sendAbort = this.sendAbortsByPeer.get(peerId);
    if (sendAbort) {
      sendAbort.abort();
      this.sendAbortsByPeer.delete(peerId);
    }

    // Abort all active AND finalizing incoming sessions from this peer (P2-02)
    for (const session of Array.from(this.incomingByKey.values())) {
      if (session.peerId === peerId) {
        this.abortSession(session, reason, null);
      }
    }

    for (const [ackKey, waiter] of Array.from(this.pendingAcks.entries())) {
      if (waiter.peerId === peerId) {
        clearTimeout(waiter.timer);
        this.pendingAcks.delete(ackKey);
        waiter.reject(new Error(reason));
      }
    }

    this.sendQueuesByPeer.delete(peerId);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    for (const ctrl of this.sendAbortsByPeer.values()) {
      ctrl.abort();
    }
    this.sendAbortsByPeer.clear();

    for (const session of Array.from(this.incomingByKey.values())) {
      this.abortSession(session, "Session ended", null);
    }
    this.incomingByKey.clear();

    for (const [ackKey, waiter] of Array.from(this.pendingAcks.entries())) {
      clearTimeout(waiter.timer);
      this.pendingAcks.delete(ackKey);
      waiter.reject(new Error("Session ended"));
    }

    this.sendQueuesByPeer.clear();

    for (const entry of this.retainedWebBlobs) {
      try {
        URL.revokeObjectURL(entry.url);
      } catch {
        // ignore
      }
    }
    this.retainedWebBlobs = [];
    this.retainedWebBlobBytes = 0;
  }
}
