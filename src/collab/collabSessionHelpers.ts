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

export interface DetachedSpillSegmentRef {
  key: string;
  count: number;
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
  /** M27-02 (v0.7.28): External `meetdx_ovf_*` spill segment refs retained on incomplete handoff for retry recovery */
  pendingSpillSegments?: DetachedSpillSegmentRef[];
  createdAtMs: number;
}

const DETACHED_STORAGE_KEY = "meetdx_detached_collab_overflow_v1";
const DETACHED_ITEM_PREFIX = "meetdx_detached_collab_item_v1_";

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
 * M27-02 (v0.7.28): Re-reads any previously unreadable `meetdx_ovf_*` spill segments recorded on an
 * incomplete detached archive entry and merges recovered shapes into a complete export JSON!
 * Caller should delete `recoveredSpillKeys` only after confirming the complete save/export succeeded.
 */
export function rehydrateDetachedOverflowEntry(
  entry: DetachedOverflowArchiveEntry,
  readSegmentFn?: (key: string) => string | null
): {
  entry: DetachedOverflowArchiveEntry;
  recoveredSpillKeys: string[];
  recoveredShapeCount: number;
  complete: boolean;
} {
  const baseJson = resolveDetachedOverflowJson(entry);
  const pendingSegs = entry.pendingSpillSegments ?? [];
  if (entry.complete !== false || pendingSegs.length === 0) {
    return {
      entry,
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

  const recoveredSpillKeys: string[] = [];
  const remainingSegments: DetachedSpillSegmentRef[] = [];
  let remainingMissing = 0;
  let recoveredShapeCount = 0;

  for (const seg of pendingSegs) {
    const raw = readSeg(seg.key);
    const decoded = raw ? decodeSnapshotWire(raw, "compact_v1") : null;
    const rawShapes =
      decoded && typeof decoded === "object" && Array.isArray((decoded as Record<string, unknown>).shapes)
        ? ((decoded as Record<string, unknown>).shapes as unknown[])
        : [];
    const segShapes: BoardShapeItem[] = [];
    for (const rawSh of rawShapes) {
      if (!rawSh || typeof rawSh !== "object") continue;
      const author = sanitizeLabel((rawSh as Record<string, unknown>).authorPeerId, 64) || "local";
      const clean = sanitizeShape(rawSh, author);
      if (clean) segShapes.push(clean);
    }
    for (const sh of segShapes) {
      if (!byId.has(sh.id)) {
        byId.set(sh.id, sh);
        recoveredShapeCount += 1;
      }
    }
    if (segShapes.length >= seg.count) {
      recoveredSpillKeys.push(seg.key);
    } else {
      remainingSegments.push(seg);
      remainingMissing += Math.max(1, seg.count - segShapes.length);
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

  const nextEntry: DetachedOverflowArchiveEntry = {
    ...entry,
    json: mergedJson,
    count: Math.max(mergedShapes.length, mergedShapes.length + remainingMissing),
    complete: isNowComplete,
    missingCount: remainingMissing,
    ...(remainingSegments.length > 0 ? { pendingSpillSegments: remainingSegments } : { pendingSpillSegments: undefined }),
  };

  return {
    entry: nextEntry,
    recoveredSpillKeys,
    recoveredShapeCount,
    complete: isNowComplete,
  };
}

export function clearDetachedOverflowStorageKeys(
  entries: DetachedOverflowArchiveEntry[],
  deleteSegmentFn?: (key: string) => void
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
    // M27-02 (v0.7.28): Also release any pending `meetdx_ovf_*` spill segments referenced by this entry!
    if (Array.isArray(item.pendingSpillSegments)) {
      for (const seg of item.pendingSpillSegments) {
        if (seg.key) del(seg.key);
      }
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
        createdAtMs: item.createdAtMs,
      });
    }
    sessionStorage.setItem(DETACHED_STORAGE_KEY, JSON.stringify(indexRecords));
  } catch {
    // storage quota or private mode fallback: full entries stay safely in React/ref memory!
  }
}

export function loadDetachedOverflowArchives(): DetachedOverflowArchiveEntry[] {
  try {
    if (typeof sessionStorage === "undefined") return [];
    const raw = sessionStorage.getItem(DETACHED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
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
      const pendingSpillSegments: DetachedSpillSegmentRef[] | undefined = Array.isArray(item.pendingSpillSegments)
        ? item.pendingSpillSegments.filter(
            (seg: unknown): seg is DetachedSpillSegmentRef =>
              Boolean(
                seg &&
                  typeof seg === "object" &&
                  typeof (seg as Record<string, unknown>).key === "string" &&
                  typeof (seg as Record<string, unknown>).count === "number"
              )
          )
        : undefined;
      out.push({
        id: item.id,
        targetId: item.targetId,
        count: item.count,
        json,
        ...(storageKey ? { storageKey } : {}),
        complete: typeof item.complete === "boolean" ? item.complete : true,
        missingCount: typeof item.missingCount === "number" ? item.missingCount : 0,
        ...(pendingSpillSegments && pendingSpillSegments.length > 0 ? { pendingSpillSegments } : {}),
        createdAtMs: typeof item.createdAtMs === "number" ? item.createdAtMs : Date.now(),
      });
    }
    return out;
  } catch {
    return [];
  }
}
