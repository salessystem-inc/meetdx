import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../media/platformMedia";

export const TRANSFER_CHUNK_BYTES = 32 * 1024;
export const MAX_TRANSFER_FILE_BYTES = 512 * 1024 * 1024;
const HIGH_WATER_MARK = 512 * 1024;
const DEFAULT_ACK_TIMEOUT_MS = 30_000;
const CHUNK_MAGIC = 0x5458444d; // "MDXT" (LE)
const CHUNK_FIXED_HEADER_BYTES = 10; // 4B magic + 4B seq + 2B idLen

export type FileTransferStatus =
  | "queued"
  | "transferring"
  | "awaiting_ack"
  | "verified"
  | "failed";

export interface FileTransferItem {
  id: string;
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
  if (frame.byteLength < CHUNK_FIXED_HEADER_BYTES + 1) {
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
  const payload = frame.slice(payloadOffset);
  return { transferId, seq, payload };
}

async function sha256Hex(buffer: ArrayBuffer): Promise<string> {
  const hashBuf = await crypto.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(hashBuf))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function waitForBufferDrain(dc: RTCDataChannel): Promise<void> {
  if (dc.bufferedAmount <= HIGH_WATER_MARK) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onLow = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error("Transfer channel closed while sending"));
    };
    const cleanup = () => {
      dc.removeEventListener("bufferedamountlow", onLow);
      dc.removeEventListener("close", onClose);
    };
    dc.addEventListener("bufferedamountlow", onLow);
    dc.addEventListener("close", onClose);
  });
}

interface IncomingSession {
  key: string;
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
  aborted: boolean;
}

interface PendingAckWaiter {
  peerId: string;
  item: FileTransferItem;
  resolve: (ack: TransferAckWire) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface FileTransferControllerOptions {
  ackTimeoutMs?: number;
  getChannelForPeer?: (peerId: string) => RTCDataChannel | null;
}

export class FileTransferController {
  private readonly onUpdate: (item: FileTransferItem) => void;
  private readonly ackTimeoutMs: number;
  private readonly getChannelForPeer?: (peerId: string) => RTCDataChannel | null;

  private incomingByKey = new Map<string, IncomingSession>();
  private sendQueuesByPeer = new Map<string, Promise<void>>();
  private pendingAcks = new Map<string, PendingAckWaiter>();
  private createdObjectUrls = new Set<string>();
  private disposed = false;

  constructor(
    onUpdate: (item: FileTransferItem) => void,
    options: FileTransferControllerOptions = {}
  ) {
    this.onUpdate = onUpdate;
    this.ackTimeoutMs = options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS;
    this.getChannelForPeer = options.getChannelForPeer;
  }

