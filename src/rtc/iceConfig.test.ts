import { describe, expect, it, vi } from "vitest";
import { buildPhpConfigSnippet, filterIceServersForPolicy } from "./iceConfig";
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
});
