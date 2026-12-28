import type { CollabReceiptWire } from "../rtc/types";
import { sanitizeLabel, sanitizeShape } from "./state";
import { decodeSnapshotWire } from "./transfer";
import {
  BOARD_EXPORT_FORMAT,
  BOARD_EXPORT_VERSION,
  type BoardShapeItem,
} from "./types";

/**
 * M20-03 (v0.7.21): Tracks contiguous server receipt history (`1..contiguousSeq`) separately
 * from the highest `seq` observed in a truncated latest-256 snapshot window, ensuring long
 * meetings (>256 manager operations) always backfill missing old receipts from seq=0!
 */
export class CollabReceiptBackfillTracker {
  private contiguousSeq = 0;
  private latestKnownServerSeq = 0;
  private backfillInFlight = false;
  private backfillPendingAgain = false;

  public reset(): void {
    this.contiguousSeq = 0;
    this.latestKnownServerSeq = 0;
    this.backfillInFlight = false;
    this.backfillPendingAgain = false;
  }

  public get contiguousSyncedSeq(): number {
    return this.contiguousSeq;
  }

  public get isBackfillInFlight(): boolean {
    return this.backfillInFlight;
  }

  /**
   * Evaluates a server `meeting_control` snapshot and runs paged `fetchPage(afterSeq, limit)`
   * whenever older receipts before the latest-256 window are missing.
   */
  public async observeSnapshotAndBackfill(params: {
    snapshotReceipts: CollabReceiptWire[];
    totalReceipts: number;
    latestServerSeq: number;
    onReceiptsBatch: (receipts: CollabReceiptWire[]) => void;
    fetchPage: (afterSeq: number, limit: number) => Promise<{
      receipts: CollabReceiptWire[];
      nextAfterSeq: number;
      hasMore: boolean;
    } | null>;
    isStillActive: () => boolean;
    pageLimit?: number;
    maxPages?: number;
  }): Promise<{ pagesFetched: number; receiptsFetched: number }> {
    const { snapshotReceipts, totalReceipts, latestServerSeq } = params;
    if (latestServerSeq > this.latestKnownServerSeq) {
      this.latestKnownServerSeq = latestServerSeq;
    }

    // If the snapshot already contains ALL room receipts (no gap at the front!), contiguousSeq advances safely
    if (totalReceipts <= snapshotReceipts.length) {
      if (latestServerSeq > this.contiguousSeq) {
        this.contiguousSeq = latestServerSeq;
      }
      return { pagesFetched: 0, receiptsFetched: 0 };
    }

    // Gap exists (e.g. 300 total, snapshot only has latest 256 -> seqs 1..44 missing!)
    if (this.contiguousSeq >= this.latestKnownServerSeq) {
      return { pagesFetched: 0, receiptsFetched: 0 };
    }
    if (this.backfillInFlight) {
      this.backfillPendingAgain = true;
      return { pagesFetched: 0, receiptsFetched: 0 };
    }

    this.backfillInFlight = true;
    let pagesFetched = 0;
    let receiptsFetched = 0;
    const limit = params.pageLimit ?? 250;
    const maxPages = params.maxPages ?? 200;

    try {
      while (params.isStillActive() && pagesFetched < maxPages) {
        const cursor = this.contiguousSeq;
        if (cursor >= this.latestKnownServerSeq) break;

        const page = await params.fetchPage(cursor, limit);
        if (!params.isStillActive() || !page) break;

        pagesFetched += 1;
        if (page.receipts.length > 0) {
          receiptsFetched += page.receipts.length;
          params.onReceiptsBatch(page.receipts);
        }

        const nextSeq = Math.max(cursor, page.nextAfterSeq);
        if (nextSeq > this.contiguousSeq) {
          this.contiguousSeq = nextSeq;
        }
        if (!page.hasMore) {
          // Section 6.1 (v0.7.23): NEVER jump contiguousSeq past confirmed `nextSeq`!
          // If newer receipts arrived while this page was in flight, continue paging from `nextSeq`!
          if (this.contiguousSeq < this.latestKnownServerSeq && nextSeq > cursor) {
            continue;
          }
          break;
        }
        if (nextSeq <= cursor) {
          break;
        }
      }
    } finally {
      this.backfillInFlight = false;
    }

    if (
      this.backfillPendingAgain &&
      params.isStillActive() &&
      this.contiguousSeq < this.latestKnownServerSeq
    ) {
      this.backfillPendingAgain = false;
      const more = await this.observeSnapshotAndBackfill(params);
      pagesFetched += more.pagesFetched;
      receiptsFetched += more.receiptsFetched;
    } else {
      this.backfillPendingAgain = false;
    }

    return { pagesFetched, receiptsFetched };
  }
}

