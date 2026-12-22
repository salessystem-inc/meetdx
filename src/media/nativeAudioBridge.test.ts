import { afterEach, describe, expect, it, vi } from "vitest";
import { NativeAudioBridge } from "./nativeAudioBridge";
import { NativeVideoBridge } from "./nativeVideoBridge";

const origAudioContext = globalThis.AudioContext;
const origOffscreenCanvas = globalThis.OffscreenCanvas;

afterEach(() => {
  Object.defineProperty(globalThis, "AudioContext", {
    value: origAudioContext,
    configurable: true,
    writable: true,
  });
  Object.defineProperty(globalThis, "OffscreenCanvas", {
    value: origOffscreenCanvas,
    configurable: true,
    writable: true,
  });
  delete (globalThis as unknown as { MediaStreamTrackGenerator?: unknown }).MediaStreamTrackGenerator;
  delete (globalThis as unknown as { VideoFrame?: unknown }).VideoFrame;
});

describe("NativeAudioBridge & NativeVideoBridge resource safety (P2-05)", () => {
  it("closes AudioContext immediately if audioWorklet.addModule() rejects during NativeAudioBridge.create()", async () => {
    const closeSpy = vi.fn(async () => {
      stateVal = "closed";
    });
    let stateVal = "running";

    Object.defineProperty(globalThis, "AudioContext", {
      value: class MockAudioContext {
        public get state() {
          return stateVal;
        }
        public resume = vi.fn(async () => {});
        public close = closeSpy;
        public audioWorklet = {
          addModule: vi.fn(async () => {
            throw new Error("Worklet module failed to load");
          }),
        };
      },
      configurable: true,
      writable: true,
    });

    await expect(NativeAudioBridge.create()).rejects.toThrow("Worklet module failed to load");
    expect(closeSpy).toHaveBeenCalledTimes(1);
    expect(stateVal).toBe("closed");
  });

  it("stops NativeVideoBridge track synchronously BEFORE awaiting generatorWriter.close()", async () => {
    const events: string[] = [];
    let releaseClose!: () => void;

    Object.defineProperty(globalThis, "OffscreenCanvas", {
      value: class MockOffscreenCanvas {
        public width: number;
        public height: number;
        constructor(w: number, h: number) {
          this.width = w;
          this.height = h;
        }
        getContext() {
          return { putImageData: vi.fn() };
        }
      },
      configurable: true,
      writable: true,
    });

    (globalThis as unknown as { VideoFrame: unknown }).VideoFrame = class MockVideoFrame {};
    (globalThis as unknown as { MediaStreamTrackGenerator: unknown }).MediaStreamTrackGenerator =
      class MockGenerator {
        public kind = "video";
        public stop = vi.fn(() => {
          events.push("track.stop");
        });
        public writable = {
          getWriter: () => ({
            write: vi.fn(async () => {}),
            close: vi.fn(
              () =>
                new Promise<void>((resolve) => {
                  events.push("writer.close.start");
                  releaseClose = () => {
                    events.push("writer.close.done");
                    resolve();
                  };
                })
            ),
          }),
        };
      };

    const bridge = new NativeVideoBridge(640, 360, 20);
    const disposePromise = bridge.dispose();

    // Even BEFORE writer.close() resolves, track.stop() MUST ALREADY have fired!
    expect(events).toEqual(["track.stop", "writer.close.start"]);

    releaseClose();
    await disposePromise;
    expect(events).toEqual(["track.stop", "writer.close.start", "writer.close.done"]);
  });
});
