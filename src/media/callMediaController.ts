import { openCameraMicStream, type CameraMicSelection } from "./deviceManager";

export type MediaLifecyclePhase = "lobby" | "joining" | "in_call" | "leaving";

export interface MediaTrackClientAdapter {
  replaceLocalStreamTracks: (tag: string, newStream: MediaStream) => Promise<void>;
  updateLocalMediaState: (partial: {
    audioMuted?: boolean;
    videoMuted?: boolean;
    screenSharing?: boolean;
  }) => void;
}

export interface CallMediaControllerCallbacks {
  onStreamChange?: (stream: MediaStream | null) => void;
  onMuteChange?: (state: { audioMuted: boolean; videoMuted: boolean }) => void;
  onPhaseChange?: (phase: MediaLifecyclePhase) => void;
  onDeviceRollback?: (prevCameraId: string, prevMicId: string) => void;
  onError?: (err: Error) => void;
}

export interface CallMediaControllerDeps {
  openStream?: (sel: Partial<CameraMicSelection>) => Promise<MediaStream | null>;
}

function stopAllTracks(stream: MediaStream | null | undefined): void {
  if (!stream) return;
  for (const tr of stream.getTracks()) {
    try {
      tr.stop();
    } catch {
      // ignore
    }
  }
}

/**
 * Unified Media Lifecycle Controller (v0.2.19):
 *  - P1-02: Maintains authoritative synchronous mute state (`audioMuted` / `videoMuted`) and
 *    re-applies latest mute flags to any newly acquired MediaStream BOTH before and after
 *    async `replaceLocalStreamTracks()`, guaranteeing mute/OFF always wins over device switches.
 *  - P2-01: Isolates each meeting epoch's device-switch queue (`deviceSwitchChain` is reset on
 *    every call boundary) so a hung `getUserMedia` from Meeting A NEVER blocks Meeting B.
 *  - P2-03: Enforces explicit MediaStream ownership across `"lobby" | "joining" | "in_call" | "leaving"`
 *    so late-resolving lobby previews NEVER stop or overwrite a stream owned by joining/in-call.
 */
export class CallMediaController {
  private readonly callbacks: CallMediaControllerCallbacks;
  private readonly openStreamFn: (
    sel: Partial<CameraMicSelection>
  ) => Promise<MediaStream | null>;

  private phase: MediaLifecyclePhase = "lobby";
  private callEpoch = 0;
  private lobbySeq = 0;

  private activeStream: MediaStream | null = null;
  private activeClient: MediaTrackClientAdapter | null = null;
  private audioMuted = false;
  private videoMuted = false;
  private selectedCameraId = "";
  private selectedMicId = "";

  // Per-call-epoch isolated device switch queue (reset on every meeting boundary, P2-01)
  private epochSwitchChain: Promise<void> = Promise.resolve();
  private epochSwitchSeq = 0;

  constructor(
    callbacks: CallMediaControllerCallbacks = {},
    deps: CallMediaControllerDeps = {}
  ) {
    this.callbacks = callbacks;
    this.openStreamFn = deps.openStream ?? openCameraMicStream;
  }

  public get currentPhase(): MediaLifecyclePhase {
    return this.phase;
  }

  public get currentEpoch(): number {
    return this.callEpoch;
  }

  public get stream(): MediaStream | null {
    return this.activeStream;
  }

  public get isAudioMuted(): boolean {
    return this.audioMuted;
  }

  public get isVideoMuted(): boolean {
    return this.videoMuted;
  }

  /**
   * Synchronously enforces authoritative mute flags on every track of `stream`.
   */
  public applyAuthoritativeMuteFlags(stream: MediaStream | null): void {
    if (!stream) return;
    for (const tr of stream.getAudioTracks()) {
      tr.enabled = !this.audioMuted;
    }
    for (const tr of stream.getVideoTracks()) {
      tr.enabled = !this.videoMuted;
    }
  }

  /**
   * P2-03: Acquires or updates the lobby preview stream ONLY while phase === "lobby".
   * Any preview resolving after `beginJoin()` is immediately stopped without touching join/call media.
   */
  public async requestLobbyPreview(sel: {
    cameraId?: string;
    microphoneId?: string;
    audioMuted: boolean;
    videoMuted: boolean;
  }): Promise<MediaStream | null> {
    if (this.phase !== "lobby") {
      return null;
    }
    const myLobbySeq = ++this.lobbySeq;
    this.selectedCameraId = sel.cameraId ?? "";
    this.selectedMicId = sel.microphoneId ?? "";
    this.audioMuted = sel.audioMuted;
    this.videoMuted = sel.videoMuted;

    const newStream = await this.openStreamFn({
      cameraId: this.selectedCameraId || undefined,
      microphoneId: this.selectedMicId || undefined,
      audioEnabled: !this.audioMuted,
      videoEnabled: !this.videoMuted,
    });

    // If user clicked Join (phase !== "lobby") or changed lobby devices while pending -> discard safely
    if (this.getPhase() !== "lobby" || this.getLobbySeq() !== myLobbySeq) {
      stopAllTracks(newStream);
      return null;
    }

    this.applyAuthoritativeMuteFlags(newStream);
    const oldStream = this.activeStream;
    this.activeStream = newStream;
    this.callbacks.onStreamChange?.(newStream);
    if (oldStream && oldStream !== newStream) {
      stopAllTracks(oldStream);
    }
    return newStream;
  }

