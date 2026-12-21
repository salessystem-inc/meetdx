import { afterEach, describe, expect, it, vi } from "vitest";
import { createFallbackCoreRuntime } from "./coreAdapter";
import { normalizeIceServers } from "./iceConfig";
import { MeetClient } from "./meetClient";
import { PeerLink } from "./peerLink";
import type { SignalingClient } from "./signalingClient";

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
  addTrack(): RTCRtpSender {
    return {} as RTCRtpSender;
  }
  removeTrack(): void {}
  close(): void {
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

describe("MeetClient Poll <-> Heartbeat & mid-call renegotiation wake", () => {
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

    // Advance past 6s signaling grace + 5s heartbeat interval
    await vi.advanceTimersByTimeAsync(11_500);
    expect(client.cadence).toBe("idle_heartbeat");
    expect(heartbeatSpy).toHaveBeenCalled();

    // Incoming signal_wake over DataChannel wakes peer into fast_signaling immediately
    const pollsBeforeWake = pollSpy.mock.calls.length;
    pcs[0].controlChannel.receive(
      JSON.stringify({ type: "signal_wake", peer_id: "peer_b", generation: 0 })
    );
    await vi.advanceTimersByTimeAsync(50);
    expect(client.cadence).toBe("fast_signaling");
    expect(pollSpy.mock.calls.length).toBeGreaterThan(pollsBeforeWake);

    // Return to idle_heartbeat, then verify heartbeat(pending_signals: 1) also wakes poll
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
});
