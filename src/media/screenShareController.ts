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
 * P2-05 (v0.2.22): Dedicated Screen Share State Machine (`idle -> starting -> sharing -> stopping`)
 * preventing double-start races, stopping late-resolving shares on call exit, and ensuring a stale
 * share's `ended` event NEVER detaches a newer active screen share.
 */
export class ScreenShareController {
  private readonly callbacks: ScreenShareControllerCallbacks;
  private readonly startFn: NonNullable<ScreenShareControllerDeps["startShare"]>;

  private phase: ScreenSharePhase = "idle";
  private activeShare: ActiveScreenShare | null = null;
  private shareEpoch = 0;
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
    this.setPhase("starting");

    try {
      const share = await this.startFn(params.options);

      if (
        params.getCallEpoch() !== myCallEpoch ||
        params.getClient() !== params.client ||
        this.getShareEpoch() !== myShareEpoch ||
        this.getPhase() !== "starting"
      ) {
        await stopShareTracksAndHandle(share);
        return { kind: "ignored" };
      }

      this.clearEndedListener();
      const videoTrack = share.stream.getVideoTracks()[0];
      if (videoTrack && typeof videoTrack.addEventListener === "function") {
        const onEnded = () => {
          void stopShareTracksAndHandle(share);
          // Only mutate state & detach WebRTC if THIS exact share handle & epoch are still active!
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
              params.client.detachLocalStream("screen");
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

      this.activeShare = share;
      this.setPhase("sharing");
      this.callbacks.onShareChange?.(share);
      params.client.attachLocalStream("screen", share.stream);
      return { kind: "started", share };
    } catch (err) {
      if (this.getShareEpoch() === myShareEpoch) {
        this.setPhase("idle");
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

    client?.detachLocalStream("screen");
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
