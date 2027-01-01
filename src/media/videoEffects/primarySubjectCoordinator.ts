import {
  DEFAULT_HANDOFF_ANCHOR_TTL_MS,
  type NormalizedPoint,
  type PrimarySubjectAnchorGeometry,
  type PrimarySubjectSelectionIntent,
} from "./PrimarySubjectTracker";
import type { SubjectTrackingStatus } from "./types";

export interface ApplySubjectSnapshot {
  applyRequestId: number;
  cameraSourceEpoch: number;
  baseCommittedRevision: number;
  /** Monotonic draft lifecycle epoch — incremented on cancelPreviewDraft() to invalidate discarded applies */
  draftEpoch: number;
  /** True only when the user explicitly clicked/reselected a person */
  explicitlySelectedByUser: boolean;
  /** M910-01: True whenever preview already resolved a concrete target (auto OR explicit) or explicit pick is pending */
  hasResolvedTarget: boolean;
  /** M925-04: True when a previously acquired/explicit primary target is currently lost (blocks silent stranger re-acquisition on settings Apply) */
  targetLost?: boolean;
  selectionIntent: PrimarySubjectSelectionIntent;
}

export interface LiveProductionSubjectObservation {
  cameraSourceEpoch: number;
  status: SubjectTrackingStatus;
  anchorGeometry: PrimarySubjectAnchorGeometry | null;
  colorHist?: Float32Array | null;
  observedAtMs?: number;
  /** v0.10.15: True when production tracker has entered a permanent reselection lock */
  reselectionRequired?: boolean;
}

/** v0.10.15: Matches tracker SHORT_OCCLUSION_RECOVERY_MS (< 2.6s M930-02 empty-scene threshold) */
const SHORT_OCCLUSION_HANDOFF_GRACE_MS = 1_600;
const TRANSIENT_LOSS_TICKET_WINDOW_MS = 2_500;

function cloneAnchor(
  anchor: PrimarySubjectAnchorGeometry | null | undefined,
  stripOneShotExpiry = false
): PrimarySubjectAnchorGeometry | null {
  if (!anchor) return null;
  if (stripOneShotExpiry) {
    return {
      cx: anchor.cx,
      cy: anchor.cy,
      width: anchor.width,
      height: anchor.height,
      observedAtMs: anchor.observedAtMs,
    };
  }
  return { ...anchor };
}

function cloneIntent(
  src: PrimarySubjectSelectionIntent,
  stripOneShotExpiry = false
): PrimarySubjectSelectionIntent {
  const cloned: PrimarySubjectSelectionIntent = {
    ...src,
    rawPoint: src.rawPoint ? { ...src.rawPoint } : null,
    anchorGeometry: cloneAnchor(src.anchorGeometry, stripOneShotExpiry),
    colorHist: src.colorHist ? new Float32Array(src.colorHist) : null,
  };
  if (!cloned.preserveLostLock) {
    delete cloned.preserveLostLock;
  }
  return cloned;
}

export class PrimarySubjectCoordinator {
  private cameraSourceEpoch = 0;
  private sourceIdentityKey = "";
  private nextSelectionRevision = 1;
  private nextApplyRequestId = 1;
  private draftEpoch = 1;
  private minValidDraftEpoch = 1;
  private committedExplicitOrigin = false;
  private committedHadResolvedSubject = false;
  private committedProductionStatus: SubjectTrackingStatus = "acquiring";
  private committedProductionReselectionRequired = false;
  private committed: PrimarySubjectSelectionIntent;
  private draft: PrimarySubjectSelectionIntent | null = null;
  private draftExplicitOrigin = false;
  private draftHadResolvedSubject = false;
  /** M930-02 (P1): True once an explicit click request in the current draft resolved an anchor */
  private draftRawPointConsumed = false;

  constructor() {
    this.committed = {
      mode: "auto",
      cameraSourceEpoch: 0,
      selectionRevision: 0,
      handoffNonce: 0,
      rawPoint: null,
      anchorGeometry: null,
      colorHist: null,
      issuedAtMs: Date.now(),
    };
  }