export type ScreenShareRegStatus = "idle" | "registering" | "registered" | "failed";

/**
 * M20-07 (v0.7.21): State machine for server-side screen-share ownership registration.
 * Never marks a target registered until `registerFn` succeeds; retries transient failures
 * with bounded backoff and supports on-demand pre-authorization self-healing!
 */
export class ScreenShareRegistrationController {
  private currentTargetId: string | null = null;
  private status: ScreenShareRegStatus = "idle";
  private generation = 0;
  private inFlightPromise: Promise<boolean> | null = null;

  public get activeTargetId(): string | null {
    return this.currentTargetId;
  }

  public get registrationStatus(): ScreenShareRegStatus {
    return this.status;
  }

  public reset(): void {
    this.generation += 1;
    this.currentTargetId = null;
    this.status = "idle";
    this.inFlightPromise = null;
  }

  public async syncTarget(params: {
    nextTargetId: string | null;
    registerFn: (targetId: string) => Promise<void>;
    endFn: (targetId: string) => Promise<void>;
    onFailed?: (targetId: string, error: string) => void;
    retryDelaysMs?: number[];
    sleepFn?: (ms: number) => Promise<void>;
  }): Promise<boolean> {
    const { nextTargetId, registerFn, endFn, onFailed } = params;
    const retryDelays = params.retryDelaysMs ?? [0, 1000, 2000];
    const sleep = params.sleepFn ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));

    // Already registered or actively registering the exact same target -> no-op / join in-flight!
    if (nextTargetId === this.currentTargetId) {
      if (nextTargetId === null) return true;
      if (this.status === "registered") return true;
      if (this.status === "registering" && this.inFlightPromise) {
        return this.inFlightPromise;
      }
      // If status === "failed", fall through and retry cleanly!
    }

    const prevTarget = this.currentTargetId;
    const prevWasRegisteredOrInFlight =
      prevTarget !== null && prevTarget !== nextTargetId && (this.status === "registered" || this.status === "registering");

    this.generation += 1;
    const myGen = this.generation;

    if (prevWasRegisteredOrInFlight && prevTarget) {
      void endFn(prevTarget).catch(() => {});
    }

    this.currentTargetId = nextTargetId;
    if (!nextTargetId) {
      this.status = "idle";
      this.inFlightPromise = null;
      return true;
    }

    this.status = "registering";
    const runAttempt = (async (): Promise<boolean> => {
      let lastErr = "Registration failed";
      for (let i = 0; i < retryDelays.length; i += 1) {
        if (this.generation !== myGen || this.currentTargetId !== nextTargetId) {
          return false;
        }
        const delay = retryDelays[i];
        if (delay > 0) {
          await sleep(delay);
        }
        if (this.generation !== myGen || this.currentTargetId !== nextTargetId) {
          return false;
        }
        try {
          await registerFn(nextTargetId);
          if (this.generation !== myGen || this.currentTargetId !== nextTargetId) {
            // Share changed while registering -> end stale registration cleanly
            void endFn(nextTargetId).catch(() => {});
            return false;
          }
          this.status = "registered";
          return true;
        } catch (err) {
          lastErr = err instanceof Error ? err.message : String(err);
        }
      }
      if (this.generation === myGen && this.currentTargetId === nextTargetId) {
        this.status = "failed";
        onFailed?.(nextTargetId, lastErr);
      }
      return false;
    })();

    this.inFlightPromise = runAttempt;
    const ok = await runAttempt;
    if (this.inFlightPromise === runAttempt) {
      this.inFlightPromise = null;
    }
    return ok;
  }
}

