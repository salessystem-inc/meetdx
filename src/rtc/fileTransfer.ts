import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../media/platformMedia";
import { StreamingSha256, computeFileSha256Streaming } from "./sha256";

export const TRANSFER_CHUNK_BYTES = 32 * 1024;
export const MAX_TRANSFER_FILE_BYTES = 512 * 1024 * 1024;
export const DEFAULT_MAX_CONCURRENT_INCOMING = 4;
export const DEFAULT_MAX_CONCURRENT_INCOMING_PER_PEER = 2;
export const DEFAULT_MAX_TOTAL_BYTES_PER_PEER = 1024 * 1024 * 1024; // 1 GiB
export const DEFAULT_MAX_TOTAL_SESSION_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const DEFAULT_MAX_OUTBOUND_QUEUE_BYTES = 1024 * 1024 * 1024; // 1 GiB
export const DEFAULT_MAX_OUTBOUND_QUEUE_ITEMS = 20;
export const DEFAULT_MAX_RETAINED_WEB_FILES = 20;
export const DEFAULT_MAX_TOTAL_INCOMING_FILES_PER_PEER = 50;
export const DEFAULT_MAX_TOTAL_INCOMING_FILES_SESSION = 100;
// P2-01 (v0.2.14): Attempt & failure bounds so failed transfers cannot grow state unboundedly
export const DEFAULT_MAX_INCOMING_ATTEMPTS_PER_PEER = 100;
export const DEFAULT_MAX_INCOMING_ATTEMPTS_SESSION = 200;
export const DEFAULT_MAX_CONSECUTIVE_FAILURES_PER_PEER = 5;
export const DEFAULT_PEER_FAILURE_COOLDOWN_MS = 30_000;
export const DEFAULT_MAX_SEEN_INCOMING_KEYS = 256;
// P2-02 (v0.2.14): Native disk write queue bounds for slow-disk backpressure safety
export const DEFAULT_MAX_PENDING_DISK_BYTES = 8 * 1024 * 1024; // 8 MiB
export const DEFAULT_MAX_PENDING_DISK_CHUNKS = 256;
export const DEFAULT_MAX_CHUNKS_PER_FILE =
  Math.ceil(MAX_TRANSFER_FILE_BYTES / TRANSFER_CHUNK_BYTES) + 16;
export const DEFAULT_MAX_HISTORY_ITEMS = 50;
export const DEFAULT_ACCEPT_TIMEOUT_MS = 15_000;
export const DEFAULT_ACK_TIMEOUT_MS = 30_000;
export const DEFAULT_ACK_MAX_WAIT_MS = 120_000;
export const DEFAULT_INCOMING_IDLE_TIMEOUT_MS = 30_000;
export const DEFAULT_FINALIZE_TIMEOUT_MS = 60_000;
export const DEFAULT_FINALIZE_PROGRESS_INTERVAL_MS = 5_000;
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
  windowBytes?: number;
  error?: string;
}

interface TransferCreditWire {
  type: "transfer_credit";
  id: string;
  bytes: number;
}

interface TransferEndWire {
  type: "transfer_end";
  id: string;
}

