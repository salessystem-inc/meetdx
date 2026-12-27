export interface PageLeaveGuardDeps {
  /** Returns true when unsaved Web recordings, active recording, or finalizing recording exist */
  hasUnsavedOrActiveRecording: () => boolean;
  /** M20-06 (v0.7.21): Returns true when unsaved whiteboard/annotation overflow drawings exist */
  hasUnsavedCollabOverflow?: () => boolean;
  /** Disposes file transfer controller on confirmed page exit */
  disposeFileTransfer: () => void;
  /** Detaches/stops any active recording on confirmed page exit */
  stopRecordingOnUnload: () => void;
  /** Sends keepalive leave beacon & tears down WebRTC on confirmed page exit */
  leaveMeetingOnUnload: () => void;
  /** Invoked when a page is restored from browser bfcache (`pageshow` with `persisted === true`) */
  onBfcacheRestore?: () => void;
}

export interface PageLeaveHandlers {
  onBeforeUnload: (ev: BeforeUnloadEvent) => void;
  onPageHide: (ev: PageTransitionEvent) => void;
  onPageShow: (ev: PageTransitionEvent) => void;
}

/**
 * P2-01 (v0.2.37): Strictly separates page-leave warning (`beforeunload`) from actual
 * meeting/transfer teardown (`pagehide` when `!ev.persisted`).
 *
 * - `beforeunload` ONLY prevents default to show the browser confirmation dialog when unsaved
 *   or active/finalizing recordings exist; it NEVER disconnects the meeting or disposes transfers.
 *   Cancelling the dialog therefore leaves WebRTC, file transfers, recordings, and UI intact.
 * - `pagehide` performs idempotent teardown ONLY when `!ev.persisted` (actual reload/tab close),
 *   avoiding permanent destruction if the page enters bfcache.
 * - `pageshow` (`ev.persisted === true`) resets state and runs `onBfcacheRestore`.
 */
export function createPageLeaveHandlers(
  deps: PageLeaveGuardDeps
): PageLeaveHandlers {
  let teardownExecuted = false;

  const onBeforeUnload = (ev: BeforeUnloadEvent): void => {
    if (deps.hasUnsavedOrActiveRecording() || Boolean(deps.hasUnsavedCollabOverflow?.())) {
      ev.preventDefault();
      ev.returnValue = "";
    }
    // CRITICAL: NEVER call disposeFileTransfer() or leaveMeetingOnUnload() here!
  };

  const onPageHide = (ev: PageTransitionEvent): void => {
    if (ev.persisted) {
      // Entering bfcache (not closing/reloading) -> do not permanently destroy live session
      return;
    }
    if (teardownExecuted) {
      return;
    }
    teardownExecuted = true;
    try {
      deps.disposeFileTransfer();
    } catch {
      // ignore
    }
    try {
      deps.stopRecordingOnUnload();
    } catch {
      // ignore
    }
    try {
      deps.leaveMeetingOnUnload();
    } catch {
      // ignore
    }
  };

  const onPageShow = (ev: PageTransitionEvent): void => {
    if (ev.persisted) {
      teardownExecuted = false;
      deps.onBfcacheRestore?.();
    }
  };

  return {
    onBeforeUnload,
    onPageHide,
    onPageShow,
  };
}