  public get currentCameraSourceEpoch(): number {
    return this.cameraSourceEpoch;
  }

  /** Persistent session selection intent (fails closed if committed target is currently lost/stale). */
  public get committedIntent(): PrimarySubjectSelectionIntent {
    const base = cloneIntent(this.committed, true);
    if (base.anchorGeometry && this.committedProductionStatus === "lost") {
      const now = Date.now();
      const obsMs = base.anchorGeometry.observedAtMs;
      const expiredAt =
        typeof obsMs === "number" && Number.isFinite(obsMs)
          ? Math.min(obsMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS, now - 1)
          : now - 1;
      base.anchorGeometry.expiresAtMs = expiredAt;
    }
    return base;
  }

  public get draftIntent(): PrimarySubjectSelectionIntent {
    return cloneIntent(this.draft ?? this.committed, false);
  }

  public get hasExplicitDraftChange(): boolean {
    if (!this.draft) return false;
    return this.draft.selectionRevision !== this.committed.selectionRevision;
  }

  public syncCameraSource(identityKey: string): number {
    if (identityKey === this.sourceIdentityKey) {
      return this.cameraSourceEpoch;
    }
    this.sourceIdentityKey = identityKey;
    this.cameraSourceEpoch += 1;
    this.draftEpoch += 1;
    this.minValidDraftEpoch = this.draftEpoch;
    const rev = this.nextSelectionRevision++;
    this.committedExplicitOrigin = false;
    this.committedHadResolvedSubject = false;
    this.committedProductionStatus = "acquiring";
    this.committedProductionReselectionRequired = false;
    this.committed = {
      mode: "auto",
      cameraSourceEpoch: this.cameraSourceEpoch,
      selectionRevision: rev,
      handoffNonce: 0,
      rawPoint: null,
      anchorGeometry: null,
      colorHist: null,
      issuedAtMs: Date.now(),
    };
    this.draft = null;
    this.draftExplicitOrigin = false;
    this.draftHadResolvedSubject = false;
    this.draftRawPointConsumed = false;
    return this.cameraSourceEpoch;
  }

  /**
   * M910-03: Syncs live production tracking observations into persistent session memory
   * WITHOUT incrementing `selectionRevision` (zero dirty churn!).
   */
  public syncProductionObservation(obs: LiveProductionSubjectObservation): void {
    if (obs.cameraSourceEpoch !== this.cameraSourceEpoch) {
      return;
    }
    this.committedProductionStatus = obs.status;
    if (typeof obs.reselectionRequired === "boolean") {
      this.committedProductionReselectionRequired = obs.reselectionRequired;
    } else if (obs.status === "tracking") {
      this.committedProductionReselectionRequired = false;
    }
    if (obs.status === "tracking" && obs.anchorGeometry) {
      this.committedHadResolvedSubject = true;
      const obsMs = obs.observedAtMs ?? obs.anchorGeometry.observedAtMs ?? Date.now();
      this.committed.anchorGeometry = {
        cx: obs.anchorGeometry.cx,
        cy: obs.anchorGeometry.cy,
        width: obs.anchorGeometry.width,
        height: obs.anchorGeometry.height,
        observedAtMs: obsMs,
      };
      if (obs.colorHist) {
        this.committed.colorHist = new Float32Array(obs.colorHist);
      }
    }
  }

