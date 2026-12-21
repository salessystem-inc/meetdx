import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../media/platformMedia";
import { computeFileSha256Streaming } from "./sha256";

export const TRANSFER_CHUNK_BYTES = 32 * 1024;
export const MAX_TRANSFER_FILE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_INCOMING = 4;
export const DEFAULT_MAX_CONCURRENT_INCOMING_PER_PEER = 2;
export const DEFAULT_MAX_TOTAL_BYTES_PER_PEER = 1024 * 1024 * 1024; // 1 GiB
export const DEFAULT_MAX_TOTAL_SESSION_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
// P2-05: Outbound declared volume cap >= 512 MiB (streaming file.slice() keeps actual RAM <= ~2 MiB)
export const DEFAULT_MAX_OUTBOUND_QUEUE_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const DEFAULT_MAX_OUTBOUND_QUEUE_ITEMS = 20;
// P2-03: Strict file count caps to prevent 0-byte / small-file ObjectURL & UI history floods
export const DEFAULT_MAX_RETAINED_WEB_FILES = 20;
export const DEFAULT_MAX_TOTAL_INCOMING_FILES_PER_PEER = 50;
export const DEFAULT_MAX_TOTAL_INCOMING_FILES_SESSION = 100;
export const DEFAULT_MAX_CHUNKS_PER_FILE =
  Math.ceil(MAX_TRANSFER_FILE_BYTES / TRANSFER_CHUNK_BYTES) + 16;
export const DEFAULT_MAX_HISTORY_ITEMS = 50;
export const DEFAULT_ACCEPT_TIMEOUT_MS = 15_000;
export const DEFAULT_ACK_TIMEOUT_MS = 30_000;
export const DEFAULT_INCOMING_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_SEND_DRAIN_TIMEOUT_MS = 15_000;

const HIGH_WATER_MARK = 512 * 1024;
const MAX_CONTROL_JSON_BYTES = 64 * 1024;
const MAX_SINGLE_CHUNK_PAYLOAD_BYTES = TRANSFER_CHUNK_BYTES * 2;
const CHUNK_MAGIC = 0x5458444d; // "MDXT" (LE)
const CHUNK_FIXED_HEADER_BYTES = 10; // 4B magic + 4B seq + 2B idLen
const TRANSFER_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const SHA256_HEX_RE = /^[0-9a-fA-F]{64}$/;

export type FileTransferStatus =
  | "queued"
  | "transferring"
  | "awaiting_ack"
  | "verified"
  | "download_started"
  | "saved"
  | "released"
  | "failed";

export interface FileTransferItem {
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

interface TransferAcceptWire {
  type: "transfer_accept";
  id: string;
  accepted: boolean;
  error?: string;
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

type TransferControlWire =
  | TransferBeginWire
  | TransferAcceptWire
  | TransferEndWire
  | TransferAckWire;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export function computeDefaultWebMemoryCapBytes(): number {
  const nav =
    typeof navigator !== "undefined"
      ? (navigator as Navigator & { deviceMemory?: number })
      : undefined;
  const gb = typeof nav?.deviceMemory === "number" ? nav.deviceMemory : 8;
  if (gb <= 2) return 128 * 1024 * 1024;
  if (gb <= 4) return 256 * 1024 * 1024;
  return 512 * 1024 * 1024;
}

export function makeUiTransferId(
  direction: "send" | "receive",
  peerId: string,
  transferId: string
): string {
  return `${direction}:${peerId}:${transferId}`;
}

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
    const { id, name, size, sha256, mime } = obj;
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
      mime:
        typeof mime === "string" && mime.trim().length > 0
          ? mime
          : "application/octet-stream",
    };
  }

  if (kind === "transfer_accept") {
    const { id, accepted, error } = obj;
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    if (typeof accepted !== "boolean") return null;
    if (error !== undefined && typeof error !== "string") return null;
    return {
      type: "transfer_accept",
      id,
      accepted,
      ...(error !== undefined ? { error } : {}),
    };
  }

  if (kind === "transfer_end") {
    const { id } = obj;
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    return { type: "transfer_end", id };
  }

  if (kind === "transfer_ack") {
    const { id, status, sha256, error } = obj;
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
  chunkCount: number;
  useTauriDisk: boolean;
  chunks: ArrayBuffer[];
  writeChain: Promise<void>;
  replyChannel: RTCDataChannel | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  finalizing: boolean;
  aborted: boolean;
}

