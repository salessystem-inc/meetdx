import {
  createInitialAudioRuntimeStatus,
  type AudioFallbackReason,
  type AudioProcessingRuntimeStatus,
  type NoiseSuppressionMode,
} from "./audioTypes";

export const DEFAULT_RNNOISE_WORKLET_URL = "./worklets/mdxa-rnnoise-processor.js";
export const DEFAULT_RNNOISE_WASM_URL = "./models/audio/rnnoise.wasm";
export const RNNOISE_TARGET_SAMPLE_RATE = 48_000;

export function isCameraRecordingAudioModeToggleBlocked(params: {
  isRecordingCamera: boolean;
  currentMode: NoiseSuppressionMode;
  nextMode: NoiseSuppressionMode;
}): boolean {
  if (!params.isRecordingCamera) return false;
  return params.currentMode !== params.nextMode;
}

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

interface OwnedAudioGraph {
  ctx: AudioContext;
  sourceRawTrack: MediaStreamTrack;
  mode: NoiseSuppressionMode;
  generation: number;
  source: MediaStreamAudioSourceNode | null;
  worklet: AudioWorkletNode | null;
  gain: GainNode | null;
  dest: MediaStreamAudioDestinationNode | null;
  track: MediaStreamTrack | null;
}

interface InFlightConfigureEntry {
  rawTrack: MediaStreamTrack | null;
  mode: NoiseSuppressionMode;
  seq: number;
  promise: Promise<{ effectiveTrack: MediaStreamTrack | null; status: AudioProcessingRuntimeStatus }>;
}