  /**
   * M910-03: Starts a new preview draft from the persistent committed session state
   * (optionally refreshed with the live production engine's latest observation).
   */
  /**
   * M915-04 (P2): Creates a brand-new one-shot preview draft ticket from persistent session state
   * + optional live production observation:
   * - Healthy tracking + fresh observation -> fresh `issuedAtMs: now`, fresh `handoffNonce`, fresh `expiresAtMs`.
   * - Lost OR stale observation -> explicitly expired ticket (`expiresAtMs <= now - 1`), NEVER immortal!
   * - Genuinely empty auto -> clean `mode: "auto"`, `anchorGeometry: null`, fresh `issuedAtMs: now`.
   */
  public beginPreviewDraft(liveObs?: LiveProductionSubjectObservation | null): PrimarySubjectSelectionIntent {
    if (liveObs) {
      this.syncProductionObservation(liveObs);
    }
    this.draftEpoch += 1;
    const base = cloneIntent(this.committed, true);
    const now = Date.now();
    base.issuedAtMs = now;
    if (base.anchorGeometry) {
      const obsMs = base.anchorGeometry.observedAtMs;
      const isObservationFresh =
        typeof obsMs === "number" &&
        Number.isFinite(obsMs) &&
        now - obsMs <= DEFAULT_HANDOFF_ANCHOR_TTL_MS;
      const isHealthyLive =
        this.committedProductionStatus === "tracking" && isObservationFresh;
      // v0.10.15: A brief transient 1-frame empty blink on production (<= 1.6s, NOT reselectionRequired,
      // NOT committed preserveLostLock) must NOT immediately issue an already-expired ticket (`now - 1`)
      // that permanently poisons preview into `handoff_empty_expired`. Grant only the bounded remaining
      // recovery window (`obsMs + 2.5s`); genuine >=2.6s absences (M930-02 / M925-04 / M915-04) remain expired!
      const isTransientRecoverableLoss =
        this.committedProductionStatus === "lost" &&
        !base.preserveLostLock &&
        !this.committedProductionReselectionRequired &&
        liveObs?.reselectionRequired !== true &&
        typeof obsMs === "number" &&
        Number.isFinite(obsMs) &&
        now - obsMs >= 0 &&
        now - obsMs <= SHORT_OCCLUSION_HANDOFF_GRACE_MS;
      base.mode = "handoff_target";
      base.rawPoint = null;
      base.handoffNonce = this.nextApplyRequestId++;
      if (isHealthyLive || isTransientRecoverableLoss) {
        delete base.preserveLostLock;
        const ticketExpiresAt = isHealthyLive
          ? now + DEFAULT_HANDOFF_ANCHOR_TTL_MS
          : (obsMs as number) + TRANSIENT_LOSS_TICKET_WINDOW_MS;
        base.anchorGeometry = {
          cx: base.anchorGeometry.cx,
          cy: base.anchorGeometry.cy,
          width: base.anchorGeometry.width,
          height: base.anchorGeometry.height,
          observedAtMs: obsMs,
          expiresAtMs: ticketExpiresAt,
        };
      } else {
        const expiredAt =
          typeof obsMs === "number" && Number.isFinite(obsMs)
            ? Math.min(obsMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS, now - 1)
            : now - 1;
        base.preserveLostLock = true;
        base.anchorGeometry = {
          cx: base.anchorGeometry.cx,
          cy: base.anchorGeometry.cy,
          width: base.anchorGeometry.width,
          height: base.anchorGeometry.height,
          observedAtMs: obsMs,
          expiresAtMs: expiredAt,
        };
      }
    } else if (this.committedHadResolvedSubject && this.committedProductionStatus === "lost") {
      base.preserveLostLock = true;
    }
    this.draft = base;
    this.draftExplicitOrigin = this.committedExplicitOrigin;
    this.draftHadResolvedSubject =
      this.committedHadResolvedSubject || Boolean(base.anchorGeometry);
    this.draftRawPointConsumed = Boolean(this.draftHadResolvedSubject && !base.rawPoint);
    return this.draftIntent;
  }

  public selectDraftExplicitPoint(
    rawPoint: NormalizedPoint,
    anchorGeometry?: PrimarySubjectAnchorGeometry | null
  ): PrimarySubjectSelectionIntent {
    const next: PrimarySubjectSelectionIntent = {
      mode: "explicit_point",
      cameraSourceEpoch: this.cameraSourceEpoch,
      selectionRevision: this.nextSelectionRevision++,
      rawPoint: { x: rawPoint.x, y: rawPoint.y },
      anchorGeometry: anchorGeometry ? { ...anchorGeometry } : null,
      colorHist: null,
      issuedAtMs: Date.now(),
    };
    this.draft = next;
    this.draftExplicitOrigin = true;
    this.draftHadResolvedSubject = Boolean(anchorGeometry);
    this.draftRawPointConsumed = Boolean(anchorGeometry);
    return this.draftIntent;
  }

