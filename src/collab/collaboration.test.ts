import { describe, expect, it, vi } from "vitest";
import {
  CollabBoardEngine,
  clientPointToNormalized,
  computeContainedContentRect,
  normalizedToCanvasPoint,
} from "./collabBoardEngine";
import {
  createInitialActiveSpeakerState,
  evaluateActiveSpeaker,
  resolveMeetingStage,
} from "./layoutController";
import {
  COMPOSITE_QUALITY_PRESETS,
  computeCompositeLayout,
  getSupportedRecordingFormats,
} from "../media/meetingCompositeRecorder";
import { BOARD_EXPORT_FORMAT, BOARD_EXPORT_VERSION, COLLAB_PROTOCOL_VERSION } from "./types";

function makePair(opts?: {
  roomId?: string;
  targetId?: string;
  canAnnotateA?: boolean;
  canAnnotateB?: boolean;
  canClearA?: boolean;
  canClearB?: boolean;
}) {
  const roomId = opts?.roomId ?? "room-collab";
  const targetId = opts?.targetId ?? "whiteboard";
  const wireFromA: string[] = [];
  const wireFromB: string[] = [];

  const engA = new CollabBoardEngine({
    roomId,
    targetId,
    localPeerId: "peer-a",
    localDisplayName: "Alice",
    canPeerAnnotate: (pid) => (pid === "peer-a" ? (opts?.canAnnotateA ?? true) : (opts?.canAnnotateB ?? true)),
    canPeerClearAll: (pid) => (pid === "peer-a" ? (opts?.canClearA ?? true) : (opts?.canClearB ?? false)),
    onBroadcast: (w) => wireFromA.push(w),
  });

  const engB = new CollabBoardEngine({
    roomId,
    targetId,
    localPeerId: "peer-b",
    localDisplayName: "Bob",
    canPeerAnnotate: (pid) => (pid === "peer-a" ? (opts?.canAnnotateA ?? true) : (opts?.canAnnotateB ?? true)),
    canPeerClearAll: (pid) => (pid === "peer-a" ? (opts?.canClearA ?? true) : (opts?.canClearB ?? false)),
    onBroadcast: (w) => wireFromB.push(w),
  });

  const flush = () => {
    while (wireFromA.length > 0 || wireFromB.length > 0) {
      const aMsgs = wireFromA.splice(0, wireFromA.length);
      for (const m of aMsgs) engB.applyRemotePayload("peer-a", m);
      const bMsgs = wireFromB.splice(0, wireFromB.length);
      for (const m of bMsgs) engA.applyRemotePayload("peer-b", m);
    }
  };

  return { engA, engB, wireFromA, wireFromB, flush };
}

