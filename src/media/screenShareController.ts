import {
  startPlatformScreenShare,
  type ActiveScreenShare,
} from "./platformMedia";

export type ScreenSharePhase = "idle" | "starting" | "sharing" | "stopping";

export interface ScreenShareClientAdapter {
  attachLocalStream: (tag: "screen", stream: MediaStream) => void;
  detachLocalStream: (tag: "screen") => void;
}

export interface ScreenShareControllerCallbacks {
  onPhaseChange?: (phase: ScreenSharePhase) => void;
  onShareChange?: (share: ActiveScreenShare | null) => void;
}

export interface ScreenShareControllerDeps {
  startShare?: (options?: {
    sourceId?: string;
    includeSystemAudio?: boolean;
    isolateWindowAudio?: boolean;
    targetFps?: number;
    maxWidth?: number;
    signal?: AbortSignal;
  }) => Promise<ActiveScreenShare>;
  canShareScreen?: () => boolean | { allowed: boolean; reason?: string };
}

export type ScreenShareActionResult =
  | { kind: "started"; share: ActiveScreenShare }
  | { kind: "stopped" }
  | { kind: "ignored" };

function stopShareTracksAndHandle(share: ActiveScreenShare): Promise<void> {
  for (const tr of share.stream.getTracks()) {
    try {
      tr.stop();
    } catch {
      // ignore
    }
  }
  return share.stop().catch(() => {});
}

/**
 * P1-01 (v0.2.29): Dedicated Screen Share State Machine (`idle -> starting -> sharing -> stopping`).
 * - Tracks `ended` listeners per share epoch (`endedCleanupsByEpoch`) so an old/stale start
 *   rejection (e.g. `NotAllowedError` from a previous meeting) NEVER removes a newer share's
 *   `ended` listener, NEVER detaches WebRTC, and NEVER mutates active controller state.
 * - Guarantees full atomic rollback on WebRTC attach failure for the CURRENT share epoch.
 */
export class ScreenShareController {
  private readonly callbacks: ScreenShareControllerCallbacks;
  private readonly startFn: NonNullable<ScreenShareControllerDeps["startShare"]>;
  private readonly canShareScreenFn?: ScreenShareControllerDeps["canShareScreen"];
  private policyAllowed = true;

  private phase: ScreenSharePhase = "idle";
  private activeShare: ActiveScreenShare | null = null;
  private activeShareEpoch: number | null = null;
  private shareEpoch = 0;
  private startAbort: AbortController | null = null;
  private endedCleanupsByEpoch = new Map<number, () => void>();

  constructor(
    callbacks: ScreenShareControllerCallbacks = {},
    deps: ScreenShareControllerDeps = {}
  ) {
    this.callbacks = callbacks;
    this.startFn = deps.startShare ?? startPlatformScreenShare;
    this.canShareScreenFn = deps.canShareScreen;
  }

  public get currentPhase(): ScreenSharePhase {
    return this.phase;
  }

  public get currentShare(): ActiveScreenShare | null {
    return this.activeShare;
  }

  public get isBusy(): boolean {
    return this.phase === "starting" || this.phase === "stopping";
  }

  private assertShareAllowed(): void {
    if (!this.policyAllowed) {
      throw new Error("Screen sharing is restricted by the host.");
    }
    if (this.canShareScreenFn) {
      const v = this.canShareScreenFn();
      const ok = typeof v === "boolean" ? v : v.allowed;
      if (!ok) {
        throw new Error(
          typeof v === "object" && v.reason
            ? v.reason
            : "Screen sharing is restricted by the host."
        );
      }
    }
  }

  public enforceScreenSharePolicy(
    allowed: boolean,
    client?: ScreenShareClientAdapter | null
  ): void {
    this.policyAllowed = allowed;
    if (!allowed) {
      const wasActive = this.phase === "starting" || this.phase === "sharing";
      if (wasActive) {
        this.forceStop();
        try {
          client?.detachLocalStream("screen");
        } catch {
          // ignore
        }
      }
    }
  }

