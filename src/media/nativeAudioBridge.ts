import type { AudioFramePacket } from "./binaryProtocol";

export interface NativeAudioBridgeOptions {
  sampleRate?: number;
  channels?: number;
  workletUrl?: string;
  systemGain?: number;
  mixMicrophoneTrack?: MediaStreamTrack | null;
}

export class NativeAudioBridge {
  public readonly track: MediaStreamTrack;

  private readonly ctx: AudioContext;
  private readonly workletNode: AudioWorkletNode;
  private readonly systemGainNode: GainNode;
  private micSource: MediaStreamAudioSourceNode | null = null;
  private disposed = false;

  private constructor(
    ctx: AudioContext,
    workletNode: AudioWorkletNode,
    systemGainNode: GainNode,
    destination: MediaStreamAudioDestinationNode,
    micSource: MediaStreamAudioSourceNode | null
  ) {
    this.ctx = ctx;
    this.workletNode = workletNode;
    this.systemGainNode = systemGainNode;
    this.micSource = micSource;

    const audioTrack = destination.stream.getAudioTracks()[0];
    if (!audioTrack) {
      throw new Error("MediaStreamAudioDestinationNode did not produce an audio track");
    }
    this.track = audioTrack;
  }

  /**
   * P2-05 (v0.2.29): Guarantees AudioContext, intermediate nodes, and destination tracks are
   * cleanly closed/stopped if ANY step during initialization (resume, addModule, worklet, etc.) fails.
   */
  public static async create(
    options: NativeAudioBridgeOptions = {}
  ): Promise<NativeAudioBridge> {
    const sampleRate = options.sampleRate ?? 48_000;
    const channels = options.channels ?? 2;
    const workletUrl = options.workletUrl ?? "./worklets/mdxa-pcm-processor.js";

    const ctx = new AudioContext({
      sampleRate,
      latencyHint: "interactive",
    });

    let workletNode: AudioWorkletNode | null = null;
    let systemGainNode: GainNode | null = null;
    let destination: MediaStreamAudioDestinationNode | null = null;
    let micSource: MediaStreamAudioSourceNode | null = null;

    try {
      if (ctx.state === "suspended") {
        await ctx.resume();
      }

      await ctx.audioWorklet.addModule(workletUrl);

      workletNode = new AudioWorkletNode(ctx, "mdxa-pcm-processor", {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [channels],
        processorOptions: { channels },
      });

      systemGainNode = ctx.createGain();
      systemGainNode.gain.value = options.systemGain ?? 1.0;

      destination = ctx.createMediaStreamDestination();
      workletNode.connect(systemGainNode);
      systemGainNode.connect(destination);

      if (options.mixMicrophoneTrack) {
        micSource = ctx.createMediaStreamSource(
          new MediaStream([options.mixMicrophoneTrack])
        );
        micSource.connect(destination);
      }

      return new NativeAudioBridge(
        ctx,
        workletNode,
        systemGainNode,
        destination,
        micSource
      );
    } catch (err) {
      try {
        workletNode?.disconnect();
      } catch {
        // ignore
      }
      try {
        systemGainNode?.disconnect();
      } catch {
        // ignore
      }
      try {
        micSource?.disconnect();
      } catch {
        // ignore
      }
      if (destination) {
        for (const tr of destination.stream.getTracks()) {
          try {
            tr.stop();
          } catch {
            // ignore
          }
        }
      }
      try {
        await ctx.close();
      } catch {
        // ignore
      }
      throw err;
    }
  }

  public pushAudio(packet: AudioFramePacket): void {
    if (this.disposed) return;
    const buf = packet.pcmInterleaved.buffer;
    this.workletNode.port.postMessage(buf, [buf]);
  }

  public setSystemVolume(gain: number): void {
    if (this.disposed) return;
    this.systemGainNode.gain.setTargetAtTime(
      Math.max(0, Math.min(2, gain)),
      this.ctx.currentTime,
      0.02
    );
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;

    try {
      this.workletNode.port.postMessage({ type: "reset" });
    } catch {
      // ignore
    }
    try {
      this.workletNode.disconnect();
    } catch {
      // ignore
    }
    try {
      this.systemGainNode.disconnect();
    } catch {
      // ignore
    }
    if (this.micSource) {
      try {
        this.micSource.disconnect();
      } catch {
        // ignore
      }
      this.micSource = null;
    }

    try {
      this.track.stop();
    } catch {
      // ignore
    }
    try {
      await this.ctx.close();
    } catch {
      // ignore
    }
  }
}
