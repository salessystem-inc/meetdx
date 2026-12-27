import { buildCanonicalCollabProofPayload } from "./proof";

/**
 * Collaboration Authorization & Origin Provenance Engine (v0.7.14).
 * STRICT FAIL-CLOSED RULE (P1-01):
 *  - Direct operations (`fromPeerId === originActorId`) are authenticated by the transport peer
 *    and its current role/permissions.
 *  - Relayed operations (`fromPeerId !== originActorId`) REQUIRE a cryptographically valid
 *    Schnorr `originProof` signed by a server-certified key bound to
 *    `(roomId, targetId, actor, role, epoch, action, detail)`.
 *  - NEVER accepts an unverified relayed manager or author mutation!
 */

export interface CollabAuthzContext {
  canAnnotate: boolean;
  canClearAll: boolean;
}

export interface OriginVerificationCallbacks {
  roomId: string;
  targetId: string;
  canPeerAnnotate: (peerId: string) => boolean;
  canPeerClearAll: (peerId: string) => boolean;
  isCertifiedManager: (peerId: string) => boolean;
  verifyOriginProof: (
    actorPeerId: string,
    roleRequired: "manager" | "author",
    canonicalPayload: string,
    proof?: string
  ) => boolean;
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

export function extractActorFromClearId(clearId: string): string {
  if (!clearId) return "";
  const parts = clearId.split(":");
  if (parts.length >= 3 && parts[1]) {
    return parts[1];
  }
  return "";
}

export function isAuthorizedRelayedManagerOp(params: {
  localPeerId: string;
  fromPeerId: string;
  fromAuthz: CollabAuthzContext;
  originActorId: string;
  epoch: number;
  action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
  detail: string;
  originProof?: string;
  localIssuedCheck: () => boolean;
  callbacks: OriginVerificationCallbacks;
}): boolean {
  const { localPeerId, fromPeerId, fromAuthz, originActorId, epoch, action, detail, originProof, callbacks } = params;

  if (fromAuthz.canClearAll && (!originActorId || originActorId === fromPeerId)) {
    return true;
  }
  if (!originActorId) {
    return false;
  }
  if (originActorId === localPeerId) {
    return params.localIssuedCheck();
  }
  if (!callbacks.isCertifiedManager(originActorId)) {
    return false;
  }
  if (!originProof) {
    return false;
  }
  const canonicalPayload = buildCanonicalCollabProofPayload({
    roomId: callbacks.roomId,
    targetId: callbacks.targetId,
    actorPeerId: originActorId,
    roleAtOp: "manager",
    epoch,
    action,
    detail,
  });
  return callbacks.verifyOriginProof(originActorId, "manager", canonicalPayload, originProof);
}

export function isAuthorizedShapeMutationInSnapshot(params: {
  localPeerId: string;
  fromPeerId: string;
  fromAuthz: CollabAuthzContext;
  existingAuthorId: string;
  modifierPeerId: string;
  shapeId: string;
  epoch: number;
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
    epoch,
    nextRev,
    nextDeleted,
    originProof,
    localIssuedShapeRev,
    callbacks,
  } = params;

  const effectiveActor = modifierPeerId || fromPeerId;

  if (effectiveActor === localPeerId) {
    return nextRev <= localIssuedShapeRev;
  }

  const detail = `${shapeId}:${nextRev}:${nextDeleted ? 1 : 0}`;

  if (effectiveActor === existingAuthorId) {
    if (fromPeerId === existingAuthorId) {
      return fromAuthz.canAnnotate || fromAuthz.canClearAll;
    }
    if (!originProof) {
      return false;
    }
    const canonicalPayload = buildCanonicalCollabProofPayload({
      roomId: callbacks.roomId,
      targetId: callbacks.targetId,
      actorPeerId: existingAuthorId,
      roleAtOp: "author",
      epoch,
      action: "shape_mutate",
      detail,
    });
    return callbacks.verifyOriginProof(existingAuthorId, "author", canonicalPayload, originProof);
  }

  return isAuthorizedRelayedManagerOp({
    localPeerId,
    fromPeerId,
    fromAuthz,
    originActorId: effectiveActor,
    epoch,
    action: "shape_mutate",
    detail,
    originProof,
    localIssuedCheck: () => nextRev <= localIssuedShapeRev,
    callbacks,
  });
}
