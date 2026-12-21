import { afterEach, describe, expect, it, vi } from "vitest";
import {
  FileTransferController,
  encodeTransferChunk,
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
      // Deliver asynchronously to emulate real WebRTC SCTP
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
  vi.restoreAllMocks();
});

describe("FileTransferController (P2-02 ACK, P2-03 Queue/Framing, P2-04 Disconnect)", () => {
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

    // Trigger both files concurrently to the same peer
    await Promise.all([
      sender.sendFileToPeers(file1, channels),
      sender.sendFileToPeers(file2, channels),
    ]);

    // Both files must pass through awaiting_ack before verified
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

  it("P2-02: marks sender as failed when receiver rejects corrupted SHA-256", async () => {
    const pair = new LinkedChannelPair();
    const senderItems = new Map<string, FileTransferItem>();
    const receiverItems = new Map<string, FileTransferItem>();

    const sender = new FileTransferController(
      (item) => senderItems.set(item.id, item),
      { ackTimeoutMs: 5000 }
    );
    const receiver = new FileTransferController(
      (item) => receiverItems.set(item.id, item),
      { getChannelForPeer: () => pair.b as unknown as RTCDataChannel }
    );

    pair.a.onDeliver = (data) => sender.handleIncoming("peer_b", data);
    pair.b.onDeliver = (data) => {
      // Tamper with binary payload in transit to trigger SHA-256 mismatch on receiver
      if (data instanceof ArrayBuffer) {
        const copy = new Uint8Array(data.slice(0));
        copy[copy.length - 1] ^= 0xff;
        receiver.handleIncoming("peer_a", copy.buffer, pair.b as unknown as RTCDataChannel);
      } else {
        receiver.handleIncoming("peer_a", data, pair.b as unknown as RTCDataChannel);
      }
    };

    const channels = new Map<string, RTCDataChannel>([
      ["peer_b", pair.a as unknown as RTCDataChannel],
    ]);
    await sender.sendFileToPeers(makeFakeFile("corrupt.txt", "Original payload"), channels);

    const sFinal = Array.from(senderItems.values())[0];
    const rFinal = Array.from(receiverItems.values())[0];
    expect(rFinal.status).toBe("failed");
    expect(sFinal.status).toBe("failed");
    expect(sFinal.error).toContain("SHA-256");

    sender.dispose();
    receiver.dispose();
  });

  it("P2-04: aborts in-flight incoming transfer cleanly on peer disconnect", () => {
    const receiverItems = new Map<string, FileTransferItem>();
    const receiver = new FileTransferController((item) => receiverItems.set(item.id, item));

    receiver.handleIncoming(
      "peer_a",
      JSON.stringify({
        type: "transfer_begin",
        id: "tx_cut",
        name: "large.zip",
        size: 1000,
        sha256: "a".repeat(64),
        mime: "application/zip",
      })
    );
    receiver.handleIncoming(
      "peer_a",
      encodeTransferChunk("tx_cut", 0, new Uint8Array([1, 2, 3, 4]).buffer)
    );
    expect(receiverItems.get("tx_cut")?.status).toBe("transferring");

    receiver.handlePeerDisconnected("peer_a", "Network lost");
    expect(receiverItems.get("tx_cut")?.status).toBe("failed");
    expect(receiverItems.get("tx_cut")?.error).toBe("Network lost");

    receiver.dispose();
  });
});
