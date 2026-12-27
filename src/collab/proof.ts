import { StreamingSha256 } from "../rtc/sha256";
import type { BoardShapeItem } from "./types";

/**
 * MeetDX v0.7.17 Collaboration Authorization — Fast Cryptographic Origin Proof Engine.
 * Zero external dependencies, synchronous ES2022 BigInt Schnorr signature over SECG secp256k1
 * (128-bit cryptographic security, 33-byte compressed pubkeys, 134-char signatures).
 *
 * Separates identity certification (`CertifiedPeerKey`: peerId -> publicKeyHex) from
 * time- and target-scoped manager authorization (`CertifiedManagerReceipt`), eliminating
 * revoked-cohost privilege retention (P1-01) and enabling per-shape creation proofs (P2-01).
 */

const P = 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn;
const N = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
const GX = 0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n;
const GY = 0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n;
const SQRT_EXP = (P + 1n) >> 2n;

type JacPoint = readonly [bigint, bigint, bigint];
const INF: JacPoint = [0n, 1n, 0n];
const G_JAC: JacPoint = [GX, GY, 1n];

const HEX_RE = /^[0-9a-f]+$/;
const textEncoder = new TextEncoder();

export interface CollabKeyPair {
  privateKeyHex: string;
  publicKeyHex: string;
}

/** Pure peer identity binding (NO sticky manager role flag!) */
export interface CertifiedPeerKey {
  peerId: string;
  publicKeyHex: string;
}

/** Time- and target-scoped server-certified (or authority-signed) manager operation receipt */
export interface CertifiedManagerReceipt {
  receiptId: string;
  roomId: string;
  targetId: string;
  actorPeerId: string;
  roleAtOp: "host" | "cohost" | "presenter";
  action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
  epoch: number;
  detail: string;
  authzEpoch: number;
  authorityProof?: string;
}

export function sha256HexSync(input: string): string {
  const h = new StreamingSha256();
  h.update(textEncoder.encode(input));
  return h.digestHex();
}

function modP(a: bigint): bigint {
  const r = a % P;
  return r >= 0n ? r : r + P;
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) result = (result * b) % mod;
    e >>= 1n;
    if (e > 0n) b = (b * b) % mod;
  }
  return result;
}

function jacDouble(pt: JacPoint): JacPoint {
  const [x1, y1, z1] = pt;
  if (z1 === 0n || y1 === 0n) return INF;
  const y1sq = (y1 * y1) % P;
  const s = (4n * x1 * y1sq) % P;
  const m = (3n * x1 * x1) % P;
  const x3 = modP(m * m - 2n * s);
  const y3 = modP(m * (s - x3) - 8n * ((y1sq * y1sq) % P));
  const z3 = (2n * y1 * z1) % P;
  return [x3, y3, z3];
}

function jacAdd(p1: JacPoint, p2: JacPoint): JacPoint {
  const [x1, y1, z1] = p1;
  const [x2, y2, z2] = p2;
  if (z1 === 0n) return p2;
  if (z2 === 0n) return p1;
  const z1sq = (z1 * z1) % P;
  const z2sq = (z2 * z2) % P;
  const u1 = (x1 * z2sq) % P;
  const u2 = (x2 * z1sq) % P;
  const s1 = (((y1 * z2sq) % P) * z2) % P;
  const s2 = (((y2 * z1sq) % P) * z1) % P;
  if (u1 === u2) {
    return s1 === s2 ? jacDouble(p1) : INF;
  }
  const h = modP(u2 - u1);
  const r = modP(s2 - s1);
  const h2 = (h * h) % P;
  const h3 = (h * h2) % P;
  const u1h2 = (u1 * h2) % P;
  const x3 = modP(r * r - h3 - 2n * u1h2);
  const y3 = modP(r * (u1h2 - x3) - s1 * h3);
  const z3 = (((h * z1) % P) * z2) % P;
  return [x3, y3, z3];
}

function jacToAffine(pt: JacPoint): readonly [bigint, bigint] | null {
  const [x, y, z] = pt;
  if (z === 0n) return null;
  const zinv = modPow(z, P - 2n, P);
  const zinv2 = (zinv * zinv) % P;
  return [(x * zinv2) % P, (((y * zinv2) % P) * zinv) % P];
}

// 4-bit windowed precomputed table for basepoint G (only 16 entries, 4x faster scalarMulG!)
const G_WINDOW_TABLE: JacPoint[][] = (() => {
  const tables: JacPoint[][] = [];
  let base: JacPoint = G_JAC;
  for (let w = 0; w < 64; w += 1) {
    const row: JacPoint[] = [INF];
    let acc: JacPoint = INF;
    for (let d = 1; d < 16; d += 1) {
      acc = jacAdd(acc, base);
      row.push(acc);
    }
    tables.push(row);
    base = jacDouble(jacDouble(jacDouble(jacDouble(base))));
  }
  return tables;
})();