interface TransferProgressWire {
  type: "transfer_progress";
  id: string;
  phase: "verifying" | "saving";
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
  | TransferCreditWire
  | TransferEndWire
  | TransferProgressWire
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
    const { id, accepted, windowBytes, error } = obj;
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    if (typeof accepted !== "boolean") return null;
    if (
      windowBytes !== undefined &&
      (typeof windowBytes !== "number" ||
        !Number.isInteger(windowBytes) ||
        windowBytes < TRANSFER_CHUNK_BYTES ||
        windowBytes > MAX_TRANSFER_FILE_BYTES)
    ) {
      return null;
    }
    if (error !== undefined && typeof error !== "string") return null;
    return {
      type: "transfer_accept",
      id,
      accepted,
      ...(windowBytes !== undefined ? { windowBytes } : {}),
      ...(error !== undefined ? { error } : {}),
    };
  }

  if (kind === "transfer_credit") {
    const { id, bytes } = obj;
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    if (
      typeof bytes !== "number" ||
      !Number.isInteger(bytes) ||
      bytes <= 0 ||
      bytes > MAX_TRANSFER_FILE_BYTES
    ) {
      return null;
    }
    return { type: "transfer_credit", id, bytes };
  }

  if (kind === "transfer_end") {
    const { id } = obj;
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    return { type: "transfer_end", id };
  }

  if (kind === "transfer_progress") {
    const { id, phase } = obj;
    if (typeof id !== "string" || !TRANSFER_ID_RE.test(id)) return null;
    if (phase !== "verifying" && phase !== "saving") return null;
    return { type: "transfer_progress", id, phase };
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
  /** Incremental Web SHA-256 eliminates extra full-file blob.arrayBuffer() allocation */
  webHasher: StreamingSha256 | null;
  writeChain: Promise<void>;
  pendingDiskBytes: number;
  pendingDiskChunks: number;
  windowBytes: number;
  unreportedDiskBytes: number;
  replyChannel: RTCDataChannel | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  finalizeTimer: ReturnType<typeof setTimeout> | null;
  progressInterval: ReturnType<typeof setInterval> | null;
  finalizing: boolean;
  committed: boolean;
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
  maxTimer: ReturnType<typeof setTimeout>;
  extendIdle: () => void;
}

interface ActiveOutboundControl {
  peerId: string;
  abortController: AbortController;
  remoteFailureError: string | null;
  windowBytes: number;
  inFlightBytes: number;
  notifyCredit: (() => void) | null;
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
  ackMaxWaitMs?: number;
  incomingIdleTimeoutMs?: number;
  finalizeTimeoutMs?: number;
  finalizeProgressIntervalMs?: number;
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
  maxIncomingAttemptsPerPeer?: number;
  maxIncomingAttemptsSession?: number;
  maxConsecutiveFailuresPerPeer?: number;
  peerFailureCooldownMs?: number;
  maxSeenIncomingKeys?: number;
  maxPendingDiskBytes?: number;
  maxPendingDiskChunks?: number;
  maxOutboundQueueBytes?: number;
  maxOutboundQueueItems?: number;
  getChannelForPeer?: (peerId: string) => RTCDataChannel | null;
}

export class FileTransferController {
  private readonly onUpdate: (item: FileTransferItem) => void;
  private readonly acceptTimeoutMs: number;
  private readonly ackTimeoutMs: number;
  private readonly ackMaxWaitMs: number;
  private readonly incomingIdleTimeoutMs: number;
  private readonly finalizeTimeoutMs: number;
  private readonly finalizeProgressIntervalMs: number;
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
  private readonly maxIncomingAttemptsPerPeer: number;
  private readonly maxIncomingAttemptsSession: number;
  private readonly maxConsecutiveFailuresPerPeer: number;
  private readonly peerFailureCooldownMs: number;
  private readonly maxSeenIncomingKeys: number;
  private readonly maxPendingDiskBytes: number;
  private readonly maxPendingDiskChunks: number;
  private readonly maxOutboundQueueBytes: number;
  private readonly maxOutboundQueueItems: number;
  private readonly getChannelForPeer?: (peerId: string) => RTCDataChannel | null;

  private readonly controllerAbort = new AbortController();
  private incomingByKey = new Map<string, IncomingSession>();
  private seenIncomingKeys = new Set<string>();
  private sendQueuesByPeer = new Map<string, Promise<void>>();
  private sendAbortsByPeer = new Map<string, AbortController>();
  private activeOutboundByKey = new Map<string, ActiveOutboundControl>();
  private pendingAccepts = new Map<string, PendingAcceptWaiter>();
  private pendingAcks = new Map<string, PendingAckWaiter>();

