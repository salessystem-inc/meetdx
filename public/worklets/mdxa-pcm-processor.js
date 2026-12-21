/**
 * MeetDX MDXA PCM Ring Buffer AudioWorkletProcessor
 * Input: Float32LE interleaved PCM (Rust 20ms chunks)
 * Output: WebAudio 128-frame deinterleaved audio
 */
class MdxaPcmProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const opts = (options && options.processorOptions) || {};
    this.channels = Math.max(1, Math.min(2, opts.channels || 2));

    const maxFrames = Math.ceil(sampleRate * 0.25);
    this.capacitySamples = maxFrames * this.channels;
    this.ring = new Float32Array(this.capacitySamples);

    this.maxBufferedSamples = Math.ceil(sampleRate * 0.12) * this.channels;
    this.targetResumeSamples = Math.ceil(sampleRate * 0.04) * this.channels;

    this.readIndex = 0;
    this.writeIndex = 0;
    this.availableSamples = 0;

    this.port.onmessage = (event) => {
      const data = event.data;
      if (data instanceof ArrayBuffer) {
        this.enqueue(new Float32Array(data));
      } else if (data && data.type === "reset") {
        this.readIndex = 0;
        this.writeIndex = 0;
        this.availableSamples = 0;
      }
    };
  }

  enqueue(samples) {
    const len = samples.length;
    if (len === 0) return;

    const startOffset =
      len > this.capacitySamples ? len - this.capacitySamples : 0;

    for (let i = startOffset; i < len; i++) {
      this.ring[this.writeIndex] = samples[i];
      this.writeIndex = (this.writeIndex + 1) % this.capacitySamples;
      if (this.availableSamples < this.capacitySamples) {
        this.availableSamples++;
      } else {
        this.readIndex = (this.readIndex + 1) % this.capacitySamples;
      }
    }

    if (this.availableSamples > this.maxBufferedSamples) {
      const drop = this.availableSamples - this.targetResumeSamples;
      const alignedDrop = drop - (drop % this.channels);
      this.readIndex = (this.readIndex + alignedDrop) % this.capacitySamples;
      this.availableSamples -= alignedDrop;
    }
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || output.length === 0) {
      return true;
    }

    const outChannels = output.length;
    const frameCount = output[0].length;
    const neededSamples = frameCount * this.channels;

    if (this.availableSamples < neededSamples) {
      for (let ch = 0; ch < outChannels; ch++) {
        output[ch].fill(0);
      }
      return true;
    }

    if (this.channels === 2) {
      const left = output[0];
      const right = outChannels > 1 ? output[1] : null;
      for (let i = 0; i < frameCount; i++) {
        const l = this.ring[this.readIndex];
        this.readIndex = (this.readIndex + 1) % this.capacitySamples;
        const r = this.ring[this.readIndex];
        this.readIndex = (this.readIndex + 1) % this.capacitySamples;

        left[i] = l;
        if (right) {
          right[i] = r;
        }
      }
    } else {
      for (let i = 0; i < frameCount; i++) {
        const sample = this.ring[this.readIndex];
        this.readIndex = (this.readIndex + 1) % this.capacitySamples;
        for (let ch = 0; ch < outChannels; ch++) {
          output[ch][i] = sample;
        }
      }
    }

    this.availableSamples -= neededSamples;
    return true;
  }
}

registerProcessor("mdxa-pcm-processor", MdxaPcmProcessor);
