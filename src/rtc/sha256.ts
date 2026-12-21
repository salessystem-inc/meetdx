/**
 * Zero-dependency incremental FIPS 180-4 SHA-256 implementation for streaming
 * large files (up to 512 MiB) in bounded chunks without loading the whole file into RAM.
 */
const K = new Uint32Array([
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
  private h0 = 0x6a09e667;
  private h1 = 0xbb67ae85;
  private h2 = 0x3c6ef372;
  private h3 = 0xa54ff53a;
  private h4 = 0x510e527f;
  private h5 = 0x9b05688c;
  private h6 = 0x1f83d9ab;
  private h7 = 0x5be0cd19;

  private readonly block = new Uint8Array(64);
  private readonly w = new Uint32Array(64);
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
      this.compress(this.block, 0);
      this.blockLen = 0;
      offset = need;
    }

    while (offset + 64 <= len) {
      this.compress(data, offset);
      offset += 64;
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
      this.compress(this.block, 0);
      this.block.fill(0, 0, 56);
    } else {
      this.block.fill(0, rem + 1, 56);
    }

    const dv = new DataView(this.block.buffer, this.block.byteOffset, 64);
    dv.setUint32(56, Number((bitLen >> 32n) & 0xffffffffn), false);
    dv.setUint32(60, Number(bitLen & 0xffffffffn), false);
    this.compress(this.block, 0);

    const words = [
      this.h0, this.h1, this.h2, this.h3,
      this.h4, this.h5, this.h6, this.h7,
    ];
    return words.map((v) => (v >>> 0).toString(16).padStart(8, "0")).join("");
  }

  private compress(buf: Uint8Array, offset: number): void {
    const w = this.w;
    for (let i = 0; i < 16; i++) {
      const j = offset + i * 4;
      w[i] =
        ((buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3]) >>> 0;
    }
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      const s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let a = this.h0;
    let b = this.h1;
    let c = this.h2;
    let d = this.h3;
    let e = this.h4;
    let f = this.h5;
    let g = this.h6;
    let h = this.h7;

    for (let i = 0; i < 64; i++) {
      const S1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    this.h0 = (this.h0 + a) >>> 0;
    this.h1 = (this.h1 + b) >>> 0;
    this.h2 = (this.h2 + c) >>> 0;
    this.h3 = (this.h3 + d) >>> 0;
    this.h4 = (this.h4 + e) >>> 0;
    this.h5 = (this.h5 + f) >>> 0;
    this.h6 = (this.h6 + g) >>> 0;
    this.h7 = (this.h7 + h) >>> 0;
  }
}

export const HASH_STREAM_SLICE_BYTES = 1024 * 1024; // 1 MiB bounded read window

/**
 * Computes SHA-256 of a File/Blob incrementally using at most 1 MiB of heap memory at a time.
 */
export async function computeFileSha256Streaming(file: File): Promise<string> {
  const hasher = new StreamingSha256();
  if (typeof file.slice === "function") {
    for (let offset = 0; offset < file.size; offset += HASH_STREAM_SLICE_BYTES) {
      const end = Math.min(offset + HASH_STREAM_SLICE_BYTES, file.size);
      const buf = await file.slice(offset, end).arrayBuffer();
      hasher.update(buf);
    }
    return hasher.digestHex();
  }
  const buf = await file.arrayBuffer();
  hasher.update(buf);
  return hasher.digestHex();
}
