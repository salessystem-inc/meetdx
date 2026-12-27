import { describe, expect, it, vi } from "vitest";
import { createPageLeaveHandlers } from "./pageLeaveGuard";

function makeBeforeUnloadEvent(): {
  ev: BeforeUnloadEvent;
  preventDefault: ReturnType<typeof vi.fn>;
  getReturnValue: () => unknown;
} {
  let retVal: unknown = undefined;
  const preventDefault = vi.fn();
  const ev = {
    preventDefault,
    get returnValue() {
      return retVal;
    },
    set returnValue(v: unknown) {
      retVal = v;
    },
  } as unknown as BeforeUnloadEvent;
  return { ev, preventDefault, getReturnValue: () => retVal };
}

function makePageTransitionEvent(persisted: boolean): PageTransitionEvent {
  return { persisted } as unknown as PageTransitionEvent;
}

describe("createPageLeaveHandlers (P2-01 v0.2.37 beforeunload vs pagehide separation)", () => {
  it("cancelling beforeunload warning while unsaved Web recording exists NEVER disposes file transfers or disconnects the meeting", () => {
    const disposeFileTransfer = vi.fn();
    const stopRecordingOnUnload = vi.fn();
    const leaveMeetingOnUnload = vi.fn();

    const handlers = createPageLeaveHandlers({
      hasUnsavedOrActiveRecording: () => true,
      disposeFileTransfer,
      stopRecordingOnUnload,
      leaveMeetingOnUnload,
    });

    // User presses Reload / Close -> browser fires beforeunload -> user clicks Cancel (no pagehide follows!)
    const { ev, preventDefault, getReturnValue } = makeBeforeUnloadEvent();
    handlers.onBeforeUnload(ev);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(getReturnValue()).toBe("");
    // Meeting, file transfers, and recording MUST stay completely alive!
    expect(disposeFileTransfer).not.toHaveBeenCalled();
    expect(stopRecordingOnUnload).not.toHaveBeenCalled();
    expect(leaveMeetingOnUnload).not.toHaveBeenCalled();
  });

  it("does not trigger beforeunload warning when no active, finalizing, or retained recordings exist", () => {
    const disposeFileTransfer = vi.fn();
    const stopRecordingOnUnload = vi.fn();
    const leaveMeetingOnUnload = vi.fn();

    const handlers = createPageLeaveHandlers({
      hasUnsavedOrActiveRecording: () => false,
      disposeFileTransfer,
      stopRecordingOnUnload,
      leaveMeetingOnUnload,
    });

    const { ev, preventDefault, getReturnValue } = makeBeforeUnloadEvent();
    handlers.onBeforeUnload(ev);

    expect(preventDefault).not.toHaveBeenCalled();
    expect(getReturnValue()).toBeUndefined();
    expect(disposeFileTransfer).not.toHaveBeenCalled();
    expect(leaveMeetingOnUnload).not.toHaveBeenCalled();
  });

  it("runs teardown exactly once on confirmed navigation (pagehide with persisted=false)", () => {
    const order: string[] = [];
    const handlers = createPageLeaveHandlers({
      hasUnsavedOrActiveRecording: () => true,
      disposeFileTransfer: () => order.push("disposeFileTransfer"),
      stopRecordingOnUnload: () => order.push("stopRecordingOnUnload"),
      leaveMeetingOnUnload: () => order.push("leaveMeetingOnUnload"),
    });

    // 1. Warning shown on beforeunload
    const { ev } = makeBeforeUnloadEvent();
    handlers.onBeforeUnload(ev);
    expect(order).toEqual([]);

    // 2. User confirms Leave -> pagehide (persisted=false) fires -> teardown executes once
    handlers.onPageHide(makePageTransitionEvent(false));
    handlers.onPageHide(makePageTransitionEvent(false)); // Idempotent second call ignored
    expect(order).toEqual([
      "disposeFileTransfer",
      "stopRecordingOnUnload",
      "leaveMeetingOnUnload",
    ]);
  });

  it("skips permanent teardown on bfcache pagehide (persisted=true) and notifies onBfcacheRestore on pageshow", () => {
    const disposeFileTransfer = vi.fn();
    const stopRecordingOnUnload = vi.fn();
    const leaveMeetingOnUnload = vi.fn();
    const onBfcacheRestore = vi.fn();

    const handlers = createPageLeaveHandlers({
      hasUnsavedOrActiveRecording: () => false,
      disposeFileTransfer,
      stopRecordingOnUnload,
      leaveMeetingOnUnload,
      onBfcacheRestore,
    });

    // Entering bfcache
    handlers.onPageHide(makePageTransitionEvent(true));
    expect(disposeFileTransfer).not.toHaveBeenCalled();
    expect(leaveMeetingOnUnload).not.toHaveBeenCalled();

    // Restored from bfcache
    handlers.onPageShow(makePageTransitionEvent(true));
    expect(onBfcacheRestore).toHaveBeenCalledTimes(1);

    // Subsequent real close still tears down cleanly
    handlers.onPageHide(makePageTransitionEvent(false));
    expect(disposeFileTransfer).toHaveBeenCalledTimes(1);
    expect(stopRecordingOnUnload).toHaveBeenCalledTimes(1);
    expect(leaveMeetingOnUnload).toHaveBeenCalledTimes(1);
  });
  it("M20-06 (v0.7.21): triggers beforeunload warning when unsaved collab overflow exists even with zero active recordings", () => {
    const disposeFileTransfer = vi.fn();
    const stopRecordingOnUnload = vi.fn();
    const leaveMeetingOnUnload = vi.fn();

    const handlers = createPageLeaveHandlers({
      hasUnsavedOrActiveRecording: () => false,
      hasUnsavedCollabOverflow: () => true,
      disposeFileTransfer,
      stopRecordingOnUnload,
      leaveMeetingOnUnload,
    });

    const { ev, preventDefault, getReturnValue } = makeBeforeUnloadEvent();
    handlers.onBeforeUnload(ev);

    expect(preventDefault).toHaveBeenCalledTimes(1);
    expect(getReturnValue()).toBe("");
    expect(disposeFileTransfer).not.toHaveBeenCalled();
    expect(leaveMeetingOnUnload).not.toHaveBeenCalled();
  });
});
