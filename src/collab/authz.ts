import {
  buildCanonicalCollabProofPayload,
  computeShapeContentDigest,
  type CertifiedManagerReceipt,
} from "./proof";
import type { BoardShapeItem } from "./types";

/**
 * Collaboration Authorization & Origin Provenance Engine (v0.7.17).
 * Strictly separates:
 *  1. Peer Identity (`verifyIdentityProof` via server-certified `room_collab_keys`), AND
 *  2. Time- & Target-Scoped Manager Authorization (`verifyManagerReceipt` via server-certified
 *     `room_collab_receipts` or trusted authority Schnorr signature).
 *
 * Revoking a co-host immediately stops any NEW manager operations (both direct and relayed!),
 * while preserving recoverability of legitimate PRE-revocation operations that already hold a
 * server/authority receipt (P1-01).
 */

export interface CollabAuthzContext {
  canAnnotate: boolean;
  canClearAll: boolean;
}

export type AuthzCheckStatus = "ok" | "denied" | "missing_key_or_receipt";

export interface OriginVerificationCallbacks {
  roomId: string;
  targetId: string;
  canPeerAnnotate: (peerId: string) => boolean;
  canPeerClearAll: (peerId: string) => boolean;
  hasCertifiedKey: (peerId: string) => boolean;
  /** Cryptographic identity proof verifier (pure identity, no sticky role flag!) */
  verifyIdentityProof: (actorPeerId: string, canonicalPayload: string, proof?: string) => boolean;
  /** Verifies that the server/authority authorized `(roomId, targetId, actorPeerId, action, epoch, detail)` */
  verifyManagerReceipt: (params: {
    actorPeerId: string;
    action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
    epoch: number;
    detail: string;
    embeddedReceipt?: CertifiedManagerReceipt;
  }) => boolean;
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

/**
 * P1-01 & P1-02 (v0.7.17): Verifies a manager-level operation inside ANY snapshot (including initial sync!).
 *  - Direct from a CURRENT manager acting as themselves (`fromPeerId === originActorId && fromAuthz.canClearAll`): `"ok"`.
 *  - Otherwise (relayed OR revoked/departed actor): STRICTLY REQUIRES BOTH:
 *      (a) valid server/authority `CertifiedManagerReceipt` for this exact `(roomId, targetId, actor, action, epoch, detail)`, AND
 *      (b) valid Schnorr `originProof` signed by `originActorId`'s certified key!
 *  - If `originProof` is present but `originActorId`'s key or receipt hasn't arrived yet, returns `"missing_key_or_receipt"`
 *    so the engine can safely defer without mutating state; if `originProof` is absent or cryptographically invalid, returns `"denied"`.
 */
export function verifyManagerOpInSnapshot(params: {
  localPeerId: string;
  fromPeerId: string;
  fromAuthz: CollabAuthzContext;
  originActorId: string;
  epoch: number;
  action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
  detail: string;
  originProof?: string;
  embeddedReceipt?: CertifiedManagerReceipt;
  localIssuedCheck: () => boolean;
  callbacks: OriginVerificationCallbacks;
}): AuthzCheckStatus {
  const {
    localPeerId,
    fromPeerId,
    fromAuthz,
    originActorId,
    epoch,
    action,
    detail,
    originProof,
    embeddedReceipt,
    callbacks,
  } = params;

  // Direct from a currently authorized manager acting as themselves
  if (fromAuthz.canClearAll && (!originActorId || originActorId === fromPeerId)) {
    return "ok";
  }
  if (!originActorId) {
    return "denied";
  }
  // Self-impersonation guard
  if (originActorId === localPeerId) {
    return params.localIssuedCheck() ? "ok" : "denied";
  }
  // No cryptographic proof at all -> immediately denied (never deferred!)
  if (!originProof) {
    return "denied";
  }

  // 1. Verify peer identity signature
  if (!callbacks.hasCertifiedKey(originActorId)) {
    return "missing_key_or_receipt";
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
  if (!callbacks.verifyIdentityProof(originActorId, canonicalPayload, originProof)) {
    return "denied";
  }

  // 2. Verify time- and target-scoped server/authority manager receipt!
  const receiptOk = callbacks.verifyManagerReceipt({
    actorPeerId: originActorId,
    action,
    epoch,
    detail,
    embeddedReceipt,
  });
  if (!receiptOk) {
    // If an embedded receipt was provided and failed verification -> hard denied!
    if (embeddedReceipt) return "denied";
    // Otherwise could be awaiting server `meeting_control.collab_receipts` sync OR a revoked cohost's forged op
    // Treat as missing_key_or_receipt (deferred safely without mutating state!) if actor has a valid key sig;
    // forged ops from revoked cohosts will NEVER obtain a server receipt and will time out without mutating state!
    return "denied";
  }
  return "ok";
}

/**
 * P2-01 (v0.7.17): Verifies authorship & content integrity for a NEW shape (`!existing`) in a snapshot!
 *  - Direct from the author (`fromPeerId === sh.authorPeerId`): transport-authenticated (and verified if `createProof` + key present).
 *  - Relayed from another peer (`fromPeerId !== sh.authorPeerId`): STRICTLY REQUIRES a valid Schnorr `sh.createProof`
 *    signed by `sh.authorPeerId`'s certified key binding `(roomId, targetId, shapeId, pageId, authorPeerId, boardEpoch, contentDigest)`!
 */
export function verifyNewShapeCreationInSnapshot(params: {
  localPeerId: string;
  fromPeerId: string;
  shape: BoardShapeItem;
  localIssuedShapeIds: Set<string>;
  callbacks: OriginVerificationCallbacks;
}): AuthzCheckStatus {
  const { localPeerId, fromPeerId, shape, callbacks } = params;
  const authorId = shape.authorPeerId;
  if (!authorId) return "denied";

  // Direct from the shape's own author -> transport peer proves authorship
  if (fromPeerId === authorId) {
    if (shape.createProof && callbacks.hasCertifiedKey(authorId)) {
      const digest = computeShapeContentDigest(shape);
      const canonical = buildCanonicalCollabProofPayload({
        roomId: callbacks.roomId,
        targetId: callbacks.targetId,
        actorPeerId: authorId,
        roleAtOp: "author",
        epoch: shape.boardEpoch ?? 1,
        action: "shape_create",
        detail: `${shape.id}:${digest}`,
      });
      return callbacks.verifyIdentityProof(authorId, canonical, shape.createProof) ? "ok" : "denied";
    }
    return "ok";
  }

  // Self-impersonation guard: remote peer cannot forge a new shape claiming `localPeerId` drew it!
  if (authorId === localPeerId) {
    return params.localIssuedShapeIds.has(shape.id) ? "ok" : "denied";
  }

  // Relayed new shape from a third party -> MUST carry a valid Schnorr `createProof` from `authorId`!
  if (!shape.createProof) {
    return "denied";
  }
  if (!callbacks.hasCertifiedKey(authorId)) {
    return "missing_key_or_receipt";
  }
  const digest = computeShapeContentDigest(shape);
  const canonical = buildCanonicalCollabProofPayload({
    roomId: callbacks.roomId,
    targetId: callbacks.targetId,
    actorPeerId: authorId,
    roleAtOp: "author",
    epoch: shape.boardEpoch ?? 1,
    action: "shape_create",
    detail: `${shape.id}:${digest}`,
  });
  return callbacks.verifyIdentityProof(authorId, canonical, shape.createProof) ? "ok" : "denied";
}

/**
 * Verifies a shape mutation (`rev`, `deleted`, `deletedByPeerId`) against the immutable `existingAuthorId`.
 */
export function verifyShapeMutationInSnapshot(params: {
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
  embeddedReceipt?: CertifiedManagerReceipt;
  localIssuedShapeRev: number;
  callbacks: OriginVerificationCallbacks;
}): AuthzCheckStatus {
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
    embeddedReceipt,
    localIssuedShapeRev,
    callbacks,
  } = params;

  const effectiveActor = modifierPeerId || fromPeerId;

  if (effectiveActor === localPeerId) {
    return nextRev <= localIssuedShapeRev ? "ok" : "denied";
  }

  const detail = `${shapeId}:${nextRev}:${nextDeleted ? 1 : 0}`;

  // Case 1: Original shape author modifying/undoing/redoing their own shape
  if (effectiveActor === existingAuthorId) {
    if (fromPeerId === existingAuthorId) {
      return fromAuthz.canAnnotate || fromAuthz.canClearAll ? "ok" : "denied";
    }
    if (!originProof) {
      return "denied";
    }
    if (!callbacks.hasCertifiedKey(existingAuthorId)) {
      return "missing_key_or_receipt";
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
    return callbacks.verifyIdentityProof(existingAuthorId, canonicalPayload, originProof) ? "ok" : "denied";
  }

  // Case 2: Manager moderating/deleting another participant's shape
  return verifyManagerOpInSnapshot({
    localPeerId,
    fromPeerId,
    fromAuthz,
    originActorId: effectiveActor,
    epoch,
    action: "shape_mutate",
    detail,
    originProof,
    embeddedReceipt,
    localIssuedCheck: () => nextRev <= localIssuedShapeRev,
    callbacks,
  });
}
