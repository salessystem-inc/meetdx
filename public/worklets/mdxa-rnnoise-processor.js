/**
 * MeetDX v0.8.1 — Dedicated Microphone Noise Suppression AudioWorklet (RNNoise WASM Host)
 *
 * Separate from `mdxa-pcm-processor.js` (which handles screen-share system PCM in NativeAudioBridge).
 * - Never assumes WebAudio block size === 128.
 * - Uses exact fractional phase accumulators for BOTH upsampling (contextRate -> 48 kHz)
 *   and downsampling (48 kHz -> contextRate), preventing pitch shift and ring-buffer drift at 44.1 kHz.
 * - Requires ZERO SharedArrayBuffer / COOP / COEP headers.
 * - Enforces bounded ring buffers, NaN/Infinity/clipping protection, and immediate mute/clear flushing.
 * - Reports honest status (`ready` / `wasm_unavailable` / `wasm_init_failed`) — NEVER substitutes a noise gate!
 */

const RNNOISE_SAMPLE_RATE = 48000;
const MAX_RING_SAMPLES = 4800; // Hard cap: 100 ms @ 48 kHz to prevent unbounded latency buildup

class MeetDxRnnoiseProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.muted = false;
    this.wasmReady = false;
    this.wasmInstance = null;
    this.wasmFrameSize = 480;
    this.wasmStatePtr = 0;
    this.wasmInPtr = 0;
    this.wasmOutPtr = 0;
    this.inRing = new Float32Array(MAX_RING_SAMPLES);
    this.inHead = 0;
    this.inCount = 0;
    this.outRing = new Float32Array(MAX_RING_SAMPLES);
    this.outHead = 0;
    this.outCount = 0;
    this.frameScratch = new Float32Array(480);
    this.inResamplePhase = 0;
    this.inPrevSample = 0;
    this.outResamplePhase = 0;
    this.outPrevSample = 0;
    this.outCurrSample = 0;
    this.outPrimed = false;
    this.underruns = 0;
    this.overruns = 0;
    this.statTick = 0;

    this.port.onmessage = (ev) => {
      const msg = ev.data;
      if (!msg || typeof msg !== "object") return;
      if (msg.type === "clear") {
        this.clearBuffers();
        this.resetWasmState();
      } else if (msg.type === "mute") {
        const nextMuted = Boolean(msg.muted);
        const changed = nextMuted !== this.muted;
        this.muted = nextMuted;
        if (this.muted || changed) {
          this.clearBuffers();
          this.resetWasmState();
        }
      } else if (msg.type === "init_wasm") {
        void this.initWasm(msg.wasmBytes);
      } else if (msg.type === "dispose") {
        this.releaseWasmResources();
        this.clearBuffers();
      }
    };
  }

  clearBuffers() {
    this.inHead = 0;
    this.inCount = 0;
    this.outHead = 0;
    this.outCount = 0;
    this.inRing.fill(0);
    this.outRing.fill(0);
    this.inResamplePhase = 0;
    this.inPrevSample = 0;
    this.outResamplePhase = 0;
    this.outPrevSample = 0;
    this.outCurrSample = 0;
    this.outPrimed = false;
  }

  /**
   * A87-01 (v0.8.8): Resets internal RNNoise GRU/overlap-add history in-place on mute/clear
   * so unmuting into silence NEVER leaks pre-mute speech residuals!
   */
  resetWasmState() {
    if (!this.wasmReady || !this.wasmInstance || !this.wasmInstance.exports) return;
    const exp = this.wasmInstance.exports;
    try {
      if (this.wasmStatePtr && typeof exp.rnnoise_reset === "function") {
        exp.rnnoise_reset(this.wasmStatePtr);
      } else if (typeof exp.rnnoise_create === "function") {
        if (this.wasmStatePtr && typeof exp.rnnoise_destroy === "function") {
          exp.rnnoise_destroy(this.wasmStatePtr);
        }
        this.wasmStatePtr = exp.rnnoise_create(0);
      }
    } catch {
      // ignore
    }
  }

  releaseWasmResources() {
    if (this.wasmInstance && this.wasmInstance.exports) {
      const exp = this.wasmInstance.exports;
      const freeFn = typeof exp.rnnoise_free === "function" ? exp.rnnoise_free : exp.free;
      try {
        if (typeof freeFn === "function") {
          if (this.wasmInPtr) freeFn(this.wasmInPtr);
          if (this.wasmOutPtr) freeFn(this.wasmOutPtr);
        }
        if (this.wasmStatePtr && typeof exp.rnnoise_destroy === "function") {
          exp.rnnoise_destroy(this.wasmStatePtr);
        }
      } catch {
        // ignore cleanup errors on dispose
      }
    }
    this.wasmStatePtr = 0;
    this.wasmInPtr = 0;
    this.wasmOutPtr = 0;
    this.wasmReady = false;
    this.wasmInstance = null;
  }

  async initWasm(wasmBytes) {
    if (!wasmBytes) {
      this.wasmReady = false;
      this.port.postMessage({ type: "status", ready: false, reason: "wasm_unavailable" });
      return;
    }
    try {
      this.releaseWasmResources();
      const compiled = await WebAssembly.instantiate(wasmBytes, {});
      const exp = compiled.instance.exports;
      const allocFn = typeof exp.rnnoise_alloc === "function" ? exp.rnnoise_alloc : exp.malloc;
      if (
        typeof exp.rnnoise_create !== "function" ||
        typeof exp.rnnoise_process_frame !== "function" ||
        typeof allocFn !== "function" ||
        !(exp.memory instanceof WebAssembly.Memory)
      ) {
        this.wasmReady = false;
        this.port.postMessage({ type: "status", ready: false, reason: "wasm_init_failed" });
        return;
      }
      const frameSize =
        typeof exp.rnnoise_get_frame_size === "function"
          ? Math.max(120, Math.min(2048, Number(exp.rnnoise_get_frame_size()) || 480))
          : 480;
      this.wasmFrameSize = frameSize;
      this.frameScratch = new Float32Array(frameSize);
      this.wasmStatePtr = exp.rnnoise_create(0);
      this.wasmInPtr = allocFn(frameSize * 4);
      this.wasmOutPtr = allocFn(frameSize * 4);
      if (!this.wasmStatePtr || !this.wasmInPtr || !this.wasmOutPtr) {
        this.wasmReady = false;
        this.port.postMessage({ type: "status", ready: false, reason: "wasm_init_failed" });
        return;
      }
      this.wasmInstance = compiled.instance;
      this.wasmReady = true;
      this.port.postMessage({
        type: "status",
        ready: true,
        frameSize,
        sampleRate: RNNOISE_SAMPLE_RATE,
      });
    } catch (err) {
      this.wasmReady = false;
      this.port.postMessage({
        type: "status",
        ready: false,
        reason: "wasm_init_failed",
        error: err && err.message ? err.message : String(err),
      });
    }
  }

  pushIn(sample) {
    const clean = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
    if (this.inCount >= MAX_RING_SAMPLES) {
      this.inHead = (this.inHead + 1) % MAX_RING_SAMPLES;
      this.inCount -= 1;
      this.overruns += 1;
    }
    const tail = (this.inHead + this.inCount) % MAX_RING_SAMPLES;
    this.inRing[tail] = clean;
    this.inCount += 1;
  }

  pushOut(sample) {
    const clean = Number.isFinite(sample) ? Math.max(-1, Math.min(1, sample)) : 0;
    if (this.outCount >= MAX_RING_SAMPLES) {
      this.outHead = (this.outHead + 1) % MAX_RING_SAMPLES;
      this.outCount -= 1;
      this.overruns += 1;
    }
    const tail = (this.outHead + this.outCount) % MAX_RING_SAMPLES;
    this.outRing[tail] = clean;
    this.outCount += 1;
  }

  popOut() {
    if (this.outCount === 0) {
      this.underruns += 1;
      return 0;
    }
    const val = this.outRing[this.outHead];
    this.outHead = (this.outHead + 1) % MAX_RING_SAMPLES;
    this.outCount -= 1;
    return val;
  }

  processPendingFrames() {
    const exp = this.wasmInstance.exports;
    const fSize = this.wasmFrameSize;
    while (this.inCount >= fSize) {
      for (let i = 0; i < fSize; i += 1) {
        const s = this.inRing[this.inHead];
        this.inHead = (this.inHead + 1) % MAX_RING_SAMPLES;
        this.inCount -= 1;
        // Xiph RNNoise expects 16-bit PCM amplitude scale (-32768..32767) in float32
        this.frameScratch[i] = s * 32768;
      }
      const memF32 = new Float32Array(exp.memory.buffer);
      memF32.set(this.frameScratch, this.wasmInPtr >> 2);
      exp.rnnoise_process_frame(this.wasmStatePtr, this.wasmOutPtr, this.wasmInPtr);
      const outView = new Float32Array(exp.memory.buffer, this.wasmOutPtr, fSize);
      for (let i = 0; i < fSize; i += 1) {
        this.pushOut(outView[i] / 32768);
      }
    }
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const output = outputs[0];
    if (!output || output.length === 0) return true;
    const outCh0 = output[0];
    const blockLen = outCh0.length;

    if (this.muted || !input || input.length === 0 || !input[0]) {
      for (let ch = 0; ch < output.length; ch += 1) output[ch].fill(0);
      return true;
    }

    const inCh0 = input[0];
    // Safe honest passthrough ONLY before WASM finishes initializing (main thread falls back to standard if not ready!)
    if (!this.wasmReady || !this.wasmInstance) {
      for (let i = 0; i < blockLen; i += 1) {
        const s = Number.isFinite(inCh0[i]) ? Math.max(-1, Math.min(1, inCh0[i])) : 0;
        outCh0[i] = s;
      }
      for (let ch = 1; ch < output.length; ch += 1) output[ch].set(outCh0);
      return true;
    }

    if (sampleRate === RNNOISE_SAMPLE_RATE) {
      for (let i = 0; i < inCh0.length; i += 1) this.pushIn(inCh0[i]);
      this.processPendingFrames();
      for (let i = 0; i < blockLen; i += 1) outCh0[i] = this.popOut();
    } else {
      // Exact fractional linear resampler: context sampleRate -> 48 kHz
      const stepIn = sampleRate / RNNOISE_SAMPLE_RATE; // input samples consumed per 48 kHz output sample
      for (let i = 0; i < inCh0.length; i += 1) {
        const curr = Number.isFinite(inCh0[i]) ? Math.max(-1, Math.min(1, inCh0[i])) : 0;
        while (this.inResamplePhase < 1) {
          const interp = this.inPrevSample + (curr - this.inPrevSample) * this.inResamplePhase;
          this.pushIn(interp);
          this.inResamplePhase += stepIn;
        }
        this.inResamplePhase -= 1;
        this.inPrevSample = curr;
      }

      this.processPendingFrames();

      // Exact fractional linear resampler: 48 kHz -> context sampleRate (zero pitch shift / zero drift!)
      const stepOut = RNNOISE_SAMPLE_RATE / sampleRate; // 48 kHz samples consumed per context output sample
      for (let i = 0; i < blockLen; i += 1) {
        if (!this.outPrimed && this.outCount >= 2) {
          this.outPrevSample = this.popOut();
          this.outCurrSample = this.popOut();
          this.outPrimed = true;
          this.outResamplePhase = 0;
        }
        if (!this.outPrimed) {
          outCh0[i] = 0;
          this.underruns += 1;
          continue;
        }
        while (this.outResamplePhase >= 1) {
          this.outResamplePhase -= 1;
          this.outPrevSample = this.outCurrSample;
          this.outCurrSample = this.popOut();
        }
        outCh0[i] = this.outPrevSample + (this.outCurrSample - this.outPrevSample) * this.outResamplePhase;
        this.outResamplePhase += stepOut;
      }
    }

    for (let ch = 1; ch < output.length; ch += 1) output[ch].set(outCh0);

    this.statTick += 1;
    if (this.statTick >= 50) {
      this.statTick = 0;
      this.port.postMessage({
        type: "metrics",
        bufferFillSamples: this.inCount + this.outCount,
        underruns: this.underruns,
        overruns: this.overruns,
      });
    }
    return true;
  }
}

registerProcessor("mdxa-rnnoise-processor", MeetDxRnnoiseProcessor);
