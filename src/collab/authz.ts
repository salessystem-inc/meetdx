import {
  buildCanonicalCollabProofPayload,
  computeShapeContentDigest,
  type CertifiedManagerReceipt,
} from "./proof";
import type { BoardShapeItem } from "./types";

/**
 * Collaboration Authorization & Origin Provenance Engine (v0.7.19).
 *  - P1-01 / P1-02: Supports strict server-receipt enforcement even for direct manager ops
 *    (`requireReceiptForDirectOps`), preventing unapproved destructive operations when a
 *    peer's revocation has not yet propagated or server auth failed.
 *  - P2-02: Clearly distinguishes cryptographically INVALID signatures (`"denied"`) from
 *    valid signatures whose server receipt has not yet arrived (`"missing_key_or_receipt"`),
 *    returning `missingPeerId` / `missingReceiptId` so the engine can query the server cleanly!
 */

export interface CollabAuthzContext {
  canAnnotate: boolean;
  canClearAll: boolean;
}

export type AuthzCheckStatus = "ok" | "denied" | "missing_key_or_receipt";

export interface AuthzCheckResult {
  status: AuthzCheckStatus;
  missingPeerId?: string;
  missingReceiptId?: string;
}

export interface OriginVerificationCallbacks {
  roomId: string;
  targetId: string;
  canPeerAnnotate: (peerId: string) => boolean;
  canPeerClearAll: (peerId: string) => boolean;
  /** P1-02 (v0.7.19): When true (production server-backed mode), direct manager ops ALSO require a verified receipt */
  requireReceiptForDirectOps: boolean;
  hasCertifiedKey: (peerId: string) => boolean;
  verifyIdentityProof: (actorPeerId: string, canonicalPayload: string, proof?: string) => boolean;
  verifyManagerReceipt: (params: {
    actorPeerId: string;
    action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
    epoch: number;
    detail: string;
    embeddedReceipt?: CertifiedManagerReceipt;
  }) => "verified" | "missing" | "invalid";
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
 * P1-01 + P1-02 + P2-02 (v0.7.19): Verifies a manager-level operation.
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
}): AuthzCheckResult {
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

  const isDirectSelfManager = fromAuthz.canClearAll && (!originActorId || originActorId === fromPeerId);
  const effectiveActor = originActorId || (fromAuthz.canClearAll ? fromPeerId : "");

  // In offline/unit mode without mandatory server receipts, direct active managers pass by transport auth
  if (isDirectSelfManager && !callbacks.requireReceiptForDirectOps) {
    return { status: "ok" };
  }
  if (!effectiveActor) {
    return { status: "denied" };
  }
  // Self-impersonation guard
  if (effectiveActor === localPeerId) {
    return { status: params.localIssuedCheck() ? "ok" : "denied" };
  }

  // Direct manager under mandatory server-receipt mode: verify receipt (identity already proven by transport peer,
  // and if originProof + key exist, also verify signature)
  if (isDirectSelfManager && callbacks.requireReceiptForDirectOps) {
    if (originProof && callbacks.hasCertifiedKey(effectiveActor)) {
      const canonicalPayload = buildCanonicalCollabProofPayload({
        roomId: callbacks.roomId,
        targetId: callbacks.targetId,
        actorPeerId: effectiveActor,
        roleAtOp: "manager",
        epoch,
        action,
        detail,
      });
      if (!callbacks.verifyIdentityProof(effectiveActor, canonicalPayload, originProof)) {
        return { status: "denied" };
      }
    }
    const rcptStatus = callbacks.verifyManagerReceipt({
      actorPeerId: effectiveActor,
      action,
      epoch,
      detail,
      embeddedReceipt,
    });
    if (rcptStatus === "verified") return { status: "ok" };
    if (rcptStatus === "invalid") return { status: "denied" };
    // Missing receipt: if an embedded receiptId was provided, defer & query server for it!
    if (embeddedReceipt?.receiptId) {
      return { status: "missing_key_or_receipt", missingReceiptId: embeddedReceipt.receiptId };
    }
    return { status: "denied" };
  }

  // Relayed or non-active-manager actor -> MUST have cryptographic identity proof!
  if (!originProof) {
    return { status: "denied" };
  }
  if (!callbacks.hasCertifiedKey(effectiveActor)) {
    return {
      status: "missing_key_or_receipt",
      missingPeerId: effectiveActor,
      ...(embeddedReceipt?.receiptId ? { missingReceiptId: embeddedReceipt.receiptId } : {}),
    };
  }
  const canonicalPayload = buildCanonicalCollabProofPayload({
    roomId: callbacks.roomId,
    targetId: callbacks.targetId,
    actorPeerId: effectiveActor,
    roleAtOp: "manager",
    epoch,
    action,
    detail,
  });
  if (!callbacks.verifyIdentityProof(effectiveActor, canonicalPayload, originProof)) {
    return { status: "denied" };
  }

  // Identity signature is cryptographically VALID -> check server/authority manager receipt!
  const rcptStatus = callbacks.verifyManagerReceipt({
    actorPeerId: effectiveActor,
    action,
    epoch,
    detail,
    embeddedReceipt,
  });
  if (rcptStatus === "verified") return { status: "ok" };
  if (rcptStatus === "invalid") return { status: "denied" };

  // P2-02 (v0.7.19): Signature is valid, receipt simply hasn't arrived yet!
  // ONLY defer when an embedded receiptId is referenced (so unreceipted forged post-revocation
  // ops without a server receiptId are immediately rejected as `"denied"`, while legitimate
  // in-flight server-receipted ops safely defer and fetch the receipt from PHP!).
  if (embeddedReceipt?.receiptId) {
    return {
      status: "missing_key_or_receipt",
      missingReceiptId: embeddedReceipt.receiptId,
    };
  }
  return { status: "denied" };
}

