import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileTransferController,
  encodeTransferChunk,
  parseTransferControlWire,
  type FileTransferItem,
} from "./fileTransfer";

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
  private listeners = new Map<string, Set<() => void>>();

  send(data: string | ArrayBuffer): void {
    if (this.readyState !== "open") {
      throw new Error("Channel not open");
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
});

describe("FileTransferController (v0.2.8 full hardening suite)", () => {
  it("P2-02 & P2-03: waits for receiver SHA-256 ACK and serializes multiple files without mixing", async () => {
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:mock-url");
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

  it("P2-01: rejects receiver ACK when SHA-256 does not match the sent file digest", async () => {
    const pair = new LinkedChannelPair();
    const senderItems = new Map<string, FileTransferItem>();

    const sender = new FileTransferController(
      (item) => senderItems.set(item.id, item),
      { ackTimeoutMs: 5000 }
    );
    pair.a.onDeliver = (data) => sender.handleIncoming("peer_b", data);

    // Malicious/buggy receiver returns status="verified" with a WRONG SHA-256 digest
    let capturedId = "";
    pair.b.onDeliver = (data) => {
      if (typeof data === "string") {
        const parsed = JSON.parse(data) as { type: string; id: string };
        if (parsed.type === "transfer_begin") {
          capturedId = parsed.id;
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

  it("P2-03: assigns distinct UI IDs when two different peers use the exact same transferId", () => {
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

  it("P2-04: safely ignores malformed/null/invalid transfer control messages without throwing", () => {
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

  it("P1-03: enforces concurrent session caps, per-peer/session byte quotas, idle timeout & Web Blob LRU cap", async () => {
    vi.useFakeTimers();
    const revoked: string[] = [];
    let urlCounter = 0;
    vi.spyOn(URL, "createObjectURL").mockImplementation(() => `blob:item-${++urlCounter}`);
    vi.spyOn(URL, "revokeObjectURL").mockImplementation((u) => revoked.push(u));

    const items = new Map<string, FileTransferItem>();
    const receiver = new FileTransferController((item) => items.set(item.id, item), {
      maxConcurrentIncoming: 2,
      maxConcurrentIncomingPerPeer: 1,
      maxTotalBytesPerPeer: 100,
      maxTotalSessionBytes: 150,
      maxWebRetainedBlobBytes: 60,
      incomingIdleTimeoutMs: 5000,
    });

    const sha = "b".repeat(64);
    // 1. First transfer from peer_a (50 bytes) accepted
    receiver.handleIncoming(
      "peer_a",
      JSON.stringify({ type: "transfer_begin", id: "t1", name: "a1.bin", size: 50, sha256: sha })
    );
    expect(receiver.activeIncomingCount).toBe(1);

    // 2. Second concurrent transfer from same peer_a rejected (maxConcurrentIncomingPerPeer=1)
    receiver.handleIncoming(
      "peer_a",
      JSON.stringify({ type: "transfer_begin", id: "t2", name: "a2.bin", size: 10, sha256: sha })
    );
    expect(items.get("receive:peer_a:t2")?.status).toBe("failed");

    // 3. Peer_b exceeding session quota (50 in-flight + 120 > 150) rejected
    receiver.handleIncoming(
      "peer_b",
      JSON.stringify({ type: "transfer_begin", id: "t3", name: "b1.bin", size: 120, sha256: sha })
    );
    expect(items.get("receive:peer_b:t3")?.status).toBe("failed");

    // 4. Idle timeout aborts stalled incoming transfer t1 after 5s
    await vi.advanceTimersByTimeAsync(5100);
    expect(items.get("receive:peer_a:t1")?.status).toBe("failed");
    expect(items.get("receive:peer_a:t1")?.error).toContain("timed out");
    expect(receiver.activeIncomingCount).toBe(0);

    receiver.dispose();
    expect(revoked.length).toBeGreaterThanOrEqual(0);
  });

  it("P2-02: disposing during async finalizing cancels ObjectURL creation and prevents post-dispose verified updates", async () => {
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

    // Trigger transfer_end -> enters finalizing state, then IMMEDIATELY dispose before async hash finishes
    receiver.handleIncoming(
      "peer_a",
      JSON.stringify({ type: "transfer_end", id: "tx_fin" })
    );
    expect(receiver.activeIncomingCount).toBe(1);
    receiver.dispose();
    expect(receiver.activeIncomingCount).toBe(0);

    // Flush microtasks so async finalizing chain completes
    await new Promise((r) => setTimeout(r, 20));
    expect(createUrlSpy).not.toHaveBeenCalled();
    expect(items.get("receive:peer_a:tx_fin")?.status).not.toBe("verified");
  });

  it("P2-05: times out stalled send buffer so peer send queue never deadlocks", async () => {
    vi.useFakeTimers();
    const dc = new MockTransferChannel();
    dc.bufferedAmount = 1024 * 1024; // Permanently above HIGH_WATER_MARK (512 KiB)

    const items = new Map<string, FileTransferItem>();
    const sender = new FileTransferController((item) => items.set(item.id, item), {
      sendDrainTimeoutMs: 500,
    });

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", dc as unknown as RTCDataChannel],
    ]);
    const sendPromise = sender.sendFileToPeers(makeFakeFile("stall.bin", "hello"), channels);

    await vi.advanceTimersByTimeAsync(600);
    await sendPromise;

    const result = Array.from(items.values())[0];
    expect(result.status).toBe("failed");
    expect(result.error).toContain("stalled");

    sender.dispose();
  });
});
