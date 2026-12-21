export const HEADER_BYTES = 24;

export const MAGIC_MDXF = 0x4658444d; // "MDXF" (LE)
export const MAGIC_MDXA = 0x4158444d; // "MDXA" (LE)

export const FORMAT_RGBA8 = 4;
export const FORMAT_PCM_F32LE = 10;

export interface VideoFramePacket {
  kind: "video";
  timestampUs: number;
  width: number;
  height: number;
  formatCode: number;
  rgba: Uint8ClampedArray<ArrayBuffer>;
}

export interface AudioFramePacket {
  kind: "audio";
  timestampUs: number;
  sampleRate: number;
  channels: number;
  formatCode: number;
  pcmInterleaved: Float32Array<ArrayBuffer>;
}

export type ParsedMediaPacket = VideoFramePacket | AudioFramePacket;

export function toArrayBuffer(input: unknown): ArrayBuffer | null {
  if (input instanceof ArrayBuffer) {
    return input;
  }
  if (ArrayBuffer.isView(input)) {
    const view = input as ArrayBufferView;
    const copy = new Uint8Array(view.byteLength);
    copy.set(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    return copy.buffer;
  }
  if (Array.isArray(input)) {
    return Uint8Array.from(input).buffer;
  }
  return null;
}

export function parseMediaPacket(rawInput: unknown): ParsedMediaPacket | null {
  const buffer = toArrayBuffer(rawInput);
  if (!buffer || buffer.byteLength < HEADER_BYTES) {
    return null;
  }

  const dv = new DataView(buffer);
  const magic = dv.getUint32(0, true);
  const timestampUs = Number(dv.getBigUint64(4, true));
  const dimA = dv.getUint32(12, true);
  const dimB = dv.getUint32(16, true);
  const formatCode = dv.getUint32(20, true);
  const payloadBytes = buffer.byteLength - HEADER_BYTES;

  if (magic === MAGIC_MDXF) {
    if (formatCode !== FORMAT_RGBA8 || dimA === 0 || dimB === 0) {
      return null;
    }
    const expectedBytes = dimA * dimB * 4;
    if (payloadBytes < expectedBytes) {
      return null;
    }
    const rgba = new Uint8ClampedArray(buffer, HEADER_BYTES, expectedBytes);
    return {
      kind: "video",
      timestampUs,
      width: dimA,
      height: dimB,
      formatCode,
      rgba,
    };
  }

  if (magic === MAGIC_MDXA) {
    if (formatCode !== FORMAT_PCM_F32LE || dimA === 0 || dimB === 0) {
      return null;
    }
    if (payloadBytes === 0 || payloadBytes % 4 !== 0) {
      return null;
    }
    const pcmBuffer = buffer.slice(HEADER_BYTES);
    const pcmInterleaved = new Float32Array(pcmBuffer);
    return {
      kind: "audio",
      timestampUs,
      sampleRate: dimA,
      channels: dimB,
      formatCode,
      pcmInterleaved,
    };
  }

  return null;
}
