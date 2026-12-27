import { StreamingSha256 } from "../rtc/sha256";

/**
 * MeetDX v0.7.14 Collaboration Trust — Cryptographic Origin Proof Engine.
 * Zero external dependencies, synchronous ES2022 BigInt Schnorr signature over
 * IETF RFC 5114 Section 2.3 (2048-bit MODP Group with 256-bit Prime Order Subgroup).
 *
 * Public keys and roles are certified by the self-hosted PHP/SQLite signaling server
 * (`room_collab_keys`), enabling any participant to cryptographically verify relayed
 * manager or author operations even after the original peer has departed (P1-01).
 */

const P = BigInt(
  "0x" +
    "87A8E61DB4B6663CFFBBD19C651959998CEEF608660DD0F2" +
    "5D2CEED4435E3B00E00DF8F1D61957D4FAF7DF4561B2AA30" +
    "16C3D91134096FAA3BF4296D830E9A7C209E0C6497517ABD" +
    "5A8A9D306BCF67ED91F9E6725B4758C022E0B1EF4275BF7B" +
    "6C5BFC11D45F9088B941F54EB1E59BB8BC39A0BF12307F5C" +
    "4FDB70C581B23F76B63ACAE1CAA6B7902D52526735488A0E" +
    "F13C6D9A51BFA4AB3AD8347796524D8EF6A167B5A41825D9" +
    "67E144E5140564251CCACB83E6B486F6B3CA3F7971506026" +
    "C0B857F689962856DED4010ABD0BE621C3A3960A54E710C3" +
    "75F26375D7014103A4B54330C198AF126116D2276E11715F" +
    "693877FAD7EF09CADB094AE91E1A1597"
);

const Q = BigInt(
  "0x8CF83642A709A097B447997640129DA299B1A47D1EB3750BA308B0FE64F5FBD3"
);

const G = BigInt(
  "0x" +
    "3FB32C9B73134D0B2E77506660EDBD484CA7B18F21EF2054" +
    "07F4793A1A0BA12510DBC15077BE463FFF4FED4AAC0BB555" +
    "BE3A6C1B0C6B47B1BC3773BF7E8C6F62901228F8C28CBB18" +
    "A55AE31341000A650196F931C77A57F2DDF463E5E9EC144B" +
    "777DE62AAAB8A8628AC376D282D6ED3864E67982428EBC83" +
    "1D14348F6F2F9193B5045AF2767164E1DFC967C1FB3F2E55" +
    "A4BD1BFFE83B9C80D052B985D182EA0ADB2A3B7313D3FE14" +
    "C8484B1E052588B9B7D2BBD2DF016199ECD06E1557CD0915" +
    "B3353BBB64E0EC377FD028370DF92B52C7891428CDC67EB6" +
    "184B523D1DB246C32F63078490F00EF8D647D148D4795451" +
    "5E2327CFEF98C582664B4C0F6CC41659"
);

const HEX_RE = /^[0-9a-f]+$/;
const textEncoder = new TextEncoder();

export interface CollabKeyPair {
  privateKeyHex: string;
  publicKeyHex: string;
}

export interface CertifiedPeerKey {
  peerId: string;
  publicKeyHex: string;
  role: string;
  canManage: boolean;
}

function sha256HexSync(input: string): string {
  const h = new StreamingSha256();
  h.update(textEncoder.encode(input));
  return h.digestHex();
}

function modPow(base: bigint, exp: bigint, mod: bigint): bigint {
  let result = 1n;
  let b = ((base % mod) + mod) % mod;
  let e = exp;
  while (e > 0n) {
    if ((e & 1n) === 1n) {
      result = (result * b) % mod;
    }
    e >>= 1n;
    if (e > 0n) {
      b = (b * b) % mod;
    }
  }
  return result;
}

function hashModQ(msg: string): bigint {
  return BigInt("0x" + sha256HexSync(msg)) % Q;
}

/**
 * Generates an ephemeral Schnorr keypair. Pass a deterministic `seed` ONLY in unit/fuzz tests.
 */