  /**
   * Queues a file for serialized delivery to each connected peer on its dedicated `transfer` channel.
   * Multiple rapid calls for the same peer never interleave chunks.
   */
  public async sendFileToPeers(
    file: File,
    channelsByPeer: Map<string, RTCDataChannel>
  ): Promise<void> {
    if (this.disposed) {
      throw new Error("FileTransferController is disposed");
    }
    if (file.size > MAX_TRANSFER_FILE_BYTES) {
      throw new Error("File size exceeds 512 MiB limit");
    }

    const rawBuffer = await file.arrayBuffer();
    const digest = await sha256Hex(rawBuffer);
    const transferId = `ft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const tasks: Promise<void>[] = [];
    for (const [peerId, dc] of channelsByPeer.entries()) {
      if (dc.readyState !== "open") continue;

      const item: FileTransferItem = {
        id: `${transferId}_${peerId}`,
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
        if (this.disposed || dc.readyState !== "open") {
          throw new Error("Transfer channel closed during send");
        }
        await waitForBufferDrain(dc);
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

      await waitForBufferDrain(dc);
      const ackPromise = this.registerAckWaiter(ackKey, peerId, item);

      const finish: TransferEndWire = { type: "transfer_end", id: transferId };
      dc.send(JSON.stringify(finish));

      // Do NOT mark verified until receiver confirms SHA-256 & save via transfer_ack
      item.status = "awaiting_ack";
      this.onUpdate({ ...item });

      const ack = await ackPromise;
      if (ack.status === "verified") {
        item.status = "verified";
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

  public handleIncoming(
    peerId: string,
    data: string | ArrayBuffer,
    replyChannel?: RTCDataChannel | null
  ): void {
    if (this.disposed) return;

    const dc = replyChannel ?? this.getChannelForPeer?.(peerId) ?? null;

    if (typeof data === "string") {
      let parsed: TransferControlWire;
      try {
        parsed = JSON.parse(data) as TransferControlWire;
      } catch {
        return;
      }

      if (parsed.type === "transfer_begin") {
        this.startIncoming(peerId, parsed, dc);
      } else if (parsed.type === "transfer_end") {
        this.finishIncoming(peerId, parsed.id, dc);
      } else if (parsed.type === "transfer_ack") {
        this.handleIncomingAck(peerId, parsed);
      }
      return;
    }

    const decoded = decodeTransferChunk(data);
    if (!decoded) return;

    const key = `${peerId}:${decoded.transferId}`;
    const session = this.incomingByKey.get(key);
    if (!session || session.aborted) return;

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
      session.receivedBytes > MAX_TRANSFER_FILE_BYTES
    ) {
      this.abortSession(session, "Size limit exceeded", dc);
      return;
    }

    if (session.useTauriDisk) {
      const chunkBuf = decoded.payload;
      session.writeChain = session.writeChain.then(async () => {
        if (session.aborted) return;
        await invoke("transfer_receive_chunk", chunkBuf, {
          headers: { "x-transfer-id": session.key },
        });
      });
    } else {
      session.chunks.push(decoded.payload);
    }

    this.onUpdate({
      id: session.id,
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
    if (!waiter) return;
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

  private startIncoming(
    peerId: string,
    begin: TransferBeginWire,
    replyChannel: RTCDataChannel | null
  ): void {
    if (!begin.id || begin.size < 0 || begin.size > MAX_TRANSFER_FILE_BYTES) {
      this.sendAck(replyChannel, begin.id || "unknown", "failed", {
        error: "Invalid file size or transfer ID",
      });
      return;
    }
    const key = `${peerId}:${begin.id}`;
    if (this.incomingByKey.has(key)) {
      this.sendAck(replyChannel, begin.id, "failed", {
        error: "Duplicate active transfer ID",
      });
      return;
    }

    const useTauriDisk = isTauriRuntime();
    const session: IncomingSession = {
      key,
      id: begin.id,
      peerId,
      name: begin.name,
      size: begin.size,
      expectedSha256: begin.sha256.toLowerCase(),
      mime: begin.mime || "application/octet-stream",
      receivedBytes: 0,
      expectedSeq: 0,
      useTauriDisk,
      chunks: [],
      writeChain: Promise.resolve(),
      replyChannel,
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
    this.onUpdate({
      id: session.id,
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
    if (!session || session.aborted) return;
    this.incomingByKey.delete(key);

    const dc = replyChannel ?? session.replyChannel ?? this.getChannelForPeer?.(peerId) ?? null;

    void session.writeChain
      .then(async () => {
        if (session.aborted || this.disposed) return;

        if (session.useTauriDisk) {
          const res = await invoke<{
            saved_path: string;
            bytes_written: number;
            sha256: string;
          }>("transfer_receive_finish", { transferId: session.key });

          this.sendAck(dc, session.id, "verified", { sha256: res.sha256 });
          this.onUpdate({
            id: session.id,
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
        if (blob.size !== session.size || actualSha !== session.expectedSha256) {
          throw new Error("SHA-256 verification failed");
        }
        const downloadUrl = URL.createObjectURL(blob);
        this.createdObjectUrls.add(downloadUrl);

        this.sendAck(dc, session.id, "verified", { sha256: actualSha });
        this.onUpdate({
          id: session.id,
          direction: "receive",
          peerId,
          name: session.name,
          size: session.size,
          transferred: blob.size,
          sha256: actualSha,
          status: "verified",
          downloadUrl,
        });
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        if (session.useTauriDisk) {
          void invoke("transfer_receive_abort", { transferId: session.key }).catch(() => {});
        }
        session.chunks = [];
        this.sendAck(dc, session.id, "failed", { error: msg });
        this.onUpdate({
          id: session.id,
          direction: "receive",
          peerId,
          name: session.name,
          size: session.size,
          transferred: session.receivedBytes,
          sha256: session.expectedSha256,
          status: "failed",
          error: msg,
        });
      });
  }

  private abortSession(
    session: IncomingSession,
    reason: string,
    replyChannel?: RTCDataChannel | null
  ): void {
    if (session.aborted) return;
    session.aborted = true;
    this.incomingByKey.delete(session.key);
    session.chunks = [];

    if (session.useTauriDisk) {
      void invoke("transfer_receive_abort", { transferId: session.key }).catch(() => {});
    }
    const dc = replyChannel ?? session.replyChannel ?? this.getChannelForPeer?.(session.peerId) ?? null;
    this.sendAck(dc, session.id, "failed", { error: reason });

    this.onUpdate({
      id: session.id,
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

  /**
   * P2-04: Aborts all in-flight transfers for a peer that disconnected, left, or restarted.
   */
  public handlePeerDisconnected(peerId: string, reason = "Peer disconnected"): void {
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

  /**
   * P2-04: Cleans up every active transfer, timer, temp .part file, and ObjectURL.
   */
  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;

    const peerIds = new Set<string>();
    for (const s of this.incomingByKey.values()) peerIds.add(s.peerId);
    for (const w of this.pendingAcks.values()) peerIds.add(w.peerId);
    for (const peerId of peerIds) {
      this.handlePeerDisconnected(peerId, "Session ended");
    }

    this.sendQueuesByPeer.clear();
    for (const url of this.createdObjectUrls) {
      try {
        URL.revokeObjectURL(url);
      } catch {
        // ignore
      }
    }
    this.createdObjectUrls.clear();
  }
}