interface PendingAcceptWaiter {
  peerId: string;
  resolve: (msg: TransferAcceptWire) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingAckWaiter {
  peerId: string;
  item: FileTransferItem;
  resolve: (ack: TransferAckWire) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ActiveOutboundControl {
  peerId: string;
  abortController: AbortController;
  remoteFailureError: string | null;
}

interface RetainedWebBlob {
  uiId: string;
  url: string;
  size: number;
  downloadStarted: boolean;
  item: FileTransferItem;
}

export interface FileTransferControllerOptions {
  acceptTimeoutMs?: number;
  ackTimeoutMs?: number;
  incomingIdleTimeoutMs?: number;
  sendDrainTimeoutMs?: number;
  maxFileBytes?: number;
  maxChunksPerFile?: number;
  maxConcurrentIncoming?: number;
  maxConcurrentIncomingPerPeer?: number;
  maxTotalBytesPerPeer?: number;
  maxTotalSessionBytes?: number;
  maxWebRetainedBlobBytes?: number;
  maxRetainedWebFiles?: number;
  maxTotalIncomingFilesPerPeer?: number;
  maxTotalIncomingFilesSession?: number;
  maxOutboundQueueBytes?: number;
  maxOutboundQueueItems?: number;
  getChannelForPeer?: (peerId: string) => RTCDataChannel | null;
}

export class FileTransferController {
  private readonly onUpdate: (item: FileTransferItem) => void;
  private readonly acceptTimeoutMs: number;
  private readonly ackTimeoutMs: number;
  private readonly incomingIdleTimeoutMs: number;
  private readonly sendDrainTimeoutMs: number;
  private readonly maxFileBytes: number;
  private readonly maxChunksPerFile: number;
  private readonly maxConcurrentIncoming: number;
  private readonly maxConcurrentIncomingPerPeer: number;
  private readonly maxTotalBytesPerPeer: number;
  private readonly maxTotalSessionBytes: number;
  private readonly maxWebRetainedBlobBytes: number;
  private readonly maxRetainedWebFiles: number;
  private readonly maxTotalIncomingFilesPerPeer: number;
  private readonly maxTotalIncomingFilesSession: number;
  private readonly maxOutboundQueueBytes: number;
  private readonly maxOutboundQueueItems: number;
  private readonly getChannelForPeer?: (peerId: string) => RTCDataChannel | null;

  private incomingByKey = new Map<string, IncomingSession>();
  // P2-02: Tracks every (peerId:transferId) already seen/completed in this session to prevent reuse & URL leaks
  private seenIncomingKeys = new Set<string>();
  private sendQueuesByPeer = new Map<string, Promise<void>>();
  private sendAbortsByPeer = new Map<string, AbortController>();
  private activeOutboundByKey = new Map<string, ActiveOutboundControl>();
  private pendingAccepts = new Map<string, PendingAcceptWaiter>();
  private pendingAcks = new Map<string, PendingAckWaiter>();

  private receivedBytesByPeer = new Map<string, number>();
  private receivedFilesByPeer = new Map<string, number>();
  private totalReceivedSessionBytes = 0;
  private totalReceivedSessionFiles = 0;
  private queuedOutboundBytes = 0;
  private queuedOutboundItems = 0;

  private retainedWebBlobs = new Map<string, RetainedWebBlob>();
  private retainedWebBlobBytes = 0;
  private disposed = false;

  constructor(
    onUpdate: (item: FileTransferItem) => void,
    options: FileTransferControllerOptions = {}
  ) {
    this.onUpdate = onUpdate;
    this.acceptTimeoutMs = options.acceptTimeoutMs ?? DEFAULT_ACCEPT_TIMEOUT_MS;
    this.ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.incomingIdleTimeoutMs =
      options.incomingIdleTimeoutMs ?? DEFAULT_INCOMING_IDLE_TIMEOUT_MS;
    this.sendDrainTimeoutMs =
      options.sendDrainTimeoutMs ?? DEFAULT_SEND_DRAIN_TIMEOUT_MS;
    this.maxFileBytes = options.maxFileBytes ?? MAX_TRANSFER_FILE_BYTES;
    this.maxChunksPerFile = options.maxChunksPerFile ?? DEFAULT_MAX_CHUNKS_PER_FILE;
    this.maxConcurrentIncoming =
      options.maxConcurrentIncoming ?? DEFAULT_MAX_CONCURRENT_INCOMING;
    this.maxConcurrentIncomingPerPeer =
      options.maxConcurrentIncomingPerPeer ?? DEFAULT_MAX_CONCURRENT_INCOMING_PER_PEER;
    this.maxTotalBytesPerPeer =
      options.maxTotalBytesPerPeer ?? DEFAULT_MAX_TOTAL_BYTES_PER_PEER;
    this.maxTotalSessionBytes =
      options.maxTotalSessionBytes ?? DEFAULT_MAX_TOTAL_SESSION_BYTES;
    this.maxWebRetainedBlobBytes =
      options.maxWebRetainedBlobBytes ?? computeDefaultWebMemoryCapBytes();
    this.maxRetainedWebFiles =
      options.maxRetainedWebFiles ?? DEFAULT_MAX_RETAINED_WEB_FILES;
    this.maxTotalIncomingFilesPerPeer =
      options.maxTotalIncomingFilesPerPeer ?? DEFAULT_MAX_TOTAL_INCOMING_FILES_PER_PEER;
    this.maxTotalIncomingFilesSession =
      options.maxTotalIncomingFilesSession ?? DEFAULT_MAX_TOTAL_INCOMING_FILES_SESSION;
    this.maxOutboundQueueBytes =
      options.maxOutboundQueueBytes ?? DEFAULT_MAX_OUTBOUND_QUEUE_BYTES;
    this.maxOutboundQueueItems =
      options.maxOutboundQueueItems ?? DEFAULT_MAX_OUTBOUND_QUEUE_ITEMS;
    this.getChannelForPeer = options.getChannelForPeer;
  }

  public get activeIncomingCount(): number {
    return this.incomingByKey.size;
  }

  public get retainedBlobTotalBytes(): number {
    return this.retainedWebBlobBytes;
  }

  public get retainedBlobCount(): number {
    return this.retainedWebBlobs.size;
  }

  public get outboundQueuedTotalBytes(): number {
    return this.queuedOutboundBytes;
  }

  /**
   * P2-05: Streams file hashing & chunk transmission via `file.slice()` so files up to 512 MiB
   * are sent using only ~1 MiB peak RAM instead of loading the entire file into memory.
   */
  public async sendFileToPeers(
    file: File,
    channelsByPeer: Map<string, RTCDataChannel>
  ): Promise<void> {
    if (this.disposed) {
      throw new Error("FileTransferController is disposed");
    }
    if (file.size > this.maxFileBytes) {
      throw new Error(
        `File size exceeds ${Math.round(this.maxFileBytes / (1024 * 1024))} MiB limit`
      );
    }

    const openPeers = Array.from(channelsByPeer.entries()).filter(
      ([, dc]) => dc.readyState === "open"
    );
    if (openPeers.length === 0) return;

    if (this.queuedOutboundItems + openPeers.length > this.maxOutboundQueueItems) {
      throw new Error(
        "Outbound file transfer queue count limit reached; wait for current transfers to complete"
      );
    }
    if (this.queuedOutboundBytes + file.size > this.maxOutboundQueueBytes) {
      throw new Error(
        "Outbound file transfer queue volume limit reached; wait for current transfers to complete"
      );
    }

    this.queuedOutboundBytes += file.size;
    this.queuedOutboundItems += openPeers.length;

    try {
      const digest = await computeFileSha256Streaming(file);
      const fallbackBuffer =
        typeof file.slice === "function" ? null : await file.arrayBuffer();
      const transferId = `ft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

      const tasks: Promise<void>[] = [];
      for (const [peerId, dc] of openPeers) {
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
            this.sendToSinglePeer(
              peerId,
              dc,
              transferId,
              file,
              fallbackBuffer,
              digest,
              item
            )
          );
        this.sendQueuesByPeer.set(peerId, nextTask);
        tasks.push(nextTask);
      }

      await Promise.all(tasks);
    } finally {
      this.queuedOutboundBytes = Math.max(0, this.queuedOutboundBytes - file.size);
      this.queuedOutboundItems = Math.max(0, this.queuedOutboundItems - openPeers.length);
    }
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
    fallbackBuffer: ArrayBuffer | null,
    sha256: string,
    item: FileTransferItem
  ): Promise<void> {
    if (this.disposed || dc.readyState !== "open") {
      item.status = "failed";
      item.error = "Transfer channel is closed";
      this.onUpdate({ ...item });
      return;
    }

    const peerAbort = this.getPeerSendAbort(peerId);
    const txAbort = new AbortController();
    const onPeerAbort = () => txAbort.abort();
    peerAbort.signal.addEventListener("abort", onPeerAbort, { once: true });

    const key = `${peerId}:${transferId}`;
    const outboundCtrl: ActiveOutboundControl = {
      peerId,
      abortController: txAbort,
      remoteFailureError: null,
    };
    this.activeOutboundByKey.set(key, outboundCtrl);

    item.status = "transferring";
    this.onUpdate({ ...item });

    try {
      const acceptPromise = this.registerAcceptWaiter(key, peerId);

      const begin: TransferBeginWire = {
        type: "transfer_begin",
        id: transferId,
        name: file.name,
        size: file.size,
        sha256,
        mime: file.type || "application/octet-stream",
      };
      dc.send(JSON.stringify(begin));

      const acceptRes = await acceptPromise;
      if (!acceptRes.accepted) {
        throw new Error(acceptRes.error || "Receiver rejected file transfer");
      }

      let seq = 0;
      const totalSize = file.size;
      for (let offset = 0; offset < totalSize; offset += TRANSFER_CHUNK_BYTES) {
        if (outboundCtrl.remoteFailureError) {
          throw new Error(outboundCtrl.remoteFailureError);
        }
        if (this.disposed || txAbort.signal.aborted || dc.readyState !== "open") {
          throw new Error("Transfer channel closed during send");
        }
        await waitForBufferDrain(dc, this.sendDrainTimeoutMs, txAbort.signal);
        if (outboundCtrl.remoteFailureError) {
          throw new Error(outboundCtrl.remoteFailureError);
        }

        const end = Math.min(offset + TRANSFER_CHUNK_BYTES, totalSize);
        const sliceBuf =
          fallbackBuffer !== null
            ? fallbackBuffer.slice(offset, end)
            : await file.slice(offset, end).arrayBuffer();

        if (outboundCtrl.remoteFailureError) {
          throw new Error(outboundCtrl.remoteFailureError);
        }
        if (this.disposed || txAbort.signal.aborted || dc.readyState !== "open") {
          throw new Error("Transfer channel closed during send");
        }

        const frame = encodeTransferChunk(transferId, seq, sliceBuf);
        dc.send(frame);
        seq += 1;
        item.transferred = end;
        this.onUpdate({ ...item });
      }

      if (outboundCtrl.remoteFailureError) {
        throw new Error(outboundCtrl.remoteFailureError);
      }

      await waitForBufferDrain(dc, this.sendDrainTimeoutMs, txAbort.signal);
      const ackPromise = this.registerAckWaiter(key, peerId, item);

      const finish: TransferEndWire = { type: "transfer_end", id: transferId };
      dc.send(JSON.stringify(finish));

      item.status = "awaiting_ack";
      this.onUpdate({ ...item });

      const ack = await ackPromise;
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
      this.clearAcceptWaiter(key);
      this.clearAckWaiter(key);
      item.status = "failed";
      item.error =
        outboundCtrl.remoteFailureError ||
        (err instanceof Error ? err.message : String(err));
      this.onUpdate({ ...item });
    } finally {
      peerAbort.signal.removeEventListener("abort", onPeerAbort);
      this.activeOutboundByKey.delete(key);
    }
  }

  private registerAcceptWaiter(key: string, peerId: string): Promise<TransferAcceptWire> {
    return new Promise<TransferAcceptWire>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingAccepts.delete(key);
        reject(new Error("Receiver accept handshake timed out"));
      }, this.acceptTimeoutMs);
      this.pendingAccepts.set(key, { peerId, resolve, reject, timer });
    });
  }

  private clearAcceptWaiter(key: string): void {
    const waiter = this.pendingAccepts.get(key);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    this.pendingAccepts.delete(key);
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
   * P2-04: On Web browsers, clicking a download link only guarantees the download started
   * (user might cancel the Save dialog), so mark as `"download_started"`, not `"saved"`.
   */
  public markDownloadStarted(uiId: string): void {
    const entry = this.retainedWebBlobs.get(uiId);
    if (!entry) return;
    entry.downloadStarted = true;
    entry.item = { ...entry.item, status: "download_started" };
    this.onUpdate({ ...entry.item });
  }

  public isDownloadStarted(uiId: string): boolean {
    return this.retainedWebBlobs.get(uiId)?.downloadStarted ?? false;
  }

  public releaseDownloadUrl(uiId: string): void {
    const entry = this.retainedWebBlobs.get(uiId);
    if (!entry) return;
    this.retainedWebBlobs.delete(uiId);
    this.retainedWebBlobBytes = Math.max(0, this.retainedWebBlobBytes - entry.size);
    try {
      URL.revokeObjectURL(entry.url);
    } catch {
      // ignore
    }
    this.onUpdate({ ...entry.item, status: "released", downloadUrl: undefined });
  }

  public handleIncoming(
    peerId: string,
    data: string | ArrayBuffer,
    replyChannel?: RTCDataChannel | null
  ): void {
    if (this.disposed) return;

    const dc = replyChannel ?? this.getChannelForPeer?.(peerId) ?? null;

    if (typeof data === "string") {
      const parsed = parseTransferControlWire(data);
      if (!parsed) return;

      if (parsed.type === "transfer_begin") {
        this.startIncoming(peerId, parsed, dc);
      } else if (parsed.type === "transfer_accept") {
        this.handleIncomingAccept(peerId, parsed);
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

    if (
      decoded.payload.byteLength === 0 ||
      decoded.payload.byteLength > MAX_SINGLE_CHUNK_PAYLOAD_BYTES
    ) {
      this.abortSession(session, "Invalid chunk payload size", dc);
      return;
    }
    session.chunkCount += 1;
    if (session.chunkCount > this.maxChunksPerFile) {
      this.abortSession(session, "Maximum chunk count exceeded", dc);
      return;
    }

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

  private handleIncomingAccept(peerId: string, msg: TransferAcceptWire): void {
    const key = `${peerId}:${msg.id}`;
    const waiter = this.pendingAccepts.get(key);
    if (!waiter || waiter.peerId !== peerId) return;
    clearTimeout(waiter.timer);
    this.pendingAccepts.delete(key);
    waiter.resolve(msg);
  }

  private handleIncomingAck(peerId: string, ack: TransferAckWire): void {
    const ackKey = `${peerId}:${ack.id}`;

    if (ack.status === "failed") {
      const acceptWaiter = this.pendingAccepts.get(ackKey);
      if (acceptWaiter && acceptWaiter.peerId === peerId) {
        clearTimeout(acceptWaiter.timer);
        this.pendingAccepts.delete(ackKey);
        acceptWaiter.resolve({
          type: "transfer_accept",
          id: ack.id,
          accepted: false,
          error: ack.error || "Receiver rejected file transfer",
        });
        return;
      }

      const outbound = this.activeOutboundByKey.get(ackKey);
      if (outbound && outbound.peerId === peerId) {
        outbound.remoteFailureError = ack.error || "Receiver aborted file transfer";
        outbound.abortController.abort();
      }
    }

    const waiter = this.pendingAcks.get(ackKey);
    if (!waiter || waiter.peerId !== peerId) return;
    clearTimeout(waiter.timer);
    this.pendingAcks.delete(ackKey);
    waiter.resolve(ack);
  }

  private sendAccept(
    dc: RTCDataChannel | null,
    transferId: string,
    accepted: boolean,
    error?: string
  ): void {
    if (!dc || dc.readyState !== "open") return;
    const msg: TransferAcceptWire = {
      type: "transfer_accept",
      id: transferId,
      accepted,
      ...(error ? { error } : {}),
    };
    try {
      dc.send(JSON.stringify(msg));
    } catch {
      // ignore if channel closed simultaneously
    }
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
    const key = `${peerId}:${begin.id}`;
    const uiId = makeUiTransferId("receive", peerId, begin.id);

    // P2-02: Reject active, retained, OR previously completed transferId reuse without mutating existing item
    if (
      this.incomingByKey.has(key) ||
      this.retainedWebBlobs.has(uiId) ||
      this.seenIncomingKeys.has(key)
    ) {
      this.sendAccept(
        replyChannel,
        begin.id,
        false,
        "Duplicate or already-used transfer ID; issue a new transfer ID"
      );
      return;
    }

    const rejectBegin = (reason: string) => {
      this.sendAccept(replyChannel, begin.id, false, reason);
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

    if (this.incomingByKey.size >= this.maxConcurrentIncoming) {
      rejectBegin("Too many concurrent incoming file transfers");
      return;
    }

    let peerActive = 0;
    let peerInFlightBytes = 0;
    let totalInFlightBytes = 0;
    let webInFlightBytes = 0;
    let webInFlightCount = 0;
    for (const active of this.incomingByKey.values()) {
      totalInFlightBytes += active.size;
      if (!active.useTauriDisk) {
        webInFlightBytes += active.size;
        webInFlightCount += 1;
      }
      if (active.peerId === peerId) {
        peerActive += 1;
        peerInFlightBytes += active.size;
      }
    }

    if (peerActive >= this.maxConcurrentIncomingPerPeer) {
      rejectBegin("Too many concurrent incoming transfers from this peer");
      return;
    }

    // P2-03: Enforce per-peer & whole-session incoming file count caps (prevents 0-byte floods)
    const peerCompletedFiles = this.receivedFilesByPeer.get(peerId) ?? 0;
    if (peerCompletedFiles + peerActive + 1 > this.maxTotalIncomingFilesPerPeer) {
      rejectBegin("Per-peer total received file count limit exceeded");
      return;
    }
    if (
      this.totalReceivedSessionFiles + this.incomingByKey.size + 1 >
      this.maxTotalIncomingFilesSession
    ) {
      rejectBegin("Session total received file count limit exceeded");
      return;
    }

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

    // P2-02 & P2-03: Enforce BOTH Web byte cap AND retained file count cap upfront
    if (!useTauriDisk) {
      if (this.retainedWebBlobs.size + webInFlightCount + 1 > this.maxRetainedWebFiles) {
        rejectBegin(
          "Receiver retained file count limit reached; release files before sending more"
        );
        return;
      }
      if (begin.size > this.maxWebRetainedBlobBytes) {
        rejectBegin("File exceeds receiver browser memory retention limit");
        return;
      }
      if (
        this.retainedWebBlobBytes + webInFlightBytes + begin.size >
        this.maxWebRetainedBlobBytes
      ) {
        rejectBegin(
          "Receiver browser memory budget full; release files before sending more"
        );
        return;
      }
    }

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
      chunkCount: 0,
      useTauriDisk,
      chunks: [],
      writeChain: Promise.resolve(),
      replyChannel,
      idleTimer: null,
      finalizing: false,
      aborted: false,
    };

    this.incomingByKey.set(key, session);
    this.seenIncomingKeys.add(key);
    this.resetIncomingIdleTimer(session);

    if (useTauriDisk) {
      session.writeChain = invoke("transfer_receive_begin", {
        req: {
          transfer_id: session.key,
          file_name: begin.name,
          expected_size: begin.size,
          expected_sha256: begin.sha256,
        },
      })
        .then(() => {
          if (!session.aborted && !this.disposed) {
            this.sendAccept(replyChannel, begin.id, true);
          }
        })
        .catch((err) => {
          const reason = err instanceof Error ? err.message : String(err);
          this.sendAccept(replyChannel, begin.id, false, reason);
          this.abortSession(session, reason, null);
        });
    } else {
      this.sendAccept(replyChannel, begin.id, true);
    }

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

          this.recordCompletedTransfer(peerId, res.bytes_written);
          this.sendAck(dc, session.id, "verified", { sha256: res.sha256 });
          // P2-04: Native Rust save is physically synced & committed -> status = "saved"
          this.onUpdate({
            id: session.uiId,
            transferId: session.id,
            direction: "receive",
            peerId,
            name: session.name,
            size: session.size,
            transferred: res.bytes_written,
            sha256: res.sha256,
            status: "saved",
            savedPath: res.saved_path,
          });
          return;
        }

        const blob = new Blob(session.chunks, { type: session.mime });
        session.chunks = [];
        const actualSha = await sha256Hex(await blob.arrayBuffer());

        if (session.aborted || this.disposed) return;

        if (blob.size !== session.size || actualSha !== session.expectedSha256) {
          throw new Error("SHA-256 verification failed");
        }

        if (this.retainedWebBlobs.has(session.uiId)) {
          throw new Error("Duplicate transfer ID already retained");
        }
        if (this.retainedWebBlobs.size >= this.maxRetainedWebFiles) {
          throw new Error("Receiver retained file count limit exceeded");
        }
        if (this.retainedWebBlobBytes + blob.size > this.maxWebRetainedBlobBytes) {
          throw new Error("Receiver browser memory retention limit exceeded");
        }

        const downloadUrl = URL.createObjectURL(blob);
        this.recordCompletedTransfer(peerId, blob.size);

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
        this.retainedWebBlobs.set(verifiedItem.id, {
          uiId: verifiedItem.id,
          url: downloadUrl,
          size: blob.size,
          downloadStarted: false,
          item: verifiedItem,
        });
        this.retainedWebBlobBytes += blob.size;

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

  private recordCompletedTransfer(peerId: string, bytes: number): void {
    const prevBytes = this.receivedBytesByPeer.get(peerId) ?? 0;
    this.receivedBytesByPeer.set(peerId, prevBytes + bytes);
    this.totalReceivedSessionBytes += bytes;

    const prevFiles = this.receivedFilesByPeer.get(peerId) ?? 0;
    this.receivedFilesByPeer.set(peerId, prevFiles + 1);
    this.totalReceivedSessionFiles += 1;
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
    const sendAbort = this.sendAbortsByPeer.get(peerId);
    if (sendAbort) {
      sendAbort.abort();
      this.sendAbortsByPeer.delete(peerId);
    }

    for (const session of Array.from(this.incomingByKey.values())) {
      if (session.peerId === peerId) {
        this.abortSession(session, reason, null);
      }
    }

    for (const [key, waiter] of Array.from(this.pendingAccepts.entries())) {
      if (waiter.peerId === peerId) {
        clearTimeout(waiter.timer);
        this.pendingAccepts.delete(key);
        waiter.reject(new Error(reason));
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

    for (const ctrl of this.activeOutboundByKey.values()) {
      ctrl.abortController.abort();
    }
    this.activeOutboundByKey.clear();

    for (const session of Array.from(this.incomingByKey.values())) {
      this.abortSession(session, "Session ended", null);
    }
    this.incomingByKey.clear();
    this.seenIncomingKeys.clear();

    for (const [key, waiter] of Array.from(this.pendingAccepts.entries())) {
      clearTimeout(waiter.timer);
      this.pendingAccepts.delete(key);
      waiter.reject(new Error("Session ended"));
    }

    for (const [ackKey, waiter] of Array.from(this.pendingAcks.entries())) {
      clearTimeout(waiter.timer);
      this.pendingAcks.delete(ackKey);
      waiter.reject(new Error("Session ended"));
    }

    this.sendQueuesByPeer.clear();

    for (const entry of this.retainedWebBlobs.values()) {
      try {
        URL.revokeObjectURL(entry.url);
      } catch {
        // ignore
      }
    }
    this.retainedWebBlobs.clear();
    this.retainedWebBlobBytes = 0;
  }
}