  public resetDraftToAuto(): PrimarySubjectSelectionIntent {
    const next: PrimarySubjectSelectionIntent = {
      mode: "reselect",
      cameraSourceEpoch: this.cameraSourceEpoch,
      selectionRevision: this.nextSelectionRevision++,
      rawPoint: null,
      anchorGeometry: null,
      colorHist: null,
      issuedAtMs: Date.now(),
    };
    this.draft = next;
    this.draftExplicitOrigin = false;
    this.draftHadResolvedSubject = false;
    this.draftRawPointConsumed = false;
    return this.draftIntent;
  }

  public updateDraftObservedAnchor(
    anchor: PrimarySubjectAnchorGeometry | null,
    colorHist?: Float32Array | null
  ): void {
    if (!this.draft) {
      this.draft = cloneIntent(this.committed, true);
      this.draftExplicitOrigin = this.committedExplicitOrigin;
      this.draftHadResolvedSubject =
        this.committedHadResolvedSubject || Boolean(this.committed.anchorGeometry);
    }
    if (anchor) {
      this.draftHadResolvedSubject = true;
      delete this.draft.preserveLostLock;
      // M930-02 (P1): Once an explicit click request resolves an actual subject anchor,
      // consume `rawPoint` so losing that subject later NEVER re-executes the stale click on a stranger!
      if (this.draft.rawPoint) {
        this.draft.rawPoint = null;
        this.draftRawPointConsumed = true;
      }
      const obsMs = anchor.observedAtMs ?? Date.now();
      this.draft.anchorGeometry = {
        cx: anchor.cx,
        cy: anchor.cy,
        width: anchor.width,
        height: anchor.height,
        observedAtMs: obsMs,
        expiresAtMs: anchor.expiresAtMs ?? obsMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS,
      };
      this.draft.colorHist = colorHist ? new Float32Array(colorHist) : null;
    } else {
      this.draft.anchorGeometry = null;
      this.draft.colorHist = null;
      const wasPreviouslyResolved =
        this.committedHadResolvedSubject ||
        Boolean(this.draft.preserveLostLock) ||
        (this.draftExplicitOrigin && (this.draftRawPointConsumed || !this.draft.rawPoint));
      if (wasPreviouslyResolved) {
        this.draft.preserveLostLock = true;
        if (this.draft.mode === "handoff_target") {
          this.draft.mode = this.draftExplicitOrigin ? "explicit_point" : "auto";
        }
      } else {
        delete this.draft.preserveLostLock;
        if (this.draft.mode === "handoff_target") {
          this.draft.mode = "auto";
        }
      }
    }
  }

