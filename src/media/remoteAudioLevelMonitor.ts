/**
 * P2-06 (v0.7.6): Measures real audio RMS levels [0..1] for remote camera/microphone MediaStreams
 * using Web Audio API AnalyserNode without routing audio to `audioCtx.destination`.
 * Screen-share streams are explicitly excluded by the caller so system audio never triggers
 * active-speaker camera spotlighting!
 */
export class RemoteAudioLevelMonitor {
  private audioCtx: AudioContext | null = null;
  private entries = new Map<
    string,
    {
      streamId: string;
      trackId: string;
      source: MediaStreamAudioSourceNode;
      analyser: AnalyserNode;
      buf: Float32Array<ArrayBuffer>;
    }
  >();
  private disposed = false;

  private ensureContext(): AudioContext | null {
    if (this.disposed || typeof AudioContext === "undefined") return null;
    if (!this.audioCtx) {
      try {
        this.audioCtx = new AudioContext();
      } catch {
        return null;
      }
    }
    if (this.audioCtx.state === "suspended") {
      void this.audioCtx.resume().catch(() => {});
    }
    return this.audioCtx;
  }

  /**
   * Reconciles active remote camera/mic streams (peerId -> camera MediaStream | null).
   * Caller MUST pass ONLY camera/mic streams (never screen-share streams!).
   */
  public syncRemoteCameraStreams(cameraStreamsByPeer: Record<string, MediaStream | null>): void {
    if (this.disposed) return;

    const wantedPeerIds = new Set<string>();
    for (const [peerId, stream] of Object.entries(cameraStreamsByPeer)) {
      if (!stream) continue;
      const liveAudio = stream.getAudioTracks().find((t) => t.readyState === "live");
      if (!liveAudio) continue;
      wantedPeerIds.add(peerId);

      const cur = this.entries.get(peerId);
      if (cur && cur.streamId === stream.id && cur.trackId === liveAudio.id) {
        continue;
      }
      if (cur) {
        this.teardownPeer(peerId);
      }
      const ctx = this.ensureContext();
      if (!ctx) continue;
      try {
        const audioOnlyStream = new MediaStream([liveAudio]);
        const source = ctx.createMediaStreamSource(audioOnlyStream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.5;
        // Connect ONLY to analyser (NEVER to ctx.destination -> zero echo/double playback)
        source.connect(analyser);
        this.entries.set(peerId, {
          streamId: stream.id,
          trackId: liveAudio.id,
          source,
          analyser,
          buf: new Float32Array(new ArrayBuffer(analyser.fftSize * 4)),
        });
      } catch {
        // Ignore unsupported track in headless/mocked environments
      }
    }

    for (const peerId of Array.from(this.entries.keys())) {
      if (!wantedPeerIds.has(peerId)) {
        this.teardownPeer(peerId);
      }
    }
  }

  /**
   * Computes current RMS audio level in [0, 1] for all monitored remote peers.
   */
  public sampleLevels(): Record<string, number> {
    const out: Record<string, number> = {};
    if (this.disposed) return out;
    for (const [peerId, entry] of this.entries.entries()) {
      try {
        entry.analyser.getFloatTimeDomainData(entry.buf);
        let sumSq = 0;
        for (let i = 0; i < entry.buf.length; i += 1) {
          const s = entry.buf[i];
          sumSq += s * s;
        }
        const rms = Math.sqrt(sumSq / entry.buf.length);
        // Scale conversational speech RMS (~0.05..0.3) comfortably onto [0, 1]
        out[peerId] = Math.min(1, rms * 3.5);
      } catch {
        out[peerId] = 0;
      }
    }
    return out;
  }

  private teardownPeer(peerId: string): void {
    const cur = this.entries.get(peerId);
    if (!cur) return;
    try {
      cur.source.disconnect();
      cur.analyser.disconnect();
    } catch {
      // ignore
    }
    this.entries.delete(peerId);
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const peerId of Array.from(this.entries.keys())) {
      this.teardownPeer(peerId);
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }
}
