/**
 * Collaboration Authorization Engine (v0.7.10).
 * Centralizes all ownership & privilege checks so no live op, snapshot, or chunk path
 * can bypass drawing / management authorization (P1-01).
 */

export interface CollabAuthzContext {
  canAnnotate: boolean;
  canClearAll: boolean;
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
 * Determines whether `fromPeerId` is authorized to apply a tombstone or deletion-state change
 * for `shapeAuthorPeerId` inside a snapshot merge (P1-01).
 * A normal participant (`!canClearAll`) can NEVER delete or mutate the deletion state
 * of a shape authored by another participant!
 */
export function canSnapshotPeerAssertShapeDeletion(
  fromPeerId: string,
  shapeAuthorPeerId: string,
  authz: CollabAuthzContext
): boolean {
  if (authz.canClearAll) return true;
  return authz.canAnnotate && fromPeerId === shapeAuthorPeerId;
}
