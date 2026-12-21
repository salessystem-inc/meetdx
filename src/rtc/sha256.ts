/**
 * Zero-dependency incremental FIPS 180-4 SHA-256 implementation for streaming
 * large files (up to 512 MiB) in bounded chunks without loading the whole file into RAM.
 * Uses Int32Array + batched block compression for fast V8/WebKit/SpiderMonkey JIT execution.
 */
const K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class StreamingSha256 {
  private h0 = 0x6a09e667 | 0;
  private h1 = 0xbb67ae85 | 0;
  private h2 = 0x3c6ef372 | 0;
  private h3 = 0xa54ff53a | 0;
  private h4 = 0x510e527f | 0;
  private h5 = 0x9b05688c | 0;
  private h6 = 0x1f83d9ab | 0;
  private h7 = 0x5be0cd19 | 0;

  private readonly block = new Uint8Array(64);
  private readonly w = new Int32Array(64);
  private blockLen = 0;
  private totalBytes = 0;
  private finished = false;

  public update(chunk: Uint8Array | ArrayBuffer): void {
    if (this.finished) {
      throw new Error("StreamingSha256 already finalized");
    }
    const data = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
    const len = data.byteLength;
    if (len === 0) return;

    this.totalBytes += len;
    let offset = 0;

    if (this.blockLen > 0) {
      const need = 64 - this.blockLen;
      if (len < need) {
        this.block.set(data, this.blockLen);
        this.blockLen += len;
        return;
      }
      this.block.set(data.subarray(0, need), this.blockLen);
      this.compressBlocks(this.block, 0, 64);
      this.blockLen = 0;
      offset = need;
    }

    const fullEnd = len - ((len - offset) & 63);
    if (fullEnd > offset) {
      this.compressBlocks(data, offset, fullEnd);
      offset = fullEnd;
    }

    if (offset < len) {
      const rem = len - offset;
      this.block.set(data.subarray(offset), 0);
      this.blockLen = rem;
    }
  }

  public digestHex(): string {
    if (this.finished) {
      throw new Error("StreamingSha256 already finalized");
    }
    this.finished = true;

    const bitLen = BigInt(this.totalBytes) * 8n;
    const rem = this.blockLen;
    this.block[rem] = 0x80;

    if (rem + 1 > 56) {
      this.block.fill(0, rem + 1, 64);
      this.compressBlocks(this.block, 0, 64);
      this.block.fill(0, 0, 56);
    } else {
      this.block.fill(0, rem + 1, 56);
    }

    const dv = new DataView(this.block.buffer, this.block.byteOffset, 64);
    dv.setUint32(56, Number((bitLen >> 32n) & 0xffffffffn), false);
    dv.setUint32(60, Number(bitLen & 0xffffffffn), false);
    this.compressBlocks(this.block, 0, 64);

    const words = [
      this.h0, this.h1, this.h2, this.h3,
      this.h4, this.h5, this.h6, this.h7,
    ];
    return words.map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
  }

  private compressBlocks(buf: Uint8Array, start: number, end: number): void {
    const w = this.w;
    let h0 = this.h0;
    let h1 = this.h1;
    let h2 = this.h2;
    let h3 = this.h3;
    let h4 = this.h4;
    let h5 = this.h5;
    let h6 = this.h6;
    let h7 = this.h7;

    for (let offset = start; offset < end; offset += 64) {
      for (let i = 0; i < 16; i++) {
        const j = offset + (i << 2);
        w[i] =
          (buf[j] << 24) |
          (buf[j + 1] << 16) |
          (buf[j + 2] << 8) |
          buf[j + 3];
      }
      for (let i = 16; i < 64; i++) {
        const x = w[i - 15];
        const y = w[i - 2];
        const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
        const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
        w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
      }

      let a = h0;
      let b = h1;
      let c = h2;
      let d = h3;
      let e = h4;
      let f = h5;
      let g = h6;
      let h = h7;

      for (let i = 0; i < 64; i++) {
        const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
        const ch = (e & f) ^ (~e & g);
        const temp1 = (h + S1 + ch + K[i] + w[i]) | 0;
        const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const temp2 = (S0 + maj) | 0;

        h = g;
        g = f;
        f = e;
        e = (d + temp1) | 0;
        d = c;
        c = b;
        b = a;
        a = (temp1 + temp2) | 0;
      }

      h0 = (h0 + a) | 0;
      h1 = (h1 + b) | 0;
      h2 = (h2 + c) | 0;
      h3 = (h3 + d) | 0;
      h4 = (h4 + e) | 0;
      h5 = (h5 + f) | 0;
      h6 = (h6 + g) | 0;
      h7 = (h7 + h) | 0;
    }

    this.h0 = h0;
    this.h1 = h1;
    this.h2 = h2;
    this.h3 = h3;
    this.h4 = h4;
    this.h5 = h5;
    this.h6 = h6;
    this.h7 = h7;
  }
}

export const HASH_STREAM_SLICE_BYTES = 1024 * 1024; // 1 MiB bounded read window

/**
 * Computes SHA-256 of a File/Blob incrementally using at most 1 MiB of heap memory at a time.
 */
function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("SHA-256 computation aborted", "AbortError");
  }
}

export async function computeFileSha256Streaming(
  file: File,
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  const hasher = new StreamingSha256();
  if (typeof file.slice === "function") {
    for (let offset = 0; offset < file.size; offset += HASH_STREAM_SLICE_BYTES) {
      throwIfAborted(signal);
      const end = Math.min(offset + HASH_STREAM_SLICE_BYTES, file.size);
      const buf = await file.slice(offset, end).arrayBuffer();
      throwIfAborted(signal);
      hasher.update(buf);
    }
    throwIfAborted(signal);
    return hasher.digestHex();
  }
  const buf = await file.arrayBuffer();
  throwIfAborted(signal);
  hasher.update(buf);
  return hasher.digestHex();
}