export const SPILL_SEGMENT_ENVELOPE_FORMAT = "meetdx-spill-segment-v1";

export interface DetachedSpillSegmentRef {
  key: string;
  count: number;
  /** M28-01 (v0.7.29): Per-engine owner & segment identity + content digest preventing cross-generation collision */
  ownerId?: string;
  segmentId?: string;
  roomId?: string;
  targetId?: string;
  shapeIdsDigest?: string;
}

export interface DetachedOverflowArchiveEntry {
  id: string;
  targetId: string;
  count: number;
  /** Optional inline JSON (retained whenever external storage is unavailable or quota-full) */
  json: string;
  /** Optional per-entry sessionStorage payload key (M22-06) */
  storageKey?: string;
  /** True if all expected segments were intact when captured (M22-01) */
  complete?: boolean;
  missingCount?: number;
  /** M27-02 & M28-01 (v0.7.29): Ownership-bound external `meetdx_ovf_*` spill segment refs still pending read */
  pendingSpillSegments?: DetachedSpillSegmentRef[];
  /** FIX-02 / N30-01 (v0.8.0): ALL external `meetdx_ovf_*` spill segment refs owned by this entry for final cleanup */
  ownedSpillSegments?: DetachedSpillSegmentRef[];
  createdAtMs: number;
}

/** C30-01 (v0.8.0): Distinguishes empty storage from transient read failure on startup load */
export interface LoadDetachedOverflowResult {
  status: "loaded" | "empty" | "read_failed";
  entries: DetachedOverflowArchiveEntry[];
  error?: string;
}

const DETACHED_STORAGE_KEY = "meetdx_detached_collab_overflow_v1";
const DETACHED_ITEM_PREFIX = "meetdx_detached_collab_item_v1_";

/**
 * M28-01 (v0.7.29): Computes a fast, deterministic 128-bit hex digest over sorted unique shape IDs
 * so spill recovery & deletion never mistake a different engine's shapes of equal count for the original segment.
 */
export function computeSpillShapeIdsDigest(shapeIds: string[]): string {
  const sorted = Array.from(new Set(shapeIds)).sort();
  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  let h3 = 0x85ebca6b;
  let h4 = 0xc2b2ae35;
  for (let i = 0; i < sorted.length; i += 1) {
    const id = sorted[i];
    for (let j = 0; j < id.length; j += 1) {
      const c = id.charCodeAt(j);
      h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
      h2 = Math.imul((h2 + c + i) ^ (h1 >>> 13), 0x85ebca6b) >>> 0;
      h3 = Math.imul(h3 ^ (c + j * 31), 0xc2b2ae35) >>> 0;
      h4 = Math.imul((h4 ^ h3) + c, 0x27d4eb2f) >>> 0;
    }
    h1 = Math.imul(h1 ^ 0x1f, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ 0x2f, 0x85ebca6b) >>> 0;
  }
  const hex = (n: number) => (n >>> 0).toString(16).padStart(8, "0");
  return `${sorted.length}:${hex(h1)}${hex(h2)}${hex(h3)}${hex(h4)}`;
}

export function encodeSpillSegmentEnvelope(params: {
  ownerId: string;
  segmentId: string;
  roomId: string;
  targetId: string;
  count: number;
  shapeIdsDigest: string;
  compactPayload: string;
}): string {
  return JSON.stringify({
    spillFormat: SPILL_SEGMENT_ENVELOPE_FORMAT,
    ownerId: params.ownerId,
    segmentId: params.segmentId,
    roomId: params.roomId,
    targetId: params.targetId,
    count: params.count,
    shapeIdsDigest: params.shapeIdsDigest,
    compactPayload: params.compactPayload,
  });
}