  /**
   * M106-03 (v0.10.7): Refreshes the active preview draft handoff ticket across mode boundaries
   * (e.g. toggling `recognizeOtherPeople` ON -> OFF after the modal has been open > 25s) using
   * the freshest healthy tracked observation WITHOUT resurrecting a genuinely lost target or
   * extending an already-expired observation!
   */
  public refreshDraftHandoffIntent(
    liveObs?: LiveProductionSubjectObservation | null
  ): PrimarySubjectSelectionIntent {
    if (liveObs) {
      this.syncProductionObservation(liveObs);
    }
    const now = Date.now();
    const cur = this.draft ? cloneIntent(this.draft, false) : cloneIntent(this.committed, true);
    if (cur.preserveLostLock) {
      return this.draftIntent;
    }
    const draftAnc = cur.anchorGeometry;
    const draftObsMs = draftAnc?.observedAtMs;
    const isDraftAnchorFresh = Boolean(
      draftAnc &&
        typeof draftObsMs === "number" &&
        Number.isFinite(draftObsMs) &&
        now - draftObsMs <= DEFAULT_HANDOFF_ANCHOR_TTL_MS
    );
    const liveAnc =
      liveObs && liveObs.status === "tracking" && liveObs.anchorGeometry
        ? liveObs.anchorGeometry
        : null;
    const liveObsMs = liveObs?.observedAtMs ?? liveAnc?.observedAtMs;
    const isLiveAnchorFresh = Boolean(
      liveAnc &&
        typeof liveObsMs === "number" &&
        Number.isFinite(liveObsMs) &&
        now - liveObsMs <= DEFAULT_HANDOFF_ANCHOR_TTL_MS
    );

    if (isDraftAnchorFresh && draftAnc && typeof draftObsMs === "number") {
      const next: PrimarySubjectSelectionIntent = {
        ...cur,
        mode: "handoff_target",
        rawPoint: null,
        handoffNonce: this.nextApplyRequestId++,
        issuedAtMs: now,
        anchorGeometry: {
          cx: draftAnc.cx,
          cy: draftAnc.cy,
          width: draftAnc.width,
          height: draftAnc.height,
          observedAtMs: draftObsMs,
          expiresAtMs: draftObsMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS,
        },
        colorHist: cur.colorHist ? new Float32Array(cur.colorHist) : null,
      };
      delete next.preserveLostLock;
      this.draft = next;
      return this.draftIntent;
    }
    // M1011-02 (P2): Only fall back to production's `liveObs` when the draft still represents
    // the EXACT SAME committed subject (`selectionRevision` unchanged and NOT an explicit preview
    // re-pick of a different person B!). Otherwise an expired explicit draft B MUST stay expired/lost
    // and NEVER silently swap to production's person A!
    const draftTargetsSameCommittedSubject =
      cur.selectionRevision === this.committed.selectionRevision &&
      cur.mode !== "explicit_point" &&
      cur.mode !== "reselect" &&
      (!liveObs || liveObs.cameraSourceEpoch === this.cameraSourceEpoch);

    if (draftTargetsSameCommittedSubject && isLiveAnchorFresh && liveAnc && typeof liveObsMs === "number") {
      const next: PrimarySubjectSelectionIntent = {
        ...cur,
        mode: "handoff_target",
        rawPoint: null,
        handoffNonce: this.nextApplyRequestId++,
        issuedAtMs: now,
        anchorGeometry: {
          cx: liveAnc.cx,
          cy: liveAnc.cy,
          width: liveAnc.width,
          height: liveAnc.height,
          observedAtMs: liveObsMs,
          expiresAtMs: liveObsMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS,
        },
        colorHist: liveObs?.colorHist
          ? new Float32Array(liveObs.colorHist)
          : cur.colorHist
            ? new Float32Array(cur.colorHist)
            : null,
      };
      delete next.preserveLostLock;
      this.draft = next;
      return this.draftIntent;
    }

    // Expired distinct explicit draft (e.g. preview picked B while production tracked A, then >25s passed):
    // bump handoffNonce with its expired anchor intact so preview tracker deterministically enters
    // `lost` / `reselectionRequired=true` instead of silently acquiring A!
    if (!draftTargetsSameCommittedSubject && draftAnc && !isDraftAnchorFresh) {
      const expiredAt =
        typeof draftObsMs === "number" && Number.isFinite(draftObsMs)
          ? Math.min(draftObsMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS, now - 1)
          : now - 1;
      const expiredDraft: PrimarySubjectSelectionIntent = {
        ...cur,
        mode: "handoff_target",
        rawPoint: null,
        handoffNonce: this.nextApplyRequestId++,
        issuedAtMs: now,
        preserveLostLock: true,
        anchorGeometry: {
          cx: draftAnc.cx,
          cy: draftAnc.cy,
          width: draftAnc.width,
          height: draftAnc.height,
          observedAtMs: draftObsMs,
          expiresAtMs: expiredAt,
        },
        colorHist: cur.colorHist ? new Float32Array(cur.colorHist) : null,
      };
      this.draft = expiredDraft;
      return this.draftIntent;
    }
    return this.draftIntent;
  }