export function verifyNewShapeCreationInSnapshot(params: {
  localPeerId: string;
  fromPeerId: string;
  shape: BoardShapeItem;
  localIssuedShapeIds: Set<string>;
  callbacks: OriginVerificationCallbacks;
}): AuthzCheckResult {
  const { localPeerId, fromPeerId, shape, callbacks } = params;
  const authorId = shape.authorPeerId;
  if (!authorId) return { status: "denied" };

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
      return { status: callbacks.verifyIdentityProof(authorId, canonical, shape.createProof) ? "ok" : "denied" };
    }
    return { status: "ok" };
  }

  if (authorId === localPeerId) {
    return { status: params.localIssuedShapeIds.has(shape.id) ? "ok" : "denied" };
  }

  if (!shape.createProof) {
    return { status: "denied" };
  }
  if (!callbacks.hasCertifiedKey(authorId)) {
    return { status: "missing_key_or_receipt", missingPeerId: authorId };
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
  return { status: callbacks.verifyIdentityProof(authorId, canonical, shape.createProof) ? "ok" : "denied" };
}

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
}): AuthzCheckResult {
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
    return { status: nextRev <= localIssuedShapeRev ? "ok" : "denied" };
  }

  const detail = `${shapeId}:${nextRev}:${nextDeleted ? 1 : 0}`;

  if (effectiveActor === existingAuthorId) {
    if (fromPeerId === existingAuthorId) {
      return { status: fromAuthz.canAnnotate || fromAuthz.canClearAll ? "ok" : "denied" };
    }
    if (!originProof) {
      return { status: "denied" };
    }
    if (!callbacks.hasCertifiedKey(existingAuthorId)) {
      return { status: "missing_key_or_receipt", missingPeerId: existingAuthorId };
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
    return { status: callbacks.verifyIdentityProof(existingAuthorId, canonicalPayload, originProof) ? "ok" : "denied" };
  }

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
