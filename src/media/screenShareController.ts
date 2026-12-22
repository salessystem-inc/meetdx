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
 * P1-02 & P2-05 (v0.2.24): Dedicated Screen Share State Machine (`idle -> starting -> sharing -> stopping`).
 * Guarantees full atomic rollback on WebRTC attach failure (stops all tracks, detaches any partially
 * attached peers, stops native capture, clears listeners & activeShare) and guarantees tracks always
 * stop during `stop()` even if WebRTC detach throws.
 */
export class ScreenShareController {
  private readonly callbacks: ScreenShareControllerCallbacks;
  private readonly startFn: NonNullable<ScreenShareControllerDeps["startShare"]>;

  private phase: ScreenSharePhase = "idle";
  private activeShare: ActiveScreenShare | null = null;
  private shareEpoch = 0;
  private startAbort: AbortController | null = null;
  private endedListenerCleanup: (() => void) | null = null;

  constructor(
    callbacks: ScreenShareControllerCallbacks = {},
    deps: ScreenShareControllerDeps = {}
  ) {
    this.callbacks = callbacks;
    this.startFn = deps.startShare ?? startPlatformScreenShare;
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

    const myCallEpoch = params.getCallEpoch();
    const myShareEpoch = ++this.shareEpoch;
    this.startAbort?.abort();
    const myStartAbort = new AbortController();
    this.startAbort = myStartAbort;
    this.setPhase("starting");

    let acquiredShare: ActiveScreenShare | null = null;
    let notifiedShare = false;

    try {
      const share = await this.startFn({
        ...params.options,
        signal: myStartAbort.signal,
      });
      acquiredShare = share;

      if (
        params.getCallEpoch() !== myCallEpoch ||
        params.getClient() !== params.client ||
        this.getShareEpoch() !== myShareEpoch ||
        this.getPhase() !== "starting"
      ) {
        await stopShareTracksAndHandle(share);
        return { kind: "ignored" };
      }

      // Attach to WebRTC peers FIRST; if any peer throws, rollback cleanly in catch()!
      params.client.attachLocalStream("screen", share.stream);

      this.clearEndedListener();
      const videoTrack = share.stream.getVideoTracks()[0];
      if (videoTrack && typeof videoTrack.addEventListener === "function") {
        const onEnded = () => {
          void stopShareTracksAndHandle(share);
          if (
            this.activeShare === share &&
            this.getShareEpoch() === myShareEpoch
          ) {
            this.clearEndedListener();
            this.activeShare = null;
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
        this.endedListenerCleanup = () => {
          if (typeof videoTrack.removeEventListener === "function") {
            videoTrack.removeEventListener("ended", onEnded);
          }
        };
      }

      if (this.startAbort === myStartAbort) {
        this.startAbort = null;
      }
      this.activeShare = share;
      this.setPhase("sharing");
      notifiedShare = true;
      this.callbacks.onShareChange?.(share);
      return { kind: "started", share };
    } catch (err) {
      if (this.startAbort === myStartAbort) {
        this.startAbort = null;
      }
      if (
        this.getShareEpoch() !== myShareEpoch &&
        err instanceof DOMException &&
        err.name === "AbortError"
      ) {
        return { kind: "ignored" };
      }
      // P1-02: Full atomic rollback so a failed attach NEVER leaks tracks or leaves partial peer sharing
      this.clearEndedListener();
      if (acquiredShare) {
        if (this.activeShare === acquiredShare) {
          this.activeShare = null;
        }
        try {
          params.client.detachLocalStream("screen");
        } catch {
          // ignore detach error during rollback
        }
        await stopShareTracksAndHandle(acquiredShare);
      }
      if (this.getShareEpoch() === myShareEpoch) {
        this.activeShare = null;
        this.setPhase("idle");
      }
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
    const myShareEpoch = ++this.shareEpoch;
    this.clearEndedListener();
    this.activeShare = null;
    this.setPhase("stopping");
    this.callbacks.onShareChange?.(null);

    // P1-02: Even if WebRTC detach throws, ALWAYS stop tracks & native capture handle!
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
    this.clearEndedListener();
    const share = this.activeShare;
    this.activeShare = null;
    this.setPhase("idle");
    this.callbacks.onShareChange?.(null);
    if (share) {
      void stopShareTracksAndHandle(share);
    }
  }

  private clearEndedListener(): void {
    if (this.endedListenerCleanup) {
      try {
        this.endedListenerCleanup();
      } catch {
        // ignore
      }
      this.endedListenerCleanup = null;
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
