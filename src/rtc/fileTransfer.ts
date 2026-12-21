import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "../media/platformMedia";

export const TRANSFER_CHUNK_BYTES = 32 * 1024;
export const MAX_TRANSFER_FILE_BYTES = 512 * 1024 * 1024;
const HIGH_WATER_MARK = 512 * 1024;

export interface FileTransferItem {
  id: string;
  direction: "send" | "receive";
  peerId: string;
  name: string;
  size: number;
  transferred: number;
  sha256: string;
  status: "transferring" | "verified" | "failed";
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
  id: string;
  peerId: string;
  name: string;
  size: number;
  expectedSha256: string;
  mime: string;
  receivedBytes: number;
  useTauriDisk: boolean;
  chunks: ArrayBuffer[];
  writeChain: Promise<void>;
}

export class FileTransferController {
  private readonly onUpdate: (item: FileTransferItem) => void;
  private incomingByPeer = new Map<string, IncomingSession>();

  constructor(onUpdate: (item: FileTransferItem) => void) {
    this.onUpdate = onUpdate;
  }

  public async sendFileToPeers(
    file: File,
    channelsByPeer: Map<string, RTCDataChannel>
  ): Promise<void> {
    if (file.size > MAX_TRANSFER_FILE_BYTES) {
      throw new Error("File size exceeds 512 MiB limit");
    }
    const rawBuffer = await file.arrayBuffer();
    const digest = await sha256Hex(rawBuffer);
    const transferId = `ft_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const tasks: Promise<void>[] = [];
    for (const [peerId, dc] of channelsByPeer.entries()) {
      if (dc.readyState !== "open") continue;
      tasks.push(this.sendToSinglePeer(peerId, dc, transferId, file, rawBuffer, digest));
    }
    await Promise.all(tasks);
  }

  private async sendToSinglePeer(
    peerId: string,
    dc: RTCDataChannel,
    id: string,
    file: File,
    rawBuffer: ArrayBuffer,
    sha256: string
  ): Promise<void> {
    const item: FileTransferItem = {
      id: `${id}_${peerId}`,
      direction: "send",
      peerId,
      name: file.name,
      size: file.size,
      transferred: 0,
      sha256,
      status: "transferring",
    };
    this.onUpdate({ ...item });

    try {
      const begin: TransferBeginWire = {
        type: "transfer_begin",
        id,
        name: file.name,
        size: file.size,
        sha256,
        mime: file.type || "application/octet-stream",
      };
      dc.send(JSON.stringify(begin));

      for (let offset = 0; offset < rawBuffer.byteLength; offset += TRANSFER_CHUNK_BYTES) {
        await waitForBufferDrain(dc);
        const end = Math.min(offset + TRANSFER_CHUNK_BYTES, rawBuffer.byteLength);
        dc.send(rawBuffer.slice(offset, end));
        item.transferred = end;
        this.onUpdate({ ...item });
      }

      await waitForBufferDrain(dc);
      const finish: TransferEndWire = { type: "transfer_end", id };
      dc.send(JSON.stringify(finish));

      item.status = "verified";
      this.onUpdate({ ...item });
    } catch (err) {
      item.status = "failed";
      item.error = err instanceof Error ? err.message : String(err);
      this.onUpdate({ ...item });
    }
  }

  public handleIncoming(peerId: string, data: string | ArrayBuffer): void {
    if (typeof data === "string") {
      let parsed: TransferBeginWire | TransferEndWire;
      try {
        parsed = JSON.parse(data) as TransferBeginWire | TransferEndWire;
      } catch {
        return;
      }

      if (parsed.type === "transfer_begin") {
        this.startIncoming(peerId, parsed);
      } else if (parsed.type === "transfer_end") {
        this.finishIncoming(peerId, parsed.id);
      }
      return;
    }

    const session = this.incomingByPeer.get(peerId);
    if (!session) return;

    const chunk = data;
    session.receivedBytes += chunk.byteLength;
    if (session.receivedBytes > session.size || session.receivedBytes > MAX_TRANSFER_FILE_BYTES) {
      this.abortIncoming(peerId, "Size limit exceeded");
      return;
    }

    if (session.useTauriDisk) {
      session.writeChain = session.writeChain.then(async () => {
        await invoke("transfer_receive_chunk", chunk, {
          headers: { "x-transfer-id": session.id },
        });
      });
    } else {
      session.chunks.push(chunk);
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

  private startIncoming(peerId: string, begin: TransferBeginWire): void {
    if (begin.size < 0 || begin.size > MAX_TRANSFER_FILE_BYTES) return;
    const useTauriDisk = isTauriRuntime();

    const session: IncomingSession = {
      id: begin.id,
      peerId,
      name: begin.name,
      size: begin.size,
      expectedSha256: begin.sha256.toLowerCase(),
      mime: begin.mime || "application/octet-stream",
      receivedBytes: 0,
      useTauriDisk,
      chunks: [],
      writeChain: Promise.resolve(),
    };

    if (useTauriDisk) {
      session.writeChain = invoke("transfer_receive_begin", {
        req: {
          transfer_id: begin.id,
          file_name: begin.name,
          expected_size: begin.size,
          expected_sha256: begin.sha256,
        },
      }).then(() => {});
    }

    this.incomingByPeer.set(peerId, session);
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

  private finishIncoming(peerId: string, transferId: string): void {
    const session = this.incomingByPeer.get(peerId);
    if (!session || session.id !== transferId) return;
    this.incomingByPeer.delete(peerId);

    void session.writeChain
      .then(async () => {
        if (session.useTauriDisk) {
          const res = await invoke<{
            saved_path: string;
            bytes_written: number;
            sha256: string;
          }>("transfer_receive_finish", { transferId: session.id });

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
        const actualSha = await sha256Hex(await blob.arrayBuffer());
        if (blob.size !== session.size || actualSha !== session.expectedSha256) {
          throw new Error("SHA-256 verification failed");
        }
        const downloadUrl = URL.createObjectURL(blob);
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
        if (session.useTauriDisk) {
          void invoke("transfer_receive_abort", { transferId: session.id }).catch(() => {});
        }
        this.onUpdate({
          id: session.id,
          direction: "receive",
          peerId,
          name: session.name,
          size: session.size,
          transferred: session.receivedBytes,
          sha256: session.expectedSha256,
          status: "failed",
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  private abortIncoming(peerId: string, reason: string): void {
    const session = this.incomingByPeer.get(peerId);
    if (!session) return;
    this.incomingByPeer.delete(peerId);
    if (session.useTauriDisk) {
      void invoke("transfer_receive_abort", { transferId: session.id }).catch(() => {});
    }
    this.onUpdate({
      id: session.id,
      direction: "receive",
      peerId,
      name: session.name,
      size: session.size,
      transferred: session.receivedBytes,
      sha256: session.expectedSha256,
      status: "failed",
      error: reason,
    });
  }
}