export function generateCollabKeyPair(deterministicSeed?: string): CollabKeyPair {
  let entropyHex: string;
  if (deterministicSeed !== undefined) {
    entropyHex = sha256HexSync(`meetdx-keyseed-v1|${deterministicSeed}`);
  } else if (typeof crypto !== "undefined" && typeof crypto.getRandomValues === "function") {
    const bytes = new Uint8Array(32);
    crypto.getRandomValues(bytes);
    entropyHex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  } else {
    entropyHex = sha256HexSync(`fallback|${Date.now()}|${Math.random()}|${Math.random()}`);
  }
  const x = (BigInt("0x" + entropyHex) % (Q - 1n)) + 1n;
  const y = modPow(G, x, P);
  return {
    privateKeyHex: x.toString(16),
    publicKeyHex: y.toString(16),
  };
}

/**
 * Builds the canonical signing string binding meeting ID, target board, actor, role at op time,
 * generation/epoch, action, and operation details (P1-01).
 */
export function buildCanonicalCollabProofPayload(params: {
  roomId: string;
  targetId: string;
  actorPeerId: string;
  roleAtOp: "manager" | "author";
  epoch: number;
  action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
  detail: string;
}): string {
  return `meetdx-collab-proof-v1|room=${params.roomId}|target=${params.targetId}|actor=${params.actorPeerId}|role=${params.roleAtOp}|epoch=${params.epoch}|action=${params.action}|detail=${params.detail}`;
}

/**
 * Signs a canonical collaboration proof payload with a peer's private key (deterministic nonce).
 */
export function signCollabProof(keyPair: CollabKeyPair, canonicalPayload: string): string {
  const x = BigInt("0x" + keyPair.privateKeyHex);
  const pk = keyPair.publicKeyHex.toLowerCase();
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const kHash = sha256HexSync(`meetdx-nonce-v1|${attempt}|${keyPair.privateKeyHex}|${canonicalPayload}`);
    const k = (BigInt("0x" + kHash) % (Q - 1n)) + 1n;
    const R = modPow(G, k, P);
    const rHex = R.toString(16);
    const e = hashModQ(`meetdx-schnorr-v1|${rHex}|${pk}|${canonicalPayload}`);
    const s = (k + e * x) % Q;
    if (s > 0n) {
      return `v1.${rHex}.${s.toString(16)}`;
    }
  }
  throw new Error("Failed to generate non-zero Schnorr proof");
}

const VERIFY_CACHE_MAX = 4096;
const verifyTrueCache = new Set<string>();

/**
 * Cryptographically verifies a Schnorr `originProof` against a certified `publicKeyHex` and `canonicalPayload`.
 */
export function verifyCollabProof(
  publicKeyHex: string,
  canonicalPayload: string,
  proof: string | undefined
): boolean {
  if (!publicKeyHex || !proof || typeof proof !== "string") return false;
  const pk = publicKeyHex.toLowerCase();
  if (pk.length < 64 || pk.length > 600 || !HEX_RE.test(pk)) return false;

  const cacheKey = `${pk}|${canonicalPayload}|${proof}`;
  if (verifyTrueCache.has(cacheKey)) return true;

  const parts = proof.split(".");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const [, rHex, sHex] = parts;
  if (
    !rHex ||
    !sHex ||
    rHex.length > 600 ||
    sHex.length > 80 ||
    !HEX_RE.test(rHex) ||
    !HEX_RE.test(sHex)
  ) {
    return false;
  }

  let y: bigint;
  let R: bigint;
  let s: bigint;
  try {
    y = BigInt("0x" + pk);
    R = BigInt("0x" + rHex);
    s = BigInt("0x" + sHex);
  } catch {
    return false;
  }

  if (y <= 1n || y >= P || R <= 1n || R >= P || s <= 0n || s >= Q) {
    return false;
  }

  const e = hashModQ(`meetdx-schnorr-v1|${rHex}|${pk}|${canonicalPayload}`);
  const lhs = modPow(G, s, P);
  const rhs = (R * modPow(y, e, P)) % P;
  if (lhs !== rhs) return false;

  if (verifyTrueCache.size >= VERIFY_CACHE_MAX) {
    const oldest = verifyTrueCache.values().next().value;
    if (oldest) verifyTrueCache.delete(oldest);
  }
  verifyTrueCache.add(cacheKey);
  return true;
}
