export interface OwnedFileTransferLike {
  dispose(): void;
}

/**
 * F815-01 (v0.8.16): Per-admission ownership helper for `FileTransferController`.
 *
 * Ensures an admission's cleanup:
 *  1. Disposes ONLY its own `ownedController` instance (idempotent), and
 *  2. Clears the shared `ref.current = null` ONLY when `ref.current === ownedController`.
 *
 * A stale/cancelled/rejected admission waiting on shared Core initialization can NEVER
 * dispose or null out a newer meeting's active `FileTransferController`.
 */
export function disposeOwnedFileTransferController<T extends OwnedFileTransferLike>(
  ref: { current: T | null },
  ownedController: T | null | undefined
): boolean {
  if (!ownedController) return false;
  ownedController.dispose();
  if (ref.current === ownedController) {
    ref.current = null;
    return true;
  }
  return false;
}

/**
 * Installs a newly created admission `FileTransferController` into the shared ref,
 * cleanly disposing any previous controller and returning the owned instance to the caller.
 */
export function installOwnedFileTransferController<T extends OwnedFileTransferLike>(
  ref: { current: T | null },
  nextController: T
): T {
  const prev = ref.current;
  if (prev && prev !== nextController) {
    prev.dispose();
  }
  ref.current = nextController;
  return nextController;
}
