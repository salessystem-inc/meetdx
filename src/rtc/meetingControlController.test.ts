import { describe, expect, it, vi } from "vitest";
import { ScreenShareController } from "../media/screenShareController";
import {
  classifyWaitingRoomError,
  createDefaultMeetingControlSnapshot,
  MeetingControlController,
} from "./meetingControlController";
import { SignalingHttpError } from "./signalingClient";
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
  it("P2-01 (v0.6.4): stale or missing-revision response NEVER overwrites peerSnapshotsById or weakens chat/camera restrictions", () => {
    const mc = new MeetingControlController();
    const peersRev5: PeerSnapshot[] = [
      { peer_id: "p-host", display_name: "Host", role: "host", can_chat: true, can_camera: true },
      { peer_id: "p-guest", display_name: "Guest", role: "participant", can_chat: false, can_camera: false },
    ];
    expect(mc.applyServerSnapshot(makeSnap({ rev: 5, chatPerm: "host_only", canChat: false }), peersRev5)).toBe(true);
    expect(mc.isRemotePeerAllowedToSendChat("p-guest")).toBe(false);
    expect(mc.isRemotePeerAllowedCamera("p-guest")).toBe(false);

    // Late stale rev=4 response with permissive guest arrives -> MUST be rejected BEFORE mutating peerSnapshotsById!
    const peersRev4: PeerSnapshot[] = [
      { peer_id: "p-host", display_name: "Host", role: "host", can_chat: true, can_camera: true },
      { peer_id: "p-guest", display_name: "Guest", role: "participant", can_chat: true, can_camera: true },
    ];
    expect(mc.applyServerSnapshot(makeSnap({ rev: 4, chatPerm: "all", canChat: true }), peersRev4)).toBe(false);
    expect(mc.currentRevision).toBe(5);
    expect(mc.isRemotePeerAllowedToSendChat("p-guest")).toBe(false);
    expect(mc.isRemotePeerAllowedCamera("p-guest")).toBe(false);

    // Revision 0 / missing policy also rejected once revision 5 is active!
    expect(mc.applyServerSnapshot(makeSnap({ rev: 0, chatPerm: "all", canChat: true }), peersRev4)).toBe(false);
    expect(mc.applyServerSnapshot(undefined, peersRev4)).toBe(false);
    expect(mc.isRemotePeerAllowedToSendChat("p-guest")).toBe(false);
  });

  it("P2-02 (v0.6.4): audio_mute_epoch fires one-shot mute ONCE so self-unmuted participants are NEVER re-muted by repeated heartbeats, while newer epoch re-mutes cleanly", () => {
    const onForceMute = vi.fn();
    const mc = new MeetingControlController({ onForceMuteAudio: onForceMute });

    const snapEpoch1 = makeSnap({ rev: 2, audioMod: "muted_by_host", canUnmute: true });
    snapEpoch1.self_permissions.audio_mute_epoch = 1;
    mc.applyServerSnapshot(snapEpoch1);
    expect(onForceMute).toHaveBeenCalledTimes(1);

    // Subsequent heartbeats carrying the SAME audio_mute_epoch=1 MUST NOT fire onForceMute again!
    const snapEpoch1Again = makeSnap({ rev: 3, audioMod: "muted_by_host", canUnmute: true });
    snapEpoch1Again.self_permissions.audio_mute_epoch = 1;
    mc.applyServerSnapshot(snapEpoch1Again);
    expect(onForceMute).toHaveBeenCalledTimes(1);

    // New Mute All command bumps audio_mute_epoch to 2 -> fires onForceMute once more!
    const snapEpoch2 = makeSnap({ rev: 4, audioMod: "muted_by_host", canUnmute: true });
    snapEpoch2.self_permissions.audio_mute_epoch = 2;
    mc.applyServerSnapshot(snapEpoch2);
    expect(onForceMute).toHaveBeenCalledTimes(2);
  });

  it("P2-03 (v0.6.4): receiver-side media permission checks block restricted remote camera, screen share, and locked-muted audio", () => {
    const mc = new MeetingControlController();
    const peers: PeerSnapshot[] = [
      { peer_id: "p-host", display_name: "Host", role: "host", can_camera: true, can_screen_share: true, can_self_unmute: true, audio_moderation_state: "normal" },
      { peer_id: "p-part", display_name: "Part", role: "participant", can_camera: false, can_screen_share: false, can_self_unmute: false, audio_moderation_state: "muted_by_host" },
    ];
    mc.applyServerSnapshot(makeSnap({ rev: 2 }), peers);

    expect(mc.isRemotePeerAllowedCamera("p-host")).toBe(true);
    expect(mc.isRemotePeerAllowedScreenShare("p-host")).toBe(true);
    expect(mc.isRemotePeerAllowedAudio("p-host")).toBe(true);

    expect(mc.isRemotePeerAllowedCamera("p-part")).toBe(false);
    expect(mc.isRemotePeerAllowedScreenShare("p-part")).toBe(false);
    expect(mc.isRemotePeerAllowedAudio("p-part")).toBe(false);
    expect(mc.isRemotePeerAllowedCamera("p-unknown")).toBe(false);
  });

  it("P2-05 (v0.6.4): classifyWaitingRoomError terminates polling on unrecoverable API errors while allowing transient retries", () => {
    expect(classifyWaitingRoomError(new SignalingHttpError("ended", 410, "MEETING_ENDED"))).toBe("ended");
    expect(classifyWaitingRoomError(new SignalingHttpError("denied", 403, "ADMISSION_REJECTED"))).toBe("denied");
    expect(classifyWaitingRoomError(new SignalingHttpError("exp", 410, "ADMISSION_EXPIRED"))).toBe("expired");
    expect(classifyWaitingRoomError(new SignalingHttpError("locked", 403, "ROOM_LOCKED"))).toBe("locked");
    expect(classifyWaitingRoomError(new SignalingHttpError("full", 409, "ROOM_FULL"))).toBe("full");
    expect(classifyWaitingRoomError(new SignalingHttpError("upgrade", 426, "CLIENT_UPGRADE_REQUIRED"))).toBe("upgrade_required");
    expect(classifyWaitingRoomError(new SignalingHttpError("unauth", 401, "UNAUTHORIZED"))).toBe("unauthorized");
    expect(classifyWaitingRoomError(new Error("Transient network timeout"))).toBeNull();
  });
});