function scalarMulG(k: bigint): JacPoint {
  let rem = ((k % N) + N) % N;
  let res: JacPoint = INF;
  for (let w = 0; w < 64 && rem > 0n; w += 1) {
    const nibble = Number(rem & 0xfn);
    if (nibble !== 0) {
      res = jacAdd(res, G_WINDOW_TABLE[w][nibble]);
    }
    rem >>= 4n;
  }
  return res;
}

function scalarMulPoint(k: bigint, pt: JacPoint): JacPoint {
  let rem = ((k % N) + N) % N;
  let res: JacPoint = INF;
  let addend: JacPoint = pt;
  while (rem > 0n) {
    if ((rem & 1n) === 1n) {
      res = jacAdd(res, addend);
    }
    addend = jacDouble(addend);
    rem >>= 1n;
  }
  return res;
}

function compressPoint(x: bigint, y: bigint): string {
  const prefix = (y & 1n) === 0n ? "02" : "03";
  return prefix + x.toString(16).padStart(64, "0");
}

function decompressPoint(hexPk: string): readonly [bigint, bigint] | null {
  if (hexPk.length !== 66 || !HEX_RE.test(hexPk)) return null;
  const prefix = hexPk.slice(0, 2);
  if (prefix !== "02" && prefix !== "03") return null;
  const x = BigInt("0x" + hexPk.slice(2));
  if (x >= P) return null;
  const rhs = modP(modPow(x, 3n, P) + 7n);
  let y = modPow(rhs, SQRT_EXP, P);
  if ((y * y) % P !== rhs) return null;
  const wantOdd = prefix === "03" ? 1n : 0n;
  if ((y & 1n) !== wantOdd) {
    y = P - y;
  }
  return [x, y];
}

function hashModN(msg: string): bigint {
  return BigInt("0x" + sha256HexSync(msg)) % N;
}

export function generateCollabKeyPair(deterministicSeed?: string): CollabKeyPair {
  let entropyHex: string;
  if (deterministicSeed !== undefined) {
    entropyHex = sha256HexSync(`meetdx-ec-keyseed-v2|${deterministicSeed}`);
  } else if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    entropyHex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  } else {
    entropyHex = sha256HexSync(`fallback|${Date.now()}|${Math.random()}|${Math.random()}`);
  }
  const d = (BigInt("0x" + entropyHex) % (N - 1n)) + 1n;
  const aff = jacToAffine(scalarMulG(d));
  if (!aff) throw new Error("Invalid generated keypair");
  return {
    privateKeyHex: d.toString(16).padStart(64, "0"),
    publicKeyHex: compressPoint(aff[0], aff[1]),
  };
}

/**
 * P2-01 (v0.7.17): Deterministic content digest of a shape's immutable creation fields,
 * quantized identically to `compact_v1` so proofs remain 100% valid across compact chunk roundtrips!
 */
export function computeShapeContentDigest(sh: Pick<
  BoardShapeItem,
  "id" | "pageId" | "originPageId" | "authorPeerId" | "tool" | "color" | "width" | "opacity" | "points" | "text" | "boardEpoch"
>): string {
  const qPts: number[] = new Array(sh.points.length * 2);
  for (let i = 0; i < sh.points.length; i += 1) {
    qPts[i * 2] = Math.round(Math.min(1, Math.max(0, sh.points[i].x)) * 10000);
    qPts[i * 2 + 1] = Math.round(Math.min(1, Math.max(0, sh.points[i].y)) * 10000);
  }
  const w = Math.round(sh.width * 100000);
  const op = Math.round(sh.opacity * 100);
  // P2-03 (v0.7.19): Bind signature strictly to immutable `originPageId ?? pageId` so frontier migration keeps proof valid!
  const immutableOriginPageId = sh.originPageId || sh.pageId;
  const raw = `${sh.id}|${immutableOriginPageId}|${sh.authorPeerId}|${sh.boardEpoch ?? 1}|${sh.tool}|${sh.color}|${w}|${op}|${sh.text ?? ""}|${qPts.join(",")}`;
  return sha256HexSync(raw).slice(0, 32);
}

export function buildCanonicalCollabProofPayload(params: {
  roomId: string;
  targetId: string;
  actorPeerId: string;
  roleAtOp: "manager" | "author";
  epoch: number;
  action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate" | "shape_create";
  detail: string;
}): string {
  return `meetdx-collab-proof-v2|room=${params.roomId}|target=${params.targetId}|actor=${params.actorPeerId}|role=${params.roleAtOp}|epoch=${params.epoch}|action=${params.action}|detail=${params.detail}`;
}