/**
 * M28-01 (v0.7.29): Decodes a persisted spill payload (either `meetdx-spill-segment-v1` envelope or legacy compact_v1)
 * and strictly verifies ownership (`ownerId`, `segmentId`, `roomId`, `targetId`) AND `shapeIdsDigest`.
 */
export function decodeAndVerifySpillSegment(params: {
  raw: string | null;
  expected: DetachedSpillSegmentRef;
  fallbackAuthorPeerId?: string;
}): {
  ok: boolean;
  ownershipMatches: boolean;
  shapes: BoardShapeItem[];
} {
  const { raw, expected } = params;
  if (!raw) return { ok: false, ownershipMatches: false, shapes: [] };

  let compactRaw: string = raw;
  let parsedEnvelope: Record<string, unknown> | null = null;
  try {
    const maybeObj = JSON.parse(raw);
    if (
      maybeObj &&
      typeof maybeObj === "object" &&
      !Array.isArray(maybeObj) &&
      (maybeObj as Record<string, unknown>).spillFormat === SPILL_SEGMENT_ENVELOPE_FORMAT
    ) {
      parsedEnvelope = maybeObj as Record<string, unknown>;
    }
  } catch {
    return { ok: false, ownershipMatches: false, shapes: [] };
  }

  if (parsedEnvelope) {
    if (expected.ownerId && parsedEnvelope.ownerId !== expected.ownerId) {
      return { ok: false, ownershipMatches: false, shapes: [] };
    }
    if (expected.segmentId && parsedEnvelope.segmentId !== expected.segmentId) {
      return { ok: false, ownershipMatches: false, shapes: [] };
    }
    if (expected.roomId && parsedEnvelope.roomId !== expected.roomId) {
      return { ok: false, ownershipMatches: false, shapes: [] };
    }
    if (expected.targetId && parsedEnvelope.targetId !== expected.targetId) {
      return { ok: false, ownershipMatches: false, shapes: [] };
    }
    if (expected.shapeIdsDigest && parsedEnvelope.shapeIdsDigest !== expected.shapeIdsDigest) {
      return { ok: false, ownershipMatches: false, shapes: [] };
    }
    if (typeof parsedEnvelope.compactPayload !== "string") {
      return { ok: false, ownershipMatches: true, shapes: [] };
    }
    compactRaw = parsedEnvelope.compactPayload;
  } else if (expected.ownerId || expected.segmentId) {
    // Expected an ownership-tagged v1 envelope, but storage holds an untagged/foreign payload -> reject!
    return { ok: false, ownershipMatches: false, shapes: [] };
  }

  const decoded = decodeSnapshotWire(compactRaw, "compact_v1");
  if (!decoded || typeof decoded !== "object" || !Array.isArray((decoded as Record<string, unknown>).shapes)) {
    return { ok: false, ownershipMatches: Boolean(parsedEnvelope), shapes: [] };
  }

  const shapes: BoardShapeItem[] = [];
  for (const rawSh of (decoded as Record<string, unknown>).shapes as unknown[]) {
    if (!rawSh || typeof rawSh !== "object") continue;
    const author = sanitizeLabel((rawSh as Record<string, unknown>).authorPeerId, 64) || params.fallbackAuthorPeerId || "local";
    const clean = sanitizeShape(rawSh, author);
    if (clean) shapes.push(clean);
  }

  if (shapes.length < expected.count) {
    return { ok: false, ownershipMatches: true, shapes };
  }
  if (expected.shapeIdsDigest) {
    const actualDigest = computeSpillShapeIdsDigest(shapes.map((s) => s.id));
    if (actualDigest !== expected.shapeIdsDigest) {
      return { ok: false, ownershipMatches: false, shapes: [] };
    }
  }
  return { ok: true, ownershipMatches: true, shapes };
}

/**
 * M22-06 (v0.7.23): Appends a detached unsaved overflow archive WITHOUT ever truncating
 * or silently deleting earlier unsaved entries (replaces `.slice(-7)` cap!).
 */