  /**
   * v0.10.15: When the user opens settings solely to change visual effects (same committed
   * `selectionRevision`, no explicit re-pick/reselect, no committed lost-lock) and production
   * itself is actively `"tracking"` a fresh anchor (`!reselectionRequired`), prevent a stale
   * transient-loss preview ticket from overwriting healthy production with `preserveLostLock: true`.
   * Strictly no-op when user picked a distinct target (M1011-02), when production is lost
   * (M925-04 / M930-02), or when a committed lost-lock is active.
   */
  public syncRecoveredProductionForUnchangedDraft(
    liveObs: LiveProductionSubjectObservation | null | undefined
  ): boolean {
    if (
      !liveObs ||
      liveObs.cameraSourceEpoch !== this.cameraSourceEpoch ||
      liveObs.status !== "tracking" ||
      liveObs.reselectionRequired === true ||
      !liveObs.anchorGeometry ||
      this.committed.preserveLostLock
    ) {
      return false;
    }
    const cur = this.draft;
    if (!cur) return false;
    const isUnchangedSubjectDraft =
      cur.selectionRevision === this.committed.selectionRevision &&
      cur.mode !== "explicit_point" &&
      cur.mode !== "reselect" &&
      !cur.rawPoint;
    if (!isUnchangedSubjectDraft) return false;

    const now = Date.now();
    const obsMs = liveObs.observedAtMs ?? liveObs.anchorGeometry.observedAtMs ?? now;
    if (!Number.isFinite(obsMs) || now - obsMs > DEFAULT_HANDOFF_ANCHOR_TTL_MS) {
      return false;
    }

    this.syncProductionObservation(liveObs);
    const next: PrimarySubjectSelectionIntent = {
      ...cur,
      mode: "handoff_target",
      rawPoint: null,
      handoffNonce: this.nextApplyRequestId++,
      issuedAtMs: now,
      anchorGeometry: {
        cx: liveObs.anchorGeometry.cx,
        cy: liveObs.anchorGeometry.cy,
        width: liveObs.anchorGeometry.width,
        height: liveObs.anchorGeometry.height,
        observedAtMs: obsMs,
        expiresAtMs: now + DEFAULT_HANDOFF_ANCHOR_TTL_MS,
      },
      colorHist: liveObs.colorHist
        ? new Float32Array(liveObs.colorHist)
        : this.committed.colorHist
          ? new Float32Array(this.committed.colorHist)
          : null,
    };
    delete next.preserveLostLock;
    this.draft = next;
    return true;
  }

  /**
   * M910-05: Discards the active draft AND invalidates any previously created in-flight Apply snapshots!
   */
  public cancelPreviewDraft(): void {
    this.draft = null;
    this.draftExplicitOrigin = false;
    this.draftHadResolvedSubject = false;
    this.draftRawPointConsumed = false;
    this.draftEpoch += 1;
    this.minValidDraftEpoch = this.draftEpoch;
  }