function disposeOwnedGraph(graph: OwnedAudioGraph | null): void {
  if (!graph) return;
  if (graph.worklet) {
    try {
      graph.worklet.port.onmessage = null;
      graph.worklet.port.postMessage({ type: "dispose" });
      graph.worklet.disconnect();
    } catch {
      // ignore
    }
    graph.worklet = null;
  }
  if (graph.source) {
    try {
      graph.source.disconnect();
    } catch {
      // ignore
    }
    graph.source = null;
  }
  if (graph.gain) {
    try {
      graph.gain.disconnect();
    } catch {
      // ignore
    }
    graph.gain = null;
  }
  if (graph.track) {
    try {
      graph.track.stop();
    } catch {
      // ignore
    }
    graph.track = null;
  }
  if (graph.dest) {
    try {
      for (const tr of graph.dest.stream.getTracks()) {
        try {
          tr.stop();
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
    graph.dest = null;
  }
  try {
    void graph.ctx.close().catch(() => {});
  } catch {
    // ignore
  }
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
 * A-01, A83-C1, A87-01 & A87-02 (v0.8.8):
 * - Binds every `OwnedAudioGraph` explicitly to its `sourceRawTrack`, `mode`, and `generation`.
 * - NEVER reuses an older raw track's graph when a new raw track is configuring!
 * - Coalesces overlapping `configure(sameRawTrack, sameMode)` calls onto the single in-flight Promise
 *   so lobby mic switch -> immediate Join awaits and receives the exact live processed track for the new mic!
 */
export class MicAudioProcessor {
  private readonly workletUrl: string;
  private readonly wasmUrl: string;
  private readonly onStatusChange?: (status: AudioProcessingRuntimeStatus) => void;

  private activeGraph: OwnedAudioGraph | null = null;
  private boundRawTrack: MediaStreamTrack | null = null;
  private inFlightConfigure: InFlightConfigureEntry | null = null;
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
    const tr = this.activeGraph?.track ?? null;
    if (tr && tr.readyState === "live" && this.status.effectiveMode === "strong") {
      return tr;
    }
    return this.boundRawTrack;
  }

  public get committedSourceRawTrack(): MediaStreamTrack | null {
    return this.activeGraph?.sourceRawTrack ?? this.boundRawTrack;
  }

  public setMuted(muted: boolean): void {
    this.muted = muted;
    if (this.activeGraph?.gain) {
      try {
        this.activeGraph.gain.gain.value = muted ? 0 : 1;
      } catch {
        // ignore
      }
    }
    if (this.activeGraph?.track) {
      this.activeGraph.track.enabled = !muted;
    }
    if (this.boundRawTrack) {
      this.boundRawTrack.enabled = !muted;
    }
    if (this.activeGraph?.worklet) {
      try {
        this.activeGraph.worklet.port.postMessage({ type: "mute", muted });
        if (muted) {
          this.activeGraph.worklet.port.postMessage({ type: "clear" });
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
      // ignore
    }
  }

  private replaceActiveGraph(next: OwnedAudioGraph | null): void {
    const prev = this.activeGraph;
    this.activeGraph = next;
    if (prev && prev !== next) {
      disposeOwnedGraph(prev);
    }
  }

  public configure(
    rawStream: MediaStream | null,
    requestedMode: NoiseSuppressionMode,
    options?: { isMuted?: boolean }
  ): Promise<{ effectiveTrack: MediaStreamTrack | null; status: AudioProcessingRuntimeStatus }> {
    if (this.disposed) {
      return Promise.resolve({ effectiveTrack: null, status: this.runtimeStatus });
    }
    if (typeof options?.isMuted === "boolean") {
      this.muted = options.isMuted;
    }

    const rawTrack = rawStream?.getAudioTracks().find((tr) => tr.readyState === "live") ?? null;

    // A87-02 & A88-01 (v0.8.9): Coalesce onto an already in-flight configure for the EXACT SAME rawTrack & mode!
    // NEVER re-apply stale caller `options.isMuted` inside `.then()`: `setMuted()` updates `this.muted`
    // synchronously at any time during initialization, and `runConfigure()` applies the LATEST `this.muted`
    // atomically at commit time (and stale waiters after `stop()`/new `configure()` NEVER touch a newer graph).
    if (
      this.inFlightConfigure &&
      this.inFlightConfigure.rawTrack === rawTrack &&
      this.inFlightConfigure.mode === requestedMode
    ) {
      return this.inFlightConfigure.promise;
    }

    // A87-02 (v0.8.8): Fast-path reuse ONLY if `activeGraph.sourceRawTrack === rawTrack` & `mode` matches!
    if (
      rawTrack !== null &&
      this.activeGraph !== null &&
      this.activeGraph.sourceRawTrack === rawTrack &&
      this.activeGraph.mode === requestedMode &&
      this.status.effectiveMode === "strong" &&
      this.activeGraph.track &&
      this.activeGraph.track.readyState === "live"
    ) {
      this.setMuted(this.muted);
      return Promise.resolve({ effectiveTrack: this.activeGraph.track, status: this.runtimeStatus });
    }

    const mySeq = ++this.configureSeq;
    const workPromise = this.runConfigure(rawTrack, requestedMode, mySeq).finally(() => {
      if (this.inFlightConfigure?.seq === mySeq) {
        this.inFlightConfigure = null;
      }
    });
    this.inFlightConfigure = {
      rawTrack,
      mode: requestedMode,
      seq: mySeq,
      promise: workPromise,
    };
    return workPromise;
  }

  private async runConfigure(
    rawTrack: MediaStreamTrack | null,
    requestedMode: NoiseSuppressionMode,
    mySeq: number
  ): Promise<{ effectiveTrack: MediaStreamTrack | null; status: AudioProcessingRuntimeStatus }> {
    const isStale = (): boolean => this.disposed || this.configureSeq !== mySeq;

    if (!rawTrack) {
      this.boundRawTrack = null;
      this.replaceActiveGraph(null);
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

    if (requestedMode === "off" || requestedMode === "standard") {
      this.boundRawTrack = rawTrack;
      this.replaceActiveGraph(null);
      await this.tryApplyNativeNoiseSuppression(rawTrack, requestedMode === "standard");
      if (isStale()) {
        return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
      }
      rawTrack.enabled = !this.muted;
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

    const fallbackToStandard = async (
      localGraph: OwnedAudioGraph | null,
      reason: AudioFallbackReason,
      errorMsg?: string
    ) => {
      disposeOwnedGraph(localGraph);
      if (isStale()) {
        return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
      }
      this.boundRawTrack = rawTrack;
      this.replaceActiveGraph(null);
      await this.tryApplyNativeNoiseSuppression(rawTrack, true);
      if (isStale()) {
        return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
      }
      rawTrack.enabled = !this.muted;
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
      return fallbackToStandard(null, "audiocontext_unavailable");
    }
    if (typeof AudioWorkletNode === "undefined") {
      return fallbackToStandard(null, "worklet_unsupported");
    }

    await this.tryApplyNativeNoiseSuppression(rawTrack, false);
    if (isStale()) {
      return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
    }
    const preSettings = readTrackAudioSettings(rawTrack);
    if (preSettings.noiseSuppression === true) {
      return fallbackToStandard(null, "native_ns_disable_unsupported");
    }
    if (preSettings.noiseSuppression === null) {
      return fallbackToStandard(null, "native_ns_state_unknown");
    }

    const wasmBytes = await this.loadLocalWasmBytes();
    if (isStale()) {
      return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
    }
    if (!wasmBytes) {
      return fallbackToStandard(null, "wasm_unavailable", "Local RNNoise WASM binary is not bundled in this build.");
    }

    let localGraph: OwnedAudioGraph | null = null;
    try {
      const ctx = new AudioContext();
      localGraph = {
        ctx,
        sourceRawTrack: rawTrack,
        mode: requestedMode,
        generation: mySeq,
        source: null,
        worklet: null,
        gain: null,
        dest: null,
        track: null,
      };

      if (ctx.state === "suspended") {
        await ctx.resume().catch(() => {});
      }
      if (isStale()) {
        disposeOwnedGraph(localGraph);
        return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
      }
      if (ctx.state === "suspended") {
        return fallbackToStandard(localGraph, "audiocontext_suspended", "AudioContext remained suspended.");
      }

      await ctx.audioWorklet.addModule(this.workletUrl);
      if (isStale()) {
        disposeOwnedGraph(localGraph);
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

      localGraph.source = source;
      localGraph.worklet = node;
      localGraph.gain = gain;
      localGraph.dest = dest;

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
          } else if (msg?.type === "metrics" && this.activeGraph === localGraph) {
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

      if (isStale()) {
        disposeOwnedGraph(localGraph);
        return { effectiveTrack: this.effectiveAudioTrack, status: this.runtimeStatus };
      }
      if (!readyOk) {
        return fallbackToStandard(localGraph, "wasm_init_failed", "RNNoise WASM failed to initialize in AudioWorklet.");
      }

      const outTrack = dest.stream.getAudioTracks()[0] ?? null;
      if (!outTrack) {
        return fallbackToStandard(localGraph, "audiocontext_unavailable", "Audio destination produced no output track.");
      }
      // A88-01 (v0.8.9): Re-sync gain, track, rawTrack & worklet to the LATEST `this.muted` at commit time!
      gain.gain.value = this.muted ? 0 : 1;
      outTrack.enabled = !this.muted;
      rawTrack.enabled = !this.muted;
      try {
        node.port.postMessage({ type: "mute", muted: this.muted });
        if (this.muted) {
          node.port.postMessage({ type: "clear" });
        }
      } catch {
        // ignore
      }
      localGraph.track = outTrack;

      this.boundRawTrack = rawTrack;
      this.replaceActiveGraph(localGraph);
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
      return fallbackToStandard(localGraph, "wasm_init_failed", err instanceof Error ? err.message : String(err));
    }
  }

  public stop(): void {
    this.configureSeq += 1;
    this.inFlightConfigure = null;
    this.setMuted(true);
    this.replaceActiveGraph(null);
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

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.configureSeq += 1;
    this.inFlightConfigure = null;
    this.replaceActiveGraph(null);
    this.boundRawTrack = null;
    this.cachedWasmBytes = null;
  }
}
