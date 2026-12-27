/**
 * Collaboration Authorization & Origin Provenance Engine (v0.7.12).
 * Distinguishes the *relaying transport peer* (`fromPeerId`) from the *original operation actor*
 * (`originActorId`), enforcing immutable ownership, non-forgeable self-origin checks, and
 * manager privilege verification across live ops and relayed snapshots (P1-01 & P2-01).
 */

export interface CollabAuthzContext {
  canAnnotate: boolean;
  canClearAll: boolean;
}

export interface OriginVerificationCallbacks {
  canPeerAnnotate: (peerId: string) => boolean;
  canPeerClearAll: (peerId: string) => boolean;
  isKnownManager: (peerId: string) => boolean;
  /** Optional cryptographic verifier for relayed manager operations */
  verifyOriginProof?: (actorPeerId: string, canonicalPayload: string, proof?: string) => boolean;
}

export function canPeerMutateShapeDeletion(
  actorPeerId: string,
  shapeAuthorPeerId: string,
  authz: CollabAuthzContext
): boolean {
  if (!actorPeerId || !shapeAuthorPeerId) return false;
  if (authz.canClearAll) return true;
  return authz.canAnnotate && actorPeerId === shapeAuthorPeerId;
}

export function canPeerAcceptSnapshotEnvelope(params: {
  isBoardReplace: boolean;
  isSolicited: boolean;
  authz: CollabAuthzContext;
}): boolean {
  if (params.isBoardReplace) {
    return params.authz.canClearAll;
  }
  if (!params.authz.canAnnotate && !params.authz.canClearAll) {
    return false;
  }
  return params.isSolicited || params.authz.canClearAll;
}

/**
 * Extracts the actor peer ID embedded in a deterministic clearId (`"<epoch>:<actorPeerId>:<opId>"`).
 */
export function extractActorFromClearId(clearId: string): string {
  if (!clearId) return "";
  const parts = clearId.split(":");
  if (parts.length >= 3 && parts[1]) {
    return parts[1];
  }
  return "";
}

/**
 * Verifies whether a manager-level operation (whole-board clear, page clear, page delete,
 * or foreign shape deletion) carried inside a snapshot has legitimate manager provenance,
 * EVEN when relayed by a non-manager participant after the Host departed (P2-01), while
 * blocking self-impersonation and forged claims (P1-01).
 */
export function isAuthorizedRelayedManagerOp(params: {
  localPeerId: string;
  fromPeerId: string;
  fromAuthz: CollabAuthzContext;
  originActorId: string;
  canonicalPayload: string;
  originProof?: string;
  localIssuedCheck: () => boolean;
  callbacks: OriginVerificationCallbacks;
}): boolean {
  const { localPeerId, fromPeerId, fromAuthz, originActorId, canonicalPayload, originProof, callbacks } = params;
  // Direct from an active manager -> authorized
  if (fromAuthz.canClearAll && (!originActorId || originActorId === fromPeerId)) {
    return true;
  }
  if (!originActorId) {
    return fromAuthz.canClearAll;
  }
  // Self-impersonation guard: a remote peer can NEVER claim `localPeerId` issued a manager op we did not issue!
  if (originActorId === localPeerId) {
    return params.localIssuedCheck();
  }
  // Check whether the original actor is a current OR historical manager of this meeting
  const actorIsManager =
    callbacks.canPeerClearAll(originActorId) || callbacks.isKnownManager(originActorId);
  if (!actorIsManager) {
    return false;
  }
  // If cryptographic proof verifier is wired, require valid proof for relayed ops
  if (fromPeerId !== originActorId && callbacks.verifyOriginProof) {
    return callbacks.verifyOriginProof(originActorId, canonicalPayload, originProof);
  }
  return true;
}

/**
 * Verifies whether a shape state mutation (`rev`, `deleted`, `deletedByPeerId`) inside a
 * snapshot is authorized with respect to the **immutable existing owner** (`existingAuthorId`),
 * supporting both direct updates and legitimate relayed manager/author operations.
 */
export function isAuthorizedShapeMutationInSnapshot(params: {
  localPeerId: string;
  fromPeerId: string;
  fromAuthz: CollabAuthzContext;
  existingAuthorId: string;
  modifierPeerId: string;
  shapeId: string;
  nextRev: number;
  nextDeleted: boolean;
  originProof?: string;
  localIssuedShapeRev: number;
  callbacks: OriginVerificationCallbacks;
}): boolean {
  const {
    localPeerId,
    fromPeerId,
    fromAuthz,
    existingAuthorId,
    modifierPeerId,
    shapeId,
    nextRev,
    nextDeleted,
    originProof,
    localIssuedShapeRev,
    callbacks,
  } = params;

  const effectiveActor = modifierPeerId || fromPeerId;

  // Self-impersonation guard: nobody can forge a higher revision claiming `localPeerId` modified it!
  if (effectiveActor === localPeerId) {
    return nextRev <= localIssuedShapeRev;
  }

  // Case 1: Original shape author modifying/undoing/redoing their own shape
  if (effectiveActor === existingAuthorId) {
    if (!callbacks.canPeerAnnotate(existingAuthorId) && !callbacks.isKnownManager(existingAuthorId)) {
      return false;
    }
    if (fromPeerId !== existingAuthorId && callbacks.verifyOriginProof) {
      return callbacks.verifyOriginProof(
        existingAuthorId,
        `shape:${shapeId}:${nextRev}:${nextDeleted ? 1 : 0}`,
        originProof
      );
    }
    return true;
  }

  // Case 2: Manager moderating/deleting another participant's shape (direct OR relayed!)
  return isAuthorizedRelayedManagerOp({
    localPeerId,
    fromPeerId,
    fromAuthz,
    originActorId: effectiveActor,
    canonicalPayload: `shape:${shapeId}:${nextRev}:${nextDeleted ? 1 : 0}`,
    originProof,
    localIssuedCheck: () => nextRev <= localIssuedShapeRev,
    callbacks,
  });
}
