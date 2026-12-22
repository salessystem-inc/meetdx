import type { VideoFramePacket } from "./binaryProtocol";

interface MediaStreamTrackGeneratorLike extends MediaStreamTrack {
  readonly writable: WritableStream<VideoFrame>;
}

interface GlobalWebCodecsLike {
  MediaStreamTrackGenerator?: new (init: {
    kind: "video" | "audio";
  }) => MediaStreamTrackGeneratorLike;
  VideoFrame?: typeof VideoFrame;
}

export class NativeVideoBridge {
  public readonly track: MediaStreamTrack;

  private offscreen: OffscreenCanvas;
  private offscreenCtx: OffscreenCanvasRenderingContext2D;

  private generatorWriter: WritableStreamDefaultWriter<VideoFrame> | null = null;
  private writingFrame = false;
  private pendingPacket: VideoFramePacket | null = null;

  private sinkCanvas: HTMLCanvasElement | null = null;
  private sinkBitmapCtx: ImageBitmapRenderingContext | null = null;

  private disposed = false;

  constructor(initialWidth: number, initialHeight: number, targetFps: number) {
    const w = Math.max(2, initialWidth);
    const h = Math.max(2, initialHeight);

    this.offscreen = new OffscreenCanvas(w, h);
    const ctx = this.offscreen.getContext("2d", {
      alpha: false,
      desynchronized: true,
    });
    if (!ctx) {
      throw new Error("Failed to acquire OffscreenCanvas 2D context");
    }
    this.offscreenCtx = ctx;

    const g = globalThis as unknown as GlobalWebCodecsLike;
    if (
      typeof g.MediaStreamTrackGenerator === "function" &&
      typeof g.VideoFrame === "function"
    ) {
      const generator = new g.MediaStreamTrackGenerator({ kind: "video" });
      this.generatorWriter = generator.writable.getWriter();
      this.track = generator;
    } else {
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const bitmapCtx = canvas.getContext("bitmaprenderer");
      if (!bitmapCtx) {
        throw new Error("Failed to acquire ImageBitmapRenderingContext");
      }
      this.sinkCanvas = canvas;
      this.sinkBitmapCtx = bitmapCtx;

      const stream = canvas.captureStream(targetFps);
      const videoTrack = stream.getVideoTracks()[0];
      if (!videoTrack) {
        throw new Error("canvas.captureStream() did not produce a video track");
      }
      this.track = videoTrack;
    }
  }

  public pushFrame(packet: VideoFramePacket): void {
    if (this.disposed) return;

    if (this.generatorWriter) {
      if (this.writingFrame) {
        this.pendingPacket = packet;
        return;
      }
      this.writeWebCodecsFrame(packet);
      return;
    }

    this.drawToOffscreen(packet);
    if (this.sinkBitmapCtx) {
      const bitmap = this.offscreen.transferToImageBitmap();
      this.sinkBitmapCtx.transferFromImageBitmap(bitmap);
    }
  }

  private drawToOffscreen(packet: VideoFramePacket): void {
    if (
      this.offscreen.width !== packet.width ||
      this.offscreen.height !== packet.height
    ) {
      this.offscreen.width = packet.width;
      this.offscreen.height = packet.height;
      if (this.sinkCanvas) {
        this.sinkCanvas.width = packet.width;
        this.sinkCanvas.height = packet.height;
      }
    }
    const imageData = new ImageData(packet.rgba, packet.width, packet.height);
    this.offscreenCtx.putImageData(imageData, 0, 0);
  }

  private writeWebCodecsFrame(packet: VideoFramePacket): void {
    if (!this.generatorWriter || this.disposed) return;
    this.writingFrame = true;
    this.drawToOffscreen(packet);

    const frame = new VideoFrame(this.offscreen, {
      timestamp: packet.timestampUs,
    });
    this.generatorWriter
      .write(frame)
      .catch(() => {
        // ignore write errors during shutdown
      })
      .finally(() => {
        frame.close();
        this.writingFrame = false;
        const next = this.pendingPacket;
        this.pendingPacket = null;
        if (next && !this.disposed) {
          this.writeWebCodecsFrame(next);
        }
      });
  }

  public async dispose(): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    this.pendingPacket = null;

    // P2-05 (v0.2.29): Stop track synchronously FIRST so capture stops immediately even if writer.close() stalls
    try {
      this.track.stop();
    } catch {
      // ignore
    }

    const writer = this.generatorWriter;
    this.generatorWriter = null;
    if (writer) {
      try {
        await writer.close();
      } catch {
        // ignore
      }
    }

    this.sinkBitmapCtx = null;
    this.sinkCanvas = null;
  }
}