  public cancelLobbyPreview(): void {
    this.lobbySeq += 1;
  }

  /**
   * P2-03 & P2-01: Atomically transitions `lobby -> joining`, cancels any pending lobby preview,
   * starts a fresh call epoch & isolated device-switch queue, and transfers or acquires the initial stream.
   */
  public async beginJoin(opts: {
    cameraId?: string;
    microphoneId?: string;
    audioMuted: boolean;
    videoMuted: boolean;
  }): Promise<{ epoch: number; stream: MediaStream | null; acquiredInJoin: boolean }> {
    this.lobbySeq += 1;
    this.setPhase("joining");

    const joinEpoch = ++this.callEpoch;
    // Fresh isolated queue for the new meeting (never waits on any prior meeting's hung getUserMedia)
    this.epochSwitchChain = Promise.resolve();
    this.epochSwitchSeq = 0;

    this.selectedCameraId = opts.cameraId ?? "";
    this.selectedMicId = opts.microphoneId ?? "";
    this.audioMuted = opts.audioMuted;
    this.videoMuted = opts.videoMuted;
    this.callbacks.onMuteChange?.({
      audioMuted: this.audioMuted,
      videoMuted: this.videoMuted,
    });

    // Reuse live lobby stream if available (ownership now transferred to "joining")
    let stream = this.activeStream;
    const hasLiveTrack = Boolean(
      stream && stream.getTracks().some((tr) => tr.readyState === "live")
    );
    let acquiredInJoin = false;

    if (!stream || !hasLiveTrack) {
      if (stream) {
        stopAllTracks(stream);
        this.activeStream = null;
      }
      const fresh = await this.openStreamFn({
        cameraId: this.selectedCameraId || undefined,
        microphoneId: this.selectedMicId || undefined,
        audioEnabled: !this.audioMuted,
        videoEnabled: !this.videoMuted,
      });

      if (this.getEpoch() !== joinEpoch || this.getPhase() !== "joining") {
        stopAllTracks(fresh);
        return { epoch: joinEpoch, stream: null, acquiredInJoin: false };
      }

      stream = fresh;
      acquiredInJoin = Boolean(fresh);
      this.activeStream = stream;
      this.callbacks.onStreamChange?.(stream);
    }

    this.applyAuthoritativeMuteFlags(stream);
    return { epoch: joinEpoch, stream, acquiredInJoin };
  }

  /**
   * Finalizes `joining -> in_call` once MeetClient.join() succeeds.
   * Returns false if the epoch was invalidated during join (caller should leave & clean up).
   */
  public completeJoin(epoch: number, client: MediaTrackClientAdapter): boolean {
    if (this.callEpoch !== epoch || this.phase !== "joining") {
      return false;
    }
    this.activeClient = client;
    this.applyAuthoritativeMuteFlags(this.activeStream);
    this.setPhase("in_call");
    return true;
  }

  /**
   * Reverts `joining -> lobby` on join error, stopping ONLY newly acquired streams.
   */
  public failJoin(
    epoch: number,
    acquiredInJoin: boolean,
    acquiredStream: MediaStream | null
  ): void {
    if (acquiredInJoin && acquiredStream) {
      stopAllTracks(acquiredStream);
      if (this.activeStream === acquiredStream) {
        this.activeStream = null;
        this.callbacks.onStreamChange?.(null);
      }
    }
    if (this.callEpoch === epoch && this.phase === "joining") {
      this.activeClient = null;
      this.setPhase("lobby");
    }
  }

  /**
   * Synchronously tears down active call media, increments epoch, detaches old device-switch queue,
   * and returns cleanly to `"lobby"`.
   */
  public leaveCall(): number {
    this.setPhase("leaving");
    this.lobbySeq += 1;
    const nextEpoch = ++this.callEpoch;
    this.activeClient = null;

    // P2-01: Detach old meeting's device-switch chain immediately so next meeting starts unblocked!
    this.epochSwitchChain = Promise.resolve();
    this.epochSwitchSeq = 0;

    const oldStream = this.activeStream;
    this.activeStream = null;
    stopAllTracks(oldStream);
    this.callbacks.onStreamChange?.(null);

    this.setPhase("lobby");
    return nextEpoch;
  }

  /**
   * P1-02: Authoritative mic mute toggle. Always takes precedence over any in-flight device switch.
   */
  public setAudioMuted(muted: boolean): void {
    this.audioMuted = muted;
    this.callbacks.onMuteChange?.({
      audioMuted: this.audioMuted,
      videoMuted: this.videoMuted,
    });

    const stream = this.activeStream;
    if (stream) {
      for (const tr of stream.getAudioTracks()) {
        tr.enabled = !muted;
      }
    }
    this.activeClient?.updateLocalMediaState({ audioMuted: muted });

    // P2-03: If unmuting mid-call when no live audio track was acquired at join, acquire one
    if (
      this.phase === "in_call" &&
      !muted &&
      (!stream || stream.getAudioTracks().length === 0)
    ) {
      void this.switchDevices(this.selectedCameraId, this.selectedMicId);
    }
  }

