import { afterEach, describe, expect, it, vi } from "vitest";

const mockTauriInvoke = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => mockTauriInvoke(...args),
}));
import { CallMediaController } from "../media/callMediaController";
import {
  FileTransferController,
  encodeTransferChunk,
  parseTransferControlWire,
  type FileTransferItem,
} from "./fileTransfer";
import {
  disposeOwnedFileTransferController,
  installOwnedFileTransferController,
} from "./fileTransferOwnership";

class LinkedChannelPair {
  public a: MockTransferChannel;
  public b: MockTransferChannel;

  constructor() {
    this.a = new MockTransferChannel();
    this.b = new MockTransferChannel();
    this.a.peer = this.b;
    this.b.peer = this.a;
  }
}

class MockTransferChannel {
  public readyState: RTCDataChannelState = "open";
  public bufferedAmount = 0;
  public peer: MockTransferChannel | null = null;
  public onDeliver: ((data: string | ArrayBuffer) => void) | null = null;
  public sentBinaryFrames = 0;
  public sentBinaryBytes = 0;
  private listeners = new Map<string, Set<() => void>>();

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== "open") {
      throw new Error("Channel not open");
    }
    if (data instanceof ArrayBuffer) {
      this.sentBinaryFrames += 1;
      this.sentBinaryBytes += data.byteLength;
    }
    const target = this.peer;
    if (target && target.readyState === "open") {
      queueMicrotask(() => {
        if (target.readyState === "open") {
          target.onDeliver?.(data);
        }
      });
    }
  }

  close(): void {
    this.readyState = "closed";
    for (const fn of this.listeners.get("close") ?? []) fn();
  }

  addEventListener(type: string, fn: () => void): void {
    const set = this.listeners.get(type) ?? new Set();
    set.add(fn);
    this.listeners.set(type, set);
  }

  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
}

function makeFakeFile(name: string, content: string): File {
  const bytes = new TextEncoder().encode(content);
  return {
    name,
    size: bytes.byteLength,
    type: "text/plain",
    arrayBuffer: async () => bytes.buffer.slice(0),
  } as unknown as File;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  mockTauriInvoke.mockReset();
  if (typeof globalThis !== "undefined" && "window" in globalThis) {
    delete (globalThis as unknown as { window?: Record<string, unknown> }).window;
  }
});

