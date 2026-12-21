import { describe, expect, it } from "vitest";
import { StreamingSha256, computeFileSha256Streaming } from "./sha256";

async function webCryptoSha256(bytes: Uint8Array): Promise<string> {
  const buf = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(buf).set(bytes);
  const digest = await crypto.subtle.digest("SHA-256", buf);
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

describe("StreamingSha256", () => {
  it("matches WebCrypto SHA-256 across empty, short, block-boundary, and multi-chunk inputs", async () => {
    const cases = [
      new Uint8Array(0),
      new TextEncoder().encode("abc"),
      new Uint8Array(55).fill(0x61),
      new Uint8Array(56).fill(0x62),
      new Uint8Array(64).fill(0x63),
      new Uint8Array(128).fill(0x64),
      new Uint8Array(100_007).map((_, i) => (i * 31 + 7) & 0xff),
    ];

    for (const payload of cases) {
      const expected = await webCryptoSha256(payload);

      // Single-shot update
      const h1 = new StreamingSha256();
      h1.update(payload);
      expect(h1.digestHex()).toBe(expected);

      // Irregular chunked updates
      const h2 = new StreamingSha256();
      const step = 137;
      for (let off = 0; off < payload.byteLength; off += step) {
        h2.update(payload.subarray(off, Math.min(off + step, payload.byteLength)));
      }
      expect(h2.digestHex()).toBe(expected);
    }
  });
  it("aborts streaming SHA-256 immediately when AbortSignal fires mid-read", async () => {
    const abortCtrl = new AbortController();
    let reads = 0;
    const chunk = new Uint8Array(1024 * 1024).buffer;
    const mockFile = {
      size: 5 * 1024 * 1024,
      slice() {
        return {
          arrayBuffer: async () => {
            reads += 1;
            if (reads === 2) {
              abortCtrl.abort();
            }
            return chunk;
          },
        };
      },
    } as unknown as File;

    await expect(
      computeFileSha256Streaming(mockFile, abortCtrl.signal)
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(reads).toBe(2);
  });
});