export function appendDetachedOverflowArchive(
  prev: DetachedOverflowArchiveEntry[],
  entry: DetachedOverflowArchiveEntry
): DetachedOverflowArchiveEntry[] {
  if (prev.some((item) => item.id === entry.id)) {
    return prev;
  }
  return [...prev, entry];
}

export function deriveDetachedOverflowStorageKey(entryId: string): string {
  return `${DETACHED_ITEM_PREFIX}${entryId}`;
}

export function resolveDetachedOverflowJson(entry: DetachedOverflowArchiveEntry): string {
  if (entry.json) return entry.json;
  const key = entry.storageKey || (entry.id ? deriveDetachedOverflowStorageKey(entry.id) : "");
  if (key) {
    try {
      if (typeof sessionStorage !== "undefined") {
        const stored = sessionStorage.getItem(key);
        if (stored) return stored;
      }
    } catch {
      // fall through
    }
  }
  return "";
}

/**
 * M27-02 & M28-01 (v0.7.29): Re-reads any previously unreadable `meetdx_ovf_*` spill segments recorded on an
 * incomplete detached archive entry, strictly verifying `ownerId`, `segmentId`, and `shapeIdsDigest` before
 * accepting shapes or marking the spill key eligible for cleanup!
 */
export function rehydrateDetachedOverflowEntry(
  entry: DetachedOverflowArchiveEntry,
  readSegmentFn?: (key: string) => string | null
): {
  entry: DetachedOverflowArchiveEntry;
  recoveredSpillSegments: DetachedSpillSegmentRef[];
  recoveredSpillKeys: string[];
  recoveredShapeCount: number;
  complete: boolean;
} {
  const baseJson = resolveDetachedOverflowJson(entry);
  const pendingSegs = entry.pendingSpillSegments ?? [];
  if (entry.complete !== false || pendingSegs.length === 0) {
    return {
      entry,
      recoveredSpillSegments: [],
      recoveredSpillKeys: [],
      recoveredShapeCount: 0,
      complete: entry.complete !== false && Boolean(baseJson),
    };
  }

  const readSeg = (key: string): string | null => {
    try {
      if (readSegmentFn) return readSegmentFn(key);
      return typeof sessionStorage !== "undefined" ? sessionStorage.getItem(key) : null;
    } catch {
      return null;
    }
  };

  let baseObj: Record<string, unknown> = {
    version: BOARD_EXPORT_VERSION,
    format: BOARD_EXPORT_FORMAT,
    targetId: entry.targetId,
    clearEpoch: 1,
    pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
    activePageId: "page-1",
    shapes: [],
  };
  if (baseJson) {
    try {
      const parsed = JSON.parse(baseJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        baseObj = parsed as Record<string, unknown>;
      }
    } catch {
      // keep default wrapper
    }
  }

  const byId = new Map<string, BoardShapeItem>();
  if (Array.isArray(baseObj.shapes)) {
    for (const rawSh of baseObj.shapes) {
      if (!rawSh || typeof rawSh !== "object") continue;
      const author = sanitizeLabel((rawSh as Record<string, unknown>).authorPeerId, 64) || "local";
      const clean = sanitizeShape(rawSh, author);
      if (clean) byId.set(clean.id, clean);
    }
  }

  const recoveredSpillSegments: DetachedSpillSegmentRef[] = [];
  const recoveredSpillKeys: string[] = [];
  const remainingSegments: DetachedSpillSegmentRef[] = [];
  let remainingMissing = 0;
  let recoveredShapeCount = 0;

  for (const seg of pendingSegs) {
    const raw = readSeg(seg.key);
    const verified = decodeAndVerifySpillSegment({ raw, expected: seg });
    if (verified.ok) {
      for (const sh of verified.shapes) {
        if (!byId.has(sh.id)) {
          byId.set(sh.id, sh);
          recoveredShapeCount += 1;
        }
      }
      recoveredSpillSegments.push(seg);
      recoveredSpillKeys.push(seg.key);
    } else {
      remainingSegments.push(seg);
      remainingMissing += Math.max(1, seg.count);
    }
  }

  const mergedShapes = Array.from(byId.values());
  const isNowComplete = remainingSegments.length === 0 && remainingMissing === 0;
  const mergedJson = JSON.stringify(
    {
      ...baseObj,
      shapes: mergedShapes,
    },
    null,
    2
  );

  // FIX-02 / N30-01 (v0.8.0): Merge all previously owned + pending + newly recovered segment refs into
  // `ownedSpillSegments` so partial recovery never drops cleanup ownership before final save/dismiss!
  const ownedByKey = new Map<string, DetachedSpillSegmentRef>();
  for (const seg of [
    ...(entry.ownedSpillSegments ?? []),
    ...pendingSegs,
    ...recoveredSpillSegments,
  ]) {
    if (seg.key && !ownedByKey.has(seg.key)) {
      ownedByKey.set(seg.key, seg);
    }
  }
  const mergedOwnedSegments = Array.from(ownedByKey.values());

  const nextEntry: DetachedOverflowArchiveEntry = {
    ...entry,
    json: mergedJson,
    count: Math.max(mergedShapes.length, mergedShapes.length + remainingMissing),
    complete: isNowComplete,
    missingCount: remainingMissing,
    ...(remainingSegments.length > 0 ? { pendingSpillSegments: remainingSegments } : { pendingSpillSegments: undefined }),
    ...(mergedOwnedSegments.length > 0 ? { ownedSpillSegments: mergedOwnedSegments } : { ownedSpillSegments: undefined }),
  };

  return {
    entry: nextEntry,
    recoveredSpillSegments,
    recoveredSpillKeys,
    recoveredShapeCount,
    complete: isNowComplete,
  };
}

