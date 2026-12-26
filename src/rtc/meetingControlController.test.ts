import { describe, expect, it, vi } from "vitest";
import { ScreenShareController } from "../media/screenShareController";
import {
  createDefaultMeetingControlSnapshot,
  MeetingControlController,
} from "./meetingControlController";
import type { MeetingControlSnapshot, PeerSnapshot } from "./types";

function makeSnap(overrides: {
  rev?: number;
  role?: "host" | "cohost" | "participant";
  chatPerm?: "all" | "host_cohost" | "host_only" | "disabled";
  canChat?: boolean;
  canCam?: boolean;
  canShare?: boolean;
  canUnmute?: boolean;
  audioMod?: "normal" | "muted_by_host" | "unmute_requested";
  camReq?: boolean;
  status?: "active" | "ended";
  waiting?: Array<{ request_id: string; display_name: string }>;
}): MeetingControlSnapshot {
  const base = createDefaultMeetingControlSnapshot(overrides.role ?? "participant");
  return {
    ...base,
    self_role: overrides.role ?? "participant",
    policy: {
      ...base.policy,
      chat_permission: overrides.chatPerm ?? "all",
      meeting_status: overrides.status ?? "active",
      meeting_policy_revision: overrides.rev ?? 1,
    },
    self_permissions: {
      ...base.self_permissions,
      can_chat: overrides.canChat ?? true,
      can_camera: overrides.canCam ?? true,
      can_screen_share: overrides.canShare ?? true,
      can_self_unmute: overrides.canUnmute ?? true,
      audio_moderation_state: overrides.audioMod ?? "normal",
      camera_enable_requested: overrides.camReq ?? false,
    },
    waiting_count: overrides.waiting?.length ?? 0,
    waiting_requests: (overrides.waiting ?? []).map((w) => ({
      ...w,
      status: "waiting",
      created_at: 1000,
      expires_at: 2800,
    })),
  };
}

