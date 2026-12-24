import { describe, expect, it, vi } from "vitest";
import {
  NetworkPolicySyncController,
  type NetworkPolicySyncState,
} from "./networkPolicySync";
import { SignalingHttpError } from "./signalingClient";
import type { NetworkPolicyPublic } from "./types";

function makePolicy(mode: "standard" | "private" | "closed", rev: string): NetworkPolicyPublic {
  return {
    ok: true,
    mode,
    policy_revision: rev,
    ice_transport_policy: mode === "closed" ? "relay" : "all",
    force_turn_relay: mode === "closed",
    external_stun_used: mode === "standard",
    external_stun_urls: mode === "standard" ? ["stun:stun.l.google.com:19302"] : [],
    stun_urls: [],
    turn_enabled: mode === "closed",
    turn_urls: mode === "closed" ? ["turn:turn.corp.local:3478?transport=udp"] : [],
    turn_ttl_sec: 600,
    turn_secret_configured: mode === "closed",
    source: "database",
    ui_editable: true,
    admin_configured: true,
    admin_managed_by_config: false,
    summary: {
      signaling: "self_hosted",
      stun: mode === "standard" ? "google" : "disabled",
      media: mode === "closed" ? "turn_relay_forced" : "p2p_direct",
    },
  };
}

describe("NetworkPolicySyncController (P2-03 v0.4.3 get/save/server-change race prevention)", () => {
  it("aborts and discards a stale refresh() that resolves AFTER save() succeeds", async () => {
    let resolveStaleGet!: (p: NetworkPolicyPublic) => void;
    let getCallCount = 0;
    const states: NetworkPolicySyncState[] = [];

    const ctrl = new NetworkPolicySyncController({
      onStateChange: (s) => states.push(s),
      createClient: () => ({
        getNetworkConfig: vi.fn(() => {
          getCallCount += 1;
          if (getCallCount === 1) {
            return new Promise<NetworkPolicyPublic>((resolve) => {
              resolveStaleGet = resolve;
            });
          }
          return Promise.resolve(makePolicy("closed", "db-v2-closed"));
        }),
        saveNetworkConfig: vi.fn(async () => makePolicy("closed", "db-v2-closed")),
      }),
    });

    // 1. Start slow refresh (would return old "standard" mode)
    const staleRefreshPromise = ctrl.refresh("https://meet.corp.local/api");

    // 2. While refresh is in flight, admin saves "closed" mode!
    const saved = await ctrl.save("https://meet.corp.local/api", {
      mode: "closed",
      force_turn_relay: true,
      turn_enabled: true,
      turn_urls: ["turn:turn.corp.local:3478?transport=udp"],
      admin_secret: "AdminPass123!",
    });
    expect(saved.mode).toBe("closed");
    expect(ctrl.snapshot.policy?.mode).toBe("closed");

    // 3. Now stale refresh resolves late with old "standard" mode -> MUST BE IGNORED!
    resolveStaleGet(makePolicy("standard", "cfg-old"));
    await staleRefreshPromise;

    expect(ctrl.snapshot.policy?.mode).toBe("closed");
    expect(ctrl.snapshot.policy?.policy_revision).toBe("db-v2-closed");
    expect(states[states.length - 1].policy?.mode).toBe("closed");
  });

  it("discards late responses from an old API server URL when setApiBaseUrl switches servers", async () => {
    let resolveServerA!: (p: NetworkPolicyPublic) => void;

    const ctrl = new NetworkPolicySyncController({
      onStateChange: () => {},
      createClient: (url) => ({
        getNetworkConfig: vi.fn(() => {
          if (url.includes("server-a")) {
            return new Promise<NetworkPolicyPublic>((resolve) => {
              resolveServerA = resolve;
            });
          }
          return Promise.resolve(makePolicy("private", "db-v1-server-b"));
        }),
        saveNetworkConfig: vi.fn(async () => makePolicy("private", "db-v1-server-b")),
      }),
    });

    const reqA = ctrl.refresh("https://server-a.local/api");
    ctrl.setApiBaseUrl("https://server-b.local/api");
    await ctrl.refresh("https://server-b.local/api");
    expect(ctrl.snapshot.policy?.mode).toBe("private");

    // Late response from Server A MUST NOT overwrite Server B's policy!
    resolveServerA(makePolicy("standard", "cfg-server-a"));
    await reqA;
    expect(ctrl.snapshot.policy?.mode).toBe("private");
    expect(ctrl.snapshot.policy?.policy_revision).toBe("db-v1-server-b");
  });

  it("surfaces 503 NETWORK_POLICY_CORRUPT fail-closed state without displaying standard mode", async () => {
    const ctrl = new NetworkPolicySyncController({
      onStateChange: () => {},
      createClient: () => ({
        getNetworkConfig: vi.fn(async () => {
          throw new SignalingHttpError(
            "Stored network routing policy is corrupted.",
            503,
            "NETWORK_POLICY_CORRUPT",
            {
              ui_editable: true,
              admin_configured: true,
              admin_managed_by_config: false,
              admin_setup_available: false,
            }
          );
        }),
        saveNetworkConfig: vi.fn(async () => makePolicy("closed", "db-v3-recovered")),
      }),
    });

    const out = await ctrl.refresh("https://meet.corp.local/api");
    expect(out).toBeNull();
    expect(ctrl.snapshot.policy).toBeNull();
    expect(ctrl.snapshot.corruptInfo?.error).toBe("NETWORK_POLICY_CORRUPT");
    expect(ctrl.snapshot.corruptInfo?.admin_configured).toBe(true);
    expect(ctrl.snapshot.corruptInfo?.ui_editable).toBe(true);
  });
  it("P2-05 (v0.4.5): post-save 503 NETWORK_POLICY_CORRUPT clears policy, surfaces corruptInfo, and rejects save()", async () => {
    const ctrl = new NetworkPolicySyncController({
      onStateChange: () => {},
      createClient: () => ({
        saveNetworkConfig: vi.fn(async () => makePolicy("closed", "db-v4-saved")),
        getNetworkConfig: vi.fn(async () => {
          throw new SignalingHttpError(
            "Stored network routing policy is corrupted.",
            503,
            "NETWORK_POLICY_CORRUPT",
            {
              ui_editable: true,
              admin_configured: true,
              admin_managed_by_config: false,
              admin_setup_available: false,
            }
          );
        }),
      }),
    });

    await expect(
      ctrl.save("https://meet.corp.local/api", {
        mode: "closed",
        force_turn_relay: true,
        turn_enabled: true,
        turn_urls: ["turn:turn.corp.local:3478?transport=udp"],
        admin_secret: "AdminPass123!",
      })
    ).rejects.toThrow("corrupted");

    expect(ctrl.snapshot.policy).toBeNull();
    expect(ctrl.snapshot.verificationStatus).toBe("corrupt");
    expect(ctrl.snapshot.corruptInfo?.error).toBe("NETWORK_POLICY_CORRUPT");
    expect(ctrl.snapshot.error).toContain("corrupted");
  });

  it("P2-05 (v0.4.5): post-save transient network error marks verificationStatus='unverified' instead of 'verified'", async () => {
    const ctrl = new NetworkPolicySyncController({
      onStateChange: () => {},
      createClient: () => ({
        saveNetworkConfig: vi.fn(async () => makePolicy("private", "db-v5-saved")),
        getNetworkConfig: vi.fn(async () => {
          throw new Error("Temporary timeout during post-save check");
        }),
      }),
    });

    const out = await ctrl.save("https://meet.corp.local/api", {
      mode: "private",
      stun_urls: ["stun:turn.corp.local:3478"],
      turn_enabled: false,
      turn_urls: [],
      admin_secret: "AdminPass123!",
    });

    expect(out.mode).toBe("private");
    expect(ctrl.snapshot.policy?.mode).toBe("private");
    expect(ctrl.snapshot.corruptInfo).toBeNull();
    expect(ctrl.snapshot.verificationStatus).toBe("unverified");
    expect(ctrl.snapshot.error).toContain("Temporary timeout");
  });
});
