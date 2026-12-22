import {
  startPlatformRecording,
  type ActiveLocalRecording,
  type RecordingOutcomeKind,
  type RecordingStopOutput,
  type StartRecordingOptions,
} from "./platformMedia";

export type RecordingPhase = "idle" | "starting" | "recording" | "stopping";

export interface RecordingControllerCallbacks {
  onPhaseChange?: (phase: RecordingPhase) => void;
  onAutoStop?: (reason: string, result: RecordingStopOutput) => void;
  onError?: (err: Error) => void;
}

export interface RecordingControllerDeps {
  startRecording?: (
    roomId: string,
    stream: MediaStream,
    options?: StartRecordingOptions
  ) => Promise<ActiveLocalRecording>;
}

export type ToggleRecordingResult =
  | { kind: "started" }
  | { kind: "stopped"; outcome: RecordingOutcomeKind; location: string; totalBytes: number; partial?: boolean; error?: string }
  | { kind: "ignored" };

/**
 * Strict state machine (`idle -> starting -> recording -> stopping`)
 * preventing double-start on rapid clicks, forwarding auto-stop/error events from
 * `startPlatformRecording`, and guaranteeing late handles are stopped cleanly.
 */
export class RecordingController {
  private readonly callbacks: RecordingControllerCallbacks;
  private readonly startFn: (
    roomId: string,
    stream: MediaStream,
    options?: StartRecordingOptions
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
    options?: StartRecordingOptions;
  }): Promise<ToggleRecordingResult> {
    const phaseNow = this.getPhase();
    if (phaseNow === "starting" || phaseNow === "stopping") {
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
        const outcome: RecordingOutcomeKind =
          res.outcome ??
          (res.totalBytes <= 0 && !res.location
            ? "failed"
            : res.partial
              ? "partial"
              : "saved");
        return {
          kind: "stopped",
          outcome,
          location: res.location,
          totalBytes: res.totalBytes,
          ...(res.partial ? { partial: true } : {}),
          ...(res.error ? { error: res.error } : {}),
        };
      } finally {
        if (this.getRecordingEpoch() === myRecEpoch) {
          this.setPhase("idle");
        }
      }
    }

    if (!params.targetStream) {
      throw new Error("No active video or screen stream to record.");
    }

    const myCallEpoch = params.getCallEpoch();
    const myRecEpoch = ++this.recordingEpoch;
    this.setPhase("starting");

    try {
      const rec = await this.startFn(params.roomId || "room", params.targetStream, {
        ...params.options,
        onAutoStop: (reason, res) => {
          if (this.getRecordingEpoch() === myRecEpoch) {
            this.activeRec = null;
            this.setPhase("idle");
            if (params.getCallEpoch() === myCallEpoch) {
              this.callbacks.onAutoStop?.(reason, res);
            }
          }
          params.options?.onAutoStop?.(reason, res);
        },
        onError: (err) => {
          if (
            this.getRecordingEpoch() === myRecEpoch &&
            params.getCallEpoch() === myCallEpoch
          ) {
            this.callbacks.onError?.(err);
          }
          params.options?.onError?.(err);
        },
      });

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
