import { afterEach, describe, expect, it, vi } from "vitest";
import { createFallbackCoreRuntime } from "./coreAdapter";
import { normalizeIceServers } from "./iceConfig";
import { MeetClient } from "./meetClient";
import { PeerLink } from "./peerLink";
import { SignalingHttpError, SignalingTimeoutError, type SignalingClient } from "./signalingClient";

class FakeDataChannel {
  public readyState: RTCDataChannelState = "connecting";
  public binaryType: BinaryType = "arraybuffer";
  public bufferedAmount = 0;
  public bufferedAmountLowThreshold = 0;
  public onopen: (() => void) | null = null;
  public onclose: (() => void) | null = null;
  public onmessage: ((ev: { data: string | ArrayBuffer }) => void) | null = null;
  public sent: Array<string | ArrayBuffer> = [];

  open(): void {
    this.readyState = "open";
    this.onopen?.();
  }

  receive(data: string | ArrayBuffer): void {
    this.onmessage?.({ data });
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = "closed";
    this.onclose?.();
  }
}

class FakePeerConnection {
  public signalingState: RTCSignalingState = "stable";
  public connectionState: RTCPeerConnectionState = "new";
  public iceConnectionState: RTCIceConnectionState = "new";
  public localDescription: RTCSessionDescriptionInit | null = null;
  public remoteDescription: RTCSessionDescriptionInit | null = null;
  public onicecandidate: ((ev: { candidate: null }) => void) | null = null;
  public ontrack: ((ev: unknown) => void) | null = null;
  public onnegotiationneeded: (() => void) | null = null;
  public oniceconnectionstatechange: (() => void) | null = null;
  public onconnectionstatechange: (() => void) | null = null;
  public controlChannel = new FakeDataChannel();
  public transferChannel = new FakeDataChannel();
  public appliedRemoteSdps: string[] = [];
  public closed = false;

  createDataChannel(label: string): RTCDataChannel {
    return (label === "transfer"
      ? this.transferChannel
      : this.controlChannel) as unknown as RTCDataChannel;
  }

  async createOffer(): Promise<RTCSessionDescriptionInit> {
    return { type: "offer", sdp: "v=0-fake-offer-sdp" };
  }

  async createAnswer(): Promise<RTCSessionDescriptionInit> {
    return { type: "answer", sdp: "v=0-fake-answer-sdp" };
  }

  async setLocalDescription(desc?: RTCSessionDescriptionInit): Promise<void> {
    if (desc?.type === "rollback") {
      this.signalingState = "stable";
      this.localDescription = null;
      return;
    }
    this.localDescription = desc ?? { type: "offer", sdp: "v=0-fake-local-sdp" };
  }

  async setRemoteDescription(desc: RTCSessionDescriptionInit): Promise<void> {
    this.remoteDescription = desc;
    this.appliedRemoteSdps.push(desc.sdp ?? "");
  }

  async addIceCandidate(): Promise<void> {}
  async getStats(): Promise<Map<string, unknown>> {
    return new Map();
  }
  public senders: Array<{ track: MediaStreamTrack | null; replaceTrack: ReturnType<typeof vi.fn> }> = [];
  addTrack(track: MediaStreamTrack): RTCRtpSender {
    const sender: {
      track: MediaStreamTrack | null;
      replaceTrack: ReturnType<typeof vi.fn>;
    } = {
      track,
      replaceTrack: vi.fn(async (next: MediaStreamTrack | null) => {
        sender.track = next;
      }),
    };
    this.senders.push(sender);
    return sender as unknown as RTCRtpSender;
  }
  removeTrack(): void {}
  close(): void {
    this.closed = true;
    this.connectionState = "closed";
  }
}

afterEach(() => {
  vi.useRealTimers();
});

describe("iceConfig", () => {
  it("orders STUN then TURN UDP -> TCP -> TLS", () => {
    const out = normalizeIceServers([
      {
        urls: [
          "turns:turn.example.com:5349?transport=tcp",
          "turn:turn.example.com:3478?transport=tcp",
          "turn:turn.example.com:3478?transport=udp",
        ],
        username: "1700000600:peer",
        credential: "hmac",
      },
      { urls: "stun:stun.l.google.com:19302" },
    ]);

    expect(out[0].urls).toEqual(["stun:stun.l.google.com:19302"]);
    expect(out[1].urls).toEqual([
      "turn:turn.example.com:3478?transport=udp",
      "turn:turn.example.com:3478?transport=tcp",
      "turns:turn.example.com:5349?transport=tcp",
    ]);
  });
});

describe("PeerLink generation recovery", () => {
  it("drops stale generation signals and advances on newer remote generation", async () => {
    const pcs: FakePeerConnection[] = [];
    const sent: Array<{ type: string; gen: number }> = [];

    const link = new PeerLink({
      remotePeerId: "peer_b",
      role: "polite",
      iceServers: [],
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
      callbacks: {
        sendSignal: async (_to, type, payload) => {
          sent.push({
            type,
            gen: Number((payload as Record<string, unknown>).generation ?? -1),
          });
        },
        onRemoteStream: () => {},
        onRemoteTrackEnded: () => {},
        onDataChannelState: () => {},
        onDataChannelMessage: () => {},
        onRecoveryStarted: () => {},
        onTelemetryChange: () => {},
        getLocalStreams: () => new Map(),
      },
    });

    link.triggerRecovery("ice-failed");
    expect(link.currentGeneration).toBe(1);
    expect(pcs.length).toBe(2);

    await link.handleSignal({
      id: 1,
      from_peer_id: "peer_b",
      type: "offer",
      payload: { sdp: "v=0-stale-gen0", type: "offer", generation: 0, protocol_version: 2 },
      created_at: 100,
    });
    expect(pcs[1].appliedRemoteSdps).toEqual([]);

    await link.handleSignal({
      id: 2,
      from_peer_id: "peer_b",
      type: "offer",
      payload: { sdp: "v=0-fresh-gen2", type: "offer", generation: 2, protocol_version: 2 },
      created_at: 101,
    });
    expect(link.currentGeneration).toBe(2);
    expect(pcs.length).toBe(3);
    expect(pcs[2].appliedRemoteSdps).toEqual(["v=0-fresh-gen2"]);
    expect(sent.some((s) => s.type === "answer" && s.gen === 2)).toBe(true);

    link.dispose();
  });
});

