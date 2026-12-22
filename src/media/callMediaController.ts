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
 * Unified Media Lifecycle Controller (v0.2.20):
 *  - P1-01: Tracks BOTH `activeStream` AND in-flight `pendingStreams` (during async replaceTrack).
 *    Mute operations immediately disable tracks across ALL managed streams, and leaveCall()/dispose()
 *    synchronously stop every track across BOTH `activeStream` and `pendingStreams`.
 *  - P2-01: Tracks the exact `(activeStreamCameraId, activeStreamMicId)` of the active preview stream;
 *    `beginJoin()` only reuses a lobby preview when BOTH camera & microphone selections match.
 *  - P2-02: Checks `readyState === "live"` (not array length) for ended/unplugged USB devices,
 *    listens to track `"ended"` events, and supports automatic recovery on `devicechange`.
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
  private activeStreamCameraId: string | null = null;
  private activeStreamMicId: string | null = null;
  /** P1-01 (v0.2.20): Streams currently being attached/replaced via async WebRTC calls */
  private pendingStreams = new Set<MediaStream>();
  private trackEndedCleanups: Array<() => void> = [];

  private activeClient: MediaTrackClientAdapter | null = null;
  private audioMuted = false;
  private videoMuted = false;
  private selectedCameraId = "";
  private selectedMicId = "";

  // Per-call-epoch isolated device switch queue (reset on every meeting boundary)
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

  public get pendingStreamCount(): number {
    return this.pendingStreams.size;
  }

  public applyAuthoritativeMuteFlags(stream: MediaStream | null): void {
    if (!stream) return;
    for (const tr of stream.getAudioTracks()) {
      tr.enabled = !this.audioMuted;
    }
    for (const tr of stream.getVideoTracks()) {
      tr.enabled = !this.videoMuted;
    }
  }

  private hasLiveTrackOfKind(
    stream: MediaStream | null,
    kind: "audio" | "video"
  ): boolean {
    if (!stream) return false;
    const tracks =
      kind === "audio" ? stream.getAudioTracks() : stream.getVideoTracks();
    return tracks.some((tr) => tr.readyState === "live");
  }

  private forEachManagedStream(fn: (stream: MediaStream) => void): void {
    if (this.activeStream) {
      fn(this.activeStream);
    }
    for (const pending of this.pendingStreams) {
      if (pending !== this.activeStream) {
        fn(pending);
      }
    }
  }

  private clearTrackEndedListeners(): void {
    for (const cleanup of this.trackEndedCleanups) {
      try {
        cleanup();
      } catch {
        // ignore
      }
    }
    this.trackEndedCleanups = [];
  }

  /**
   * P2-02: Watches active call tracks for unexpected hardware disconnect (`ended`) and triggers
   * automatic device re-acquisition if the user has that media kind enabled.
   */
  private bindTrackEndedListeners(stream: MediaStream | null): void {
    this.clearTrackEndedListeners();
    if (!stream) return;

    for (const tr of stream.getTracks()) {
      if (typeof tr.addEventListener !== "function") continue;
      const onEnded = () => {
        if (this.getPhase() !== "in_call" || this.activeStream !== stream) {
          return;
        }
        const needAudio = tr.kind === "audio" && !this.audioMuted;
        const needVideo = tr.kind === "video" && !this.videoMuted;
        if (needAudio || needVideo) {
          void this.switchDevices(this.selectedCameraId, this.selectedMicId);
        }
      };
      tr.addEventListener("ended", onEnded, { once: true });
      this.trackEndedCleanups.push(() => {
        if (typeof tr.removeEventListener === "function") {
          tr.removeEventListener("ended", onEnded);
        }
      });
    }
  }

  private setActiveStream(
    stream: MediaStream | null,
    cameraId: string | null,
    micId: string | null
  ): void {
    this.activeStream = stream;
    this.activeStreamCameraId = stream ? cameraId : null;
    this.activeStreamMicId = stream ? micId : null;
    this.bindTrackEndedListeners(stream);
    this.callbacks.onStreamChange?.(stream);
  }

  public async requestLobbyPreview(sel: {
    cameraId?: string;
    microphoneId?: string;
    audioMuted: boolean;
    videoMuted: boolean;
  }): Promise<MediaStream | null> {
    if (this.getPhase() !== "lobby") {
      return null;
    }
    const myLobbySeq = ++this.lobbySeq;
    const reqCamId = sel.cameraId ?? "";
    const reqMicId = sel.microphoneId ?? "";
    this.selectedCameraId = reqCamId;
    this.selectedMicId = reqMicId;
    this.audioMuted = sel.audioMuted;
    this.videoMuted = sel.videoMuted;

    const newStream = await this.openStreamFn({
      cameraId: reqCamId || undefined,
      microphoneId: reqMicId || undefined,
      audioEnabled: !this.audioMuted,
      videoEnabled: !this.videoMuted,
    });

    if (this.getPhase() !== "lobby" || this.getLobbySeq() !== myLobbySeq) {
      stopAllTracks(newStream);
      return null;
    }

    this.applyAuthoritativeMuteFlags(newStream);
    const oldStream = this.activeStream;
    this.setActiveStream(newStream, reqCamId, reqMicId);
    if (oldStream && oldStream !== newStream) {
      stopAllTracks(oldStream);
    }
    return newStream;
  }

  public cancelLobbyPreview(): void {
    this.lobbySeq += 1;
  }

  /**
   * P2-01 (v0.2.20): Reuses existing lobby preview ONLY if it has live tracks AND its acquired
   * `(activeStreamCameraId, activeStreamMicId)` match the user's current selection.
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
    this.epochSwitchChain = Promise.resolve();
    this.epochSwitchSeq = 0;

    const reqCamId = opts.cameraId ?? "";
    const reqMicId = opts.microphoneId ?? "";
    this.selectedCameraId = reqCamId;
    this.selectedMicId = reqMicId;
    this.audioMuted = opts.audioMuted;
    this.videoMuted = opts.videoMuted;
    this.callbacks.onMuteChange?.({
      audioMuted: this.audioMuted,
      videoMuted: this.videoMuted,
    });

    let stream = this.activeStream;
    const hasLiveTrack = Boolean(
      stream && stream.getTracks().some((tr) => tr.readyState === "live")
    );
    const deviceMatches =
      this.activeStreamCameraId === reqCamId &&
      this.activeStreamMicId === reqMicId;
    let acquiredInJoin = false;

    if (!stream || !hasLiveTrack || !deviceMatches) {
      const stalePreview = stream;
      this.setActiveStream(null, null, null);
      stopAllTracks(stalePreview);

      const fresh = await this.openStreamFn({
        cameraId: reqCamId || undefined,
        microphoneId: reqMicId || undefined,
        audioEnabled: !this.audioMuted,
        videoEnabled: !this.videoMuted,
      });

      if (this.getEpoch() !== joinEpoch || this.getPhase() !== "joining") {
        stopAllTracks(fresh);
        return { epoch: joinEpoch, stream: null, acquiredInJoin: false };
      }

      stream = fresh;
      acquiredInJoin = Boolean(fresh);
      this.applyAuthoritativeMuteFlags(stream);
      this.setActiveStream(stream, reqCamId, reqMicId);
    } else {
      this.applyAuthoritativeMuteFlags(stream);
    }

    return { epoch: joinEpoch, stream, acquiredInJoin };
  }

  public completeJoin(epoch: number, client: MediaTrackClientAdapter): boolean {
    if (this.getEpoch() !== epoch || this.getPhase() !== "joining") {
      return false;
    }
    this.activeClient = client;
    this.applyAuthoritativeMuteFlags(this.activeStream);
    this.setPhase("in_call");
    return true;
  }

  public failJoin(
    epoch: number,
    acquiredInJoin: boolean,
    acquiredStream: MediaStream | null
  ): void {
    if (acquiredInJoin && acquiredStream) {
      this.pendingStreams.delete(acquiredStream);
      stopAllTracks(acquiredStream);
      if (this.activeStream === acquiredStream) {
        this.setActiveStream(null, null, null);
      }
    }
    if (this.getEpoch() === epoch && this.getPhase() === "joining") {
      this.activeClient = null;
      this.setPhase("lobby");
    }
  }

  /**
   * P1-01 (v0.2.20): Synchronously stops ALL tracks on BOTH `activeStream` AND every in-flight
   * `pendingStreams` entry the instant the user leaves or is kicked.
   */
  public leaveCall(): number {
    this.setPhase("leaving");
    this.lobbySeq += 1;
    const nextEpoch = ++this.callEpoch;
    this.activeClient = null;

    this.epochSwitchChain = Promise.resolve();
    this.epochSwitchSeq = 0;

    // Immediately stop every pending (in-flight replaceTrack) stream synchronously!
    for (const pending of Array.from(this.pendingStreams)) {
      stopAllTracks(pending);
    }
    this.pendingStreams.clear();

    const oldStream = this.activeStream;
    this.setActiveStream(null, null, null);
    stopAllTracks(oldStream);

    this.setPhase("lobby");
    return nextEpoch;
  }

  /**
   * P1-01 + P2-02: Immediately applies audio mute across BOTH `activeStream` AND `pendingStreams`,
   * and re-acquires a live microphone if unmuting when only ended/absent audio tracks exist.
   */
  public setAudioMuted(muted: boolean): void {
    this.audioMuted = muted;
    this.callbacks.onMuteChange?.({
      audioMuted: this.audioMuted,
      videoMuted: this.videoMuted,
    });

    this.forEachManagedStream((st) => {
      for (const tr of st.getAudioTracks()) {
        tr.enabled = !muted;
      }
    });
    this.activeClient?.updateLocalMediaState({ audioMuted: muted });

    if (
      this.getPhase() === "in_call" &&
      !muted &&
      !this.hasLiveTrackOfKind(this.activeStream, "audio") &&
      this.pendingStreams.size === 0
    ) {
      void this.switchDevices(this.selectedCameraId, this.selectedMicId);
    }
  }

  /**
   * P1-01 + P2-02: Immediately applies video mute across BOTH `activeStream` AND `pendingStreams`,
   * and re-acquires a live camera if enabling video when only ended/absent video tracks exist.
   */
  public setVideoMuted(muted: boolean): void {
    this.videoMuted = muted;
    this.callbacks.onMuteChange?.({
      audioMuted: this.audioMuted,
      videoMuted: this.videoMuted,
    });

    this.forEachManagedStream((st) => {
      for (const tr of st.getVideoTracks()) {
        tr.enabled = !muted;
      }
    });
    this.activeClient?.updateLocalMediaState({ videoMuted: muted });

    if (
      this.getPhase() === "in_call" &&
      !muted &&
      !this.hasLiveTrackOfKind(this.activeStream, "video") &&
      this.pendingStreams.size === 0
    ) {
      void this.switchDevices(this.selectedCameraId, this.selectedMicId);
    }
  }

  /**
   * P2-02: Invoked on `navigator.mediaDevices` `devicechange` event so re-connecting a USB
   * microphone or camera automatically recovers ended/missing live tracks during a call.
   */
  public handleDevicesChanged(): void {
    if (this.getPhase() !== "in_call" || !this.activeClient) {
      return;
    }
    const missingAudio =
      !this.audioMuted && !this.hasLiveTrackOfKind(this.activeStream, "audio");
    const missingVideo =
      !this.videoMuted && !this.hasLiveTrackOfKind(this.activeStream, "video");
    if ((missingAudio || missingVideo) && this.pendingStreams.size === 0) {
      void this.switchDevices(this.selectedCameraId, this.selectedMicId);
    }
  }

  public switchDevices(nextCameraId: string, nextMicId: string): Promise<void> {
    const prevCamId = this.selectedCameraId;
    const prevMicId = this.selectedMicId;
    this.selectedCameraId = nextCameraId;
    this.selectedMicId = nextMicId;

    if (this.getPhase() !== "in_call" || !this.activeClient) {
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

        // P1-01: Register `newStream` into `pendingStreams` BEFORE async replaceLocalStreamTracks
        // so any mute or leaveCall() occurring mid-replace controls it immediately!
        this.applyAuthoritativeMuteFlags(newStream);
        this.pendingStreams.add(newStream);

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

          this.applyAuthoritativeMuteFlags(newStream);

          const oldStream = this.activeStream;
          this.setActiveStream(newStream, nextCameraId, nextMicId);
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
        } finally {
          this.pendingStreams.delete(newStream);
        }
      });

    if (this.getEpoch() === myEpoch) {
      this.epochSwitchChain = nextTask;
    }
    return nextTask;
  }

  public dispose(): void {
    this.lobbySeq += 1;
    this.callEpoch += 1;
    this.activeClient = null;
    this.epochSwitchChain = Promise.resolve();
    this.clearTrackEndedListeners();
    for (const pending of Array.from(this.pendingStreams)) {
      stopAllTracks(pending);
    }
    this.pendingStreams.clear();
    stopAllTracks(this.activeStream);
    this.activeStream = null;
    this.activeStreamCameraId = null;
    this.activeStreamMicId = null;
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