  public async start(params: {
    options?: {
      sourceId?: string;
      includeSystemAudio?: boolean;
      isolateWindowAudio?: boolean;
      targetFps?: number;
      maxWidth?: number;
    };
    client: ScreenShareClientAdapter;
    getClient: () => ScreenShareClientAdapter | null;
    getCallEpoch: () => number;
  }): Promise<ScreenShareActionResult> {
    if (this.getPhase() !== "idle") {
      return { kind: "ignored" };
    }
    this.assertShareAllowed();

    const myCallEpoch = params.getCallEpoch();
    const myShareEpoch = ++this.shareEpoch;
    this.startAbort?.abort();
    const myStartAbort = new AbortController();
    this.startAbort = myStartAbort;
    this.setPhase("starting");

    let acquiredShare: ActiveScreenShare | null = null;
    let attachedToClient = false;
    let notifiedShare = false;

    try {
      const share = await this.startFn({
        ...params.options,
        signal: myStartAbort.signal,
      });
      acquiredShare = share;

      let allowedAfterPicker = this.policyAllowed;
      if (allowedAfterPicker && this.canShareScreenFn) {
        const v = this.canShareScreenFn();
        allowedAfterPicker = typeof v === "boolean" ? v : v.allowed;
      }
      if (
        !allowedAfterPicker ||
        params.getCallEpoch() !== myCallEpoch ||
        params.getClient() !== params.client ||
        this.getShareEpoch() !== myShareEpoch ||
        this.getPhase() !== "starting"
      ) {
        if (this.startAbort === myStartAbort) {
          this.startAbort = null;
        }
        await stopShareTracksAndHandle(share);
        return { kind: "ignored" };
      }

      // Attach to WebRTC peers FIRST; if any peer throws, rollback cleanly in catch()!
      attachedToClient = true;
      params.client.attachLocalStream("screen", share.stream);

      this.clearEndedListenerForEpoch(myShareEpoch);
      const videoTrack = share.stream.getVideoTracks()[0];
      if (videoTrack && typeof videoTrack.addEventListener === "function") {
        const onEnded = () => {
          void stopShareTracksAndHandle(share);
          if (
            this.activeShare === share &&
            this.activeShareEpoch === myShareEpoch &&
            this.getShareEpoch() === myShareEpoch
          ) {
            this.clearEndedListenerForEpoch(myShareEpoch);
            this.activeShare = null;
            this.activeShareEpoch = null;
            this.setPhase("idle");
            this.callbacks.onShareChange?.(null);
            if (
              params.getCallEpoch() === myCallEpoch &&
              params.getClient() === params.client
            ) {
              try {
                params.client.detachLocalStream("screen");
              } catch {
                // ignore
              }
            }
          }
        };
        videoTrack.addEventListener("ended", onEnded, { once: true });
        this.endedCleanupsByEpoch.set(myShareEpoch, () => {
          if (typeof videoTrack.removeEventListener === "function") {
            videoTrack.removeEventListener("ended", onEnded);
          }
        });
      }

      if (this.startAbort === myStartAbort) {
        this.startAbort = null;
      }
      this.activeShare = share;
      this.activeShareEpoch = myShareEpoch;
      this.setPhase("sharing");
      notifiedShare = true;
      this.callbacks.onShareChange?.(share);
      return { kind: "started", share };
    } catch (err) {
      if (this.startAbort === myStartAbort) {
        this.startAbort = null;
      }

      // Clean up ONLY the listener belonging to THIS exact epoch (never touching a newer share!)
      this.clearEndedListenerForEpoch(myShareEpoch);

      const isCurrentEpoch = this.getShareEpoch() === myShareEpoch;
      if (!isCurrentEpoch) {
        // P1-01 (v0.2.29): Stale operation failed (NotAllowedError, AbortError, etc.).
        // Stop ONLY any handle acquired by THIS stale call; NEVER touch current activeShare/listeners/WebRTC!
        if (acquiredShare && this.activeShare !== acquiredShare) {
          await stopShareTracksAndHandle(acquiredShare);
        }
        return { kind: "ignored" };
      }

      // Current epoch rollback (e.g. attachLocalStream failed):
      // Clear OUR handle/client state synchronously BEFORE awaiting async native capture stop.
      if (acquiredShare) {
        if (this.activeShare === acquiredShare) {
          this.activeShare = null;
          this.activeShareEpoch = null;
        }
        if (attachedToClient && params.getCallEpoch() === myCallEpoch && params.getClient() === params.client) {
          try {
            params.client.detachLocalStream("screen");
          } catch {
            // ignore detach error during rollback
          }
        }
        await stopShareTracksAndHandle(acquiredShare);
      }

      // P1-01 (v0.2.30): ALWAYS re-verify shareEpoch & callEpoch AFTER async stop completes!
      // If the user left Meeting A, joined Meeting B, and started a new share while stop() awaited,
      // NEVER touch the new share's activeShare, activeShareEpoch, or phase!
      if (
        this.getShareEpoch() !== myShareEpoch ||
        params.getCallEpoch() !== myCallEpoch
      ) {
        return { kind: "ignored" };
      }

      this.activeShare = null;
      this.activeShareEpoch = null;
      this.setPhase("idle");
      if (notifiedShare) {
        this.callbacks.onShareChange?.(null);
      }
      throw err;
    }
  }

  public async stop(
    client: ScreenShareClientAdapter | null
  ): Promise<ScreenShareActionResult> {
    if (this.getPhase() !== "sharing") {
      return { kind: "ignored" };
    }
    const share = this.activeShare;
    const prevEpoch = this.activeShareEpoch;
    const myShareEpoch = ++this.shareEpoch;
    if (prevEpoch !== null) {
      this.clearEndedListenerForEpoch(prevEpoch);
    }
    this.activeShare = null;
    this.activeShareEpoch = null;
    this.setPhase("stopping");
    this.callbacks.onShareChange?.(null);

    try {
      client?.detachLocalStream("screen");
    } catch {
      // ignore detach failure so track stop is guaranteed
    }

    try {
      if (share) {
        await stopShareTracksAndHandle(share);
      }
      return { kind: "stopped" };
    } finally {
      if (this.getShareEpoch() === myShareEpoch) {
        this.setPhase("idle");
      }
    }
  }

  public forceStop(): void {
    this.shareEpoch += 1;
    this.startAbort?.abort();
    this.startAbort = null;
    this.clearAllEndedListeners();
    const share = this.activeShare;
    this.activeShare = null;
    this.activeShareEpoch = null;
    this.setPhase("idle");
    this.callbacks.onShareChange?.(null);
    if (share) {
      void stopShareTracksAndHandle(share);
    }
  }

  private clearEndedListenerForEpoch(epoch: number): void {
    const fn = this.endedCleanupsByEpoch.get(epoch);
    if (!fn) return;
    this.endedCleanupsByEpoch.delete(epoch);
    try {
      fn();
    } catch {
      // ignore
    }
  }

  private clearAllEndedListeners(): void {
    for (const epoch of Array.from(this.endedCleanupsByEpoch.keys())) {
      this.clearEndedListenerForEpoch(epoch);
    }
  }

  private getPhase(): ScreenSharePhase {
    return this.phase;
  }

  private getShareEpoch(): number {
    return this.shareEpoch;
  }

  private setPhase(next: ScreenSharePhase): void {
    if (this.phase !== next) {
      this.phase = next;
      this.callbacks.onPhaseChange?.(next);
    }
  }
}