describe("MeetDX v0.7.0 Collaboration Engines (Items 01-25)", () => {
  it("Item 02: normalized coordinates align accurately across mismatched aspect ratios with letterboxing/pillarboxing", () => {
    // 16:9 content inside 4:3 container (letterboxed top/bottom)
    const rect1 = computeContainedContentRect(800, 600, 1920, 1080);
    expect(rect1.width).toBe(800);
    expect(rect1.height).toBeCloseTo(450, 1);
    expect(rect1.y).toBeCloseTo(75, 1);

    // Center of letterboxed content maps to (0.5, 0.5)
    const norm = clientPointToNormalized(400, 300, rect1)!;
    expect(norm.x).toBeCloseTo(0.5, 3);
    expect(norm.y).toBeCloseTo(0.5, 3);

    // Same normalized point rendered on a different 21:9 ultrawide monitor (pillarboxed)
    const rect2 = computeContainedContentRect(2100, 900, 1920, 1080);
    const mapped = normalizedToCanvasPoint(norm, rect2);
    expect(mapped.x).toBeCloseTo(1050, 1);
    expect(mapped.y).toBeCloseTo(450, 1);
  });

  it("Item 02 & 13: all 7 shape tools sync across peers while rejecting malformed or empty text items", () => {
    const { engA, engB, flush } = makePair({ targetId: "screen:sh-1" });
    const tools = ["pen", "highlighter", "line", "arrow", "rect", "ellipse"] as const;
    for (const tool of tools) {
      expect(
        engA.addLocalShape({
          tool,
          color: "#2563eb",
          width: 0.008,
          opacity: 0.9,
          points: [{ x: 0.1, y: 0.2 }, { x: 0.6, y: 0.7 }],
        })
      ).not.toBeNull();
    }
    expect(
      engA.addLocalShape({
        tool: "text",
        color: "#111827",
        width: 0.008,
        opacity: 1,
        points: [{ x: 0.3, y: 0.3 }],
        text: "Review <script>alert(1)</script> note",
      })
    ).not.toBeNull();
    // Empty text rejected
    expect(
      engA.addLocalShape({
        tool: "text",
        color: "#111827",
        width: 0.008,
        opacity: 1,
        points: [{ x: 0.3, y: 0.3 }],
        text: "   ",
      })
    ).toBeNull();

    flush();
    expect(engB.getVisibleShapes()).toHaveLength(7);
  });

  it("Item 03: laser pointer throttles fast moves, expires automatically, clears on disconnect, and never enters shape history", () => {
    const { engA, engB, wireFromA, flush } = makePair();
    engA.moveLocalLaser({ x: 0.2, y: 0.3 }, "#ef4444", 1000);
    engA.moveLocalLaser({ x: 0.25, y: 0.35 }, "#ef4444", 1005); // throttled (<32ms)
    expect(wireFromA).toHaveLength(1);

    engA.moveLocalLaser({ x: 0.4, y: 0.5 }, "#ef4444", 1050);
    expect(wireFromA).toHaveLength(2);
    flush();

    expect(engB.getAllShapes()).toHaveLength(0);
    const active = engB.getActiveLasers(Date.now());
    expect(active).toHaveLength(1);
    expect(active[0].peerId).toBe("peer-a");

    // Auto-expires after TTL
    expect(engB.getActiveLasers(Date.now() + 5000)).toHaveLength(0);

    // Re-send & disconnect -> immediately purged
    engA.moveLocalLaser({ x: 0.5, y: 0.5 }, "#ef4444", 2000);
    flush();
    engB.handlePeerDisconnected("peer-a");
    expect(engB.getActiveLasers(Date.now())).toHaveLength(0);
  });

  it("Item 15: per-user Undo/Redo ONLY affects local user's strokes and never rolls back another peer's concurrent drawing", () => {
    const { engA, engB, flush } = makePair();
    const sA = engA.addLocalShape({ tool: "pen", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }] })!;
    const sB = engB.addLocalShape({ tool: "rect", color: "#2563eb", width: 0.008, opacity: 1, points: [{ x: 0.2, y: 0.2 }, { x: 0.4, y: 0.4 }] })!;
    flush();

    expect(engA.getVisibleShapes()).toHaveLength(2);
    expect(engB.getVisibleShapes()).toHaveLength(2);

    // Alice undoes -> ONLY Alice's stroke disappears, Bob's rect stays intact on BOTH peers!
    expect(engA.undoSelf()).toBe(true);
    flush();
    expect(engA.getVisibleShapes().map((s) => s.id)).toEqual([sB.id]);
    expect(engB.getVisibleShapes().map((s) => s.id)).toEqual([sB.id]);

    // Alice redoes -> Both shapes visible & identical on BOTH peers!
    expect(engA.redoSelf()).toBe(true);
    flush();
    expect(engA.getVisibleShapes().map((s) => s.id).sort()).toEqual([sA.id, sB.id].sort());
    expect(engB.getVisibleShapes().map((s) => s.id).sort()).toEqual([sA.id, sB.id].sort());
  });

  it("Item 16: Clear All increments boardEpoch and rejects delayed pre-clear ops so cleared strokes never resurrect", () => {
    const { engA, engB, wireFromA, flush } = makePair();
    engA.addLocalShape({ tool: "pen", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }] });
    flush();

    // Capture a delayed epoch-1 stroke from Bob before Clear All
    const delayedShapeWire = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "room-collab",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "delayed-old-op",
      seq: 99,
      kind: "shape_add",
      shape: {
        id: "sh_ghost",
        pageId: "page-1",
        authorPeerId: "peer-b",
        authorName: "Bob",
        tool: "pen",
        color: "#2563eb",
        width: 0.008,
        opacity: 1,
        points: [{ x: 0.5, y: 0.5 }],
        createdAtMs: Date.now(),
      },
    });

    // Host Alice clears board -> epoch becomes 2
    expect(engA.clearBoard()).toBe(true);
    expect(wireFromA.length).toBeGreaterThan(0);
    flush();
    expect(engA.currentClearEpoch).toBe(2);
    expect(engB.currentClearEpoch).toBe(2);
    expect(engB.getVisibleShapes()).toHaveLength(0);

    // Delayed epoch-1 op arrives -> MUST be rejected!
    expect(engA.applyRemotePayload("peer-b", delayedShapeWire)).toBe(false);
    expect(engA.getVisibleShapes()).toHaveLength(0);
  });

  it("Item 04 & 21: late joiner snapshot_request restores multi-page whiteboard state and ignores duplicate ops", () => {
    const { engA, engB, wireFromA, flush } = makePair();
    engA.addLocalShape({ tool: "line", color: "#16a34a", width: 0.008, opacity: 1, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] });
    const page2 = engA.addPage()!;
    engA.addLocalShape({ tool: "ellipse", color: "#9333ea", width: 0.008, opacity: 1, points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }], pageId: page2.id });
    // Clear out-of-band wire to simulate Bob joining late after Alice already drew
    wireFromA.length = 0;
    engB.requestSnapshotSync();
    flush();

    expect(engB.currentPages).toHaveLength(2);
    expect(engB.currentActivePageId).toBe(page2.id);
    expect(engB.getVisibleShapes("page-1")).toHaveLength(1);
    expect(engB.getVisibleShapes(page2.id)).toHaveLength(1);
  });

  it("Item 17: Whiteboard JSON export/import roundtrips cleanly and rejects invalid, oversized, or prototype-polluting JSON", () => {
    const { engA, engB } = makePair({ canClearB: true });
    engA.addLocalShape({ tool: "arrow", color: "#f59e0b", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }] });
    const exported = engA.exportJsonString();

    const okRes = engB.importJsonString(exported);
    expect(okRes.ok).toBe(true);
    expect(engB.getVisibleShapes()).toHaveLength(1);

    // Reject prototype pollution
    expect(engB.importJsonString('{"__proto__":{"polluted":true}}').ok).toBe(false);
    // Reject wrong version/format
    expect(engB.importJsonString(JSON.stringify({ format: "other", version: 99, shapes: [] })).ok).toBe(false);
    // Reject malformed shapes
    expect(
      engB.importJsonString(
        JSON.stringify({ format: BOARD_EXPORT_FORMAT, version: BOARD_EXPORT_VERSION, shapes: [{ id: "bad", tool: "evil_script" }] })
      ).ok
    ).toBe(false);
    // Reject > 2 MiB payload
    expect(engB.importJsonString("x".repeat(2 * 1024 * 1024 + 5)).ok).toBe(false);
  });

  it("Item 19 & 20: receiver enforces annotation/clear permissions, binds authorPeerId to transport peer, isolates rooms/targets, and rate-limits floods", () => {
    const { engA } = makePair({ canAnnotateB: false, canClearB: false });
    const makeWire = (overrides: Record<string, unknown>) =>
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "room-collab",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: `op_${Math.random()}`,
        seq: 1,
        kind: "shape_add",
        shape: {
          id: `sh_${Math.random()}`,
          pageId: "page-1",
          authorPeerId: "peer-a", // spoofed author!
          authorName: "Spoofer",
          tool: "pen",
          color: "#ef4444",
          width: 0.008,
          opacity: 1,
          points: [{ x: 0.2, y: 0.2 }],
          createdAtMs: Date.now(),
        },
        ...overrides,
      });

    // Unauthorized guest draw rejected on receiver
    expect(engA.applyRemotePayload("peer-b", makeWire({}))).toBe(false);
    // Unauthorized clear rejected on receiver
    expect(engA.applyRemotePayload("peer-b", makeWire({ kind: "board_clear" }))).toBe(false);

    // Even when peer-b IS allowed, cross-room & wrong-target are rejected AND spoofed authorPeerId is overwritten with "peer-b"!
    const { engA: engPerm } = makePair({ canAnnotateB: true, canClearB: false });
    expect(engPerm.applyRemotePayload("peer-b", makeWire({ roomId: "other-room" }))).toBe(false);
    expect(engPerm.applyRemotePayload("peer-b", makeWire({ targetId: "screen:other" }))).toBe(false);
    expect(engPerm.applyRemotePayload("peer-b", makeWire({}))).toBe(true);
    expect(engPerm.getVisibleShapes()[0].authorPeerId).toBe("peer-b");

    // Flood guard rejects >120 ops/sec from single peer
    const now = 50_000;
    let accepted = 0;
    for (let i = 0; i < 150; i += 1) {
      if (engPerm.applyRemotePayload("peer-b", makeWire({ opId: `flood-${i}` }), now)) {
        accepted += 1;
      }
    }
    expect(accepted).toBeLessThanOrEqual(120);
  });

  it("Item 05, 06, 07: display priority strictly keeps local Pin above Active Speaker and clears departed Pin cleanly", () => {
    const present = new Set(["host", "alice", "bob"]);
    // 1. Local pin overrides active speaker
    const r1 = resolveMeetingStage({
      pinnedPeerId: "alice",
      presenterMode: false,
      autoSpeakerSpotlight: true,
      activeSpeakerPeerId: "bob",
      hasScreenShare: false,
      screenPresenterPeerId: null,
      whiteboardOpen: false,
      presentPeerIds: present,
    });
    expect(r1.effectivePinnedPeerId).toBe("alice");
    expect(r1.featuredPeerId).toBe("alice");
    expect(r1.effectiveMode).toBe("spotlight");

    // 2. Pinned peer leaves -> falls back seamlessly to active speaker!
    const r2 = resolveMeetingStage({
      pinnedPeerId: "alice",
      presenterMode: false,
      autoSpeakerSpotlight: true,
      activeSpeakerPeerId: "bob",
      hasScreenShare: false,
      screenPresenterPeerId: null,
      whiteboardOpen: false,
      presentPeerIds: new Set(["host", "bob"]),
    });
    expect(r2.effectivePinnedPeerId).toBeNull();
    expect(r2.featuredPeerId).toBe("bob");

    // 3. Presenter mode with screen share selects screen presenter
    const r3 = resolveMeetingStage({
      pinnedPeerId: null,
      presenterMode: true,
      autoSpeakerSpotlight: true,
      activeSpeakerPeerId: "bob",
      hasScreenShare: true,
      screenPresenterPeerId: "host",
      whiteboardOpen: false,
      presentPeerIds: present,
    });
    expect(r3.effectiveMode).toBe("presenter");
    expect(r3.featuredPeerId).toBe("host");
  });

  it("Item 06: active speaker hysteresis & minimum hold resists noise/pauses and ignores muted peers", () => {
    const present = new Set(["a", "b"]);
    let st = createInitialActiveSpeakerState();

    // Background noise below threshold -> no speaker
    st = evaluateActiveSpeaker({ prev: st, levelsByPeerId: { a: 0.05, b: 0.04 }, mutedPeerIds: new Set(), presentPeerIds: present, nowMs: 1000 });
    expect(st.activeSpeakerPeerId).toBeNull();

    // Peer A speaks clearly -> becomes active
    st = evaluateActiveSpeaker({ prev: st, levelsByPeerId: { a: 0.4, b: 0.05 }, mutedPeerIds: new Set(), presentPeerIds: present, nowMs: 1500 });
    expect(st.activeSpeakerPeerId).toBe("a");

    // 500ms later Peer B briefly interjects while A pauses -> minHold keeps A active!
    st = evaluateActiveSpeaker({ prev: st, levelsByPeerId: { a: 0.02, b: 0.5 }, mutedPeerIds: new Set(), presentPeerIds: present, nowMs: 2000 });
    expect(st.activeSpeakerPeerId).toBe("a");

    // After minHold (1800ms), Peer B talking clearly takes over
    st = evaluateActiveSpeaker({ prev: st, levelsByPeerId: { a: 0.01, b: 0.5 }, mutedPeerIds: new Set(), presentPeerIds: present, nowMs: 3600 });
    expect(st.activeSpeakerPeerId).toBe("b");

    // If Peer B mutes -> immediately dropped even before minHold!
    st = evaluateActiveSpeaker({ prev: st, levelsByPeerId: { a: 0.01, b: 0.5 }, mutedPeerIds: new Set(["b"]), presentPeerIds: present, nowMs: 3800 });
    expect(st.activeSpeakerPeerId).toBeNull();
  });

  it("Item 01 & 10: composite layout places primary stage + participant strip cleanly and quality presets are ordered", () => {
    const withPrimary = computeCompositeLayout(1280, 720, 4, true);
    expect(withPrimary.primaryBox).not.toBeNull();
    expect(withPrimary.participantBoxes).toHaveLength(4);
    expect(withPrimary.primaryBox!.width).toBeGreaterThan(800);

    const gridOnly = computeCompositeLayout(1280, 720, 4, false);
    expect(gridOnly.primaryBox).toBeNull();
    expect(gridOnly.participantBoxes).toHaveLength(4);

    expect(COMPOSITE_QUALITY_PRESETS.low.fps).toBeLessThan(COMPOSITE_QUALITY_PRESETS.standard.fps);
    expect(COMPOSITE_QUALITY_PRESETS.standard.fps).toBeLessThan(COMPOSITE_QUALITY_PRESETS.high.fps);
    expect(Array.isArray(getSupportedRecordingFormats())).toBe(true);
  });

  it("Item 01 & 15: eraser removes targeted shape near point without touching unrelated strokes", () => {
    const { engA, engB, flush } = makePair();
    const s1 = engA.addLocalShape({ tool: "pen", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }] })!;
    const s2 = engA.addLocalShape({ tool: "pen", color: "#2563eb", width: 0.008, opacity: 1, points: [{ x: 0.8, y: 0.8 }] })!;
    flush();

    const hit = engA.findShapeAtPoint({ x: 0.105, y: 0.105 });
    expect(hit?.id).toBe(s1.id);
    expect(engA.eraseShapeById(hit!.id)).toBe(true);
    flush();

    expect(engB.getVisibleShapes().map((s) => s.id)).toEqual([s2.id]);
  });

  it("Item 15: non-host cannot erase another participant's stroke on receiver", () => {
    const { engA, engB, flush } = makePair({ canClearB: false });
    const sA = engA.addLocalShape({ tool: "pen", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.3, y: 0.3 }] })!;
    flush();

    // Bob (non-host) cannot erase Alice's stroke locally or remotely
    expect(engB.eraseShapeById(sA.id)).toBe(false);
    const spoofDel = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "room-collab",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "spoof-del-1",
      seq: 2,
      kind: "shape_set_deleted",
      shapeId: sA.id,
      deleted: true,
    });
    expect(engA.applyRemotePayload("peer-b", spoofDel)).toBe(false);
    expect(engA.getVisibleShapes()).toHaveLength(1);
  });

  it("Item 21: duplicate opId is silently dropped without duplicating shapes or firing extra onChange", () => {
    const onChange = vi.fn();
    const eng = new CollabBoardEngine({
      roomId: "r1",
      targetId: "whiteboard",
      localPeerId: "p1",
      localDisplayName: "P1",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: () => {},
      onChange,
    });
    const wire = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r1",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "dup-op-1",
      seq: 1,
      kind: "shape_add",
      shape: {
        id: "sh-dup",
        pageId: "page-1",
        authorPeerId: "p2",
        authorName: "P2",
        tool: "line",
        color: "#16a34a",
        width: 0.008,
        opacity: 1,
        points: [{ x: 0, y: 0 }, { x: 1, y: 1 }],
        createdAtMs: 1000,
      },
    });
    expect(eng.applyRemotePayload("p2", wire)).toBe(true);
    expect(eng.applyRemotePayload("p2", wire)).toBe(false);
    expect(eng.getVisibleShapes()).toHaveLength(1);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
