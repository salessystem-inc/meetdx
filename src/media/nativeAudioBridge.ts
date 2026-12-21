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

    if (ctx.state === "suspended") {
      await ctx.resume();
    }

    await ctx.audioWorklet.addModule(workletUrl);

    const workletNode = new AudioWorkletNode(ctx, "mdxa-pcm-processor", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [channels],
      processorOptions: { channels },
    });

    const systemGainNode = ctx.createGain();
    systemGainNode.gain.value = options.systemGain ?? 1.0;

    const destination = ctx.createMediaStreamDestination();
    workletNode.connect(systemGainNode);
    systemGainNode.connect(destination);

    let micSource: MediaStreamAudioSourceNode | null = null;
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

    this.workletNode.port.postMessage({ type: "reset" });
    this.workletNode.disconnect();
    this.systemGainNode.disconnect();
    if (this.micSource) {
      this.micSource.disconnect();
      this.micSource = null;
    }

    this.track.stop();
    await this.ctx.close();
  }
}