describe("MeetingControlController & ScreenShare Policy (v0.6.0)", () => {
  it("rejects stale meeting_policy_revision snapshots so older permissive policy never weakens newer restrictions", () => {
    const mc = new MeetingControlController();
    const applied5 = mc.applyServerSnapshot(makeSnap({ rev: 5, canChat: false, canCam: false }));
    expect(applied5).toBe(true);
    expect(mc.canSendChat).toBe(false);
    expect(mc.canUseCamera).toBe(false);

    const applied3 = mc.applyServerSnapshot(makeSnap({ rev: 3, canChat: true, canCam: true }));
    expect(applied3).toBe(false);
    expect(mc.currentRevision).toBe(5);
    expect(mc.canSendChat).toBe(false);
    expect(mc.canUseCamera).toBe(false);
  });

  it("enforces receiver-side chat verification across roles, per-peer overrides, disabled chat, unknown peers, and ended meetings", () => {
    const mc = new MeetingControlController();
    const peers: PeerSnapshot[] = [
      { peer_id: "p-host", display_name: "Host", role: "host", can_chat: true },
      { peer_id: "p-co", display_name: "Co", role: "cohost", can_chat: true },
      { peer_id: "p-part", display_name: "Part", role: "participant", can_chat: false },
    ];
    mc.applyServerSnapshot(makeSnap({ rev: 2, chatPerm: "host_cohost" }), peers);

    expect(mc.isRemotePeerAllowedToSendChat("p-host")).toBe(true);
    expect(mc.isRemotePeerAllowedToSendChat("p-co")).toBe(true);
    expect(mc.isRemotePeerAllowedToSendChat("p-part")).toBe(false);
    expect(mc.isRemotePeerAllowedToSendChat("p-unknown")).toBe(false);

    mc.applyServerSnapshot(makeSnap({ rev: 3, chatPerm: "disabled" }), peers);
    expect(mc.isRemotePeerAllowedToSendChat("p-host")).toBe(false);

    mc.applyServerSnapshot(makeSnap({ rev: 4, chatPerm: "all", status: "ended" }), peers);
    expect(mc.isRemotePeerAllowedToSendChat("p-host")).toBe(false);
  });

  it("fires enforcement & prompt callbacks ONLY on restrictive transitions and fresh host prompts", () => {
    const onForceMute = vi.fn();
    const onUnmutePrompt = vi.fn();
    const onCamRestricted = vi.fn();
    const onCamPrompt = vi.fn();
    const onShareRestricted = vi.fn();
    const mc = new MeetingControlController({
      onForceMuteAudio: onForceMute,
      onUnmuteRequestedByHost: onUnmutePrompt,
      onCameraRestricted: onCamRestricted,
      onCameraEnableRequestedByHost: onCamPrompt,
      onScreenShareRestricted: onShareRestricted,
    });

    mc.applyServerSnapshot(makeSnap({ rev: 1, audioMod: "muted_by_host", canCam: false, canShare: false }));
    expect(onForceMute).toHaveBeenCalledTimes(1);
    expect(onCamRestricted).toHaveBeenCalledTimes(1);
    expect(onShareRestricted).toHaveBeenCalledTimes(1);

    mc.applyServerSnapshot(makeSnap({ rev: 2, audioMod: "muted_by_host", canCam: false, canShare: false }));
    expect(onForceMute).toHaveBeenCalledTimes(1);

    mc.applyServerSnapshot(makeSnap({ rev: 3, audioMod: "unmute_requested", canCam: true, camReq: true }));
    expect(onUnmutePrompt).toHaveBeenCalledTimes(1);
    expect(onCamPrompt).toHaveBeenCalledTimes(1);
  });

  it("notifies host/cohost once per waiting request_id and hides waiting requests from regular participants", () => {
    const arrived: string[] = [];
    const hostMc = new MeetingControlController({
      onWaitingRequestArrived: (req) => arrived.push(req.request_id),
    });

    hostMc.applyServerSnapshot(
      makeSnap({ rev: 1, role: "cohost", waiting: [{ request_id: "wr_1", display_name: "Alice" }] })
    );
    hostMc.applyServerSnapshot(
      makeSnap({
        rev: 2,
        role: "cohost",
        waiting: [
          { request_id: "wr_1", display_name: "Alice" },
          { request_id: "wr_2", display_name: "Bob" },
        ],
      })
    );
    expect(arrived).toEqual(["wr_1", "wr_2"]);

    const partArrived: string[] = [];
    const partMc = new MeetingControlController({
      onWaitingRequestArrived: (req) => partArrived.push(req.request_id),
    });
    partMc.applyServerSnapshot(
      makeSnap({ rev: 1, role: "participant", waiting: [{ request_id: "wr_9", display_name: "Eve" }] })
    );
    expect(partArrived).toEqual([]);
  });

  it("ScreenShareController enforces policy before picker, stops active sharing on revocation, and discards late picker stream", async () => {
    let allowed = false;
    let resolvePicker!: () => void;
    const lateTrackStop = vi.fn();
    const lateHandleStop = vi.fn(async () => {});
    const lateShare = {
      id: "sh-late",
      isNative: false,
      stream: {
        id: "st-late",
        getTracks: () => [{ kind: "video", id: "sv-1", stop: lateTrackStop }],
        getVideoTracks: () => [{ kind: "video", id: "sv-1", stop: lateTrackStop }],
        getAudioTracks: () => [],
      } as unknown as MediaStream,
      stop: lateHandleStop,
    };

    const client = { attachLocalStream: vi.fn(), detachLocalStream: vi.fn() };
    const ctrl = new ScreenShareController(
      {},
      {
        canShareScreen: () => allowed,
        startShare: () =>
          new Promise((resolve) => {
            resolvePicker = () => resolve(lateShare);
          }),
      }
    );

    await expect(
      ctrl.start({ client, getClient: () => client, getCallEpoch: () => 1 })
    ).rejects.toThrow(/restricted/i);

    allowed = true;
    const startP = ctrl.start({ client, getClient: () => client, getCallEpoch: () => 1 });
    expect(ctrl.currentPhase).toBe("starting");

    allowed = false;
    ctrl.enforceScreenSharePolicy(false, client);
    resolvePicker();
    const res = await startP;
    expect(res.kind).toBe("ignored");
    expect(client.attachLocalStream).not.toHaveBeenCalled();
    expect(lateTrackStop).toHaveBeenCalledTimes(1);
    expect(lateHandleStop).toHaveBeenCalledTimes(1);
  });
});