  public createApplySnapshot(): ApplySubjectSnapshot {
    const applyRequestId = this.nextApplyRequestId++;
    const base = this.draftIntent;
    const now = Date.now();
    const explicitlySelectedByUser =
      this.draftExplicitOrigin || base.mode === "explicit_point" || base.mode === "reselect";
    const anchorExpired = Boolean(
      base.anchorGeometry &&
        typeof base.anchorGeometry.expiresAtMs === "number" &&
        Number.isFinite(base.anchorGeometry.expiresAtMs) &&
        now > base.anchorGeometry.expiresAtMs
    );
    const effectiveRawPoint = this.draftRawPointConsumed ? null : base.rawPoint;
    const hadSubjectBeforeLoss = Boolean(
      base.preserveLostLock ||
        (this.committedHadResolvedSubject && base.mode !== "reselect" && !effectiveRawPoint) ||
        (this.draftExplicitOrigin && (this.draftHadResolvedSubject || this.draftRawPointConsumed) && !effectiveRawPoint)
    );
    const targetLost = Boolean(
      base.mode !== "reselect" &&
        !effectiveRawPoint &&
        ((!base.anchorGeometry && (hadSubjectBeforeLoss || explicitlySelectedByUser)) || anchorExpired)
    );
    const hasResolvedTarget = Boolean(
      base.anchorGeometry ||
        base.mode === "explicit_point" ||
        base.mode === "reselect" ||
        targetLost
    );

    let intent: PrimarySubjectSelectionIntent;
    const isExpiredLostTicket = Boolean(anchorExpired && base.preserveLostLock);
    if (base.anchorGeometry && !isExpiredLostTicket) {
      const obsMs = base.anchorGeometry.observedAtMs ?? now;
      intent = {
        ...base,
        mode: "handoff_target",
        handoffNonce: applyRequestId,
        rawPoint: null,
        anchorGeometry: {
          cx: base.anchorGeometry.cx,
          cy: base.anchorGeometry.cy,
          width: base.anchorGeometry.width,
          height: base.anchorGeometry.height,
          observedAtMs: obsMs,
          expiresAtMs: base.anchorGeometry.expiresAtMs ?? obsMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS,
        },
        issuedAtMs: now,
        ...(targetLost ? { preserveLostLock: true } : {}),
      };
    } else {
      const normalizedMode =
        base.mode === "handoff_target"
          ? explicitlySelectedByUser
            ? "explicit_point"
            : "auto"
          : base.mode;
      intent = {
        ...base,
        mode: normalizedMode,
        rawPoint: effectiveRawPoint ?? null,
        anchorGeometry: null,
        colorHist: null,
        handoffNonce: applyRequestId,
        issuedAtMs: now,
        ...(targetLost ? { preserveLostLock: true } : {}),
      };
    }
    if (!targetLost) {
      delete intent.preserveLostLock;
    }
    return {
      applyRequestId,
      cameraSourceEpoch: this.cameraSourceEpoch,
      baseCommittedRevision: this.committed.selectionRevision,
      draftEpoch: this.draftEpoch,
      explicitlySelectedByUser,
      hasResolvedTarget,
      targetLost,
      selectionIntent: intent,
    };
  }

  public validateApplySnapshot(snapshot: ApplySubjectSnapshot): { ok: boolean; reason?: string } {
    if (snapshot.cameraSourceEpoch !== this.cameraSourceEpoch) {
      return { ok: false, reason: "camera_source_epoch_changed" };
    }
    if (snapshot.draftEpoch < this.minValidDraftEpoch) {
      return { ok: false, reason: "draft_cancelled" };
    }
    if (snapshot.baseCommittedRevision !== this.committed.selectionRevision) {
      return { ok: false, reason: "committed_revision_superseded" };
    }
    const exp = snapshot.selectionIntent.anchorGeometry?.expiresAtMs;
    if (typeof exp === "number" && Number.isFinite(exp) && Date.now() > exp) {
      return { ok: false, reason: "subject_anchor_expired" };
    }
    return { ok: true };
  }

  public commitApplySnapshot(snapshot: ApplySubjectSnapshot): boolean {
    if (snapshot.cameraSourceEpoch !== this.cameraSourceEpoch) {
      return false;
    }
    if (snapshot.draftEpoch < this.minValidDraftEpoch) {
      return false;
    }
    if (snapshot.baseCommittedRevision !== this.committed.selectionRevision) {
      return false;
    }
    const persisted = cloneIntent(snapshot.selectionIntent, true);
    if (persisted.mode === "handoff_target") {
      persisted.mode = snapshot.explicitlySelectedByUser ? "explicit_point" : "auto";
    }
    this.committed = persisted;
    this.committedExplicitOrigin = snapshot.explicitlySelectedByUser;
    if (persisted.anchorGeometry) {
      this.committedHadResolvedSubject = true;
    } else if (snapshot.selectionIntent.mode === "reselect") {
      this.committedHadResolvedSubject = false;
    }
    if (snapshot.targetLost && !persisted.anchorGeometry) {
      this.committed.preserveLostLock = true;
      this.committedProductionStatus = "lost";
    } else {
      this.committedProductionStatus = persisted.anchorGeometry ? "tracking" : "acquiring";
    }
    this.draft = null;
    this.draftExplicitOrigin = false;
    this.draftHadResolvedSubject = false;
    this.draftRawPointConsumed = false;
    return true;
  }
}
