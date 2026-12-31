/**
 * MeetDX v0.10.0 — Shared Raw Semantic Segmentation Cache (OBS-inspired, MIT-original)
 *
 * Eliminates duplicate MediaPipe person-segmentation inference when Preview and Production
 * engines process the exact same camera frame simultaneously.
 *
 * Strict Isolation Contract:
 *  - Shares ONLY the immutable raw float confidence mask BEFORE any per-engine temporal
 *    smoothing, PrimarySubjectTracker state, or background/blur compositing.
 *  - Keyed on (sourceTrackId, cameraSourceEpoch, width, height, modelKey, frameSignature)
 *    with a tight freshness TTL (default 45ms) so stale or mismatched frames NEVER collide.
 *  - Returns a defensive copy (`new Float32Array(entry.confidence)`) so neither engine can
 *    mutate another engine's buffer.
 */

export interface SharedSegmentationLookupKey {
  sourceTrackId: string;
  cameraSourceEpoch: number;
  width: number;
  height: number;
  modelKey: string;
  frameSignature: number;
}

export interface SharedSegmentationEntry {
  key: SharedSegmentationLookupKey;
  srcW: number;
  srcH: number;
  confidence: Float32Array;
  capturedAtMs: number;
}

export const DEFAULT_SHARED_SEGMENTATION_TTL_MS = 45;
const MAX_CACHE_ENTRIES = 8;

/**
 * Fast deterministic 32-bit FNV-1a checksum sampled across 64 evenly distributed pixels
 * of a downsampled RGBA frame (~0.01ms) to distinguish consecutive camera frames reliably.
 */
export function computeRgbaFrameSignature(
  rgba: Uint8ClampedArray,
  width: number,
  height: number
): number {
  const totalPx = width * height;
  if (totalPx <= 0 || rgba.length < totalPx * 4) return 0;
  let hash = 2166136261 >>> 0;
  const step = Math.max(1, Math.floor(totalPx / 64));
  for (let i = 0; i < totalPx; i += step) {
    const p = i * 4;
    hash ^= rgba[p] & 0xfc;
    hash = Math.imul(hash, 16777619) >>> 0;
    hash ^= rgba[p + 1] & 0xfc;
    hash = Math.imul(hash, 16777619) >>> 0;
    hash ^= rgba[p + 2] & 0xfc;
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  hash ^= width & 0xffff;
  hash = Math.imul(hash, 16777619) >>> 0;
  hash ^= height & 0xffff;
  return Math.imul(hash, 16777619) >>> 0;
}

export class SharedSegmentationCache {
  private readonly entries = new Map<string, SharedSegmentationEntry>();
  private readonly ttlMs: number;
  private hitCount = 0;
  private missCount = 0;

  constructor(ttlMs = DEFAULT_SHARED_SEGMENTATION_TTL_MS) {
    this.ttlMs = Math.max(5, ttlMs);
  }

  private buildMapKey(key: SharedSegmentationLookupKey): string {
    return `${key.sourceTrackId}|${key.cameraSourceEpoch}|${key.width}x${key.height}|${key.modelKey}`;
  }

  public lookup(
    key: SharedSegmentationLookupKey,
    nowMs = performance.now()
  ): { confidence: Float32Array; srcW: number; srcH: number } | null {
    if (!key.sourceTrackId) {
      this.missCount += 1;
      return null;
    }
    const mapKey = this.buildMapKey(key);
    const entry = this.entries.get(mapKey);
    if (!entry) {
      this.missCount += 1;
      return null;
    }
    if (
      nowMs - entry.capturedAtMs > this.ttlMs ||
      nowMs < entry.capturedAtMs ||
      entry.key.frameSignature !== key.frameSignature
    ) {
      if (nowMs - entry.capturedAtMs > this.ttlMs) {
        this.entries.delete(mapKey);
      }
      this.missCount += 1;
      return null;
    }
    this.hitCount += 1;
    return {
      confidence: new Float32Array(entry.confidence),
      srcW: entry.srcW,
      srcH: entry.srcH,
    };
  }

  public store(
    key: SharedSegmentationLookupKey,
    confidence: Float32Array,
    srcW: number,
    srcH: number,
    nowMs = performance.now()
  ): void {
    if (!key.sourceTrackId || confidence.length === 0 || srcW <= 0 || srcH <= 0) return;
    const mapKey = this.buildMapKey(key);
    if (this.entries.size >= MAX_CACHE_ENTRIES && !this.entries.has(mapKey)) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey !== undefined) {
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(mapKey, {
      key: { ...key },
      srcW,
      srcH,
      confidence: new Float32Array(confidence),
      capturedAtMs: nowMs,
    });
  }

  public invalidateTrack(sourceTrackId: string): void {
    if (!sourceTrackId) return;
    const prefix = `${sourceTrackId}|`;
    for (const k of Array.from(this.entries.keys())) {
      if (k.startsWith(prefix)) {
        this.entries.delete(k);
      }
    }
  }

  public clear(): void {
    this.entries.clear();
  }

  public getStats(): { hits: number; misses: number } {
    return { hits: this.hitCount, misses: this.missCount };
  }
}

export const sharedSegmentationCache = new SharedSegmentationCache();