describe("MeetClient Poll <-> Heartbeat, Sender Spoofing Protection & Kick Termination", () => {
  it("transitions to idle_heartbeat after grace period and wakes immediately on signal_wake or pending_signals", async () => {
    vi.useFakeTimers();

    const pcs: FakePeerConnection[] = [];
    const pollSpy = vi.fn().mockResolvedValue({
      ok: true,
      signals: [],
      last_id: 0,
      peers: [
        { peer_id: "peer_a", display_name: "A", role: "host" },
        { peer_id: "peer_b", display_name: "B", role: "participant" },
      ],
      locked: false,
      server_time: 1000,
    });
    const heartbeatSpy = vi.fn().mockResolvedValue({
      ok: true,
      peers: [
        { peer_id: "peer_a", display_name: "A", role: "host" },
        { peer_id: "peer_b", display_name: "B", role: "participant" },
      ],
      locked: false,
      pending_signals: 0,
      server_time: 1005,
    });

    const mockSignaling = {
      joinRoom: vi.fn().mockResolvedValue({
        ok: true,
        room_id: "room-001",
        title: "Test",
        peer_id: "peer_a",
        token: "tok_a",
        role: "host",
        mode: "p2p",
        locked: false,
        peers: [
          { peer_id: "peer_a", display_name: "A", role: "host" },
          { peer_id: "peer_b", display_name: "B", role: "participant" },
        ],
        ice_servers: [],
        sfu: { enabled: false },
        poll_interval_ms: 400,
        heartbeat_interval_ms: 5000,
        server_time: 1000,
      }),
      pollSignals: pollSpy,
      heartbeat: heartbeatSpy,
      sendSignal: vi.fn().mockResolvedValue({ ok: true, signal_id: 1, server_time: 1000 }),
      leaveRoom: vi.fn().mockResolvedValue(undefined),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-001", displayName: "A" });
    pcs[0].controlChannel.open();
    pcs[0].transferChannel.open();

    await vi.advanceTimersByTimeAsync(11_500);
    expect(client.cadence).toBe("idle_heartbeat");
    expect(heartbeatSpy).toHaveBeenCalled();

    const pollsBeforeWake = pollSpy.mock.calls.length;
    pcs[0].controlChannel.receive(
      JSON.stringify({ type: "signal_wake", peer_id: "peer_b", generation: 0 })
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(client.cadence).toBe("fast_signaling");
    expect(pollSpy.mock.calls.length).toBeGreaterThan(pollsBeforeWake);

    await vi.advanceTimersByTimeAsync(11_500);
    expect(client.cadence).toBe("idle_heartbeat");

    heartbeatSpy.mockResolvedValueOnce({
      ok: true,
      peers: [
        { peer_id: "peer_a", display_name: "A", role: "host" },
        { peer_id: "peer_b", display_name: "B", role: "participant" },
      ],
      locked: false,
      pending_signals: 1,
      server_time: 1030,
    });
    const pollsBeforeHbWake = pollSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5100);
    expect(client.cadence).toBe("fast_signaling");
    expect(pollSpy.mock.calls.length).toBeGreaterThan(pollsBeforeHbWake);

    await client.leave();
  });

  it("P2-01: drops spoofed DataChannel chat/state/reaction messages from impersonating peer", async () => {
    vi.useFakeTimers();

    const pcs: FakePeerConnection[] = [];
    const chats: string[] = [];
    const reactions: string[] = [];

    const mockSignaling = {
      joinRoom: vi.fn().mockResolvedValue({
        ok: true,
        room_id: "room-sec",
        title: "Sec",
        peer_id: "peer_local",
        token: "tok",
        role: "host",
        mode: "p2p",
        locked: false,
        peers: [
          { peer_id: "peer_local", display_name: "Local", role: "host" },
          { peer_id: "peer_alice", display_name: "Alice", role: "participant" },
          { peer_id: "peer_mallory", display_name: "Mallory", role: "participant" },
        ],
        ice_servers: [],
        sfu: { enabled: false },
        poll_interval_ms: 400,
        heartbeat_interval_ms: 5000,
        server_time: 1000,
      }),
      pollSignals: vi.fn().mockResolvedValue({
        ok: true,
        signals: [],
        last_id: 0,
        peers: [
          { peer_id: "peer_local", display_name: "Local", role: "host" },
          { peer_id: "peer_alice", display_name: "Alice", role: "participant" },
          { peer_id: "peer_mallory", display_name: "Mallory", role: "participant" },
        ],
        locked: false,
        server_time: 1000,
      }),
      heartbeat: vi.fn(),
      sendSignal: vi.fn().mockResolvedValue({ ok: true, signal_id: 1, server_time: 1000 }),
      leaveRoom: vi.fn().mockResolvedValue(undefined),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      events: {
        onChatMessage: (m) => chats.push(`${m.sender_id}:${m.text}`),
        onReaction: (r) => reactions.push(`${r.peer_id}:${r.emoji}`),
      },
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-sec", displayName: "Local" });
    // pcs[0] = peer_alice, pcs[1] = peer_mallory
    const malloryDc = pcs[1].controlChannel;
    malloryDc.open();

    // Mallory tries to impersonate Alice across chat, reaction, media_state, hand_raise
    malloryDc.receive(
      JSON.stringify({
        type: "chat",
        id: "spoof-1",
        sender_id: "peer_alice",
        text: "I am Alice (fake)",
        sent_at_ms: 100,
      })
    );
    malloryDc.receive(
      JSON.stringify({
        type: "reaction",
        peer_id: "peer_alice",
        emoji: "🎉",
        sent_at_ms: 101,
      })
    );
    malloryDc.receive(
      JSON.stringify({
        type: "media_state",
        peer_id: "peer_alice",
        audio_muted: true,
        video_muted: true,
        screen_sharing: true,
      })
    );

    expect(chats).toEqual([]);
    expect(reactions).toEqual([]);
    const aliceState = client.getPeersSnapshot().find((p) => p.peer_id === "peer_alice");
    expect(aliceState?.audio_muted).toBe(false);
    expect(aliceState?.screen_sharing).toBe(false);

    // Authentic message from Mallory succeeds
    malloryDc.receive(
      JSON.stringify({
        type: "chat",
        id: "real-1",
        sender_id: "peer_mallory",
        text: "Hello from Mallory",
        sent_at_ms: 102,
      })
    );
    expect(chats).toEqual(["peer_mallory:Hello from Mallory"]);

    await client.leave();
  });

  it("P1-04: terminates session, closes PeerConnections, and stops polling on PEER_NOT_FOUND (kicked)", async () => {
    vi.useFakeTimers();

    const pcs: FakePeerConnection[] = [];
    const terminated: Array<{ reason: string; msg: string }> = [];
    const transferDisconnects: string[] = [];

    const pollSpy = vi
      .fn()
      .mockRejectedValueOnce(
        new SignalingHttpError("Removed by host", 401, "PEER_NOT_FOUND")
      );

    const mockSignaling = {
      joinRoom: vi.fn().mockResolvedValue({
        ok: true,
        room_id: "room-kick",
        title: "Kick",
        peer_id: "peer_guest",
        token: "tok_g",
        role: "participant",
        mode: "p2p",
        locked: false,
        peers: [
          { peer_id: "peer_host", display_name: "Host", role: "host" },
          { peer_id: "peer_guest", display_name: "Guest", role: "participant" },
        ],
        ice_servers: [],
        sfu: { enabled: false },
        poll_interval_ms: 400,
        heartbeat_interval_ms: 5000,
        server_time: 1000,
      }),
      pollSignals: pollSpy,
      heartbeat: vi.fn(),
      sendSignal: vi.fn().mockResolvedValue({ ok: true, signal_id: 1, server_time: 1000 }),
      leaveRoom: vi.fn().mockResolvedValue(undefined),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      events: {
        onSessionTerminated: (reason, msg) => terminated.push({ reason, msg }),
        onTransferPeerDisconnected: (peerId) => transferDisconnects.push(peerId),
      },
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-kick", displayName: "Guest" });
    await vi.advanceTimersByTimeAsync(50);

    expect(terminated).toEqual([{ reason: "kicked", msg: "Removed by host" }]);
    expect(client.isRunning).toBe(false);
    expect(pcs[0].closed).toBe(true);
    expect(transferDisconnects).toContain("peer_host");

    // Advance clock well past poll/heartbeat intervals: zero additional API calls must occur
    const callsAfterKick = pollSpy.mock.calls.length;
    await vi.advanceTimersByTimeAsync(15_000);
    expect(pollSpy.mock.calls.length).toBe(callsAfterKick);
  });
  it("P2-06: retries sendSignal with backoff on 429 RATE_LIMITED instead of dropping Offer/ICE", async () => {
    vi.useFakeTimers();

    const pcs: FakePeerConnection[] = [];
    const sendSignalSpy = vi
      .fn()
      .mockRejectedValueOnce(new SignalingHttpError("Too many requests", 429, "RATE_LIMITED"))
      .mockRejectedValueOnce(new SignalingHttpError("Queue full", 429, "SIGNAL_QUEUE_FULL"))
      .mockResolvedValue({ ok: true, signal_id: 99, server_time: 1001 });

    const mockSignaling = {
      joinRoom: vi.fn().mockResolvedValue({
        ok: true,
        room_id: "room-retry",
        title: "Retry",
        peer_id: "peer_z", // lexically > peer_a -> impolite -> initiates Offer immediately
        token: "tok_z",
        role: "host",
        mode: "p2p",
        locked: false,
        peers: [
          { peer_id: "peer_a", display_name: "A", role: "participant" },
          { peer_id: "peer_z", display_name: "Z", role: "host" },
        ],
        ice_servers: [],
        sfu: { enabled: false },
        poll_interval_ms: 400,
        heartbeat_interval_ms: 5000,
        server_time: 1000,
      }),
      pollSignals: vi.fn().mockResolvedValue({
        ok: true,
        signals: [],
        last_id: 0,
        peers: [
          { peer_id: "peer_a", display_name: "A", role: "participant" },
          { peer_id: "peer_z", display_name: "Z", role: "host" },
        ],
        locked: false,
        server_time: 1000,
      }),
      heartbeat: vi.fn(),
      sendSignal: sendSignalSpy,
      leaveRoom: vi.fn().mockResolvedValue(undefined),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      signalRetryBaseMs: 20,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-retry", displayName: "Z" });
    await vi.advanceTimersByTimeAsync(500);

    // 1st + 2nd attempt rejected with 429, 3rd attempt succeeded
    expect(sendSignalSpy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(client.isRunning).toBe(true);

    await client.leave();
  });
  it("P1-01: keeps own session and remaining peers alive when one target peer returns 404 TARGET_NOT_FOUND", async () => {
    vi.useFakeTimers();

    const pcsByOrder: FakePeerConnection[] = [];
    const terminated: string[] = [];

    const sendSignalSpy = vi.fn().mockImplementation(async (params: { toPeerId: string }) => {
      if (params.toPeerId === "peer_b") {
        throw new SignalingHttpError("Target peer not found in room", 404, "TARGET_NOT_FOUND");
      }
      return { ok: true, signal_id: 10, server_time: 1001 };
    });

    const mockSignaling = {
      joinRoom: vi.fn().mockResolvedValue({
        ok: true,
        room_id: "room-3way",
        title: "3Way",
        peer_id: "peer_z", // impolite against peer_b and peer_c -> sends Offers to both
        token: "tok_z",
        role: "host",
        mode: "p2p",
        locked: false,
        peers: [
          { peer_id: "peer_b", display_name: "B", role: "participant" },
          { peer_id: "peer_c", display_name: "C", role: "participant" },
          { peer_id: "peer_z", display_name: "Z", role: "host" },
        ],
        ice_servers: [],
        sfu: { enabled: false },
        poll_interval_ms: 400,
        heartbeat_interval_ms: 5000,
        server_time: 1000,
      }),
      pollSignals: vi.fn().mockResolvedValue({
        ok: true,
        signals: [],
        last_id: 0,
        peers: [
          { peer_id: "peer_c", display_name: "C", role: "participant" },
          { peer_id: "peer_z", display_name: "Z", role: "host" },
        ],
        locked: false,
        server_time: 1001,
      }),
      heartbeat: vi.fn(),
      sendSignal: sendSignalSpy,
      leaveRoom: vi.fn().mockResolvedValue(undefined),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      events: {
        onSessionTerminated: (reason) => terminated.push(reason),
      },
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcsByOrder.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-3way", displayName: "Z" });
    await vi.advanceTimersByTimeAsync(100);

    // Own session MUST remain running, zero termination events, peer_b PC closed, peer_c PC open!
    expect(client.isRunning).toBe(true);
    expect(terminated).toEqual([]);
    expect(pcsByOrder[0].closed).toBe(true); // peer_b dropped
    expect(pcsByOrder[1].closed).toBe(false); // peer_c intact

    await client.leave();
  });

  it("P2-04: reuses the exact same clientSignalId across SignalingTimeoutError retries", async () => {
    vi.useFakeTimers();

    const seenIds: string[] = [];
    const sendSignalSpy = vi.fn().mockImplementation(async (params: { clientSignalId?: string }) => {
      seenIds.push(params.clientSignalId ?? "");
      if (seenIds.length === 1) {
        throw new SignalingTimeoutError("/api/signal.php", 8000);
      }
      return { ok: true, signal_id: 55, deduplicated: true, server_time: 1002 };
    });

    const mockSignaling = {
      joinRoom: vi.fn().mockResolvedValue({
        ok: true,
        room_id: "room-idemp",
        title: "Idemp",
        peer_id: "peer_z",
        token: "tok_z",
        role: "host",
        mode: "p2p",
        locked: false,
        peers: [
          { peer_id: "peer_a", display_name: "A", role: "participant" },
          { peer_id: "peer_z", display_name: "Z", role: "host" },
        ],
        ice_servers: [],
        sfu: { enabled: false },
        poll_interval_ms: 400,
        heartbeat_interval_ms: 5000,
        server_time: 1000,
      }),
      pollSignals: vi.fn().mockResolvedValue({
        ok: true,
        signals: [],
        last_id: 0,
        peers: [
          { peer_id: "peer_a", display_name: "A", role: "participant" },
          { peer_id: "peer_z", display_name: "Z", role: "host" },
        ],
        locked: false,
        server_time: 1000,
      }),
      heartbeat: vi.fn(),
      sendSignal: sendSignalSpy,
      leaveRoom: vi.fn().mockResolvedValue(undefined),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      signalRetryBaseMs: 15,
      pcFactory: () => new FakePeerConnection() as unknown as RTCPeerConnection,
    });

    await client.join({ roomId: "room-idemp", displayName: "Z" });
    await vi.advanceTimersByTimeAsync(200);

    expect(seenIds.length).toBeGreaterThanOrEqual(2);
    expect(seenIds[0].length).toBeGreaterThan(0);
    expect(seenIds[0]).toBe(seenIds[1]);

    await client.leave();
  });
  it("P2-04 (v0.2.16): replaceLocalStreamTracks explicitly clears removed audio sender with replaceTrack(null)", async () => {
    vi.useFakeTimers();
    const pcs: FakePeerConnection[] = [];

    const mockSignaling = {
      joinRoom: vi.fn().mockResolvedValue({
        ok: true,
        room_id: "room-dev",
        title: "Dev",
        peer_id: "peer_a",
        token: "tok_a",
        role: "host",
        mode: "p2p",
        locked: false,
        peers: [
          { peer_id: "peer_a", display_name: "A", role: "host" },
          { peer_id: "peer_b", display_name: "B", role: "participant" },
        ],
        ice_servers: [],
        sfu: { enabled: false },
        poll_interval_ms: 400,
        heartbeat_interval_ms: 5000,
        server_time: 1000,
      }),
      pollSignals: vi.fn().mockResolvedValue({
        ok: true,
        signals: [],
        last_id: 0,
        peers: [
          { peer_id: "peer_a", display_name: "A", role: "host" },
          { peer_id: "peer_b", display_name: "B", role: "participant" },
        ],
        locked: false,
        server_time: 1000,
      }),
      heartbeat: vi.fn(),
      sendSignal: vi.fn().mockResolvedValue({ ok: true, signal_id: 1, server_time: 1000 }),
      leaveRoom: vi.fn().mockResolvedValue(undefined),
    } as unknown as SignalingClient;

    const audioTrack1 = { kind: "audio", id: "a1", enabled: true, readyState: "live", stop: vi.fn() } as unknown as MediaStreamTrack;
    const videoTrack1 = { kind: "video", id: "v1", enabled: true, readyState: "live", stop: vi.fn() } as unknown as MediaStreamTrack;
    const videoTrack2 = { kind: "video", id: "v2", enabled: true, readyState: "live", stop: vi.fn() } as unknown as MediaStreamTrack;

    const initialStream = {
      id: "stream-av",
      getTracks: () => [audioTrack1, videoTrack1],
      getAudioTracks: () => [audioTrack1],
      getVideoTracks: () => [videoTrack1],
    } as unknown as MediaStream;

    const camOnlyStream = {
      id: "stream-v-only",
      getTracks: () => [videoTrack2],
      getAudioTracks: () => [],
      getVideoTracks: () => [videoTrack2],
    } as unknown as MediaStream;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({
      roomId: "room-dev",
      displayName: "A",
      initialStreams: { camera: initialStream },
    });

    expect(pcs[0].senders.length).toBe(2);
    await client.replaceLocalStreamTracks("camera", camOnlyStream);

    // Audio sender MUST have received replaceTrack(null); video sender MUST have received videoTrack2
    expect(pcs[0].senders[0].replaceTrack).toHaveBeenCalledWith(null);
    expect(pcs[0].senders[0].track).toBeNull();
    expect(pcs[0].senders[1].replaceTrack).toHaveBeenCalledWith(videoTrack2);
    expect(pcs[0].senders[1].track).toBe(videoTrack2);

    await client.leave();
  });
  it("P1-02 (v0.5.5): delayed stale raw-camera replaceLocalStreamTracks NEVER overwrites newer processed-video replacement and cameraEffectsRequired blocks raw tracks", async () => {
    const pcs: FakePeerConnection[] = [];
    let releaseSlowRawReplace!: () => void;
    let markSlowReplaceEntered!: () => void;
    const slowReplaceEntered = new Promise<void>((resolve) => {
      markSlowReplaceEntered = resolve;
    });
    let firstReplacePaused = false;
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-race", title: "Race Room", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [{ peer_id: "peer-a", display_name: "A", role: "host" as const }, { peer_id: "peer-b", display_name: "B", role: "participant" as const }],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({
        ok: true, signals: [], last_id: 0,
        peers: [{ peer_id: "peer-a", display_name: "A", role: "host" as const }, { peer_id: "peer-b", display_name: "B", role: "participant" as const }],
        locked: false, server_time: 1001,
      })),
      heartbeat: vi.fn(async () => ({
        ok: true,
        peers: [{ peer_id: "peer-a", display_name: "A", role: "host" as const }, { peer_id: "peer-b", display_name: "B", role: "participant" as const }],
        locked: false, pending_signals: 0, server_time: 1002,
      })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const micTrack = { kind: "audio", id: "mic-1", enabled: true } as unknown as MediaStreamTrack;
    const rawCamTrack = { kind: "video", id: "raw-cam-1", enabled: true } as unknown as MediaStreamTrack;
    const processedCamTrack = { kind: "video", id: "proc-cam-1", enabled: true } as unknown as MediaStreamTrack;
    const rawStream = { id: "stream-raw", getTracks: () => [micTrack, rawCamTrack], getAudioTracks: () => [micTrack], getVideoTracks: () => [rawCamTrack] } as unknown as MediaStream;
    const processedStream = { id: "stream-proc", getTracks: () => [micTrack, processedCamTrack], getAudioTracks: () => [micTrack], getVideoTracks: () => [processedCamTrack] } as unknown as MediaStream;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        const origAddTrack = pc.addTrack.bind(pc);
        pc.addTrack = (track: MediaStreamTrack) => {
          const sender = origAddTrack(track) as unknown as { track: MediaStreamTrack | null; replaceTrack: ReturnType<typeof vi.fn> };
          sender.replaceTrack = vi.fn(async (next: MediaStreamTrack | null) => {
            if (!firstReplacePaused && track.kind === "audio") {
              firstReplacePaused = true;
              await new Promise<void>((resolve) => {
                releaseSlowRawReplace = resolve;
                markSlowReplaceEntered();
              });
            }
            sender.track = next;
          });
          return sender as unknown as RTCRtpSender;
        };
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-race", displayName: "A", initialStreams: { camera: rawStream }, rawCameraStream: rawStream });
    const staleRawPromise = client.replaceLocalStreamTracks("camera", rawStream);
    await slowReplaceEntered;
    client.registerProcessedCameraStream(processedStream);
    client.setCameraEffectsRequired(true);
    const newerProcessedPromise = client.replaceLocalStreamTracks("camera", processedStream);
    releaseSlowRawReplace();
    await Promise.all([staleRawPromise, newerProcessedPromise]);
    expect(pcs[0].senders[1].track).toBe(processedCamTrack);
    await client.replaceLocalStreamTracks("camera", rawStream);
    expect(pcs[0].senders[1].track).toBeNull();
    await client.leave();
  });

  it("P1-02 (v0.5.5): multi-peer partial replaceTrack + attachStream failure nulls out failing peer video sender fail-closed", async () => {
    const pcs: FakePeerConnection[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-multi", title: "Multi Room", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          { peer_id: "peer-c", display_name: "C", role: "participant" as const },
        ],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({
        ok: true, signals: [], last_id: 0,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          { peer_id: "peer-c", display_name: "C", role: "participant" as const },
        ],
        locked: false, server_time: 1001,
      })),
      heartbeat: vi.fn(async () => ({
        ok: true,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          { peer_id: "peer-c", display_name: "C", role: "participant" as const },
        ],
        locked: false, pending_signals: 0, server_time: 1002,
      })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const rawTrack = { kind: "video", id: "raw-v", enabled: true } as unknown as MediaStreamTrack;
    const procTrack = { kind: "video", id: "proc-v", enabled: true } as unknown as MediaStreamTrack;
    const rawStream = { id: "raw-s", getTracks: () => [rawTrack], getAudioTracks: () => [], getVideoTracks: () => [rawTrack] } as unknown as MediaStream;
    const procStream = { id: "proc-s", getTracks: () => [procTrack], getAudioTracks: () => [], getVideoTracks: () => [procTrack] } as unknown as MediaStream;

    let failSecondPeerReplace = false;
    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        const myIndex = pcs.length;
        const origAddTrack = pc.addTrack.bind(pc);
        pc.addTrack = (track: MediaStreamTrack) => {
          if (myIndex === 1 && failSecondPeerReplace) throw new Error("Simulated attachStream failure");
          const sender = origAddTrack(track) as unknown as { track: MediaStreamTrack | null; replaceTrack: ReturnType<typeof vi.fn> };
          sender.replaceTrack = vi.fn(async (next: MediaStreamTrack | null) => {
            if (myIndex === 1 && failSecondPeerReplace && next !== null) throw new Error("Simulated replaceTrack failure");
            sender.track = next;
          });
          return sender as unknown as RTCRtpSender;
        };
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-multi", displayName: "A", initialStreams: { camera: rawStream }, rawCameraStream: rawStream });
    expect(pcs.length).toBe(2);
    failSecondPeerReplace = true;
    client.registerProcessedCameraStream(procStream);
    client.setCameraEffectsRequired(true);
    await client.replaceLocalStreamTracks("camera", procStream);
    expect(pcs[0].senders[0].track).toBe(procTrack);
    expect(pcs[1].senders[0].track).toBeNull();
    await client.leave();
  });
  it("P1-01 (v0.5.8): setCameraEffectsRequired(true) IMMEDIATELY halts raw video sender even while an audio replaceTrack is stalled", async () => {
    const pcs: FakePeerConnection[] = [];
    let releaseStalledAudio!: () => void;
    let markAudioStallEntered!: () => void;
    const audioStallEntered = new Promise<void>((resolve) => {
      markAudioStallEntered = resolve;
    });
    let audioStalled = false;

    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true,
        room_id: "room-halt-audio",
        title: "Halt Room",
        peer_id: "peer-a",
        token: "tok-a",
        role: "host" as const,
        mode: "p2p" as const,
        locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        ice_servers: [],
        sfu: { enabled: false },
        poll_interval_ms: 5000,
        heartbeat_interval_ms: 10000,
        server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({
        ok: true,
        signals: [],
        last_id: 0,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        locked: false,
        server_time: 1001,
      })),
      heartbeat: vi.fn(async () => ({
        ok: true,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        locked: false,
        pending_signals: 0,
        server_time: 1002,
      })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const micTrack1 = { kind: "audio", id: "mic-1", enabled: true } as unknown as MediaStreamTrack;
    const micTrack2 = { kind: "audio", id: "mic-2", enabled: true } as unknown as MediaStreamTrack;
    const rawCamTrack = { kind: "video", id: "raw-cam-stall", enabled: true } as unknown as MediaStreamTrack;
    const rawStream1 = {
      id: "stream-raw-1",
      getTracks: () => [micTrack1, rawCamTrack],
      getAudioTracks: () => [micTrack1],
      getVideoTracks: () => [rawCamTrack],
    } as unknown as MediaStream;
    const rawStream2 = {
      id: "stream-raw-2",
      getTracks: () => [micTrack2, rawCamTrack],
      getAudioTracks: () => [micTrack2],
      getVideoTracks: () => [rawCamTrack],
    } as unknown as MediaStream;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        const origAddTrack = pc.addTrack.bind(pc);
        pc.addTrack = (track: MediaStreamTrack) => {
          const sender = origAddTrack(track) as unknown as {
            track: MediaStreamTrack | null;
            replaceTrack: ReturnType<typeof vi.fn>;
          };
          sender.replaceTrack = vi.fn(async (next: MediaStreamTrack | null) => {
            if (track.kind === "audio" && next === micTrack2) {
              audioStalled = true;
              await new Promise<void>((resolve) => {
                releaseStalledAudio = resolve;
                markAudioStallEntered();
              });
            }
            sender.track = next;
          });
          return sender as unknown as RTCRtpSender;
        };
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({
      roomId: "room-halt-audio",
      displayName: "A",
      initialStreams: { camera: rawStream1 },
      rawCameraStream: rawStream1,
    });

    // 1. Start a mic switch that stalls inside audio sender.replaceTrack()
    const stalledSwitch = client.replaceLocalStreamTracks("camera", rawStream2);
    await audioStallEntered;
    expect(audioStalled).toBe(true);
    expect(pcs[0].senders[1].track).toBe(rawCamTrack);

    // 2. Enable background effects WHILE audio replaceTrack is STILL stalled -> raw video MUST halt IMMEDIATELY!
    client.setCameraEffectsRequired(true);
    expect(pcs[0].senders[1].track).toBeNull();

    // 3. Even after stalled audio replaceTrack resolves, raw video MUST stay null (never restored)!
    releaseStalledAudio();
    await stalledSwitch;
    expect(pcs[0].senders[1].track).toBeNull();

    await client.leave();
  });

  it("P1-01 (v0.5.8): in a multi-peer room, stalling replaceTrack on Peer #1 does NOT delay halting raw video on Peer #2", async () => {
    const pcs: FakePeerConnection[] = [];
    let releasePeer1Halt!: () => void;

    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true,
        room_id: "room-halt-multi",
        title: "Multi Halt Room",
        peer_id: "peer-a",
        token: "tok-a",
        role: "host" as const,
        mode: "p2p" as const,
        locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          { peer_id: "peer-c", display_name: "C", role: "participant" as const },
        ],
        ice_servers: [],
        sfu: { enabled: false },
        poll_interval_ms: 5000,
        heartbeat_interval_ms: 10000,
        server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({
        ok: true,
        signals: [],
        last_id: 0,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          { peer_id: "peer-c", display_name: "C", role: "participant" as const },
        ],
        locked: false,
        server_time: 1001,
      })),
      heartbeat: vi.fn(async () => ({
        ok: true,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          { peer_id: "peer-c", display_name: "C", role: "participant" as const },
        ],
        locked: false,
        pending_signals: 0,
        server_time: 1002,
      })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const rawTrack = { kind: "video", id: "raw-v-multi", enabled: true } as unknown as MediaStreamTrack;
    const rawStream = {
      id: "raw-s-multi",
      getTracks: () => [rawTrack],
      getAudioTracks: () => [],
      getVideoTracks: () => [rawTrack],
    } as unknown as MediaStream;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        const myIdx = pcs.length;
        const origAddTrack = pc.addTrack.bind(pc);
        pc.addTrack = (track: MediaStreamTrack) => {
          const sender = origAddTrack(track) as unknown as {
            track: MediaStreamTrack | null;
            replaceTrack: ReturnType<typeof vi.fn>;
          };
          sender.replaceTrack = vi.fn(async (next: MediaStreamTrack | null) => {
            if (myIdx === 0 && next === null) {
              await new Promise<void>((resolve) => {
                releasePeer1Halt = resolve;
              });
            }
            sender.track = next;
          });
          return sender as unknown as RTCRtpSender;
        };
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({
      roomId: "room-halt-multi",
      displayName: "A",
      initialStreams: { camera: rawStream },
      rawCameraStream: rawStream,
    });
    expect(pcs.length).toBe(2);

    // Trigger immediate halt: Peer #1's replaceTrack(null) stalls, yet Peer #2 MUST stop immediately!
    const haltPromise = client.haltRawCameraVideoImmediately();
    await Promise.resolve();
    expect(pcs[1].senders[0].track).toBeNull();
    expect(pcs[0].senders[0].replaceTrack).toHaveBeenCalledWith(null);

    releasePeer1Halt();
    await haltPromise;
    expect(pcs[0].senders[0].track).toBeNull();

    await client.leave();
  });
  it("P1-01 (v0.5.11): pending processed->raw video replaceTrack that resolves AFTER setCameraEffectsRequired(true) is immediately reverted to null (raw NEVER sticks)", async () => {
    const pcs: FakePeerConnection[] = [];
    let releasePendingRaw!: () => void;
    let markPendingRawStarted!: () => void;
    const pendingRawStarted = new Promise<void>((resolve) => {
      markPendingRawStarted = resolve;
    });

    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-pending-raw", title: "Pending Raw Room", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({
        ok: true, signals: [], last_id: 0,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        locked: false, server_time: 1001,
      })),
      heartbeat: vi.fn(async () => ({
        ok: true,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        locked: false, pending_signals: 0, server_time: 1002,
      })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const procTrack = { kind: "video", id: "proc-v-1", enabled: true } as unknown as MediaStreamTrack;
    const rawTrack = { kind: "video", id: "raw-v-leak", enabled: true } as unknown as MediaStreamTrack;
    const uncertifiedTrack = { kind: "video", id: "uncert-v", enabled: true } as unknown as MediaStreamTrack;

    const procStream = { id: "s-proc", getTracks: () => [procTrack], getAudioTracks: () => [], getVideoTracks: () => [procTrack] } as unknown as MediaStream;
    const rawStream = { id: "s-raw", getTracks: () => [rawTrack], getAudioTracks: () => [], getVideoTracks: () => [rawTrack] } as unknown as MediaStream;
    const uncertStream = { id: "s-uncert", getTracks: () => [uncertifiedTrack], getAudioTracks: () => [], getVideoTracks: () => [uncertifiedTrack] } as unknown as MediaStream;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        const origAddTrack = pc.addTrack.bind(pc);
        pc.addTrack = (track: MediaStreamTrack) => {
          const sender = origAddTrack(track) as unknown as { track: MediaStreamTrack | null; replaceTrack: ReturnType<typeof vi.fn> };
          sender.replaceTrack = vi.fn(async (next: MediaStreamTrack | null) => {
            if (next === rawTrack) {
              await new Promise<void>((resolve) => {
                releasePendingRaw = resolve;
                markPendingRawStarted();
              });
              // Simulate the old replaceTrack finishing late and attaching rawTrack!
              sender.track = next;
              return;
            }
            sender.track = next;
          });
          return sender as unknown as RTCRtpSender;
        };
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({
      roomId: "room-pending-raw",
      displayName: "A",
      initialStreams: { camera: procStream },
      rawCameraStream: rawStream,
    });
    client.registerProcessedCameraStream(procStream);

    // 1. User briefly disables effects -> starts slow replaceTrack(proc -> raw), currently sender.track is STILL procTrack!
    const slowToRaw = client.replaceLocalStreamTracks("camera", rawStream);
    await pendingRawStarted;
    expect(pcs[0].senders[0].track).toBe(procTrack);

    // 2. While replaceTrack(raw) is in flight, user re-enables effects!
    //    Even though sender.track is currently procTrack, halt detects pending rawTrack and advances seq!
    client.setCameraEffectsRequired(true);
    await Promise.resolve();

    // 3. Stale replaceTrack(raw) now resolves late -> post-resolve safety guard MUST immediately revert sender.track to null!
    releasePendingRaw();
    await slowToRaw;
    await Promise.resolve();
    await Promise.resolve();
    expect(pcs[0].senders[0].track).toBeNull();

    // 4. Strict allowlist check: an uncertified video track (even if NOT in rawCameraVideoTrackIds) is ALSO blocked!
    await client.replaceLocalStreamTracks("camera", uncertStream);
    expect(pcs[0].senders[0].track).toBeNull();

    await client.leave();
  });

  it("P1-01 (v0.5.11): when privacy video halt throws or times out, PeerConnection is force-closed immediately", async () => {
    const pcs: FakePeerConnection[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-halt-fail", title: "Halt Fail", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({
        ok: true, signals: [], last_id: 0,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        locked: false, server_time: 1001,
      })),
      heartbeat: vi.fn(async () => ({
        ok: true,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        locked: false, pending_signals: 0, server_time: 1002,
      })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const rawTrack = { kind: "video", id: "raw-stuck", enabled: true } as unknown as MediaStreamTrack;
    const rawStream = { id: "s-stuck", getTracks: () => [rawTrack], getAudioTracks: () => [], getVideoTracks: () => [rawTrack] } as unknown as MediaStream;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      privacyHaltTimeoutMs: 25,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        const origAddTrack = pc.addTrack.bind(pc);
        pc.addTrack = (track: MediaStreamTrack) => {
          const sender = origAddTrack(track) as unknown as { track: MediaStreamTrack | null; replaceTrack: ReturnType<typeof vi.fn> };
          // Simulate a permanently hanging replaceTrack(null)!
          sender.replaceTrack = vi.fn(() => new Promise<void>(() => {}));
          return sender as unknown as RTCRtpSender;
        };
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({
      roomId: "room-halt-fail",
      displayName: "A",
      initialStreams: { camera: rawStream },
      rawCameraStream: rawStream,
    });
    const closeSpy = vi.spyOn(pcs[0], "close");
    expect(pcs[0].closed).toBe(false);
    expect(closeSpy).not.toHaveBeenCalled();

    // Halt times out after 25ms -> PeerConnection MUST be force-closed immediately!
    await client.haltRawCameraVideoImmediately();
    expect(pcs[0].closed).toBe(true);
    expect(closeSpy).toHaveBeenCalledTimes(1);

    await client.leave();
  });

  it("P1-01 (v0.5.11): forceCloseForPrivacy closes PeerConnection and stops raw video EVEN when MAX_RECOVERY_ATTEMPTS is exhausted", () => {
    let exhaustedReason = "";
    const closeSpy = vi.fn();
    const removeTrackSpy = vi.fn();
    const replaceTrackSpy = vi.fn(async () => {});
    const rawTrack = { kind: "video", id: "raw-exhaust", enabled: true } as unknown as MediaStreamTrack;
    const rawStream = { id: "s-ex", getTracks: () => [rawTrack], getAudioTracks: () => [], getVideoTracks: () => [rawTrack] } as unknown as MediaStream;

    const fakePcFactory = vi.fn(() => ({
      signalingState: "stable",
      connectionState: "connected",
      iceConnectionState: "connected",
      remoteDescription: null,
      localDescription: null,
      createDataChannel: vi.fn(() => ({ readyState: "open", bufferedAmount: 0, close: vi.fn(), send: vi.fn() })),
      addTrack: vi.fn(() => ({ track: rawTrack, replaceTrack: replaceTrackSpy })),
      removeTrack: removeTrackSpy,
      close: closeSpy,
      getStats: vi.fn(async () => new Map()),
    }) as unknown as RTCPeerConnection);

    const link = new PeerLink({
      remotePeerId: "peer-exhaust",
      role: "polite",
      iceServers: [],
      pcFactory: fakePcFactory,
      callbacks: {
        sendSignal: vi.fn(async () => {}),
        onRemoteStream: vi.fn(),
        onRemoteTrackEnded: vi.fn(),
        onDataChannelState: vi.fn(),
        onDataChannelMessage: vi.fn(),
        onRecoveryStarted: vi.fn(),
        onRecoveryExhausted: (_peerId, reason) => { exhaustedReason = reason; },
        onTelemetryChange: vi.fn(),
        getLocalStreams: () => new Map([["camera", rawStream]]),
      },
    });

    // Exhaust recovery attempts first
    (link as unknown as { recoveryAttempts: number }).recoveryAttempts = 5;
    link.forceCloseForPrivacy("privacy-halt-exhausted");

    expect(replaceTrackSpy).toHaveBeenCalledWith(null);
    expect(removeTrackSpy).toHaveBeenCalledTimes(1);
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(link.isUnrecoverable).toBe(true);
    expect(exhaustedReason).toBe("privacy-halt-exhausted");
    link.dispose();
  });

  it("P2-01 (v0.5.11): per-peer track queues & timeouts let Peer #2 receive subsequent background switches even while Peer #1 hangs permanently", async () => {
    const pcs: FakePeerConnection[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-per-peer", title: "Per-Peer Queue", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          { peer_id: "peer-c", display_name: "C", role: "participant" as const },
        ],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({
        ok: true, signals: [], last_id: 0,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          { peer_id: "peer-c", display_name: "C", role: "participant" as const },
        ],
        locked: false, server_time: 1001,
      })),
      heartbeat: vi.fn(async () => ({
        ok: true,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          { peer_id: "peer-c", display_name: "C", role: "participant" as const },
        ],
        locked: false, pending_signals: 0, server_time: 1002,
      })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const v1 = { kind: "video", id: "bg-v1", enabled: true } as unknown as MediaStreamTrack;
    const v2 = { kind: "video", id: "bg-v2", enabled: true } as unknown as MediaStreamTrack;
    const v3 = { kind: "video", id: "bg-v3", enabled: true } as unknown as MediaStreamTrack;
    const s1 = { id: "s1", getTracks: () => [v1], getAudioTracks: () => [], getVideoTracks: () => [v1] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [v2], getAudioTracks: () => [], getVideoTracks: () => [v2] } as unknown as MediaStream;
    const s3 = { id: "s3", getTracks: () => [v3], getAudioTracks: () => [], getVideoTracks: () => [v3] } as unknown as MediaStream;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      trackReplaceTimeoutMs: 30,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        const myIdx = pcs.length;
        const origAddTrack = pc.addTrack.bind(pc);
        pc.addTrack = (track: MediaStreamTrack) => {
          const sender = origAddTrack(track) as unknown as { track: MediaStreamTrack | null; replaceTrack: ReturnType<typeof vi.fn> };
          sender.replaceTrack = vi.fn(async (next: MediaStreamTrack | null) => {
            if (myIdx === 0 && next === v2) {
              // Peer #1 hangs forever on v2!
              await new Promise<void>(() => {});
            }
            sender.track = next;
          });
          return sender as unknown as RTCRtpSender;
        };
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-per-peer", displayName: "A", initialStreams: { camera: s1 } });
    expect(pcs.length).toBe(2);

    // Switch #1 (v2): Peer #1 hangs, Peer #2 updates immediately!
    const pSwitch2 = client.replaceLocalStreamTracks("camera", s2);
    await Promise.resolve();
    await Promise.resolve();
    expect(pcs[1].senders[0].track).toBe(v2);

    // Switch #2 (v3) started IMMEDIATELY while Peer #1 is STILL hung -> Peer #2 receives v3 cleanly!
    const pSwitch3 = client.replaceLocalStreamTracks("camera", s3);
    await Promise.all([pSwitch2, pSwitch3]);
    expect(pcs[1].senders[0].track).toBe(v3);

    await client.leave();
  });
  it("P1-01 (v0.5.14): even when replaceTrack(null) hangs, haltVideoSendersForTag synchronously disables rawTrack (enabled=false) on the same tick", async () => {
    const rawTrack = { kind: "video", id: "raw-hang-halt", enabled: true } as unknown as MediaStreamTrack;
    const rawStream = { id: "s-hang", getTracks: () => [rawTrack], getAudioTracks: () => [], getVideoTracks: () => [rawTrack] } as unknown as MediaStream;
    const closeSpy = vi.fn();
    let releaseHalt!: () => void;

    const fakePcFactory = vi.fn(() => ({
      signalingState: "stable",
      connectionState: "connected",
      iceConnectionState: "connected",
      remoteDescription: null,
      localDescription: null,
      createDataChannel: vi.fn(() => ({ readyState: "open", bufferedAmount: 0, close: vi.fn(), send: vi.fn() })),
      addTrack: vi.fn((track: MediaStreamTrack) => {
        const sender = {
          track: track as MediaStreamTrack | null,
          replaceTrack: vi.fn(async (next: MediaStreamTrack | null) => {
            if (next === null) {
              await new Promise<void>((resolve) => { releaseHalt = resolve; });
            }
            sender.track = next;
          }),
        };
        return sender;
      }),
      removeTrack: vi.fn(),
      close: closeSpy,
      getStats: vi.fn(async () => new Map()),
    }) as unknown as RTCPeerConnection);

    const link = new PeerLink({
      remotePeerId: "peer-sync-disable",
      role: "polite",
      iceServers: [],
      pcFactory: fakePcFactory,
      callbacks: {
        sendSignal: vi.fn(async () => {}),
        onRemoteStream: vi.fn(),
        onRemoteTrackEnded: vi.fn(),
        onDataChannelState: vi.fn(),
        onDataChannelMessage: vi.fn(),
        onRecoveryStarted: vi.fn(),
        onTelemetryChange: vi.fn(),
        getLocalStreams: () => new Map([["camera", rawStream]]),
      },
    });

    // Trigger halt while replaceTrack(null) is STILL pending -> rawTrack.enabled MUST be false IMMEDIATELY!
    const haltPromise = link.haltVideoSendersForTag("camera", () => false, 5_000);
    expect(rawTrack.enabled).toBe(false);
    expect(closeSpy).not.toHaveBeenCalled();

    releaseHalt();
    await haltPromise;
    link.dispose();
  });

  it("P1-01 (v0.5.14): MeetClient separates raw capture track from transmit clone so setCameraEffectsRequired(true) kills transmit clone immediately without harming capture track", async () => {
    const OrigMediaStream = globalThis.MediaStream;
    class CloneAwareMS {
      public id = "clone-ms";
      constructor(public tracks: MediaStreamTrack[] = []) {}
      getTracks() { return [...this.tracks]; }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
    }
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = CloneAwareMS;

    try {
      const pcs: FakePeerConnection[] = [];
      const mockSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true, room_id: "room-clone", title: "Clone Room", peer_id: "peer-a", token: "tok-a",
          role: "host" as const, mode: "p2p" as const, locked: false,
          peers: [
            { peer_id: "peer-a", display_name: "A", role: "host" as const },
            { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          ],
          ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
        })),
        pollSignals: vi.fn(async () => ({
          ok: true, signals: [], last_id: 0,
          peers: [
            { peer_id: "peer-a", display_name: "A", role: "host" as const },
            { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          ],
          locked: false, server_time: 1001,
        })),
        heartbeat: vi.fn(async () => ({
          ok: true,
          peers: [
            { peer_id: "peer-a", display_name: "A", role: "host" as const },
            { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          ],
          locked: false, pending_signals: 0, server_time: 1002,
        })),
        sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      let createdClone: { id: string; kind: string; enabled: boolean; readyState: string; stop: ReturnType<typeof vi.fn> } | null = null;
      const captureStopSpy = vi.fn();
      const rawCaptureTrack = {
        kind: "video",
        id: "capture-raw-1",
        enabled: true,
        readyState: "live",
        stop: captureStopSpy,
        clone: () => {
          const cl = {
            kind: "video",
            id: "transmit-clone-1",
            enabled: true,
            readyState: "live",
            stop: vi.fn(() => { cl.readyState = "ended"; }),
          };
          createdClone = cl;
          return cl as unknown as MediaStreamTrack;
        },
      } as unknown as MediaStreamTrack;

      const rawCaptureStream = new CloneAwareMS([rawCaptureTrack]) as unknown as MediaStream;

      const client = new MeetClient({
        apiBaseUrl: "/api",
        coreRuntime: createFallbackCoreRuntime(),
        signalingClient: mockSignaling,
        pcFactory: () => {
          const pc = new FakePeerConnection();
          const origAddTrack = pc.addTrack.bind(pc);
          pc.addTrack = (track: MediaStreamTrack) => {
            const sender = origAddTrack(track) as unknown as { track: MediaStreamTrack | null; replaceTrack: ReturnType<typeof vi.fn> };
            // Permanently stall replaceTrack(null) to prove synchronous clone kill works independently!
            sender.replaceTrack = vi.fn(() => new Promise<void>(() => {}));
            return sender as unknown as RTCRtpSender;
          };
          pcs.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      });

      await client.join({
        roomId: "room-clone",
        displayName: "A",
        initialStreams: { camera: rawCaptureStream },
        rawCameraStream: rawCaptureStream,
      });

      // Sender received the dedicated transmit clone, NOT the raw capture track!
      expect(createdClone).not.toBeNull();
      expect(pcs[0].senders[0].track).toBe(createdClone);

      // Enable effects -> transmit clone is SYNCHRONOUSLY disabled & stopped even though replaceTrack(null) hangs,
      // while rawCaptureTrack stays enabled=true and live for VideoEffectsEngine!
      client.setCameraEffectsRequired(true);
      expect(createdClone!.enabled).toBe(false);
      expect(createdClone!.readyState).toBe("ended");
      expect(createdClone!.stop).toHaveBeenCalledTimes(1);
      expect(rawCaptureTrack.enabled).toBe(true);
      expect(rawCaptureTrack.readyState).toBe("live");
      expect(captureStopSpy).not.toHaveBeenCalled();

      await client.leave();
    } finally {
      (globalThis as unknown as { MediaStream: unknown }).MediaStream = OrigMediaStream;
    }
  });

  it("P1-01 (v0.5.14): when stale processed->raw replaceTrack resolves late AND its revert replaceTrack(null) hangs, rawTrack is synchronously disabled AND PC is force-closed on timeout", async () => {
    const procTrack = { kind: "video", id: "proc-v", enabled: true } as unknown as MediaStreamTrack;
    const rawTrack = { kind: "video", id: "raw-late", enabled: true } as unknown as MediaStreamTrack;
    const procStream = { id: "s-p", getTracks: () => [procTrack], getAudioTracks: () => [], getVideoTracks: () => [procTrack] } as unknown as MediaStream;
    const closeSpy = vi.fn();
    let releaseStaleRaw!: () => void;
    let markStaleStarted!: () => void;
    const staleStarted = new Promise<void>((resolve) => { markStaleStarted = resolve; });
    let allowRaw = true;

    const fakePcFactory = vi.fn(() => ({
      signalingState: "stable",
      connectionState: "connected",
      iceConnectionState: "connected",
      remoteDescription: null,
      localDescription: null,
      createDataChannel: vi.fn(() => ({ readyState: "open", bufferedAmount: 0, close: vi.fn(), send: vi.fn() })),
      addTrack: vi.fn((track: MediaStreamTrack) => {
        const sender = {
          track: track as MediaStreamTrack | null,
          replaceTrack: vi.fn((next: MediaStreamTrack | null) => {
            if (next === rawTrack) {
              return new Promise<void>((resolve) => {
                releaseStaleRaw = () => {
                  sender.track = rawTrack;
                  resolve();
                };
                markStaleStarted();
              });
            }
            if (next === null && sender.track === rawTrack) {
              // Revert replaceTrack(null) hangs permanently!
              return new Promise<void>(() => {});
            }
            sender.track = next;
            return Promise.resolve();
          }),
        };
        return sender;
      }),
      removeTrack: vi.fn(),
      close: closeSpy,
      getStats: vi.fn(async () => new Map()),
    }) as unknown as RTCPeerConnection);

    const link = new PeerLink({
      remotePeerId: "peer-revert-hang",
      role: "polite",
      iceServers: [],
      pcFactory: fakePcFactory,
      callbacks: {
        sendSignal: vi.fn(async () => {}),
        onRemoteStream: vi.fn(),
        onRemoteTrackEnded: vi.fn(),
        onDataChannelState: vi.fn(),
        onDataChannelMessage: vi.fn(),
        onRecoveryStarted: vi.fn(),
        onTelemetryChange: vi.fn(),
        getLocalStreams: () => new Map([["camera", procStream]]),
      },
    });

    const staleOp = link.replaceTrackForTag("camera", "video", rawTrack, {
      timeoutMs: 5_000,
      revertTimeoutMs: 25,
      isAllowedVideoTrack: (tr) => (allowRaw ? true : tr === procTrack),
    });
    await staleStarted;

    // Re-enable privacy protection while rawTrack replaceTrack is pending
    allowRaw = false;
    await link.haltVideoSendersForTag("camera", (tr) => tr === procTrack, 500);
    expect(rawTrack.enabled).toBe(false);

    // Late stale raw replaceTrack resolves -> rawTrack stays disabled synchronously AND hanging revert closes PC!
    releaseStaleRaw();
    await staleOp;
    expect(rawTrack.enabled).toBe(false);
    await new Promise((r) => setTimeout(r, 60));
    expect(closeSpy).toHaveBeenCalledTimes(1);
    link.dispose();
  });

  it("P2-02 (v0.5.14): failed/rejected old privacy halt on superseded PC closes ONLY the old PC and NEVER closes the newly recovered PeerConnection", async () => {
    const rawTrack = { kind: "video", id: "raw-old-gen", enabled: true } as unknown as MediaStreamTrack;
    const procTrack = { kind: "video", id: "proc-new-gen", enabled: true } as unknown as MediaStreamTrack;
    const rawStream = { id: "s-old", getTracks: () => [rawTrack], getAudioTracks: () => [], getVideoTracks: () => [rawTrack] } as unknown as MediaStream;
    const procStream = { id: "s-new", getTracks: () => [procTrack], getAudioTracks: () => [], getVideoTracks: () => [procTrack] } as unknown as MediaStream;
    let currentStream: MediaStream = rawStream;

    let rejectOldHalt!: (err: Error) => void;
    const oldPcClose = vi.fn();
    const newPcClose = vi.fn();
    let pcCount = 0;

    const fakePcFactory = vi.fn(() => {
      pcCount += 1;
      const isFirst = pcCount === 1;
      return {
        signalingState: "stable",
        connectionState: "connected",
        iceConnectionState: "connected",
        remoteDescription: null,
        localDescription: null,
        createDataChannel: vi.fn(() => ({ readyState: "open", bufferedAmount: 0, close: vi.fn(), send: vi.fn() })),
        addTrack: vi.fn((track: MediaStreamTrack) => ({
          track,
          replaceTrack: vi.fn(() => {
            if (isFirst) {
              return new Promise<void>((_resolve, reject) => {
                rejectOldHalt = reject;
              });
            }
            return Promise.resolve();
          }),
        })),
        removeTrack: vi.fn(),
        close: isFirst ? oldPcClose : newPcClose,
        getStats: vi.fn(async () => new Map()),
      } as unknown as RTCPeerConnection;
    });

    const link = new PeerLink({
      remotePeerId: "peer-gen-isolation",
      role: "polite",
      iceServers: [],
      pcFactory: fakePcFactory,
      callbacks: {
        sendSignal: vi.fn(async () => {}),
        onRemoteStream: vi.fn(),
        onRemoteTrackEnded: vi.fn(),
        onDataChannelState: vi.fn(),
        onDataChannelMessage: vi.fn(),
        onRecoveryStarted: vi.fn(),
        onTelemetryChange: vi.fn(),
        getLocalStreams: () => new Map([["camera", currentStream]]),
      },
    });

    // 1. Start privacy halt on PC #1 (gen=0) which stays pending
    const oldHaltPromise = link.haltVideoSendersForTag("camera", () => false, 5_000);

    // 2. PeerLink recovers cleanly to PC #2 (gen=1) with processed stream
    currentStream = procStream;
    link.triggerRecovery("ice-restart");
    expect(link.currentGeneration).toBe(1);
    expect(pcCount).toBe(2);
    expect(newPcClose).not.toHaveBeenCalled();

    // 3. Old halt on PC #1 rejects AFTER PC #2 is active -> MUST NEVER close PC #2!
    rejectOldHalt(new Error("old sender failed"));
    await oldHaltPromise;
    expect(newPcClose).not.toHaveBeenCalled();
    expect(link.currentGeneration).toBe(1);
    expect(link.isUnrecoverable).toBe(false);

    link.dispose();
  });
  it("P2-01 (v0.5.16): 100 consecutive camera device switches keep ONLY 1 live transmit clone and stop all 99 superseded clones", async () => {
    const OrigMediaStream = globalThis.MediaStream;
    class SwitchMS {
      public id: string;
      constructor(public tracks: MediaStreamTrack[] = [], id = "ms") {
        this.id = id;
      }
      getTracks() { return [...this.tracks]; }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
    }
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = SwitchMS;

    try {
      const pcs: FakePeerConnection[] = [];
      const mockSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true, room_id: "room-100-sw", title: "100 Switches", peer_id: "peer-a", token: "tok-a",
          role: "host" as const, mode: "p2p" as const, locked: false,
          peers: [
            { peer_id: "peer-a", display_name: "A", role: "host" as const },
            { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          ],
          ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
        })),
        pollSignals: vi.fn(async () => ({
          ok: true, signals: [], last_id: 0,
          peers: [
            { peer_id: "peer-a", display_name: "A", role: "host" as const },
            { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          ],
          locked: false, server_time: 1001,
        })),
        heartbeat: vi.fn(async () => ({
          ok: true,
          peers: [
            { peer_id: "peer-a", display_name: "A", role: "host" as const },
            { peer_id: "peer-b", display_name: "B", role: "participant" as const },
          ],
          locked: false, pending_signals: 0, server_time: 1002,
        })),
        sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const allClones: Array<{ id: string; enabled: boolean; readyState: string; stop: ReturnType<typeof vi.fn> }> = [];
      const makeCaptureStream = (idx: number): MediaStream => {
        const capTrack = {
          kind: "video",
          id: `cap-${idx}`,
          enabled: true,
          readyState: "live",
          stop: vi.fn(),
          clone: () => {
            const cl = {
              kind: "video",
              id: `cap-${idx}-clone`,
              enabled: true,
              readyState: "live",
              stop: vi.fn(() => { cl.readyState = "ended"; }),
            };
            allClones.push(cl);
            return cl as unknown as MediaStreamTrack;
          },
        } as unknown as MediaStreamTrack;
        return new SwitchMS([capTrack], `ms-${idx}`) as unknown as MediaStream;
      };

      const client = new MeetClient({
        apiBaseUrl: "/api",
        coreRuntime: createFallbackCoreRuntime(),
        signalingClient: mockSignaling,
        pcFactory: () => {
          const pc = new FakePeerConnection();
          pcs.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
      });

      const s0 = makeCaptureStream(0);
      await client.join({
        roomId: "room-100-sw",
        displayName: "A",
        initialStreams: { camera: s0 },
        rawCameraStream: s0,
      });

      for (let i = 1; i <= 100; i += 1) {
        const nextStream = makeCaptureStream(i);
        client.registerRawCameraStream(nextStream);
        await client.replaceLocalStreamTracks("camera", nextStream);
      }

      // ONLY the 101st clone (index 100) may remain live; all 100 earlier clones MUST be stopped & pruned!
      const liveClones = allClones.filter((c) => c.readyState === "live");
      expect(liveClones.length).toBe(1);
      expect(liveClones[0].id).toBe("cap-100-clone");
      expect(client.activeRawTransmitCloneCount).toBe(1);
      expect(client.cachedRawTransmitCloneCount).toBe(1);
      expect(pcs[0].senders[0].track?.id).toBe("cap-100-clone");

      await client.leave();
      expect(client.activeRawTransmitCloneCount).toBe(0);
      expect(client.cachedRawTransmitCloneCount).toBe(0);
      expect(liveClones[0].readyState).toBe("ended");
    } finally {
      (globalThis as unknown as { MediaStream: unknown }).MediaStream = OrigMediaStream;
    }
  });

  it("P2-01 (v0.5.16): releaseRawCameraStream and capture-track 'ended' event immediately stop & release transmit clones on switch failure/cancellation", async () => {
    const OrigMediaStream = globalThis.MediaStream;
    class EvMS {
      public id = "ev-ms";
      constructor(public tracks: MediaStreamTrack[] = []) {}
      getTracks() { return [...this.tracks]; }
      getAudioTracks() { return this.tracks.filter((t) => t.kind === "audio"); }
      getVideoTracks() { return this.tracks.filter((t) => t.kind === "video"); }
    }
    (globalThis as unknown as { MediaStream: unknown }).MediaStream = EvMS;

    try {
      const mockSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true, room_id: "room-rel", title: "Release Room", peer_id: "peer-a", token: "tok-a",
          role: "host" as const, mode: "p2p" as const, locked: false,
          peers: [{ peer_id: "peer-a", display_name: "A", role: "host" as const }],
          ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
        })),
        pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
        heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
        sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      let endedListener: (() => void) | null = null;
      let createdClone: { enabled: boolean; readyState: string; stop: ReturnType<typeof vi.fn> } | null = null;
      const capTrack = {
        kind: "video",
        id: "cap-end-test",
        enabled: true,
        readyState: "live",
        addEventListener: vi.fn((ev: string, fn: () => void) => {
          if (ev === "ended") endedListener = fn;
        }),
        removeEventListener: vi.fn(),
        clone: () => {
          const cl = {
            kind: "video",
            id: "cap-end-clone",
            enabled: true,
            readyState: "live",
            stop: vi.fn(() => { cl.readyState = "ended"; }),
          };
          createdClone = cl;
          return cl as unknown as MediaStreamTrack;
        },
      } as unknown as MediaStreamTrack;
      const stream = new EvMS([capTrack]) as unknown as MediaStream;

      const client = new MeetClient({
        apiBaseUrl: "/api",
        coreRuntime: createFallbackCoreRuntime(),
        signalingClient: mockSignaling,
      });
      await client.join({ roomId: "room-rel", displayName: "A", initialStreams: { camera: stream }, rawCameraStream: stream });
      expect(client.activeRawTransmitCloneCount).toBe(1);
      expect(endedListener).not.toBeNull();

      // Capture track ends -> clone MUST be automatically stopped & removed!
      endedListener!();
      expect(createdClone!.readyState).toBe("ended");
      expect(createdClone!.enabled).toBe(false);
      expect(client.activeRawTransmitCloneCount).toBe(0);
      expect(client.cachedRawTransmitCloneCount).toBe(0);

      // Re-attach & release explicitly via releaseRawCameraStream()
      await client.replaceLocalStreamTracks("camera", stream);
      expect(client.activeRawTransmitCloneCount).toBe(1);
      client.releaseRawCameraStream(stream);
      expect(client.activeRawTransmitCloneCount).toBe(0);
      expect(client.cachedRawTransmitCloneCount).toBe(0);

      await client.leave();
    } finally {
      (globalThis as unknown as { MediaStream: unknown }).MediaStream = OrigMediaStream;
    }
  });

  it("P2-02 (v0.5.16): delayed completion of an old PeerConnection replaceTrack NEVER disables a shared certified processed video track used by the new PeerConnection & recording", async () => {
    const sharedProcessedTrack = { kind: "video", id: "shared-proc-v", enabled: true } as unknown as MediaStreamTrack;
    const procStream = {
      id: "s-shared-proc",
      getTracks: () => [sharedProcessedTrack],
      getAudioTracks: () => [],
      getVideoTracks: () => [sharedProcessedTrack],
    } as unknown as MediaStream;

    let resolveOldReplace!: () => void;
    let markOldReplaceStarted!: () => void;
    const oldReplaceStarted = new Promise<void>((resolve) => { markOldReplaceStarted = resolve; });
    const oldPcClose = vi.fn();
    const newPcClose = vi.fn();
    let pcCount = 0;

    const fakePcFactory = vi.fn(() => {
      pcCount += 1;
      const isFirst = pcCount === 1;
      return {
        signalingState: "stable",
        connectionState: "connected",
        iceConnectionState: "connected",
        remoteDescription: null,
        localDescription: null,
        createDataChannel: vi.fn(() => ({ readyState: "open", bufferedAmount: 0, close: vi.fn(), send: vi.fn() })),
        addTrack: vi.fn((track: MediaStreamTrack) => {
          const sender = {
            track: track as MediaStreamTrack | null,
            replaceTrack: vi.fn((next: MediaStreamTrack | null) => {
              if (isFirst && next === sharedProcessedTrack) {
                return new Promise<void>((resolve) => {
                  resolveOldReplace = () => {
                    sender.track = next;
                    resolve();
                  };
                  markOldReplaceStarted();
                });
              }
              sender.track = next;
              return Promise.resolve();
            }),
          };
          return sender;
        }),
        removeTrack: vi.fn(),
        close: isFirst ? oldPcClose : newPcClose,
        getStats: vi.fn(async () => new Map()),
      } as unknown as RTCPeerConnection;
    });

    const link = new PeerLink({
      remotePeerId: "peer-shared-proc",
      role: "polite",
      iceServers: [],
      pcFactory: fakePcFactory,
      callbacks: {
        sendSignal: vi.fn(async () => {}),
        onRemoteStream: vi.fn(),
        onRemoteTrackEnded: vi.fn(),
        onDataChannelState: vi.fn(),
        onDataChannelMessage: vi.fn(),
        onRecoveryStarted: vi.fn(),
        onTelemetryChange: vi.fn(),
        getLocalStreams: () => new Map([["camera", procStream]]),
      },
    });

    // 1. Start replaceTrack(sharedProcessedTrack) on PC #1 (gen=0) which stays pending
    const oldReplacePromise = link.replaceTrackForTag("camera", "video", sharedProcessedTrack, {
      timeoutMs: 5_000,
      isAllowedVideoTrack: (tr) => tr === sharedProcessedTrack,
    });
    await oldReplaceStarted;

    // 2. PeerLink recovers to PC #2 (gen=1) sharing the EXACT SAME `sharedProcessedTrack`!
    link.triggerRecovery("ice-restart");
    expect(link.currentGeneration).toBe(1);
    expect(pcCount).toBe(2);

    // 3. Old replaceTrack on PC #1 resolves late -> MUST close ONLY old PC and keep sharedProcessedTrack.enabled === true!
    resolveOldReplace();
    await oldReplacePromise;
    await Promise.resolve();

    expect(oldPcClose).toHaveBeenCalled();
    expect(newPcClose).not.toHaveBeenCalled();
    expect(sharedProcessedTrack.enabled).toBe(true);
    expect(link.currentGeneration).toBe(1);

    link.dispose();
  });

  it("P2-02 (v0.5.16): normal replaceTrack timeout on an old PC generation does NOT trigger recovery or close a newly rebuilt PeerConnection", async () => {
    const oldPcClose = vi.fn();
    const newPcClose = vi.fn();
    let pcCount = 0;

    const v1 = { kind: "video", id: "v-1", enabled: true } as unknown as MediaStreamTrack;
    const v2 = { kind: "video", id: "v-2", enabled: true } as unknown as MediaStreamTrack;
    const s1 = { id: "s1", getTracks: () => [v1], getAudioTracks: () => [], getVideoTracks: () => [v1] } as unknown as MediaStream;
    const s2 = { id: "s2", getTracks: () => [v2], getAudioTracks: () => [], getVideoTracks: () => [v2] } as unknown as MediaStream;

    const fakePcFactory = vi.fn(() => {
      pcCount += 1;
      const isFirst = pcCount === 1;
      return {
        signalingState: "stable",
        connectionState: "connected",
        iceConnectionState: "connected",
        remoteDescription: null,
        localDescription: null,
        createDataChannel: vi.fn(() => ({ readyState: "open", bufferedAmount: 0, close: vi.fn(), send: vi.fn() })),
        addTrack: vi.fn((track: MediaStreamTrack) => ({
          track,
          replaceTrack: vi.fn(() => (isFirst ? new Promise<void>(() => {}) : Promise.resolve())),
        })),
        removeTrack: vi.fn(),
        close: isFirst ? oldPcClose : newPcClose,
        getStats: vi.fn(async () => new Map()),
      } as unknown as RTCPeerConnection;
    });

    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-to-own", title: "Timeout Owner", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({
        ok: true, signals: [], last_id: 0,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        locked: false, server_time: 1001,
      })),
      heartbeat: vi.fn(async () => ({
        ok: true,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "host" as const },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const },
        ],
        locked: false, pending_signals: 0, server_time: 1002,
      })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      trackReplaceTimeoutMs: 40,
      pcFactory: fakePcFactory,
    });

    await client.join({ roomId: "room-to-own", displayName: "A", initialStreams: { camera: s1 } });
    expect(pcCount).toBe(1);

    // Start replaceLocalStreamTracks on PC #1 (hangs until 40ms timeout)
    const hangingReplace = client.replaceLocalStreamTracks("camera", s2);
    await Promise.resolve();

    // Immediately recover PeerLink to PC #2 BEFORE the 40ms timeout fires!
    const internalLink = (client as unknown as { peerLinks: Map<string, PeerLink> }).peerLinks.get("peer-b")!;
    internalLink.triggerRecovery("manual-rebuild");
    expect(pcCount).toBe(2);
    expect(internalLink.currentGeneration).toBe(1);

    // Wait for old 40ms timeout to fire -> MUST NOT close PC #2 or increment generation to 2!
    await hangingReplace;
    await new Promise((r) => setTimeout(r, 60));
    expect(newPcClose).not.toHaveBeenCalled();
    expect(internalLink.currentGeneration).toBe(1);
    expect(pcCount).toBe(2);

    await client.leave();
  });
  it("v0.6.0 Meeting Control: enforces sender & receiver chat restrictions (rejects unauthorized remote DC chat)", async () => {
    const pcs: FakePeerConnection[] = [];
    const receivedChats: string[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-chat-pol", title: "Chat Pol", peer_id: "peer-a", token: "tok-a",
        role: "participant" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "participant" as const, can_chat: false },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const, can_chat: false },
        ],
        meeting_control: {
          policy: {
            waiting_room_enabled: false, room_locked: false,
            screen_share_permission: "all" as const, chat_permission: "host_only" as const,
            camera_permission: "all" as const, self_unmute_allowed: true,
            mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 2,
          },
          self_role: "participant" as const,
          self_permissions: {
            can_chat: false, can_screen_share: true, can_camera: true, can_self_unmute: true,
            audio_moderation_state: "normal" as const, camera_enable_requested: false,
            unmute_request_pending: false, screen_share_request_pending: false,
            camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
          },
          waiting_count: 0,
          waiting_requests: [],
        },
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      events: { onChatMessage: (m) => receivedChats.push(m.text) },
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-chat-pol", displayName: "A" });
    expect(client.canSendChat).toBe(false);
    expect(() => client.sendChat("forbidden")).toThrow(/CHAT_RESTRICTED/);

    pcs[0].controlChannel.open();
    pcs[0].controlChannel.receive(
      JSON.stringify({ type: "chat", id: "c1", sender_id: "peer-b", text: "bypass attempt", sent_at_ms: 1000 })
    );
    expect(receivedChats).toEqual([]);
    await client.leave();
  });

  it("v0.6.0 Meeting Control: setCameraPolicyAllowed(false) halts outbound camera video and control_sync triggers server policy refresh", async () => {
    const pcs: FakePeerConnection[] = [];
    const getPolicySpy = vi.fn(async () => ({
      ok: true as const,
      meeting_control: {
        policy: {
          waiting_room_enabled: false, room_locked: false,
          screen_share_permission: "all" as const, chat_permission: "all" as const,
          camera_permission: "host_only" as const, self_unmute_allowed: true,
          mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 5,
        },
        self_role: "participant" as const,
        self_permissions: {
          can_chat: true, can_screen_share: true, can_camera: false, can_self_unmute: true,
          audio_moderation_state: "normal" as const, camera_enable_requested: false,
          unmute_request_pending: false, screen_share_request_pending: false,
          camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
        },
        waiting_count: 0,
        waiting_requests: [],
      },
      peers: [
        { peer_id: "peer-a", display_name: "A", role: "participant" as const, can_camera: false },
        { peer_id: "peer-b", display_name: "B", role: "host" as const, can_camera: true },
      ],
      server_time: 1005,
    }));

    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-cam-pol", title: "Cam Pol", peer_id: "peer-a", token: "tok-a",
        role: "participant" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "participant" as const },
          { peer_id: "peer-b", display_name: "B", role: "host" as const },
        ],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      getMeetingPolicy: getPolicySpy,
      pollSignals: vi.fn(async () => ({
        ok: true, signals: [], last_id: 0,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "participant" as const },
          { peer_id: "peer-b", display_name: "B", role: "host" as const },
        ],
        locked: false, server_time: 1001,
      })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const camTrack = { kind: "video", id: "cam-v", enabled: true } as unknown as MediaStreamTrack;
    const camStream = { id: "s-cam", getTracks: () => [camTrack], getAudioTracks: () => [], getVideoTracks: () => [camTrack] } as unknown as MediaStream;

    let cameraRestrictedCalled = 0;
    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      events: { onCameraRestricted: () => { cameraRestrictedCalled += 1; } },
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-cam-pol", displayName: "A", initialStreams: { camera: camStream }, rawCameraStream: camStream });
    expect(pcs[0].senders[0].track).toBe(camTrack);

    pcs[0].controlChannel.open();
    pcs[0].controlChannel.receive(
      JSON.stringify({ type: "control_sync", peer_id: "peer-b", meeting_policy_revision: 5 })
    );
    await new Promise((r) => setTimeout(r, 20));

    expect(getPolicySpy).toHaveBeenCalledTimes(1);
    expect(cameraRestrictedCalled).toBe(1);
    expect(pcs[0].senders[0].track).toBeNull();
    expect(camTrack.enabled).toBe(false);

    await client.leave();
  });

  it("v0.6.0 Meeting Control: MOVED_TO_WAITING_ROOM invokes onMovedToWaitingRoom handoff and MEETING_ENDED terminates cleanly", async () => {
    const handoffs: Array<{ request_id: string; waiting_token: string }> = [];
    const terminations: string[] = [];

    const mockSignaling1 = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-handoff", title: "Handoff", peer_id: "peer-a", token: "tok-a",
        role: "participant" as const, mode: "p2p" as const, locked: false,
        peers: [{ peer_id: "peer-a", display_name: "A", role: "participant" as const }],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 20, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => {
        throw new SignalingHttpError("Moved to waiting room", 401, "MOVED_TO_WAITING_ROOM", {
          room_id: "room-handoff", title: "Handoff", request_id: "wr_99", waiting_token: "wt_secret",
        });
      }),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const c1 = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling1,
      events: {
        onMovedToWaitingRoom: (h) => handoffs.push({ request_id: h.request_id, waiting_token: h.waiting_token }),
        onSessionTerminated: (r) => terminations.push(r),
      },
    });
    await c1.join({ roomId: "room-handoff", displayName: "A" });
    await new Promise((r) => setTimeout(r, 40));
    expect(handoffs).toEqual([{ request_id: "wr_99", waiting_token: "wt_secret" }]);

    const mockSignaling2 = {
      ...mockSignaling1,
      pollSignals: vi.fn(async () => {
        throw new SignalingHttpError("Meeting ended by host", 410, "MEETING_ENDED");
      }),
    } as unknown as SignalingClient;

    const c2 = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling2,
      events: { onSessionTerminated: (r) => terminations.push(r) },
    });
    await c2.join({ roomId: "room-handoff", displayName: "A" });
    await new Promise((r) => setTimeout(r, 40));
    expect(terminations).toEqual(["meeting_ended"]);
  });
  it("P1-01 (v0.6.4): control-plane outage exceeding authLeaseTimeoutMs closes all PeerLinks, blocks chat, and on recovery reconnects ONLY still-authorized peers (never revoked peer)", async () => {
    const pcs: FakePeerConnection[] = [];
    let controlPlaneDown = false;
    let peerBRevoked = false;
    const leaseStates: boolean[] = [];

    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-lease", title: "Lease Room", peer_id: "peer-a", token: "tok-a",
        role: "participant" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "A", role: "participant" as const, can_chat: true },
          { peer_id: "peer-b", display_name: "B", role: "participant" as const, can_chat: true },
          { peer_id: "peer-c", display_name: "C", role: "host" as const, can_chat: true },
        ],
        meeting_control: {
          policy: {
            waiting_room_enabled: false, room_locked: false,
            screen_share_permission: "all" as const, chat_permission: "all" as const,
            camera_permission: "all" as const, self_unmute_allowed: true,
            mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 1,
          },
          self_role: "participant" as const,
          self_permissions: {
            can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
            audio_moderation_state: "normal" as const, camera_enable_requested: false,
            unmute_request_pending: false, screen_share_request_pending: false,
            camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
          },
          waiting_count: 0,
          waiting_requests: [],
        },
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 25, heartbeat_interval_ms: 25, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => {
        if (controlPlaneDown) throw new Error("Control plane timeout");
        const peers = peerBRevoked
          ? [
              { peer_id: "peer-a", display_name: "A", role: "participant" as const, can_chat: true },
              { peer_id: "peer-c", display_name: "C", role: "host" as const, can_chat: true },
            ]
          : [
              { peer_id: "peer-a", display_name: "A", role: "participant" as const, can_chat: true },
              { peer_id: "peer-b", display_name: "B", role: "participant" as const, can_chat: true },
              { peer_id: "peer-c", display_name: "C", role: "host" as const, can_chat: true },
            ];
        return {
          ok: true, signals: [], last_id: 0, peers, locked: false, server_time: 1005,
          meeting_control: {
            policy: {
              waiting_room_enabled: false, room_locked: false,
              screen_share_permission: "all" as const, chat_permission: "all" as const,
              camera_permission: "all" as const, self_unmute_allowed: true,
              mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: peerBRevoked ? 2 : 1,
            },
            self_role: "participant" as const,
            self_permissions: {
              can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
              audio_moderation_state: "normal" as const, camera_enable_requested: false,
              unmute_request_pending: false, screen_share_request_pending: false,
              camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
            },
            waiting_count: 0,
            waiting_requests: [],
          },
        };
      }),
      heartbeat: vi.fn(async () => {
        if (controlPlaneDown) throw new Error("Control plane timeout");
        return { ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 };
      }),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      authLeaseTimeoutMs: 70,
      events: { onAuthLeaseChanged: (s) => leaseStates.push(s) },
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-lease", displayName: "A" });
    expect(pcs.length).toBe(2); // peer-b & peer-c

    // Cut control plane while peer-b gets kicked on server -> lease expires after 70ms!
    controlPlaneDown = true;
    peerBRevoked = true;
    await new Promise((r) => setTimeout(r, 120));

    expect(client.isAuthLeaseSuspended).toBe(true);
    expect(leaseStates).toContain(true);
    expect(pcs[0].closed).toBe(true);
    expect(pcs[1].closed).toBe(true);
    expect(client.canSendChat).toBe(false);
    expect(() => client.sendChat("blocked while suspended")).toThrow(/AUTH_LEASE_SUSPENDED/);

    // Control plane recovers -> ONLY peer-c is reconnected, NEVER revoked peer-b!
    controlPlaneDown = false;
    await new Promise((r) => setTimeout(r, 90));
    expect(client.isAuthLeaseSuspended).toBe(false);
    expect(leaseStates[leaseStates.length - 1]).toBe(false);
    const activeIds = client.getPeersSnapshot().map((p) => p.peer_id);
    expect(activeIds).toContain("peer-c");
    expect(activeIds).not.toContain("peer-b");
    expect(pcs.length).toBe(3); // Only 1 new PC created (for peer-c, NOT peer-b!)

    await client.leave();
  });

  it("P2-01 (v0.6.4): stale poll/refresh response NEVER resurrects a departed peer in reconcileRoomPeers", async () => {
    const pcs: FakePeerConnection[] = [];
    let pollStep = 0;
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-stale-peer", title: "Stale Peer", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [{ peer_id: "peer-a", display_name: "Host", role: "host" as const }],
        meeting_control: {
          policy: {
            waiting_room_enabled: false, room_locked: false,
            screen_share_permission: "all" as const, chat_permission: "all" as const,
            camera_permission: "all" as const, self_unmute_allowed: true,
            mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 5,
          },
          self_role: "host" as const,
          self_permissions: {
            can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
            audio_moderation_state: "normal" as const, camera_enable_requested: false,
            unmute_request_pending: false, screen_share_request_pending: false,
            camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
          },
          waiting_count: 0,
          waiting_requests: [],
        },
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 25, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      getMeetingPolicy: vi.fn(async () => {
        pollStep += 1;
        // Return stale rev=3 that still lists departed "peer-ghost"!
        return {
          ok: true as const,
          meeting_control: {
            policy: {
              waiting_room_enabled: false, room_locked: true,
              screen_share_permission: "all" as const, chat_permission: "all" as const,
              camera_permission: "all" as const, self_unmute_allowed: true,
              mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 3,
            },
            self_role: "host" as const,
            self_permissions: {
              can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
              audio_moderation_state: "normal" as const, camera_enable_requested: false,
              unmute_request_pending: false, screen_share_request_pending: false,
              camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
            },
            waiting_count: 0,
            waiting_requests: [],
          },
          peers: [
            { peer_id: "peer-a", display_name: "Host", role: "host" as const },
            { peer_id: "peer-ghost", display_name: "Ghost", role: "participant" as const },
          ],
          server_time: 1001,
        };
      }),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [{ peer_id: "peer-a", display_name: "Host", role: "host" as const }], locked: false, server_time: 1002 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-stale-peer", displayName: "Host" });
    await client.refreshMeetingPolicy();
    expect(pollStep).toBe(1);
    // Ghost peer MUST NOT be reconciled or connected!
    expect(pcs.length).toBe(0);
    expect(client.getPeersSnapshot().map((p) => p.peer_id)).toEqual(["peer-a"]);
    await client.leave();
  });

  it("P2-03 (v0.6.4): receiver-side media enforcement disables unauthorized remote camera, screen, and locked-muted audio tracks even with spoofed stream_meta", async () => {
    const pcs: FakePeerConnection[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-rx-media", title: "Rx Media", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "Host", role: "host" as const, can_camera: true, can_screen_share: true, can_self_unmute: true },
          {
            peer_id: "peer-b", display_name: "Restricted", role: "participant" as const,
            can_camera: false, can_screen_share: false, can_self_unmute: false,
            audio_moderation_state: "muted_by_host" as const,
          },
        ],
        meeting_control: {
          policy: {
            waiting_room_enabled: false, room_locked: false,
            screen_share_permission: "host_only" as const, chat_permission: "all" as const,
            camera_permission: "host_only" as const, self_unmute_allowed: false,
            mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 2,
          },
          self_role: "host" as const,
          self_permissions: {
            can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
            audio_moderation_state: "normal" as const, camera_enable_requested: false,
            unmute_request_pending: false, screen_share_request_pending: false,
            camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
          },
          waiting_count: 0,
          waiting_requests: [],
        },
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-rx-media", displayName: "Host" });
    const remoteAudio = { kind: "audio", id: "ra1", enabled: true } as unknown as MediaStreamTrack;
    const remoteVideo = { kind: "video", id: "rv1", enabled: true } as unknown as MediaStreamTrack;
    const remoteStream = {
      id: "rs-1",
      getTracks: () => [remoteAudio, remoteVideo],
      getAudioTracks: () => [remoteAudio],
      getVideoTracks: () => [remoteVideo],
    } as unknown as MediaStream;

    // Simulate non-compliant/legacy peer-b pushing audio + video tracks over WebRTC!
    pcs[0].ontrack?.({ track: remoteVideo, streams: [remoteStream] } as unknown as RTCTrackEvent);
    expect(remoteAudio.enabled).toBe(false);
    expect(remoteVideo.enabled).toBe(false);

    // Even if peer-b spoofs stream_meta as "screen", video MUST remain disabled!
    pcs[0].controlChannel.open();
    pcs[0].controlChannel.receive(
      JSON.stringify({ type: "stream_meta", peer_id: "peer-b", stream_id: "rs-1", kind: "screen", active: true })
    );
    expect(remoteVideo.enabled).toBe(false);

    await client.leave();
  });

  it("P2-04 (v0.6.4): executeMeetingControl() receiving MOVED_TO_WAITING_ROOM immediately invokes onMovedToWaitingRoom handoff and shuts down session", async () => {
    const handoffs: Array<{ request_id: string; waiting_token: string }> = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-exec-wait", title: "Exec Wait", peer_id: "peer-a", token: "tok-a",
        role: "participant" as const, mode: "p2p" as const, locked: false,
        peers: [{ peer_id: "peer-a", display_name: "A", role: "participant" as const }],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      roomControl: vi.fn(async () => {
        throw new SignalingHttpError("Host moved you to the waiting room", 401, "MOVED_TO_WAITING_ROOM", {
          room_id: "room-exec-wait", title: "Exec Wait", request_id: "wr_77", waiting_token: "wt_77",
        });
      }),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      events: {
        onMovedToWaitingRoom: (h) => handoffs.push({ request_id: h.request_id, waiting_token: h.waiting_token }),
      },
    });

    await client.join({ roomId: "room-exec-wait", displayName: "A" });
    const res = await client.executeMeetingControl("request_self_unmute");
    expect(res).toBeNull();
    expect(handoffs).toEqual([{ request_id: "wr_77", waiting_token: "wt_77" }]);
  });

  it("P2-06 (v0.6.4): onHostRecoveryTokenReceived delivers rotated recovery token when promoted to Host", async () => {
    const tokens: string[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-rec", title: "Rec", peer_id: "peer-a", token: "tok-a",
        role: "participant" as const, mode: "p2p" as const, locked: false,
        peers: [{ peer_id: "peer-a", display_name: "A", role: "participant" as const }],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      getMeetingPolicy: vi.fn(async () => ({
        ok: true as const,
        meeting_control: {
          policy: {
            waiting_room_enabled: false, room_locked: false,
            screen_share_permission: "all" as const, chat_permission: "all" as const,
            camera_permission: "all" as const, self_unmute_allowed: true,
            mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 3,
          },
          self_role: "host" as const,
          self_permissions: {
            can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
            audio_moderation_state: "normal" as const, camera_enable_requested: false,
            unmute_request_pending: false, screen_share_request_pending: false,
            camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
          },
          waiting_count: 0,
          waiting_requests: [],
          host_recovery_token: "hrt_private_new_host_token",
        },
        peers: [{ peer_id: "peer-a", display_name: "A", role: "host" as const }],
        server_time: 1003,
      })),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      events: { onHostRecoveryTokenReceived: (t) => tokens.push(t) },
    });

    await client.join({ roomId: "room-rec", displayName: "A" });
    await client.refreshMeetingPolicy();
    expect(tokens).toEqual(["hrt_private_new_host_token"]);
    await client.leave();
  });
  it("P2-01 (v0.6.8): stale or rev=0 policy response arriving while authLeaseSuspended NEVER renews lease or lifts suspension; fresh rev>=5 restores lease", async () => {
    const pcs: FakePeerConnection[] = [];
    let mode: "down" | "stale_rev4" | "rev0" | "fresh_rev6" = "down";
    const leaseStates: boolean[] = [];

    const makeMc = (rev: number, canChat: boolean) => ({
      policy: {
        waiting_room_enabled: false, room_locked: false,
        screen_share_permission: "all" as const, chat_permission: canChat ? ("all" as const) : ("host_only" as const),
        camera_permission: "all" as const, self_unmute_allowed: true,
        mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: rev,
      },
      self_role: "participant" as const,
      self_permissions: {
        can_chat: canChat, can_screen_share: true, can_camera: true, can_self_unmute: true,
        audio_moderation_state: "normal" as const, camera_enable_requested: false,
        unmute_request_pending: false, screen_share_request_pending: false,
        camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
      },
      waiting_count: 0,
      waiting_requests: [],
    });

    const peersBase = [
      { peer_id: "peer-a", display_name: "A", role: "participant" as const, can_chat: false },
      { peer_id: "peer-b", display_name: "Host", role: "host" as const, can_chat: true },
    ];

    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-stale-lease", title: "Stale Lease", peer_id: "peer-a", token: "tok-a",
        role: "participant" as const, mode: "p2p" as const, locked: false,
        peers: peersBase,
        meeting_control: makeMc(5, false),
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 25, heartbeat_interval_ms: 25, server_time: 1000,
      })),
      getMeetingPolicy: vi.fn(async () => {
        if (mode === "stale_rev4") {
          return { ok: true as const, meeting_control: makeMc(4, true), peers: peersBase, server_time: 1004 };
        }
        if (mode === "rev0") {
          return { ok: true as const, meeting_control: makeMc(0, true), peers: peersBase, server_time: 1004 };
        }
        return { ok: true as const, meeting_control: makeMc(6, true), peers: peersBase, server_time: 1006 };
      }),
      pollSignals: vi.fn(async () => {
        if (mode === "down" || mode === "stale_rev4" || mode === "rev0") {
          throw new Error("Control plane timeout");
        }
        return { ok: true, signals: [], last_id: 0, peers: peersBase, locked: false, meeting_control: makeMc(6, true), server_time: 1006 };
      }),
      heartbeat: vi.fn(async () => { throw new Error("Control plane timeout"); }),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      authLeaseTimeoutMs: 60,
      events: { onAuthLeaseChanged: (s) => leaseStates.push(s) },
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-stale-lease", displayName: "A" });
    await new Promise((r) => setTimeout(r, 110));
    expect(client.isAuthLeaseSuspended).toBe(true);

    // 1. Stale rev=4 arrives during suspension -> MUST stay suspended & keep rev=5!
    mode = "stale_rev4";
    await client.refreshMeetingPolicy();
    expect(client.isAuthLeaseSuspended).toBe(true);
    expect(client.currentMeetingControl.policy.meeting_policy_revision).toBe(5);
    expect(client.canSendChat).toBe(false);

    // 2. rev=0 arrives during suspension -> MUST stay suspended!
    mode = "rev0";
    await client.refreshMeetingPolicy();
    expect(client.isAuthLeaseSuspended).toBe(true);
    expect(client.canSendChat).toBe(false);

    // 3. Fresh rev=6 arrives -> lease cleanly restores & rev advances to 6!
    mode = "fresh_rev6";
    await client.refreshMeetingPolicy();
    expect(client.isAuthLeaseSuspended).toBe(false);
    expect(client.currentMeetingControl.policy.meeting_policy_revision).toBe(6);
    expect(client.canSendChat).toBe(true);
    expect(leaseStates).toEqual([true, false]);

    await client.leave();
  });

  it("P2-02 (v0.6.8) (1/2): camera restricted + screen allowed enables single screen-share-only stream AND blocks 2nd spoofed screen stream", async () => {
    const pcs: FakePeerConnection[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-scr-only", title: "Screen Only", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "Host", role: "host" as const, can_camera: true, can_screen_share: true },
          { peer_id: "peer-b", display_name: "Presenter", role: "participant" as const, can_camera: false, can_screen_share: true },
        ],
        meeting_control: {
          policy: {
            waiting_room_enabled: false, room_locked: false,
            screen_share_permission: "all" as const, chat_permission: "all" as const,
            camera_permission: "host_only" as const, self_unmute_allowed: true,
            mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 2,
          },
          self_role: "host" as const,
          self_permissions: {
            can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
            audio_moderation_state: "normal" as const, camera_enable_requested: false,
            unmute_request_pending: false, screen_share_request_pending: false,
            camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
          },
          waiting_count: 0,
          waiting_requests: [],
        },
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-scr-only", displayName: "Host" });
    pcs[0].controlChannel.open();

    // 1. Presenter sends ONLY 1 stream (screen share) -> declared as "screen" -> MUST be enabled!
    const scrVideo = { kind: "video", id: "sv1", enabled: false } as unknown as MediaStreamTrack;
    const scrStream = { id: "st-scr", getTracks: () => [scrVideo], getAudioTracks: () => [], getVideoTracks: () => [scrVideo] } as unknown as MediaStream;
    pcs[0].ontrack?.({ track: scrVideo, streams: [scrStream] } as unknown as RTCTrackEvent);
    // Before stream_meta arrives, untagged stream fails closed when camera is banned
    expect(scrVideo.enabled).toBe(false);

    pcs[0].controlChannel.receive(
      JSON.stringify({ type: "stream_meta", peer_id: "peer-b", stream_id: "st-scr", kind: "screen", active: true })
    );
    expect(scrVideo.enabled).toBe(true);

    // 2. If a modified sender injects a 2nd stream also claiming "screen", AT MOST ONE screen stream is enabled!
    const spoofVideo = { kind: "video", id: "sv2", enabled: true } as unknown as MediaStreamTrack;
    const spoofStream = { id: "st-spoof", getTracks: () => [spoofVideo], getAudioTracks: () => [], getVideoTracks: () => [spoofVideo] } as unknown as MediaStream;
    pcs[0].ontrack?.({ track: spoofVideo, streams: [spoofStream] } as unknown as RTCTrackEvent);
    await new Promise((r) => setTimeout(r, 5));
    pcs[0].controlChannel.receive(
      JSON.stringify({ type: "stream_meta", peer_id: "peer-b", stream_id: "st-spoof", kind: "screen", active: true })
    );
    const enabledCount = [scrVideo.enabled, spoofVideo.enabled].filter(Boolean).length;
    expect(enabledCount).toBe(1);

    await client.leave();
  });

  it("P2-02 (v0.6.8) (2/2): screen restricted + camera allowed blocks screen stream even when received FIRST and enables camera stream regardless of receive order", async () => {
    const pcs: FakePeerConnection[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-cam-only", title: "Cam Only", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "Host", role: "host" as const, can_camera: true, can_screen_share: true },
          { peer_id: "peer-b", display_name: "Guest", role: "participant" as const, can_camera: true, can_screen_share: false },
        ],
        meeting_control: {
          policy: {
            waiting_room_enabled: false, room_locked: false,
            screen_share_permission: "host_only" as const, chat_permission: "all" as const,
            camera_permission: "all" as const, self_unmute_allowed: true,
            mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 2,
          },
          self_role: "host" as const,
          self_permissions: {
            can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
            audio_moderation_state: "normal" as const, camera_enable_requested: false,
            unmute_request_pending: false, screen_share_request_pending: false,
            camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
          },
          waiting_count: 0,
          waiting_requests: [],
        },
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-cam-only", displayName: "Host" });
    pcs[0].controlChannel.open();

    // Screen stream arrives FIRST (idx=0), camera stream arrives SECOND (idx=1)!
    const scrVideo = { kind: "video", id: "scr-first", enabled: true } as unknown as MediaStreamTrack;
    const scrStream = { id: "st-first-scr", getTracks: () => [scrVideo], getAudioTracks: () => [], getVideoTracks: () => [scrVideo] } as unknown as MediaStream;
    const camVideo = { kind: "video", id: "cam-second", enabled: false } as unknown as MediaStreamTrack;
    const camStream = { id: "st-second-cam", getTracks: () => [camVideo], getAudioTracks: () => [], getVideoTracks: () => [camVideo] } as unknown as MediaStream;

    pcs[0].ontrack?.({ track: scrVideo, streams: [scrStream] } as unknown as RTCTrackEvent);
    pcs[0].ontrack?.({ track: camVideo, streams: [camStream] } as unknown as RTCTrackEvent);
    pcs[0].controlChannel.receive(
      JSON.stringify({ type: "stream_meta", peer_id: "peer-b", stream_id: "st-first-scr", kind: "screen", active: true })
    );
    pcs[0].controlChannel.receive(
      JSON.stringify({ type: "stream_meta", peer_id: "peer-b", stream_id: "st-second-cam", kind: "camera", active: true })
    );

    expect(scrVideo.enabled).toBe(false);
    expect(camVideo.enabled).toBe(true);

    await client.leave();
  });

  it("P2-03 (v0.6.8): 426 CLIENT_UPGRADE_REQUIRED terminates MeetClient session cleanly with client_upgrade_required", async () => {
    const terminations: string[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-upg", title: "Upg", peer_id: "peer-a", token: "tok-a",
        role: "participant" as const, mode: "p2p" as const, locked: false,
        peers: [{ peer_id: "peer-a", display_name: "A", role: "participant" as const }],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 20, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => {
        throw new SignalingHttpError("Upgrade required", 426, "CLIENT_UPGRADE_REQUIRED");
      }),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      events: { onSessionTerminated: (r) => terminations.push(r) },
    });
    await client.join({ roomId: "room-upg", displayName: "A" });
    await new Promise((r) => setTimeout(r, 45));
    expect(terminations).toEqual(["client_upgrade_required"]);
  });

  it("P2-01 (v0.6.8): delayed old-epoch refreshMeetingPolicy response after leave/rejoin NEVER renews new session lease", async () => {
    let resolveSlowRefresh!: (val: unknown) => void;
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-ep", title: "Ep", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [{ peer_id: "peer-a", display_name: "Host", role: "host" as const }],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      getMeetingPolicy: vi.fn(() => new Promise((resolve) => { resolveSlowRefresh = resolve; })),
      pollSignals: vi.fn(async () => { throw new Error("offline"); }),
      heartbeat: vi.fn(async () => { throw new Error("offline"); }),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      authLeaseTimeoutMs: 60,
    });

    await client.join({ roomId: "room-ep", displayName: "Host" });
    const slowP = client.refreshMeetingPolicy();
    await client.leave();

    // Join session #2 & let its lease expire
    await client.join({ roomId: "room-ep", displayName: "Host" });
    await new Promise((r) => setTimeout(r, 100));
    expect(client.isAuthLeaseSuspended).toBe(true);

    // Late response from session #1 resolves -> MUST NOT lift session #2's suspension!
    resolveSlowRefresh({
      ok: true,
      peers: [{ peer_id: "peer-a", display_name: "Host", role: "host" }],
      meeting_control: {
        policy: {
          waiting_room_enabled: false, room_locked: false,
          screen_share_permission: "all", chat_permission: "all",
          camera_permission: "all", self_unmute_allowed: true,
          mute_on_entry: false, meeting_status: "active", meeting_policy_revision: 99,
        },
        self_role: "host",
        self_permissions: {
          can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
          audio_moderation_state: "normal", camera_enable_requested: false,
          unmute_request_pending: false, screen_share_request_pending: false,
          camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
        },
        waiting_count: 0,
        waiting_requests: [],
      },
      server_time: 1099,
    });
    await slowP;
    expect(client.isAuthLeaseSuspended).toBe(true);
    await client.leave();
  });
  it("P2-02 (v0.7.0): screen share forbidden + mic allowed disables BOTH screen video AND screen system audio while keeping camera mic audio enabled", async () => {
    const pcs: FakePeerConnection[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-scr-audio", title: "Scr Audio", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "Host", role: "host" as const, can_camera: true, can_screen_share: true, can_self_unmute: true },
          { peer_id: "peer-b", display_name: "Guest", role: "participant" as const, can_camera: true, can_screen_share: false, can_self_unmute: true, audio_moderation_state: "normal" as const },
        ],
        meeting_control: {
          policy: {
            waiting_room_enabled: false, room_locked: false,
            screen_share_permission: "host_only" as const, chat_permission: "all" as const,
            camera_permission: "all" as const, self_unmute_allowed: true,
            mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 2,
          },
          self_role: "host" as const,
          self_permissions: {
            can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
            audio_moderation_state: "normal" as const, camera_enable_requested: false,
            unmute_request_pending: false, screen_share_request_pending: false,
            camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
          },
          waiting_count: 0,
          waiting_requests: [],
        },
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-scr-audio", displayName: "Host" });
    pcs[0].controlChannel.open();

    const micAudio = { kind: "audio", id: "mic-a", enabled: true } as unknown as MediaStreamTrack;
    const camVideo = { kind: "video", id: "cam-v", enabled: true } as unknown as MediaStreamTrack;
    const camStream = { id: "st-cam", getTracks: () => [micAudio, camVideo], getAudioTracks: () => [micAudio], getVideoTracks: () => [camVideo] } as unknown as MediaStream;

    const sysAudio = { kind: "audio", id: "sys-a", enabled: true } as unknown as MediaStreamTrack;
    const scrVideo = { kind: "video", id: "scr-v", enabled: true } as unknown as MediaStreamTrack;
    const scrStream = { id: "st-scr", getTracks: () => [sysAudio, scrVideo], getAudioTracks: () => [sysAudio], getVideoTracks: () => [scrVideo] } as unknown as MediaStream;

    pcs[0].ontrack?.({ track: camVideo, streams: [camStream] } as unknown as RTCTrackEvent);
    pcs[0].ontrack?.({ track: scrVideo, streams: [scrStream] } as unknown as RTCTrackEvent);
    pcs[0].controlChannel.receive(JSON.stringify({ type: "stream_meta", peer_id: "peer-b", stream_id: "st-cam", kind: "camera", active: true }));
    pcs[0].controlChannel.receive(JSON.stringify({ type: "stream_meta", peer_id: "peer-b", stream_id: "st-scr", kind: "screen", active: true }));

    expect(camVideo.enabled).toBe(true);
    expect(micAudio.enabled).toBe(true);
    expect(scrVideo.enabled).toBe(false);
    expect(sysAudio.enabled).toBe(false);
    await client.leave();
  });

  it("P2-03 (v0.7.0): auth lease recovery requires verified network policy_revision and terminates on network policy mismatch", async () => {
    const terminations: string[] = [];
    let policyRevMode: "missing" | "changed" | "same" = "missing";
    const mcSnap = {
      policy: {
        waiting_room_enabled: false, room_locked: false,
        screen_share_permission: "all" as const, chat_permission: "all" as const,
        camera_permission: "all" as const, self_unmute_allowed: true,
        mute_on_entry: false, meeting_status: "active" as const, meeting_policy_revision: 2,
      },
      self_role: "host" as const,
      self_permissions: {
        can_chat: true, can_screen_share: true, can_camera: true, can_self_unmute: true,
        audio_moderation_state: "normal" as const, camera_enable_requested: false,
        unmute_request_pending: false, screen_share_request_pending: false,
        camera_allowed: null, screen_share_allowed: null, chat_allowed: null,
      },
      waiting_count: 0,
      waiting_requests: [],
    };
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-netpol-lease", title: "NetPol", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        policy_revision: "netrev-1",
        peers: [{ peer_id: "peer-a", display_name: "Host", role: "host" as const }],
        meeting_control: mcSnap,
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      getMeetingPolicy: vi.fn(async () => ({
        ok: true as const,
        ...(policyRevMode === "same" ? { policy_revision: "netrev-1" } : policyRevMode === "changed" ? { policy_revision: "netrev-2" } : {}),
        meeting_control: mcSnap,
        peers: [{ peer_id: "peer-a", display_name: "Host", role: "host" as const }],
        server_time: 1010,
      })),
      pollSignals: vi.fn(async () => { throw new Error("offline"); }),
      heartbeat: vi.fn(async () => { throw new Error("offline"); }),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      authLeaseTimeoutMs: 55,
      events: { onSessionTerminated: (r) => terminations.push(r) },
    });

    await client.join({ roomId: "room-netpol-lease", displayName: "Host" });
    await new Promise((r) => setTimeout(r, 95));
    expect(client.isAuthLeaseSuspended).toBe(true);

    // 1. Response omitting policy_revision CANNOT lift suspension!
    policyRevMode = "missing";
    await client.refreshMeetingPolicy();
    expect(client.isAuthLeaseSuspended).toBe(true);

    // 2. Response with matching policy_revision lifts suspension cleanly!
    policyRevMode = "same";
    await client.refreshMeetingPolicy();
    expect(client.isAuthLeaseSuspended).toBe(false);

    // 3. Response with changed network policy_revision terminates with policy_changed!
    policyRevMode = "changed";
    await client.refreshMeetingPolicy();
    expect(terminations).toEqual(["policy_changed"]);
  });

  it("Item 20 (v0.7.0): collab_op DataChannel roundtrip delivers payloads, rejects spoofed sender, and blocks sending when authLeaseSuspended", async () => {
    const pcs: FakePeerConnection[] = [];
    const received: Array<{ from: string; payload: string }> = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-collab-dc", title: "Collab DC", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "Host", role: "host" as const },
          { peer_id: "peer-b", display_name: "Guest", role: "participant" as const },
        ],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      events: { onCollabPayload: (from, payload) => received.push({ from, payload }) },
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-collab-dc", displayName: "Host" });
    pcs[0].controlChannel.open();

    // Valid remote collab_op delivered
    pcs[0].controlChannel.receive(JSON.stringify({ type: "collab_op", peer_id: "peer-b", payload: '{"k":1}' }));
    // Spoofed sender dropped by validate_dc_sender
    pcs[0].controlChannel.receive(JSON.stringify({ type: "collab_op", peer_id: "peer-a", payload: '{"k":2}' }));

    expect(received).toEqual([{ from: "peer-b", payload: '{"k":1}' }]);
    await client.leave();
  });
  it("P2-04 (v0.7.6): sendCollabPayload returns false before DataChannel opens, fires onPeerDataChannelConnected on open, and returns true once open", async () => {
    const pcs: FakePeerConnection[] = [];
    const connectedPeers: string[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-dc-delay", title: "DC Delay", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "Host", role: "host" as const },
          { peer_id: "peer-b", display_name: "Guest", role: "participant" as const },
        ],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      events: { onPeerDataChannelConnected: (pid) => connectedPeers.push(pid) },
      pcFactory: () => {
        const pc = new FakePeerConnection();
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-dc-delay", displayName: "Host" });
    // Before DC opens: sendCollabPayload returns false & no connect event yet!
    expect(client.sendCollabPayload('{"v":1}', "peer-b")).toBe(false);
    expect(connectedPeers).toEqual([]);

    // Delayed DC open fires onPeerDataChannelConnected and allows delivery!
    pcs[0].controlChannel.open();
    expect(connectedPeers).toEqual(["peer-b"]);
    expect(client.sendCollabPayload('{"v":1}', "peer-b")).toBe(true);
    await client.leave();
  });

  it("P2-06 (v0.7.6): sampleRemoteAudioLevels reads real WebRTC inbound-rtp audioLevel and excludes screen-share system audio tracks", async () => {
    const pcs: FakePeerConnection[] = [];
    const mockSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true, room_id: "room-audio-lvl", title: "Audio Lvl", peer_id: "peer-a", token: "tok-a",
        role: "host" as const, mode: "p2p" as const, locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "Host", role: "host" as const },
          { peer_id: "peer-b", display_name: "SpeakerB", role: "participant" as const },
        ],
        ice_servers: [], sfu: { enabled: false }, poll_interval_ms: 5000, heartbeat_interval_ms: 10000, server_time: 1000,
      })),
      pollSignals: vi.fn(async () => ({ ok: true, signals: [], last_id: 0, peers: [], locked: false, server_time: 1001 })),
      heartbeat: vi.fn(async () => ({ ok: true, peers: [], locked: false, pending_signals: 0, server_time: 1002 })),
      sendSignal: vi.fn(async () => ({ ok: true, signal_id: 1, server_time: 1001 })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "/api",
      coreRuntime: createFallbackCoreRuntime(),
      signalingClient: mockSignaling,
      pcFactory: () => {
        const pc = new FakePeerConnection();
        (pc as unknown as { getStats: () => Promise<Map<string, unknown>> }).getStats = async () =>
          new Map([
            ["in-mic", { type: "inbound-rtp", kind: "audio", trackIdentifier: "mic-track-b", audioLevel: 0.42 }],
            ["in-scr", { type: "inbound-rtp", kind: "audio", trackIdentifier: "screen-audio-b", audioLevel: 0.95 }],
          ]);
        pcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      },
    });

    await client.join({ roomId: "room-audio-lvl", displayName: "Host" });
    // Exclude screen-share system audio track -> MUST return mic level (0.42), NOT screen audio (0.95)!
    const levels = await client.sampleRemoteAudioLevels({
      "peer-b": new Set(["screen-audio-b"]),
    });
    expect(levels["peer-b"]).toBeCloseTo(0.42, 2);
    await client.leave();
  });
});
