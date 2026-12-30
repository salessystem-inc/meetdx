import {
  DEFAULT_HANDOFF_ANCHOR_TTL_MS,
  type NormalizedPoint,
  type PrimarySubjectAnchorGeometry,
  type PrimarySubjectSelectionIntent,
} from "./PrimarySubjectTracker";

export interface ApplySubjectSnapshot {
  applyRequestId: number;
  cameraSourceEpoch: number;
  baseCommittedRevision: number;
  /** True only when the user explicitly clicked/reselected a person (false for default auto mode) */
  explicitlySelectedByUser: boolean;
  selectionIntent: PrimarySubjectSelectionIntent;
}

function cloneIntent(src: PrimarySubjectSelectionIntent): PrimarySubjectSelectionIntent {
  return {
    ...src,
    rawPoint: src.rawPoint ? { ...src.rawPoint } : null,
    anchorGeometry: src.anchorGeometry ? { ...src.anchorGeometry } : null,
    colorHist: src.colorHist ? new Float32Array(src.colorHist) : null,
  };
}

export class PrimarySubjectCoordinator {
  private cameraSourceEpoch = 0;
  private sourceIdentityKey = "";
  private nextSelectionRevision = 1;
  private nextApplyRequestId = 1;
  private committed: PrimarySubjectSelectionIntent;
  private draft: PrimarySubjectSelectionIntent | null = null;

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

  public get committedIntent(): PrimarySubjectSelectionIntent {
    return cloneIntent(this.committed);
  }

  public get draftIntent(): PrimarySubjectSelectionIntent {
    return cloneIntent(this.draft ?? this.committed);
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
    const rev = this.nextSelectionRevision++;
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
    return this.cameraSourceEpoch;
  }

  public beginPreviewDraft(): PrimarySubjectSelectionIntent {
    this.draft = this.committedIntent;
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
    return this.draftIntent;
  }

  /**
   * Updates the draft's latest observed preview target anchor & ephemeral color signature
   * WITHOUT incrementing `selectionRevision` (prevents dirty churn & preserves 10s display deadline).
   */
  public updateDraftObservedAnchor(
    anchor: PrimarySubjectAnchorGeometry | null,
    colorHist?: Float32Array | null
  ): void {
    if (!this.draft) {
      this.draft = this.committedIntent;
    }
    if (anchor) {
      const obsMs = anchor.observedAtMs ?? Date.now();
      this.draft.anchorGeometry = {
        ...anchor,
        observedAtMs: obsMs,
        expiresAtMs: anchor.expiresAtMs ?? obsMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS,
      };
      this.draft.colorHist = colorHist ? new Float32Array(colorHist) : null;
    } else {
      this.draft.anchorGeometry = null;
      this.draft.colorHist = null;
    }
  }

  public cancelPreviewDraft(): void {
    this.draft = null;
  }

  /**
   * Builds an immutable Apply transaction snapshot.
   * - Stamps a unique `handoffNonce = applyRequestId` so production ALWAYS re-binds even if
   *   `selectionRevision` is unchanged (M092-01-A).
   * - If preview has already resolved and tracked a live `anchorGeometry`, clears stale `rawPoint`
   *   and emits `mode: "handoff_target"` so production binds to the CURRENTLY tracked person rather
   *   than replaying an old click coordinate (M092-01-C)!
   */
  public createApplySnapshot(): ApplySubjectSnapshot {
    const applyRequestId = this.nextApplyRequestId++;
    const base = this.draftIntent;
    const now = Date.now();
    let intent: PrimarySubjectSelectionIntent;
    if (base.anchorGeometry) {
      const obsMs = base.anchorGeometry.observedAtMs ?? now;
      intent = {
        ...base,
        mode: "handoff_target",
        handoffNonce: applyRequestId,
        rawPoint: null,
        anchorGeometry: {
          ...base.anchorGeometry,
          observedAtMs: obsMs,
          expiresAtMs: base.anchorGeometry.expiresAtMs ?? obsMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS,
        },
        issuedAtMs: now,
      };
    } else {
      intent = {
        ...base,
        handoffNonce: applyRequestId,
        issuedAtMs: now,
      };
    }
    const explicitlySelectedByUser =
      base.mode === "explicit_point" || base.mode === "reselect";
    return {
      applyRequestId,
      cameraSourceEpoch: this.cameraSourceEpoch,
      baseCommittedRevision: this.committed.selectionRevision,
      explicitlySelectedByUser,
      selectionIntent: intent,
    };
  }

  /** Read-only staleness check used BEFORE starting production configure (M092-01-D). */
  public validateApplySnapshot(snapshot: ApplySubjectSnapshot): { ok: boolean; reason?: string } {
    if (snapshot.cameraSourceEpoch !== this.cameraSourceEpoch) {
      return { ok: false, reason: "camera_source_epoch_changed" };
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
    // Verify epoch & revision concurrency strictly; do NOT re-fail on anchor TTL after production already verified!
    if (snapshot.cameraSourceEpoch !== this.cameraSourceEpoch) {
      return false;
    }
    if (snapshot.baseCommittedRevision !== this.committed.selectionRevision) {
      return false;
    }
    this.committed = cloneIntent(snapshot.selectionIntent);
    this.draft = null;
    return true;
  }
}
