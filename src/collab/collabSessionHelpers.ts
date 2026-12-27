import type { CollabReceiptWire } from "../rtc/types";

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
        if (!page.hasMore || nextSeq <= cursor) {
          if (!page.hasMore && this.latestKnownServerSeq > this.contiguousSeq) {
            this.contiguousSeq = this.latestKnownServerSeq;
          }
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

export interface DetachedOverflowArchiveEntry {
  id: string;
  targetId: string;
  count: number;
  json: string;
  createdAtMs: number;
}

const DETACHED_STORAGE_KEY = "meetdx_detached_collab_overflow_v1";

export function persistDetachedOverflowArchives(entries: DetachedOverflowArchiveEntry[]): void {
  try {
    if (typeof sessionStorage === "undefined") return;
    if (entries.length === 0) {
      sessionStorage.removeItem(DETACHED_STORAGE_KEY);
    } else {
      sessionStorage.setItem(DETACHED_STORAGE_KEY, JSON.stringify(entries));
    }
  } catch {
    // storage quota or private mode fallback: stays safely in React/ref memory
  }
}

export function loadDetachedOverflowArchives(): DetachedOverflowArchiveEntry[] {
  try {
    if (typeof sessionStorage === "undefined") return [];
    const raw = sessionStorage.getItem(DETACHED_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (item): item is DetachedOverflowArchiveEntry =>
        Boolean(
          item &&
            typeof item === "object" &&
            typeof item.id === "string" &&
            typeof item.targetId === "string" &&
            typeof item.count === "number" &&
            typeof item.json === "string"
        )
    );
  } catch {
    return [];
  }
}