export function buildCanonicalManagerReceiptKey(params: {
  roomId: string;
  targetId: string;
  actorPeerId: string;
  action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
  epoch: number;
  detail: string;
}): string {
  return `rcpt|${params.roomId}|${params.targetId}|${params.actorPeerId}|${params.action}|${params.epoch}|${params.detail}`;
}

export function buildCanonicalAuthorityReceiptPayload(receipt: Omit<CertifiedManagerReceipt, "authorityProof">): string {
  return `meetdx-authority-receipt-v1|id=${receipt.receiptId}|room=${receipt.roomId}|target=${receipt.targetId}|actor=${receipt.actorPeerId}|role=${receipt.roleAtOp}|action=${receipt.action}|epoch=${receipt.epoch}|authz=${receipt.authzEpoch}|detail=${receipt.detail}`;
}

export function signCollabProof(keyPair: CollabKeyPair, canonicalPayload: string): string {
  const d = BigInt("0x" + keyPair.privateKeyHex);
  const pk = keyPair.publicKeyHex.toLowerCase();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const kHash = sha256HexSync(`meetdx-ec-nonce-v2|${attempt}|${keyPair.privateKeyHex}|${canonicalPayload}`);
    const k = (BigInt("0x" + kHash) % (N - 1n)) + 1n;
    const aff = jacToAffine(scalarMulG(k));
    if (!aff) continue;
    const rComp = compressPoint(aff[0], aff[1]);
    const e = hashModN(`meetdx-ec-schnorr-v2|${rComp}|${pk}|${canonicalPayload}`);
    const s = (k + e * d) % N;
    if (s > 0n) {
      return `v2.${rComp}.${s.toString(16).padStart(64, "0")}`;
    }
  }
  throw new Error("Failed to generate non-zero EC Schnorr proof");
}

const VERIFY_CACHE_MAX = 8192;
const verifyTrueCache = new Set<string>();

export function verifyCollabProof(
  publicKeyHex: string,
  canonicalPayload: string,
  proof: string | undefined
): boolean {
  if (!publicKeyHex || !proof || typeof proof !== "string") return false;
  const pk = publicKeyHex.toLowerCase();
  if (pk.length !== 66 || !HEX_RE.test(pk)) return false;

  const cacheKey = `${pk}|${canonicalPayload}|${proof}`;
  if (verifyTrueCache.has(cacheKey)) return true;

  const parts = proof.split(".");
  if (parts.length !== 3 || parts[0] !== "v2") return false;
  const [, rComp, sHex] = parts;
  if (rComp.length !== 66 || sHex.length !== 64 || !HEX_RE.test(rComp) || !HEX_RE.test(sHex)) {
    return false;
  }

  const qPt = decompressPoint(pk);
  const rPt = decompressPoint(rComp);
  if (!qPt || !rPt) return false;
  const s = BigInt("0x" + sHex);
  if (s <= 0n || s >= N) return false;

  const e = hashModN(`meetdx-ec-schnorr-v2|${rComp}|${pk}|${canonicalPayload}`);
  const lhs = jacToAffine(scalarMulG(s));
  const rhs = jacToAffine(jacAdd([rPt[0], rPt[1], 1n], scalarMulPoint(e, [qPt[0], qPt[1], 1n])));
  if (!lhs || !rhs || lhs[0] !== rhs[0] || lhs[1] !== rhs[1]) return false;

  if (verifyTrueCache.size >= VERIFY_CACHE_MAX) {
    const oldest = verifyTrueCache.values().next().value;
    if (oldest) verifyTrueCache.delete(oldest);
  }
  verifyTrueCache.add(cacheKey);
  return true;
}

export function issueSignedAuthorityReceipt(
  authorityKeyPair: CollabKeyPair,
  receipt: Omit<CertifiedManagerReceipt, "authorityProof">
): CertifiedManagerReceipt {
  const payload = buildCanonicalAuthorityReceiptPayload(receipt);
  return {
    ...receipt,
    authorityProof: signCollabProof(authorityKeyPair, payload),
  };
}

export function verifySignedAuthorityReceipt(
  authorityPublicKeyHex: string,
  receipt: CertifiedManagerReceipt
): boolean {
  if (!authorityPublicKeyHex || !receipt.authorityProof) return false;
  const payload = buildCanonicalAuthorityReceiptPayload(receipt);
  return verifyCollabProof(authorityPublicKeyHex, payload, receipt.authorityProof);
}