describe("FileTransferController (v0.2.19 full hardening suite)", () => {
  it("completes transfer_accept -> chunks -> SHA-256 ACK and serializes multiple files without mixing", async () => {
    let urlSeq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:mock-${++urlSeq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const pair = new LinkedChannelPair();
    const senderLog: Array<{ id: string; name: string; status: string }> = [];
    const receiverMap = new Map<string, FileTransferItem>();

    const sender = new FileTransferController(
      (item) => senderLog.push({ id: item.id, name: item.name, status: item.status }),
      { ackTimeoutMs: 5000 }
    );
    const receiver = new FileTransferController(
      (item) => receiverMap.set(item.id, item),
      { getChannelForPeer: () => pair.b as unknown as RTCDataChannel }
    );

    pair.a.onDeliver = (data) => sender.handleIncoming("peer_b", data);
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", pair.a as unknown as RTCDataChannel],
    ]);

    const file1 = makeFakeFile("alpha.txt", "A".repeat(40_000));
    const file2 = makeFakeFile("beta.txt", "B".repeat(45_000));

    await Promise.all([
      sender.sendFileToPeers(file1, channels),
      sender.sendFileToPeers(file2, channels),
    ]);

    for (const fname of ["alpha.txt", "beta.txt"]) {
      const states = senderLog.filter((e) => e.name === fname).map((e) => e.status);
      expect(states).toContain("awaiting_ack");
      expect(states[states.length - 1]).toBe("verified");
    }

    const received = Array.from(receiverMap.values());
    expect(received.length).toBe(2);
    expect(received.every((r) => r.status === "verified")).toBe(true);

    sender.dispose();
    receiver.dispose();
  });

  it("P2-01 (v0.2.9): stops BEFORE sending any binary chunks when receiver rejects transfer_begin", async () => {
    const pair = new LinkedChannelPair();
    const senderItems = new Map<string, FileTransferItem>();
    const receiverItems = new Map<string, FileTransferItem>();

    const sender = new FileTransferController(
      (item) => senderItems.set(item.id, item),
      { acceptTimeoutMs: 5000, ackTimeoutMs: 5000 }
    );
    // Receiver has a 1000-byte total quota -> 100,000-byte file MUST be rejected upfront
    const receiver = new FileTransferController(
      (item) => receiverItems.set(item.id, item),
      {
        maxTotalBytesPerPeer: 1000,
        maxWebRetainedBlobBytes: 1000,
        getChannelForPeer: () => pair.b as unknown as RTCDataChannel,
      }
    );

    pair.a.onDeliver = (data) => sender.handleIncoming("peer_b", data);
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", pair.a as unknown as RTCDataChannel],
    ]);
    await sender.sendFileToPeers(makeFakeFile("huge.txt", "X".repeat(100_000)), channels);

    // ZERO binary chunks sent over the wire, and sender gets receiver's exact error (NOT ACK timeout)
    expect(pair.a.sentBinaryFrames).toBe(0);
    expect(pair.a.sentBinaryBytes).toBe(0);
    const sFinal = Array.from(senderItems.values())[0];
    expect(sFinal.status).toBe("failed");
    expect(sFinal.error).toContain("quota");

    sender.dispose();
    receiver.dispose();
  });

  it("P2-02 & P2-05: rejects single file exceeding maxWebRetainedBlobBytes and NEVER deletes unsaved files silently", async () => {
    const revoked: string[] = [];
    let urlSeq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:keep-${++urlSeq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((u) => revoked.push(u));

    const pair = new LinkedChannelPair();
    const senderItems = new Map<string, FileTransferItem>();
    const receiverItems = new Map<string, FileTransferItem>();

    const sender = new FileTransferController((item) => senderItems.set(item.id, item));
    // Strict 10-byte Web retention budget
    const receiver = new FileTransferController((item) => receiverItems.set(item.id, item), {
      maxWebRetainedBlobBytes: 10,
      getChannelForPeer: () => pair.b as unknown as RTCDataChannel,
    });

    pair.a.onDeliver = (data) => sender.handleIncoming("peer_b", data);
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", pair.a as unknown as RTCDataChannel],
    ]);

    // 1. Single file > 10 bytes (12 bytes) MUST be rejected immediately (fixes single-file boundary bug)
    await sender.sendFileToPeers(makeFakeFile("too_big.txt", "123456789012"), channels);
    expect(pair.a.sentBinaryFrames).toBe(0);
    expect(Array.from(senderItems.values())[0].status).toBe("failed");

    // 2. First valid file (6 bytes <= 10) succeeds and stays downloadable
    await sender.sendFileToPeers(makeFakeFile("first.txt", "123456"), channels);
    const firstRec = Array.from(receiverItems.values()).find((i) => i.name === "first.txt")!;
    expect(firstRec.status).toBe("verified");
    expect(firstRec.downloadUrl).toBe("blob:keep-1");

    // 3. Second 6-byte file (6 + 6 = 12 > 10) MUST be rejected rather than silently deleting first.txt!
    await sender.sendFileToPeers(makeFakeFile("second.txt", "abcdef"), channels);
    const secondSend = Array.from(senderItems.values()).find((i) => i.name === "second.txt")!;
    expect(secondSend.status).toBe("failed");
    expect(secondSend.error).toContain("memory budget full");
    expect(revoked).toEqual([]); // first.txt was NOT evicted!

    // 4. User marks saved and explicitly releases first.txt -> memory freed, third file now succeeds!
    receiver.markDownloadStarted(firstRec.id);
    expect(receiverItems.get(firstRec.id)?.status).toBe("download_started");

    receiver.releaseDownloadUrl(firstRec.id);
    expect(receiverItems.get(firstRec.id)?.status).toBe("released");
    expect(receiverItems.get(firstRec.id)?.downloadUrl).toBeUndefined();
    expect(revoked).toEqual(["blob:keep-1"]);

    await sender.sendFileToPeers(makeFakeFile("third.txt", "uvwxyz"), channels);
    const thirdRec = Array.from(receiverItems.values()).find((i) => i.name === "third.txt")!;
    expect(thirdRec.status).toBe("verified");

    sender.dispose();
    receiver.dispose();
  });

  it("rejects receiver ACK when SHA-256 does not match the sent file digest", async () => {
    const pair = new LinkedChannelPair();
    const senderItems = new Map<string, FileTransferItem>();

    const sender = new FileTransferController(
      (item) => senderItems.set(item.id, item),
      { acceptTimeoutMs: 5000, ackTimeoutMs: 5000 }
    );
    pair.a.onDeliver = (data) => sender.handleIncoming("peer_b", data);

    let capturedId = "";
    pair.b.onDeliver = (data) => {
      if (typeof data === "string") {
        const parsed = JSON.parse(data) as { type: string; id: string };
        if (parsed.type === "transfer_begin") {
          capturedId = parsed.id;
          pair.b.send(JSON.stringify({ type: "transfer_accept", id: capturedId, accepted: true }));
        } else if (parsed.type === "transfer_end") {
          pair.b.send(
            JSON.stringify({
              type: "transfer_ack",
              id: capturedId,
              status: "verified",
              sha256: "0".repeat(64),
            })
          );
        }
      }
    };

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", pair.a as unknown as RTCDataChannel],
    ]);
    await sender.sendFileToPeers(makeFakeFile("doc.txt", "Genuine content"), channels);

    const finalItem = Array.from(senderItems.values())[0];
    expect(finalItem.status).toBe("failed");
    expect(finalItem.error).toContain("SHA-256 mismatch");

    sender.dispose();
  });

  it("assigns distinct UI IDs when two different peers use the exact same transferId", () => {
    const items = new Map<string, FileTransferItem>();
    const receiver = new FileTransferController((item) => items.set(item.id, item));

    const sha = "a".repeat(64);
    receiver.handleIncoming(
      "peer_a",
      JSON.stringify({
        type: "transfer_begin",
        id: "same",
        name: "peer_a.txt",
        size: 10,
        sha256: sha,
        mime: "text/plain",
      })
    );
    receiver.handleIncoming(
      "peer_b",
      JSON.stringify({
        type: "transfer_begin",
        id: "same",
        name: "peer_b.txt",
        size: 10,
        sha256: sha,
        mime: "text/plain",
      })
    );

    expect(items.size).toBe(2);
    expect(items.get("receive:peer_a:same")?.name).toBe("peer_a.txt");
    expect(items.get("receive:peer_b:same")?.name).toBe("peer_b.txt");

    receiver.dispose();
  });

  it("safely ignores malformed/null/invalid transfer control messages without throwing", () => {
    const items: FileTransferItem[] = [];
    const receiver = new FileTransferController((item) => items.push(item));

    const invalidInputs = [
      "null",
      "123",
      "[]",
      "{}",
      '{"type":"transfer_begin","id":"../bad","name":"a.txt","size":10,"sha256":"' + "a".repeat(64) + '"}',
      '{"type":"transfer_begin","id":"ok1","name":"","size":10,"sha256":"' + "a".repeat(64) + '"}',
      '{"type":"transfer_begin","id":"ok2","name":"a.txt","size":-5,"sha256":"' + "a".repeat(64) + '"}',
      '{"type":"transfer_begin","id":"ok3","name":"a.txt","size":10,"sha256":"not-a-sha"}',
      '{"type":"transfer_accept","id":"ok4","accepted":"yes"}',
      '{"type":"transfer_ack","id":"ok4","status":"unknown"}',
      "not json at all",
    ];

    for (const raw of invalidInputs) {
      expect(parseTransferControlWire(raw)).toBeNull();
      expect(() => receiver.handleIncoming("peer_x", raw)).not.toThrow();
    }
    expect(items.length).toBe(0);
    receiver.dispose();
  });

  it("P2-05: enforces maxChunksPerFile and maxOutboundQueueBytes limits", async () => {
    // 1. maxChunksPerFile enforcement
    const recItems = new Map<string, FileTransferItem>();
    const receiver = new FileTransferController((item) => recItems.set(item.id, item), {
      maxChunksPerFile: 2,
    });
    receiver.handleIncoming(
      "peer_a",
      JSON.stringify({
        type: "transfer_begin",
        id: "chunk_cap",
        name: "many.bin",
        size: 100,
        sha256: "c".repeat(64),
      })
    );
    receiver.handleIncoming("peer_a", encodeTransferChunk("chunk_cap", 0, new Uint8Array([1]).buffer));
    receiver.handleIncoming("peer_a", encodeTransferChunk("chunk_cap", 1, new Uint8Array([2]).buffer));
    receiver.handleIncoming("peer_a", encodeTransferChunk("chunk_cap", 2, new Uint8Array([3]).buffer));
    expect(recItems.get("receive:peer_a:chunk_cap")?.status).toBe("failed");
    expect(recItems.get("receive:peer_a:chunk_cap")?.error).toContain("chunk count");
    receiver.dispose();

    // 2. maxOutboundQueueBytes enforcement
    const dc = new MockTransferChannel();
    const sender = new FileTransferController(() => {}, { maxOutboundQueueBytes: 10 });
    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", dc as unknown as RTCDataChannel],
    ]);
    await expect(
      sender.sendFileToPeers(makeFakeFile("over_queue.bin", "12345678901"), channels)
    ).rejects.toThrow("Outbound file transfer queue volume limit");
    sender.dispose();
  });

  it("disposing during async finalizing cancels ObjectURL creation and prevents post-dispose verified updates", async () => {
    const createUrlSpy = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:leaked");
    const items = new Map<string, FileTransferItem>();
    const receiver = new FileTransferController((item) => items.set(item.id, item));

    const payload = new TextEncoder().encode("finalize-me");
    const hashBuf = await crypto.subtle.digest("SHA-256", payload);
    const sha = Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    receiver.handleIncoming(
      "peer_a",
      JSON.stringify({
        type: "transfer_begin",
        id: "tx_fin",
        name: "fin.txt",
        size: payload.byteLength,
        sha256: sha,
        mime: "text/plain",
      })
    );
    receiver.handleIncoming(
      "peer_a",
      encodeTransferChunk("tx_fin", 0, payload.buffer.slice(0))
    );

    receiver.handleIncoming(
      "peer_a",
      JSON.stringify({ type: "transfer_end", id: "tx_fin" })
    );
    expect(receiver.activeIncomingCount).toBe(1);
    receiver.dispose();
    expect(receiver.activeIncomingCount).toBe(0);

    await new Promise((r) => setTimeout(r, 20));
    expect(createUrlSpy).not.toHaveBeenCalled();
    expect(items.get("receive:peer_a:tx_fin")?.status).not.toBe("verified");
  });

  it("times out stalled send buffer after accept so peer send queue never deadlocks", async () => {
    let urlSeq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:recover-${++urlSeq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const pair = new LinkedChannelPair();
    pair.a.bufferedAmount = 1024 * 1024; // Stalled above HIGH_WATER_MARK

    const items = new Map<string, FileTransferItem>();
    const receiverItems = new Map<string, FileTransferItem>();
    // Use real timers with a short 50ms drain timeout to avoid fake-timer vs Node WebCrypto threadpool races
    const sender = new FileTransferController((item) => items.set(item.id, item), {
      acceptTimeoutMs: 2000,
      ackTimeoutMs: 2000,
      sendDrainTimeoutMs: 50,
    });
    const receiver = new FileTransferController(
      (item) => receiverItems.set(item.id, item),
      { getChannelForPeer: () => pair.b as unknown as RTCDataChannel }
    );

    pair.a.onDeliver = (data) => sender.handleIncoming("peer_b", data);
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", pair.a as unknown as RTCDataChannel],
    ]);

    // 1. First transfer stalls after accept and times out cleanly (~50ms)
    await sender.sendFileToPeers(makeFakeFile("stall.bin", "hello"), channels);
    const stalled = Array.from(items.values()).find((i) => i.name === "stall.bin")!;
    expect(stalled.status).toBe("failed");
    expect(stalled.error).toContain("stalled");

    // 2. Once buffer drains, a subsequent file to the same peer succeeds (queue is NOT deadlocked)
    pair.a.bufferedAmount = 0;
    await sender.sendFileToPeers(makeFakeFile("after_stall.bin", "recovered"), channels);
    const recovered = Array.from(items.values()).find((i) => i.name === "after_stall.bin")!;
    expect(recovered.status).toBe("verified");

    sender.dispose();
    receiver.dispose();
  });
  it("P2-02 (v0.2.11): rejects reuse of an already-completed transferId with zero ObjectURL leaks or byte drift", async () => {
    const revoked: string[] = [];
    let urlSeq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:uniq-${++urlSeq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((u) => revoked.push(u));

    const pair = new LinkedChannelPair();
    const receiverItems = new Map<string, FileTransferItem>();
    const receiver = new FileTransferController(
      (item) => receiverItems.set(item.id, item),
      { getChannelForPeer: () => pair.b as unknown as RTCDataChannel }
    );

    const replies: Array<{ type: string; accepted?: boolean; error?: string }> = [];
    pair.a.onDeliver = (data) => {
      if (typeof data === "string") {
        replies.push(JSON.parse(data));
      }
    };
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    const payload = new Uint8Array([0x41]);
    const digest = await crypto.subtle.digest("SHA-256", payload);
    const sha = Array.from(new Uint8Array(digest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    // 1st transfer with id="dup_id"
    pair.a.send(JSON.stringify({ type: "transfer_begin", id: "dup_id", name: "a.bin", size: 1, sha256: sha, mime: "application/octet-stream" }));
    pair.a.send(encodeTransferChunk("dup_id", 0, payload.buffer.slice(0)));
    pair.a.send(JSON.stringify({ type: "transfer_end", id: "dup_id" }));
    await new Promise((r) => setTimeout(r, 25));

    expect(receiver.retainedBlobCount).toBe(1);
    expect(receiver.retainedBlobTotalBytes).toBe(1);
    expect(urlSeq).toBe(1);

    // 2nd transfer reusing the EXACT same id="dup_id" from same peer -> MUST be rejected immediately
    pair.a.send(JSON.stringify({ type: "transfer_begin", id: "dup_id", name: "b.bin", size: 1, sha256: sha, mime: "application/octet-stream" }));
    await new Promise((r) => setTimeout(r, 20));

    const rejectReply = replies.find((r) => r.type === "transfer_accept" && r.accepted === false);
    expect(rejectReply).toBeDefined();
    expect(rejectReply?.error).toContain("Duplicate");
    expect(urlSeq).toBe(1); // No second ObjectURL created/leaked
    expect(receiver.retainedBlobCount).toBe(1);
    expect(receiver.retainedBlobTotalBytes).toBe(1);

    // Releasing the single retained file drops retained bytes to EXACTLY 0
    receiver.releaseDownloadUrl("receive:peer_a:dup_id");
    expect(receiver.retainedBlobCount).toBe(0);
    expect(receiver.retainedBlobTotalBytes).toBe(0);
    expect(revoked).toEqual(["blob:uniq-1"]);

    receiver.dispose();
  });

  it("P2-03 (v0.2.11): caps 55 empty (0-byte) files at maxRetainedWebFiles so memory & history stay bounded", async () => {
    let urlSeq = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:empty-${++urlSeq}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});

    const pair = new LinkedChannelPair();
    const receiverItems = new Map<string, FileTransferItem>();
    const receiver = new FileTransferController(
      (item) => receiverItems.set(item.id, item),
      { maxRetainedWebFiles: 20, getChannelForPeer: () => pair.b as unknown as RTCDataChannel }
    );
    const rejected: string[] = [];
    pair.a.onDeliver = (data) => {
      if (typeof data === "string") {
        const msg = JSON.parse(data) as { type: string; accepted?: boolean; id: string };
        if (msg.type === "transfer_accept" && msg.accepted === false) {
          rejected.push(msg.id);
        }
      }
    };
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    const emptyDigest = await crypto.subtle.digest("SHA-256", new ArrayBuffer(0));
    const emptySha = Array.from(new Uint8Array(emptyDigest))
      .map((b) => b.toString(16).padStart(2, "0"))
      .join("");

    for (let i = 0; i < 55; i++) {
      const id = `empty_${i}`;
      pair.a.send(JSON.stringify({ type: "transfer_begin", id, name: `e${i}.txt`, size: 0, sha256: emptySha, mime: "text/plain" }));
      pair.a.send(JSON.stringify({ type: "transfer_end", id }));
      await new Promise((r) => setTimeout(r, 2));
    }
    await new Promise((r) => setTimeout(r, 30));

    expect(receiver.retainedBlobCount).toBe(20);
    expect(rejected.length).toBe(35);

    receiver.dispose();
  });

  it("P2-05 (v0.2.11): accepts a 300 MiB file (> old 256 MiB cap, <= 512 MiB spec) via streaming file.slice()", async () => {
    const size300MiB = 300 * 1024 * 1024;
    const zeroChunk = new Uint8Array(1024 * 1024).buffer;

    // Lightweight virtual 300 MiB File mock (uses O(1 MiB) RAM via slice())
    const virtual300MiBFile = {
      name: "video_300mb.bin",
      size: size300MiB,
      type: "application/octet-stream",
      slice(start = 0, end = size300MiB) {
        const len = Math.max(0, Math.min(end, size300MiB) - Math.max(0, start));
        return {
          arrayBuffer: async () =>
            len === zeroChunk.byteLength ? zeroChunk : new ArrayBuffer(len),
        };
      },
      arrayBuffer: async () => {
        throw new Error("Must NOT load whole 300 MiB file into memory via file.arrayBuffer()");
      },
    } as unknown as File;

    const pair = new LinkedChannelPair();
    const senderItems = new Map<string, FileTransferItem>();
    const sender = new FileTransferController((item) => senderItems.set(item.id, item), {
      acceptTimeoutMs: 5000,
    });

    // Receiver immediately declines after receiving transfer_begin so test finishes in milliseconds
    let beginSeenSize = 0;
    let beginSeenSha = "";
    pair.a.onDeliver = (data) => sender.handleIncoming("peer_b", data);
    pair.b.onDeliver = (data) => {
      if (typeof data === "string") {
        const msg = JSON.parse(data) as { type: string; id: string; size?: number; sha256?: string };
        if (msg.type === "transfer_begin") {
          beginSeenSize = msg.size ?? 0;
          beginSeenSha = msg.sha256 ?? "";
          pair.b.send(
            JSON.stringify({
              type: "transfer_accept",
              id: msg.id,
              accepted: false,
              error: "Declined by test receiver after verifying streaming begin",
            })
          );
        }
      }
    };

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", pair.a as unknown as RTCDataChannel],
    ]);

    // Must NOT throw outbound queue limit error (256 MiB bug fixed!)
    await sender.sendFileToPeers(virtual300MiBFile, channels);
    expect(beginSeenSize).toBe(size300MiB);
    expect(beginSeenSha).toMatch(/^[0-9a-f]{64}$/);
    expect(pair.a.sentBinaryFrames).toBe(0);

    sender.dispose();
  }, 30_000);
  it("P2-01 (v0.2.14): bounds failed incoming attempts, triggers peer cooldown, and caps seenIncomingKeys", async () => {
    const pair = new LinkedChannelPair();
    const replies: Array<{ type: string; id: string; accepted?: boolean; status?: string; error?: string }> = [];
    pair.a.onDeliver = (data) => {
      if (typeof data === "string") replies.push(JSON.parse(data));
    };

    const receiver = new FileTransferController(() => {}, {
      maxTotalIncomingFilesPerPeer: 3,
      maxIncomingAttemptsPerPeer: 4,
      maxConsecutiveFailuresPerPeer: 3,
      peerFailureCooldownMs: 60_000,
      maxSeenIncomingKeys: 10,
      getChannelForPeer: () => pair.b as unknown as RTCDataChannel,
    });
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    const wrongSha = "f".repeat(64);
    const badChunk = new Uint8Array([1, 2, 3, 4]).buffer;

    // Send 10 failing transfers in a row (corrupted SHA-256)
    for (let i = 0; i < 10; i++) {
      const id = `fail_${i}`;
      pair.a.send(
        JSON.stringify({
          type: "transfer_begin",
          id,
          name: `bad_${i}.bin`,
          size: 4,
          sha256: wrongSha,
          mime: "application/octet-stream",
        })
      );
      await new Promise((r) => setTimeout(r, 5));
      pair.a.send(encodeTransferChunk(id, 0, badChunk.slice(0)));
      pair.a.send(JSON.stringify({ type: "transfer_end", id }));
      await new Promise((r) => setTimeout(r, 10));
    }

    // After 3 consecutive failures, cooldown MUST block remaining 7 transfers at transfer_begin!
    expect(receiver.seenIncomingKeyCount).toBe(3);
    const cooldownRejects = replies.filter(
      (r) => r.type === "transfer_accept" && r.accepted === false && r.error?.includes("Temporarily blocked")
    );
    expect(cooldownRejects.length).toBe(7);

    receiver.dispose();
  });

  it("P2-02 (v0.2.14): native disk write failure immediately aborts transfer, notifies sender, and never leaks unhandled rejection", async () => {
    // Enable simulated Tauri runtime
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };

    let chunkCalls = 0;
    const abortedIds: string[] = [];
    mockTauriInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === "transfer_receive_begin") return { transfer_id: "ok" };
      if (cmd === "transfer_receive_chunk") {
        chunkCalls += 1;
        if (chunkCalls === 2) {
          throw new Error("No space left on device");
        }
        return chunkCalls * 32768;
      }
      if (cmd === "transfer_receive_abort") {
        abortedIds.push(String((payload as { transferId?: string })?.transferId ?? ""));
        return;
      }
      return {};
    });

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    const nodeProc = (
      globalThis as unknown as {
        process?: {
          on?: (event: string, listener: (reason: unknown) => void) => void;
          off?: (event: string, listener: (reason: unknown) => void) => void;
        };
      }
    ).process;
    nodeProc?.on?.("unhandledRejection", onUnhandled);

    try {
      const pair = new LinkedChannelPair();
      const senderItems = new Map<string, FileTransferItem>();
      const receiverItems = new Map<string, FileTransferItem>();

      const sender = new FileTransferController((i) => senderItems.set(i.id, i), {
        acceptTimeoutMs: 5000,
        ackTimeoutMs: 5000,
      });
      const receiver = new FileTransferController((i) => receiverItems.set(i.id, i), {
        getChannelForPeer: () => pair.b as unknown as RTCDataChannel,
      });

      pair.a.onDeliver = (data) => sender.handleIncoming("peer_b", data);
      pair.b.onDeliver = (data) =>
        receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

      const channels = new Map<string, RTCDataChannel>([
        ["peer_b", pair.a as unknown as RTCDataChannel],
      ]);

      // 1 MiB file = 32 chunks; disk fails on chunk #2 -> sender must abort early with disk error
      await sender.sendFileToPeers(makeFakeFile("diskfull.bin", "Z".repeat(1024 * 1024)), channels);
      await new Promise((r) => setTimeout(r, 30));

      const sFinal = Array.from(senderItems.values())[0];
      const rFinal = Array.from(receiverItems.values())[0];
      expect(rFinal.status).toBe("failed");
      expect(rFinal.error).toContain("No space left on device");
      expect(sFinal.status).toBe("failed");
      expect(sFinal.error).toContain("No space left on device");
      expect(abortedIds.length).toBeGreaterThanOrEqual(1);
      expect(unhandled).toEqual([]);

      // Also verify maxPendingDiskBytes overflow aborts immediately on stalled disk writes
      mockTauriInvoke.mockImplementation(async (cmd: string) => {
        if (cmd === "transfer_receive_begin") return { transfer_id: "slow" };
        if (cmd === "transfer_receive_chunk") return new Promise(() => {}); // Stalled disk write
        return {};
      });
      const slowItems = new Map<string, FileTransferItem>();
      const slowReceiver = new FileTransferController((i) => slowItems.set(i.id, i), {
        maxPendingDiskBytes: 10,
        getChannelForPeer: () => pair.b as unknown as RTCDataChannel,
      });
      slowReceiver.handleIncoming(
        "peer_a",
        JSON.stringify({
          type: "transfer_begin",
          id: "slow_tx",
          name: "slow.bin",
          size: 100,
          sha256: "a".repeat(64),
          mime: "application/octet-stream",
        })
      );
      await new Promise((r) => setTimeout(r, 10));
      slowReceiver.handleIncoming("peer_a", encodeTransferChunk("slow_tx", 0, new Uint8Array(8).buffer));
      slowReceiver.handleIncoming("peer_a", encodeTransferChunk("slow_tx", 1, new Uint8Array(8).buffer));
      expect(slowItems.get("receive:peer_a:slow_tx")?.status).toBe("failed");
      expect(slowItems.get("receive:peer_a:slow_tx")?.error).toContain("overflow");

      sender.dispose();
      receiver.dispose();
      slowReceiver.dispose();
    } finally {
      nodeProc?.off?.("unhandledRejection", onUnhandled);
    }
  });

  it("P2-03 (v0.2.14): disposing controller mid-SHA-256 calculation emits ZERO post-dispose UI updates", async () => {
    let releaseRead!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseRead = resolve;
    });

    const slowFile = {
      name: "big_cancel.bin",
      size: 2 * 1024 * 1024,
      type: "application/octet-stream",
      slice() {
        return {
          arrayBuffer: async () => {
            await gate;
            return new Uint8Array(1024 * 1024).buffer;
          },
        };
      },
    } as unknown as File;

    const updatesAfterDispose: FileTransferItem[] = [];
    let isDisposed = false;
    const sender = new FileTransferController((item) => {
      if (isDisposed) {
        updatesAfterDispose.push(item);
      }
    });

    const dc = new MockTransferChannel();
    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", dc as unknown as RTCDataChannel],
    ]);

    const sendPromise = sender.sendFileToPeers(slowFile, channels);
    await new Promise((r) => setTimeout(r, 10));

    // User leaves meeting while SHA-256 is mid-calculation
    isDisposed = true;
    sender.dispose();
    releaseRead();

    await sendPromise;
    await new Promise((r) => setTimeout(r, 20));
    expect(updatesAfterDispose).toEqual([]);
  });

  it("CI-02 (v0.2.14): completes full 512 MiB end-to-end streaming send -> receive -> SHA-256 verify -> save ACK", async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };

    const size512MiB = 512 * 1024 * 1024;
    const oneMiBPattern = new Uint8Array(1024 * 1024).fill(0x5a).buffer;
    const chunk32KiBPattern = new Uint8Array(32 * 1024).fill(0x5a).buffer;

    const virtual512MiBFile = {
      name: "full_512mib.bin",
      size: size512MiB,
      type: "application/octet-stream",
      slice(start = 0, end = size512MiB) {
        const len = Math.max(0, Math.min(end, size512MiB) - Math.max(0, start));
        return {
          arrayBuffer: async () => {
            if (len === oneMiBPattern.byteLength) return oneMiBPattern;
            if (len === chunk32KiBPattern.byteLength) return chunk32KiBPattern;
            return new Uint8Array(len).fill(0x5a).buffer;
          },
        };
      },
      arrayBuffer: async () => {
        throw new Error("Must NEVER call file.arrayBuffer() on 512 MiB file");
      },
    } as unknown as File;

    // Simulate Rust disk receiver hashing & accumulating exact bytes
    const { StreamingSha256 } = await import("./sha256");
    let rustHasher: InstanceType<typeof StreamingSha256> | null = null;
    let rustExpectedSha = "";
    let rustWritten = 0;

    mockTauriInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === "transfer_receive_begin") {
        const req = (payload as { req: { expected_sha256: string } }).req;
        rustExpectedSha = req.expected_sha256;
        rustHasher = new StreamingSha256();
        rustWritten = 0;
        return { transfer_id: "ok" };
      }
      if (cmd === "transfer_receive_chunk") {
        const buf = payload as ArrayBuffer;
        rustHasher?.update(buf);
        rustWritten += buf.byteLength;
        return rustWritten;
      }
      if (cmd === "transfer_receive_finish") {
        const digest = rustHasher!.digestHex();
        if (rustWritten !== size512MiB || digest !== rustExpectedSha) {
          throw new Error("Rust verify mismatch");
        }
        return {
          saved_path: "/downloads/full_512mib.bin",
          bytes_written: rustWritten,
          sha256: digest,
        };
      }
      return {};
    });

    const pair = new LinkedChannelPair();
    const senderItems = new Map<string, FileTransferItem>();
    const receiverItems = new Map<string, FileTransferItem>();

    const sender = new FileTransferController((i) => senderItems.set(i.id, i), {
      acceptTimeoutMs: 15_000,
      ackTimeoutMs: 30_000,
    });
    const receiver = new FileTransferController((i) => receiverItems.set(i.id, i), {
      getChannelForPeer: () => pair.b as unknown as RTCDataChannel,
    });

    pair.a.onDeliver = (data) => sender.handleIncoming("peer_b", data);
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", pair.a as unknown as RTCDataChannel],
    ]);

    await sender.sendFileToPeers(virtual512MiBFile, channels);

    const sFinal = Array.from(senderItems.values())[0];
    const rFinal = Array.from(receiverItems.values())[0];
    expect(sFinal.status).toBe("verified");
    expect(sFinal.transferred).toBe(size512MiB);
    expect(rFinal.status).toBe("saved");
    expect(rFinal.transferred).toBe(size512MiB);
    expect(rFinal.savedPath).toBe("/downloads/full_512mib.bin");
    expect(pair.a.sentBinaryFrames).toBe(16384); // 512 MiB / 32 KiB

    sender.dispose();
    receiver.dispose();
  }, 60_000);
  it("P2-01 (v0.2.16): delayed native transfer_receive_begin after dispose() fires compensating abort leaving 0 Rust orphans", async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };

    const rustActive = new Set<string>();
    const rustPreAborted = new Set<string>();
    let releaseBegin!: () => void;
    const beginGate = new Promise<void>((resolve) => {
      releaseBegin = resolve;
    });

    mockTauriInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === "transfer_receive_begin") {
        const id = (payload as { req: { transfer_id: string } }).req.transfer_id;
        await beginGate;
        // Simulate Rust WITHOUT pre_aborted (testing TS compensating abort) AND verify zero orphans
        rustActive.add(id);
        return { transfer_id: id };
      }
      if (cmd === "transfer_receive_abort") {
        const id = (payload as { transferId: string }).transferId;
        if (rustActive.has(id)) {
          rustActive.delete(id);
        } else {
          rustPreAborted.add(id);
        }
        return;
      }
      return {};
    });

    const receiver = new FileTransferController(() => {});
    receiver.handleIncoming(
      "peer_a",
      JSON.stringify({
        type: "transfer_begin",
        id: "late_begin_tx",
        name: "race.bin",
        size: 100,
        sha256: "a".repeat(64),
        mime: "application/octet-stream",
      })
    );

    // User leaves BEFORE transfer_receive_begin resolves
    receiver.dispose();
    expect(receiver.activeIncomingCount).toBe(0);
    expect(rustPreAborted.has("peer_a:late_begin_tx")).toBe(true);

    // Now the delayed begin resolves -> TS MUST send compensating transfer_receive_abort!
    releaseBegin();
    await new Promise((r) => setTimeout(r, 25));

    expect(rustActive.size).toBe(0);
  });

  it("P2-02 (v0.2.16): stalled transfer_receive_finish times out, frees concurrency slot, and sends failure ACK", async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };

    const abortedIds: string[] = [];
    mockTauriInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === "transfer_receive_begin") return { transfer_id: "ok" };
      if (cmd === "transfer_receive_chunk") return 4;
      if (cmd === "transfer_receive_finish") return new Promise(() => {}); // Hung forever!
      if (cmd === "transfer_receive_abort") {
        abortedIds.push(String((payload as { transferId?: string })?.transferId ?? ""));
        return;
      }
      return {};
    });

    const pair = new LinkedChannelPair();
    const acks: Array<{ type: string; status?: string; error?: string }> = [];
    pair.a.onDeliver = (data) => {
      if (typeof data === "string") acks.push(JSON.parse(data));
    };

    const receiverItems = new Map<string, FileTransferItem>();
    const receiver = new FileTransferController((i) => receiverItems.set(i.id, i), {
      finalizeTimeoutMs: 50,
      getChannelForPeer: () => pair.b as unknown as RTCDataChannel,
    });
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    pair.a.send(
      JSON.stringify({
        type: "transfer_begin",
        id: "hung_fin",
        name: "stuck.bin",
        size: 4,
        sha256: "b".repeat(64),
        mime: "application/octet-stream",
      })
    );
    await new Promise((r) => setTimeout(r, 15));
    pair.a.send(encodeTransferChunk("hung_fin", 0, new Uint8Array([1, 2, 3, 4]).buffer));
    pair.a.send(JSON.stringify({ type: "transfer_end", id: "hung_fin" }));

    // Wait past finalizeTimeoutMs (50ms)
    await new Promise((r) => setTimeout(r, 120));

    expect(receiver.activeIncomingCount).toBe(0); // Concurrency slot freed!
    expect(receiverItems.get("receive:peer_a:hung_fin")?.status).toBe("failed");
    expect(receiverItems.get("receive:peer_a:hung_fin")?.error).toContain("finalization timed out");
    expect(abortedIds).toContain("peer_a:hung_fin");
    expect(acks.some((a) => a.type === "transfer_ack" && a.status === "failed")).toBe(true);

    receiver.dispose();
  });

  it("CI-02 (v0.2.16): transfer_credit paces sender cleanly against a slow native disk without overflowing queue", async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };

    const { StreamingSha256 } = await import("./sha256");
    let hasher: InstanceType<typeof StreamingSha256> | null = null;
    let written = 0;

    mockTauriInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === "transfer_receive_begin") {
        hasher = new StreamingSha256();
        written = 0;
        return { transfer_id: "ok" };
      }
      if (cmd === "transfer_receive_chunk") {
        // Simulate slow disk write (4ms per 32KiB chunk)
        await new Promise((r) => setTimeout(r, 4));
        const buf = payload as ArrayBuffer;
        hasher?.update(buf);
        written += buf.byteLength;
        return written;
      }
      if (cmd === "transfer_receive_finish") {
        return {
          saved_path: "/slow_drive/paced.bin",
          bytes_written: written,
          sha256: hasher!.digestHex(),
        };
      }
      return {};
    });

    const pair = new LinkedChannelPair();
    const senderItems = new Map<string, FileTransferItem>();
    const receiverItems = new Map<string, FileTransferItem>();
    let creditMessagesSeen = 0;

    const sender = new FileTransferController((i) => senderItems.set(i.id, i), {
      acceptTimeoutMs: 5000,
      ackTimeoutMs: 10_000,
      sendDrainTimeoutMs: 5000,
    });
    // Small disk buffer (128 KiB -> windowBytes = 64 KiB) with 256 KiB file (8 chunks > 2x buffer)
    const receiver = new FileTransferController((i) => receiverItems.set(i.id, i), {
      maxPendingDiskBytes: 128 * 1024,
      maxPendingDiskChunks: 8,
      getChannelForPeer: () => pair.b as unknown as RTCDataChannel,
    });

    pair.a.onDeliver = (data) => {
      if (typeof data === "string" && data.includes('"transfer_credit"')) {
        creditMessagesSeen += 1;
      }
      sender.handleIncoming("peer_b", data);
    };
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", pair.a as unknown as RTCDataChannel],
    ]);

    await sender.sendFileToPeers(makeFakeFile("paced.bin", "P".repeat(256 * 1024)), channels);

    expect(creditMessagesSeen).toBeGreaterThanOrEqual(2);
    expect(Array.from(senderItems.values())[0].status).toBe("verified");
    expect(Array.from(receiverItems.values())[0].status).toBe("saved");

    sender.dispose();
    receiver.dispose();
  });
  it("P2-02 / CI (v0.2.19): slow native disk save exceeding sender base ackTimeoutMs succeeds cleanly via transfer_progress heartbeats", async () => {
    (globalThis as unknown as { window: Record<string, unknown> }).window = {
      __TAURI_INTERNALS__: {},
    };

    const { StreamingSha256 } = await import("./sha256");
    let hasher: InstanceType<typeof StreamingSha256> | null = null;
    let written = 0;

    mockTauriInvoke.mockImplementation(async (cmd: string, payload?: unknown) => {
      if (cmd === "transfer_receive_begin") {
        hasher = new StreamingSha256();
        written = 0;
        return { transfer_id: "ok" };
      }
      if (cmd === "transfer_receive_chunk") {
        const buf = payload as ArrayBuffer;
        hasher?.update(buf);
        written += buf.byteLength;
        return written;
      }
      if (cmd === "transfer_receive_finish") {
        // Takes 160ms (> sender's 60ms base ackTimeoutMs, < receiver's 600ms finalizeTimeoutMs)
        await new Promise((r) => setTimeout(r, 160));
        return {
          saved_path: "/slow_usb/report.bin",
          bytes_written: written,
          sha256: hasher!.digestHex(),
        };
      }
      return {};
    });

    const pair = new LinkedChannelPair();
    const senderItems = new Map<string, FileTransferItem>();
    const receiverItems = new Map<string, FileTransferItem>();
    let progressHeartbeats = 0;

    const sender = new FileTransferController((i) => senderItems.set(i.id, i), {
      acceptTimeoutMs: 2000,
      ackTimeoutMs: 60, // Shorter than 160ms save -> would FALSELY FAIL without transfer_progress!
      ackMaxWaitMs: 1000,
    });
    const receiver = new FileTransferController((i) => receiverItems.set(i.id, i), {
      finalizeTimeoutMs: 600,
      finalizeProgressIntervalMs: 20, // Emits progress heartbeat every 20ms during 160ms save
      getChannelForPeer: () => pair.b as unknown as RTCDataChannel,
    });

    pair.a.onDeliver = (data) => {
      if (typeof data === "string" && data.includes('"transfer_progress"')) {
        progressHeartbeats += 1;
      }
      sender.handleIncoming("peer_b", data);
    };
    pair.b.onDeliver = (data) =>
      receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", pair.a as unknown as RTCDataChannel],
    ]);

    await sender.sendFileToPeers(makeFakeFile("slow_save.bin", "S".repeat(65_536)), channels);

    expect(progressHeartbeats).toBeGreaterThanOrEqual(3);
    expect(Array.from(senderItems.values())[0].status).toBe("verified");
    expect(Array.from(receiverItems.values())[0].status).toBe("saved");

    sender.dispose();
    receiver.dispose();
  });
  it("F815-01 (v0.8.17) [FT815-01..FT815-03, FT815-07]: Waiting Room Cancel -> re-Join under shared pending Core preserves new FileTransferController and prevents cancelled-only join from resurrecting", async () => {
    const makeTrack = (kind: "audio" | "video", id: string) =>
      ({
        id,
        kind,
        readyState: "live",
        enabled: true,
        stop: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        getSettings: () => ({ deviceId: `${kind}-dev`, width: 640, height: 360 }),
      }) as unknown as MediaStreamTrack;
    const makeStream = (tracks: MediaStreamTrack[]) =>
      ({
        id: `st-${tracks.map((t) => t.id).join("-")}`,
        getTracks: () => tracks,
        getAudioTracks: () => tracks.filter((t) => t.kind === "audio"),
        getVideoTracks: () => tracks.filter((t) => t.kind === "video"),
      }) as unknown as MediaStream;

    const rawAudio = makeTrack("audio", "mic-live");
    const rawVideo = makeTrack("video", "cam-live");
    const sharedStream = makeStream([rawAudio, rawVideo]);

    // Case FT815-01 + FT815-07: Shared pending Core Promise, old -> new settlement order!
    const coreGate: { resolve: (() => void) | null } = { resolve: null };
    let coreInitCalls = 0;
    const sharedCorePromise = new Promise<void>((r) => {
      coreInitCalls += 1;
      coreGate.resolve = r;
    });
    const settlementOrder: string[] = [];

    const mediaCtrl = new CallMediaController({}, { openStream: async () => sharedStream });
    const fileTransferRef: { current: FileTransferController | null } = { current: null };
    const clientRef: {
      current: {
        name: string;
        getTransferChannels: () => Map<string, RTCDataChannel>;
        replaceLocalStreamTracks: () => Promise<void>;
        updateLocalMediaState: () => void;
        leave: () => Promise<void>;
      } | null;
    } = { current: null };

    const makeClient = (name: string) => ({
      name,
      getTransferChannels: vi.fn(() => new Map<string, RTCDataChannel>()),
      replaceLocalStreamTracks: vi.fn(async () => {}),
      updateLocalMediaState: vi.fn(),
      leave: vi.fn(async () => {}),
    });

    const runAdmission = async (name: string, onEnteredCoreWait: () => void) => {
      const join = await mediaCtrl.beginJoin({ audioMuted: false, videoMuted: true });
      const ownedFt = installOwnedFileTransferController(
        fileTransferRef,
        new FileTransferController(() => {})
      );
      const client = makeClient(name);
      onEnteredCoreWait();

      await sharedCorePromise;
      settlementOrder.push(name);

      if (mediaCtrl.currentEpoch !== join.epoch || mediaCtrl.currentPhase !== "joining") {
        mediaCtrl.failJoin(join.epoch, join.acquiredInJoin, join.stream);
        disposeOwnedFileTransferController(fileTransferRef, ownedFt);
        await client.leave();
        return { outcome: "stale" as const, ownedFt, client };
      }
      if (!mediaCtrl.completeJoin(join.epoch, client)) {
        mediaCtrl.failJoin(join.epoch, join.acquiredInJoin, join.stream);
        disposeOwnedFileTransferController(fileTransferRef, ownedFt);
        await client.leave();
        return { outcome: "complete_failed" as const, ownedFt, client };
      }
      clientRef.current = client;
      return { outcome: "joined" as const, ownedFt, client };
    };

    // 1. Old admission starts and arrives deterministically at the shared Core await
    const oldEnteredGate: { resolve: (() => void) | null } = { resolve: null };
    const oldEnteredCoreWait = new Promise<void>((r) => { oldEnteredGate.resolve = r; });
    const oldJoinPromise = runAdmission("old", () => oldEnteredGate.resolve?.());
    await oldEnteredCoreWait;
    const oldCtrl = fileTransferRef.current;
    expect(oldCtrl).not.toBeNull();
    expect(oldCtrl!.isDisposed).toBe(false);

    // 2. Waiting Room Cancel fires synchronously BEFORE delayed server cancelJoin resolves (FT815-07)
    const delayedServerCancel: { resolve: (() => void) | null } = { resolve: null };
    const cancelOp = (async () => {
      const cancelledEpoch = mediaCtrl.cancelPendingJoin();
      if (cancelledEpoch !== null) {
        disposeOwnedFileTransferController(fileTransferRef, fileTransferRef.current);
      }
      await new Promise<void>((r) => { delayedServerCancel.resolve = r; });
    })();
    expect(oldCtrl!.isDisposed).toBe(true);
    expect(fileTransferRef.current).toBeNull();

    // 3. User re-joins immediately -> creates new FileTransferController & awaits SAME shared Core
    const newEnteredGate: { resolve: (() => void) | null } = { resolve: null };
    const newEnteredCoreWait = new Promise<void>((r) => { newEnteredGate.resolve = r; });
    const newJoinPromise = runAdmission("new", () => newEnteredGate.resolve?.());
    await newEnteredCoreWait;
    const newCtrl = fileTransferRef.current;
    expect(newCtrl).not.toBeNull();
    expect(newCtrl).not.toBe(oldCtrl);
    expect(newCtrl!.isDisposed).toBe(false);

    // Delayed server cancelJoin response arrives AFTER new join started -> MUST NOT touch new epoch/controller!
    delayedServerCancel.resolve?.();
    await cancelOp;
    expect(mediaCtrl.currentPhase).toBe("joining");
    expect(fileTransferRef.current).toBe(newCtrl);
    expect(newCtrl!.isDisposed).toBe(false);

    // 4. Shared Core resolves -> normal old -> new settlement order!
    coreGate.resolve?.();
    const [oldRes, newRes] = await Promise.all([oldJoinPromise, newJoinPromise]);
    expect(coreInitCalls).toBe(1);
    expect(settlementOrder).toEqual(["old", "new"]);
    expect(oldRes.outcome).toBe("stale");
    expect(newRes.outcome).toBe("joined");

    // 5. New admission's FileTransferController MUST stay intact, non-disposed, and reachable!
    expect(mediaCtrl.currentPhase).toBe("in_call");
    expect(clientRef.current?.name).toBe("new");
    expect(fileTransferRef.current).toBe(newCtrl);
    expect(newCtrl!.isDisposed).toBe(false);
    expect(oldRes.ownedFt.isDisposed).toBe(true);
    expect(oldRes.client.leave).toHaveBeenCalledTimes(1);
    expect(rawAudio.readyState).toBe("live");

    // File selection path reaches getTransferChannels() cleanly
    const channels = clientRef.current!.getTransferChannels();
    expect(channels.size).toBe(0);
    expect(clientRef.current!.getTransferChannels).toHaveBeenCalledTimes(1);

    // FT815-06: Normal leave disposes current owned controller cleanly
    disposeOwnedFileTransferController(fileTransferRef, fileTransferRef.current);
    expect(newCtrl!.isDisposed).toBe(true);
    expect(fileTransferRef.current).toBeNull();
    mediaCtrl.dispose();

    // Case FT815-03: Waiting Room Cancel WITHOUT re-Join -> old admission MUST NOT resurrect call!
    const coreGate3: { resolve: (() => void) | null } = { resolve: null };
    const sharedCore3 = new Promise<void>((r) => { coreGate3.resolve = r; });
    const join3EnteredGate: { resolve: (() => void) | null } = { resolve: null };
    const join3EnteredCoreWait = new Promise<void>((r) => { join3EnteredGate.resolve = r; });
    const ctrl3 = new CallMediaController({}, { openStream: async () => sharedStream });
    const ftRef3: { current: FileTransferController | null } = { current: null };
    const join3Promise = (async () => {
      const j = await ctrl3.beginJoin({ audioMuted: false, videoMuted: true });
      const owned = installOwnedFileTransferController(ftRef3, new FileTransferController(() => {}));
      join3EnteredGate.resolve?.();
      await sharedCore3;
      if (ctrl3.currentEpoch !== j.epoch || ctrl3.currentPhase !== "joining") {
        ctrl3.failJoin(j.epoch, j.acquiredInJoin, j.stream);
        disposeOwnedFileTransferController(ftRef3, owned);
        return "cancelled";
      }
      ctrl3.completeJoin(j.epoch, makeClient("ghost"));
      return "resurrected";
    })();
    await join3EnteredCoreWait;
    const cancelled3 = ctrl3.cancelPendingJoin();
    expect(cancelled3).not.toBeNull();
    disposeOwnedFileTransferController(ftRef3, ftRef3.current);
    coreGate3.resolve?.();
    expect(await join3Promise).toBe("cancelled");
    expect(ctrl3.currentPhase).toBe("lobby");
    expect(ftRef3.current).toBeNull();
    ctrl3.dispose();
  });

  it("F815-01 (v0.8.17) [FT815-02, FT815-04..FT815-06]: single join succeeds, old rejection / completeJoin=false never disposes newer controller, and current failure disposes its own controller", () => {
    const ref: { current: FileTransferController | null } = { current: null };

    // FT815-02 & FT815-06: Single join installs controller and self-cleanup disposes & nulls ref
    const single = installOwnedFileTransferController(ref, new FileTransferController(() => {}));
    expect(ref.current).toBe(single);
    expect(single.isDisposed).toBe(false);
    expect(disposeOwnedFileTransferController(ref, single)).toBe(true);
    expect(single.isDisposed).toBe(true);
    expect(ref.current).toBeNull();
    // Idempotent repeat cleanup is a safe no-op
    expect(disposeOwnedFileTransferController(ref, single)).toBe(false);

    // FT815-04 & FT815-05: Older admission's catch / completeJoin=false disposes ONLY old, NEVER new!
    const oldCtrl = installOwnedFileTransferController(ref, new FileTransferController(() => {}));
    const newCtrl = installOwnedFileTransferController(ref, new FileTransferController(() => {}));
    expect(oldCtrl.isDisposed).toBe(true);
    expect(newCtrl.isDisposed).toBe(false);
    expect(ref.current).toBe(newCtrl);

    // Stale old cleanup attempts to dispose oldCtrl -> MUST NOT touch newCtrl or clear ref!
    expect(disposeOwnedFileTransferController(ref, oldCtrl)).toBe(false);
    expect(ref.current).toBe(newCtrl);
    expect(newCtrl.isDisposed).toBe(false);

    // Active admission cleanup disposes newCtrl & clears ref cleanly
    expect(disposeOwnedFileTransferController(ref, newCtrl)).toBe(true);
    expect(newCtrl.isDisposed).toBe(true);
    expect(ref.current).toBeNull();
  });
});