/**
 * M28-02 (v0.7.29): Independently evaluates each detached overflow entry so complete archives can be
 * downloaded and cleaned up immediately even when another unrelated archive remains incomplete!
 */
export function partitionDetachedOverflowForSave(
  entries: DetachedOverflowArchiveEntry[],
  readSegmentFn?: (key: string) => string | null
): {
  readyToSave: Array<{
    original: DetachedOverflowArchiveEntry;
    rehydrated: DetachedOverflowArchiveEntry;
    payload: string;
    recoveredSpillSegments: DetachedSpillSegmentRef[];
  }>;
  remainingIncomplete: DetachedOverflowArchiveEntry[];
  totalMissingShapes: number;
} {
  const readyToSave: Array<{
    original: DetachedOverflowArchiveEntry;
    rehydrated: DetachedOverflowArchiveEntry;
    payload: string;
    recoveredSpillSegments: DetachedSpillSegmentRef[];
  }> = [];
  const remainingIncomplete: DetachedOverflowArchiveEntry[] = [];
  let totalMissingShapes = 0;

  for (const origItem of entries) {
    const res = rehydrateDetachedOverflowEntry(origItem, readSegmentFn);
    const payload = resolveDetachedOverflowJson(res.entry);
    if (payload && res.complete) {
      readyToSave.push({
        original: origItem,
        rehydrated: res.entry,
        payload,
        recoveredSpillSegments: res.recoveredSpillSegments,
      });
    } else {
      remainingIncomplete.push(res.entry);
      totalMissingShapes += Math.max(1, res.entry.missingCount ?? res.entry.count);
    }
  }

  return { readyToSave, remainingIncomplete, totalMissingShapes };
}

