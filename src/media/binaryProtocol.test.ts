import { describe, expect, it } from "vitest";
import {
  FORMAT_PCM_F32LE,
  FORMAT_RGBA8,
  HEADER_BYTES,
  parseMediaPacket,
} from "./binaryProtocol";

function buildPacket(
  magicAscii: string,
  timestampUs: bigint,
  dimA: number,
  dimB: number,
  formatCode: number,
  payload: Uint8Array
): ArrayBuffer {
  const buf = new ArrayBuffer(HEADER_BYTES + payload.byteLength);
  const view = new DataView(buf);
  const bytes = new Uint8Array(buf);

  for (let i = 0; i < 4; i++) {
    bytes[i] = magicAscii.charCodeAt(i);
  }
  view.setBigUint64(4, timestampUs, true);
  view.setUint32(12, dimA, true);
  view.setUint32(16, dimB, true);
  view.setUint32(20, formatCode, true);
  bytes.set(payload, HEADER_BYTES);
  return buf;
}

describe("binaryProtocol", () => {
  it("parses MDXF RGBA8 video packet without copying pixel buffer", () => {
    const pixels = new Uint8Array([255, 0, 128, 255, 10, 20, 30, 255]);
    const raw = buildPacket("MDXF", 123456n, 2, 1, FORMAT_RGBA8, pixels);

    const parsed = parseMediaPacket(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe("video");
    if (parsed?.kind === "video") {
      expect(parsed.timestampUs).toBe(123456);
      expect(parsed.width).toBe(2);
      expect(parsed.height).toBe(1);
      expect(Array.from(parsed.rgba)).toEqual([255, 0, 128, 255, 10, 20, 30, 255]);
    }
  });

  it("parses MDXA 48kHz Float32LE PCM audio packet into detached Float32Array", () => {
    const samples = new Float32Array([0.25, -0.25, 0.5, -0.5]);
    const raw = buildPacket(
      "MDXA",
      987654n,
      48000,
      2,
      FORMAT_PCM_F32LE,
      new Uint8Array(samples.buffer)
    );

    const parsed = parseMediaPacket(raw);
    expect(parsed).not.toBeNull();
    expect(parsed?.kind).toBe("audio");
    if (parsed?.kind === "audio") {
      expect(parsed.sampleRate).toBe(48000);
      expect(parsed.channels).toBe(2);
      expect(parsed.pcmInterleaved.length).toBe(4);
      expect(parsed.pcmInterleaved[0]).toBeCloseTo(0.25);
      expect(parsed.pcmInterleaved[1]).toBeCloseTo(-0.25);
      expect(parsed.pcmInterleaved.byteOffset).toBe(0);
    }
  });

  it("rejects truncated or corrupted packets safely", () => {
    const shortBuf = new ArrayBuffer(12);
    expect(parseMediaPacket(shortBuf)).toBeNull();

    const truncatedVideo = buildPacket(
      "MDXF",
      1n,
      100,
      100,
      FORMAT_RGBA8,
      new Uint8Array(16)
    );
    expect(parseMediaPacket(truncatedVideo)).toBeNull();
  });
});
