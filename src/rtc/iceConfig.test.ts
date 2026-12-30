import { describe, expect, it, vi } from "vitest";
import {
  inspectCandidateRoute,
  buildPhpConfigSnippet,
  computeTurnRefreshDelayMs,
  computeTurnRefreshLeadSec,
  computeTurnRetryBackoffMs,
  filterIceServersForPolicy,
} from "./iceConfig";
import { MeetClient } from "./meetClient";
import { PeerLink } from "./peerLink";
import { SignalingClient } from "./signalingClient";

describe("v0.4.0 3-mode Network Routing & Forced TURN Relay (iceTransportPolicy)", () => {
  it("keeps STUN + ordered TURN servers in 'all' policy and strips all STUN servers in 'relay' policy", () => {
    const servers: RTCIceServer[] = [
      { urls: ["stun:stun.l.google.com:19302", "stun:turn.corp.local:3478"] },
      {
        urls: [
          "turns:turn.corp.local:5349?transport=tcp",
          "turn:turn.corp.local:3478?transport=udp",
          "turn:turn.corp.local:3478?transport=tcp",
        ],
        username: "1700000000:peerA",
        credential: "hmac-token",
      },
    ];

    const allMode = filterIceServersForPolicy(servers, "all");
    expect(allMode.length).toBe(2);
    expect(allMode[0].urls).toEqual([
      "stun:stun.l.google.com:19302",
      "stun:turn.corp.local:3478",
    ]);
    expect(allMode[1].urls).toEqual([
      "turn:turn.corp.local:3478?transport=udp",
      "turn:turn.corp.local:3478?transport=tcp",
      "turns:turn.corp.local:5349?transport=tcp",
    ]);

    const relayMode = filterIceServersForPolicy(servers, "relay");
    expect(relayMode.length).toBe(1);
    expect(relayMode[0].urls).toEqual([
      "turn:turn.corp.local:3478?transport=udp",
      "turn:turn.corp.local:3478?transport=tcp",
      "turns:turn.corp.local:5349?transport=tcp",
    ]);
  });

  it("passes iceTransportPolicy='relay' and filtered TURN servers directly into RTCPeerConnection", () => {
    const capturedConfigs: RTCConfiguration[] = [];
    const fakePcFactory = vi.fn((cfg: RTCConfiguration) => {
      capturedConfigs.push(cfg);
      return {
        signalingState: "stable",
        connectionState: "new",
        iceConnectionState: "new",
        remoteDescription: null,
        createDataChannel: vi.fn(() => ({
          readyState: "connecting",
          bufferedAmount: 0,
          close: vi.fn(),
          send: vi.fn(),
        })),
        close: vi.fn(),
        getStats: vi.fn(async () => new Map()),
      } as unknown as RTCPeerConnection;
    });

    const link = new PeerLink({
      remotePeerId: "peer-b",
      role: "polite",
      iceServers: [
        {
          urls: ["turns:turn.corp.internal:5349?transport=tcp"],
          username: "u",
          credential: "c",
        },
      ],
      iceTransportPolicy: "relay",
      pcFactory: fakePcFactory,
      callbacks: {
        sendSignal: vi.fn(async () => {}),
        onRemoteStream: vi.fn(),
        onRemoteTrackEnded: vi.fn(),
        onDataChannelState: vi.fn(),
        onDataChannelMessage: vi.fn(),
        onRecoveryStarted: vi.fn(),
        onTelemetryChange: vi.fn(),
        getLocalStreams: () => new Map(),
      },
    });

    expect(fakePcFactory).toHaveBeenCalledTimes(1);
    expect(capturedConfigs[0].iceTransportPolicy).toBe("relay");
    expect(capturedConfigs[0].iceServers).toEqual([
      {
        urls: ["turns:turn.corp.internal:5349?transport=tcp"],
        username: "u",
        credential: "c",
      },
    ]);

    link.dispose();
  });

  it("defaults PeerLink iceTransportPolicy to 'all' when omitted for backward compatibility", () => {
    const capturedConfigs: RTCConfiguration[] = [];
    const link = new PeerLink({
      remotePeerId: "peer-c",
      role: "polite",
      iceServers: [],
      pcFactory: (cfg) => {
        capturedConfigs.push(cfg);
        return {
          signalingState: "stable",
          connectionState: "new",
          iceConnectionState: "new",
          remoteDescription: null,
          createDataChannel: vi.fn(() => ({
            readyState: "connecting",
            bufferedAmount: 0,
            close: vi.fn(),
            send: vi.fn(),
          })),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        } as unknown as RTCPeerConnection;
      },
      callbacks: {
        sendSignal: vi.fn(async () => {}),
        onRemoteStream: vi.fn(),
        onRemoteTrackEnded: vi.fn(),
        onDataChannelState: vi.fn(),
        onDataChannelMessage: vi.fn(),
        onRecoveryStarted: vi.fn(),
        onTelemetryChange: vi.fn(),
        getLocalStreams: () => new Map(),
      },
    });

    expect(capturedConfigs[0].iceTransportPolicy).toBe("all");
    link.dispose();
  });

  it("generates accurate PHP config.php snippets for Standard, Private, and Closed Intranet modes", () => {
    const closedLan = buildPhpConfigSnippet({
      mode: "closed",
      stunUrls: ["stun:ignored.example:3478"],
      turnEnabled: false,
      turnUrls: [],
      turnTtlSec: 600,
      forceTurnRelay: false,
    });
    expect(closedLan).toContain("'network_mode'     => 'closed'");
    expect(closedLan).toContain("'force_turn_relay' => false");
    expect(closedLan).toContain("'ice_servers' => []");
    expect(closedLan).not.toContain("google.com");

    const closedRelay = buildPhpConfigSnippet({
      mode: "closed",
      stunUrls: [],
      turnEnabled: true,
      turnUrls: ["turns:turn.corp.local:5349?transport=tcp"],
      turnTtlSec: 300,
      forceTurnRelay: true,
    });
    expect(closedRelay).toContain("'network_mode'     => 'closed'");
    expect(closedRelay).toContain("'force_turn_relay' => true");
    expect(closedRelay).toContain("'enabled'       => true");
    expect(closedRelay).toContain("turns:turn.corp.local:5349?transport=tcp");

    const priv = buildPhpConfigSnippet({
      mode: "private",
      stunUrls: ["stun:turn.corp.local:3478"],
      turnEnabled: true,
      turnUrls: ["turn:turn.corp.local:3478?transport=udp"],
      turnTtlSec: 600,
      forceTurnRelay: false,
    });
    expect(priv).toContain("'network_mode'     => 'private'");
    expect(priv).toContain("stun:turn.corp.local:3478");
    expect(priv).not.toContain("google.com");
  });
  it("deduplicates Google STUN in standard snippet and omits placeholder secret when TURN is disabled", () => {
    const std = buildPhpConfigSnippet({
      mode: "standard",
      stunUrls: ["stun:stun.l.google.com:19302", "stun:backup.example.local:3478"],
      turnEnabled: false,
      turnUrls: [],
      turnTtlSec: 600,
      forceTurnRelay: false,
    });
    expect(std.match(/stun\.l\.google\.com:19302/g)?.length).toBe(1);
    expect(std).toContain("stun:backup.example.local:3478");
    expect(std).toContain("'shared_secret' => '',");
  });

  it("SignalingClient.saveNetworkConfig sends admin_secret ONLY via X-MeetDX-Admin-Secret header and never in JSON body", async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = "";
    const fakeFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          ok: true,
          mode: "closed",
          ice_transport_policy: "all",
          force_turn_relay: false,
          external_stun_used: false,
          external_stun_urls: [],
          stun_urls: [],
          turn_enabled: false,
          turn_urls: [],
          turn_ttl_sec: 600,
          turn_secret_configured: false,
          source: "database",
          admin_configured: true,
          admin_managed_by_config: false,
          summary: { signaling: "self_hosted", stun: "disabled", media: "p2p_direct" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const api = new SignalingClient({ apiBaseUrl: "https://meet.example.local/api", fetchImpl: fakeFetch });
    const res = await api.saveNetworkConfig({
      mode: "closed",
      stun_urls: [],
      turn_enabled: false,
      turn_urls: [],
      turn_ttl_sec: 600,
      force_turn_relay: false,
      admin_secret: "TopSecretAdmin99!",
    });

    expect(res.mode).toBe("closed");
    expect(capturedHeaders["X-MeetDX-Admin-Secret"]).toBe("TopSecretAdmin99!");
    const parsedBody = JSON.parse(capturedBody) as Record<string, unknown>;
    expect(parsedBody.admin_secret).toBeUndefined();
    expect(parsedBody.mode).toBe("closed");
  });

  it("MeetClient.join fails fast when server enforces ice_transport_policy='relay' with zero valid TURN servers", async () => {
    const fakeSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true as const,
        room_id: "abc-1234-xyz",
        title: "Closed",
        peer_id: "peer-1",
        token: "tok-1",
        role: "host" as const,
        mode: "p2p" as const,
        locked: false,
        peers: [{ peer_id: "peer-1", display_name: "Alice", role: "host" as const }],
        ice_servers: [{ urls: ["stun:stun.l.google.com:19302"] }], // STUN only -> stripped in relay mode!
        ice_transport_policy: "relay" as const,
        sfu: { enabled: false },
        poll_interval_ms: 400,
        heartbeat_interval_ms: 5000,
        server_time: 1000,
      })),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "http://localhost/api",
      signalingClient: fakeSignaling,
    });

    await expect(
      client.join({ roomId: "abc-1234-xyz", displayName: "Alice" })
    ).rejects.toThrow("forced TURN relay");
  });
  it("P1-01 (v0.4.3): SignalingClient.saveNetworkConfig sends setup_token ONLY via X-MeetDX-Setup-Token header", async () => {
    let capturedHeaders: Record<string, string> = {};
    let capturedBody = "";
    const fakeFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
      capturedBody = String(init?.body ?? "");
      return new Response(
        JSON.stringify({
          ok: true,
          mode: "private",
          policy_revision: "db-v1-abc",
          ice_transport_policy: "all",
          force_turn_relay: false,
          external_stun_used: false,
          external_stun_urls: [],
          stun_urls: ["stun:turn.corp.local:3478"],
          turn_enabled: false,
          turn_urls: [],
          turn_ttl_sec: 600,
          turn_secret_configured: false,
          source: "database",
          ui_editable: true,
          admin_configured: true,
          admin_managed_by_config: false,
          admin_setup_available: false,
          summary: { signaling: "self_hosted", stun: "self_hosted", media: "p2p_direct" },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    const api = new SignalingClient({ apiBaseUrl: "https://meet.corp.local/api", fetchImpl: fakeFetch });
    await api.saveNetworkConfig({
      mode: "private",
      stun_urls: ["stun:turn.corp.local:3478"],
      turn_enabled: false,
      turn_urls: [],
      turn_ttl_sec: 600,
      force_turn_relay: false,
      setup_token: "OneTimeSetupToken_HeaderOnly_2026!",
      new_admin_secret: "InitialAdminPass123!",
    });

    expect(capturedHeaders["X-MeetDX-Setup-Token"]).toBe("OneTimeSetupToken_HeaderOnly_2026!");
    const parsedBody = JSON.parse(capturedBody) as Record<string, unknown>;
    expect(parsedBody.setup_token).toBeUndefined();
  });

  it("P2-01 (v0.4.3): MeetClient detects mid-call policy_revision change on poll/heartbeat and terminates with 'policy_changed'", async () => {
    const terminated: Array<{ reason: string; message: string }> = [];
    let pollCount = 0;

    const fakeSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true as const,
        room_id: "abc-1234-xyz",
        title: "Policy Room",
        peer_id: "peer-1",
        token: "tok-1",
        role: "host" as const,
        mode: "p2p" as const,
        locked: false,
        peers: [{ peer_id: "peer-1", display_name: "Alice", role: "host" as const }],
        ice_servers: [],
        ice_transport_policy: "all" as const,
        policy_revision: "db-v1-old",
        turn_expires_at: null,
        sfu: { enabled: false },
        poll_interval_ms: 200,
        heartbeat_interval_ms: 2000,
        server_time: Math.floor(Date.now() / 1000),
      })),
      pollSignals: vi.fn(async () => {
        pollCount += 1;
        return {
          ok: true as const,
          signals: [],
          last_id: 0,
          peers: [{ peer_id: "peer-1", display_name: "Alice", role: "host" as const }],
          locked: false,
          policy_revision: pollCount >= 1 ? "db-v2-new-closed" : "db-v1-old",
          server_time: Math.floor(Date.now() / 1000),
        };
      }),
      heartbeat: vi.fn(async () => ({
        ok: true as const,
        peers: [{ peer_id: "peer-1", display_name: "Alice", role: "host" as const }],
        locked: false,
        policy_revision: "db-v2-new-closed",
        server_time: Math.floor(Date.now() / 1000),
      })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "http://localhost/api",
      signalingClient: fakeSignaling,
      events: {
        onSessionTerminated: (reason, message) => terminated.push({ reason, message }),
      },
    });

    await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });
    await new Promise((r) => setTimeout(r, 40));

    expect(terminated.length).toBe(1);
    expect(terminated[0].reason).toBe("policy_changed");
  });

  it("P2-04 (v0.4.3): MeetClient refreshes expiring ephemeral TURN credentials before recovery and NEVER falls back from relay to direct on refresh failure", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const capturedConfigs: RTCConfiguration[] = [];

    const fakePcFactory = vi.fn((cfg: RTCConfiguration) => {
      capturedConfigs.push(cfg);
      return {
        signalingState: "stable",
        connectionState: "new",
        iceConnectionState: "new",
        remoteDescription: null,
        createDataChannel: vi.fn(() => ({
          readyState: "connecting",
          bufferedAmount: 0,
          close: vi.fn(),
          send: vi.fn(),
        })),
        close: vi.fn(),
        getStats: vi.fn(async () => new Map()),
      } as unknown as RTCPeerConnection;
    });

    let refreshCall = 0;
    const fakeSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true as const,
        room_id: "abc-1234-xyz",
        title: "Relay Room",
        peer_id: "peer-1",
        token: "tok-1",
        role: "host" as const,
        mode: "p2p" as const,
        locked: false,
        peers: [
          { peer_id: "peer-1", display_name: "Alice", role: "host" as const },
          { peer_id: "peer-2", display_name: "Bob", role: "participant" as const },
        ],
        ice_servers: [
          {
            urls: ["turn:turn.corp.local:3478?transport=udp"],
            username: `${nowSec + 10}:peer-1`,
            credential: "old-hmac",
          },
        ],
        ice_transport_policy: "relay" as const,
        policy_revision: "db-v1-relay",
        turn_expires_at: nowSec + 10, // Near expiry!
        sfu: { enabled: false },
        poll_interval_ms: 5000,
        heartbeat_interval_ms: 5000,
        server_time: nowSec,
      })),
      pollSignals: vi.fn(async () => ({
        ok: true as const,
        signals: [],
        last_id: 0,
        peers: [
          { peer_id: "peer-1", display_name: "Alice", role: "host" as const },
          { peer_id: "peer-2", display_name: "Bob", role: "participant" as const },
        ],
        locked: false,
        policy_revision: "db-v1-relay",
        server_time: nowSec,
      })),
      refreshIce: vi.fn(async () => {
        refreshCall += 1;
        if (refreshCall === 1) {
          return {
            ok: true as const,
            ice_servers: [
              {
                urls: ["turn:turn.corp.local:3478?transport=udp"],
                username: `${nowSec + 600}:peer-1`,
                credential: "fresh-hmac-token",
              },
            ],
            ice_transport_policy: "relay" as const,
            policy_revision: "db-v1-relay",
            turn_expires_at: nowSec + 600,
            server_time: nowSec,
          };
        }
        // Second refresh fails -> MUST keep relay policy & NEVER fall back to "all"
        throw new Error("Transient TURN refresh outage");
      }),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const errors: string[] = [];
    const client = new MeetClient({
      apiBaseUrl: "http://localhost/api",
      signalingClient: fakeSignaling,
      pcFactory: fakePcFactory,
      events: {
        onError: (e) => errors.push(e.message),
      },
    });

    await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });
    await new Promise((r) => setTimeout(r, 30));

    // Late/near-expiry peer creation refreshed credentials BEFORE constructing RTCPeerConnection!
    expect(refreshCall).toBe(1);
    expect(capturedConfigs.length).toBe(1);
    expect(capturedConfigs[0].iceTransportPolicy).toBe("relay");
    expect(capturedConfigs[0].iceServers?.[0].credential).toBe("fresh-hmac-token");
    expect(client.currentTurnExpiresAtSec).toBe(nowSec + 600);

    // Second forced refresh fails -> client stays strictly in "relay" policy (never downgrades to "all")!
    const ok2 = await client.refreshIceCredentials(true);
    expect(ok2).toBe(false);
    expect(client.currentIceTransportPolicy).toBe("relay");
    expect(errors.some((e) => e.includes("Transient TURN refresh outage"))).toBe(true);

    await client.leave();
  });
  it("P2-02 (v0.4.5): retries PeerLink creation after transient TURN refresh failure, respects backoff without poll spam, preserves buffered signals without premature ACK, and delivers them on recovery", async () => {
    vi.useFakeTimers();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const createdPeerConfigs: RTCConfiguration[] = [];
      const appliedRemoteSdps: string[] = [];
      const seenAckIds: number[] = [];

      const fakePcFactory = vi.fn((cfg: RTCConfiguration) => {
        createdPeerConfigs.push(cfg);
        const pc = {
          signalingState: "stable",
          connectionState: "new",
          iceConnectionState: "new",
          remoteDescription: null as RTCSessionDescriptionInit | null,
          localDescription: null as RTCSessionDescriptionInit | null,
          createDataChannel: vi.fn(() => ({
            readyState: "connecting",
            bufferedAmount: 0,
            close: vi.fn(),
            send: vi.fn(),
          })),
          setRemoteDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
            pc.remoteDescription = desc;
            if (desc.sdp) appliedRemoteSdps.push(desc.sdp);
          }),
          createAnswer: vi.fn(async () => ({ type: "answer" as const, sdp: "v=0-ans" })),
          setLocalDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
            pc.localDescription = desc;
          }),
          addIceCandidate: vi.fn(async () => {}),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        };
        return pc as unknown as RTCPeerConnection;
      });

      let refreshAttempts = 0;
      let pollCalls = 0;

      const fakeSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true as const,
          room_id: "abc-1234-xyz",
          title: "Retry Peer Room",
          peer_id: "peer-a",
          token: "tok-a",
          role: "host" as const,
          mode: "p2p" as const,
          locked: false,
          peers: [
            { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          ice_servers: [
            {
              urls: ["turn:turn.corp.local:3478?transport=udp"],
              username: `${nowSec + 5}:peer-a`,
              credential: "expiring-hmac",
            },
          ],
          ice_transport_policy: "relay" as const,
          policy_revision: "db-v1-relay",
          turn_expires_at: nowSec + 5,
          sfu: { enabled: false },
          poll_interval_ms: 200,
          heartbeat_interval_ms: 5000,
          server_time: nowSec,
        })),
        refreshIce: vi.fn(async () => {
          refreshAttempts += 1;
          if (refreshAttempts === 1) {
            throw new Error("Transient refresh outage #1");
          }
          return {
            ok: true as const,
            ice_servers: [
              {
                urls: ["turn:turn.corp.local:3478?transport=udp"],
                username: `${nowSec + 600}:peer-a`,
                credential: "recovered-hmac",
              },
            ],
            ice_transport_policy: "relay" as const,
            policy_revision: "db-v1-relay",
            turn_expires_at: nowSec + 600,
            server_time: nowSec + 2,
          };
        }),
        pollSignals: vi.fn(async (p: { ackId: number }) => {
          pollCalls += 1;
          seenAckIds.push(p.ackId);
          return {
            ok: true as const,
            signals:
              pollCalls === 1
                ? [
                    {
                      id: 10,
                      from_peer_id: "peer-b",
                      type: "offer" as const,
                      payload: {
                        sdp: "v=0-buffered-offer-from-bob",
                        type: "offer",
                        generation: 0,
                        protocol_version: 2,
                      },
                      created_at: nowSec,
                    },
                  ]
                : [],
            last_id: 10,
            peers: [
              { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
              { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
            ],
            locked: false,
            policy_revision: "db-v1-relay",
            server_time: nowSec,
          };
        }),
        sendSignal: vi.fn(async () => ({ ok: true as const, signal_id: 11, server_time: nowSec })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const client = new MeetClient({
        apiBaseUrl: "http://localhost/api",
        signalingClient: fakeSignaling,
        pcFactory: fakePcFactory,
        turnRetryRandom: () => 0.5,
      });

      await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });

      // Poll #1 runs at t=0ms (receives offer #10); Poll #2 runs at t=200ms while backoff (2000ms) is active
      await vi.advanceTimersByTimeAsync(250);
      expect(refreshAttempts).toBe(1);
      expect(createdPeerConfigs.length).toBe(0);
      expect(pollCalls).toBeGreaterThanOrEqual(2);
      // Offer #10 MUST NOT have been prematurely ACKed on Poll #2!
      expect(seenAckIds[0]).toBe(0);
      expect(seenAckIds[1]).toBe(0);

      // Advance past the 2000ms exponential backoff -> retry #2 succeeds, PeerLink created, offer #10 delivered!
      await vi.advanceTimersByTimeAsync(2_000);
      expect(refreshAttempts).toBe(2);
      expect(createdPeerConfigs.length).toBe(1);
      expect(createdPeerConfigs[0].iceServers?.[0].credential).toBe("recovered-hmac");
      expect(appliedRemoteSdps).toContain("v=0-buffered-offer-from-bob");
      // Next poll AFTER buffered offer #10 was delivered now safely ACKs 10!
      expect(seenAckIds[seenAckIds.length - 1]).toBe(10);

      await client.leave();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-02 (v0.4.5): never creates a PeerLink for a peer that already left while TURN refresh was in flight", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    let resolveRefresh!: (v: unknown) => void;
    const fakePcFactory = vi.fn();

    const fakeSignaling = {
      joinRoom: vi.fn(async () => ({
        ok: true as const,
        room_id: "abc-1234-xyz",
        title: "Departed Peer Room",
        peer_id: "peer-a",
        token: "tok-a",
        role: "host" as const,
        mode: "p2p" as const,
        locked: false,
        peers: [
          { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
          { peer_id: "peer-departed", display_name: "Gone", role: "participant" as const },
        ],
        ice_servers: [
          {
            urls: ["turn:turn.corp.local:3478?transport=udp"],
            username: `${nowSec + 5}:peer-a`,
            credential: "expiring-hmac",
          },
        ],
        ice_transport_policy: "relay" as const,
        policy_revision: "db-v1-relay",
        turn_expires_at: nowSec + 5,
        sfu: { enabled: false },
        poll_interval_ms: 200,
        heartbeat_interval_ms: 5000,
        server_time: nowSec,
      })),
      refreshIce: vi.fn(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          })
      ),
      pollSignals: vi.fn(async () => ({
        ok: true as const,
        signals: [],
        last_id: 0,
        // peer-departed has already left the room!
        peers: [{ peer_id: "peer-a", display_name: "Alice", role: "host" as const }],
        locked: false,
        policy_revision: "db-v1-relay",
        server_time: nowSec,
      })),
      leaveRoom: vi.fn(async () => {}),
    } as unknown as SignalingClient;

    const client = new MeetClient({
      apiBaseUrl: "http://localhost/api",
      signalingClient: fakeSignaling,
      pcFactory: fakePcFactory as unknown as (cfg: RTCConfiguration) => RTCPeerConnection,
    });

    await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });
    // Let poll #1 run and remove peer-departed from activeRemotePeerIds
    await new Promise((r) => setTimeout(r, 30));

    // Now the slow TURN refresh completes -> peer-departed MUST NOT get a PeerLink!
    resolveRefresh({
      ok: true,
      ice_servers: [
        {
          urls: ["turn:turn.corp.local:3478?transport=udp"],
          username: `${nowSec + 600}:peer-a`,
          credential: "fresh-hmac",
        },
      ],
      ice_transport_policy: "relay",
      policy_revision: "db-v1-relay",
      turn_expires_at: nowSec + 600,
      server_time: nowSec,
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(fakePcFactory).not.toHaveBeenCalled();
    await client.leave();
  });

  it("P2-03 (v0.4.5): remote-initiated generation offer calls prepareIceForRecovery and newer generation supersedes in-flight older rebuild", async () => {
    const prepReasons: string[] = [];
    const builtGenerations: number[] = [];
    const resolvers: Array<(ok: boolean) => void> = [];

    const fakePcFactory = vi.fn(() => {
      const pc = {
        signalingState: "stable",
        connectionState: "new",
        iceConnectionState: "new",
        remoteDescription: null as RTCSessionDescriptionInit | null,
        localDescription: null as RTCSessionDescriptionInit | null,
        createDataChannel: vi.fn(() => ({
          readyState: "connecting",
          bufferedAmount: 0,
          close: vi.fn(),
          send: vi.fn(),
        })),
        setRemoteDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
          pc.remoteDescription = d;
        }),
        createAnswer: vi.fn(async () => ({ type: "answer" as const, sdp: "v=0-ans" })),
        setLocalDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
          pc.localDescription = d;
        }),
        addIceCandidate: vi.fn(async () => {}),
        close: vi.fn(),
        getStats: vi.fn(async () => new Map()),
      };
      return pc as unknown as RTCPeerConnection;
    });

    const link = new PeerLink({
      remotePeerId: "peer-remote",
      role: "polite",
      iceServers: [],
      iceTransportPolicy: "relay",
      pcFactory: fakePcFactory,
      callbacks: {
        prepareIceForRecovery: (_peerId, reason) => {
          prepReasons.push(reason);
          return new Promise<boolean>((resolve) => {
            resolvers.push(resolve);
          });
        },
        sendSignal: vi.fn(async () => {}),
        onRemoteStream: vi.fn(),
        onRemoteTrackEnded: vi.fn(),
        onDataChannelState: vi.fn(),
        onDataChannelMessage: vi.fn(),
        onRecoveryStarted: (_peerId, gen) => {
          builtGenerations.push(gen);
        },
        onTelemetryChange: vi.fn(),
        getLocalStreams: () => new Map(),
      },
    });

    // Remote sends generation 2 offer -> triggers prepareIceForRecovery (in flight)
    const pGen2 = link.handleSignal({
      id: 1,
      from_peer_id: "peer-remote",
      type: "offer",
      payload: { sdp: "v=0-gen2", type: "offer", generation: 2, protocol_version: 2 },
      created_at: 1000,
    });
    expect(prepReasons).toEqual(["remote-generation"]);

    // While gen 2 refresh is still pending, newer generation 3 offer arrives!
    const pGen3 = link.handleSignal({
      id: 2,
      from_peer_id: "peer-remote",
      type: "offer",
      payload: { sdp: "v=0-gen3", type: "offer", generation: 3, protocol_version: 2 },
      created_at: 1001,
    });
    expect(prepReasons).toEqual(["remote-generation", "remote-generation"]);

    // Resolve gen 3 FIRST, then stale gen 2 AFTER -> gen 2 MUST NOT overwrite gen 3!
    resolvers[1](true);
    await pGen3;
    expect(link.currentGeneration).toBe(3);

    resolvers[0](true);
    await pGen2;
    expect(link.currentGeneration).toBe(3);
    expect(builtGenerations).toEqual([3]);

    link.dispose();
  });

  it("P2-04 (v0.4.5): TTL=60s schedules refresh at 45s (never 1s) and retry backoff scales exponentially with jitter", () => {
    expect(computeTurnRefreshLeadSec(60)).toBe(15);
    expect(computeTurnRefreshLeadSec(120)).toBe(30);
    expect(computeTurnRefreshLeadSec(600)).toBe(60);

    expect(computeTurnRefreshDelayMs(60, 60)).toBe(45_000);
    expect(computeTurnRefreshDelayMs(120, 120)).toBe(90_000);
    expect(computeTurnRefreshDelayMs(600, 600)).toBe(450_000);
    expect(computeTurnRefreshDelayMs(3600, 3600)).toBe(2_700_000);
    // Even if remainingSec is tiny, floor is 5,000 ms (never 1,000 ms spam!)
    expect(computeTurnRefreshDelayMs(3, 60)).toBe(5_000);

    // Deterministic midpoint jitter (rand = 0.5 -> factor = 1.0)
    expect(computeTurnRetryBackoffMs(1, 300, () => 0.5)).toBe(2_000);
    expect(computeTurnRetryBackoffMs(2, 300, () => 0.5)).toBe(4_000);
    expect(computeTurnRetryBackoffMs(3, 300, () => 0.5)).toBe(8_000);
    expect(computeTurnRetryBackoffMs(4, 300, () => 0.5)).toBe(16_000);
    expect(computeTurnRetryBackoffMs(5, 300, () => 0.5)).toBe(30_000);
    // Short remaining validity caps retry wait while keeping >= 2s floor
    expect(computeTurnRetryBackoffMs(4, 10, () => 0.5)).toBe(5_000);
  });

  it("P2-04 (v0.4.5): transient TURN refresh failure automatically schedules backoff retry and recovers cleanly", async () => {
    vi.useFakeTimers();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      let refreshCount = 0;

      const fakeSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true as const,
          room_id: "abc-1234-xyz",
          title: "Backoff Room",
          peer_id: "peer-1",
          token: "tok-1",
          role: "host" as const,
          mode: "p2p" as const,
          locked: false,
          peers: [{ peer_id: "peer-1", display_name: "Alice", role: "host" as const }],
          ice_servers: [
            {
              urls: ["turn:turn.corp.local:3478?transport=udp"],
              username: `${nowSec + 60}:peer-1`,
              credential: "initial-hmac",
            },
          ],
          ice_transport_policy: "relay" as const,
          policy_revision: "db-v1-relay",
          turn_expires_at: nowSec + 60,
          network_policy: {
            mode: "closed" as const,
            policy_revision: "db-v1-relay",
            ice_transport_policy: "relay" as const,
            force_turn_relay: true,
            external_stun_used: false,
            external_stun_urls: [],
            stun_urls: [],
            turn_enabled: true,
            turn_urls: ["turn:turn.corp.local:3478?transport=udp"],
            turn_ttl_sec: 60,
            turn_secret_configured: true,
            source: "database" as const,
            admin_configured: true,
            admin_managed_by_config: false,
            summary: { signaling: "self_hosted" as const, stun: "disabled" as const, media: "turn_relay_forced" as const },
          },
          sfu: { enabled: false },
          poll_interval_ms: 60_000,
          heartbeat_interval_ms: 60_000,
          server_time: nowSec,
        })),
        pollSignals: vi.fn(async () => ({
          ok: true as const,
          signals: [],
          last_id: 0,
          peers: [{ peer_id: "peer-1", display_name: "Alice", role: "host" as const }],
          locked: false,
          policy_revision: "db-v1-relay",
          server_time: nowSec,
        })),
        refreshIce: vi.fn(async () => {
          refreshCount += 1;
          if (refreshCount === 1) {
            throw new Error("Transient 502 on refresh #1");
          }
          return {
            ok: true as const,
            ice_servers: [
              {
                urls: ["turn:turn.corp.local:3478?transport=udp"],
                username: `${nowSec + 120}:peer-1`,
                credential: "retried-fresh-hmac",
              },
            ],
            ice_transport_policy: "relay" as const,
            policy_revision: "db-v1-relay",
            turn_expires_at: nowSec + 120,
            server_time: nowSec + 47,
          };
        }),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const client = new MeetClient({
        apiBaseUrl: "http://localhost/api",
        signalingClient: fakeSignaling,
        turnRetryRandom: () => 0.5,
      });

      await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });

      // Advance 44s: NO refresh yet (proves TTL=60s does NOT spam at 1s!)
      await vi.advanceTimersByTimeAsync(44_000);
      expect(refreshCount).toBe(0);

      // At 45s: proactive refresh #1 fires and fails -> MUST stay in relay & schedule 2s backoff retry
      await vi.advanceTimersByTimeAsync(1_500);
      expect(refreshCount).toBe(1);
      expect(client.currentIceTransportPolicy).toBe("relay");

      // Advance 2.5s: automatic backoff retry #2 fires and succeeds!
      await vi.advanceTimersByTimeAsync(2_500);
      expect(refreshCount).toBe(2);
      expect(client.currentIceTransportPolicy).toBe("relay");
      expect(client.currentTurnExpiresAtSec).toBe(nowSec + 120);

      await client.leave();
    } finally {
      vi.useRealTimers();
    }
  });
  it("P2-01 (v0.4.9): 65+ buffered signals preserve critical offer #1 (evicting oldest ICE only), never advance ACK to 65 while unprocessed, and deliver offer #1 on recovery", async () => {
    vi.useFakeTimers();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const appliedRemoteSdps: string[] = [];
      const seenAckIds: number[] = [];

      const fakePcFactory = vi.fn(() => {
        const pc = {
          signalingState: "stable",
          connectionState: "new",
          iceConnectionState: "new",
          remoteDescription: null as RTCSessionDescriptionInit | null,
          localDescription: null as RTCSessionDescriptionInit | null,
          createDataChannel: vi.fn(() => ({
            readyState: "connecting",
            bufferedAmount: 0,
            close: vi.fn(),
            send: vi.fn(),
          })),
          setRemoteDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
            pc.remoteDescription = desc;
            if (desc.sdp) appliedRemoteSdps.push(desc.sdp);
          }),
          createAnswer: vi.fn(async () => ({ type: "answer" as const, sdp: "v=0-ans-65" })),
          setLocalDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
            pc.localDescription = desc;
          }),
          addIceCandidate: vi.fn(async () => {}),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        };
        return pc as unknown as RTCPeerConnection;
      });

      const burstSignals = [
        {
          id: 1,
          from_peer_id: "peer-b",
          type: "offer" as const,
          payload: { sdp: "v=0-critical-offer-1", type: "offer", generation: 0, protocol_version: 2 },
          created_at: nowSec,
        },
        ...Array.from({ length: 64 }, (_, idx) => ({
          id: idx + 2,
          from_peer_id: "peer-b",
          type: "ice" as const,
          payload: { candidate: { candidate: `candidate:${idx + 2}`, sdpMid: "0", sdpMLineIndex: 0 }, generation: 0 },
          created_at: nowSec,
        })),
      ];

      let refreshCalls = 0;
      let pollCalls = 0;
      const fakeSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true as const,
          room_id: "abc-1234-xyz",
          title: "Overflow Room",
          peer_id: "peer-a",
          token: "tok-a",
          role: "host" as const,
          mode: "p2p" as const,
          locked: false,
          peers: [
            { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          ice_servers: [
            { urls: ["turn:turn.corp.local:3478?transport=udp"], username: `${nowSec + 5}:peer-a`, credential: "old" },
          ],
          ice_transport_policy: "relay" as const,
          policy_revision: "db-v1-relay",
          turn_expires_at: nowSec + 5,
          sfu: { enabled: false },
          poll_interval_ms: 200,
          heartbeat_interval_ms: 5000,
          server_time: nowSec,
        })),
        refreshIce: vi.fn(async () => {
          refreshCalls += 1;
          if (refreshCalls === 1) {
            throw new Error("TURN refresh temporarily down");
          }
          return {
            ok: true as const,
            ice_servers: [
              { urls: ["turn:turn.corp.local:3478?transport=udp"], username: `${nowSec + 600}:peer-a`, credential: "fresh" },
            ],
            ice_transport_policy: "relay" as const,
            policy_revision: "db-v1-relay",
            turn_expires_at: nowSec + 600,
            server_time: nowSec + 2,
          };
        }),
        pollSignals: vi.fn(async (p: { ackId: number }) => {
          pollCalls += 1;
          seenAckIds.push(p.ackId);
          return {
            ok: true as const,
            signals: pollCalls === 1 ? burstSignals : [],
            last_id: 65,
            peers: [
              { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
              { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
            ],
            locked: false,
            policy_revision: "db-v1-relay",
            server_time: nowSec,
          };
        }),
        sendSignal: vi.fn(async () => ({ ok: true as const, signal_id: 100, server_time: nowSec })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const client = new MeetClient({
        apiBaseUrl: "http://localhost/api",
        signalingClient: fakeSignaling,
        pcFactory: fakePcFactory,
        turnRetryRandom: () => 0.5,
      });

      await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });
      await vi.advanceTimersByTimeAsync(250);

      // While TURN refresh is in backoff, offer #1 MUST NOT be evicted or ACKed!
      expect(seenAckIds[0]).toBe(0);
      expect(seenAckIds[1]).toBe(0);
      expect(appliedRemoteSdps).toEqual([]);

      // Backoff expires -> refresh succeeds -> PeerLink created -> offer #1 delivered!
      await vi.advanceTimersByTimeAsync(2_200);
      expect(appliedRemoteSdps).toContain("v=0-critical-offer-1");
      expect(seenAckIds[seenAckIds.length - 1]).toBe(65);

      await client.leave();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-01 (v0.4.9): remote-generation offer on existing PeerLink whose TURN refresh fails returns retry_required, is NOT ACKed, and replays cleanly after backoff", async () => {
    vi.useFakeTimers();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const appliedRemoteSdps: string[] = [];
      const seenAckIds: number[] = [];

      const fakePcFactory = vi.fn(() => {
        const pc = {
          signalingState: "stable",
          connectionState: "connected",
          iceConnectionState: "connected",
          remoteDescription: null as RTCSessionDescriptionInit | null,
          localDescription: null as RTCSessionDescriptionInit | null,
          createDataChannel: vi.fn(() => ({
            readyState: "open",
            bufferedAmount: 0,
            close: vi.fn(),
            send: vi.fn(),
          })),
          setRemoteDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
            pc.remoteDescription = desc;
            if (desc.sdp) appliedRemoteSdps.push(desc.sdp);
          }),
          createAnswer: vi.fn(async () => ({ type: "answer" as const, sdp: "v=0-gen1-ans" })),
          setLocalDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
            pc.localDescription = desc;
          }),
          addIceCandidate: vi.fn(async () => {}),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        };
        return pc as unknown as RTCPeerConnection;
      });

      let refreshCalls = 0;
      let offerSent = false;
      const fakeSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true as const,
          room_id: "abc-1234-xyz",
          title: "Remote Retry Room",
          peer_id: "peer-a",
          token: "tok-a",
          role: "host" as const,
          mode: "p2p" as const,
          locked: false,
          peers: [
            { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          ice_servers: [
            { urls: ["turn:turn.corp.local:3478?transport=udp"], username: `${nowSec + 60}:peer-a`, credential: "init" },
          ],
          ice_transport_policy: "relay" as const,
          policy_revision: "db-v1-relay",
          turn_expires_at: nowSec + 60, // Fresh at join so PeerLink gen=0 is created immediately!
          sfu: { enabled: false },
          poll_interval_ms: 500,
          heartbeat_interval_ms: 5000,
          server_time: nowSec,
        })),
        refreshIce: vi.fn(async () => {
          refreshCalls += 1;
          if (refreshCalls === 1) {
            throw new Error("TURN refresh failed before remote gen=1 rebuild");
          }
          return {
            ok: true as const,
            ice_servers: [
              { urls: ["turn:turn.corp.local:3478?transport=udp"], username: `${nowSec + 660}:peer-a`, credential: "fresh-gen1" },
            ],
            ice_transport_policy: "relay" as const,
            policy_revision: "db-v1-relay",
            turn_expires_at: nowSec + 660,
            server_time: nowSec + 47,
          };
        }),
        pollSignals: vi.fn(async (p: { ackId: number }) => {
          seenAckIds.push(p.ackId);
          // Emit gen=1 offer #10 on the first poll AFTER refresh #1 failed at t=45s!
          const sendOffer = refreshCalls >= 1 && !offerSent;
          if (sendOffer) {
            offerSent = true;
          }
          return {
            ok: true as const,
            signals: sendOffer
              ? [
                  {
                    id: 10,
                    from_peer_id: "peer-b",
                    type: "offer" as const,
                    payload: { sdp: "v=0-remote-gen1-offer", type: "offer", generation: 1, protocol_version: 2 },
                    created_at: nowSec + 45,
                  },
                ]
              : [],
            last_id: offerSent ? 10 : 0,
            peers: [
              { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
              { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
            ],
            locked: false,
            policy_revision: "db-v1-relay",
            server_time: nowSec + 45,
          };
        }),
        sendSignal: vi.fn(async () => ({ ok: true as const, signal_id: 20, server_time: nowSec + 47 })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const client = new MeetClient({
        apiBaseUrl: "http://localhost/api",
        signalingClient: fakeSignaling,
        pcFactory: fakePcFactory,
        turnRetryRandom: () => 0.5,
      });

      await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });
      expect(fakePcFactory).toHaveBeenCalledTimes(1); // Existing PeerLink at gen=0!

      // Advance to t=46.1s: refresh #1 failed at t=45s (2s backoff until t=47s),
      // poll at t=45.5s delivered offer #10 -> retry_required (buffered), poll at t=46.0s MUST NOT ACK 10!
      await vi.advanceTimersByTimeAsync(46_100);
      expect(refreshCalls).toBe(1);
      expect(offerSent).toBe(true);
      expect(appliedRemoteSdps).toEqual([]);
      expect(seenAckIds.every((id) => id < 10)).toBe(true);

      // Advance past t=47.0s backoff + one poll tick (t=47.6s) -> refresh #2 succeeds -> offer #10 replayed & ACKed!
      await vi.advanceTimersByTimeAsync(1_600);
      expect(refreshCalls).toBe(2);
      expect(fakePcFactory).toHaveBeenCalledTimes(2); // Rebuilt gen=1 PC!
      expect(appliedRemoteSdps).toContain("v=0-remote-gen1-offer");
      expect(seenAckIds[seenAckIds.length - 1]).toBe(10);

      await client.leave();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-02 (v0.4.9): existing PeerLink local recovery deferred by failed TURN refresh automatically resumes once TURN refresh recovers", async () => {
    vi.useFakeTimers();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const createdPcs: Array<{ cfg: RTCConfiguration; iceConnectionState: string; oniceconnectionstatechange?: () => void }> = [];

      const fakePcFactory = vi.fn((cfg: RTCConfiguration) => {
        const pc = {
          cfg,
          signalingState: "stable",
          connectionState: "connected",
          iceConnectionState: "connected",
          remoteDescription: null,
          localDescription: null,
          oniceconnectionstatechange: undefined as (() => void) | undefined,
          createDataChannel: vi.fn(() => ({
            readyState: "open",
            bufferedAmount: 0,
            close: vi.fn(),
            send: vi.fn(),
          })),
          createOffer: vi.fn(async () => ({ type: "offer" as const, sdp: "v=0-recovered-offer" })),
          setLocalDescription: vi.fn(async () => {}),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        };
        createdPcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      });

      let refreshCalls = 0;
      const fakeSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true as const,
          room_id: "abc-1234-xyz",
          title: "Local Recovery Room",
          peer_id: "peer-z",
          token: "tok-z",
          role: "host" as const,
          mode: "p2p" as const,
          locked: false,
          peers: [
            { peer_id: "peer-z", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          ice_servers: [
            { urls: ["turn:turn.corp.local:3478?transport=udp"], username: `${nowSec + 60}:peer-z`, credential: "old-cred" },
          ],
          ice_transport_policy: "relay" as const,
          policy_revision: "db-v1-relay",
          turn_expires_at: nowSec + 60,
          sfu: { enabled: false },
          poll_interval_ms: 5000,
          heartbeat_interval_ms: 5000,
          server_time: nowSec,
        })),
        pollSignals: vi.fn(async () => ({
          ok: true as const,
          signals: [],
          last_id: 0,
          peers: [
            { peer_id: "peer-z", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          locked: false,
          policy_revision: "db-v1-relay",
          server_time: nowSec + 46,
        })),
        refreshIce: vi.fn(async () => {
          refreshCalls += 1;
          if (refreshCalls === 1) {
            throw new Error("TURN outage during local recovery");
          }
          return {
            ok: true as const,
            ice_servers: [
              { urls: ["turn:turn.corp.local:3478?transport=udp"], username: `${nowSec + 660}:peer-a`, credential: "fresh-after-outage" },
            ],
            ice_transport_policy: "relay" as const,
            policy_revision: "db-v1-relay",
            turn_expires_at: nowSec + 660,
            server_time: nowSec + 48,
          };
        }),
        sendSignal: vi.fn(async () => ({ ok: true as const, signal_id: 30, server_time: nowSec + 48 })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const recoveredGens: number[] = [];
      const client = new MeetClient({
        apiBaseUrl: "http://localhost/api",
        signalingClient: fakeSignaling,
        pcFactory: fakePcFactory,
        turnRetryRandom: () => 0.5,
        events: {
          onPeerRecovery: (_peerId, gen) => recoveredGens.push(gen),
        },
      });

      await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });
      expect(createdPcs.length).toBe(1);

      // Move to t=45s so refresh #1 fails and enters 2s backoff; trigger ICE failure on existing PC #0!
      await vi.advanceTimersByTimeAsync(45_100);
      expect(refreshCalls).toBe(1);
      createdPcs[0].iceConnectionState = "failed";
      createdPcs[0].oniceconnectionstatechange?.();

      // Advance 1.6s so PeerLink's scheduleRecovery timer fires DURING backoff -> deferred cleanly (0 extra refresh!)
      await vi.advanceTimersByTimeAsync(1_600);
      expect(refreshCalls).toBe(1);
      expect(createdPcs.length).toBe(1); // Not rebuilt with stale credentials!

      // Advance 1.0s past backoff -> refresh #2 succeeds -> existing PeerLink AUTOMATICALLY resumes recovery!
      await vi.advanceTimersByTimeAsync(1_000);
      expect(refreshCalls).toBe(2);
      expect(createdPcs.length).toBe(2);
      expect(createdPcs[1].cfg.iceTransportPolicy).toBe("relay");
      expect(createdPcs[1].cfg.iceServers?.[0].credential).toBe("fresh-after-outage");
      expect(recoveredGens).toEqual([1]);

      await client.leave();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-03 (v0.4.9): delayed old-generation SDP createAnswer resolving AFTER newer generation completes NEVER sends OLD_ANSWER", async () => {
    let resolveOldAnswer!: (ans: RTCSessionDescriptionInit) => void;
    let markOldAnswerStarted!: () => void;
    const oldAnswerStarted = new Promise<void>((resolve) => {
      markOldAnswerStarted = resolve;
    });
    const sentAnswers: Array<{ sdp: string; generation: number }> = [];
    let pcIndex = 0;

    const fakePcFactory = vi.fn(() => {
      const myIdx = pcIndex++;
      const pc = {
        signalingState: "stable",
        connectionState: "new",
        iceConnectionState: "new",
        remoteDescription: null as RTCSessionDescriptionInit | null,
        localDescription: null as RTCSessionDescriptionInit | null,
        createDataChannel: vi.fn(() => ({
          readyState: "connecting",
          bufferedAmount: 0,
          close: vi.fn(),
          send: vi.fn(),
        })),
        setRemoteDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
          pc.remoteDescription = desc;
        }),
        createAnswer: vi.fn(() => {
          if (myIdx === 0) {
            return new Promise<RTCSessionDescriptionInit>((resolve) => {
              resolveOldAnswer = resolve;
              markOldAnswerStarted();
            });
          }
          return Promise.resolve({ type: "answer" as const, sdp: "NEW_ANSWER" });
        }),
        setLocalDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
          pc.localDescription = desc;
        }),
        addIceCandidate: vi.fn(async () => {}),
        close: vi.fn(),
        getStats: vi.fn(async () => new Map()),
      };
      return pc as unknown as RTCPeerConnection;
    });

    const link = new PeerLink({
      remotePeerId: "peer-x",
      role: "polite",
      iceServers: [],
      pcFactory: fakePcFactory,
      callbacks: {
        sendSignal: vi.fn(async (_to, type, payload) => {
          if (type === "answer") {
            const p = payload as { sdp: string; generation: number };
            sentAnswers.push({ sdp: p.sdp, generation: p.generation });
          }
        }),
        onRemoteStream: vi.fn(),
        onRemoteTrackEnded: vi.fn(),
        onDataChannelState: vi.fn(),
        onDataChannelMessage: vi.fn(),
        onRecoveryStarted: vi.fn(),
        onTelemetryChange: vi.fn(),
        getLocalStreams: () => new Map(),
      },
    });

    // 1. Start gen=0 offer -> stalls inside pc0.createAnswer()
    const oldPromise = link.handleSignal({
      id: 1,
      from_peer_id: "peer-x",
      type: "offer",
      payload: { sdp: "OLD_OFFER", type: "offer", generation: 0, protocol_version: 2 },
      created_at: 1000,
    });
    await oldAnswerStarted;

    // 2. Newer gen=1 offer arrives -> rebuilds pc1 and sends NEW_ANSWER (gen=1)
    const newResult = await link.handleSignal({
      id: 2,
      from_peer_id: "peer-x",
      type: "offer",
      payload: { sdp: "NEW_OFFER", type: "offer", generation: 1, protocol_version: 2 },
      created_at: 1001,
    });
    expect(newResult).toBe("handled");
    expect(sentAnswers).toEqual([{ sdp: "NEW_ANSWER", generation: 1 }]);

    // 3. Delayed old pc0.createAnswer() finally resolves with OLD_ANSWER -> MUST NOT BE SENT!
    resolveOldAnswer({ type: "answer", sdp: "OLD_ANSWER" });
    const oldResult = await oldPromise;
    expect(oldResult).toBe("obsolete");
    expect(sentAnswers).toEqual([{ sdp: "NEW_ANSWER", generation: 1 }]);

    link.dispose();
  });

  it("P2-04 (v0.4.9): centralized backoff at refreshIceCredentials() entry blocks direct, new-peer, local-recovery, and remote-recovery callers alike", async () => {
    vi.useFakeTimers();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      let refreshRequests = 0;

      const fakePcFactory = vi.fn(() => {
        const pc = {
          signalingState: "stable",
          connectionState: "connected",
          iceConnectionState: "connected",
          remoteDescription: null,
          localDescription: null,
          oniceconnectionstatechange: undefined as (() => void) | undefined,
          createDataChannel: vi.fn(() => ({
            readyState: "open",
            bufferedAmount: 0,
            close: vi.fn(),
            send: vi.fn(),
          })),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        };
        return pc as unknown as RTCPeerConnection;
      });

      const fakeSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true as const,
          room_id: "abc-1234-xyz",
          title: "Backoff Gate Room",
          peer_id: "peer-a",
          token: "tok-a",
          role: "host" as const,
          mode: "p2p" as const,
          locked: false,
          peers: [
            { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          ice_servers: [
            { urls: ["turn:turn.corp.local:3478?transport=udp"], username: `${nowSec + 60}:peer-a`, credential: "init" },
          ],
          ice_transport_policy: "relay" as const,
          policy_revision: "db-v1-relay",
          turn_expires_at: nowSec + 60,
          sfu: { enabled: false },
          poll_interval_ms: 5000,
          heartbeat_interval_ms: 5000,
          server_time: nowSec,
        })),
        pollSignals: vi.fn(async () => ({
          ok: true as const,
          signals: [],
          last_id: 0,
          peers: [
            { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          locked: false,
          policy_revision: "db-v1-relay",
          server_time: nowSec,
        })),
        refreshIce: vi.fn(async () => {
          refreshRequests += 1;
          throw new Error("TURN API unavailable");
        }),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const client = new MeetClient({
        apiBaseUrl: "http://localhost/api",
        signalingClient: fakeSignaling,
        pcFactory: fakePcFactory,
        turnRetryRandom: () => 0.5,
      });

      await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });

      // 1. First forced call fails -> arms 2,000ms backoff window
      expect(await client.refreshIceCredentials(true)).toBe(false);
      expect(refreshRequests).toBe(1);

      // 2. Direct call during backoff MUST be blocked (0 new requests!)
      expect(await client.refreshIceCredentials(true)).toBe(false);
      expect(refreshRequests).toBe(1);

      // 3. Another direct call at t=+1000ms MUST still be blocked!
      await vi.advanceTimersByTimeAsync(1_000);
      expect(await client.refreshIceCredentials(true)).toBe(false);
      expect(refreshRequests).toBe(1);

      // 4. After 2,000ms backoff elapses, scheduled retry fires once!
      await vi.advanceTimersByTimeAsync(1_100);
      expect(refreshRequests).toBe(2);

      await client.leave();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-01 (v0.4.9): exception thrown mid-batch during signal processing preserves failing AND remaining signals without ACK and retries cleanly", async () => {
    vi.useFakeTimers();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const seenAckIds: number[] = [];
      const deliveredIds: number[] = [];
      let throwOnce = true;

      const fakePcFactory = vi.fn(() => {
        const pc = {
          signalingState: "stable",
          connectionState: "connected",
          iceConnectionState: "connected",
          remoteDescription: null as RTCSessionDescriptionInit | null,
          localDescription: null as RTCSessionDescriptionInit | null,
          createDataChannel: vi.fn(() => ({
            readyState: "open",
            bufferedAmount: 0,
            close: vi.fn(),
            send: vi.fn(),
          })),
          setRemoteDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
            pc.remoteDescription = desc;
          }),
          createAnswer: vi.fn(async () => ({ type: "answer" as const, sdp: "v=0-ans" })),
          setLocalDescription: vi.fn(async (desc: RTCSessionDescriptionInit) => {
            pc.localDescription = desc;
          }),
          addIceCandidate: vi.fn(async () => {}),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        };
        return pc as unknown as RTCPeerConnection;
      });

      let pollCalls = 0;
      const fakeSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true as const,
          room_id: "abc-1234-xyz",
          title: "Exception Protect Room",
          peer_id: "peer-a",
          token: "tok-a",
          role: "host" as const,
          mode: "p2p" as const,
          locked: false,
          peers: [
            { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          ice_servers: [],
          ice_transport_policy: "all" as const,
          policy_revision: "cfg-clean",
          turn_expires_at: null,
          sfu: { enabled: false },
          poll_interval_ms: 200,
          heartbeat_interval_ms: 5000,
          server_time: nowSec,
        })),
        pollSignals: vi.fn(async (p: { ackId: number }) => {
          pollCalls += 1;
          seenAckIds.push(p.ackId);
          return {
            ok: true as const,
            signals:
              pollCalls === 1
                ? [
                    {
                      id: 10,
                      from_peer_id: "peer-b",
                      type: "offer" as const,
                      payload: { sdp: "v=0-offer-10", type: "offer", generation: 0, protocol_version: 2 },
                      created_at: nowSec,
                    },
                    {
                      id: 11,
                      from_peer_id: "peer-b",
                      type: "ice" as const,
                      payload: { candidate: { candidate: "candidate:11", sdpMid: "0", sdpMLineIndex: 0 }, generation: 0 },
                      created_at: nowSec,
                    },
                  ]
                : [],
            last_id: 11,
            peers: [
              { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
              { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
            ],
            locked: false,
            policy_revision: "cfg-clean",
            server_time: nowSec,
          };
        }),
        sendSignal: vi.fn(async () => ({ ok: true as const, signal_id: 12, server_time: nowSec })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const origHandle = PeerLink.prototype.handleSignal;
      const handleSpy = vi
        .spyOn(PeerLink.prototype, "handleSignal")
        .mockImplementation(async function (this: PeerLink, sig) {
          if (sig.id === 10 && throwOnce) {
            throwOnce = false;
            throw new Error("Simulated unexpected signal processing exception");
          }
          deliveredIds.push(sig.id);
          return origHandle.call(this, sig);
        });

      try {
        const client = new MeetClient({
          apiBaseUrl: "http://localhost/api",
          signalingClient: fakeSignaling,
          pcFactory: fakePcFactory,
        });

        await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });
        // Poll #1 runs at t=0 -> sig #10 throws -> BOTH #10 and #11 buffered, ACK stays 0!
        await vi.advanceTimersByTimeAsync(50);
        expect(deliveredIds).toEqual([]);

        // Poll #2 runs at t=200ms -> ackId MUST still be 0, and buffered #10 & #11 retry cleanly!
        await vi.advanceTimersByTimeAsync(200);
        expect(seenAckIds[1]).toBe(0);
        expect(deliveredIds).toEqual([10, 11]);

        // Poll #3 runs at t=400ms -> ONLY NOW does ackId advance to 11!
        await vi.advanceTimersByTimeAsync(250);
        expect(seenAckIds[seenAckIds.length - 1]).toBe(11);

        await client.leave();
      } finally {
        handleSpy.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });
  it("P2-01 (v0.4.12): SDP failure after MAX_RECOVERY_ATTEMPTS returns 'unrecoverable' (never 'handled'), notifies exhaustion, and blocks ACK on MeetClient", async () => {
    vi.useFakeTimers();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const seenAckIds: number[] = [];
      const unrecoverableEvents: Array<{ peerId: string; reason: string }> = [];
      let failSdp = false;
      const createdPcs: Array<{
        iceConnectionState: string;
        oniceconnectionstatechange?: () => void;
      }> = [];

      const fakePcFactory = vi.fn(() => {
        const pc = {
          signalingState: "stable",
          connectionState: "new",
          iceConnectionState: "new",
          remoteDescription: null as RTCSessionDescriptionInit | null,
          localDescription: null as RTCSessionDescriptionInit | null,
          oniceconnectionstatechange: undefined as (() => void) | undefined,
          createDataChannel: vi.fn(() => ({
            readyState: "connecting",
            bufferedAmount: 0,
            close: vi.fn(),
            send: vi.fn(),
          })),
          createOffer: vi.fn(async () => ({ type: "offer" as const, sdp: "v=0-o" })),
          setLocalDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
            pc.localDescription = d;
          }),
          setRemoteDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
            if (failSdp) {
              throw new Error("Simulated terminal SDP setRemoteDescription failure");
            }
            pc.remoteDescription = d;
          }),
          createAnswer: vi.fn(async () => ({ type: "answer" as const, sdp: "v=0-a" })),
          addIceCandidate: vi.fn(async () => {}),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        };
        createdPcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      });

      let offerDelivered = false;
      const fakeSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true as const,
          room_id: "abc-1234-xyz",
          title: "Exhausted Room",
          peer_id: "peer-z",
          token: "tok-z",
          role: "host" as const,
          mode: "p2p" as const,
          locked: false,
          peers: [
            { peer_id: "peer-z", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          ice_servers: [
            { urls: ["turn:turn.corp.local:3478?transport=udp"], username: "u", credential: "c" },
          ],
          ice_transport_policy: "relay" as const,
          policy_revision: "db-v1-relay",
          turn_expires_at: null,
          sfu: { enabled: false },
          poll_interval_ms: 500,
          heartbeat_interval_ms: 5000,
          server_time: nowSec,
        })),
        pollSignals: vi.fn(async (p: { ackId: number }) => {
          seenAckIds.push(p.ackId);
          const emitNow = failSdp && !offerDelivered;
          if (emitNow) offerDelivered = true;
          return {
            ok: true as const,
            signals: emitNow
              ? [
                  {
                    id: 50,
                    from_peer_id: "peer-b",
                    type: "offer" as const,
                    payload: {
                      sdp: "v=0-failing-offer",
                      type: "offer",
                      generation: 5,
                      protocol_version: 2,
                    },
                    created_at: nowSec,
                  },
                ]
              : [],
            last_id: offerDelivered ? 50 : 0,
            peers: [
              { peer_id: "peer-z", display_name: "Alice", role: "host" as const },
              { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
            ],
            locked: false,
            policy_revision: "db-v1-relay",
            server_time: nowSec,
          };
        }),
        sendSignal: vi.fn(async () => ({ ok: true as const, signal_id: 51, server_time: nowSec })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const client = new MeetClient({
        apiBaseUrl: "http://localhost/api",
        signalingClient: fakeSignaling,
        pcFactory: fakePcFactory,
        events: {
          onPeerUnrecoverable: (peerId, reason) => unrecoverableEvents.push({ peerId, reason }),
        },
      });

      await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });
      expect(createdPcs.length).toBe(1);

      // Exhaust all 5 recovery attempts (gen 0 -> 1 -> 2 -> 3 -> 4 -> 5)
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const currentPc = createdPcs[createdPcs.length - 1];
        currentPc.iceConnectionState = "failed";
        currentPc.oniceconnectionstatechange?.();
        await vi.advanceTimersByTimeAsync(11_000);
      }
      expect(createdPcs.length).toBe(6); // gen 0..5 built

      // Now inject SDP failure on gen=5 -> recoveryAttempts===5 so scheduleRecovery returns false!
      failSdp = true;
      await vi.advanceTimersByTimeAsync(1_200);

      expect(offerDelivered).toBe(true);
      expect(unrecoverableEvents.length).toBe(1);
      expect(unrecoverableEvents[0].peerId).toBe("peer-b");
      expect(unrecoverableEvents[0].reason).toContain("sdp-error");
      // Signal #50 MUST NEVER be ACKed!
      expect(seenAckIds.every((id) => id < 50)).toBe(true);
      expect(client.currentIceTransportPolicy).toBe("relay");

      await client.leave();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-02 (v0.4.12): 65 critical SDP signals overflow keeps ACK barrier locked across triggerRecovery & gen=0 DC open until recovered gen>=1 establishes", async () => {
    vi.useFakeTimers();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const seenAckIds: number[] = [];
      const controlChannels: Array<{
        readyState: string;
        onopen?: () => void;
        onclose?: () => void;
        onmessage?: (ev: { data: string }) => void;
      }> = [];

      const fakePcFactory = vi.fn(() => {
        const dc = {
          readyState: "connecting",
          bufferedAmount: 0,
          onopen: undefined as (() => void) | undefined,
          onclose: undefined as (() => void) | undefined,
          onmessage: undefined as ((ev: { data: string }) => void) | undefined,
          close: vi.fn(),
          send: vi.fn(),
        };
        controlChannels.push(dc);
        const pc = {
          signalingState: "stable",
          connectionState: "new",
          iceConnectionState: "new",
          remoteDescription: null as RTCSessionDescriptionInit | null,
          localDescription: null as RTCSessionDescriptionInit | null,
          createDataChannel: vi.fn((label: string) =>
            label === "control"
              ? dc
              : { readyState: "connecting", bufferedAmount: 0, close: vi.fn(), send: vi.fn() }
          ),
          createOffer: vi.fn(async () => ({ type: "offer" as const, sdp: "v=0-o" })),
          setLocalDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
            pc.localDescription = d;
          }),
          setRemoteDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
            pc.remoteDescription = d;
          }),
          createAnswer: vi.fn(async () => ({ type: "answer" as const, sdp: "v=0-a" })),
          addIceCandidate: vi.fn(async () => {}),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        };
        return pc as unknown as RTCPeerConnection;
      });

      const criticalBurst = Array.from({ length: 65 }, (_, idx) => ({
        id: idx + 1,
        from_peer_id: "peer-b",
        type: "offer" as const,
        payload: { sdp: `v=0-offer-${idx + 1}`, type: "offer", generation: 0, protocol_version: 2 },
        created_at: nowSec,
      }));

      let refreshCalls = 0;
      let pollCalls = 0;
      const fakeSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true as const,
          room_id: "abc-1234-xyz",
          title: "Critical 65 Room",
          peer_id: "peer-a",
          token: "tok-a",
          role: "host" as const,
          mode: "p2p" as const,
          locked: false,
          peers: [
            { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          ice_servers: [
            { urls: ["turn:turn.corp.local:3478?transport=udp"], username: `${nowSec + 5}:peer-a`, credential: "old" },
          ],
          ice_transport_policy: "relay" as const,
          policy_revision: "db-v1-relay",
          turn_expires_at: nowSec + 5,
          sfu: { enabled: false },
          poll_interval_ms: 200,
          heartbeat_interval_ms: 5000,
          server_time: nowSec,
        })),
        refreshIce: vi.fn(async () => {
          refreshCalls += 1;
          if (refreshCalls === 1) {
            throw new Error("TURN refresh temporarily down");
          }
          return {
            ok: true as const,
            ice_servers: [
              { urls: ["turn:turn.corp.local:3478?transport=udp"], username: `${nowSec + 600}:peer-a`, credential: "fresh" },
            ],
            ice_transport_policy: "relay" as const,
            policy_revision: "db-v1-relay",
            turn_expires_at: nowSec + 600,
            server_time: nowSec + 2,
          };
        }),
        pollSignals: vi.fn(async (p: { ackId: number }) => {
          pollCalls += 1;
          seenAckIds.push(p.ackId);
          return {
            ok: true as const,
            signals: pollCalls === 1 ? criticalBurst : [],
            last_id: 65,
            peers: [
              { peer_id: "peer-a", display_name: "Alice", role: "host" as const },
              { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
            ],
            locked: false,
            policy_revision: "db-v1-relay",
            server_time: nowSec,
          };
        }),
        sendSignal: vi.fn(async () => ({ ok: true as const, signal_id: 200, server_time: nowSec })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const client = new MeetClient({
        apiBaseUrl: "http://localhost/api",
        signalingClient: fakeSignaling,
        pcFactory: fakePcFactory,
        turnRetryRandom: () => 0.5,
      });

      await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });

      // 1. Poll #1 delivers 65 critical offers while PeerLink awaits TURN refresh -> offer #1 evicted, barrier locked at minSignalId=1
      await vi.advanceTimersByTimeAsync(250);
      expect(seenAckIds.every((id) => id === 0)).toBe(true);

      // 2. Backoff expires -> TURN refresh succeeds -> PeerLink gen=0 created, buffer flushes, and triggerRecovery("signal-buffer-overflow") builds gen=1 PC!
      await vi.advanceTimersByTimeAsync(2_400);
      expect(controlChannels.length).toBeGreaterThanOrEqual(2); // gen=0 and gen=1 created

      // Even if old gen=0 DC somehow fires onopen AND multiple polls run BEFORE gen=1 DC opens, ACK barrier MUST remain locked at 0!
      controlChannels[0].readyState = "open";
      controlChannels[0].onopen?.();
      await vi.advanceTimersByTimeAsync(450);
      expect(seenAckIds.every((id) => id === 0)).toBe(true);

      // 3. Now recovered gen=1 DC genuinely opens -> barrier lifts cleanly and next poll ACKs 65!
      const latestDc = controlChannels[controlChannels.length - 1];
      latestDc.readyState = "open";
      latestDc.onopen?.();
      await vi.advanceTimersByTimeAsync(450);
      expect(seenAckIds[seenAckIds.length - 1]).toBe(65);
      expect(client.currentIceTransportPolicy).toBe("relay");

      await client.leave();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-03 (v0.4.12): pcFactory failure during rebuild preserves existing PC & generation (never advances gen prematurely) and recovers cleanly on retry with relay intact", async () => {
    const capturedConfigs: RTCConfiguration[] = [];
    let shouldFailFactory = false;
    const closedFlags: boolean[] = [];

    const fakePcFactory = vi.fn((cfg: RTCConfiguration) => {
      if (shouldFailFactory) {
        throw new Error("Simulated RTCPeerConnection constructor failure");
      }
      capturedConfigs.push(cfg);
      const idx = closedFlags.length;
      closedFlags.push(false);
      const pc = {
        signalingState: "stable",
        connectionState: "connected",
        iceConnectionState: "connected",
        remoteDescription: null as RTCSessionDescriptionInit | null,
        localDescription: null as RTCSessionDescriptionInit | null,
        createDataChannel: vi.fn(() => ({
          readyState: "open",
          bufferedAmount: 0,
          close: vi.fn(),
          send: vi.fn(),
        })),
        setRemoteDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
          pc.remoteDescription = d;
        }),
        createAnswer: vi.fn(async () => ({ type: "answer" as const, sdp: "v=0-ans-gen1" })),
        setLocalDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
          pc.localDescription = d;
        }),
        addIceCandidate: vi.fn(async () => {}),
        close: vi.fn(() => {
          closedFlags[idx] = true;
        }),
        getStats: vi.fn(async () => new Map()),
      };
      return pc as unknown as RTCPeerConnection;
    });

    const link = new PeerLink({
      remotePeerId: "peer-f",
      role: "polite",
      iceServers: [{ urls: ["turns:turn.corp.internal:5349?transport=tcp"], username: "u", credential: "c" }],
      iceTransportPolicy: "relay",
      pcFactory: fakePcFactory,
      callbacks: {
        sendSignal: vi.fn(async () => {}),
        onRemoteStream: vi.fn(),
        onRemoteTrackEnded: vi.fn(),
        onDataChannelState: vi.fn(),
        onDataChannelMessage: vi.fn(),
        onRecoveryStarted: vi.fn(),
        onTelemetryChange: vi.fn(),
        getLocalStreams: () => new Map(),
      },
    });

    expect(link.currentGeneration).toBe(0);
    expect(link.hasActivePeerConnection).toBe(true);

    // 1. Inject pcFactory failure when remote sends gen=1 offer
    shouldFailFactory = true;
    const gen1Offer = {
      id: 1,
      from_peer_id: "peer-f",
      type: "offer" as const,
      payload: { sdp: "v=0-offer-gen1", type: "offer", generation: 1, protocol_version: 2 },
      created_at: 1000,
    };
    const r1 = await link.handleSignal(gen1Offer);
    expect(r1).toBe("retry_required");
    // Generation MUST stay at 0 and existing PC #0 MUST NOT be torn down!
    expect(link.currentGeneration).toBe(0);
    expect(link.hasActivePeerConnection).toBe(true);
    expect(closedFlags[0]).toBe(false);

    // 2. Factory recovers -> retrying the EXACT SAME gen=1 offer succeeds cleanly & enforces relay!
    shouldFailFactory = false;
    const r2 = await link.handleSignal(gen1Offer);
    expect(r2).toBe("handled");
    expect(link.currentGeneration).toBe(1);
    expect(closedFlags[0]).toBe(true);
    expect(capturedConfigs[1].iceTransportPolicy).toBe("relay");

    link.dispose();
  });

  it("P2-03 (v0.4.12): partial failure in createDataChannel or addTrack closes leaked partial resources, preserves generation, and auto-retries cleanly", async () => {
    vi.useFakeTimers();
    try {
      const partialCloses: string[] = [];
      const capturedPolicies: Array<RTCIceTransportPolicy | undefined> = [];
      let attempt = 0;

      const fakeStream = {
        id: "cam-1",
        getTracks: () => [{ kind: "video", readyState: "live" } as MediaStreamTrack],
      } as unknown as MediaStream;

      const fakePcFactory = vi.fn((cfg: RTCConfiguration) => {
        attempt += 1;
        capturedPolicies.push(cfg.iceTransportPolicy);
        const myAttempt = attempt;
        let controlDcClosed = false;
        return {
          signalingState: "stable",
          connectionState: "new",
          iceConnectionState: "new",
          remoteDescription: null,
          localDescription: null,
          createDataChannel: vi.fn((label: string) => {
            if (myAttempt === 1 && label === "transfer") {
              throw new Error("Simulated transfer DataChannel init failure");
            }
            return {
              readyState: "connecting",
              bufferedAmount: 0,
              close: vi.fn(() => {
                if (label === "control" && !controlDcClosed) {
                  controlDcClosed = true;
                  partialCloses.push(`control-${myAttempt}`);
                }
              }),
              send: vi.fn(),
            };
          }),
          addTrack: vi.fn(() => {
            if (myAttempt === 2) {
              throw new Error("Simulated addTrack failure");
            }
            return {} as RTCRtpSender;
          }),
          createOffer: vi.fn(async () => ({ type: "offer" as const, sdp: "v=0-ok" })),
          setLocalDescription: vi.fn(async () => {}),
          close: vi.fn(() => {
            partialCloses.push(`pc-${myAttempt}`);
          }),
          getStats: vi.fn(async () => new Map()),
        } as unknown as RTCPeerConnection;
      });

      const link = new PeerLink({
        remotePeerId: "peer-init",
        role: "impolite",
        iceServers: [{ urls: ["turn:turn.corp.local:3478?transport=udp"], username: "u", credential: "c" }],
        iceTransportPolicy: "relay",
        pcFactory: fakePcFactory,
        callbacks: {
          sendSignal: vi.fn(async () => {}),
          onRemoteStream: vi.fn(),
          onRemoteTrackEnded: vi.fn(),
          onDataChannelState: vi.fn(),
          onDataChannelMessage: vi.fn(),
          onRecoveryStarted: vi.fn(),
          onTelemetryChange: vi.fn(),
          getLocalStreams: () => new Map([["camera", fakeStream]]),
        },
      });

      // Attempt 1 failed inside createDataChannel("transfer") -> leaked control DC & PC #1 closed immediately!
      expect(link.hasActivePeerConnection).toBe(false);
      expect(link.currentGeneration).toBe(0);
      expect(partialCloses).toEqual(["control-1", "pc-1"]);

      // Retry timer #1 fires (1500ms) -> Attempt 2 fails inside addTrack -> control DC & PC #2 closed!
      await vi.advanceTimersByTimeAsync(1_600);
      expect(link.hasActivePeerConnection).toBe(false);
      expect(partialCloses).toEqual(["control-1", "pc-1", "control-2", "pc-2"]);

      // Retry timer #2 fires (3000ms) -> Attempt 3 succeeds cleanly with relay policy intact!
      await vi.advanceTimersByTimeAsync(3_100);
      expect(link.hasActivePeerConnection).toBe(true);
      expect(link.currentGeneration).toBe(0);
      expect(capturedPolicies.every((p) => p === "relay")).toBe(true);

      link.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-04 (v0.4.12): 1,000 future-generation ICE candidates + duplicates + oversized payloads stay strictly within PeerLink memory & generation caps", async () => {
    const fakePcFactory = vi.fn(() => {
      const pc = {
        signalingState: "stable",
        connectionState: "new",
        iceConnectionState: "new",
        remoteDescription: null as RTCSessionDescriptionInit | null,
        localDescription: null as RTCSessionDescriptionInit | null,
        createDataChannel: vi.fn(() => ({
          readyState: "connecting",
          bufferedAmount: 0,
          close: vi.fn(),
          send: vi.fn(),
        })),
        setRemoteDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
          pc.remoteDescription = d;
        }),
        createAnswer: vi.fn(async () => ({ type: "answer" as const, sdp: "v=0-a" })),
        setLocalDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
          pc.localDescription = d;
        }),
        addIceCandidate: vi.fn(async () => {}),
        close: vi.fn(),
        getStats: vi.fn(async () => new Map()),
      };
      return pc as unknown as RTCPeerConnection;
    });

    const link = new PeerLink({
      remotePeerId: "peer-ice-flood",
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
        getLocalStreams: () => new Map(),
      },
    });

    // Feed 1,000 distinct future generations + an oversized 5 KiB candidate
    for (let g = 1; g <= 1000; g += 1) {
      await link.handleSignal({
        id: g,
        from_peer_id: "peer-ice-flood",
        type: "ice",
        payload: {
          candidate: { candidate: `candidate:${g} 1 udp 2122260223 192.0.2.1 50000 typ host`, sdpMid: "0", sdpMLineIndex: 0 },
          generation: g,
        },
        created_at: 1000,
      });
    }
    await link.handleSignal({
      id: 1001,
      from_peer_id: "peer-ice-flood",
      type: "ice",
      payload: {
        candidate: { candidate: "x".repeat(5000), sdpMid: "0", sdpMLineIndex: 0 },
        generation: 1001,
      },
      created_at: 1000,
    });

    const stats = link.getIceBufferStats();
    expect(stats.futureGenCount).toBeLessThanOrEqual(8);
    expect(stats.totalCandidateCount).toBeLessThanOrEqual(128);
    expect(stats.totalBytes).toBeLessThanOrEqual(64 * 1024);

    // Advancing to generation 1000 purges ALL obsolete future-gen buckets (<= 1000)!
    await link.handleSignal({
      id: 1002,
      from_peer_id: "peer-ice-flood",
      type: "offer",
      payload: { sdp: "v=0-offer-1000", type: "offer", generation: 1000, protocol_version: 2 },
      created_at: 1001,
    });
    const afterStats = link.getIceBufferStats();
    expect(afterStats.futureGenCount).toBe(0);
    expect(afterStats.pendingCount).toBe(0);

    link.dispose();
  });

  it("P2-01 (v0.4.12): recoverable SDP error returns 'deferred' (not 'handled'), holds ACK barrier until recovered gen=1 DC opens, and preserves relay policy", async () => {
    vi.useFakeTimers();
    try {
      const nowSec = Math.floor(Date.now() / 1000);
      const seenAckIds: number[] = [];
      const capturedPolicies: Array<RTCIceTransportPolicy | undefined> = [];
      const controlDcs: Array<{ readyState: string; onopen?: () => void }> = [];
      let failFirstOffer = true;

      const fakePcFactory = vi.fn((cfg: RTCConfiguration) => {
        capturedPolicies.push(cfg.iceTransportPolicy);
        const dc = {
          readyState: "connecting",
          bufferedAmount: 0,
          onopen: undefined as (() => void) | undefined,
          close: vi.fn(),
          send: vi.fn(),
        };
        controlDcs.push(dc);
        const pc = {
          signalingState: "stable",
          connectionState: "new",
          iceConnectionState: "new",
          remoteDescription: null as RTCSessionDescriptionInit | null,
          localDescription: null as RTCSessionDescriptionInit | null,
          createDataChannel: vi.fn((label: string) =>
            label === "control"
              ? dc
              : { readyState: "connecting", bufferedAmount: 0, close: vi.fn(), send: vi.fn() }
          ),
          createOffer: vi.fn(async () => ({ type: "offer" as const, sdp: "v=0-o" })),
          setLocalDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
            pc.localDescription = d;
          }),
          setRemoteDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
            if (failFirstOffer) {
              failFirstOffer = false;
              throw new Error("Transient SDP state mismatch");
            }
            pc.remoteDescription = d;
          }),
          createAnswer: vi.fn(async () => ({ type: "answer" as const, sdp: "v=0-a" })),
          addIceCandidate: vi.fn(async () => {}),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        };
        return pc as unknown as RTCPeerConnection;
      });

      let pollCount = 0;
      const fakeSignaling = {
        joinRoom: vi.fn(async () => ({
          ok: true as const,
          room_id: "abc-1234-xyz",
          title: "Deferred SDP Room",
          peer_id: "peer-z",
          token: "tok-z",
          role: "host" as const,
          mode: "p2p" as const,
          locked: false,
          peers: [
            { peer_id: "peer-z", display_name: "Alice", role: "host" as const },
            { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
          ],
          ice_servers: [
            { urls: ["turn:turn.corp.local:3478?transport=udp"], username: "u", credential: "c" },
          ],
          ice_transport_policy: "relay" as const,
          policy_revision: "db-v1-relay",
          turn_expires_at: null,
          sfu: { enabled: false },
          poll_interval_ms: 250,
          heartbeat_interval_ms: 5000,
          server_time: nowSec,
        })),
        pollSignals: vi.fn(async (p: { ackId: number }) => {
          pollCount += 1;
          seenAckIds.push(p.ackId);
          return {
            ok: true as const,
            signals:
              pollCount === 1
                ? [
                    {
                      id: 25,
                      from_peer_id: "peer-b",
                      type: "offer" as const,
                      payload: { sdp: "v=0-bad-offer-25", type: "offer", generation: 0, protocol_version: 2 },
                      created_at: nowSec,
                    },
                  ]
                : [],
            last_id: 25,
            peers: [
              { peer_id: "peer-z", display_name: "Alice", role: "host" as const },
              { peer_id: "peer-b", display_name: "Bob", role: "participant" as const },
            ],
            locked: false,
            policy_revision: "db-v1-relay",
            server_time: nowSec,
          };
        }),
        sendSignal: vi.fn(async () => ({ ok: true as const, signal_id: 26, server_time: nowSec })),
        leaveRoom: vi.fn(async () => {}),
      } as unknown as SignalingClient;

      const client = new MeetClient({
        apiBaseUrl: "http://localhost/api",
        signalingClient: fakeSignaling,
        pcFactory: fakePcFactory,
      });

      await client.join({ roomId: "abc-1234-xyz", displayName: "Alice" });
      // Poll #1 delivers offer #25 -> SDP fails -> "deferred" -> recovery timer armed (1500ms), ACK MUST stay 0!
      await vi.advanceTimersByTimeAsync(600);
      expect(seenAckIds.every((id) => id === 0)).toBe(true);

      // Recovery timer fires at 1500ms -> gen=1 PC built with relay intact, ACK STILL 0 before DC opens!
      await vi.advanceTimersByTimeAsync(1_200);
      expect(controlDcs.length).toBe(2);
      expect(capturedPolicies).toEqual(["relay", "relay"]);
      expect(seenAckIds.every((id) => id === 0)).toBe(true);

      // Gen=1 DC opens -> barrier clears cleanly and next poll ACKs 25!
      controlDcs[1].readyState = "open";
      controlDcs[1].onopen?.();
      await vi.advanceTimersByTimeAsync(350);
      expect(seenAckIds[seenAckIds.length - 1]).toBe(25);

      await client.leave();
    } finally {
      vi.useRealTimers();
    }
  });
  it("P2-01 (v0.4.12->v0.5.0): future-generation ICE overflow returns 'deferred' and arms recovery timer instead of silently ACKing dropped candidates", async () => {
    vi.useFakeTimers();
    try {
      const fakePcFactory = vi.fn(() => ({
        signalingState: "stable",
        connectionState: "new",
        iceConnectionState: "new",
        remoteDescription: null,
        localDescription: null,
        createDataChannel: vi.fn(() => ({
          readyState: "connecting",
          bufferedAmount: 0,
          close: vi.fn(),
          send: vi.fn(),
        })),
        close: vi.fn(),
        getStats: vi.fn(async () => new Map()),
      }) as unknown as RTCPeerConnection);

      const link = new PeerLink({
        remotePeerId: "peer-ice-cap",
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
          getLocalStreams: () => new Map(),
        },
      });

      let lastResult = "handled";
      for (let i = 1; i <= 33; i += 1) {
        lastResult = await link.handleSignal({
          id: i,
          from_peer_id: "peer-ice-cap",
          type: "ice",
          payload: {
            candidate: { candidate: `candidate:${i} 1 udp 1 192.0.2.1 ${40000 + i} typ host`, sdpMid: "0", sdpMLineIndex: 0 },
            generation: 2,
          },
          created_at: 1000,
        });
      }

      expect(lastResult).toBe("deferred");
      expect(link.getIceBufferStats().totalCandidateCount).toBe(32);
      expect(link.isRecovering).toBe(true);
      link.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-02 (v0.4.12->v0.5.0): repeated remote-initiated pcFactory failures count toward MAX_RECOVERY_ATTEMPTS (5) and transition to unrecoverable without resetting backoff", async () => {
    vi.useFakeTimers();
    try {
      let failFactory = false;
      let exhaustedCount = 0;
      const fakePcFactory = vi.fn(() => {
        if (failFactory) {
          throw new Error("Persistent remote pcFactory failure");
        }
        return {
          signalingState: "stable",
          connectionState: "connected",
          iceConnectionState: "connected",
          remoteDescription: null,
          localDescription: null,
          createDataChannel: vi.fn(() => ({
            readyState: "open",
            bufferedAmount: 0,
            close: vi.fn(),
            send: vi.fn(),
          })),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        } as unknown as RTCPeerConnection;
      });

      const link = new PeerLink({
        remotePeerId: "peer-remote-fail",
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
          onRecoveryExhausted: () => {
            exhaustedCount += 1;
          },
          onTelemetryChange: vi.fn(),
          getLocalStreams: () => new Map(),
        },
      });

      failFactory = true;
      const outcomes: string[] = [];
      for (let i = 1; i <= 7; i += 1) {
        outcomes.push(
          await link.handleSignal({
            id: i,
            from_peer_id: "peer-remote-fail",
            type: "offer",
            payload: { sdp: `v=0-fail-${i}`, type: "offer", generation: i, protocol_version: 2 },
            created_at: 1000 + i,
          })
        );
      }

      expect(outcomes.slice(0, 4)).toEqual(["retry_required", "retry_required", "retry_required", "retry_required"]);
      expect(outcomes[4]).toBe("unrecoverable");
      expect(outcomes[5]).toBe("unrecoverable");
      expect(outcomes[6]).toBe("unrecoverable");
      expect(link.isUnrecoverable).toBe(true);
      expect(exhaustedCount).toBe(1);
      expect(fakePcFactory).toHaveBeenCalledTimes(6);
      link.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("P2-03 (v0.4.12->v0.5.0): ICE/PC connected events do NOT cancel pending SDP recoveryTimer while DataChannel is not open", async () => {
    vi.useFakeTimers();
    try {
      const recoveryStartedGens: number[] = [];
      const createdPcs: Array<{
        iceConnectionState: string;
        connectionState: string;
        oniceconnectionstatechange?: () => void;
        onconnectionstatechange?: () => void;
      }> = [];
      let failSdpOnce = true;

      const fakePcFactory = vi.fn(() => {
        const pc = {
          signalingState: "stable",
          connectionState: "connecting",
          iceConnectionState: "checking",
          remoteDescription: null as RTCSessionDescriptionInit | null,
          localDescription: null as RTCSessionDescriptionInit | null,
          oniceconnectionstatechange: undefined as (() => void) | undefined,
          onconnectionstatechange: undefined as (() => void) | undefined,
          createDataChannel: vi.fn(() => ({
            readyState: "connecting",
            bufferedAmount: 0,
            close: vi.fn(),
            send: vi.fn(),
          })),
          createOffer: vi.fn(async () => ({ type: "offer" as const, sdp: "v=0-rec" })),
          setLocalDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
            pc.localDescription = d;
          }),
          setRemoteDescription: vi.fn(async (d: RTCSessionDescriptionInit) => {
            if (failSdpOnce) {
              failSdpOnce = false;
              throw new Error("SDP error before DC open");
            }
            pc.remoteDescription = d;
          }),
          close: vi.fn(),
          getStats: vi.fn(async () => new Map()),
        };
        createdPcs.push(pc);
        return pc as unknown as RTCPeerConnection;
      });

      const link = new PeerLink({
        remotePeerId: "peer-dc-guard",
        role: "polite",
        iceServers: [],
        pcFactory: fakePcFactory,
        callbacks: {
          sendSignal: vi.fn(async () => {}),
          onRemoteStream: vi.fn(),
          onRemoteTrackEnded: vi.fn(),
          onDataChannelState: vi.fn(),
          onDataChannelMessage: vi.fn(),
          onRecoveryStarted: (_peerId, gen) => recoveryStartedGens.push(gen),
          onTelemetryChange: vi.fn(),
          getLocalStreams: () => new Map(),
        },
      });

      const res = await link.handleSignal({
        id: 1,
        from_peer_id: "peer-dc-guard",
        type: "offer",
        payload: { sdp: "v=0-bad", type: "offer", generation: 0, protocol_version: 2 },
        created_at: 1000,
      });
      expect(res).toBe("deferred");

      createdPcs[0].iceConnectionState = "connected";
      createdPcs[0].oniceconnectionstatechange?.();
      createdPcs[0].connectionState = "connected";
      createdPcs[0].onconnectionstatechange?.();

      // Polite recovery timer is 1500ms + 600ms jitter = 2100ms
      await vi.advanceTimersByTimeAsync(2_200);
      expect(recoveryStartedGens).toEqual([1]);
      expect(link.currentGeneration).toBe(1);
      link.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it("v0.9.7: inspectCandidateRoute resolves W3C transport.selectedCandidatePairId, and PeerLink retries route telemetry when getStats lags behind dc.onopen after recovery", async () => {
    vi.useFakeTimers();
    try {
      // 1. W3C standard transport.selectedCandidatePairId works even when candidate-pair omits `selected` & `nominated`
      const w3cStats = new Map<string, Record<string, unknown>>([
        ["T01", { id: "T01", type: "transport", selectedCandidatePairId: "CP01" }],
        ["CP01", { id: "CP01", type: "candidate-pair", localCandidateId: "LC01", remoteCandidateId: "RC01", state: "in-progress", currentRoundTripTime: 0.018 }],
        ["LC01", { id: "LC01", type: "local-candidate", candidateType: "relay" }],
        ["RC01", { id: "RC01", type: "remote-candidate", candidateType: "relay" }],
      ]);
      const directRoute = await inspectCandidateRoute({
        getStats: async () => w3cStats,
      } as unknown as RTCPeerConnection);
      expect(directRoute).toEqual({ routeClass: "turn-relay", rttMs: 18 });

      // 2. PeerLink retries telemetry probe when initial getStats() at dc.onopen returns empty, then settles on turn-relay!
      let statsCall = 0;
      const telemetryEvents: Array<{ routeClass: string; rttMs: number | null }> = [];
      const createdDcs: Array<{ readyState: string; onopen: (() => void) | null }> = [];
      const createdPcs: Array<{ connectionState: string; iceConnectionState: string; onconnectionstatechange: (() => void) | null }> = [];

      const link = new PeerLink({
        remotePeerId: "peer-route-retry",
        role: "polite",
        iceServers: [{ urls: "turn:127.0.0.1:3478", username: "u", credential: "p" }],
        iceTransportPolicy: "relay",
        pcFactory: () => {
          const dc = {
            label: "control",
            readyState: "connecting",
            onopen: null as (() => void) | null,
            onclose: null as (() => void) | null,
            onmessage: null as ((ev: MessageEvent) => void) | null,
            send: vi.fn(),
            close: vi.fn(),
          };
          const pc = {
            connectionState: "connecting",
            iceConnectionState: "checking",
            signalingState: "stable",
            localDescription: null,
            remoteDescription: null,
            onicecandidate: null,
            ontrack: null,
            onnegotiationneeded: null,
            oniceconnectionstatechange: null,
            onconnectionstatechange: null as (() => void) | null,
            ondatachannel: null,
            createOffer: vi.fn(async () => ({ type: "offer", sdp: "v=0" })),
            setLocalDescription: vi.fn(async () => {}),
            createDataChannel: vi.fn((label: string) => {
              if (label === "control") {
                createdDcs.push(dc);
                return dc;
              }
              return { label, readyState: "connecting", onopen: null, onclose: null, onmessage: null, send: vi.fn(), close: vi.fn() };
            }),
            addTrack: vi.fn(),
            getSenders: vi.fn(() => []),
            getStats: vi.fn(async () => {
              statsCall += 1;
              return statsCall === 1 ? new Map() : w3cStats;
            }),
            close: vi.fn(),
          };
          createdPcs.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
        callbacks: {
          sendSignal: vi.fn(async () => {}),
          onRemoteStream: vi.fn(),
          onRemoteTrackEnded: vi.fn(),
          onDataChannelState: vi.fn(),
          onDataChannelMessage: vi.fn(),
          onRecoveryStarted: vi.fn(),
          onTelemetryChange: (tm) => {
            telemetryEvents.push({ routeClass: tm.routeClass, rttMs: tm.currentRoundTripTimeMs });
          },
          getLocalStreams: () => new Map(),
        },
      });

      expect(createdPcs.length).toBe(1);
      expect(createdDcs.length).toBe(1);
      createdPcs[0].connectionState = "connected";
      createdPcs[0].iceConnectionState = "connected";
      createdDcs[0].readyState = "open";
      createdDcs[0].onopen?.();

      // Flush initial promise -> unknown, then advance 300ms for the bounded follow-up probe -> turn-relay!
      await vi.advanceTimersByTimeAsync(300);
      expect(statsCall).toBeGreaterThanOrEqual(2);
      expect(telemetryEvents.at(-1)).toEqual({ routeClass: "turn-relay", rttMs: 18 });

      // Once resolved, no extra probes keep firing
      const callsAfterResolved = statsCall;
      await vi.advanceTimersByTimeAsync(5_000);
      expect(statsCall).toBe(callsAfterResolved);
      link.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
  it("v0.9.11 [R910-01]: inspectCandidateRoute returns unknown for unselected zero-byte succeeded candidate-pair so PeerLink continues bounded retry until selected TURN pair arrives", async () => {
    vi.useFakeTimers();
    try {
      const zeroByteHostStats = new Map<string, Record<string, unknown>>([
        ["HP01", { id: "HP01", type: "candidate-pair", localCandidateId: "HL01", remoteCandidateId: "HR01", state: "succeeded", nominated: false, bytesSent: 0, bytesReceived: 0 }],
        ["HL01", { id: "HL01", type: "local-candidate", candidateType: "host" }],
        ["HR01", { id: "HR01", type: "remote-candidate", candidateType: "host" }],
      ]);
      const selectedTurnStats = new Map<string, Record<string, unknown>>([
        ["T01", { id: "T01", type: "transport", selectedCandidatePairId: "RP01" }],
        ["RP01", { id: "RP01", type: "candidate-pair", localCandidateId: "RL01", remoteCandidateId: "RR01", state: "succeeded", bytesSent: 64, bytesReceived: 64, currentRoundTripTime: 0.022 }],
        ["RL01", { id: "RL01", type: "local-candidate", candidateType: "relay" }],
        ["RR01", { id: "RR01", type: "remote-candidate", candidateType: "host" }],
      ]);

      expect(
        await inspectCandidateRoute({ getStats: async () => zeroByteHostStats } as unknown as RTCPeerConnection)
      ).toEqual({ routeClass: "unknown", rttMs: null });

      let calls = 0;
      const routes: string[] = [];
      const createdDcs: Array<{ readyState: string; onopen: (() => void) | null }> = [];
      const createdPcs: Array<{ connectionState: string; iceConnectionState: string }> = [];
      const link = new PeerLink({
        remotePeerId: "peer-r910-01",
        role: "polite",
        iceServers: [{ urls: "turn:127.0.0.1:3478", username: "u", credential: "p" }],
        iceTransportPolicy: "relay",
        pcFactory: () => {
          const dc = { label: "control", readyState: "connecting", onopen: null as (() => void) | null, onclose: null, onmessage: null, send: vi.fn(), close: vi.fn() };
          const pc = {
            connectionState: "connecting", iceConnectionState: "checking", signalingState: "stable",
            localDescription: null, remoteDescription: null, onicecandidate: null, ontrack: null,
            onnegotiationneeded: null, oniceconnectionstatechange: null, onconnectionstatechange: null,
            ondatachannel: null, createOffer: vi.fn(async () => ({ type: "offer", sdp: "v=0" })),
            setLocalDescription: vi.fn(async () => {}),
            createDataChannel: vi.fn((label: string) => {
              if (label === "control") { createdDcs.push(dc); return dc; }
              return { label, readyState: "connecting", onopen: null, onclose: null, onmessage: null, send: vi.fn(), close: vi.fn() };
            }),
            addTrack: vi.fn(), getSenders: vi.fn(() => []),
            getStats: vi.fn(async () => (++calls === 1 ? zeroByteHostStats : selectedTurnStats)),
            close: vi.fn(),
          };
          createdPcs.push(pc);
          return pc as unknown as RTCPeerConnection;
        },
        callbacks: {
          sendSignal: vi.fn(async () => {}), onRemoteStream: vi.fn(), onRemoteTrackEnded: vi.fn(),
          onDataChannelState: vi.fn(), onDataChannelMessage: vi.fn(), onRecoveryStarted: vi.fn(),
          onTelemetryChange: (tm) => routes.push(tm.routeClass), getLocalStreams: () => new Map(),
        },
      });
      createdPcs[0].connectionState = "connected";
      createdPcs[0].iceConnectionState = "connected";
      createdDcs[0].readyState = "open";
      createdDcs[0].onopen?.();
      await vi.advanceTimersByTimeAsync(300);
      expect(calls).toBe(2);
      expect(routes).toEqual(["unknown", "turn-relay"]);
      link.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