export function deleteOwnedSpillSegment(
  seg: DetachedSpillSegmentRef,
  deleteSegmentFn?: (key: string) => void,
  readSegmentFn?: (key: string) => string | null
): boolean {
  if (!seg.key) return false;
  const readSeg = (key: string): string | null => {
    try {
      if (readSegmentFn) return readSegmentFn(key);
      return typeof sessionStorage !== "undefined" ? sessionStorage.getItem(key) : null;
    } catch {
      return null;
    }
  };
  const delSeg = (key: string): void => {
    try {
      if (deleteSegmentFn) {
        deleteSegmentFn(key);
        return;
      }
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.removeItem(key);
      }
    } catch {
      // ignore
    }
  };

  // M28-01 (v0.7.29): If the current storage value at `seg.key` belongs to a DIFFERENT owner/segment, NEVER delete it!
  const currentRaw = readSeg(seg.key);
  if (currentRaw !== null) {
    try {
      const parsed = JSON.parse(currentRaw);
      if (
        parsed &&
        typeof parsed === "object" &&
        !Array.isArray(parsed) &&
        (parsed as Record<string, unknown>).spillFormat === SPILL_SEGMENT_ENVELOPE_FORMAT
      ) {
        const env = parsed as Record<string, unknown>;
        if (
          (seg.ownerId && env.ownerId !== seg.ownerId) ||
          (seg.segmentId && env.segmentId !== seg.segmentId) ||
          (!seg.ownerId && typeof env.ownerId === "string" && env.ownerId.length > 0)
        ) {
          return false;
        }
      }
    } catch {
      // non-JSON -> safe to delete only when no foreign owner envelope detected
    }
  }
  delSeg(seg.key);
  return true;
}

export function clearDetachedOverflowStorageKeys(
  entries: DetachedOverflowArchiveEntry[],
  deleteSegmentFn?: (key: string) => void,
  readSegmentFn?: (key: string) => string | null
): void {
  const del = (key: string): void => {
    try {
      if (deleteSegmentFn) {
        deleteSegmentFn(key);
        return;
      }
      if (typeof sessionStorage !== "undefined") {
        sessionStorage.removeItem(key);
      }
    } catch {
      // ignore
    }
  };
  for (const item of entries) {
    if (item.storageKey) {
      del(item.storageKey);
    }
    // M24-03 (v0.7.25): Always remove derived per-entry key even for newly created React entries without `storageKey`!
    if (item.id) {
      del(deriveDetachedOverflowStorageKey(item.id));
    }
    // M27-02, M28-01 & FIX-02 / N30-01 (v0.8.0): Ownership-checked release of ALL owned & pending `meetdx_ovf_*` spill segments!
    const segsToDelete = new Map<string, DetachedSpillSegmentRef>();
    for (const seg of [...(item.ownedSpillSegments ?? []), ...(item.pendingSpillSegments ?? [])]) {
      if (seg?.key && !segsToDelete.has(seg.key)) {
        segsToDelete.set(seg.key, seg);
      }
    }
    for (const seg of segsToDelete.values()) {
      deleteOwnedSpillSegment(seg, deleteSegmentFn, readSegmentFn);
    }
  }
}

export function persistDetachedOverflowArchives(entries: DetachedOverflowArchiveEntry[]): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    if (entries.length === 0) {
      sessionStorage.removeItem(DETACHED_STORAGE_KEY);
      return;
    }
    // Store each entry payload under its own key so the index stays tiny and never silently truncates entries
    const indexRecords: Array<{
      id: string;
      targetId: string;
      count: number;
      storageKey?: string;
      json?: string;
      complete?: boolean;
      missingCount?: number;
      pendingSpillSegments?: DetachedSpillSegmentRef[];
      ownedSpillSegments?: DetachedSpillSegmentRef[];
      createdAtMs: number;
    }> = [];
    for (const item of entries) {
      const payload = resolveDetachedOverflowJson(item);
      const itemKey = item.storageKey ?? `${DETACHED_ITEM_PREFIX}${item.id}`;
      let savedSeparately = false;
      if (payload) {
        try {
          sessionStorage.setItem(itemKey, payload);
          savedSeparately = sessionStorage.getItem(itemKey) === payload;
        } catch {
          savedSeparately = false;
        }
      }
      indexRecords.push({
        id: item.id,
        targetId: item.targetId,
        count: item.count,
        ...(savedSeparately ? { storageKey: itemKey } : { json: payload }),
        complete: item.complete,
        missingCount: item.missingCount,
        ...(item.pendingSpillSegments && item.pendingSpillSegments.length > 0
          ? { pendingSpillSegments: item.pendingSpillSegments }
          : {}),
        ...(item.ownedSpillSegments && item.ownedSpillSegments.length > 0
          ? { ownedSpillSegments: item.ownedSpillSegments }
          : {}),
        createdAtMs: item.createdAtMs,
      });
    }
    sessionStorage.setItem(DETACHED_STORAGE_KEY, JSON.stringify(indexRecords));
  } catch {
    // storage quota or private mode fallback: full entries stay safely in React/ref memory!
  }
}

