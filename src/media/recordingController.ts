import {
  startPlatformRecording,
  type ActiveLocalRecording,
} from "./platformMedia";

export type RecordingPhase = "idle" | "starting" | "recording" | "stopping";

export interface RecordingControllerCallbacks {
  onPhaseChange?: (phase: RecordingPhase) => void;
}

export interface RecordingControllerDeps {
  startRecording?: (
    roomId: string,
    stream: MediaStream
  ) => Promise<ActiveLocalRecording>;
}

export type ToggleRecordingResult =
  | { kind: "started" }
  | { kind: "stopped"; location: string; totalBytes: number }
  | { kind: "ignored" };

/**
 * P2-03 (v0.2.20): Strict state machine (`idle -> starting -> recording -> stopping`)
 * preventing double-start on rapid clicks and guaranteeing late-resolving recording handles
 * are stopped cleanly when a user leaves or is kicked mid-start.
 */
export class RecordingController {
  private readonly callbacks: RecordingControllerCallbacks;
  private readonly startFn: (
    roomId: string,
    stream: MediaStream
  ) => Promise<ActiveLocalRecording>;

  private phase: RecordingPhase = "idle";
  private activeRec: ActiveLocalRecording | null = null;
  private recordingEpoch = 0;

  constructor(
    callbacks: RecordingControllerCallbacks = {},
    deps: RecordingControllerDeps = {}
  ) {
    this.callbacks = callbacks;
    this.startFn = deps.startRecording ?? startPlatformRecording;
  }

  public get currentPhase(): RecordingPhase {
    return this.phase;
  }

  public get isRecording(): boolean {
    return this.phase === "recording";
  }

  public get isBusy(): boolean {
    return this.phase === "starting" || this.phase === "stopping";
  }

  public async toggle(params: {
    roomId: string;
    targetStream: MediaStream | null;
    getCallEpoch: () => number;
  }): Promise<ToggleRecordingResult> {
    const phaseNow = this.getPhase();
    if (phaseNow === "starting" || phaseNow === "stopping") {
      // Ignore concurrent double-clicks while IPC/MediaRecorder transition is in flight
      return { kind: "ignored" };
    }

    if (phaseNow === "recording") {
      const rec = this.activeRec;
      this.activeRec = null;
      this.setPhase("stopping");
      if (!rec) {
        this.setPhase("idle");
        return { kind: "ignored" };
      }
      const myRecEpoch = this.recordingEpoch;
      try {
        const res = await rec.stop();
        return { kind: "stopped", location: res.location, totalBytes: res.totalBytes };
      } finally {
        if (this.getRecordingEpoch() === myRecEpoch) {
          this.setPhase("idle");
        }
      }
    }

    // phaseNow === "idle"
    if (!params.targetStream) {
      throw new Error("No active video or screen stream to record.");
    }

    const myCallEpoch = params.getCallEpoch();
    const myRecEpoch = ++this.recordingEpoch;
    this.setPhase("starting");

    try {
      const rec = await this.startFn(params.roomId || "room", params.targetStream);

      // If user left / was kicked / forceStopDetached ran while startRecording was pending -> stop immediately
      if (
        params.getCallEpoch() !== myCallEpoch ||
        this.getRecordingEpoch() !== myRecEpoch ||
        this.getPhase() !== "starting"
      ) {
        void rec.stop().catch(() => {});
        return { kind: "ignored" };
      }

      this.activeRec = rec;
      this.setPhase("recording");
      return { kind: "started" };
    } catch (err) {
      if (this.getRecordingEpoch() === myRecEpoch) {
        this.setPhase("idle");
      }
      throw err;
    }
  }

  /**
   * Synchronously detaches active recording and invalidates any in-flight `starting` promise
   * so call teardown is never blocked by a slow or stalled `MediaRecorder.stop()`.
   */
  public forceStopDetached(timeoutMs = 10_000): void {
    this.recordingEpoch += 1;
    const rec = this.activeRec;
    this.activeRec = null;
    this.setPhase("idle");

    if (rec) {
      const stopPromise = rec.stop().catch(() => {});
      void Promise.race([
        stopPromise,
        new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
      ]);
    }
  }

  private getPhase(): RecordingPhase {
    return this.phase;
  }

  private getRecordingEpoch(): number {
    return this.recordingEpoch;
  }

  private setPhase(next: RecordingPhase): void {
    if (this.phase !== next) {
      this.phase = next;
      this.callbacks.onPhaseChange?.(next);
    }
  }
}