  private receivedBytesByPeer = new Map<string, number>();
  private receivedFilesByPeer = new Map<string, number>();
  private attemptedIncomingByPeer = new Map<string, number>();
  private consecutiveFailuresByPeer = new Map<string, number>();
  private peerBlockedUntilByPeer = new Map<string, number>();
  private totalReceivedSessionBytes = 0;
  private totalReceivedSessionFiles = 0;
  private totalAttemptedIncomingSession = 0;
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
    this.finalizeTimeoutMs =
      options.finalizeTimeoutMs ?? DEFAULT_FINALIZE_TIMEOUT_MS;
    this.ackMaxWaitMs =
      options.ackMaxWaitMs ??
      Math.max(
        DEFAULT_ACK_MAX_WAIT_MS,
        this.finalizeTimeoutMs + 15_000,
        this.ackTimeoutMs * 2
      );
    this.incomingIdleTimeoutMs =
      options.incomingIdleTimeoutMs ?? DEFAULT_INCOMING_IDLE_TIMEOUT_MS;
    this.finalizeProgressIntervalMs =
      options.finalizeProgressIntervalMs ?? DEFAULT_FINALIZE_PROGRESS_INTERVAL_MS;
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
    this.maxIncomingAttemptsPerPeer =
      options.maxIncomingAttemptsPerPeer ?? DEFAULT_MAX_INCOMING_ATTEMPTS_PER_PEER;
    this.maxIncomingAttemptsSession =
      options.maxIncomingAttemptsSession ?? DEFAULT_MAX_INCOMING_ATTEMPTS_SESSION;
    this.maxConsecutiveFailuresPerPeer =
      options.maxConsecutiveFailuresPerPeer ?? DEFAULT_MAX_CONSECUTIVE_FAILURES_PER_PEER;
    this.peerFailureCooldownMs =
      options.peerFailureCooldownMs ?? DEFAULT_PEER_FAILURE_COOLDOWN_MS;
    this.maxSeenIncomingKeys =
      options.maxSeenIncomingKeys ?? DEFAULT_MAX_SEEN_INCOMING_KEYS;
    this.maxPendingDiskBytes =
      options.maxPendingDiskBytes ?? DEFAULT_MAX_PENDING_DISK_BYTES;
    this.maxPendingDiskChunks =
      options.maxPendingDiskChunks ?? DEFAULT_MAX_PENDING_DISK_CHUNKS;
    this.maxOutboundQueueBytes =
      options.maxOutboundQueueBytes ?? DEFAULT_MAX_OUTBOUND_QUEUE_BYTES;
    this.maxOutboundQueueItems =
      options.maxOutboundQueueItems ?? DEFAULT_MAX_OUTBOUND_QUEUE_ITEMS;
    this.getChannelForPeer = options.getChannelForPeer;
  }

  public get activeIncomingCount(): number {
    return this.incomingByKey.size;
  }

  public get seenIncomingKeyCount(): number {
    return this.seenIncomingKeys.size;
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
   * P2-03 (v0.2.14): Central UI update gate ensuring a disposed controller NEVER emits
   * stale transfer items into a new meeting's React state.
   */
  private emitUpdate(item: FileTransferItem): void {
    if (this.disposed) return;
    this.onUpdate(item);
  }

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
      // P2-03: Cancelable streaming SHA-256 linked to controllerAbort
      const digest = await computeFileSha256Streaming(file, this.controllerAbort.signal);
      if (this.disposed || this.controllerAbort.signal.aborted) {
        return;
      }

      const fallbackBuffer =
        typeof file.slice === "function" ? null : await file.arrayBuffer();
      if (this.disposed || this.controllerAbort.signal.aborted) {
        return;
      }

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
        this.emitUpdate({ ...item });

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
    } catch (err) {
      // Suppress AbortError triggered by controller dispose() during SHA-256 hashing
      if (
        (this.disposed || this.controllerAbort.signal.aborted) &&
        err instanceof DOMException &&
        err.name === "AbortError"
      ) {
        return;
      }
      throw err;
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
    if (this.disposed) return;
    if (dc.readyState !== "open") {
      item.status = "failed";
      item.error = "Transfer channel is closed";
      this.emitUpdate({ ...item });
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
      windowBytes: 0,
      inFlightBytes: 0,
      notifyCredit: null,
    };
    this.activeOutboundByKey.set(key, outboundCtrl);

    item.status = "transferring";
    this.emitUpdate({ ...item });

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
      if (this.disposed) return;
      if (!acceptRes.accepted) {
        throw new Error(acceptRes.error || "Receiver rejected file transfer");
      }
      if (typeof acceptRes.windowBytes === "number" && acceptRes.windowBytes >= TRANSFER_CHUNK_BYTES) {
        outboundCtrl.windowBytes = acceptRes.windowBytes;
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
        if (
          outboundCtrl.windowBytes > 0 &&
          outboundCtrl.inFlightBytes >= outboundCtrl.windowBytes
        ) {
          await this.waitForReceiverCredit(outboundCtrl, dc, txAbort.signal);
        }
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
        outboundCtrl.inFlightBytes += sliceBuf.byteLength;
        seq += 1;
        item.transferred = end;
        this.emitUpdate({ ...item });
      }

      if (outboundCtrl.remoteFailureError) {
        throw new Error(outboundCtrl.remoteFailureError);
      }

      await waitForBufferDrain(dc, this.sendDrainTimeoutMs, txAbort.signal);
      const ackPromise = this.registerAckWaiter(key, peerId, item);

      const finish: TransferEndWire = { type: "transfer_end", id: transferId };
      dc.send(JSON.stringify(finish));

      item.status = "awaiting_ack";
      this.emitUpdate({ ...item });

      const ack = await ackPromise;
      if (this.disposed) return;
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
      this.emitUpdate({ ...item });
    } catch (err) {
      this.clearAcceptWaiter(key);
      this.clearAckWaiter(key);
      item.status = "failed";
      item.error =
        outboundCtrl.remoteFailureError ||
        (err instanceof Error ? err.message : String(err));
      this.emitUpdate({ ...item });
    } finally {
      peerAbort.signal.removeEventListener("abort", onPeerAbort);
      this.activeOutboundByKey.delete(key);
    }
  }

  private waitForReceiverCredit(
    outboundCtrl: ActiveOutboundControl,
    dc: RTCDataChannel,
    abortSignal: AbortSignal
  ): Promise<void> {
    if (
      outboundCtrl.windowBytes <= 0 ||
      outboundCtrl.inFlightBytes < outboundCtrl.windowBytes
    ) {
      return Promise.resolve();
    }
    if (abortSignal.aborted || outboundCtrl.remoteFailureError) {
      return Promise.reject(new Error(outboundCtrl.remoteFailureError || "Transfer cancelled"));
    }
    if (dc.readyState !== "open") {
      return Promise.reject(new Error("Transfer channel closed while awaiting credit"));
    }

    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error("Receiver disk backpressure credit timed out"));
      }, this.sendDrainTimeoutMs);

      const onCredit = () => {
        if (outboundCtrl.inFlightBytes < outboundCtrl.windowBytes) {
          cleanup();
          resolve();
        }
      };
      const onClose = () => {
        cleanup();
        reject(new Error("Transfer channel closed while awaiting credit"));
      };
      const onAbort = () => {
        cleanup();
        reject(new Error(outboundCtrl.remoteFailureError || "Transfer cancelled"));
      };

      const cleanup = () => {
        clearTimeout(timer);
        if (outboundCtrl.notifyCredit === onCredit) {
          outboundCtrl.notifyCredit = null;
        }
        dc.removeEventListener("close", onClose);
        abortSignal.removeEventListener("abort", onAbort);
      };

      outboundCtrl.notifyCredit = onCredit;
      dc.addEventListener("close", onClose);
      abortSignal.addEventListener("abort", onAbort, { once: true });
    });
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

  /**
   * P2-02 (v0.2.19): Registers an ACK waiter whose idle deadline resets whenever the receiver
   * reports active `transfer_progress` (verifying/saving), bounded overall by `ackMaxWaitMs`.
   */
  private registerAckWaiter(
    ackKey: string,
    peerId: string,
    item: FileTransferItem
  ): Promise<TransferAckWire> {
    return new Promise<TransferAckWire>((resolve, reject) => {
      const failTimeout = (msg: string) => {
        const w = this.pendingAcks.get(ackKey);
        if (!w) return;
        clearTimeout(w.timer);
        clearTimeout(w.maxTimer);
        this.pendingAcks.delete(ackKey);
        reject(new Error(msg));
      };

      const startIdleTimer = () =>
        setTimeout(() => {
          failTimeout("Receiver verification ACK timed out");
        }, this.ackTimeoutMs);

      const maxTimer = setTimeout(() => {
        failTimeout("Receiver verification ACK exceeded maximum wait");
      }, this.ackMaxWaitMs);

      const waiter: PendingAckWaiter = {
        peerId,
        item,
        resolve,
        reject,
        timer: startIdleTimer(),
        maxTimer,
        extendIdle: () => {
          clearTimeout(waiter.timer);
          waiter.timer = startIdleTimer();
        },
      };
      this.pendingAcks.set(ackKey, waiter);
    });
  }

  private clearAckWaiter(ackKey: string): void {
    const waiter = this.pendingAcks.get(ackKey);
    if (!waiter) return;
    clearTimeout(waiter.timer);
    clearTimeout(waiter.maxTimer);
    this.pendingAcks.delete(ackKey);
  }

  public markDownloadStarted(uiId: string): void {
    const entry = this.retainedWebBlobs.get(uiId);
    if (!entry) return;
    entry.downloadStarted = true;
    entry.item = { ...entry.item, status: "download_started" };
    this.emitUpdate({ ...entry.item });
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
    this.emitUpdate({ ...entry.item, status: "released", downloadUrl: undefined });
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
      } else if (parsed.type === "transfer_credit") {
        this.handleIncomingCredit(peerId, parsed);
      } else if (parsed.type === "transfer_end") {
        this.finishIncoming(peerId, parsed.id, dc);
      } else if (parsed.type === "transfer_progress") {
        this.handleIncomingProgress(peerId, parsed);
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
      this.abortSession(session, "Invalid chunk payload size", dc, true);
      return;
    }
    session.chunkCount += 1;
    if (session.chunkCount > this.maxChunksPerFile) {
      this.abortSession(session, "Maximum chunk count exceeded", dc, true);
      return;
    }

    if (decoded.seq !== session.expectedSeq) {
      this.abortSession(
        session,
        `Out-of-order chunk seq=${decoded.seq} (expected ${session.expectedSeq})`,
        dc,
        true
      );
      return;
    }
    session.expectedSeq += 1;

    session.receivedBytes += decoded.payload.byteLength;
    if (
      session.receivedBytes > session.size ||
      session.receivedBytes > this.maxFileBytes
    ) {
      this.abortSession(session, "Size limit exceeded", dc, true);
      return;
    }

    if (session.useTauriDisk) {
      const chunkBuf = decoded.payload;
      const chunkLen = chunkBuf.byteLength;

      // P2-02 (v0.2.14): Enforce bounded native disk write queue & handle write errors immediately
      if (
        session.pendingDiskBytes + chunkLen > this.maxPendingDiskBytes ||
        session.pendingDiskChunks + 1 > this.maxPendingDiskChunks
      ) {
        this.abortSession(
          session,
          "Receiver disk write queue overflow (disk too slow)",
          dc,
          false
        );
        return;
      }

      session.pendingDiskBytes += chunkLen;
      session.pendingDiskChunks += 1;
      session.writeChain = session.writeChain
        .then(async () => {
          if (session.aborted || this.disposed) return;
          await invoke("transfer_receive_chunk", chunkBuf, {
            headers: { "x-transfer-id": session.key },
          });
          if (session.aborted || this.disposed || session.windowBytes <= 0) return;
          session.unreportedDiskBytes += chunkLen;
          const creditStep = Math.max(
            TRANSFER_CHUNK_BYTES,
            Math.floor(session.windowBytes / 4)
          );
          if (session.unreportedDiskBytes >= creditStep) {
            const grant = session.unreportedDiskBytes;
            session.unreportedDiskBytes = 0;
            this.sendCredit(dc, session.id, grant);
          }
        })
        .catch((err) => {
          const reason = err instanceof Error ? err.message : String(err);
          if (!session.aborted) {
            this.abortSession(session, `Disk write failed: ${reason}`, dc, false);
          }
        })
        .finally(() => {
          session.pendingDiskBytes = Math.max(0, session.pendingDiskBytes - chunkLen);
          session.pendingDiskChunks = Math.max(0, session.pendingDiskChunks - 1);
        });
    } else {
      session.chunks.push(decoded.payload);
      session.webHasher?.update(decoded.payload);
    }

    this.emitUpdate({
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

  private handleIncomingCredit(peerId: string, msg: TransferCreditWire): void {
    const key = `${peerId}:${msg.id}`;
    const outbound = this.activeOutboundByKey.get(key);
    if (!outbound || outbound.peerId !== peerId) return;
    outbound.inFlightBytes = Math.max(0, outbound.inFlightBytes - msg.bytes);
    outbound.notifyCredit?.();
  }

  private handleIncomingProgress(peerId: string, prog: TransferProgressWire): void {
    const ackKey = `${peerId}:${prog.id}`;
    const waiter = this.pendingAcks.get(ackKey);
    if (!waiter || waiter.peerId !== peerId) return;
    waiter.extendIdle();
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
    clearTimeout(waiter.maxTimer);
    this.pendingAcks.delete(ackKey);
    waiter.resolve(ack);
  }

  private sendAccept(
    dc: RTCDataChannel | null,
    transferId: string,
    accepted: boolean,
    error?: string,
    windowBytes?: number
  ): void {
    if (!dc || dc.readyState !== "open") return;
    const msg: TransferAcceptWire = {
      type: "transfer_accept",
      id: transferId,
      accepted,
      ...(windowBytes !== undefined ? { windowBytes } : {}),
      ...(error ? { error } : {}),
    };
    try {
      dc.send(JSON.stringify(msg));
    } catch {
      // ignore if channel closed simultaneously
    }
  }

  private sendCredit(
    dc: RTCDataChannel | null,
    transferId: string,
    bytes: number
  ): void {
    if (!dc || dc.readyState !== "open" || bytes <= 0) return;
    const msg: TransferCreditWire = {
      type: "transfer_credit",
      id: transferId,
      bytes,
    };
    try {
      dc.send(JSON.stringify(msg));
    } catch {
      // ignore if channel closed simultaneously
    }
  }

  private sendProgress(
    dc: RTCDataChannel | null,
    transferId: string,
    phase: "verifying" | "saving"
  ): void {
    if (!dc || dc.readyState !== "open") return;
    const msg: TransferProgressWire = {
      type: "transfer_progress",
      id: transferId,
      phase,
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
        this.abortSession(session, "Incoming transfer timed out (no data)", null, true);
      }
    }, this.incomingIdleTimeoutMs);
  }

  private clearIncomingIdleTimer(session: IncomingSession): void {
    if (session.idleTimer) {
      clearTimeout(session.idleTimer);
      session.idleTimer = null;
    }
  }

  private clearIncomingFinalizeTimer(session: IncomingSession): void {
    if (session.finalizeTimer) {
      clearTimeout(session.finalizeTimer);
      session.finalizeTimer = null;
    }
    if (session.progressInterval) {
      clearInterval(session.progressInterval);
      session.progressInterval = null;
    }
  }

  private notePeerFailure(peerId: string): void {
    const nextFail = (this.consecutiveFailuresByPeer.get(peerId) ?? 0) + 1;
    this.consecutiveFailuresByPeer.set(peerId, nextFail);
    if (
      this.maxConsecutiveFailuresPerPeer > 0 &&
      nextFail >= this.maxConsecutiveFailuresPerPeer
    ) {
      this.peerBlockedUntilByPeer.set(peerId, Date.now() + this.peerFailureCooldownMs);
    }
  }

  private startIncoming(
    peerId: string,
    begin: TransferBeginWire,
    replyChannel: RTCDataChannel | null
  ): void {
    const key = `${peerId}:${begin.id}`;
    const uiId = makeUiTransferId("receive", peerId, begin.id);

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
      this.emitUpdate({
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

    // P2-01 (v0.2.14): Enforce cooldown after repeated consecutive failures from this peer
    const blockedUntil = this.peerBlockedUntilByPeer.get(peerId) ?? 0;
    if (blockedUntil > Date.now()) {
      rejectBegin("Temporarily blocked due to repeated failed file transfers");
      return;
    }

    // P2-01 (v0.2.14): Enforce total attempt caps (covers failed & aborted attempts too) and seen-key cap
    const peerAttempts = this.attemptedIncomingByPeer.get(peerId) ?? 0;
    if (peerAttempts >= this.maxIncomingAttemptsPerPeer) {
      rejectBegin("Per-peer incoming file transfer attempt limit exceeded");
      return;
    }
    if (this.totalAttemptedIncomingSession >= this.maxIncomingAttemptsSession) {
      rejectBegin("Session incoming file transfer attempt limit exceeded");
      return;
    }
    if (this.seenIncomingKeys.size >= this.maxSeenIncomingKeys) {
      rejectBegin("Session transfer registry limit reached");
      return;
    }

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

    // Count this accepted attempt immediately so failed transfers cannot bypass limits
    this.attemptedIncomingByPeer.set(peerId, peerAttempts + 1);
    this.totalAttemptedIncomingSession += 1;
    this.seenIncomingKeys.add(key);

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
      webHasher: useTauriDisk ? null : new StreamingSha256(),
      writeChain: Promise.resolve(),
      pendingDiskBytes: 0,
      pendingDiskChunks: 0,
      windowBytes: useTauriDisk
        ? Math.max(
            TRANSFER_CHUNK_BYTES,
            Math.min(
              4 * 1024 * 1024,
              Math.floor(this.maxPendingDiskBytes / 2),
              Math.floor(this.maxPendingDiskChunks / 2) * TRANSFER_CHUNK_BYTES
            )
          )
        : 0,
      unreportedDiskBytes: 0,
      replyChannel,
      idleTimer: null,
      finalizeTimer: null,
      progressInterval: null,
      finalizing: false,
      committed: false,
      aborted: false,
    };

    this.incomingByKey.set(key, session);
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
          if (session.aborted || this.disposed) {
            // P2-01 (v0.2.16): Compensating abort so late-completing Rust begin never leaves an orphan .part
            void invoke("transfer_receive_abort", { transferId: session.key }).catch(() => {});
            return;
          }
          this.sendAccept(replyChannel, begin.id, true, undefined, session.windowBytes);
        })
        .catch((err) => {
          const reason = err instanceof Error ? err.message : String(err);
          this.sendAccept(replyChannel, begin.id, false, reason);
          this.abortSession(session, reason, null, false);
        });
    } else {
      this.sendAccept(replyChannel, begin.id, true);
    }

    this.emitUpdate({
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

    // P2-02 (v0.2.19): Send immediate & periodic progress heartbeats so sender extends ACK wait during slow saves
    const progressPhase: "verifying" | "saving" = session.useTauriDisk ? "saving" : "verifying";
    this.sendProgress(dc, session.id, progressPhase);
    if (this.finalizeProgressIntervalMs > 0) {
      session.progressInterval = setInterval(() => {
        if (!session.aborted && !session.committed && !this.disposed) {
          this.sendProgress(dc, session.id, progressPhase);
        }
      }, this.finalizeProgressIntervalMs);
    }

    // Bounded finalization timeout so a hung disk/IPC save never leaks concurrency slots
    session.finalizeTimer = setTimeout(() => {
      session.finalizeTimer = null;
      if (!session.aborted && !session.committed && !this.disposed) {
        this.abortSession(session, "File finalization timed out", dc, false);
      }
    }, this.finalizeTimeoutMs);

    void session.writeChain
      .then(async () => {
        if (session.aborted || this.disposed) return;

        if (session.useTauriDisk) {
          const res = await invoke<{
            saved_path: string;
            bytes_written: number;
            sha256: string;
          }>("transfer_receive_finish", { transferId: session.key });

          session.committed = true;
          this.clearIncomingFinalizeTimer(session);
          if (session.aborted || this.disposed) return;

          this.recordCompletedTransfer(peerId, res.bytes_written);
          this.sendAck(dc, session.id, "verified", { sha256: res.sha256 });
          this.emitUpdate({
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

        // Incremental StreamingSha256 already hashed every chunk: zero extra full-file ArrayBuffer copy!
        const actualSha = session.webHasher
          ? session.webHasher.digestHex()
          : "";
        session.webHasher = null;

        if (session.aborted || this.disposed) return;

        if (session.receivedBytes !== session.size || actualSha !== session.expectedSha256) {
          session.chunks = [];
          throw new Error("SHA-256 verification failed");
        }

        const blob = new Blob(session.chunks, { type: session.mime });
        session.chunks = [];

        if (this.retainedWebBlobs.has(session.uiId)) {
          throw new Error("Duplicate transfer ID already retained");
        }
        if (this.retainedWebBlobs.size >= this.maxRetainedWebFiles) {
          throw new Error("Receiver retained file count limit exceeded");
        }
        if (this.retainedWebBlobBytes + blob.size > this.maxWebRetainedBlobBytes) {
          throw new Error("Receiver browser memory retention limit exceeded");
        }

        session.committed = true;
        this.clearIncomingFinalizeTimer(session);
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
        this.emitUpdate(verifiedItem);
      })
      .catch((err) => {
        if (session.aborted || this.disposed) return;
        const msg = err instanceof Error ? err.message : String(err);
        this.notePeerFailure(peerId);
        if (session.useTauriDisk) {
          void invoke("transfer_receive_abort", { transferId: session.key }).catch(() => {});
        }
        session.chunks = [];
        session.webHasher = null;
        this.sendAck(dc, session.id, "failed", { error: msg });
        this.emitUpdate({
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
        this.clearIncomingFinalizeTimer(session);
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

    // Reset consecutive failure streak on successful verified completion
    this.consecutiveFailuresByPeer.set(peerId, 0);
    this.peerBlockedUntilByPeer.delete(peerId);
  }

  private abortSession(
    session: IncomingSession,
    reason: string,
    replyChannel?: RTCDataChannel | null,
    countAsPeerFailure = false
  ): void {
    if (session.aborted) return;
    session.aborted = true;
    this.clearIncomingIdleTimer(session);
    this.clearIncomingFinalizeTimer(session);
    if (this.incomingByKey.get(session.key) === session) {
      this.incomingByKey.delete(session.key);
    }
    session.chunks = [];
    session.webHasher = null;

    if (countAsPeerFailure && !this.disposed) {
      this.notePeerFailure(session.peerId);
    }

    if (session.useTauriDisk && !session.committed) {
      void invoke("transfer_receive_abort", { transferId: session.key }).catch(() => {});
    }
    const dc =
      replyChannel ?? session.replyChannel ?? this.getChannelForPeer?.(session.peerId) ?? null;
    this.sendAck(dc, session.id, "failed", { error: reason });

    this.emitUpdate({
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

  public handlePeerDisconnected(peerId: string, reason = "Peer disconnected"): void {
    const sendAbort = this.sendAbortsByPeer.get(peerId);
    if (sendAbort) {
      sendAbort.abort();
      this.sendAbortsByPeer.delete(peerId);
    }

    for (const session of Array.from(this.incomingByKey.values())) {
      if (session.peerId === peerId) {
        this.abortSession(session, reason, null, false);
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
        clearTimeout(waiter.maxTimer);
        this.pendingAcks.delete(ackKey);
        waiter.reject(new Error(reason));
      }
    }

    this.sendQueuesByPeer.delete(peerId);
  }

  public get isDisposed(): boolean {
    return this.disposed;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.controllerAbort.abort();

    for (const ctrl of this.sendAbortsByPeer.values()) {
      ctrl.abort();
    }
    this.sendAbortsByPeer.clear();

    for (const ctrl of this.activeOutboundByKey.values()) {
      ctrl.abortController.abort();
    }
    this.activeOutboundByKey.clear();

    for (const session of Array.from(this.incomingByKey.values())) {
      this.abortSession(session, "Session ended", null, false);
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
      clearTimeout(waiter.maxTimer);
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
