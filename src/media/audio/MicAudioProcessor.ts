import {
  createInitialAudioRuntimeStatus,
  type AudioFallbackReason,
  type AudioProcessingRuntimeStatus,
  type NoiseSuppressionMode,
} from "./audioTypes";

export const DEFAULT_RNNOISE_WORKLET_URL = "./worklets/mdxa-rnnoise-processor.js";
export const DEFAULT_RNNOISE_WASM_URL = "./models/audio/rnnoise.wasm";
export const RNNOISE_TARGET_SAMPLE_RATE = 48_000;

/**
 * Pure float32 linear resampler (also used by unit tests and fallback validation).
 * Guards against NaN/Infinity/clipping and preserves finite output lengths.
 */
export function resampleLinearFloat32(
  input: Float32Array,
  fromRate: number,
  toRate: number
): Float32Array {
  if (input.length === 0 || fromRate <= 0 || toRate <= 0) return new Float32Array(0);
  if (fromRate === toRate) {
    const out = new Float32Array(input.length);
    for (let i = 0; i < input.length; i += 1) {
      const s = input[i];
      out[i] = Number.isFinite(s) ? Math.max(-1, Math.min(1, s)) : 0;
    }
    return out;
  }
  const outLen = Math.max(1, Math.round((input.length * toRate) / fromRate));
  const out = new Float32Array(outLen);
  const ratio = (input.length - 1) / Math.max(1, outLen - 1);
  for (let i = 0; i < outLen; i += 1) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = Number.isFinite(input[idx]) ? input[idx] : 0;
    const bIdx = Math.min(input.length - 1, idx + 1);
    const b = Number.isFinite(input[bIdx]) ? input[bIdx] : a;
    const val = a + (b - a) * frac;
    out[i] = Math.max(-1, Math.min(1, val));
  }
  return out;
}

export interface MicAudioProcessorOptions {
  workletUrl?: string;
  wasmUrl?: string;
  onStatusChange?: (status: AudioProcessingRuntimeStatus) => void;
}

function readTrackAudioSettings(track: MediaStreamTrack): {
  echoCancellation: boolean | null;
  noiseSuppression: boolean | null;
  autoGainControl: boolean | null;
  sampleRate: number;
  channelCount: number;
} {
  const s = typeof track.getSettings === "function" ? track.getSettings() : {};
  return {
    echoCancellation: typeof s.echoCancellation === "boolean" ? s.echoCancellation : null,
    noiseSuppression: typeof s.noiseSuppression === "boolean" ? s.noiseSuppression : null,
    autoGainControl: typeof s.autoGainControl === "boolean" ? s.autoGainControl : null,
    sampleRate: typeof s.sampleRate === "number" && s.sampleRate > 0 ? s.sampleRate : 48_000,
    channelCount: typeof s.channelCount === "number" && s.channelCount > 0 ? s.channelCount : 1,
  };
}

/**
 * A-01 (v0.8.1): Manages the 4 microphone noise suppression modes (`auto` / `standard` / `strong` / `off`).
 * - Applies `applyConstraints({ echoCancellation: true, noiseSuppression, autoGainControl: true })`
 *   on explicit mode transitions AND when falling back from `strong`/`auto` to `standard`.
 * - Strictly separates requestedMode from actual effectiveMode & fallbackReason.
 * - Verifies `noiseSuppression === false` via `getSettings()` before engaging local RNNoise WASM
 *   so native NS and local NS are never stacked unconditionally.
 * - Synchronously zeroes gain and disables output track on mute/host-force-mute/leave, then clears DSP buffers.
 * - Leaves `echoCancellation: true` intact across all modes.
 */
export class MicAudioProcessor {
  private readonly workletUrl: string;
  private readonly wasmUrl: string;
  private readonly onStatusChange?: (status: AudioProcessingRuntimeStatus) => void;

  private audioCtx: AudioContext | null = null;
  private sourceNode: MediaStreamAudioSourceNode | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private muteGain: GainNode | null = null;
  private destNode: MediaStreamAudioDestinationNode | null = null;
  private processedTrack: MediaStreamTrack | null = null;
  private boundRawTrack: MediaStreamTrack | null = null;
  private cachedWasmBytes: ArrayBuffer | null = null;
  private status: AudioProcessingRuntimeStatus = createInitialAudioRuntimeStatus("auto");
  private muted = false;
  private configureSeq = 0;
  private disposed = false;

