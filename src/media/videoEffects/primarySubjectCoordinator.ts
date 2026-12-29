import type {
  PrimarySubjectAnchorGeometry,
  PrimarySubjectSelectionIntent,
  NormalizedPoint,
} from "./PrimarySubjectTracker";

export interface ApplySubjectSnapshot {
  applyRequestId: number;
  cameraSourceEpoch: number;
  baseCommittedRevision: number;
  selectionIntent: PrimarySubjectSelectionIntent;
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
      rawPoint: null,
      anchorGeometry: null,
      issuedAtMs: Date.now(),
    };
  }

  public get currentCameraSourceEpoch(): number {
    return this.cameraSourceEpoch;
  }

  public get committedIntent(): PrimarySubjectSelectionIntent {
    return {
      ...this.committed,
      rawPoint: this.committed.rawPoint ? { ...this.committed.rawPoint } : null,
      anchorGeometry: this.committed.anchorGeometry ? { ...this.committed.anchorGeometry } : null,
    };
  }

  public get draftIntent(): PrimarySubjectSelectionIntent {
    const src = this.draft ?? this.committed;
    return {
      ...src,
      rawPoint: src.rawPoint ? { ...src.rawPoint } : null,
      anchorGeometry: src.anchorGeometry ? { ...src.anchorGeometry } : null,
    };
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
      rawPoint: null,
      anchorGeometry: null,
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
      issuedAtMs: Date.now(),
    };
    this.draft = next;
    return this.draftIntent;
  }

  public updateDraftObservedAnchor(anchor: PrimarySubjectAnchorGeometry | null): void {
    if (!this.draft) {
      this.draft = this.committedIntent;
    }
    this.draft.anchorGeometry = anchor ? { ...anchor } : null;
  }

  public cancelPreviewDraft(): void {
    this.draft = null;
  }

  public createApplySnapshot(): ApplySubjectSnapshot {
    const intent = this.draftIntent;
    return {
      applyRequestId: this.nextApplyRequestId++,
      cameraSourceEpoch: this.cameraSourceEpoch,
      baseCommittedRevision: this.committed.selectionRevision,
      selectionIntent: intent,
    };
  }

  public commitApplySnapshot(snapshot: ApplySubjectSnapshot): boolean {
    if (snapshot.cameraSourceEpoch !== this.cameraSourceEpoch) {
      return false;
    }
    if (snapshot.baseCommittedRevision !== this.committed.selectionRevision) {
      return false;
    }
    this.committed = {
      ...snapshot.selectionIntent,
      rawPoint: snapshot.selectionIntent.rawPoint ? { ...snapshot.selectionIntent.rawPoint } : null,
      anchorGeometry: snapshot.selectionIntent.anchorGeometry
        ? { ...snapshot.selectionIntent.anchorGeometry }
        : null,
    };
    this.draft = null;
    return true;
  }
}