function parseDetachedSpillSegmentRefList(raw: unknown): DetachedSpillSegmentRef[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const list = (raw as unknown[])
    .filter(
      (seg: unknown): seg is Record<string, unknown> =>
        Boolean(
          seg &&
            typeof seg === "object" &&
            typeof (seg as Record<string, unknown>).key === "string" &&
            typeof (seg as Record<string, unknown>).count === "number"
        )
    )
    .map((seg: Record<string, unknown>): DetachedSpillSegmentRef => ({
      key: seg.key as string,
      count: seg.count as number,
      ...(typeof seg.ownerId === "string" ? { ownerId: seg.ownerId } : {}),
      ...(typeof seg.segmentId === "string" ? { segmentId: seg.segmentId } : {}),
      ...(typeof seg.roomId === "string" ? { roomId: seg.roomId } : {}),
      ...(typeof seg.targetId === "string" ? { targetId: seg.targetId } : {}),
      ...(typeof seg.shapeIdsDigest === "string" ? { shapeIdsDigest: seg.shapeIdsDigest } : {}),
    }));
  return list.length > 0 ? list : undefined;
}

/**
 * C30-01 (v0.8.0): Separates storage-empty from storage-read-failed so App startup effects
 * never overwrite an existing detached overflow index after a transient read exception.
 */
export function loadDetachedOverflowArchivesWithStatus(): LoadDetachedOverflowResult {
  try {
    if (typeof sessionStorage === "undefined") {
      return { status: "empty", entries: [] };
    }
    const raw = sessionStorage.getItem(DETACHED_STORAGE_KEY);
    if (!raw) {
      return { status: "empty", entries: [] };
    }
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return { status: "read_failed", entries: [], error: "Detached overflow index is not an array." };
    }
    const out: DetachedOverflowArchiveEntry[] = [];
    for (const item of parsed) {
      if (
        !item ||
        typeof item !== "object" ||
        typeof item.id !== "string" ||
        typeof item.targetId !== "string" ||
        typeof item.count !== "number"
      ) {
        continue;
      }
      let json = typeof item.json === "string" ? item.json : "";
      const storageKey = typeof item.storageKey === "string" ? item.storageKey : undefined;
      if (!json && storageKey) {
        json = sessionStorage.getItem(storageKey) ?? "";
      }
      if (!json) continue;
      const pendingSpillSegments = parseDetachedSpillSegmentRefList(item.pendingSpillSegments);
      const ownedSpillSegments = parseDetachedSpillSegmentRefList(item.ownedSpillSegments);
      out.push({
        id: item.id,
        targetId: item.targetId,
        count: item.count,
        json,
        ...(storageKey ? { storageKey } : {}),
        complete: typeof item.complete === "boolean" ? item.complete : true,
        missingCount: typeof item.missingCount === "number" ? item.missingCount : 0,
        ...(pendingSpillSegments ? { pendingSpillSegments } : {}),
        ...(ownedSpillSegments ? { ownedSpillSegments } : {}),
        createdAtMs: typeof item.createdAtMs === "number" ? item.createdAtMs : Date.now(),
      });
    }
    return { status: out.length > 0 ? "loaded" : "empty", entries: out };
  } catch (err) {
    return {
      status: "read_failed",
      entries: [],
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export function loadDetachedOverflowArchives(): DetachedOverflowArchiveEntry[] {
  return loadDetachedOverflowArchivesWithStatus().entries;
}