  constructor(options: MicAudioProcessorOptions = {}) {
    this.workletUrl = options.workletUrl ?? DEFAULT_RNNOISE_WORKLET_URL;
    this.wasmUrl = options.wasmUrl ?? DEFAULT_RNNOISE_WASM_URL;
    this.onStatusChange = options.onStatusChange;
  }

  public get runtimeStatus(): AudioProcessingRuntimeStatus {
    return { ...this.status };
  }

  public get effectiveAudioTrack(): MediaStreamTrack | null {
    if (
      this.processedTrack &&
      this.processedTrack.readyState === "live" &&
      this.status.effectiveMode === "strong"
    ) {
      return this.processedTrack;
    }
    return this.boundRawTrack;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    // Synchronous mute-first safety BEFORE async Worklet message!
    if (this.muteGain) {
      try {
        this.muteGain.gain.value = muted ? 0 : 1;
      } catch {
        // ignore
      }
    }
    if (this.processedTrack) {
      this.processedTrack.enabled = !muted;
    }
    if (this.boundRawTrack) {
      this.boundRawTrack.enabled = !muted;
    }
    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: "mute", muted });
        if (muted) {
          this.workletNode.port.postMessage({ type: "clear" });
        }
      } catch {
        // ignore
      }
    }
  }

  private async tryApplyNativeNoiseSuppression(
    rawTrack: MediaStreamTrack,
    wantNativeNs: boolean
  ): Promise<void> {
    if (typeof rawTrack.applyConstraints !== "function") return;
    try {
      await rawTrack.applyConstraints({
        echoCancellation: true,
        noiseSuppression: wantNativeNs,
        autoGainControl: true,
      });
    } catch {
      // Browser/OS may refuse dynamic constraint change; caller verifies via getSettings()
    }
  }

  public async configure(
    rawStream: MediaStream | null,
    requestedMode: NoiseSuppressionMode,
    options?: { isMuted?: boolean }
  ): Promise<{ effectiveTrack: MediaStreamTrack | null; status: AudioProcessingRuntimeStatus }> {
    if (this.disposed) {
      return { effectiveTrack: null, status: this.runtimeStatus };
    }
    if (typeof options?.isMuted === "boolean") {
      this.muted = options.isMuted;
    }

    const rawTrack = rawStream?.getAudioTracks().find((tr) => tr.readyState === "live") ?? null;

    // Idempotent fast-path: keep existing live RNNoise graph intact when track & mode are unchanged!
    if (
      rawTrack !== null &&
      rawTrack === this.boundRawTrack &&
      requestedMode === this.status.requestedMode &&
      this.status.effectiveMode === "strong" &&
      this.processedTrack &&
      this.processedTrack.readyState === "live"
    ) {
      this.setMuted(this.muted);
      return { effectiveTrack: this.processedTrack, status: this.runtimeStatus };
    }

    const mySeq = ++this.configureSeq;
    this.boundRawTrack = rawTrack;

    if (!rawTrack) {
      this.teardownGraph();
      this.updateStatus({
        ...createInitialAudioRuntimeStatus(requestedMode),
        effectiveMode: requestedMode === "off" ? "off" : "unknown",
        fallbackReason: "track_unavailable",
      });
      return { effectiveTrack: null, status: this.runtimeStatus };
    }

    if (this.muted) {
      rawTrack.enabled = false;
    }

    // Modes "off" and "standard" configure native constraints directly (no local Worklet needed!)
    if (requestedMode === "off" || requestedMode === "standard") {
      this.teardownGraph();
      await this.tryApplyNativeNoiseSuppression(rawTrack, requestedMode === "standard");
      if (this.disposed || this.configureSeq !== mySeq) {
        return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
      }
      const s = readTrackAudioSettings(rawTrack);
      this.updateStatus({
        requestedMode,
        effectiveMode:
          requestedMode === "off"
            ? (s.noiseSuppression === true ? "standard" : "off")
            : (s.noiseSuppression === false ? "off" : "standard"),
        echoCancellationApplied: s.echoCancellation,
        nativeNoiseSuppressionApplied: s.noiseSuppression,
        autoGainControlApplied: s.autoGainControl,
        workletActive: false,
        sampleRate: s.sampleRate,
        inputChannelCount: s.channelCount,
        addedLatencyMs: 0,
        bufferFillSamples: 0,
        underrunCount: 0,
        overrunCount: 0,
        fallbackReason: "none",
        lastError: null,
      });
      return { effectiveTrack: rawTrack, status: this.runtimeStatus };
    }

    // Helper: on fallback from `strong`/`auto` -> `standard`, RE-ENABLE native NS via applyConstraints!
    const fallbackToStandard = async (reason: AudioFallbackReason, errorMsg?: string) => {
      this.teardownGraph();
      await this.tryApplyNativeNoiseSuppression(rawTrack, true);
      if (this.disposed || this.configureSeq !== mySeq) {
        return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
      }
      const s = readTrackAudioSettings(rawTrack);
      this.updateStatus({
        requestedMode,
        effectiveMode: s.noiseSuppression === false ? "off" : "standard",
        echoCancellationApplied: s.echoCancellation,
        nativeNoiseSuppressionApplied: s.noiseSuppression,
        autoGainControlApplied: s.autoGainControl,
        workletActive: false,
        sampleRate: s.sampleRate,
        inputChannelCount: s.channelCount,
        addedLatencyMs: 0,
        bufferFillSamples: 0,
        underrunCount: 0,
        overrunCount: 0,
        fallbackReason: reason,
        lastError: errorMsg ?? null,
      });
      return { effectiveTrack: rawTrack, status: this.runtimeStatus };
    };

    if (typeof AudioContext === "undefined") {
      return fallbackToStandard("audiocontext_unavailable");
    }
    if (typeof AudioWorkletNode === "undefined") {
      return fallbackToStandard("worklet_unsupported");
    }

    // Attempt to disable native NS before engaging local RNNoise WASM (prevents double-processing!)
    await this.tryApplyNativeNoiseSuppression(rawTrack, false);
    if (this.disposed || this.configureSeq !== mySeq) {
      return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
    }
    const preSettings = readTrackAudioSettings(rawTrack);
    if (preSettings.noiseSuppression === true) {
      return fallbackToStandard("native_ns_disable_unsupported");
    }
    if (preSettings.noiseSuppression === null && requestedMode === "strong") {
      return fallbackToStandard("native_ns_state_unknown");
    }

    const wasmBytes = await this.loadLocalWasmBytes();
    if (this.disposed || this.configureSeq !== mySeq) {
      return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
    }
    if (!wasmBytes) {
      return fallbackToStandard("wasm_unavailable", "Local RNNoise WASM binary is not bundled in this build.");
    }

    try {
      this.teardownGraph();
      const ctx = new AudioContext();
      this.audioCtx = ctx;
      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }
      if (this.disposed || this.configureSeq !== mySeq) {
        this.teardownGraph();
        return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
      }
      if (ctx.state === "suspended") {
        return fallbackToStandard("audiocontext_suspended", "AudioContext remained suspended.");
      }

      await ctx.audioWorklet.addModule(this.workletUrl);
      if (this.disposed || this.configureSeq !== mySeq) {
        this.teardownGraph();
        return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
      }

      const source = ctx.createMediaStreamSource(new MediaStream([rawTrack]));
      const node = new AudioWorkletNode(ctx, "mdxa-rnnoise-processor", {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [1],
      });
      const gain = ctx.createGain();
      gain.gain.value = this.muted ? 0 : 1;
      const dest = ctx.createMediaStreamDestination();

      source.connect(node);
      node.connect(gain);
      gain.connect(dest);

      // Register graph nodes IMMEDIATELY so teardownGraph() cleans up 100% of nodes on abort/timeout/failure!
      this.sourceNode = source;
      this.workletNode = node;
      this.muteGain = gain;
      this.destNode = dest;

      const readyOk = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), 3000);
        node.port.onmessage = (ev) => {
          const msg = ev.data as {
            type?: string;
            ready?: boolean;
            bufferFillSamples?: number;
            underruns?: number;
            overruns?: number;
          };
          if (msg?.type === "status") {
            clearTimeout(timer);
            resolve(Boolean(msg.ready));
          } else if (msg?.type === "metrics") {
            const fill = msg.bufferFillSamples ?? 0;
            this.status = {
              ...this.status,
              bufferFillSamples: fill,
              addedLatencyMs: Math.round((fill / RNNOISE_TARGET_SAMPLE_RATE) * 1000 * 10) / 10,
              underrunCount: msg.underruns ?? 0,
              overrunCount: msg.overruns ?? 0,
            };
          }
        };
        node.port.postMessage({ type: "mute", muted: this.muted });
        node.port.postMessage({ type: "init_wasm", wasmBytes: wasmBytes.slice(0) });
      });

      if (this.disposed || this.configureSeq !== mySeq) {
        this.teardownGraph();
        return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
      }
      if (!readyOk) {
        return fallbackToStandard("wasm_init_failed", "RNNoise WASM failed to initialize in AudioWorklet.");
      }

      const outTrack = dest.stream.getAudioTracks()[0] ?? null;
      if (!outTrack) {
        return fallbackToStandard("audiocontext_unavailable", "Audio destination produced no output track.");
      }
      outTrack.enabled = !this.muted;
      this.processedTrack = outTrack;

      this.updateStatus({
        requestedMode,
        effectiveMode: "strong",
        echoCancellationApplied: preSettings.echoCancellation,
        nativeNoiseSuppressionApplied: preSettings.noiseSuppression,
        autoGainControlApplied: preSettings.autoGainControl,
        workletActive: true,
        sampleRate: ctx.sampleRate || preSettings.sampleRate,
        inputChannelCount: preSettings.channelCount,
        addedLatencyMs: 10,
        bufferFillSamples: 480,
        underrunCount: 0,
        overrunCount: 0,
        fallbackReason: "none",
        lastError: null,
      });
      return { effectiveTrack: outTrack, status: this.runtimeStatus };
    } catch (err) {
      return fallbackToStandard("wasm_init_failed", err instanceof Error ? err.message : String(err));
    }
  }

  /** Stops the active audio graph cleanly on call leave while retaining cached WASM bytes for fast rejoin */
  public stop(): void {
    this.configureSeq += 1;
    this.setMuted(true);
    this.teardownGraph();
    this.boundRawTrack = null;
  }

  private async loadLocalWasmBytes(): Promise<ArrayBuffer | null> {
    if (this.cachedWasmBytes) return this.cachedWasmBytes;
    if (typeof fetch !== "function") return null;
    try {
      const res = await fetch(this.wasmUrl, { cache: "no-cache" });
      if (!res.ok) return null;
      const buf = await res.arrayBuffer();
      if (buf.byteLength < 16) return null;
      const view = new Uint8Array(buf, 0, 4);
      // Verify `\0asm` magic bytes so HTML 404 fallback pages are rejected immediately!
      if (view[0] !== 0x00 || view[1] !== 0x61 || view[2] !== 0x73 || view[3] !== 0x6d) {
        return null;
      }
      this.cachedWasmBytes = buf;
      return buf;
    } catch {
      return null;
    }
  }

  private updateStatus(next: AudioProcessingRuntimeStatus): void {
    this.status = next;
    this.onStatusChange?.({ ...next });
  }

  private teardownGraph(): void {
    if (this.workletNode) {
      try {
        this.workletNode.port.postMessage({ type: "dispose" });
        this.workletNode.disconnect();
      } catch {
        // ignore
      }
      this.workletNode = null;
    }
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch {
        // ignore
      }
      this.sourceNode = null;
    }
    if (this.muteGain) {
      try {
        this.muteGain.disconnect();
      } catch {
        // ignore
      }
      this.muteGain = null;
    }
    if (this.processedTrack) {
      try {
        this.processedTrack.stop();
      } catch {
        // ignore
      }
      this.processedTrack = null;
    }
    if (this.destNode) {
      try {
        for (const tr of this.destNode.stream.getTracks()) {
          try {
            tr.stop();
          } catch {
            // ignore
          }
        }
      } catch {
        // ignore
      }
      this.destNode = null;
    }
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.configureSeq += 1;
    this.teardownGraph();
    this.boundRawTrack = null;
    this.cachedWasmBytes = null;
  }
}