  /**
   * P1-02: Authoritative camera mute toggle. Always takes precedence over any in-flight device switch.
   */
  public setVideoMuted(muted: boolean): void {
    this.videoMuted = muted;
    this.callbacks.onMuteChange?.({
      audioMuted: this.audioMuted,
      videoMuted: this.videoMuted,
    });

    const stream = this.activeStream;
    if (stream) {
      for (const tr of stream.getVideoTracks()) {
        tr.enabled = !muted;
      }
    }
    this.activeClient?.updateLocalMediaState({ videoMuted: muted });

    // P2-03: If enabling video mid-call when no live video track was acquired at join, acquire one
    if (
      this.phase === "in_call" &&
      !muted &&
      (!stream || stream.getVideoTracks().length === 0)
    ) {
      void this.switchDevices(this.selectedCameraId, this.selectedMicId);
    }
  }

  /**
   * P1-02 + P2-01 + P2-04: Serialized, latest-wins, epoch-isolated in-call device switching.
   * Re-applies the LATEST authoritative mute flags right before AND right after `replaceLocalStreamTracks`.
   */
  public switchDevices(nextCameraId: string, nextMicId: string): Promise<void> {
    const prevCamId = this.selectedCameraId;
    const prevMicId = this.selectedMicId;
    this.selectedCameraId = nextCameraId;
    this.selectedMicId = nextMicId;

    if (this.phase !== "in_call" || !this.activeClient) {
      return Promise.resolve();
    }

    const myEpoch = this.callEpoch;
    const mySeq = ++this.epochSwitchSeq;
    const myClient = this.activeClient;

    const nextTask = this.epochSwitchChain
      .catch(() => {})
      .then(async () => {
        if (
          this.getEpoch() !== myEpoch ||
          this.getPhase() !== "in_call" ||
          this.getClient() !== myClient ||
          this.getSwitchSeq() !== mySeq
        ) {
          return;
        }

        const newStream = await this.openStreamFn({
          cameraId: nextCameraId || undefined,
          microphoneId: nextMicId || undefined,
          audioEnabled: !this.audioMuted,
          videoEnabled: !this.videoMuted,
        });

        // Stale epoch, left call, or superseded by a newer device switch -> immediately stop tracks
        if (
          this.getEpoch() !== myEpoch ||
          this.getPhase() !== "in_call" ||
          this.getClient() !== myClient ||
          this.getSwitchSeq() !== mySeq
        ) {
          stopAllTracks(newStream);
          return;
        }

        if (!newStream) {
          this.selectedCameraId = prevCamId;
          this.selectedMicId = prevMicId;
          this.callbacks.onDeviceRollback?.(prevCamId, prevMicId);
          return;
        }

        // P1-02: Enforce LATEST mute state BEFORE attaching new tracks to PeerConnections!
        this.applyAuthoritativeMuteFlags(newStream);

        try {
          await myClient.replaceLocalStreamTracks("camera", newStream);

          if (
            this.getEpoch() !== myEpoch ||
            this.getPhase() !== "in_call" ||
            this.getClient() !== myClient
          ) {
            stopAllTracks(newStream);
            return;
          }

          // P1-02: Re-enforce LATEST mute state AFTER async replaceLocalStreamTracks() completes!
          this.applyAuthoritativeMuteFlags(newStream);

          const oldStream = this.activeStream;
          this.activeStream = newStream;
          this.callbacks.onStreamChange?.(newStream);
          if (oldStream && oldStream !== newStream) {
            stopAllTracks(oldStream);
          }
        } catch (err) {
          stopAllTracks(newStream);
          if (this.getEpoch() === myEpoch) {
            this.selectedCameraId = prevCamId;
            this.selectedMicId = prevMicId;
            this.callbacks.onDeviceRollback?.(prevCamId, prevMicId);
            this.callbacks.onError?.(
              err instanceof Error ? err : new Error(String(err))
            );
          }
        }
      });

    // Attach to current epoch's chain only if epoch hasn't already changed
    if (this.callEpoch === myEpoch) {
      this.epochSwitchChain = nextTask;
    }
    return nextTask;
  }

  public dispose(): void {
    this.lobbySeq += 1;
    this.callEpoch += 1;
    this.activeClient = null;
    this.epochSwitchChain = Promise.resolve();
    stopAllTracks(this.activeStream);
    this.activeStream = null;
  }

  private getPhase(): MediaLifecyclePhase {
    return this.phase;
  }

  private getEpoch(): number {
    return this.callEpoch;
  }

  private getClient(): MediaTrackClientAdapter | null {
    return this.activeClient;
  }

  private getLobbySeq(): number {
    return this.lobbySeq;
  }

  private getSwitchSeq(): number {
    return this.epochSwitchSeq;
  }

  private setPhase(next: MediaLifecyclePhase): void {
    if (this.phase !== next) {
      this.phase = next;
      this.callbacks.onPhaseChange?.(next);
    }
  }
}
