import { describe, expect, it, vi } from "vitest";
import {
  buildCanonicalCollabProofPayload,
  computeShapeContentDigest,
  generateCollabKeyPair,
  issueSignedAuthorityReceipt,
  signCollabProof,
  verifyCollabProof,
  type CertifiedPeerKey,
} from "./proof";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CollaborationOverlay } from "../components/CollaborationOverlay";
import { translate } from "../i18n/messages";
import {
  CollabReceiptBackfillTracker,
  ScreenShareRegistrationController,
  appendDetachedOverflowArchive,
  clearDetachedOverflowStorageKeys,
  deleteOwnedSpillSegment,
  loadDetachedOverflowArchivesWithStatus,
  partitionDetachedOverflowForSave,
  persistDetachedOverflowArchives,
  rehydrateDetachedOverflowEntry,
  resolveDetachedOverflowJson,
} from "./collabSessionHelpers";
import {
  CollabBoardEngine,
  clientPointToNormalized,
  computeContainedContentRect,
  normalizedToCanvasPoint,
  utf8ByteLength,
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
    onBroadcast: (w) => { wireFromA.push(w); return true; },
  });

  const engB = new CollabBoardEngine({
    roomId,
    targetId,
    localPeerId: "peer-b",
    localDisplayName: "Bob",
    canPeerAnnotate: (pid) => (pid === "peer-a" ? (opts?.canAnnotateA ?? true) : (opts?.canAnnotateB ?? true)),
    canPeerClearAll: (pid) => (pid === "peer-a" ? (opts?.canClearA ?? true) : (opts?.canClearB ?? false)),
    onBroadcast: (w) => { wireFromB.push(w); return true; },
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
  it("P1-01 (v0.7.6): drawing-banned peer CANNOT alter or wipe board via snapshot_state, snapshot_chunk, board_replace, or importJsonString", () => {
    const { engA, flush } = makePair({ canAnnotateA: true, canClearA: true, canAnnotateB: false, canClearB: false });
    engA.addLocalShape({ tool: "pen", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.2, y: 0.2 }] });
    flush();
    expect(engA.getVisibleShapes()).toHaveLength(1);

    // 1. Banned peer B attempts unsolicited snapshot_state with higher clearEpoch & empty shapes -> REJECTED!
    const forgedSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "room-collab",
      targetId: "whiteboard",
      boardEpoch: 99,
      opId: "evil-snap-1",
      seq: 1,
      kind: "snapshot_state",
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 99,
        clearId: "99:peer-b:evil",
        pages: [{ id: "page-1", title: "Page 1", createdAtMs: 1000 }],
        activePageId: "page-1",
        shapes: [],
      },
    });
    expect(engA.applyRemotePayload("peer-b", forgedSnap)).toBe(false);
    expect(engA.getVisibleShapes()).toHaveLength(1);
    expect(engA.currentClearEpoch).toBe(1);

    // 2. Banned peer B attempts board_replace -> REJECTED!
    const forgedReplace = forgedSnap.replace('"snapshot_state"', '"board_replace"').replace("evil-snap-1", "evil-rep-1");
    expect(engA.applyRemotePayload("peer-b", forgedReplace)).toBe(false);
    expect(engA.getVisibleShapes()).toHaveLength(1);

    // 3. Even an annotate-allowed non-manager peer CANNOT call importJsonString() or send board_replace!
    const { engA: hostEng, engB: guestEng } = makePair({ canAnnotateB: true, canClearB: false });
    hostEng.addLocalShape({ tool: "rect", color: "#2563eb", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }] });
    expect(guestEng.importJsonString(hostEng.exportJsonString()).ok).toBe(false);
    expect(hostEng.applyRemotePayload("peer-b", forgedReplace.replace("evil-rep-1", "evil-rep-2"))).toBe(false);
    expect(hostEng.getVisibleShapes()).toHaveLength(1);
  });

  it("P2-01 (v0.7.6) (1/2): >180 KiB board (8x 512-point strokes) chunks strictly under 64 KiB and recovers missing chunks via retransmit ACK", () => {
    const { engA, engB, wireFromA, wireFromB } = makePair();
    const bigPoints = Array.from({ length: 512 }, (_, idx) => ({
      x: (idx % 64) / 63,
      y: Math.floor(idx / 64) / 7,
    }));
    for (let s = 0; s < 8; s += 1) {
      engA.addLocalShape({
        tool: "pen",
        color: "#2563eb",
        width: 0.008,
        opacity: 1,
        points: bigPoints,
      });
    }
    expect(utf8ByteLength(JSON.stringify(engA.exportSnapshot()))).toBeGreaterThan(180_000);

    // Late joiner Bob requests snapshot sync
    wireFromA.length = 0;
    engB.requestSnapshotSync();
    const reqMsg = wireFromB.shift()!;
    engA.applyRemotePayload("peer-b", reqMsg);

    // Verify EVERY single wire frame emitted by Alice fits strictly inside the 64 KiB DataChannel cap!
    // With compact_v1 quantized encoding, >180 KiB raw JSON compresses to ~44 KiB (2+ chunks of <=24 KiB).
    expect(wireFromA.length).toBeGreaterThanOrEqual(2);
    for (const frame of wireFromA) {
      expect(utf8ByteLength(frame)).toBeLessThan(64 * 1024);
    }

    // Drop chunk #1 in transit to simulate packet loss!
    const chunksSent = wireFromA.splice(0, wireFromA.length);
    for (let i = 0; i < chunksSent.length; i += 1) {
      if (i === 1) continue; // dropped!
      engB.applyRemotePayload("peer-a", chunksSent[i]);
    }
    expect(engB.getVisibleShapes()).toHaveLength(0); // Not yet assembled

    // Bob requests missing chunk -> Alice retransmits ONLY chunk #1 -> Bob completes full assembly!
    expect(engB.requestMissingSnapshotChunks()).toBe(1);
    while (wireFromB.length > 0 || wireFromA.length > 0) {
      for (const m of wireFromB.splice(0)) engA.applyRemotePayload("peer-b", m);
      for (const m of wireFromA.splice(0)) engB.applyRemotePayload("peer-a", m);
    }
    expect(engB.getVisibleShapes()).toHaveLength(8);
    expect(engB.isSynced).toBe(true);
  });

  it("P2-01 (v0.7.6) (2/2): full 2,000-shape board syncs chunked with zero shape loss", () => {
    const { engA, engB, wireFromA, flush } = makePair();
    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({
        tool: "line",
        color: "#16a34a",
        width: 0.004,
        opacity: 1,
        points: [{ x: (i % 100) / 100, y: 0.1 }, { x: 0.9, y: 0.9 }],
      });
    }
    expect(engA.getVisibleShapes()).toHaveLength(2000);
    wireFromA.length = 0;

    engB.requestSnapshotSync();
    flush();
    expect(engB.getVisibleShapes()).toHaveLength(2000);
  });

  it("P2-02 (v0.7.6): Undo/Redo performed while another peer is disconnected converges accurately on reconnect snapshot sync", () => {
    const { engA, engB, wireFromA, flush } = makePair();
    engA.addLocalShape({ tool: "pen", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.2, y: 0.2 }] });
    flush();
    expect(engB.getVisibleShapes()).toHaveLength(1);

    // Bob disconnects; Alice undoes (visible=0) then redoes (visible=1) while Bob misses messages!
    engA.undoSelf();
    flush(); // Bob sees undo -> 0
    expect(engB.getVisibleShapes()).toHaveLength(0);

    // Now Bob goes offline; Alice redoes (rev=3, deleted=false)
    engA.redoSelf();
    wireFromA.length = 0; // dropped while Bob offline
    expect(engA.getVisibleShapes()).toHaveLength(1);
    expect(engB.getVisibleShapes()).toHaveLength(0);

    // Bob reconnects & syncs snapshot -> Bob's existing shape MUST update to rev=3, deleted=false!
    engB.requestSnapshotSync();
    flush();
    expect(engB.getVisibleShapes()).toHaveLength(1);

    // Next, Bob goes offline again; Alice undoes (rev=4, deleted=true) -> Bob reconnects -> 0!
    engA.undoSelf();
    wireFromA.length = 0;
    engB.requestSnapshotSync();
    flush();
    expect(engB.getVisibleShapes()).toHaveLength(0);
  });

  it("P2-03 (v0.7.6): 3-peer concurrent Clear All converges to identical clearEpoch & clearId and accepts subsequent strokes from all peers", () => {
    const wire = new Map<string, string[]>([["a", []], ["b", []], ["c", []]]);
    const mk = (id: string) =>
      new CollabBoardEngine({
        roomId: "r3",
        targetId: "whiteboard",
        localPeerId: id,
        localDisplayName: id.toUpperCase(),
        canPeerAnnotate: () => true,
        canPeerClearAll: (pid) => pid === "a" || pid === "b",
        onBroadcast: (m) => {
          wire.get(id)!.push(m);
          return true;
        },
      });
    const engA = mk("a");
    const engB = mk("b");
    const engC = mk("c");

    const deliverAll = () => {
      let progress = true;
      while (progress) {
        progress = false;
        for (const [sender, list] of wire.entries()) {
          if (list.length === 0) continue;
          progress = true;
          const msgs = list.splice(0);
          for (const m of msgs) {
            if (sender !== "a") engA.applyRemotePayload(sender, m);
            if (sender !== "b") engB.applyRemotePayload(sender, m);
            if (sender !== "c") engC.applyRemotePayload(sender, m);
          }
        }
      }
    };

    // A and B clear CONCURRENTLY at epoch 1!
    expect(engA.clearBoard()).toBe(true);
    expect(engB.clearBoard()).toBe(true);
    deliverAll();

    // ALL 3 peers MUST converge to exact same clearEpoch === 2 and identical clearId!
    expect(engA.currentClearEpoch).toBe(2);
    expect(engB.currentClearEpoch).toBe(2);
    expect(engC.currentClearEpoch).toBe(2);
    expect(engA.currentClearId).toBe(engB.currentClearId);
    expect(engB.currentClearId).toBe(engC.currentClearId);

    // C draws a new stroke after concurrent clear -> ACCEPTED by A, B, and C!
    engC.addLocalShape({ tool: "rect", color: "#9333ea", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.4 }] });
    deliverAll();
    expect(engA.getVisibleShapes()).toHaveLength(1);
    expect(engB.getVisibleShapes()).toHaveLength(1);
    expect(engC.getVisibleShapes()).toHaveLength(1);
  });

  it("P2-03 (v0.7.6): per-page Clear All wipes ONLY target page without incrementing whole-board epoch or affecting other pages", () => {
    const { engA, engB, flush } = makePair();
    engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }], pageId: "page-1" });
    const p2 = engA.addPage()!;
    engA.addLocalShape({ tool: "line", color: "#2563eb", width: 0.008, opacity: 1, points: [{ x: 0.3, y: 0.3 }, { x: 0.4, y: 0.4 }], pageId: p2.id });
    flush();

    expect(engA.clearBoard(p2.id)).toBe(true);
    flush();
    expect(engA.currentClearEpoch).toBe(1);
    expect(engB.currentClearEpoch).toBe(1);
    expect(engB.getVisibleShapes("page-1")).toHaveLength(1);
    expect(engB.getVisibleShapes(p2.id)).toHaveLength(0);
  });

  it("P2-05 (v0.7.6): computeCompositeLayout allocates non-zero boxes for ALL 8, 16, and 32 participants both with and without screen/board", () => {
    for (const count of [8, 16, 32]) {
      for (const hasPrimary of [false, true]) {
        const res = computeCompositeLayout(1280, 720, count, hasPrimary);
        expect(res.participantBoxes).toHaveLength(count);
        for (const box of res.participantBoxes) {
          expect(box.width).toBeGreaterThanOrEqual(24);
          expect(box.height).toBeGreaterThanOrEqual(24);
        }
        if (hasPrimary) {
          expect(res.primaryBox).not.toBeNull();
          expect(res.primaryBox!.width).toBeGreaterThan(500);
        }
      }
    }
  });

  it("P2-07 (v0.7.6) (1/2): normalized coordinates map identically across portrait 9:16, 4:3, 16:10, and 21:9 screen shares", () => {
    const aspectCases: Array<[number, number]> = [
      [1080, 1920], // Portrait 9:16
      [1600, 1200], // 4:3
      [1920, 1200], // 16:10
      [2560, 1080], // 21:9
    ];
    for (const [cw, ch] of aspectCases) {
      const rectA = computeContainedContentRect(1000, 600, cw, ch);
      const rectB = computeContainedContentRect(640, 480, cw, ch);
      // Corner of actual shared video content on sender maps to exact corner on receiver!
      const topLeftNorm = clientPointToNormalized(rectA.x, rectA.y, rectA)!;
      const botRightNorm = clientPointToNormalized(rectA.x + rectA.width, rectA.y + rectA.height, rectA)!;
      expect(topLeftNorm.x).toBeCloseTo(0, 3);
      expect(topLeftNorm.y).toBeCloseTo(0, 3);
      expect(botRightNorm.x).toBeCloseTo(1, 3);
      expect(botRightNorm.y).toBeCloseTo(1, 3);

      const mappedCenter = normalizedToCanvasPoint({ x: 0.5, y: 0.5 }, rectB);
      expect(mappedCenter.x).toBeCloseTo(rectB.x + rectB.width / 2, 1);
      expect(mappedCenter.y).toBeCloseTo(rectB.y + rectB.height / 2, 1);
    }
  });

  it("P2-07 (v0.7.6) (2/2): multiple concurrent screen-share annotation engines isolate strokes strictly per targetId", () => {
    const wires: string[] = [];
    const engS1 = new CollabBoardEngine({
      roomId: "r-multi",
      targetId: "screen:stream-1",
      localPeerId: "p-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wires.push(w); return true; },
    });
    const engS2 = new CollabBoardEngine({
      roomId: "r-multi",
      targetId: "screen:stream-2",
      localPeerId: "p-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: () => true,
    });
    engS1.addLocalShape({ tool: "arrow", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }] });
    expect(engS2.applyRemotePayload("p-a", wires[0])).toBe(false);
    expect(engS2.getVisibleShapes()).toHaveLength(0);
  });

  it("P2-08 (v0.7.6): page_add & page_select synchronize activePageId in Follow mode, support Independent mode, deletePage, and prevent simultaneous ID collisions", () => {
    const { engA, engB, flush } = makePair({ canClearA: true, canClearB: true });
    // Follow mode ON by default: Alice adds Page 2 -> Bob automatically switches to Page 2!
    const p2 = engA.addPage()!;
    flush();
    expect(engB.currentPages).toHaveLength(2);
    expect(engB.currentActivePageId).toBe(p2.id);

    // Bob switches to Independent View -> Alice selects Page 1 -> Bob stays on Page 2!
    engB.setFollowSharedPage(false);
    engA.selectPage("page-1", true);
    flush();
    expect(engB.currentActivePageId).toBe(p2.id);
    expect(engB.currentSharedActivePageId).toBe("page-1");

    // Re-enabling Follow mode snaps Bob back to shared Page 1
    engB.setFollowSharedPage(true);
    expect(engB.currentActivePageId).toBe("page-1");

    // Simultaneous page creation by A and B produces distinct collision-free IDs!
    const pA = engA.addPage()!;
    const pB = engB.addPage()!;
    expect(pA.id).not.toBe(pB.id);
    flush();
    expect(engA.currentPages).toHaveLength(4);
    expect(engB.currentPages).toHaveLength(4);

    // Deleting a page converges cleanly
    expect(engA.deletePage(p2.id)).toBe(true);
    flush();
    expect(engB.currentPages).toHaveLength(3);
  });
  it("P1-01 (v0.7.10): normal participant CANNOT delete another peer's drawing via solicited snapshot_state, snapshot_chunk, or shape_add", () => {
    const { engA, engB, wireFromA, wireFromB, flush } = makePair({
      canAnnotateA: true,
      canClearA: true,
      canAnnotateB: true,
      canClearB: false,
    });
    const aliceShape = engA.addLocalShape({
      tool: "rect",
      color: "#ef4444",
      width: 0.008,
      opacity: 1,
      points: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.4 }],
    })!;
    flush();
    expect(engA.getVisibleShapes()).toHaveLength(1);
    expect(engB.getVisibleShapes()).toHaveLength(1);

    // Alice broadcasts a sync request; normal participant Bob replies with a FORGED snapshot marking Alice's shape deleted!
    wireFromA.length = 0;
    wireFromB.length = 0;
    engA.requestSnapshotSync();
    const reqMsg = JSON.parse(wireFromA.shift()!) as { syncRequestId: string };

    const forgedSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "room-collab",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "bob-forged-delete-snap",
      seq: 50,
      kind: "snapshot_state",
      inReplyToRequestId: reqMsg.syncRequestId,
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 1,
        clearId: "",
        pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
        activePageId: "page-1",
        shapes: [
          {
            ...aliceShape,
            rev: 99,
            deleted: true,
            deletedByPeerId: "peer-b",
          },
        ],
      },
    });
    engA.applyRemotePayload("peer-b", forgedSnap);
    // Alice's drawing MUST remain completely intact!
    expect(engA.getVisibleShapes()).toHaveLength(1);
    expect(engA.getVisibleShapes()[0].id).toBe(aliceShape.id);

    // Bob also tries overwriting Alice's shape via shape_add with deleted=true -> REJECTED!
    const forgedAdd = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "room-collab",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "bob-forged-add-del",
      seq: 51,
      kind: "shape_add",
      shape: { ...aliceShape, deleted: true, rev: 100 },
    });
    expect(engA.applyRemotePayload("peer-b", forgedAdd)).toBe(false);
    expect(engA.getVisibleShapes()).toHaveLength(1);
  });

  it("P2-01 (v0.7.10): >2.3 MiB raw high-density board (100x 512-point strokes) syncs cleanly via compact chunks (<64 KiB each) with zero loss", () => {
    const { engA, engB, wireFromA, wireFromB } = makePair();
    const densePts = Array.from({ length: 512 }, (_, idx) => ({
      x: (idx % 64) / 63,
      y: Math.floor(idx / 64) / 7,
    }));
    for (let s = 0; s < 100; s += 1) {
      engA.addLocalShape({
        tool: "pen",
        color: "#2563eb",
        width: 0.006,
        opacity: 1,
        points: densePts,
      });
    }
    const rawBytes = utf8ByteLength(JSON.stringify(engA.exportSnapshot()));
    expect(rawBytes).toBeGreaterThan(2 * 1024 * 1024);

    wireFromA.length = 0;
    wireFromB.length = 0;
    engB.requestSnapshotSync();
    const req = wireFromB.shift()!;
    engA.applyRemotePayload("peer-b", req);

    // MUST transmit chunks (NOT silently drop 0 frames!) and EVERY frame MUST be < 64 KiB!
    expect(wireFromA.length).toBeGreaterThan(10);
    for (const frame of wireFromA) {
      expect(utf8ByteLength(frame)).toBeLessThan(64 * 1024);
    }

    for (const frame of wireFromA.splice(0)) {
      engB.applyRemotePayload("peer-a", frame);
    }
    expect(engB.getVisibleShapes()).toHaveLength(100);
    expect(engB.isSynced).toBe(true);
  });

  it("P2-02 (v0.7.10): deleted page & its drawings NEVER resurrect from offline peer snapshot or delayed shape_add", () => {
    const { engA, engB, wireFromA, wireFromB, flush } = makePair({ canClearA: true, canClearB: false });
    const page2 = engA.addPage()!;
    engA.addLocalShape({
      tool: "line",
      color: "#16a34a",
      width: 0.008,
      opacity: 1,
      points: [{ x: 0.1, y: 0.1 }, { x: 0.8, y: 0.8 }],
      pageId: page2.id,
    });
    flush();
    expect(engB.currentPages).toHaveLength(2);

    // Bob goes offline before seeing Alice delete page2
    expect(engA.deletePage(page2.id)).toBe(true);
    wireFromA.length = 0; // dropped while Bob offline
    expect(engA.currentPages).toHaveLength(1);
    expect(engA.getVisibleShapes(page2.id)).toHaveLength(0);

    // Offline Bob draws a delayed stroke on page2 & also sends a snapshot containing stale page2
    engB.addLocalShape({
      tool: "rect",
      color: "#ef4444",
      width: 0.008,
      opacity: 1,
      points: [{ x: 0.2, y: 0.2 }, { x: 0.5, y: 0.5 }],
      pageId: page2.id,
    });
    const delayedBobOp = wireFromB.shift()!;
    expect(engA.applyRemotePayload("peer-b", delayedBobOp)).toBe(false);
    expect(engA.currentPages).toHaveLength(1);

    // Alice requests sync & Bob replies with stale page2 -> Alice MUST NOT resurrect page2!
    engA.requestSnapshotSync();
    flush();
    expect(engA.currentPages).toHaveLength(1);
    expect(engA.getVisibleShapes(page2.id)).toHaveLength(0);

    // Bob requests sync from Alice -> Bob receives deletedPages tombstone and drops page2 cleanly!
    engB.requestSnapshotSync();
    flush();
    expect(engB.currentPages).toHaveLength(1);
    expect(engB.getVisibleShapes(page2.id)).toHaveLength(0);
  });

  it("P2-03 (v0.7.10): concurrent 20th page creation from 19 pages converges deterministically to identical 20 page IDs on all peers", () => {
    const { engA, engB, wireFromA, wireFromB, flush } = makePair();
    for (let i = 0; i < 18; i += 1) {
      expect(engA.addPage()).not.toBeNull();
    }
    flush();
    expect(engA.currentPages).toHaveLength(19);
    expect(engB.currentPages).toHaveLength(19);

    // A and B CONCURRENTLY add a 20th page!
    const pA = engA.addPage()!;
    const pB = engB.addPage()!;
    expect(pA.id).not.toBe(pB.id);
    expect(wireFromA.length).toBeGreaterThan(0);
    expect(wireFromB.length).toBeGreaterThan(0);

    // Deliver in opposite orders
    flush();
    expect(engA.currentPages).toHaveLength(20);
    expect(engB.currentPages).toHaveLength(20);
    expect(engA.currentPages.map((p) => p.id)).toEqual(engB.currentPages.map((p) => p.id));
  });

  it("P2-04 (v0.7.10): broadcast chunked board_replace keeps chunks cached for Peer C retransmit even after Peer B ACKs complete", () => {
    const outbox: Array<{ from: string; target?: string; raw: string }> = [];
    const mkPeer = (id: string) =>
      new CollabBoardEngine({
        roomId: "r-bcast",
        targetId: "whiteboard",
        localPeerId: id,
        localDisplayName: id,
        canPeerAnnotate: () => true,
        canPeerClearAll: (pid) => pid === "a",
        onBroadcast: (raw, target) => {
          outbox.push({ from: id, target, raw });
          return true;
        },
      });
    const engA = mkPeer("a");
    const engB = mkPeer("b");
    const engC = mkPeer("c");

    // Build a >40 KiB board JSON and import via Alice (broadcasts chunked board_replace!)
    const bigPts = Array.from({ length: 400 }, (_, idx) => ({ x: (idx % 50) / 49, y: Math.floor(idx / 50) / 7 }));
    const shapes = Array.from({ length: 12 }, (_, s) => ({
      id: `imp_${s}`,
      pageId: "page-1",
      authorPeerId: "a",
      authorName: "a",
      tool: "pen" as const,
      color: "#2563eb",
      width: 0.006,
      opacity: 1,
      points: bigPts,
      createdAtMs: 1000 + s,
    }));
    const importJson = JSON.stringify({
      version: BOARD_EXPORT_VERSION,
      format: BOARD_EXPORT_FORMAT,
      targetId: "whiteboard",
      clearEpoch: 1,
      pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
      activePageId: "page-1",
      shapes,
    });
    expect(engA.importJsonString(importJson).ok).toBe(true);
    const bcastChunks = outbox.splice(0);
    expect(bcastChunks.length).toBeGreaterThan(1);

    // Deliver ALL chunks to Peer B first -> Peer B completes and sends complete ACK to Alice!
    for (const msg of bcastChunks) {
      engB.applyRemotePayload("a", msg.raw);
    }
    expect(engB.getVisibleShapes()).toHaveLength(12);
    for (const ack of outbox.splice(0)) {
      if (ack.from === "b") engA.applyRemotePayload("b", ack.raw);
    }

    // Deliver all chunks EXCEPT chunk #1 to Peer C -> Peer C requests retransmit AFTER Peer B's complete ACK!
    for (let i = 0; i < bcastChunks.length; i += 1) {
      if (i === 1) continue;
      engC.applyRemotePayload("a", bcastChunks[i].raw);
    }
    expect(engC.getVisibleShapes()).toHaveLength(0);

    expect(engC.requestMissingSnapshotChunks()).toBe(1);
    while (outbox.length > 0) {
      const m = outbox.shift()!;
      if (m.from === "c") engA.applyRemotePayload("c", m.raw);
      else if (m.from === "a") engC.applyRemotePayload("a", m.raw);
    }
    expect(engC.getVisibleShapes()).toHaveLength(12);
  });

  it("P2-05 (v0.7.10): broadcast requestSnapshotSync accepts legitimate responses from ALL peers (not just the first responder)", () => {
    const outbox: Array<{ from: string; target?: string; raw: string }> = [];
    const mk = (id: string) =>
      new CollabBoardEngine({
        roomId: "r-multi-sync",
        targetId: "whiteboard",
        localPeerId: id,
        localDisplayName: id,
        canPeerAnnotate: () => true,
        canPeerClearAll: (pid) => pid === "a",
        onBroadcast: (raw, target) => {
          outbox.push({ from: id, target, raw });
          return true;
        },
      });
    const engA = mk("a");
    const engB = mk("b");
    const engC = mk("c");

    // A and B each draw independently while C is offline (normal participant B has !canClearAll)
    engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }] });
    engB.addLocalShape({ tool: "rect", color: "#2563eb", width: 0.008, opacity: 1, points: [{ x: 0.5, y: 0.5 }, { x: 0.8, y: 0.8 }] });
    outbox.length = 0;

    // C reconnects & broadcasts a single snapshot sync request to both A and B!
    engC.requestSnapshotSync();
    const reqMsg = outbox.shift()!;
    engA.applyRemotePayload("c", reqMsg.raw);
    engB.applyRemotePayload("c", reqMsg.raw);

    // Deliver A's reply first, THEN B's reply -> C MUST accept BOTH and hold 2 shapes!
    for (const reply of outbox.splice(0)) {
      engC.applyRemotePayload(reply.from, reply.raw);
    }
    expect(engC.getVisibleShapes()).toHaveLength(2);
  });

  it("P2-06 (v0.7.10): malformed board_replace or snapshot_state (e.g. null page entry) is atomically rejected without losing existing shapes or mutating clearEpoch", () => {
    const { engA, flush } = makePair({ canClearA: true, canClearB: true });
    const orig = engA.addLocalShape({
      tool: "ellipse",
      color: "#16a34a",
      width: 0.008,
      opacity: 1,
      points: [{ x: 0.2, y: 0.2 }, { x: 0.6, y: 0.6 }],
    })!;
    flush();

    const malformedReplace = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "room-collab",
      targetId: "whiteboard",
      boardEpoch: 2,
      clearId: "2:peer-b:bad",
      opId: "bad-replace-null-page",
      seq: 1,
      kind: "board_replace",
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 2,
        clearId: "2:peer-b:bad",
        pages: [null, { id: "page-1", title: "Page 1", createdAtMs: 0 }],
        activePageId: "page-1",
        shapes: [],
      },
    });

    // Must NOT throw AND must return false leaving clearEpoch=1 & original shape intact!
    expect(() => engA.applyRemotePayload("peer-b", malformedReplace)).not.toThrow();
    expect(engA.applyRemotePayload("peer-b", malformedReplace.replace("bad-replace-null-page", "bad-replace-2"))).toBe(false);
    expect(engA.currentClearEpoch).toBe(1);
    expect(engA.getVisibleShapes().map((s) => s.id)).toEqual([orig.id]);
  });

  it("Checklist #9 (v0.7.10): deterministic randomized 3-to-8 peer sync fuzz test (draws, Undo/Redo, page adds/deletes, concurrent clears, packet drops & reorder) converges identically across all peers", () => {
    // Mulberry32 deterministic PRNG so CI is 100% reproducible
    let seed = 0x20260710;
    const rand = () => {
      seed |= 0;
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    for (const peerCount of [3, 5, 8]) {
      const peerIds = Array.from({ length: peerCount }, (_, i) => `p${i}`);
      const queue: Array<{ from: string; to: string; raw: string }> = [];
      const engines = new Map<string, CollabBoardEngine>();

      const authorityKp = generateCollabKeyPair(`c9-auth-${peerCount}`);
      let rcptSeq = 0;
      const keyPairs = new Map(peerIds.map((pid) => [pid, generateCollabKeyPair(`c9-${peerCount}-${pid}`)]));
      const certKeys: CertifiedPeerKey[] = peerIds.map((pid) => ({
        peerId: pid,
        publicKeyHex: keyPairs.get(pid)!.publicKeyHex,
      }));
      for (const pid of peerIds) {
        engines.set(
          pid,
          new CollabBoardEngine({
            roomId: `fuzz-${peerCount}`,
            targetId: "whiteboard",
            localPeerId: pid,
            localDisplayName: pid,
            canPeerAnnotate: () => true,
            canPeerClearAll: (actor) => actor === "p0" || actor === "p1",
            localKeyPair: keyPairs.get(pid),
            initialCertifiedKeys: certKeys,
            authorityPublicKeyHex: authorityKp.publicKeyHex,
            issueManagerReceipt: (op) =>
              pid === "p0" || pid === "p1"
                ? issueSignedAuthorityReceipt(authorityKp, {
                    receiptId: `r_${++rcptSeq}`,
                    roomId: `fuzz-${peerCount}`,
                    targetId: "whiteboard",
                    actorPeerId: pid,
                    roleAtOp: pid === "p0" ? "host" : "cohost",
                    action: op.action,
                    epoch: op.epoch,
                    detail: op.detail,
                    authzEpoch: 1,
                  })
                : undefined,
            onBroadcast: (raw, target) => {
              if (target) {
                queue.push({ from: pid, to: target, raw });
              } else {
                for (const other of peerIds) {
                  if (other !== pid) queue.push({ from: pid, to: other, raw });
                }
              }
              return true;
            },
          })
        );
      }

      // Run 60 randomized operations with 25% packet drops & shuffled delivery order
      for (let step = 0; step < 60; step += 1) {
        const actor = peerIds[Math.floor(rand() * peerCount)];
        const eng = engines.get(actor)!;
        const r = rand();
        if (r < 0.50) {
          eng.addLocalShape({
            tool: "pen",
            color: "#2563eb",
            width: 0.006,
            opacity: 1,
            points: [{ x: rand(), y: rand() }, { x: rand(), y: rand() }],
          });
        } else if (r < 0.65) {
          eng.undoSelf();
        } else if (r < 0.75) {
          eng.redoSelf();
        } else if (r < 0.86) {
          eng.addPage();
        } else if (r < 0.93 && (actor === "p0" || actor === "p1")) {
          const pages = eng.currentPages;
          if (pages.length > 1) eng.deletePage(pages[pages.length - 1].id);
        } else if (actor === "p0" || actor === "p1") {
          eng.clearBoard();
        }

        // Shuffle & deliver 75% of queued messages (simulating reordering + 25% packet loss!)
        const batch = queue.splice(0);
        for (let i = batch.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rand() * (i + 1));
          [batch[i], batch[j]] = [batch[j], batch[i]];
        }
        for (const msg of batch) {
          if (rand() < 0.25) continue; // simulated drop
          engines.get(msg.to)!.applyRemotePayload(msg.from, msg.raw);
        }
      }

      // Final full-mesh sync round (2 passes for full transitive convergence across all peers)
      for (let pass = 0; pass < 2; pass += 1) {
        for (const pid of peerIds) {
          engines.get(pid)!.requestSnapshotSync();
        }
        while (queue.length > 0) {
          const msg = queue.shift()!;
          engines.get(msg.to)!.applyRemotePayload(msg.from, msg.raw);
        }
      }

      // Assert ALL peers converged to IDENTICAL clearEpoch, clearId, page IDs, and visible shape IDs!
      const ref = engines.get("p0")!;
      const refPageIds = ref.currentPages.map((p) => p.id);
      const refShapesByPage = refPageIds.map((pid) => ({
        pid,
        ids: ref.getVisibleShapes(pid).map((s) => s.id).sort(),
      }));

      for (const pid of peerIds.slice(1)) {
        const cur = engines.get(pid)!;
        expect(cur.currentClearEpoch).toBe(ref.currentClearEpoch);
        expect(cur.currentClearId).toBe(ref.currentClearId);
        expect(cur.currentPages.map((p) => p.id)).toEqual(refPageIds);
        const curShapesByPage = refPageIds.map((pgId) => ({
          pid: pgId,
          ids: cur.getVisibleShapes(pgId).map((s) => s.id).sort(),
        }));
        expect(curShapesByPage).toEqual(refShapesByPage);
      }
    }
  });
  it("P1-01 (v0.7.12): spoofing existing shape authorPeerId or inflating rev without deletion change is strictly rejected", () => {
    const { engA, wireFromA, flush } = makePair({
      canAnnotateA: true,
      canClearA: true,
      canAnnotateB: true,
      canClearB: false,
    });
    const aliceShape = engA.addLocalShape({
      tool: "rect",
      color: "#ef4444",
      width: 0.008,
      opacity: 1,
      points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }],
    })!;
    flush();

    // Alice broadcasts a sync request; Bob replies trying TWO attacks:
    // Attack 1: Spoof authorPeerId = "peer-b" + deleted = true on Alice's existing shape -> REJECTED!
    wireFromA.length = 0;
    engA.requestSnapshotSync();
    const req1 = JSON.parse(wireFromA.shift()!) as { syncRequestId: string };
    const spoofedOwnerSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "room-collab",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "bob-spoof-owner-1",
      seq: 1,
      kind: "snapshot_state",
      inReplyToRequestId: req1.syncRequestId,
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 1,
        pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
        activePageId: "page-1",
        shapes: [
          {
            ...aliceShape,
            authorPeerId: "peer-b", // SPOOFED OWNER!
            lastModifiedByPeerId: "peer-b",
            rev: 5,
            deleted: true,
            deletedByPeerId: "peer-b",
          },
        ],
      },
    });
    expect(engA.applyRemotePayload("peer-b", spoofedOwnerSnap)).toBe(false);
    expect(engA.getVisibleShapes()).toHaveLength(1);
    expect(engA.getAllShapes()[0].authorPeerId).toBe("peer-a");
    expect(engA.getAllShapes()[0].rev).toBe(1);

    // Attack 2: Keep deleted=false & authorPeerId="peer-a", but inflate rev to 999 -> REJECTED!
    engA.requestSnapshotSync();
    const req2 = JSON.parse(wireFromA.shift()!) as { syncRequestId: string };
    const inflatedRevSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "room-collab",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "bob-inflate-rev-1",
      seq: 2,
      kind: "snapshot_state",
      inReplyToRequestId: req2.syncRequestId,
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 1,
        pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
        activePageId: "page-1",
        shapes: [
          {
            ...aliceShape,
            authorPeerId: "peer-a",
            lastModifiedByPeerId: "peer-a", // Self-impersonation of Alice!
            rev: 999,
            deleted: false,
          },
        ],
      },
    });
    expect(engA.applyRemotePayload("peer-b", inflatedRevSnap)).toBe(false);
    expect(engA.getAllShapes()[0].rev).toBe(1);
  });

  it("P1-02 (v0.7.12): normal participant CANNOT evict confirmed 20th page or its drawings via backdated createdAtMs", () => {
    const { engA, flush } = makePair({
      canAnnotateA: true,
      canClearA: true,
      canAnnotateB: true,
      canClearB: false,
    });
    let page20Id = "page-1";
    for (let i = 0; i < 19; i += 1) {
      page20Id = engA.addPage()!.id;
    }
    expect(engA.currentPages).toHaveLength(20);
    const shapeOn20 = engA.addLocalShape({
      tool: "line",
      color: "#16a34a",
      width: 0.008,
      opacity: 1,
      points: [{ x: 0.1, y: 0.1 }, { x: 0.9, y: 0.9 }],
      pageId: page20Id,
    })!;
    flush();

    // Malicious non-manager Bob sends a backdated page_add (`createdAtMs: 1`, `id: "000_evil"`) trying to evict page20!
    const backdatedPageAdd = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "room-collab",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "bob-backdate-evict-1",
      seq: 1,
      kind: "page_add",
      page: { id: "000_evil_page", title: "Evil", createdAtMs: 1 },
    });
    expect(engA.applyRemotePayload("peer-b", backdatedPageAdd)).toBe(false);
    expect(engA.currentPages).toHaveLength(20);
    expect(engA.currentPages.some((p) => p.id === page20Id)).toBe(true);
    expect(engA.currentPages.some((p) => p.id === "000_evil_page")).toBe(false);
    expect(engA.getVisibleShapes(page20Id).map((s) => s.id)).toEqual([shapeOn20.id]);
  });

  it("P2-01 (v0.7.12): legitimate Host shape deletion & Clear All recover cleanly when relayed by non-manager after Host departs", () => {
    const outbox: Array<{ from: string; target?: string; raw: string }> = [];
    const authorityKp = generateCollabKeyPair("p201-auth");
    let rcptSeq = 0;
    const activeManagers = new Set<string>(["host"]);
    const kpMap = new Map(["host", "peer-b", "peer-c"].map((id) => [id, generateCollabKeyPair(`p201-${id}`)]));
    const certKeys: CertifiedPeerKey[] = ["host", "peer-b", "peer-c"].map((id) => ({
      peerId: id,
      publicKeyHex: kpMap.get(id)!.publicKeyHex,
    }));
    const mk = (id: string) =>
      new CollabBoardEngine({
        roomId: "r-host-depart",
        targetId: "whiteboard",
        localPeerId: id,
        localDisplayName: id,
        canPeerAnnotate: () => true,
        canPeerClearAll: (pid) => activeManagers.has(pid),
        localKeyPair: kpMap.get(id),
        initialCertifiedKeys: certKeys,
        authorityPublicKeyHex: authorityKp.publicKeyHex,
        issueManagerReceipt: (op) =>
          activeManagers.has(id)
            ? issueSignedAuthorityReceipt(authorityKp, {
                receiptId: `r_${++rcptSeq}`,
                roomId: "r-host-depart",
                targetId: "whiteboard",
                actorPeerId: id,
                roleAtOp: "host",
                action: op.action,
                epoch: op.epoch,
                detail: op.detail,
                authzEpoch: 1,
              })
            : undefined,
        onBroadcast: (raw, target) => {
          outbox.push({ from: id, target, raw });
          return true;
        },
      });

    const engHost = mk("host");
    const engB = mk("peer-b");
    const engC = mk("peer-c");

    const deliver = (excludePeer?: string) => {
      while (outbox.length > 0) {
        const m = outbox.shift()!;
        for (const [pid, eng] of [["host", engHost], ["peer-b", engB], ["peer-c", engC]] as const) {
          if (pid === m.from || pid === excludePeer) continue;
          if (m.target && m.target !== pid) continue;
          eng.applyRemotePayload(m.from, m.raw);
        }
      }
    };

    // 1. Peer C draws shape s1 -> everyone sees s1
    const s1 = engC.addLocalShape({
      tool: "rect",
      color: "#ef4444",
      width: 0.008,
      opacity: 1,
      points: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.4 }],
    })!;
    deliver();
    expect(engHost.getVisibleShapes()).toHaveLength(1);

    // 2. Peer C goes offline; Host deletes s1 -> only Peer B receives it; then Host departs!
    expect(engHost.eraseShapeById(s1.id)).toBe(true);
    deliver("peer-c");
    expect(engB.getVisibleShapes()).toHaveLength(0);
    expect(engC.getVisibleShapes()).toHaveLength(1);

    // Host leaves the room (no longer active manager, only historical!)
    activeManagers.delete("host");

    // 3. Peer C reconnects and syncs ONLY from non-manager Peer B -> Host's deletion MUST recover!
    engC.requestSnapshotSync("peer-b");
    deliver("host");
    expect(engC.getVisibleShapes()).toHaveLength(0);

    // 4. Now test Clear All relayed after Host departs:
    activeManagers.add("host");
    engC.addLocalShape({ tool: "line", color: "#2563eb", width: 0.008, opacity: 1, points: [{ x: 0.2, y: 0.2 }, { x: 0.8, y: 0.8 }] });
    deliver();
    expect(engHost.clearBoard()).toBe(true);
    deliver("peer-c");
    activeManagers.delete("host");

    engC.requestSnapshotSync("peer-b");
    deliver("host");
    expect(engC.currentClearEpoch).toBe(2);
    expect(engC.getVisibleShapes()).toHaveLength(0);
  });

  it("P2-02 (v0.7.12): two peers holding 2,000 completely different shapes converge to the EXACT SAME 2,000 shapes after mutual sync", () => {
    let clkA = 1000;
    let clkB = 1000;
    const wireFromA: string[] = [];
    const wireFromB: string[] = [];
    const engA = new CollabBoardEngine({
      roomId: "r-2000",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireFromA.push(w); return true; },
      now: () => (clkA += 2),
      randomToken: () => "aaaa",
    });
    const engB = new CollabBoardEngine({
      roomId: "r-2000",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireFromB.push(w); return true; },
      now: () => (clkB += 2) + 1,
      randomToken: () => "bbbb",
    });

    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.8, y: 0.8 }, { x: 0.9, y: 0.9 }] });
    }
    // 2001st local shape is rejected cleanly instead of silently deleting confirmed drawings!
    expect(engA.addLocalShape({ tool: "line", color: "#000000", width: 0.004, opacity: 1, points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] })).toBeNull();
    wireFromA.length = 0;
    wireFromB.length = 0;

    // Mutual sync (2 passes for full convergence)
    for (let pass = 0; pass < 2; pass += 1) {
      engA.requestSnapshotSync();
      engB.requestSnapshotSync();
      while (wireFromA.length > 0 || wireFromB.length > 0) {
        for (const m of wireFromA.splice(0)) engB.applyRemotePayload("peer-a", m);
        for (const m of wireFromB.splice(0)) engA.applyRemotePayload("peer-b", m);
      }
    }

    const idsA = engA.getVisibleShapes().map((s) => s.id);
    const idsB = engB.getVisibleShapes().map((s) => s.id);
    expect(idsA).toHaveLength(2000);
    expect(idsB).toHaveLength(2000);
    expect(idsA).toEqual(idsB); // 2,000 / 2,000 identical common shapes!
  });

  it("P2-03 (v0.7.12): simultaneous deletion of both remaining pages synthesizes an identical drawable non-tombstoned recovery page on all peers", () => {
    const { engA, engB, wireFromA, wireFromB, flush } = makePair({ canClearA: true, canClearB: true });
    const page2 = engA.addPage()!;
    flush();
    expect(engA.currentPages).toHaveLength(2);
    expect(engB.currentPages).toHaveLength(2);

    // Manager A deletes page-1 while Manager B simultaneously deletes page2!
    expect(engA.deletePage("page-1")).toBe(true);
    expect(engB.deletePage(page2.id)).toBe(true);
    expect(wireFromA.length).toBeGreaterThan(0);
    expect(wireFromB.length).toBeGreaterThan(0);

    flush();
    // Both MUST have converged to 1 identical, NON-tombstoned recovery page AND be able to draw on it!
    expect(engA.currentPages).toHaveLength(1);
    expect(engB.currentPages).toHaveLength(1);
    expect(engA.currentPages[0].id).toBe(engB.currentPages[0].id);
    expect(engA.deletedPageIds).toContain("page-1");
    expect(engA.deletedPageIds).toContain(page2.id);
    expect(engA.deletedPageIds).not.toContain(engA.currentPages[0].id);

    const newShapeA = engA.addLocalShape({ tool: "rect", color: "#9333ea", width: 0.008, opacity: 1, points: [{ x: 0.2, y: 0.2 }, { x: 0.6, y: 0.6 }] });
    const newShapeB = engB.addLocalShape({ tool: "line", color: "#16a34a", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.9 }, { x: 0.9, y: 0.1 }] });
    expect(newShapeA).not.toBeNull();
    expect(newShapeB).not.toBeNull();
    flush();
    expect(engA.getVisibleShapes()).toHaveLength(2);
    expect(engB.getVisibleShapes()).toHaveLength(2);
  });

  it("P2-04 (v0.7.12): capability negotiation falls back to legacy JSON chunks for v0.7.9 peers (<2 MiB) and emits explicit compatibility warning for >2 MiB boards", () => {
    const compatWarnings: Array<{ peerId: string; reason: string }> = [];
    const wireFromA: string[] = [];
    const engA = new CollabBoardEngine({
      roomId: "r-compat",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireFromA.push(w); return true; },
      onCompatibilityWarning: (peerId, reason) => compatWarnings.push({ peerId, reason }),
    });

    const pts512 = Array.from({ length: 512 }, (_, idx) => ({ x: (idx % 64) / 63, y: Math.floor(idx / 64) / 7 }));
    for (let s = 0; s < 8; s += 1) {
      engA.addLocalShape({ tool: "pen", color: "#2563eb", width: 0.008, opacity: 1, points: pts512 });
    }
    wireFromA.length = 0;

    // 1. Legacy v0.7.9 peer sends snapshot_request WITHOUT `encodings` field -> MUST receive `encoding: "json"` chunks!
    const legacyReq = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-compat",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "legacy-req-1",
      seq: 1,
      kind: "snapshot_request",
      syncRequestId: "sr_legacy_1",
    });
    engA.applyRemotePayload("legacy-peer", legacyReq);
    expect(wireFromA.length).toBeGreaterThan(4);
    for (const raw of wireFromA) {
      const parsed = JSON.parse(raw) as { kind: string; encoding?: string };
      expect(parsed.kind).toBe("snapshot_chunk");
      expect(parsed.encoding).toBe("json");
    }

    // 2. Grow board past 2 MiB raw (100 strokes) -> legacy peer triggers explicit compatibility warning instead of silent failure!
    for (let s = 0; s < 92; s += 1) {
      engA.addLocalShape({ tool: "pen", color: "#2563eb", width: 0.008, opacity: 1, points: pts512 });
    }
    wireFromA.length = 0;
    engA.applyRemotePayload(
      "legacy-peer",
      legacyReq.replace("legacy-req-1", "legacy-req-2").replace("sr_legacy_1", "sr_legacy_2")
    );
    expect(wireFromA).toHaveLength(0);
    expect(compatWarnings).toHaveLength(1);
    expect(compatWarnings[0].peerId).toBe("legacy-peer");
  });

  it("P2-05 (v0.7.12): chunked snapshot with mismatched totalBytes or failed validation returns explicit NACK (complete=false, rejected=true), NEVER complete=true", () => {
    const wireFromB: string[] = [];
    const engB = new CollabBoardEngine({
      roomId: "r-nack",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "peer-a",
      onBroadcast: (w) => { wireFromB.push(w); return true; },
    });

    // 1. Declared totalBytes mismatches actual received bytes -> returns false & sends NACK!
    const badBytePayload = JSON.stringify({
      version: BOARD_EXPORT_VERSION,
      format: BOARD_EXPORT_FORMAT,
      targetId: "whiteboard",
      clearEpoch: 1,
      pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
      activePageId: "page-1",
      shapes: [],
    });
    const badBytesChunk = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-nack",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "chunk-bad-bytes",
      seq: 1,
      kind: "snapshot_chunk",
      transferId: "tx_bad_bytes",
      isBoardReplace: true,
      encoding: "json",
      chunkIndex: 0,
      totalChunks: 1,
      totalBytes: utf8ByteLength(badBytePayload) + 50, // MISMATCH!
      data: badBytePayload,
    });
    expect(engB.applyRemotePayload("peer-a", badBytesChunk)).toBe(false);
    const nack1 = JSON.parse(wireFromB.shift()!) as { kind: string; complete: boolean; rejected?: boolean; reason?: string };
    expect(nack1.kind).toBe("snapshot_ack");
    expect(nack1.complete).toBe(false);
    expect(nack1.rejected).toBe(true);
    expect(nack1.reason).toBe("total_bytes_mismatch");

    // 2. Exact byte match, but invalid null page entry -> returns false & sends NACK!
    const badSnapPayload = JSON.stringify({
      version: BOARD_EXPORT_VERSION,
      format: BOARD_EXPORT_FORMAT,
      targetId: "whiteboard",
      clearEpoch: 2,
      pages: [null],
      activePageId: "page-1",
      shapes: [],
    });
    const badSnapChunk = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-nack",
      targetId: "whiteboard",
      boardEpoch: 2,
      opId: "chunk-bad-snap",
      seq: 2,
      kind: "snapshot_chunk",
      transferId: "tx_bad_snap",
      isBoardReplace: true,
      encoding: "json",
      chunkIndex: 0,
      totalChunks: 1,
      totalBytes: utf8ByteLength(badSnapPayload),
      data: badSnapPayload,
    });
    expect(engB.applyRemotePayload("peer-a", badSnapChunk)).toBe(false);
    const nack2 = JSON.parse(wireFromB.shift()!) as { kind: string; complete: boolean; rejected?: boolean };
    expect(nack2.kind).toBe("snapshot_ack");
    expect(nack2.complete).toBe(false);
    expect(nack2.rejected).toBe(true);
  });

  it("Checklist #10 (v0.7.17): 200-seed 100% deterministic randomized sync suite (2-32 peers, 0/5/25/50% loss, host departure, secp256k1 identity + authority receipts + createProof)", () => {
    const envSeeds = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.MEETDX_FUZZ_SEEDS;
    const seedCount = Math.max(200, Number(envSeeds ?? "200"));
    const peerConfigs = [2, 3, 5, 8, 16, 32];
    const lossRates = [0, 0.05, 0.25, 0.5];
    const authorityKp = generateCollabKeyPair("fuzz-shared-authority");
    const sharedKeyPairs = Array.from({ length: 32 }, (_, i) => generateCollabKeyPair(`fuzz-shared-p${i}`));

    for (let sIdx = 0; sIdx < seedCount; sIdx += 1) {
      let seed = (0x71200001 + sIdx * 0x9e3779b9) | 0;
      const rand = () => {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };

      const peerCount = peerConfigs[sIdx % peerConfigs.length];
      const lossRate = lossRates[sIdx % lossRates.length];
      const peerIds = Array.from({ length: peerCount }, (_, i) => `p${i}`);
      const certKeys: CertifiedPeerKey[] = peerIds.map((pid, idx) => ({
        peerId: pid,
        publicKeyHex: sharedKeyPairs[idx].publicKeyHex,
      }));
      const queue: Array<{ from: string; to: string; raw: string }> = [];
      const engines = new Map<string, CollabBoardEngine>();
      let simClock = 10_000;
      let tokSeq = 0;
      let rcptSeq = 0;
      const activeManagers = new Set<string>(["p0"]);

      for (let i = 0; i < peerIds.length; i += 1) {
        const pid = peerIds[i];
        engines.set(
          pid,
          new CollabBoardEngine({
            roomId: `fuzz-v0712-${sIdx}`,
            targetId: "whiteboard",
            localPeerId: pid,
            localDisplayName: pid,
            canPeerAnnotate: () => true,
            canPeerClearAll: (actor) => activeManagers.has(actor),
            localKeyPair: sharedKeyPairs[i],
            initialCertifiedKeys: certKeys,
            authorityPublicKeyHex: authorityKp.publicKeyHex,
            issueManagerReceipt: (op) =>
              activeManagers.has(pid)
                ? issueSignedAuthorityReceipt(authorityKp, {
                    receiptId: `r_${sIdx}_${++rcptSeq}`,
                    roomId: `fuzz-v0712-${sIdx}`,
                    targetId: "whiteboard",
                    actorPeerId: pid,
                    roleAtOp: "host",
                    action: op.action,
                    epoch: op.epoch,
                    detail: op.detail,
                    authzEpoch: 1,
                  })
                : undefined,
            onBroadcast: (raw, target) => {
              if (target) {
                queue.push({ from: pid, to: target, raw });
              } else {
                for (const other of peerIds) {
                  if (other !== pid) queue.push({ from: pid, to: other, raw });
                }
              }
              return true;
            },
            now: () => (simClock += 1),
            randomToken: () => (++tokSeq).toString(36).padStart(4, "0"),
          })
        );
      }

      const steps = peerCount >= 16 ? 40 : 80;
      for (let step = 0; step < steps; step += 1) {
        const actor = peerIds[Math.floor(rand() * peerCount)];
        const eng = engines.get(actor)!;
        const r = rand();
        if (r < 0.45) {
          eng.addLocalShape({
            tool: "pen",
            color: "#2563eb",
            width: 0.006,
            opacity: 1,
            points: [{ x: rand(), y: rand() }, { x: rand(), y: rand() }],
          });
        } else if (r < 0.60) {
          eng.undoSelf();
        } else if (r < 0.70) {
          eng.redoSelf();
        } else if (r < 0.80) {
          eng.addPage();
        } else if (r < 0.88) {
          const pages = eng.currentPages;
          eng.selectPage(pages[Math.floor(rand() * pages.length)].id, true);
        } else if (r < 0.94 && actor === "p0") {
          const pages = eng.currentPages;
          if (pages.length > 1) eng.deletePage(pages[pages.length - 1].id);
        } else if (actor === "p0") {
          eng.clearBoard();
        }

        const batch = queue.splice(0);
        for (let i = batch.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rand() * (i + 1));
          [batch[i], batch[j]] = [batch[j], batch[i]];
        }
        for (const msg of batch) {
          if (rand() < lossRate) continue;
          engines.get(msg.to)!.applyRemotePayload(msg.from, msg.raw);
        }
      }

      // Simulate Host departure on odd seeds before final convergence among remaining peers!
      const survivingPeers = sIdx % 2 === 1 && peerCount >= 3 ? peerIds.slice(1) : peerIds;
      if (survivingPeers.length < peerCount) {
        activeManagers.delete("p0");
      }

      // Full-mesh gossip sync (2 passes) among surviving peers
      for (let pass = 0; pass < 2; pass += 1) {
        for (const pid of survivingPeers) {
          engines.get(pid)!.requestSnapshotSync();
        }
        while (queue.length > 0) {
          const msg = queue.shift()!;
          if (!survivingPeers.includes(msg.to) || !survivingPeers.includes(msg.from)) continue;
          engines.get(msg.to)!.applyRemotePayload(msg.from, msg.raw);
        }
      }

      // Full semantic state verification (epoch, pages, sharedActivePageId, deletedPages, EVERY shape's author/rev/deleted/deletedBy)!
      const summarize = (eng: CollabBoardEngine) => ({
        clearEpoch: eng.currentClearEpoch,
        clearId: eng.currentClearId,
        pages: eng.currentPages.map((p) => p.id),
        sharedActivePageId: eng.currentSharedActivePageId,
        sharedActivePageRev: eng.currentSharedActivePageRev,
        sharedActivePageClock: eng.currentSharedActivePageClock,
        deletedPages: eng.deletedPageIds,
        shapes: eng
          .getAllShapes()
          .map((s) => ({
            id: s.id,
            pageId: s.pageId,
            authorPeerId: s.authorPeerId,
            rev: s.rev ?? 1,
            deleted: Boolean(s.deleted),
            deletedByPeerId: s.deletedByPeerId ?? "",
          }))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)),
      });

      const refState = summarize(engines.get(survivingPeers[0])!);
      for (const pid of survivingPeers.slice(1)) {
        expect(summarize(engines.get(pid)!)).toEqual(refState);
      }
    }
  }, 120_000);
  it("P1-01 (v0.7.14): Schnorr origin proof blocks forged manager deletion & Clear All when relayed by normal participant without valid Host signature", () => {
    const kpHost = generateCollabKeyPair("p101-host");
    const kpGuest = generateCollabKeyPair("p101-guest");
    const kpVictim = generateCollabKeyPair("p101-victim");
    const certKeys: CertifiedPeerKey[] = [
      { peerId: "host", publicKeyHex: kpHost.publicKeyHex },
      { peerId: "guest", publicKeyHex: kpGuest.publicKeyHex },
      { peerId: "victim", publicKeyHex: kpVictim.publicKeyHex },
    ];

    // Verify core Schnorr primitives first
    const testPayload = buildCanonicalCollabProofPayload({
      roomId: "r-p101",
      targetId: "whiteboard",
      actorPeerId: "host",
      roleAtOp: "manager",
      epoch: 2,
      action: "board_clear",
      detail: "2:host:op1",
    });
    const realSig = signCollabProof(kpHost, testPayload);
    expect(verifyCollabProof(kpHost.publicKeyHex, testPayload, realSig)).toBe(true);
    expect(verifyCollabProof(kpHost.publicKeyHex, testPayload + "x", realSig)).toBe(false);
    expect(verifyCollabProof(kpHost.publicKeyHex, testPayload, signCollabProof(kpGuest, testPayload))).toBe(false);

    const wireVictim: string[] = [];
    const engVictim = new CollabBoardEngine({
      roomId: "r-p101",
      targetId: "whiteboard",
      localPeerId: "victim",
      localDisplayName: "Victim",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      localKeyPair: kpVictim,
      initialCertifiedKeys: certKeys,
      onBroadcast: (w) => { wireVictim.push(w); return true; },
    });

    const victimShape = engVictim.addLocalShape({
      tool: "rect",
      color: "#ef4444",
      width: 0.008,
      opacity: 1,
      points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }],
    })!;
    wireVictim.length = 0;

    // 1. Normal participant "guest" replies to sync request claiming "host" deleted victim's shape WITHOUT Host's Schnorr proof -> REJECTED!
    engVictim.requestSnapshotSync("guest");
    const req1 = JSON.parse(wireVictim.shift()!) as { syncRequestId: string };
    const forgedDelSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-p101",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "evil-forged-host-del",
      seq: 1,
      kind: "snapshot_state",
      inReplyToRequestId: req1.syncRequestId,
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 1,
        pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
        activePageId: "page-1",
        shapes: [
          {
            ...victimShape,
            rev: 2,
            deleted: true,
            deletedByPeerId: "host",
            lastModifiedByPeerId: "host",
            // Signed by guest's key instead of host's key!
            originProof: signCollabProof(
              kpGuest,
              buildCanonicalCollabProofPayload({
                roomId: "r-p101",
                targetId: "whiteboard",
                actorPeerId: "host",
                roleAtOp: "manager",
                epoch: 1,
                action: "shape_mutate",
                detail: `${victimShape.id}:2:1`,
              })
            ),
          },
        ],
      },
    });
    expect(engVictim.applyRemotePayload("guest", forgedDelSnap)).toBe(false);
    expect(engVictim.getVisibleShapes()).toHaveLength(1);

    // 2. Normal participant "guest" claims "host" executed Clear All (epoch 2) WITHOUT Host's Schnorr proof -> REJECTED!
    engVictim.requestSnapshotSync("guest");
    const req2 = JSON.parse(wireVictim.shift()!) as { syncRequestId: string };
    const forgedClearSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-p101",
      targetId: "whiteboard",
      boardEpoch: 2,
      opId: "evil-forged-host-clear",
      seq: 2,
      kind: "snapshot_state",
      inReplyToRequestId: req2.syncRequestId,
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 2,
        clearId: "2:host:fake",
        clearByPeerId: "host",
        pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
        activePageId: "page-1",
        shapes: [],
      },
    });
    expect(engVictim.applyRemotePayload("guest", forgedClearSnap)).toBe(false);
    expect(engVictim.currentClearEpoch).toBe(1);
    expect(engVictim.getVisibleShapes()).toHaveLength(1);
  });

  it("P1-02 (v0.7.14): normal participant CANNOT displace any existing shape on a 2,000-shape board via backdated createdAtMs", () => {
    const { engA, flush } = makePair({ canAnnotateA: true, canClearA: true, canAnnotateB: true, canClearB: false });
    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({
        tool: "line",
        color: "#2563eb",
        width: 0.004,
        opacity: 1,
        points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }],
      });
    }
    flush();
    const beforeIds = engA.getVisibleShapes().map((s) => s.id);
    expect(beforeIds).toHaveLength(2000);

    // Non-manager Bob sends a backdated live shape_add (`createdAtMs: 1`) -> MUST be rejected!
    const backdatedAdd = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "room-collab",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "bob-backdate-shape-1",
      seq: 1,
      kind: "shape_add",
      shape: {
        id: "sh_000_backdated_evil",
        pageId: "page-1",
        authorPeerId: "peer-b",
        authorName: "Bob",
        tool: "line",
        color: "#ef4444",
        width: 0.004,
        opacity: 1,
        points: [{ x: 0.5, y: 0.5 }, { x: 0.6, y: 0.6 }],
        createdAtMs: 1,
      },
    });
    expect(engA.applyRemotePayload("peer-b", backdatedAdd)).toBe(false);
    expect(engA.getVisibleShapes().map((s) => s.id)).toEqual(beforeIds);
  });

  it("P2-01 (v0.7.14): simultaneous 20th page creation + immediate drawing on both peers converges to identical 20th page ID AND preserves both drawings", () => {
    const { engA, engB, wireFromA, wireFromB, flush } = makePair({
      canAnnotateA: true,
      canClearA: false,
      canAnnotateB: true,
      canClearB: false,
    });
    for (let i = 0; i < 18; i += 1) {
      expect(engA.addPage()).not.toBeNull();
    }
    flush();
    expect(engA.currentPages).toHaveLength(19);
    expect(engB.currentPages).toHaveLength(19);

    // A and B simultaneously add a 20th page AND immediately draw on their own unconfirmed 20th page while partitioned!
    const pA = engA.addPage()!;
    const sA = engA.addLocalShape({ tool: "rect", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }], pageId: pA.id })!;
    const pB = engB.addPage()!;
    const sB = engB.addLocalShape({ tool: "ellipse", color: "#2563eb", width: 0.008, opacity: 1, points: [{ x: 0.5, y: 0.5 }, { x: 0.8, y: 0.8 }], pageId: pB.id })!;
    expect(pA.id).not.toBe(pB.id);

    // Drop live ops to simulate partition -> reconcile via mutual snapshot sync!
    wireFromA.length = 0;
    wireFromB.length = 0;
    for (let pass = 0; pass < 2; pass += 1) {
      engA.requestSnapshotSync();
      engB.requestSnapshotSync();
      flush();
    }

    // Both MUST converge to the EXACT SAME 20 page IDs AND preserve BOTH sA and sB on the winning 20th page!
    expect(engA.currentPages).toHaveLength(20);
    expect(engB.currentPages).toHaveLength(20);
    expect(engA.currentPages.map((p) => p.id)).toEqual(engB.currentPages.map((p) => p.id));
    const winPageId = engA.currentPages[19].id;
    expect(engA.getVisibleShapes(winPageId).map((s) => s.id).sort()).toEqual([sA.id, sB.id].sort());
    expect(engB.getVisibleShapes(winPageId).map((s) => s.id).sort()).toEqual([sA.id, sB.id].sort());
  });

  it("P2-02 (v0.7.14): exact failing seeds [38, 47, 52, 56, 92] from v0.7.13 100-seed audit converge 100% identically including sharedActivePageId, rev & clock", () => {
    const fixedSeeds = [38, 47, 52, 56, 92];
    const peerConfigs = [2, 3, 5, 8, 16];
    const lossRates = [0, 0.25, 0.5];
    const authorityKp = generateCollabKeyPair("p202-reg-authority");
    const sharedKeyPairs = Array.from({ length: 16 }, (_, i) => generateCollabKeyPair(`p202-reg-p${i}`));

    for (const sIdx of fixedSeeds) {
      let seed = (0x71200001 + sIdx * 0x9e3779b9) | 0;
      const rand = () => {
        seed |= 0;
        seed = (seed + 0x6d2b79f5) | 0;
        let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
      const peerCount = peerConfigs[sIdx % peerConfigs.length];
      const lossRate = lossRates[sIdx % lossRates.length];
      const peerIds = Array.from({ length: peerCount }, (_, i) => `p${i}`);
      const certKeys: CertifiedPeerKey[] = peerIds.map((pid, idx) => ({
        peerId: pid,
        publicKeyHex: sharedKeyPairs[idx].publicKeyHex,
      }));
      const queue: Array<{ from: string; to: string; raw: string }> = [];
      const engines = new Map<string, CollabBoardEngine>();
      let simClock = 10_000;
      let tokSeq = 0;
      let rcptSeq = 0;
      const activeManagers = new Set<string>(["p0"]);

      for (let i = 0; i < peerIds.length; i += 1) {
        const pid = peerIds[i];
        engines.set(
          pid,
          new CollabBoardEngine({
            roomId: `fuzz-v0712-${sIdx}`,
            targetId: "whiteboard",
            localPeerId: pid,
            localDisplayName: pid,
            canPeerAnnotate: () => true,
            canPeerClearAll: (actor) => activeManagers.has(actor),
            localKeyPair: sharedKeyPairs[i],
            initialCertifiedKeys: certKeys,
            authorityPublicKeyHex: authorityKp.publicKeyHex,
            issueManagerReceipt: (op) =>
              activeManagers.has(pid)
                ? issueSignedAuthorityReceipt(authorityKp, {
                    receiptId: `r202_${sIdx}_${++rcptSeq}`,
                    roomId: `fuzz-v0712-${sIdx}`,
                    targetId: "whiteboard",
                    actorPeerId: pid,
                    roleAtOp: "host",
                    action: op.action,
                    epoch: op.epoch,
                    detail: op.detail,
                    authzEpoch: 1,
                  })
                : undefined,
            onBroadcast: (raw, target) => {
              if (target) queue.push({ from: pid, to: target, raw });
              else for (const other of peerIds) if (other !== pid) queue.push({ from: pid, to: other, raw });
              return true;
            },
            now: () => (simClock += 1),
            randomToken: () => (++tokSeq).toString(36).padStart(4, "0"),
          })
        );
      }

      const steps = peerCount >= 16 ? 40 : 80;
      for (let step = 0; step < steps; step += 1) {
        const actor = peerIds[Math.floor(rand() * peerCount)];
        const eng = engines.get(actor)!;
        const r = rand();
        if (r < 0.45) {
          eng.addLocalShape({ tool: "pen", color: "#2563eb", width: 0.006, opacity: 1, points: [{ x: rand(), y: rand() }, { x: rand(), y: rand() }] });
        } else if (r < 0.60) eng.undoSelf();
        else if (r < 0.70) eng.redoSelf();
        else if (r < 0.80) eng.addPage();
        else if (r < 0.88) {
          const pages = eng.currentPages;
          eng.selectPage(pages[Math.floor(rand() * pages.length)].id, true);
        } else if (r < 0.94 && actor === "p0") {
          const pages = eng.currentPages;
          if (pages.length > 1) eng.deletePage(pages[pages.length - 1].id);
        } else if (actor === "p0") eng.clearBoard();

        const batch = queue.splice(0);
        for (let i = batch.length - 1; i > 0; i -= 1) {
          const j = Math.floor(rand() * (i + 1));
          [batch[i], batch[j]] = [batch[j], batch[i]];
        }
        for (const msg of batch) {
          if (rand() < lossRate) continue;
          engines.get(msg.to)!.applyRemotePayload(msg.from, msg.raw);
        }
      }

      const survivingPeers = sIdx % 2 === 1 && peerCount >= 3 ? peerIds.slice(1) : peerIds;
      if (survivingPeers.length < peerCount) activeManagers.delete("p0");

      for (let pass = 0; pass < 2; pass += 1) {
        for (const pid of survivingPeers) engines.get(pid)!.requestSnapshotSync();
        while (queue.length > 0) {
          const msg = queue.shift()!;
          if (!survivingPeers.includes(msg.to) || !survivingPeers.includes(msg.from)) continue;
          engines.get(msg.to)!.applyRemotePayload(msg.from, msg.raw);
        }
      }

      const ref = engines.get(survivingPeers[0])!;
      for (const pid of survivingPeers.slice(1)) {
        const cur = engines.get(pid)!;
        expect(cur.currentSharedActivePageId).toBe(ref.currentSharedActivePageId);
        expect(cur.currentSharedActivePageRev).toBe(ref.currentSharedActivePageRev);
        expect(cur.currentSharedActivePageClock).toBe(ref.currentSharedActivePageClock);
        expect(cur.currentPages.map((p) => p.id)).toEqual(ref.currentPages.map((p) => p.id));
      }
    }
  });

  it("P2-03 (v0.7.14): concurrent same-revision deletion by author and manager converges deterministically to identical deletedByPeerId & originOpId", () => {
    const kpMgr = generateCollabKeyPair("p203-mgr");
    const kpAuth = generateCollabKeyPair("p203-auth");
    const certKeys: CertifiedPeerKey[] = [
      { peerId: "mgr", publicKeyHex: kpMgr.publicKeyHex },
      { peerId: "auth", publicKeyHex: kpAuth.publicKeyHex },
    ];
    const wireM: string[] = [];
    const wireA: string[] = [];
    const engMgr = new CollabBoardEngine({
      roomId: "r-p203",
      targetId: "whiteboard",
      localPeerId: "mgr",
      localDisplayName: "Mgr",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "mgr",
      localKeyPair: kpMgr,
      initialCertifiedKeys: certKeys,
      onBroadcast: (w) => { wireM.push(w); return true; },
    });
    const engAuth = new CollabBoardEngine({
      roomId: "r-p203",
      targetId: "whiteboard",
      localPeerId: "auth",
      localDisplayName: "Auth",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "mgr",
      localKeyPair: kpAuth,
      initialCertifiedKeys: certKeys,
      onBroadcast: (w) => { wireA.push(w); return true; },
    });

    const sh = engAuth.addLocalShape({ tool: "line", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }] })!;
    for (const m of wireA.splice(0)) engMgr.applyRemotePayload("auth", m);

    // Author and Manager concurrently delete `sh` at the exact same revision (rev = 2)!
    expect(engAuth.eraseShapeById(sh.id)).toBe(true);
    expect(engMgr.eraseShapeById(sh.id)).toBe(true);
    for (const m of wireA.splice(0)) engMgr.applyRemotePayload("auth", m);
    for (const m of wireM.splice(0)) engAuth.applyRemotePayload("mgr", m);

    // Both MUST converge to the exact same `deletedByPeerId`, `lastModifiedByPeerId`, and `originOpId`!
    const shOnMgr = engMgr.getAllShapes()[0];
    const shOnAuth = engAuth.getAllShapes()[0];
    expect(shOnMgr.rev).toBe(2);
    expect(shOnAuth.rev).toBe(2);
    expect(shOnMgr.deletedByPeerId).toBe(shOnAuth.deletedByPeerId);
    expect(shOnMgr.lastModifiedByPeerId).toBe(shOnAuth.lastModifiedByPeerId);
    expect(shOnMgr.originOpId).toBe(shOnAuth.originOpId);
  });

  it("P2-04 (v0.7.14): retryable NACK triggers automatic bounded sender retransmit and receiver backoff re-sync, while non-retryable authz NACK stops immediately and alerts user", () => {
    const errorsA: Array<{ peerId: string; reason: string; retryable: boolean }> = [];
    const wireA: string[] = [];
    const wireB: string[] = [];
    let simNow = 1000;

    const engA = new CollabBoardEngine({
      roomId: "r-p204",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "peer-a",
      onBroadcast: (w) => { wireA.push(w); return true; },
      onSyncError: (peerId, reason, retryable) => errorsA.push({ peerId, reason, retryable }),
      now: () => simNow,
    });
    const engB = new CollabBoardEngine({
      roomId: "r-p204",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "peer-a",
      onBroadcast: (w) => { wireB.push(w); return true; },
      now: () => simNow,
    });

    const pts = Array.from({ length: 400 }, (_, i) => ({ x: (i % 50) / 49, y: Math.floor(i / 50) / 7 }));
    for (let s = 0; s < 8; s += 1) {
      engA.addLocalShape({ tool: "pen", color: "#2563eb", width: 0.008, opacity: 1, points: pts });
    }
    wireA.length = 0;

    // 1. Bob requests snapshot -> Alice sends chunks; corrupt chunk #0's totalBytes so Bob sends retryable NACK!
    engB.requestSnapshotSync("peer-a");
    engA.applyRemotePayload("peer-b", wireB.shift()!);
    const corruptedChunks = wireA.splice(0).map((raw) => {
      const obj = JSON.parse(raw) as Record<string, unknown>;
      obj.totalBytes = Number(obj.totalBytes) + 99;
      return JSON.stringify(obj);
    });
    for (const c of corruptedChunks) engB.applyRemotePayload("peer-a", c);
    expect(engB.getVisibleShapes()).toHaveLength(0);
    expect(engB.pendingResyncCount).toBe(1);

    // Bob's retryable NACK arrives at Alice -> Alice automatically retransmits clean snapshot!
    const nackMsg = wireB.shift()!;
    engA.applyRemotePayload("peer-b", nackMsg);
    expect(wireA.length).toBeGreaterThan(0);

    // Receiver processes Alice's clean retransmit -> full recovery & pendingResyncCount clears to 0!
    for (const cleanChunk of wireA.splice(0)) {
      engB.applyRemotePayload("peer-a", cleanChunk);
    }
    expect(engB.getVisibleShapes()).toHaveLength(8);
    expect(engB.pendingResyncCount).toBe(0);

    // 2. Non-retryable NACK (`unauthorized_shape_mutation`) MUST NOT retransmit and MUST fire `onSyncError(..., false)`!
    // Clear step 1's completion ACK from wireB before issuing step 2's snapshot_request
    wireB.length = 0;
    engB.requestSnapshotSync("peer-a");
    engA.applyRemotePayload("peer-b", wireB.shift()!);
    const firstChunk = JSON.parse(wireA[0]) as { transferId: string };
    wireA.length = 0;
    const permNack = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-p204",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "nack-perm-1",
      seq: 99,
      kind: "snapshot_ack",
      transferId: firstChunk.transferId,
      complete: false,
      rejected: true,
      reason: "unauthorized_shape_mutation",
    });
    engA.applyRemotePayload("peer-b", permNack);
    expect(wireA).toHaveLength(0); // zero retransmit!
    expect(errorsA).toEqual([{ peerId: "peer-b", reason: "unauthorized_shape_mutation", retryable: false }]);
  });
  it("P1-01 (v0.7.17): full co-host grant -> pre-revocation clear -> revoke -> post-revocation forged clear REJECTED -> re-grant -> depart recovery lifecycle", () => {
    const authorityKp = generateCollabKeyPair("v0717-p101-auth");
    const kpHost = generateCollabKeyPair("v0717-p101-host");
    const kpCo = generateCollabKeyPair("v0717-p101-co");
    const kpGuest = generateCollabKeyPair("v0717-p101-guest");
    const certKeys: CertifiedPeerKey[] = [
      { peerId: "host", publicKeyHex: kpHost.publicKeyHex },
      { peerId: "co", publicKeyHex: kpCo.publicKeyHex },
      { peerId: "guest", publicKeyHex: kpGuest.publicKeyHex },
    ];

    const activeManagers = new Set<string>(["host"]);
    let authzEpoch = 1;
    let rcptSeq = 0;
    const outbox: Array<{ from: string; target?: string; raw: string }> = [];

    const mk = (id: string, kp: ReturnType<typeof generateCollabKeyPair>) =>
      new CollabBoardEngine({
        roomId: "r-revoke",
        targetId: "whiteboard",
        localPeerId: id,
        localDisplayName: id,
        canPeerAnnotate: () => true,
        canPeerClearAll: (pid) => activeManagers.has(pid),
        localKeyPair: kp,
        initialCertifiedKeys: certKeys,
        authorityPublicKeyHex: authorityKp.publicKeyHex,
        issueManagerReceipt: (op) =>
          activeManagers.has(id)
            ? issueSignedAuthorityReceipt(authorityKp, {
                receiptId: `rcpt_${++rcptSeq}`,
                roomId: "r-revoke",
                targetId: "whiteboard",
                actorPeerId: id,
                roleAtOp: id === "host" ? "host" : "cohost",
                action: op.action,
                epoch: op.epoch,
                detail: op.detail,
                authzEpoch,
              })
            : undefined,
        onBroadcast: (raw, target) => {
          outbox.push({ from: id, target, raw });
          return true;
        },
      });

    const engHost = mk("host", kpHost);
    const engCo = mk("co", kpCo);
    const engGuest = mk("guest", kpGuest);

    const deliver = (exclude?: string) => {
      while (outbox.length > 0) {
        const m = outbox.shift()!;
        for (const [pid, eng] of [["host", engHost], ["co", engCo], ["guest", engGuest]] as const) {
          if (pid === m.from || pid === exclude) continue;
          if (m.target && m.target !== pid) continue;
          eng.applyRemotePayload(m.from, m.raw);
        }
      }
    };

    // 1. Grant co-host (authzEpoch 1 -> 2) -> Co executes legitimate Clear All (epoch 1 -> 2) while Host is offline
    activeManagers.add("co");
    authzEpoch = 2;
    engHost.addLocalShape({ tool: "line", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.5, y: 0.5 }] });
    deliver();
    expect(engCo.clearBoard()).toBe(true);
    deliver("host"); // Guest got Co's legitimate pre-revocation clear (epoch 2), Host missed it

    // 2. Host revokes Co-host (authzEpoch 2 -> 3)
    activeManagers.delete("co");
    authzEpoch = 3;

    // 3. Host syncs from Guest -> Co's legitimate PRE-revocation clear (epoch 2, WITH receipt!) MUST recover!
    engHost.requestSnapshotSync("guest");
    deliver("co");
    expect(engHost.currentClearEpoch).toBe(2);
    expect(engHost.getVisibleShapes()).toHaveLength(0);

    // 4. Host draws a new shape at epoch 2
    engHost.addLocalShape({ tool: "rect", color: "#2563eb", width: 0.008, opacity: 1, points: [{ x: 0.2, y: 0.2 }, { x: 0.7, y: 0.7 }] });
    deliver();
    expect(engHost.getVisibleShapes()).toHaveLength(1);

    // 5. Revoked Co signs a BRAND-NEW Clear All (epoch 3) using Co's own real private key -> NO authority receipt!
    //    Host asks for sync; Co replies with validly Schnorr-signed epoch 3 clear -> MUST BE STRICTLY REJECTED!
    outbox.length = 0;
    engHost.requestSnapshotSync("co");
    const reqToCo = JSON.parse(outbox.shift()!.raw) as { syncRequestId: string };
    const forgedClearId = "3:co:evil_post_revoke";
    const forgedSig = signCollabProof(
      kpCo,
      buildCanonicalCollabProofPayload({
        roomId: "r-revoke",
        targetId: "whiteboard",
        actorPeerId: "co",
        roleAtOp: "manager",
        epoch: 3,
        action: "board_clear",
        detail: forgedClearId,
      })
    );
    const postRevokeSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-revoke",
      targetId: "whiteboard",
      boardEpoch: 3,
      opId: "co-post-revoke-forged-clear",
      seq: 77,
      kind: "snapshot_state",
      inReplyToRequestId: reqToCo.syncRequestId,
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 3,
        clearId: forgedClearId,
        clearByPeerId: "co",
        clearOriginProof: forgedSig,
        pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
        activePageId: "page-1",
        shapes: [],
      },
    });
    expect(engHost.applyRemotePayload("co", postRevokeSnap)).toBe(false);
    expect(engHost.currentClearEpoch).toBe(2);
    expect(engHost.getVisibleShapes()).toHaveLength(1);

    // 6. Re-grant Co-host (authzEpoch 3 -> 4) -> Co clears (epoch 2 -> 3) -> Co departs -> Host recovers from Guest!
    activeManagers.add("co");
    authzEpoch = 4;
    expect(engCo.clearBoard()).toBe(true);
    deliver("host");
    activeManagers.delete("co");
    engHost.requestSnapshotSync("guest");
    deliver("co");
    expect(engHost.currentClearEpoch).toBe(3);
    expect(engHost.getVisibleShapes()).toHaveLength(0);
  });

  it("P1-02 (v0.7.17): fresh empty late-joiner REJECTS unsigned clearEpoch=50 attack, keeps epoch=1, and defers valid snapshot until keys/receipts sync", () => {
    const authorityKp = generateCollabKeyPair("v0717-p102-auth");
    const kpHost = generateCollabKeyPair("v0717-p102-host");
    const kpAttacker = generateCollabKeyPair("v0717-p102-evil");
    const kpJoiner = generateCollabKeyPair("v0717-p102-joiner");

    const wireJoiner: string[] = [];
    const engJoiner = new CollabBoardEngine({
      roomId: "r-p102",
      targetId: "whiteboard",
      localPeerId: "joiner",
      localDisplayName: "LateJoiner",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      localKeyPair: kpJoiner,
      authorityPublicKeyHex: authorityKp.publicKeyHex,
      // Deliberately start with NO remote certified keys yet!
      onBroadcast: (w) => { wireJoiner.push(w); return true; },
    });

    // 1. LateJoiner requests initial sync; Attacker sends unsigned clearEpoch=50 snapshot -> MUST BE REJECTED!
    engJoiner.requestSnapshotSync();
    const req1 = JSON.parse(wireJoiner.shift()!) as { syncRequestId: string };
    const unsignedPoison = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-p102",
      targetId: "whiteboard",
      boardEpoch: 50,
      opId: "evil-poison-epoch-50",
      seq: 1,
      kind: "snapshot_state",
      inReplyToRequestId: req1.syncRequestId,
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 50,
        clearId: "50:host:fake",
        clearByPeerId: "host",
        pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
        activePageId: "page-1",
        shapes: [],
      },
    });
    expect(engJoiner.applyRemotePayload("attacker", unsignedPoison)).toBe(false);
    expect(engJoiner.currentClearEpoch).toBe(1);
    expect(engJoiner.deferredSnapshotCount).toBe(0);

    // 2. Legitimate Host has epoch=2 (cleared once with authority receipt) + 1 shape;
    //    Guest relays Host's signed snapshot to Joiner BEFORE Joiner has Host's certified key -> DEFERRED cleanly!
    const wireHost: string[] = [];
    const engHost = new CollabBoardEngine({
      roomId: "r-p102",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      localKeyPair: kpHost,
      authorityPublicKeyHex: authorityKp.publicKeyHex,
      issueManagerReceipt: (op) =>
        issueSignedAuthorityReceipt(authorityKp, {
          receiptId: "rcpt_host_clear_2",
          roomId: "r-p102",
          targetId: "whiteboard",
          actorPeerId: "host",
          roleAtOp: "host",
          action: op.action,
          epoch: op.epoch,
          detail: op.detail,
          authzEpoch: 1,
        }),
      onBroadcast: (w) => { wireHost.push(w); return true; },
    });
    engHost.clearBoard();
    engHost.addLocalShape({ tool: "rect", color: "#16a34a", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.4 }] });

    const relayedHostSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-p102",
      targetId: "whiteboard",
      boardEpoch: 2,
      opId: "relay-host-valid-snap",
      seq: 2,
      kind: "snapshot_state",
      inReplyToRequestId: req1.syncRequestId,
      snapshot: engHost.exportSnapshot(),
    });
    // Arrives before Joiner has Host's key -> deferred (NOT applied prematurely, NOT lost!)
    expect(engJoiner.applyRemotePayload("relay-peer", relayedHostSnap)).toBe(false);
    expect(engJoiner.currentClearEpoch).toBe(1);
    expect(engJoiner.deferredSnapshotCount).toBe(1);

    // Now server delivers Host's certified public key -> deferred snapshot auto-replays and succeeds!
    engJoiner.syncCertifiedPeerKeys([
      { peerId: "host", publicKeyHex: kpHost.publicKeyHex },
      { peerId: "attacker", publicKeyHex: kpAttacker.publicKeyHex },
    ]);
    expect(engJoiner.deferredSnapshotCount).toBe(0);
    expect(engJoiner.currentClearEpoch).toBe(2);
    expect(engJoiner.getVisibleShapes()).toHaveLength(1);
    expect(engJoiner.getVisibleShapes()[0].authorPeerId).toBe("host");
  });

  it("P2-01 (v0.7.17): normal participant CANNOT forge a new shape claiming authorPeerId='host', while legitimately signed relayed shape IS accepted", () => {
    const kpHost = generateCollabKeyPair("v0717-p201-host");
    const kpGuest = generateCollabKeyPair("v0717-p201-guest");
    const kpBob = generateCollabKeyPair("v0717-p201-bob");
    const certKeys: CertifiedPeerKey[] = [
      { peerId: "host", publicKeyHex: kpHost.publicKeyHex },
      { peerId: "guest", publicKeyHex: kpGuest.publicKeyHex },
      { peerId: "bob", publicKeyHex: kpBob.publicKeyHex },
    ];

    const wireBob: string[] = [];
    const engBob = new CollabBoardEngine({
      roomId: "r-p201",
      targetId: "whiteboard",
      localPeerId: "bob",
      localDisplayName: "Bob",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      localKeyPair: kpBob,
      initialCertifiedKeys: certKeys,
      onBroadcast: (w) => { wireBob.push(w); return true; },
    });

    engBob.requestSnapshotSync("guest");
    const req1 = JSON.parse(wireBob.shift()!) as { syncRequestId: string };

    // 1. Guest sends a snapshot with a brand-new shape claiming `authorPeerId: "host"` WITHOUT Host's createProof -> REJECTED!
    const forgedHostShapeSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-p201",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "guest-spoof-new-shape-1",
      seq: 1,
      kind: "snapshot_state",
      inReplyToRequestId: req1.syncRequestId,
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 1,
        pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
        activePageId: "page-1",
        shapes: [
          {
            id: "sh_forged_host_1",
            pageId: "page-1",
            authorPeerId: "host",
            authorName: "Host",
            tool: "text",
            color: "#ef4444",
            width: 0.008,
            opacity: 1,
            points: [{ x: 0.5, y: 0.5 }],
            text: "Forged Host Announcement",
            createdAtMs: 1000,
          },
        ],
      },
    });
    expect(engBob.applyRemotePayload("guest", forgedHostShapeSnap)).toBe(false);
    expect(engBob.getVisibleShapes()).toHaveLength(0);

    // 2. Real Host creates a shape (signed with Host's createProof); Guest relays it to Bob -> ACCEPTED!
    const engHost = new CollabBoardEngine({
      roomId: "r-p201",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      localKeyPair: kpHost,
      initialCertifiedKeys: certKeys,
      onBroadcast: () => true,
    });
    const realHostShape = engHost.addLocalShape({
      tool: "text",
      color: "#16a34a",
      width: 0.008,
      opacity: 1,
      points: [{ x: 0.2, y: 0.2 }],
      text: "Authentic Host Note",
    })!;
    expect(realHostShape.createProof).toBeTruthy();

    // Tampering with text while keeping Host's createProof -> REJECTED!
    const tamperedSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-p201",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "guest-tamper-host-shape",
      seq: 2,
      kind: "snapshot_state",
      inReplyToRequestId: req1.syncRequestId,
      snapshot: {
        ...engHost.exportSnapshot(),
        shapes: [{ ...realHostShape, text: "Tampered Text!" }],
      },
    });
    expect(engBob.applyRemotePayload("guest", tamperedSnap)).toBe(false);
    expect(engBob.getVisibleShapes()).toHaveLength(0);

    // Untampered relayed Host shape -> ACCEPTED!
    const validRelayedSnap = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-p201",
      targetId: "whiteboard",
      boardEpoch: 1,
      opId: "guest-valid-relay-host-shape",
      seq: 3,
      kind: "snapshot_state",
      inReplyToRequestId: req1.syncRequestId,
      snapshot: engHost.exportSnapshot(),
    });
    expect(engBob.applyRemotePayload("guest", validRelayedSnap)).toBe(true);
    expect(engBob.getVisibleShapes()).toHaveLength(1);
    expect(engBob.getVisibleShapes()[0].text).toBe("Authentic Host Note");
    expect(computeShapeContentDigest(engBob.getVisibleShapes()[0])).toBe(computeShapeContentDigest(realHostShape));
  });

  it("P2-02 (v0.7.17): two non-manager peers each holding 2,000 different shapes converge to IDENTICAL 2,000 shapes AND archive all 2,000 overflow shapes safely", () => {
    const wireFromA: string[] = [];
    const wireFromB: string[] = [];
    let archivedCountA = 0;
    let archivedCountB = 0;
    const engA = new CollabBoardEngine({
      roomId: "r-p202-nonmgr",
      targetId: "whiteboard",
      localPeerId: "guest-a",
      localDisplayName: "GuestA",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false, // BOTH are non-managers!
      onBroadcast: (w) => { wireFromA.push(w); return true; },
      onShapesArchived: (c) => { archivedCountA += c; },
    });
    const engB = new CollabBoardEngine({
      roomId: "r-p202-nonmgr",
      targetId: "whiteboard",
      localPeerId: "guest-b",
      localDisplayName: "GuestB",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false, // BOTH are non-managers!
      onBroadcast: (w) => { wireFromB.push(w); return true; },
      onShapesArchived: (c) => { archivedCountB += c; },
    });

    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.8, y: 0.8 }, { x: 0.9, y: 0.9 }] });
    }
    wireFromA.length = 0;
    wireFromB.length = 0;

    for (let pass = 0; pass < 2; pass += 1) {
      engA.requestSnapshotSync();
      engB.requestSnapshotSync();
      while (wireFromA.length > 0 || wireFromB.length > 0) {
        for (const m of wireFromA.splice(0)) engB.applyRemotePayload("guest-a", m);
        for (const m of wireFromB.splice(0)) engA.applyRemotePayload("guest-b", m);
      }
    }

    const idsA = engA.getVisibleShapes().map((s) => s.id).sort();
    const idsB = engB.getVisibleShapes().map((s) => s.id).sort();
    expect(idsA).toHaveLength(2000);
    expect(idsB).toHaveLength(2000);
    expect(idsA).toEqual(idsB); // 2,000 / 2,000 identical common shapes!
    expect(archivedCountA).toBeGreaterThan(0);
    expect(archivedCountB).toBeGreaterThan(0);
    expect(engA.getOverflowShapes().length).toBeGreaterThanOrEqual(2000);
    expect(engB.getOverflowShapes().length).toBeGreaterThanOrEqual(2000);
  });

  it("P2-03 (v0.7.17): repeated retryable NACKs across newly generated transferIds stop strictly after 3 retries (0 transfers on 4th & 5th NACK)", () => {
    const errorsA: Array<{ peerId: string; reason: string; retryable: boolean }> = [];
    const wireA: string[] = [];
    const wireB: string[] = [];
    const engA = new CollabBoardEngine({
      roomId: "r-p203-limit",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireA.push(w); return true; },
      onSyncError: (peerId, reason, retryable) => errorsA.push({ peerId, reason, retryable }),
    });
    const engB = new CollabBoardEngine({
      roomId: "r-p203-limit",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false,
      onBroadcast: (w) => { wireB.push(w); return true; },
    });

    const pts = Array.from({ length: 400 }, (_, i) => ({ x: (i % 50) / 49, y: Math.floor(i / 50) / 7 }));
    for (let s = 0; s < 8; s += 1) {
      engA.addLocalShape({ tool: "pen", color: "#2563eb", width: 0.008, opacity: 1, points: pts });
    }
    wireA.length = 0;

    engB.requestSnapshotSync("peer-a");
    engA.applyRemotePayload("peer-b", wireB.shift()!);
    expect(wireA.length).toBeGreaterThan(0);

    let lastTransferId = (JSON.parse(wireA[0]) as { transferId: string }).transferId;
    wireA.length = 0;

    // Send 5 consecutive retryable NACKs referencing each newly generated transferId!
    let retransmitCount = 0;
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      const nack = JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-p203-limit",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: `nack-loop-${attempt}`,
        seq: attempt,
        kind: "snapshot_ack",
        transferId: lastTransferId,
        complete: false,
        rejected: true,
        reason: "total_bytes_mismatch",
      });
      engA.applyRemotePayload("peer-b", nack);
      if (wireA.length > 0) {
        retransmitCount += 1;
        lastTransferId = (JSON.parse(wireA[0]) as { transferId: string }).transferId;
        wireA.length = 0;
      }
    }

    expect(retransmitCount).toBe(3); // Strictly capped at 3 retries!
    expect(errorsA.length).toBeGreaterThanOrEqual(1);
    expect(errorsA[0]).toEqual({ peerId: "peer-b", reason: "total_bytes_mismatch", retryable: true });
  });

  it("P2-04 (v0.7.17): screen presenter manager receipt recovers relayed screen:<id> clear cleanly while failing closed on whiteboard or other screen targets", () => {
    const authorityKp = generateCollabKeyPair("v0717-p204-auth");
    const kpPres = generateCollabKeyPair("v0717-p204-pres");
    const kpViewer = generateCollabKeyPair("v0717-p204-viewer");
    const certKeys: CertifiedPeerKey[] = [
      { peerId: "pres", publicKeyHex: kpPres.publicKeyHex },
      { peerId: "viewer", publicKeyHex: kpViewer.publicKeyHex },
    ];

    const engPresScreen = new CollabBoardEngine({
      roomId: "r-pres",
      targetId: "screen:stream-1",
      localPeerId: "pres",
      localDisplayName: "Presenter",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "pres",
      localKeyPair: kpPres,
      initialCertifiedKeys: certKeys,
      authorityPublicKeyHex: authorityKp.publicKeyHex,
      issueManagerReceipt: (op) =>
        issueSignedAuthorityReceipt(authorityKp, {
          receiptId: "rcpt_pres_scr1",
          roomId: "r-pres",
          targetId: "screen:stream-1",
          actorPeerId: "pres",
          roleAtOp: "presenter",
          action: op.action,
          epoch: op.epoch,
          detail: op.detail,
          authzEpoch: 1,
        }),
      onBroadcast: () => true,
    });
    expect(engPresScreen.clearBoard()).toBe(true);
    const screenSnap = engPresScreen.exportSnapshot();

    // 1. Viewer on `screen:stream-1` receives relayed clear from third party -> ACCEPTED!
    const wireV1: string[] = [];
    const engViewerScreen1 = new CollabBoardEngine({
      roomId: "r-pres",
      targetId: "screen:stream-1",
      localPeerId: "viewer",
      localDisplayName: "Viewer",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false,
      localKeyPair: kpViewer,
      initialCertifiedKeys: certKeys,
      authorityPublicKeyHex: authorityKp.publicKeyHex,
      onBroadcast: (w) => { wireV1.push(w); return true; },
    });
    engViewerScreen1.requestSnapshotSync("relay");
    const req1 = JSON.parse(wireV1.shift()!) as { syncRequestId: string };
    expect(
      engViewerScreen1.applyRemotePayload(
        "relay",
        JSON.stringify({
          v: COLLAB_PROTOCOL_VERSION,
          roomId: "r-pres",
          targetId: "screen:stream-1",
          boardEpoch: 2,
          opId: "relay-pres-scr1",
          seq: 1,
          kind: "snapshot_state",
          inReplyToRequestId: req1.syncRequestId,
          snapshot: screenSnap,
        })
      )
    ).toBe(true);
    expect(engViewerScreen1.currentClearEpoch).toBe(2);

    // 2. Replaying that exact presenter receipt against `"whiteboard"` -> STRICTLY REJECTED!
    const wireWb: string[] = [];
    const engViewerWb = new CollabBoardEngine({
      roomId: "r-pres",
      targetId: "whiteboard",
      localPeerId: "viewer",
      localDisplayName: "Viewer",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false,
      localKeyPair: kpViewer,
      initialCertifiedKeys: certKeys,
      authorityPublicKeyHex: authorityKp.publicKeyHex,
      onBroadcast: (w) => { wireWb.push(w); return true; },
    });
    engViewerWb.requestSnapshotSync("relay");
    const reqWb = JSON.parse(wireWb.shift()!) as { syncRequestId: string };
    expect(
      engViewerWb.applyRemotePayload(
        "relay",
        JSON.stringify({
          v: COLLAB_PROTOCOL_VERSION,
          roomId: "r-pres",
          targetId: "whiteboard",
          boardEpoch: 2,
          opId: "relay-pres-wb-spoof",
          seq: 1,
          kind: "snapshot_state",
          inReplyToRequestId: reqWb.syncRequestId,
          snapshot: { ...screenSnap, targetId: "whiteboard" },
        })
      )
    ).toBe(false);
    expect(engViewerWb.currentClearEpoch).toBe(1);
  });
  it("P1-02 (v0.7.19): server-first clearBoardAuthorized / deletePageAuthorized leave board untouched on 403 or timeout, and commit cleanly only after delayed server receipt", async () => {
    const wireHost: string[] = [];
    const wireGuest: string[] = [];
    let authMode: "reject_403" | "timeout" | "delayed_ok" = "reject_403";

    const engHost = new CollabBoardEngine({
      roomId: "r-p102-srv",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      requireReceiptForDirectOps: true,
      authorizeManagerOpAsync: async (op) => {
        if (authMode === "reject_403") {
          throw new Error("HTTP 403 COLLAB_OP_FORBIDDEN");
        }
        if (authMode === "timeout") {
          throw new Error("Request timed out");
        }
        await new Promise((r) => setTimeout(r, 15));
        return {
          receiptId: `rcpt_srv_${op.epoch}`,
          roomId: "r-p102-srv",
          targetId: op.targetId,
          actorPeerId: "host",
          roleAtOp: "host",
          action: op.action,
          epoch: op.epoch,
          detail: op.detail,
          authzEpoch: 1,
        };
      },
      onBroadcast: (w) => { wireHost.push(w); return true; },
    });

    const missingCalls: Array<{ peerIds: string[]; receiptIds: string[] }> = [];
    const engGuest = new CollabBoardEngine({
      roomId: "r-p102-srv",
      targetId: "whiteboard",
      localPeerId: "guest",
      localDisplayName: "Guest",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      requireReceiptForDirectOps: true,
      onMissingCredentialsNeeded: (m) => missingCalls.push(m),
      onBroadcast: (w) => { wireGuest.push(w); return true; },
    });

    engHost.addLocalShape({ tool: "rect", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.4 }] });
    for (const m of wireHost.splice(0)) engGuest.applyRemotePayload("host", m);
    expect(engHost.getVisibleShapes()).toHaveLength(1);
    expect(engGuest.getVisibleShapes()).toHaveLength(1);

    // 1. Server returns 403 -> ZERO local mutation, ZERO broadcast!
    const res403 = await engHost.clearBoardAuthorized();
    expect(res403.ok).toBe(false);
    expect(engHost.getVisibleShapes()).toHaveLength(1);
    expect(engHost.currentClearEpoch).toBe(1);
    expect(wireHost).toHaveLength(0);

    // 2. Server times out -> ZERO local mutation, ZERO broadcast!
    authMode = "timeout";
    const resTimeout = await engHost.clearBoardAuthorized();
    expect(resTimeout.ok).toBe(false);
    expect(engHost.getVisibleShapes()).toHaveLength(1);
    expect(wireHost).toHaveLength(0);

    // 3. Delayed server approval -> Host commits ONLY after receipt resolves;
    //    Guest receives live board_clear BEFORE receipt arrives -> defers cleanly -> replays once receipt syncs!
    authMode = "delayed_ok";
    const clearP = engHost.clearBoardAuthorized();
    expect(engHost.getVisibleShapes()).toHaveLength(1); // Not yet cleared while awaiting server!
    const resOk = await clearP;
    expect(resOk.ok).toBe(true);
    expect(engHost.getVisibleShapes()).toHaveLength(0);
    expect(engHost.currentClearEpoch).toBe(2);

    const clearWire = wireHost.shift()!;
    const parsedWire = JSON.parse(clearWire) as { managerReceipt: { receiptId: string; detail: string; epoch: number } };
    expect(parsedWire.managerReceipt.receiptId).toBe("rcpt_srv_2");

    // Guest receives live board_clear before receipt synced -> deferred (NOT applied prematurely!)
    expect(engGuest.applyRemotePayload("host", clearWire)).toBe(false);
    expect(engGuest.getVisibleShapes()).toHaveLength(1);
    expect(engGuest.deferredLiveOpCount).toBe(1);
    expect(missingCalls).toEqual([{ peerIds: [], receiptIds: ["rcpt_srv_2"] }]);

    // Server delivers receipt to Guest -> deferred live clear auto-replays and applies!
    engGuest.syncCertifiedManagerReceipts([
      {
        receiptId: "rcpt_srv_2",
        roomId: "r-p102-srv",
        targetId: "whiteboard",
        actorPeerId: "host",
        roleAtOp: "host",
        action: "board_clear",
        epoch: 2,
        detail: parsedWire.managerReceipt.detail,
        authzEpoch: 1,
      },
    ]);
    expect(engGuest.deferredLiveOpCount).toBe(0);
    expect(engGuest.getVisibleShapes()).toHaveLength(0);
    expect(engGuest.currentClearEpoch).toBe(2);
  });

  it("P2-02 (v0.7.19): valid signature with missing server receipt defers snapshot & notifies missingReceiptId, auto-applies on receipt arrival, and drops on rejectMissingCredentials", () => {
    const kpHost = generateCollabKeyPair("v0719-p202-host");
    const kpGuest = generateCollabKeyPair("v0719-p202-guest");
    const certKeys: CertifiedPeerKey[] = [
      { peerId: "host", publicKeyHex: kpHost.publicKeyHex },
      { peerId: "guest", publicKeyHex: kpGuest.publicKeyHex },
    ];

    const missingLog: Array<{ peerIds: string[]; receiptIds: string[] }> = [];
    const syncErrors: Array<{ peerId: string; reason: string; retryable: boolean }> = [];
    const wireG: string[] = [];

    const engGuest = new CollabBoardEngine({
      roomId: "r-p202-wait",
      targetId: "whiteboard",
      localPeerId: "guest",
      localDisplayName: "Guest",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      localKeyPair: kpGuest,
      initialCertifiedKeys: certKeys,
      onMissingCredentialsNeeded: (m) => missingLog.push(m),
      onSyncError: (peerId, reason, retryable) => syncErrors.push({ peerId, reason, retryable }),
      onBroadcast: (w) => { wireG.push(w); return true; },
    });

    engGuest.requestSnapshotSync("relay");
    const req = JSON.parse(wireG.shift()!) as { syncRequestId: string };
    const clearId = "2:host:op_real";
    const validSig = signCollabProof(
      kpHost,
      buildCanonicalCollabProofPayload({
        roomId: "r-p202-wait",
        targetId: "whiteboard",
        actorPeerId: "host",
        roleAtOp: "manager",
        epoch: 2,
        action: "board_clear",
        detail: clearId,
      })
    );

    // 1. Valid signature + referenced receiptId not yet synced -> DEFERRED (not dropped!)
    const snapWithPendingRcpt = JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION,
      roomId: "r-p202-wait",
      targetId: "whiteboard",
      boardEpoch: 2,
      opId: "relayed-valid-wait-1",
      seq: 1,
      kind: "snapshot_state",
      inReplyToRequestId: req.syncRequestId,
      snapshot: {
        version: BOARD_EXPORT_VERSION,
        format: BOARD_EXPORT_FORMAT,
        targetId: "whiteboard",
        clearEpoch: 2,
        clearId,
        clearByPeerId: "host",
        clearOriginProof: validSig,
        clearManagerReceipt: {
          receiptId: "rcpt_pending_777",
          roomId: "r-p202-wait",
          targetId: "whiteboard",
          actorPeerId: "host",
          roleAtOp: "host",
          action: "board_clear",
          epoch: 2,
          detail: clearId,
          authzEpoch: 1,
        },
        pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
        activePageId: "page-1",
        shapes: [],
      },
    });
    expect(engGuest.applyRemotePayload("relay", snapWithPendingRcpt)).toBe(false);
    expect(engGuest.currentClearEpoch).toBe(1);
    expect(engGuest.deferredSnapshotCount).toBe(1);
    expect(missingLog).toEqual([{ peerIds: [], receiptIds: ["rcpt_pending_777"] }]);

    // 2. When server confirms receipt exists -> auto-replays and applies epoch 2!
    engGuest.syncCertifiedManagerReceipts([
      {
        receiptId: "rcpt_pending_777",
        roomId: "r-p202-wait",
        targetId: "whiteboard",
        actorPeerId: "host",
        roleAtOp: "host",
        action: "board_clear",
        epoch: 2,
        detail: clearId,
        authzEpoch: 1,
      },
    ]);
    expect(engGuest.deferredSnapshotCount).toBe(0);
    expect(engGuest.currentClearEpoch).toBe(2);

    // 3. When server confirms a fake receiptId does NOT exist -> rejectMissingCredentials drops it & fires onSyncError!
    engGuest.requestSnapshotSync("relay");
    const req2 = JSON.parse(wireG.shift()!) as { syncRequestId: string };
    const fakeClearId = "3:host:fake_rcpt";
    const validSig3 = signCollabProof(
      kpHost,
      buildCanonicalCollabProofPayload({
        roomId: "r-p202-wait",
        targetId: "whiteboard",
        actorPeerId: "host",
        roleAtOp: "manager",
        epoch: 3,
        action: "board_clear",
        detail: fakeClearId,
      })
    );
    engGuest.applyRemotePayload(
      "relay",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-p202-wait",
        targetId: "whiteboard",
        boardEpoch: 3,
        opId: "relayed-fake-rcpt-3",
        seq: 2,
        kind: "snapshot_state",
        inReplyToRequestId: req2.syncRequestId,
        snapshot: {
          version: BOARD_EXPORT_VERSION,
          format: BOARD_EXPORT_FORMAT,
          targetId: "whiteboard",
          clearEpoch: 3,
          clearId: fakeClearId,
          clearByPeerId: "host",
          clearOriginProof: validSig3,
          clearManagerReceipt: {
            receiptId: "rcpt_nonexistent_999",
            roomId: "r-p202-wait",
            targetId: "whiteboard",
            actorPeerId: "host",
            roleAtOp: "host",
            action: "board_clear",
            epoch: 3,
            detail: fakeClearId,
            authzEpoch: 1,
          },
          pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
          activePageId: "page-1",
          shapes: [],
        },
      })
    );
    expect(engGuest.deferredSnapshotCount).toBe(1);
    engGuest.rejectMissingCredentials({ receiptIds: ["rcpt_nonexistent_999"] });
    expect(engGuest.deferredSnapshotCount).toBe(0);
    expect(engGuest.currentClearEpoch).toBe(2);
    expect(syncErrors.some((e) => e.reason === "receipt_not_found_on_server")).toBe(true);
  });

  it("P2-03 & Checklist #11 (v0.7.19): third peer C syncing AFTER 20th-page conflict migration verifies createProof via immutable originPageId and recovers BOTH shapes", () => {
    const kpA = generateCollabKeyPair("v0719-p203-a");
    const kpB = generateCollabKeyPair("v0719-p203-b");
    const kpC = generateCollabKeyPair("v0719-p203-c");
    const certKeys: CertifiedPeerKey[] = [
      { peerId: "peer-a", publicKeyHex: kpA.publicKeyHex },
      { peerId: "peer-b", publicKeyHex: kpB.publicKeyHex },
      { peerId: "peer-c", publicKeyHex: kpC.publicKeyHex },
    ];
    const outbox: Array<{ from: string; target?: string; raw: string }> = [];
    const mk = (id: string, kp: ReturnType<typeof generateCollabKeyPair>) =>
      new CollabBoardEngine({
        roomId: "r-p203-3peer",
        targetId: "whiteboard",
        localPeerId: id,
        localDisplayName: id,
        canPeerAnnotate: () => true,
        canPeerClearAll: () => false,
        localKeyPair: kp,
        initialCertifiedKeys: certKeys,
        onBroadcast: (raw, target) => {
          outbox.push({ from: id, target, raw });
          return true;
        },
      });
    const engA = mk("peer-a", kpA);
    const engB = mk("peer-b", kpB);
    const engC = mk("peer-c", kpC);

    const deliverAB = () => {
      while (outbox.length > 0) {
        const m = outbox.shift()!;
        if (m.from === "peer-a" && (!m.target || m.target === "peer-b")) engB.applyRemotePayload("peer-a", m.raw);
        if (m.from === "peer-b" && (!m.target || m.target === "peer-a")) engA.applyRemotePayload("peer-b", m.raw);
      }
    };

    // Build 19 shared pages on A & B
    for (let i = 0; i < 18; i += 1) engA.addPage();
    deliverAB();
    expect(engA.currentPages).toHaveLength(19);
    expect(engB.currentPages).toHaveLength(19);

    // Partition: A and B concurrently create 20th page & draw signed shapes on their own 20th page!
    const pA = engA.addPage()!;
    const sA = engA.addLocalShape({ tool: "rect", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }], pageId: pA.id })!;
    const pB = engB.addPage()!;
    const sB = engB.addLocalShape({ tool: "ellipse", color: "#2563eb", width: 0.008, opacity: 1, points: [{ x: 0.5, y: 0.5 }, { x: 0.8, y: 0.8 }], pageId: pB.id })!;
    outbox.length = 0;

    // A & B reconcile via snapshot sync -> B's shape migrates to winning 20th page preserving `originPageId`!
    for (let pass = 0; pass < 2; pass += 1) {
      engA.requestSnapshotSync();
      engB.requestSnapshotSync();
      deliverAB();
    }
    const winPage = engA.currentPages[19].id;
    expect(engA.getVisibleShapes(winPage).map((s) => s.id).sort()).toEqual([sA.id, sB.id].sort());

    // Now LATE-JOINER THIRD PEER C syncs ONLY from A (receiving B's migrated shape relayed by A)!
    // C MUST verify B's createProof using `originPageId` and accept BOTH shapes!
    outbox.length = 0;
    engC.requestSnapshotSync("peer-a");
    const reqToA = outbox.shift()!;
    engA.applyRemotePayload("peer-c", reqToA.raw);
    for (const msg of outbox.splice(0)) {
      expect(engC.applyRemotePayload("peer-a", msg.raw)).toBe(true);
    }
    expect(engC.currentPages).toHaveLength(20);
    expect(engC.getVisibleShapes(winPage).map((s) => s.id).sort()).toEqual([sA.id, sB.id].sort());
  });

  it("P2-04 (v0.7.19): overflow archive enforces 2,000-shape memory cap, tracks hasUnsavedOverflow, exports JSON, and restores to new page", () => {
    const wireA: string[] = [];
    const wireB: string[] = [];
    const engA = new CollabBoardEngine({
      roomId: "r-p204-ovf",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireA.push(w); return true; },
    });
    const engB = new CollabBoardEngine({
      roomId: "r-p204-ovf",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireB.push(w); return true; },
    });
    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.8, y: 0.8 }, { x: 0.9, y: 0.9 }] });
    }
    wireA.length = 0;
    wireB.length = 0;

    engA.requestSnapshotSync("peer-b");
    engB.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);

    expect(engA.getOverflowShapes().length).toBeLessThanOrEqual(2000);
    expect(engA.getOverflowShapes().length).toBe(2000);
    expect(engA.hasUnsavedOverflow).toBe(true);

    // Export marks overflow saved
    const exported = JSON.parse(engA.exportOverflowJsonString()) as { shapes: unknown[] };
    expect(exported.shapes).toHaveLength(2000);
    engA.markOverflowExported();
    expect(engA.hasUnsavedOverflow).toBe(false);

    // Clearing board frees slots -> restoreOverflowShapesToNewPage restores archived shapes cleanly!
    expect(engA.clearBoard()).toBe(true);
    expect(engA.getVisibleShapes()).toHaveLength(0);
    const restored = engA.restoreOverflowShapesToNewPage();
    expect(restored.ok).toBe(true);
    expect(restored.restoredCount).toBe(2000);
    expect(engA.getOverflowShapes()).toHaveLength(0);
    expect(engA.getAllShapes()).toHaveLength(2000);
  });

  it("P2-05 (v0.7.19): 2,000-shape retention order is 100% invariant across divergent co-host role views (revoked on Peer A, still active on Peer B)", () => {
    const wireA: string[] = [];
    const wireB: string[] = [];
    const engA = new CollabBoardEngine({
      roomId: "r-p205-role",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      // Peer A already saw peer-b demoted (peer-b is NOT manager!)
      canPeerClearAll: (pid) => pid === "peer-a",
      onBroadcast: (w) => { wireA.push(w); return true; },
    });
    const engB = new CollabBoardEngine({
      roomId: "r-p205-role",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      // Peer B has NOT yet seen demotion (peer-b still thinks peer-b IS manager!)
      canPeerClearAll: (pid) => pid === "peer-a" || pid === "peer-b",
      onBroadcast: (w) => { wireB.push(w); return true; },
    });

    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.8, y: 0.8 }, { x: 0.9, y: 0.9 }] });
    }
    wireA.length = 0;
    wireB.length = 0;

    for (let pass = 0; pass < 2; pass += 1) {
      engA.requestSnapshotSync();
      engB.requestSnapshotSync();
      while (wireA.length > 0 || wireB.length > 0) {
        for (const m of wireA.splice(0)) engB.applyRemotePayload("peer-a", m);
        for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);
      }
    }

    // Even though A and B disagree on whether peer-b is currently a manager, BOTH MUST converge to the EXACT SAME 2,000 shapes!
    const idsA = engA.getVisibleShapes().map((s) => s.id).sort();
    const idsB = engB.getVisibleShapes().map((s) => s.id).sort();
    expect(idsA).toHaveLength(2000);
    expect(idsA).toEqual(idsB);
  });
  it("M20-01 (v0.7.21 P1): deferred live page_clear survives intermediate syncCertifiedPeerKeys updates and applies cleanly when receipt arrives later", async () => {
    const kpHost = generateCollabKeyPair("m2001-host");
    const kpCo = generateCollabKeyPair("m2001-co");
    const wireHost: string[] = [];
    const wireCo: string[] = [];

    let issuedReceipt: {
      receiptId: string;
      roomId: string;
      targetId: string;
      actorPeerId: string;
      roleAtOp: "cohost";
      action: "page_clear";
      epoch: number;
      detail: string;
      authzEpoch: number;
    } | null = null;

    const engCo = new CollabBoardEngine({
      roomId: "r-m2001",
      targetId: "whiteboard",
      localPeerId: "co",
      localDisplayName: "CoHost",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host" || pid === "co",
      localKeyPair: kpCo,
      requireReceiptForDirectOps: true,
      authorizeManagerOpAsync: async (op) => {
        issuedReceipt = {
          receiptId: "rcpt_m2001_1",
          roomId: "r-m2001",
          targetId: op.targetId,
          actorPeerId: "co",
          roleAtOp: "cohost",
          action: "page_clear",
          epoch: op.epoch,
          detail: op.detail,
          authzEpoch: 2,
        };
        return issuedReceipt;
      },
      onBroadcast: (w) => { wireCo.push(w); return true; },
    });

    const engHost = new CollabBoardEngine({
      roomId: "r-m2001",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host" || pid === "co",
      localKeyPair: kpHost,
      requireReceiptForDirectOps: true,
      onBroadcast: (w) => { wireHost.push(w); return true; },
    });

    // Host draws 1 shape -> synced to CoHost
    engHost.addLocalShape({ tool: "rect", color: "#ef4444", width: 0.008, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.4, y: 0.4 }] });
    for (const m of wireHost.splice(0)) engCo.applyRemotePayload("host", m);
    expect(engHost.getVisibleShapes()).toHaveLength(1);
    expect(engCo.getVisibleShapes()).toHaveLength(1);

    // CoHost runs server-authorized page clear -> CoHost is now 0 shapes
    const res = await engCo.clearBoardAuthorized("page-1");
    expect(res.ok).toBe(true);
    expect(engCo.getVisibleShapes()).toHaveLength(0);

    // 1. P2P board_clear arrives at Host BEFORE receipt -> deferred (1 shape, 1 deferredLiveOp)
    const clearMsg = wireCo.shift()!;
    expect(engHost.applyRemotePayload("co", clearMsg)).toBe(false);
    expect(engHost.getVisibleShapes()).toHaveLength(1);
    expect(engHost.deferredLiveOpCount).toBe(1);

    // 2. Normal key list update (`syncCertifiedPeerKeys`) arrives FIRST (just like App.tsx!) -> MUST NOT drop deferred op!
    engHost.syncCertifiedPeerKeys([
      { peerId: "host", publicKeyHex: kpHost.publicKeyHex },
      { peerId: "co", publicKeyHex: kpCo.publicKeyHex },
    ]);
    expect(engHost.getVisibleShapes()).toHaveLength(1);
    expect(engHost.deferredLiveOpCount).toBe(1); // Still safely retained!

    // 3. Repeated partial key updates still keep it retained!
    engHost.syncCertifiedPeerKeys([{ peerId: "co", publicKeyHex: kpCo.publicKeyHex }]);
    expect(engHost.deferredLiveOpCount).toBe(1);

    // 4. Receipt arrives -> deferred page_clear replays and clears Host to 0 shapes!
    engHost.syncCertifiedManagerReceipts([issuedReceipt!]);
    expect(engHost.deferredLiveOpCount).toBe(0);
    expect(engHost.getVisibleShapes()).toHaveLength(0);
  });

  it("M20-02 (v0.7.21): concurrent manager page_clear arriving while Manager A awaits server receipt aborts A cleanly instead of committing mismatched epoch/receipt", async () => {
    const wireA: string[] = [];
    const wireB: string[] = [];
    let resolveAuthA!: (r: {
      receiptId: string;
      roomId: string;
      targetId: string;
      actorPeerId: string;
      roleAtOp: "host";
      action: "page_clear";
      epoch: number;
      detail: string;
      authzEpoch: number;
    }) => void;

    const engA = new CollabBoardEngine({
      roomId: "r-m2002",
      targetId: "whiteboard",
      localPeerId: "mgr-a",
      localDisplayName: "MgrA",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      requireReceiptForDirectOps: true,
      authorizeManagerOpAsync: (op) =>
        new Promise((resolve) => {
          resolveAuthA = resolve;
          void op;
        }),
      onBroadcast: (w) => { wireA.push(w); return true; },
    });

    const engB = new CollabBoardEngine({
      roomId: "r-m2002",
      targetId: "whiteboard",
      localPeerId: "mgr-b",
      localDisplayName: "MgrB",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      requireReceiptForDirectOps: true,
      authorizeManagerOpAsync: async (op) => ({
        receiptId: "rcpt_b_1",
        roomId: "r-m2002",
        targetId: op.targetId,
        actorPeerId: "mgr-b",
        roleAtOp: "cohost",
        action: op.action,
        epoch: op.epoch,
        detail: op.detail,
        authzEpoch: 1,
      }),
      onBroadcast: (w) => { wireB.push(w); return true; },
    });

    engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.006, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    for (const m of wireA.splice(0)) engB.applyRemotePayload("mgr-a", m);

    // 1. MgrA initiates page_clear (requesting epoch 1) and waits for slow server auth
    const clearAPromise = engA.clearBoardAuthorized("page-1");

    // 2. Meanwhile MgrB clears page-1 (epoch 1) AND draws a brand-new shape!
    const clearBRes = await engB.clearBoardAuthorized("page-1");
    expect(clearBRes.ok).toBe(true);
    const bClearWire = wireB.shift()!;
    const bParsed = JSON.parse(bClearWire) as { managerReceipt: { receiptId: string; detail: string; epoch: number } };
    engA.syncCertifiedManagerReceipts([
      {
        receiptId: bParsed.managerReceipt.receiptId,
        roomId: "r-m2002",
        targetId: "whiteboard",
        actorPeerId: "mgr-b",
        roleAtOp: "cohost",
        action: "page_clear",
        epoch: 1,
        detail: bParsed.managerReceipt.detail,
        authzEpoch: 1,
      },
    ]);
    expect(engA.applyRemotePayload("mgr-b", bClearWire)).toBe(true);

    engB.addLocalShape({ tool: "rect", color: "#2563eb", width: 0.008, opacity: 1, points: [{ x: 0.5, y: 0.5 }, { x: 0.8, y: 0.8 }] });
    for (const m of wireB.splice(0)) engA.applyRemotePayload("mgr-b", m);
    expect(engA.getVisibleShapes()).toHaveLength(1);
    expect(engB.getVisibleShapes()).toHaveLength(1);

    // 3. Now MgrA's stale epoch-1 receipt arrives -> MgrA MUST abort cleanly (no mismatched epoch-2 commit, both stay at 1 shape!)
    resolveAuthA({
      receiptId: "rcpt_a_stale_1",
      roomId: "r-m2002",
      targetId: "whiteboard",
      actorPeerId: "mgr-a",
      roleAtOp: "host",
      action: "page_clear",
      epoch: 1,
      detail: "page-1:1:mgr-a:stale",
      authzEpoch: 1,
    });
    const clearARes = await clearAPromise;
    expect(clearARes.ok).toBe(false);
    expect(wireA).toHaveLength(0);
    expect(engA.getVisibleShapes()).toHaveLength(1);
    expect(engB.getVisibleShapes()).toHaveLength(1);
  });

  it("M20-03 (v0.7.21): CollabReceiptBackfillTracker backfills seqs 1..44 when snapshot only has latest 256 of 300, AND snapshot multi-missing discovery fetches all 8 old page clears at once", async () => {
    // Part A: Backfill tracker on 300 total receipts where snapshot has only latest 256 (seqs 45..300)
    const all300 = Array.from({ length: 300 }, (_, i) => ({
      seq: i + 1,
      receipt_id: `rcpt_${i + 1}`,
      room_id: "r-long",
      target_id: "whiteboard",
      actor_peer_id: "host",
      role_at_op: "host" as const,
      action: "page_clear" as const,
      board_epoch: 1,
      detail: `p:${i + 1}`,
      authz_epoch: 1,
      issued_at: 1000 + i,
    }));
    const syncedIds = new Set<string>();
    const tracker = new CollabReceiptBackfillTracker();
    const snapWindow = all300.slice(44); // latest 256 (seqs 45..300)
    for (const r of snapWindow) syncedIds.add(r.receipt_id);

    let fetchCalls = 0;
    const bf = await tracker.observeSnapshotAndBackfill({
      snapshotReceipts: snapWindow,
      totalReceipts: 300,
      latestServerSeq: 300,
      onReceiptsBatch: (batch) => {
        for (const r of batch) syncedIds.add(r.receipt_id);
      },
      fetchPage: async (afterSeq, limit) => {
        fetchCalls += 1;
        const slice = all300.filter((r) => r.seq > afterSeq).slice(0, limit);
        const lastSeq = slice.length > 0 ? slice[slice.length - 1].seq : afterSeq;
        return {
          receipts: slice,
          nextAfterSeq: lastSeq,
          hasMore: lastSeq < 300,
        };
      },
      isStillActive: () => true,
      pageLimit: 120,
    });
    expect(fetchCalls).toBeGreaterThanOrEqual(2);
    expect(bf.receiptsFetched).toBe(300);
    expect(syncedIds.size).toBe(300);
    expect(syncedIds.has("rcpt_1")).toBe(true);
    expect(syncedIds.has("rcpt_44")).toBe(true);
    expect(tracker.contiguousSyncedSeq).toBe(300);

    // Part B: 8 old page clears missing simultaneously -> engine requests ALL 8 receiptIds in 1 batch and commits all 8 shapes!
    const kpHost = generateCollabKeyPair("m2003-host");
    const kpLate = generateCollabKeyPair("m2003-late");
    const certKeys: CertifiedPeerKey[] = [
      { peerId: "host", publicKeyHex: kpHost.publicKeyHex },
      { peerId: "late", publicKeyHex: kpLate.publicKeyHex },
    ];
    const receiptsById = new Map<string, {
      receiptId: string;
      roomId: string;
      targetId: string;
      actorPeerId: string;
      roleAtOp: "host";
      action: "page_clear";
      epoch: number;
      detail: string;
      authzEpoch: number;
    }>();
    let rIdx = 0;
    const wireHost: string[] = [];
    const wireLate: string[] = [];

    const engHost = new CollabBoardEngine({
      roomId: "r-m2003-8p",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      localKeyPair: kpHost,
      initialCertifiedKeys: certKeys,
      issueManagerReceipt: (op) => {
        const r = {
          receiptId: `rcpt_old_${++rIdx}`,
          roomId: "r-m2003-8p",
          targetId: "whiteboard",
          actorPeerId: "host",
          roleAtOp: "host" as const,
          action: op.action as "page_clear",
          epoch: op.epoch,
          detail: op.detail,
          authzEpoch: 1,
        };
        receiptsById.set(r.receiptId, r);
        return r;
      },
      onBroadcast: (w) => { wireHost.push(w); return true; },
    });

    const pages: string[] = ["page-1"];
    for (let i = 0; i < 7; i += 1) pages.push(engHost.addPage()!.id);
    for (const pid of pages) {
      engHost.clearBoard(pid);
      engHost.addLocalShape({ tool: "line", color: "#2563eb", width: 0.006, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.3, y: 0.3 }], pageId: pid });
    }
    expect(receiptsById.size).toBe(8);
    wireHost.length = 0;

    const requestedBatches: string[][] = [];
    const engLate = new CollabBoardEngine({
      roomId: "r-m2003-8p",
      targetId: "whiteboard",
      localPeerId: "late",
      localDisplayName: "LateJoiner",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      localKeyPair: kpLate,
      initialCertifiedKeys: certKeys,
      requireReceiptForDirectOps: true,
      onMissingCredentialsNeeded: ({ receiptIds }) => {
        if (receiptIds.length > 0) {
          requestedBatches.push(receiptIds);
        }
      },
      onBroadcast: (w) => { wireLate.push(w); return true; },
    });

    engLate.requestSnapshotSync("host");
    engHost.applyRemotePayload("late", wireLate.shift()!);
    for (const m of wireHost.splice(0)) engLate.applyRemotePayload("host", m);

    // ALL 8 missing receipts discovered in ONE single batch!
    expect(requestedBatches).toHaveLength(1);
    expect(requestedBatches[0]).toHaveLength(8);
    expect(engLate.deferredSnapshotCount).toBe(1);

    // Fulfill those 8 receipts -> LateJoiner syncs ALL 8 shapes cleanly!
    engLate.syncCertifiedManagerReceipts(requestedBatches[0].map((id) => receiptsById.get(id)!));
    expect(engLate.deferredSnapshotCount).toBe(0);
    expect(engLate.isSynced).toBe(true);
    expect(engLate.getAllShapes()).toHaveLength(8);
  });

  it("M20-04 (v0.7.21): restoring 300 overflow shapes delivers ALL 300 shapes to remote peer via shape_add_batch without hitting 120 ops/s limit and clears pendingRestoreBatchCount on ACK", () => {
    const kpA = generateCollabKeyPair("m2004-a");
    const kpB = generateCollabKeyPair("m2004-b");
    const certKeys: CertifiedPeerKey[] = [
      { peerId: "peer-a", publicKeyHex: kpA.publicKeyHex },
      { peerId: "peer-b", publicKeyHex: kpB.publicKeyHex },
    ];
    const wireA: string[] = [];
    const wireB: string[] = [];
    const fixedNow = 50_000; // Same 1-second rate-limit window!

    const engA = new CollabBoardEngine({
      roomId: "r-m2004",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      localKeyPair: kpA,
      initialCertifiedKeys: certKeys,
      onBroadcast: (w) => { wireA.push(w); return true; },
      now: () => fixedNow,
    });
    const engB = new CollabBoardEngine({
      roomId: "r-m2004",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      localKeyPair: kpB,
      initialCertifiedKeys: certKeys,
      onBroadcast: (w) => { wireB.push(w); return true; },
      now: () => fixedNow,
    });

    // Build 2,000 shapes on A and 300 shapes on B -> sync -> 300 overflow shapes on A!
    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 300; i += 1) {
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireA.length = 0;
    wireB.length = 0;
    engA.requestSnapshotSync("peer-b");
    engB.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);
    expect(engA.getTotalOverflowCount()).toBe(300);

    // Exchange capability hellos so A & B advertise v0.7.23 shape_add_batch_v1
    engB.sendCapabilitiesHello("peer-a");
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);
    // Clear both boards to free slots
    engA.clearBoard();
    for (const m of wireA.splice(0)) engB.applyRemotePayload("peer-a", m);
    expect(engA.getAllShapes()).toHaveLength(0);
    expect(engB.getAllShapes()).toHaveLength(0);
    wireA.length = 0;
    wireB.length = 0;

    // Restore 300 shapes in a single instant (same fixedNow timestamp!) -> MUST send far fewer than 120 messages!
    const restored = engA.restoreOverflowShapesToNewPage();
    expect(restored.ok).toBe(true);
    expect(restored.restoredCount).toBe(300);
    expect(wireA.length).toBeLessThan(30); // ~13 messages (1 page_add + 12 shape_add_batch)!
    expect(engA.pendingRestoreBatchCount).toBe(1);
    expect(engA.hasUnsavedOverflow).toBe(true); // Still true until peer ACKs!

    // Deliver all messages to Peer B within the SAME millisecond -> Peer B receives ALL 300/300 shapes!
    for (const m of wireA.splice(0)) {
      expect(engB.applyRemotePayload("peer-a", m, fixedNow)).toBe(true);
    }
    expect(engB.getAllShapes()).toHaveLength(300);
    expect(engA.getAllShapes()).toHaveLength(300);

    // Peer B's shape_batch_ack(complete=true) arrives at Peer A -> clears pendingRestoreBatchCount & hasUnsavedOverflow!
    expect(wireB.length).toBeGreaterThanOrEqual(1);
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m, fixedNow);
    expect(engA.pendingRestoreBatchCount).toBe(0);
    expect(engA.hasUnsavedOverflow).toBe(false);
  });

  it("M20-05 (v0.7.21): 3 partitioned peers each drawing 2,000 shapes (6,000 total) preserve 100% of shapes across board + bounded hot cache + spilled storage (0 silent deletions)", () => {
    const spillStore = new Map<string, string>();
    const storageAdapter = {
      writeSegment: (k: string, v: string) => { spillStore.set(k, v); },
      readSegment: (k: string) => spillStore.get(k) ?? null,
      deleteSegment: (k: string) => { spillStore.delete(k); },
    };
    const wireA: string[] = [];
    const wireB: string[] = [];
    const wireC: string[] = [];
    const mk = (id: string, q: string[], withStorage = false) =>
      new CollabBoardEngine({
        roomId: "r-m2005",
        targetId: "whiteboard",
        localPeerId: id,
        localDisplayName: id,
        canPeerAnnotate: () => true,
        canPeerClearAll: () => false,
        ...(withStorage ? { overflowStorage: storageAdapter } : {}),
        onBroadcast: (w) => { q.push(w); return true; },
      });

    const engA = mk("peer-a", wireA, true);
    const engB = mk("peer-b", wireB);
    const engC = mk("peer-c", wireC);

    const origAIds = new Set<string>();
    for (let i = 0; i < 2000; i += 1) {
      origAIds.add(engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] })!.id);
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.5 }] });
      engC.addLocalShape({ tool: "line", color: "#16a34a", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireA.length = 0;
    wireB.length = 0;
    wireC.length = 0;

    // A syncs with B -> 2,000 active + 2,000 hot overflow
    engA.requestSnapshotSync("peer-b");
    engB.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);
    expect(engA.hotOverflowCacheCount).toBe(2000);
    expect(engA.spilledOverflowCount).toBe(0);

    // A then syncs with C -> clear step 1's completion ACK from wireA before requesting snapshot from C!
    wireA.length = 0;
    engA.requestSnapshotSync("peer-c");
    engC.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireC.splice(0)) engA.applyRemotePayload("peer-c", m);

    expect(engA.hotOverflowCacheCount).toBeLessThanOrEqual(2000);
    expect(engA.spilledOverflowCount).toBe(2000);
    expect(spillStore.size).toBeGreaterThanOrEqual(1);
    expect(engA.getTotalOverflowCount()).toBe(4000);

    // Verify ALL 2,000 of A's original shapes exist in A's active board U overflow vault (ZERO lost!)
    const preservedOnA = new Set<string>([
      ...engA.getAllShapes().map((s) => s.id),
      ...engA.getOverflowShapes().map((s) => s.id),
    ]);
    expect(preservedOnA.size).toBe(6000);
    for (const id of origAIds) {
      expect(preservedOnA.has(id)).toBe(true);
    }
  });

  it("M20-07 (v0.7.21): ScreenShareRegistrationController recovers automatically from initial transient network failure and notifies on persistent failure", async () => {
    const ctrl = new ScreenShareRegistrationController();
    let registerAttempts = 0;
    let endCalls = 0;
    const failures: string[] = [];

    // 1. First attempt fails with network error, second attempt succeeds -> status becomes "registered"!
    const ok1 = await ctrl.syncTarget({
      nextTargetId: "screen:stream-presenter-1",
      registerFn: async () => {
        registerAttempts += 1;
        if (registerAttempts === 1) throw new Error("Transient 503");
      },
      endFn: async () => { endCalls += 1; },
      onFailed: (tid) => failures.push(tid),
      retryDelaysMs: [0, 0, 0],
    });
    expect(ok1).toBe(true);
    expect(registerAttempts).toBe(2);
    expect(ctrl.registrationStatus).toBe("registered");
    expect(failures).toEqual([]);

    // 2. Stopping share calls endFn cleanly
    const okEnd = await ctrl.syncTarget({
      nextTargetId: null,
      registerFn: async () => {},
      endFn: async () => { endCalls += 1; },
      retryDelaysMs: [0],
    });
    expect(okEnd).toBe(true);
    expect(endCalls).toBe(1);
    expect(ctrl.registrationStatus).toBe("idle");

    // 3. Persistent failure across all 3 retries transitions to "failed" & fires onFailed, AND subsequent syncTarget with same target retries cleanly!
    let failCount = 0;
    const okFail = await ctrl.syncTarget({
      nextTargetId: "screen:stream-presenter-2",
      registerFn: async () => {
        failCount += 1;
        throw new Error("Offline");
      },
      endFn: async () => {},
      onFailed: (tid) => failures.push(tid),
      retryDelaysMs: [0, 0, 0],
    });
    expect(okFail).toBe(false);
    expect(failCount).toBe(3);
    expect(ctrl.registrationStatus).toBe("failed");
    expect(failures).toEqual(["screen:stream-presenter-2"]);

    // Same target retried later once network recovers -> succeeds!
    const okRecover = await ctrl.syncTarget({
      nextTargetId: "screen:stream-presenter-2",
      registerFn: async () => { failCount += 1; },
      endFn: async () => {},
      retryDelaysMs: [0],
    });
    expect(okRecover).toBe(true);
    expect(failCount).toBe(4);
    expect(ctrl.registrationStatus).toBe("registered");
  });
  it("M22-01 (v0.7.23): QuotaExceededError in storage adapter retains inline backup so ALL 4,000 overflow shapes export intact, and unreadable external segment returns complete=false", () => {
    let writeFailCount = 0;
    const quotaFailingAdapter = {
      writeSegment: () => {
        writeFailCount += 1;
        return false; // Mirrors App.tsx catching QuotaExceededError!
      },
      readSegment: () => null,
      deleteSegment: () => {},
    };
    const wireA: string[] = [];
    const wireB: string[] = [];
    const wireC: string[] = [];
    const mk = (id: string, q: string[], withStorage = false) =>
      new CollabBoardEngine({
        roomId: "r-m2201",
        targetId: "whiteboard",
        localPeerId: id,
        localDisplayName: id,
        canPeerAnnotate: () => true,
        canPeerClearAll: () => false,
        ...(withStorage ? { overflowStorage: quotaFailingAdapter } : {}),
        onBroadcast: (w) => { q.push(w); return true; },
      });

    const engA = mk("peer-a", wireA, true);
    const engB = mk("peer-b", wireB);
    const engC = mk("peer-c", wireC);
    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.5 }] });
      engC.addLocalShape({ tool: "line", color: "#16a34a", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireA.length = 0;
    wireB.length = 0;
    wireC.length = 0;

    engA.requestSnapshotSync("peer-b");
    engB.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);
    wireA.length = 0;
    engA.requestSnapshotSync("peer-c");
    engC.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireC.splice(0)) engA.applyRemotePayload("peer-c", m);

    expect(writeFailCount).toBeGreaterThanOrEqual(1);
    const pkg = engA.exportOverflowPackage();
    expect(pkg.complete).toBe(true);
    expect(pkg.missingCount).toBe(0);
    expect(pkg.shapeCount).toBe(4000);
    expect(engA.getTotalOverflowCount()).toBe(4000);
    const parsed = JSON.parse(pkg.json) as { shapes: unknown[] };
    expect(parsed.shapes).toHaveLength(4000);

    // Part 2: If an external store succeeds on write, then later gets externally wiped -> exportOverflowPackage reports complete=false & missingCount=2000!
    const volatileStore = new Map<string, string>();
    const engD = new CollabBoardEngine({
      roomId: "r-m2201",
      targetId: "whiteboard",
      localPeerId: "peer-d",
      localDisplayName: "D",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false,
      overflowStorage: {
        writeSegment: (k, v) => { volatileStore.set(k, v); return true; },
        readSegment: (k) => volatileStore.get(k) ?? null,
        deleteSegment: (k) => { volatileStore.delete(k); },
      },
      onBroadcast: (w) => { wireA.push(w); return true; },
    });
    for (let i = 0; i < 2000; i += 1) {
      engD.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    wireA.length = 0;
    engD.requestSnapshotSync("peer-b");
    engB.applyRemotePayload("peer-d", wireA.shift()!);
    for (const m of wireB.splice(0)) engD.applyRemotePayload("peer-b", m);
    wireA.length = 0;
    engD.requestSnapshotSync("peer-c");
    engC.applyRemotePayload("peer-d", wireA.shift()!);
    for (const m of wireC.splice(0)) engD.applyRemotePayload("peer-c", m);
    expect(volatileStore.size).toBeGreaterThanOrEqual(1);

    // Simulate browser externally wiping sessionStorage before user clicks Save
    volatileStore.clear();
    const brokenPkg = engD.exportOverflowPackage();
    expect(brokenPkg.complete).toBe(false);
    expect(brokenPkg.missingCount).toBe(2000);
  });

  it("M22-02 (v0.7.23): receiver at 1,990 shapes receiving 300 restored shapes archives ALL 290 excess/displaced shapes (0 lost) and rejects clean completion ACK", () => {
    const wireA: string[] = [];
    const wireB: string[] = [];
    const errorsA: Array<{ peerId: string; reason: string }> = [];

    const engA = new CollabBoardEngine({
      roomId: "r-m2202",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireA.push(w); return true; },
      onSyncError: (peerId, reason) => errorsA.push({ peerId, reason }),
    });
    const engB = new CollabBoardEngine({
      roomId: "r-m2202",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireB.push(w); return true; },
    });

    // Build 300 overflow shapes on A, then clear A so A is at 0 active + 300 archive
    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 300; i += 1) {
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireA.length = 0;
    wireB.length = 0;
    engA.requestSnapshotSync("peer-b");
    engB.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);
    engA.clearBoard();
    for (const m of wireA.splice(0)) engB.applyRemotePayload("peer-a", m);
    engB.sendCapabilitiesHello("peer-a");
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);

    // Now B concurrently draws 1,990 shapes locally (not yet delivered to A!)
    const bOrigIds = new Set<string>();
    for (let i = 0; i < 1990; i += 1) {
      bOrigIds.add(engB.addLocalShape({ tool: "line", color: "#16a34a", width: 0.004, opacity: 1, points: [{ x: 0.3, y: 0.3 }, { x: 0.4, y: 0.4 }] })!.id);
    }
    wireA.length = 0;
    wireB.length = 0;

    // A restores 300 shapes -> deliver all restore messages to B
    const res = engA.restoreOverflowShapesToNewPage();
    expect(res.ok).toBe(true);
    expect(res.restoredCount).toBe(300);
    const aRestoredIds = new Set(engA.getAllShapes().map((s) => s.id));
    expect(aRestoredIds.size).toBe(300);

    for (const m of wireA.splice(0)) engB.applyRemotePayload("peer-a", m);

    // B MUST hold 2,000 active + 290 archived = ALL 2,290 shapes intact (0 lost!)
    expect(engB.getAllShapes()).toHaveLength(2000);
    expect(engB.getTotalOverflowCount()).toBe(290);
    expect(engB.hasUnsavedOverflow).toBe(true);
    const allPreservedOnB = new Set<string>([
      ...engB.getAllShapes().map((s) => s.id),
      ...engB.getOverflowShapes().map((s) => s.id),
    ]);
    expect(allPreservedOnB.size).toBe(2290);
    for (const id of bOrigIds) expect(allPreservedOnB.has(id)).toBe(true);
    for (const id of aRestoredIds) expect(allPreservedOnB.has(id)).toBe(true);

    // B's ACK MUST NOT be clean `complete: true`; it must report `rejected: true, reason: "receiver_shape_limit_overflow"`!
    const ackObj = JSON.parse(wireB[0]) as { kind: string; complete: boolean; rejected?: boolean; reason?: string };
    expect(ackObj.kind).toBe("shape_batch_ack");
    expect(ackObj.complete).toBe(false);
    expect(ackObj.rejected).toBe(true);
    expect(ackObj.reason).toBe("receiver_shape_limit_overflow");

    // When A receives B's rejection ACK -> A keeps recovery protection (`hasUnsavedOverflow === true`) & reports error!
    engA.applyRemotePayload("peer-b", wireB.shift()!);
    expect(engA.hasUnsavedOverflow).toBe(true);
    expect(errorsA.some((e) => e.reason === "receiver_shape_limit_overflow")).toBe(true);
  });

  it("M22-03 (v0.7.23): 3-peer restore retains batch after Peer B ACKs so Peer C recovers missing batch #5, and 60s full-delivery failure keeps recovery data & fires onSyncError", () => {
    const outbox: Array<{ from: string; target?: string; raw: string }> = [];
    const errorsA: Array<{ peerId: string; reason: string }> = [];
    let simNow = 10_000;

    const mk = (id: string, isA = false) =>
      new CollabBoardEngine({
        roomId: "r-m2203",
        targetId: "whiteboard",
        localPeerId: id,
        localDisplayName: id,
        canPeerAnnotate: () => true,
        canPeerClearAll: () => true,
        onBroadcast: (raw, target) => {
          outbox.push({ from: id, target, raw });
          return true;
        },
        ...(isA ? { onSyncError: (peerId, reason) => errorsA.push({ peerId, reason }) } : {}),
        now: () => simNow,
      });

    const engA = mk("peer-a", true);
    const engB = mk("peer-b");
    const engC = mk("peer-c");
    const peers = { "peer-a": engA, "peer-b": engB, "peer-c": engC } as const;

    // Exchange hellos across all 3 peers
    for (const id of ["peer-a", "peer-b", "peer-c"] as const) peers[id].sendCapabilitiesHello();
    while (outbox.length > 0) {
      const m = outbox.shift()!;
      for (const pid of ["peer-a", "peer-b", "peer-c"] as const) {
        if (pid === m.from) continue;
        if (m.target && m.target !== pid) continue;
        peers[pid].applyRemotePayload(m.from, m.raw);
      }
    }

    // Populate 300 overflow shapes on A
    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 300; i += 1) {
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    outbox.length = 0;
    engA.requestSnapshotSync("peer-b");
    while (outbox.length > 0) {
      const m = outbox.shift()!;
      if (m.from === "peer-a") engB.applyRemotePayload("peer-a", m.raw);
      else if (m.from === "peer-b") engA.applyRemotePayload("peer-b", m.raw);
    }
    engA.clearBoard();
    for (const m of outbox.splice(0)) {
      engB.applyRemotePayload("peer-a", m.raw);
      engC.applyRemotePayload("peer-a", m.raw);
    }

    // Restore 300 shapes: deliver ALL batches to B, omit ONLY batchIndex === 5 for C!
    const res = engA.restoreOverflowShapesToNewPage();
    expect(res.restoredCount).toBe(300);
    for (const m of outbox.splice(0)) {
      const parsed = JSON.parse(m.raw) as { kind: string; batchIndex?: number };
      engB.applyRemotePayload("peer-a", m.raw);
      if (!(parsed.kind === "shape_add_batch" && parsed.batchIndex === 5)) {
        engC.applyRemotePayload("peer-a", m.raw);
      }
    }
    expect(engB.getAllShapes()).toHaveLength(300);
    expect(engC.getAllShapes()).toHaveLength(275);

    // Deliver B's completion ACK to A -> A MUST keep batch alive because C has NOT ACKed yet!
    for (const m of outbox.splice(0)) {
      if (m.from === "peer-b") engA.applyRemotePayload("peer-b", m.raw);
    }
    expect(engA.pendingRestoreBatchCount).toBe(1);
    expect(engA.hasUnsavedOverflow).toBe(true);

    // Now C requests missing batch #5 -> A resends ONLY batch #5 -> C reaches 300/300 & ACKs -> A clears batch!
    expect(engC.requestMissingSnapshotChunks()).toBe(1);
    while (outbox.length > 0) {
      const m = outbox.shift()!;
      for (const pid of ["peer-a", "peer-b", "peer-c"] as const) {
        if (pid === m.from) continue;
        if (m.target && m.target !== pid) continue;
        peers[pid].applyRemotePayload(m.from, m.raw);
      }
    }
    expect(engC.getAllShapes()).toHaveLength(300);
    expect(engA.pendingRestoreBatchCount).toBe(0);
    expect(engA.hasUnsavedOverflow).toBe(false);

    // Part 2: All-delivery failure + 60s expiry -> transitions to failed, keeps recovery shapes & fires onSyncError!
    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 300; i += 1) {
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    outbox.length = 0;
    engA.requestSnapshotSync("peer-b");
    while (outbox.length > 0) {
      const m = outbox.shift()!;
      if (m.from === "peer-a") engB.applyRemotePayload("peer-a", m.raw);
      else if (m.from === "peer-b") engA.applyRemotePayload("peer-b", m.raw);
    }
    engA.clearBoard();
    outbox.length = 0;
    engA.restoreOverflowShapesToNewPage();
    outbox.length = 0; // Drop ALL initial sends!

    // Advance 3 retries + 60+ seconds
    for (let r = 0; r < 4; r += 1) {
      simNow += 4000;
      engA.processPendingSyncRecoveries(simNow);
      outbox.length = 0;
    }
    simNow += 70_000;
    engA.pruneExpiredTransfers(simNow);

    expect(engA.pendingRestoreBatchCount).toBe(0);
    expect(engA.failedRestoreBatchCount).toBe(1);
    expect(engA.hasUnsavedOverflow).toBe(true);
    expect(errorsA.length).toBeGreaterThanOrEqual(1);
    const expPkg = engA.exportOverflowPackage();
    expect(expPkg.complete).toBe(true);
    expect(expPkg.shapeCount).toBe(300);
  });

  it("M22-04 (v0.7.23): partial restore (100 of 300) still unacknowledged exports ALL 300 shapes (200 remaining + 100 unacked) in exportOverflowJsonString", () => {
    const wireA: string[] = [];
    const wireB: string[] = [];
    const engA = new CollabBoardEngine({
      roomId: "r-m2204",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireA.push(w); return true; },
    });
    const engB = new CollabBoardEngine({
      roomId: "r-m2204",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireB.push(w); return true; },
    });

    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 300; i += 1) {
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireA.length = 0;
    wireB.length = 0;
    engA.requestSnapshotSync("peer-b");
    engB.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);
    expect(engA.getTotalOverflowCount()).toBe(300);

    // Clear board, then draw 1,900 shapes so only 100 free slots remain
    engA.clearBoard();
    for (let i = 0; i < 1900; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#16a34a", width: 0.004, opacity: 1, points: [{ x: 0.2, y: 0.2 }, { x: 0.3, y: 0.3 }] });
    }
    wireA.length = 0;

    // Restore 100 shapes (200 remain in archive, 100 are unacked in outboundRestoreBatches!)
    const res = engA.restoreOverflowShapesToNewPage();
    expect(res.ok).toBe(true);
    expect(res.restoredCount).toBe(100);
    expect(engA.getTotalOverflowCount()).toBe(200);
    expect(engA.pendingRestoreBatchCount).toBe(1);

    // Recovery JSON MUST include ALL 300 shapes (200 remaining + 100 unacked)!
    const pkg = engA.exportOverflowPackage();
    expect(pkg.complete).toBe(true);
    expect(pkg.shapeCount).toBe(300);
    const parsed = JSON.parse(engA.exportOverflowJsonString()) as { shapes: unknown[] };
    expect(parsed.shapes).toHaveLength(300);
  });

  it("M22-06 (v0.7.23): appendDetachedOverflowArchive retains ALL 12 unsaved screen-share archives without ever dropping share #1", () => {
    let list: Array<{ id: string; targetId: string; count: number; json: string; createdAtMs: number }> = [];
    for (let i = 1; i <= 12; i += 1) {
      list = appendDetachedOverflowArchive(list, {
        id: `det_${i}`,
        targetId: `screen:share-${i}`,
        count: 100 + i,
        json: JSON.stringify({ share: i }),
        createdAtMs: 1000 + i,
      });
    }
    expect(list).toHaveLength(12);
    expect(list[0].targetId).toBe("screen:share-1");
    expect(list[11].targetId).toBe("screen:share-12");
    expect(JSON.parse(resolveDetachedOverflowJson(list[0]))).toEqual({ share: 1 });
  });

  it("M22-07 (v0.7.23): mixed-version capability negotiation detects capVersion=2 peer and falls back to compatible chunked snapshot for manager restore", () => {
    const wireNew: string[] = [];
    const wireOld: string[] = [];
    const warnings: Array<{ peerId: string; reason: string }> = [];

    const engNew = new CollabBoardEngine({
      roomId: "r-m2207",
      targetId: "whiteboard",
      localPeerId: "new-host",
      localDisplayName: "NewHost",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "new-host",
      onBroadcast: (w) => { wireNew.push(w); return true; },
      onCompatibilityWarning: (peerId, reason) => warnings.push({ peerId, reason }),
    });
    const engOld = new CollabBoardEngine({
      roomId: "r-m2207",
      targetId: "whiteboard",
      localPeerId: "old-peer",
      localDisplayName: "OldPeer",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "new-host",
      onBroadcast: (w) => { wireOld.push(w); return true; },
    });

    // Simulate legacy v0.7.20 peer advertising capVersion=2 WITHOUT shape_add_batch_v1!
    engNew.applyRemotePayload(
      "old-peer",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m2207",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: "old-hello-1",
        seq: 1,
        kind: "collab_hello",
        capVersion: 2,
        encodings: ["json", "compact_v1"],
      })
    );

    // Populate 300 overflow shapes on new-host, then clear both
    for (let i = 0; i < 2000; i += 1) {
      engNew.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 300; i += 1) {
      engOld.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireNew.length = 0;
    wireOld.length = 0;
    engNew.requestSnapshotSync("old-peer");
    engOld.applyRemotePayload("new-host", wireNew.shift()!);
    for (const m of wireOld.splice(0)) engNew.applyRemotePayload("old-peer", m);
    engNew.clearBoard();
    for (const m of wireNew.splice(0)) engOld.applyRemotePayload("new-host", m);
    wireNew.length = 0;
    wireOld.length = 0;

    // Restore 300 shapes -> new-host MUST NOT send shape_add_batch to old-peer; sends compatible snapshot_chunk fallback!
    const res = engNew.restoreOverflowShapesToNewPage();
    expect(res.ok).toBe(true);
    expect(res.restoredCount).toBe(300);
    expect(warnings.some((w) => w.peerId === "old-peer" && w.reason === "legacy_peer_shape_batch_fallback_snapshot")).toBe(true);

    const sentKinds = wireNew.map((raw) => (JSON.parse(raw) as { kind: string }).kind);
    expect(sentKinds).not.toContain("shape_add_batch");
    expect(sentKinds.some((k) => k === "snapshot_chunk" || k === "snapshot_state")).toBe(true);

    // Deliver compatible fallback to old-peer -> old-peer receives ALL 300/300 shapes and sends snapshot_ack!
    for (const m of wireNew.splice(0)) engOld.applyRemotePayload("new-host", m);
    expect(engOld.getAllShapes()).toHaveLength(300);
    for (const m of wireOld.splice(0)) engNew.applyRemotePayload("old-peer", m);
    expect(engNew.pendingRestoreBatchCount).toBe(0);
  });

  it("Section 6.1 (v0.7.23): CollabReceiptBackfillTracker never jumps contiguousSeq past confirmed page end when newer receipts arrive concurrently", async () => {
    const all800 = Array.from({ length: 800 }, (_, i) => ({
      seq: i + 1,
      receipt_id: `rcpt_c_${i + 1}`,
      room_id: "r-conc",
      target_id: "whiteboard",
      actor_peer_id: "host",
      role_at_op: "host" as const,
      action: "page_clear" as const,
      board_epoch: 1,
      detail: `p:${i + 1}`,
      authz_epoch: 1,
      issued_at: 1000 + i,
    }));

    const seen = new Set<string>();
    const tracker = new CollabReceiptBackfillTracker();
    let releaseFirstTail!: () => void;
    let firstTailStarted = false;

    // Initial snapshot has total=300 (latest 256: seq 45..300)
    const p1 = tracker.observeSnapshotAndBackfill({
      snapshotReceipts: all800.slice(44, 300),
      totalReceipts: 300,
      latestServerSeq: 300,
      onReceiptsBatch: (b) => { for (const r of b) seen.add(r.receipt_id); },
      fetchPage: async (afterSeq, limit) => {
        if (afterSeq === 250 && !firstTailStarted) {
          firstTailStarted = true;
          await new Promise<void>((resolve) => { releaseFirstTail = resolve; });
          // Delayed response reflects older server state ending at seq 300 with hasMore=false!
          const slice = all800.slice(250, 300);
          return { receipts: slice, nextAfterSeq: 300, hasMore: false };
        }
        const slice = all800.filter((r) => r.seq > afterSeq).slice(0, limit);
        const last = slice.length > 0 ? slice[slice.length - 1].seq : afterSeq;
        return { receipts: slice, nextAfterSeq: last, hasMore: last < 800 };
      },
      isStillActive: () => true,
      pageLimit: 250,
    });

    // Wait until page 2 (afterSeq=250) is paused in flight, then deliver newer snapshot at seq=800!
    await new Promise((r) => setTimeout(r, 15));
    const snap800 = all800.slice(544, 800);
    for (const r of snap800) seen.add(r.receipt_id);
    const p2 = tracker.observeSnapshotAndBackfill({
      snapshotReceipts: snap800,
      totalReceipts: 800,
      latestServerSeq: 800,
      onReceiptsBatch: (b) => { for (const r of b) seen.add(r.receipt_id); },
      fetchPage: async () => null,
      isStillActive: () => true,
      pageLimit: 250,
    });

    releaseFirstTail();
    await Promise.all([p1, p2]);

    // Tracker MUST have fetched seqs 301..544 cleanly (all 800 receipts known, 0 gaps!)
    expect(tracker.contiguousSyncedSeq).toBe(800);
    expect(seen.size).toBe(800);
    expect(seen.has("rcpt_c_301")).toBe(true);
    expect(seen.has("rcpt_c_544")).toBe(true);
  });
  it("M24-01 (v0.7.25): failed-only restore batch keeps Save Archived JSON button visible in real CollaborationOverlay even when archivedCount is 0 and board was cleared", () => {
    const wireA: string[] = [];
    const wireB: string[] = [];
    let simNow = 10_000;
    const engA = new CollabBoardEngine({
      roomId: "r-m2401",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireA.push(w); return true; },
      now: () => simNow,
    });
    const engB = new CollabBoardEngine({
      roomId: "r-m2401",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => true,
      onBroadcast: (w) => { wireB.push(w); return true; },
      now: () => simNow,
    });

    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 300; i += 1) {
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireA.length = 0;
    wireB.length = 0;
    engA.requestSnapshotSync("peer-b");
    engB.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);
    engA.clearBoard();
    wireA.length = 0;

    engA.restoreOverflowShapesToNewPage();
    wireA.length = 0;
    simNow += 70_000;
    engA.pruneExpiredTransfers(simNow);
    engA.clearBoard();

    const status = engA.getOverflowRecoveryStatus();
    expect(status.archivedCount).toBe(0);
    expect(status.failedRestoreCount).toBe(300);
    expect(status.recoverableCount).toBe(300);
    expect(status.canRestore).toBe(false);
    expect(status.hasPendingOrFailed).toBe(true);
    expect(engA.exportOverflowPackage().shapeCount).toBe(300);

    const html = renderToStaticMarkup(
      React.createElement(CollaborationOverlay, {
        mode: "whiteboard",
        engine: engA,
        revision: 1,
        canAnnotate: true,
        canClearAll: true,
        interactive: true,
        t: (key, params) => translate("ja", key, params),
      })
    );
    expect(html).toContain('data-testid="collab-overflow-bar"');
    expect(html).toContain('data-testid="collab-export-overflow-btn"');
    expect(html).toContain('data-testid="collab-restore-overflow-btn"');
    expect(html).toMatch(/data-testid="collab-restore-overflow-btn"[^>]*disabled/);
  });

  it("M24-02 (v0.7.25): non-manager >100 restore to legacy peer returns syncStatus='failed' + legacyUpgradeRequired=true so UI never overwrites failure notice with success", () => {
    const wireGuest: string[] = [];
    const wireHost: string[] = [];
    const notices: string[] = [];

    const engGuest = new CollabBoardEngine({
      roomId: "r-m2402",
      targetId: "whiteboard",
      localPeerId: "guest",
      localDisplayName: "Guest",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (w) => { wireGuest.push(w); return true; },
      onCompatibilityWarning: () => notices.push("collabLegacyUpgradeRequired"),
      onSyncError: () => notices.push("collabSyncFailedNotice"),
    });
    const engHost = new CollabBoardEngine({
      roomId: "r-m2402",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (w) => { wireHost.push(w); return true; },
    });

    engGuest.applyRemotePayload(
      "old-peer",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m2402",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: "old-cap-2",
        seq: 1,
        kind: "collab_hello",
        capVersion: 2,
        encodings: ["json", "compact_v1"],
      })
    );

    for (let i = 0; i < 2000; i += 1) {
      engGuest.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 300; i += 1) {
      engHost.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireGuest.length = 0;
    wireHost.length = 0;
    engGuest.requestSnapshotSync("host");
    engHost.applyRemotePayload("guest", wireGuest.shift()!);
    for (const m of wireHost.splice(0)) engGuest.applyRemotePayload("host", m);
    engHost.clearBoard();
    for (const m of wireHost.splice(0)) engGuest.applyRemotePayload("host", m);
    // Disconnect setup helper `host` so ONLY the legacy `old-peer` remains connected for this restore!
    engGuest.handlePeerDisconnected("host");
    wireGuest.length = 0;

    const res = engGuest.restoreOverflowShapesToNewPage();
    expect(res.ok).toBe(true);
    expect(res.restoredCount).toBe(300);
    expect(res.syncStatus).toBe("failed");
    expect(res.legacyUpgradeRequired).toBe(true);
    expect(res.failedPeers).toEqual([{ peerId: "old-peer", reason: "legacy_peer_upgrade_required_for_bulk_restore" }]);
    expect(engGuest.failedRestoreBatchCount).toBe(1);

    if (res.syncStatus === "failed" || res.syncStatus === "partial_failed") {
      notices.push(res.legacyUpgradeRequired ? "collabRestoredLocalLegacyUpgradeRequired" : "collabRestoredLocalSyncFailed");
    } else {
      notices.push("collabRestoredOverflow");
    }
    expect(notices[notices.length - 1]).toBe("collabRestoredLocalLegacyUpgradeRequired");
    expect(notices).not.toContain("collabRestoredOverflow");

    expect(translate("ja", "collabLegacyUpgradeRequired")).not.toContain("v0.7.12");
    expect(translate("en", "collabLegacyUpgradeRequired")).not.toContain("v0.7.12");
  });

  it("S24-C1 (v0.7.25): unrelated snapshot_ack from the same legacy peer does NOT prematurely complete an active legacy restore fallback batch", () => {
    const wireNew: string[] = [];
    const wireOld: string[] = [];
    const engNew = new CollabBoardEngine({
      roomId: "r-s24c1",
      targetId: "whiteboard",
      localPeerId: "new-host",
      localDisplayName: "NewHost",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "new-host",
      onBroadcast: (w) => { wireNew.push(w); return true; },
    });
    const engOld = new CollabBoardEngine({
      roomId: "r-s24c1",
      targetId: "whiteboard",
      localPeerId: "old-peer",
      localDisplayName: "OldPeer",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "new-host",
      onBroadcast: (w) => { wireOld.push(w); return true; },
    });

    engNew.applyRemotePayload(
      "old-peer",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-s24c1",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: "old-hello",
        seq: 1,
        kind: "collab_hello",
        capVersion: 2,
        encodings: ["json", "compact_v1"],
      })
    );

    for (let i = 0; i < 2000; i += 1) {
      engNew.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 300; i += 1) {
      engOld.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireNew.length = 0;
    wireOld.length = 0;
    engNew.requestSnapshotSync("old-peer");
    engOld.applyRemotePayload("new-host", wireNew.shift()!);
    for (const m of wireOld.splice(0)) engNew.applyRemotePayload("old-peer", m);

    wireNew.length = 0;
    wireOld.length = 0;
    engOld.requestSnapshotSync("new-host");
    engNew.applyRemotePayload("old-peer", wireOld.shift()!);
    const unrelatedSnapChunks = wireNew.splice(0);
    expect(unrelatedSnapChunks.length).toBeGreaterThan(0);

    engNew.clearBoard();
    for (const m of wireNew.splice(0)) engOld.applyRemotePayload("new-host", m);
    wireNew.length = 0;
    const res = engNew.restoreOverflowShapesToNewPage();
    expect(res.ok).toBe(true);
    expect(engNew.pendingRestoreBatchCount).toBe(1);
    const restoreFallbackChunks = wireNew.splice(0);

    const unrelatedTid = (JSON.parse(unrelatedSnapChunks[0]) as { transferId: string }).transferId;
    engNew.applyRemotePayload(
      "old-peer",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-s24c1",
        targetId: "whiteboard",
        boardEpoch: 2,
        opId: "unrelated-ack-1",
        seq: 99,
        kind: "snapshot_ack",
        transferId: unrelatedTid,
        complete: true,
      })
    );
    expect(engNew.pendingRestoreBatchCount).toBe(1);

    for (const m of restoreFallbackChunks) engOld.applyRemotePayload("new-host", m);
    expect(engOld.getAllShapes()).toHaveLength(300);
    for (const m of wireOld.splice(0)) engNew.applyRemotePayload("old-peer", m);
    expect(engNew.pendingRestoreBatchCount).toBe(0);
  });

  it("S24-C2 (v0.7.25): small (<=20 KiB, 5 shapes) manager restore to legacy peer forces chunked snapshot_chunk and completes immediately on snapshot_ack without 60s timeout", () => {
    const wireNew: string[] = [];
    const wireOld: string[] = [];
    let simNow = 10_000;
    const engNew = new CollabBoardEngine({
      roomId: "r-s24c2",
      targetId: "whiteboard",
      localPeerId: "new-host",
      localDisplayName: "NewHost",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "new-host",
      onBroadcast: (w) => { wireNew.push(w); return true; },
      now: () => simNow,
    });
    const engOld = new CollabBoardEngine({
      roomId: "r-s24c2",
      targetId: "whiteboard",
      localPeerId: "old-peer",
      localDisplayName: "OldPeer",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "new-host",
      onBroadcast: (w) => { wireOld.push(w); return true; },
      now: () => simNow,
    });

    engNew.applyRemotePayload(
      "old-peer",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-s24c2",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: "old-hello-small",
        seq: 1,
        kind: "collab_hello",
        capVersion: 2,
        encodings: ["json", "compact_v1"],
      })
    );

    for (let i = 0; i < 2000; i += 1) {
      engNew.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 5; i += 1) {
      engOld.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireNew.length = 0;
    wireOld.length = 0;
    engNew.requestSnapshotSync("old-peer");
    engOld.applyRemotePayload("new-host", wireNew.shift()!);
    for (const m of wireOld.splice(0)) engNew.applyRemotePayload("old-peer", m);
    expect(engNew.getTotalOverflowCount()).toBe(5);

    engNew.clearBoard();
    for (const m of wireNew.splice(0)) engOld.applyRemotePayload("new-host", m);
    wireNew.length = 0;
    wireOld.length = 0;

    const res = engNew.restoreOverflowShapesToNewPage();
    expect(res.ok).toBe(true);
    expect(res.restoredCount).toBe(5);
    const kinds = wireNew.map((raw) => (JSON.parse(raw) as { kind: string }).kind);
    expect(kinds).toContain("snapshot_chunk");
    expect(kinds).not.toContain("snapshot_state");

    for (const m of wireNew.splice(0)) engOld.applyRemotePayload("new-host", m);
    expect(engOld.getAllShapes()).toHaveLength(5);
    expect(wireOld.length).toBeGreaterThanOrEqual(1);
    for (const m of wireOld.splice(0)) engNew.applyRemotePayload("old-peer", m);

    expect(engNew.pendingRestoreBatchCount).toBe(0);
    expect(engNew.failedRestoreBatchCount).toBe(0);
    simNow += 70_000;
    engNew.pruneExpiredTransfers(simNow);
    expect(engNew.failedRestoreBatchCount).toBe(0);
    expect(engNew.hasUnsavedOverflow).toBe(false);
  });

  it("M24-03 (v0.7.25): clearDetachedOverflowStorageKeys removes ALL per-entry sessionStorage payloads even for newly created React entries lacking storageKey", () => {
    const store = new Map<string, string>();
    const prevStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => { store.set(k, v); },
        removeItem: (k: string) => { store.delete(k); },
      },
    });
    try {
      const freshEntries = [
        { id: "entry-0", targetId: "screen:s0", count: 10, json: '{"shapes":[0]}', createdAtMs: 1000 },
        { id: "entry-1", targetId: "screen:s1", count: 10, json: '{"shapes":[1]}', createdAtMs: 1001 },
        { id: "entry-2", targetId: "screen:s2", count: 10, json: '{"shapes":[2]}', createdAtMs: 1002 },
      ];
      persistDetachedOverflowArchives(freshEntries);
      expect(store.size).toBe(4);

      clearDetachedOverflowStorageKeys(freshEntries);
      persistDetachedOverflowArchives([]);
      expect(store.size).toBe(0);
    } finally {
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        value: prevStorage,
      });
    }
  });
  it("M26-01 (v0.7.27): non-manager <=100 legacy single-op restore returning false marks batch failed with recovery kept, and returning true distinguishes dispatched_unconfirmed from synced", () => {
    const wireGuest: string[] = [];
    const wireHost: string[] = [];
    const errorsGuest: Array<{ peerId: string; reason: string; retryable: boolean }> = [];
    let allowSendToLegacy = false;

    const engGuest = new CollabBoardEngine({
      roomId: "r-m2601",
      targetId: "whiteboard",
      localPeerId: "guest",
      localDisplayName: "Guest",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw, target) => {
        if (target === "legacy-0" && !allowSendToLegacy) {
          return false; // DataChannel closed / send failed!
        }
        wireGuest.push(raw);
        return true;
      },
      onSyncError: (peerId, reason, retryable) => errorsGuest.push({ peerId, reason, retryable }),
    });
    const engHost = new CollabBoardEngine({
      roomId: "r-m2601",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw) => { wireHost.push(raw); return true; },
    });

    // Populate 5 overflow shapes on guest, then host clears board & disconnects so ONLY legacy-0 remains!
    for (let i = 0; i < 2000; i += 1) {
      engGuest.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 5; i += 1) {
      engHost.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireGuest.length = 0;
    wireHost.length = 0;
    engGuest.requestSnapshotSync("host");
    engHost.applyRemotePayload("guest", wireGuest.shift()!);
    for (const m of wireHost.splice(0)) engGuest.applyRemotePayload("host", m);
    engHost.clearBoard();
    for (const m of wireHost.splice(0)) engGuest.applyRemotePayload("host", m);
    engGuest.handlePeerDisconnected("host");

    // Register legacy-0 (capVersion=2, no shape_add_batch_v1)
    engGuest.applyRemotePayload(
      "legacy-0",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m2601",
        targetId: "whiteboard",
        boardEpoch: 2,
        opId: "leg-hello-0",
        seq: 1,
        kind: "collab_hello",
        capVersion: 2,
        encodings: ["json", "compact_v1"],
      })
    );
    wireGuest.length = 0;

    // 1. All 5 shape_add sends return false -> MUST NOT return synced; MUST keep recovery data & unsaved protection!
    const failRes = engGuest.restoreOverflowShapesToNewPage();
    expect(failRes.ok).toBe(true);
    expect(failRes.restoredCount).toBe(5);
    expect(failRes.syncStatus).toBe("failed");
    expect(failRes.failedPeers).toEqual([{ peerId: "legacy-0", reason: "legacy_peer_single_op_send_failed" }]);
    expect(engGuest.failedRestoreBatchCount).toBe(1);
    expect(engGuest.hasUnsavedOverflow).toBe(true);
    expect(engGuest.exportOverflowPackage().shapeCount).toBe(5);
    expect(errorsGuest.some((e) => e.reason === "legacy_peer_single_op_send_failed")).toBe(true);

    // 2. When transport accepts all 5 single-op sends (true) -> returns `dispatched_unconfirmed` (distinct from ACK-verified `synced`)!
    allowSendToLegacy = true;
    engGuest.markOverflowExported();
    for (let i = 0; i < 1995; i += 1) {
      engGuest.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 5; i += 1) {
      engHost.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireGuest.length = 0;
    wireHost.length = 0;
    engGuest.requestSnapshotSync("host");
    engHost.applyRemotePayload("guest", wireGuest.shift()!);
    for (const m of wireHost.splice(0)) engGuest.applyRemotePayload("host", m);
    engHost.clearBoard();
    for (const m of wireHost.splice(0)) engGuest.applyRemotePayload("host", m);
    engGuest.handlePeerDisconnected("host");
    wireGuest.length = 0;

    const okRes = engGuest.restoreOverflowShapesToNewPage();
    expect(okRes.ok).toBe(true);
    expect(okRes.restoredCount).toBe(5);
    expect(okRes.syncStatus).toBe("dispatched_unconfirmed");
    expect(okRes.dispatchedUnconfirmedPeers).toEqual(["legacy-0"]);
  });

  it("M26-02 (v0.7.27): manager restoring to 17 legacy peers uses bounded active window (12 active + 5 queued, 0 evicted before ACK) and completes all 17 peers cleanly", () => {
    const outbox: Array<{ from: string; target?: string; raw: string }> = [];
    const engHost = new CollabBoardEngine({
      roomId: "r-m2602",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw, target) => {
        outbox.push({ from: "host", target, raw });
        return true;
      },
    });

    // Create 17 legacy peers (capVersion=2, no shape_add_batch_v1)
    const legacyEngines = new Map<string, CollabBoardEngine>();
    for (let i = 0; i < 17; i += 1) {
      const pid = `legacy-${i}`;
      const eng = new CollabBoardEngine({
        roomId: "r-m2602",
        targetId: "whiteboard",
        localPeerId: pid,
        localDisplayName: pid,
        canPeerAnnotate: () => true,
        canPeerClearAll: (p) => p === "host",
        onBroadcast: (raw, target) => {
          outbox.push({ from: pid, target, raw });
          return true;
        },
      });
      legacyEngines.set(pid, eng);
      engHost.applyRemotePayload(
        pid,
        JSON.stringify({
          v: COLLAB_PROTOCOL_VERSION,
          roomId: "r-m2602",
          targetId: "whiteboard",
          boardEpoch: 1,
          opId: `leg-hello-${i}`,
          seq: 1,
          kind: "collab_hello",
          capVersion: 2,
          encodings: ["json", "compact_v1"],
        })
      );
    }

    // Populate 5 overflow shapes on host via legacy-0, then clear board across all 17 peers
    for (let i = 0; i < 2000; i += 1) {
      engHost.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    const leg0 = legacyEngines.get("legacy-0")!;
    for (let i = 0; i < 5; i += 1) {
      leg0.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    outbox.length = 0;
    engHost.requestSnapshotSync("legacy-0");
    while (outbox.length > 0) {
      const m = outbox.shift()!;
      if (m.from === "host") leg0.applyRemotePayload("host", m.raw);
      else engHost.applyRemotePayload("legacy-0", m.raw);
    }
    expect(engHost.getTotalOverflowCount()).toBe(5);
    engHost.clearBoard();
    for (const m of outbox.splice(0)) {
      for (const eng of legacyEngines.values()) eng.applyRemotePayload("host", m.raw);
    }

    // Restore 5 shapes to ALL 17 legacy peers -> 12 dispatched immediately + 5 queued (ZERO evicted!)
    const res = engHost.restoreOverflowShapesToNewPage();
    expect(res.ok).toBe(true);
    expect(res.syncStatus).toBe("pending");
    expect(engHost.pendingRestoreBatchCount).toBe(1);
    expect(engHost.queuedLegacyFallbackCount).toBe(5);

    const firstWaveTargets = new Set(
      outbox
        .filter((m) => (JSON.parse(m.raw) as { kind: string }).kind === "snapshot_chunk")
        .map((m) => m.target)
    );
    expect(firstWaveTargets.size).toBe(12);

    // Deliver waves & ACKs -> queued peers legacy-12..16 drain automatically as ACKs arrive!
    let guard = 0;
    while (outbox.length > 0 && guard < 500) {
      guard += 1;
      const m = outbox.shift()!;
      if (m.from === "host") {
        if (m.target && legacyEngines.has(m.target)) {
          legacyEngines.get(m.target)!.applyRemotePayload("host", m.raw);
        } else {
          for (const eng of legacyEngines.values()) eng.applyRemotePayload("host", m.raw);
        }
      } else {
        engHost.applyRemotePayload(m.from, m.raw);
      }
    }

    // ALL 17 legacy peers received all 5 shapes, queue is empty, and restore batch completed cleanly!
    expect(engHost.queuedLegacyFallbackCount).toBe(0);
    expect(engHost.pendingRestoreBatchCount).toBe(0);
    expect(engHost.failedRestoreBatchCount).toBe(0);
    expect(engHost.hasUnsavedOverflow).toBe(false);
    for (const [pid, eng] of legacyEngines.entries()) {
      expect(eng.getAllShapes(), `peer ${pid} shape count`).toHaveLength(5);
    }
  });

  it("S26-C2 (v0.7.27): deferred chunked snapshot sends deferred=true (not rejected), keeps sender batch pending, and late ACK on receipt arrival completes restore cleanly", () => {
    const kpHost = generateCollabKeyPair("s26c2-host");
    const kpOld = generateCollabKeyPair("s26c2-old");
    const wireHost: string[] = [];
    const wireOld: string[] = [];
    const errorsHost: Array<{ peerId: string; reason: string }> = [];
    const serverReceipts: Array<{
      receiptId: string;
      roomId: string;
      targetId: string;
      actorPeerId: string;
      roleAtOp: "host";
      action: "board_clear" | "page_clear" | "page_delete" | "shape_mutate";
      epoch: number;
      detail: string;
      authzEpoch: number;
    }> = [];
    let rcptSeq = 0;

    const engHost = new CollabBoardEngine({
      roomId: "r-s26c2",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      localKeyPair: kpHost,
      initialCertifiedKeys: [
        { peerId: "host", publicKeyHex: kpHost.publicKeyHex },
        { peerId: "old-peer", publicKeyHex: kpOld.publicKeyHex },
      ],
      // Mirrors real PHP server receipt (no offline authorityProof; receiver verifies via syncCertifiedManagerReceipts!)
      issueManagerReceipt: (op) => {
        const r = {
          receiptId: `rcpt_s26c2_${++rcptSeq}`,
          roomId: "r-s26c2",
          targetId: "whiteboard",
          actorPeerId: "host",
          roleAtOp: "host" as const,
          action: op.action,
          epoch: op.epoch,
          detail: op.detail,
          authzEpoch: 1,
        };
        serverReceipts.push(r);
        return r;
      },
      onBroadcast: (raw) => { wireHost.push(raw); return true; },
      onSyncError: (peerId, reason) => errorsHost.push({ peerId, reason }),
    });

    // Receiver has Host's key, but does NOT yet have the server's clear receipt -> MUST defer!
    const engOld = new CollabBoardEngine({
      roomId: "r-s26c2",
      targetId: "whiteboard",
      localPeerId: "old-peer",
      localDisplayName: "OldPeer",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      localKeyPair: kpOld,
      initialCertifiedKeys: [
        { peerId: "host", publicKeyHex: kpHost.publicKeyHex },
        { peerId: "old-peer", publicKeyHex: kpOld.publicKeyHex },
      ],
      requireReceiptForDirectOps: true,
      onBroadcast: (raw) => { wireOld.push(raw); return true; },
    });

    // Old peer advertises capVersion=2
    engHost.applyRemotePayload(
      "old-peer",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-s26c2",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: "s26c2-hello",
        seq: 1,
        kind: "collab_hello",
        capVersion: 2,
        encodings: ["json", "compact_v1"],
      })
    );

    // Populate 5 overflow shapes on Host, then Host clears board (epoch 2, WITH server receipt!)
    for (let i = 0; i < 2000; i += 1) {
      engHost.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 5; i += 1) {
      engOld.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireHost.length = 0;
    wireOld.length = 0;
    engHost.requestSnapshotSync("old-peer");
    engOld.applyRemotePayload("host", wireHost.shift()!);
    for (const m of wireOld.splice(0)) engHost.applyRemotePayload("old-peer", m);
    expect(engHost.getTotalOverflowCount()).toBe(5);

    engHost.clearBoard(); // Advances epoch to 2 with serverReceipts[0] (NOT delivered to old-peer yet!)
    expect(serverReceipts).toHaveLength(1);
    wireHost.length = 0;
    wireOld.length = 0;

    // Host restores 5 shapes -> forces chunked snapshot to old-peer!
    const res = engHost.restoreOverflowShapesToNewPage();
    expect(res.ok).toBe(true);
    expect(engHost.pendingRestoreBatchCount).toBe(1);

    // Deliver chunked snapshot to old-peer BEFORE server receipt arrives -> old-peer defers & emits `deferred: true` ACK!
    for (const m of wireHost.splice(0)) engOld.applyRemotePayload("host", m);
    expect(engOld.deferredSnapshotCount).toBe(1);
    const ackMsg = wireOld.shift()!;
    const parsedAck = JSON.parse(ackMsg) as { kind: string; complete: boolean; deferred?: boolean; rejected?: boolean };
    expect(parsedAck.kind).toBe("snapshot_ack");
    expect(parsedAck.complete).toBe(false);
    expect(parsedAck.deferred).toBe(true);
    expect(parsedAck.rejected).toBeUndefined();

    // Host receives `deferred: true` -> batch stays PENDING (NOT failed, 0 errors!)
    engHost.applyRemotePayload("old-peer", ackMsg);
    expect(engHost.pendingRestoreBatchCount).toBe(1);
    expect(engHost.failedRestoreBatchCount).toBe(0);
    expect(errorsHost).toEqual([]);

    // Now server delivers the clear receipt to old-peer -> deferred snapshot auto-replays, applies all 5 shapes, AND emits late `complete: true` ACK!
    engOld.syncCertifiedManagerReceipts(serverReceipts);
    expect(engOld.deferredSnapshotCount).toBe(0);
    expect(engOld.getAllShapes()).toHaveLength(5);
    expect(wireOld.length).toBeGreaterThanOrEqual(1);

    for (const m of wireOld.splice(0)) engHost.applyRemotePayload("old-peer", m);
    expect(engHost.pendingRestoreBatchCount).toBe(0);
    expect(engHost.failedRestoreBatchCount).toBe(0);
    expect(engHost.hasUnsavedOverflow).toBe(false);
  });

  it("S26-P3-01 (v0.7.27): disposeOverflowStorage deletes all engine-owned meetdx_ovf_* spill keys after complete recovery handoff", () => {
    const spillStore = new Map<string, string>();
    const wireA: string[] = [];
    const wireB: string[] = [];
    const wireC: string[] = [];
    const engA = new CollabBoardEngine({
      roomId: "r-s26p301",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false,
      overflowStorage: {
        writeSegment: (k, v) => { spillStore.set(k, v); return true; },
        readSegment: (k) => spillStore.get(k) ?? null,
        deleteSegment: (k) => { spillStore.delete(k); },
      },
      onBroadcast: (w) => { wireA.push(w); return true; },
    });
    const engB = new CollabBoardEngine({
      roomId: "r-s26p301",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false,
      onBroadcast: (w) => { wireB.push(w); return true; },
    });
    const engC = new CollabBoardEngine({
      roomId: "r-s26p301",
      targetId: "whiteboard",
      localPeerId: "peer-c",
      localDisplayName: "C",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false,
      onBroadcast: (w) => { wireC.push(w); return true; },
    });

    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.5 }] });
      engC.addLocalShape({ tool: "line", color: "#16a34a", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireA.length = 0;
    wireB.length = 0;
    wireC.length = 0;
    engA.requestSnapshotSync("peer-b");
    engB.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);
    wireA.length = 0;
    engA.requestSnapshotSync("peer-c");
    engC.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireC.splice(0)) engA.applyRemotePayload("peer-c", m);

    expect(spillStore.size).toBeGreaterThanOrEqual(1);
    const pkg = engA.exportOverflowPackage();
    expect(pkg.complete).toBe(true);
    expect(pkg.shapeCount).toBe(4000);

    // Handoff complete -> disposeOverflowStorage removes ALL meetdx_ovf_* spill keys cleanly!
    const deleted = engA.disposeOverflowStorage();
    expect(deleted).toBeGreaterThanOrEqual(1);
    expect(spillStore.size).toBe(0);
    expect(engA.getTotalOverflowCount()).toBe(0);
    expect(engA.hasUnsavedOverflow).toBe(false);
  });
  it("M27-01 (v0.7.28) (1/2): expired 17-peer legacy restore frees active slots at 31s for queued peers, clears all slots at 61s while keeping recovery data, and never blocks subsequent restores", () => {
    let simNow = 100_000;
    const sent: Array<{ target?: string; raw: string; msg: { kind: string; transferId?: string } }> = [];
    const qPeer: string[] = [];
    const engHost = new CollabBoardEngine({
      roomId: "r-m2701-17",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw, target) => {
        sent.push({ target, raw, msg: JSON.parse(raw) as { kind: string; transferId?: string } });
        return true;
      },
      now: () => simNow,
    });
    const helperPeer = new CollabBoardEngine({
      roomId: "r-m2701-17",
      targetId: "whiteboard",
      localPeerId: "legacy-0",
      localDisplayName: "legacy-0",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw) => { qPeer.push(raw); return true; },
      now: () => simNow,
    });

    // Register 17 legacy peers (capVersion=2)
    for (let i = 0; i < 17; i += 1) {
      engHost.applyRemotePayload(
        `legacy-${i}`,
        JSON.stringify({
          v: COLLAB_PROTOCOL_VERSION,
          roomId: "r-m2701-17",
          targetId: "whiteboard",
          boardEpoch: 1,
          opId: `m2701-hello-${i}`,
          seq: 1,
          kind: "collab_hello",
          capVersion: 2,
          encodings: ["json", "compact_v1"],
        })
      );
    }

    // Seed 5 overflow shapes cleanly at the current boardEpoch (keeping helperPeer synchronized across clears!)
    const seed5Overflow = () => {
      const need = 2000 - engHost.getAllShapes().length;
      for (let i = 0; i < need; i += 1) {
        engHost.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
      }
      for (let i = 0; i < 5; i += 1) {
        helperPeer.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
      }
      sent.length = 0;
      qPeer.length = 0;
      engHost.requestSnapshotSync("legacy-0");
      helperPeer.applyRemotePayload("host", sent.shift()!.raw);
      for (const m of qPeer.splice(0)) engHost.applyRemotePayload("legacy-0", m);
      expect(engHost.getTotalOverflowCount()).toBe(5);
      sent.length = 0;
      engHost.clearBoard();
      for (const s of sent.splice(0)) helperPeer.applyRemotePayload("host", s.raw);
      qPeer.length = 0;
    };

    // 1. First restore to 17 legacy peers -> 12 initial transfers, 5 queued
    seed5Overflow();
    const res1 = engHost.restoreOverflowShapesToNewPage();
    expect(res1.syncStatus).toBe("pending");
    const wave1 = new Set(sent.filter((s) => s.msg.kind === "snapshot_chunk").map((s) => s.msg.transferId));
    expect(wave1.size).toBe(12);
    expect(engHost.queuedLegacyFallbackCount).toBe(5);

    // 2. Advance 31s with ZERO ACKs -> first 12 transfers expire & free slots -> remaining 5 queued peers dispatch!
    sent.length = 0;
    simNow += 31_000;
    engHost.processPendingSyncRecoveries(simNow);
    const wave2 = new Set(sent.filter((s) => s.msg.kind === "snapshot_chunk").map((s) => s.msg.transferId));
    expect(wave2.size).toBe(5);
    expect(engHost.queuedLegacyFallbackCount).toBe(0);

    // 3. Advance to 62s -> Batch 1 settles as `failed` with 0 active slots & 5 shapes still in recovery JSON!
    sent.length = 0;
    simNow += 31_000;
    engHost.processPendingSyncRecoveries(simNow);
    expect(engHost.failedRestoreBatchCount).toBe(1);
    expect(engHost.pendingRestoreBatchCount).toBe(0);
    expect(engHost.queuedLegacyFallbackCount).toBe(0);
    expect(engHost.exportOverflowPackage().shapeCount).toBe(5);

    // 4. Subsequent restore of another 5 shapes MUST immediately dispatch 12 transfers (NOT 0!) & preserve all 10 shapes!
    seed5Overflow();
    const res2 = engHost.restoreOverflowShapesToNewPage();
    expect(res2.syncStatus).toBe("pending");
    const batch2Wave1 = new Set(sent.filter((s) => s.msg.kind === "snapshot_chunk").map((s) => s.msg.transferId));
    expect(batch2Wave1.size).toBe(12);
    expect(engHost.queuedLegacyFallbackCount).toBe(5);
    expect(engHost.exportOverflowPackage().shapeCount).toBe(10);
  });

  it("M27-01 (v0.7.28) (2/2): default 8-peer room (1 manager + 7 legacy peers) recovers slots after repeated timeouts so 3rd consecutive restore still sends all 7 transfers", () => {
    let simNow = 200_000;
    const sent: Array<{ target?: string; raw: string; msg: { kind: string; transferId?: string } }> = [];
    const qPeer: string[] = [];
    const engHost = new CollabBoardEngine({
      roomId: "r-m2701-8",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw, target) => {
        sent.push({ target, raw, msg: JSON.parse(raw) as { kind: string; transferId?: string } });
        return true;
      },
      now: () => simNow,
    });
    const helperPeer = new CollabBoardEngine({
      roomId: "r-m2701-8",
      targetId: "whiteboard",
      localPeerId: "legacy-0",
      localDisplayName: "legacy-0",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw) => { qPeer.push(raw); return true; },
      now: () => simNow,
    });

    for (let i = 0; i < 7; i += 1) {
      engHost.applyRemotePayload(
        `legacy-${i}`,
        JSON.stringify({
          v: COLLAB_PROTOCOL_VERSION,
          roomId: "r-m2701-8",
          targetId: "whiteboard",
          boardEpoch: 1,
          opId: `m2701-8-hello-${i}`,
          seq: 1,
          kind: "collab_hello",
          capVersion: 2,
          encodings: ["json", "compact_v1"],
        })
      );
    }

    const seed5 = () => {
      const need = 2000 - engHost.getAllShapes().length;
      for (let i = 0; i < need; i += 1) {
        engHost.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
      }
      for (let i = 0; i < 5; i += 1) {
        helperPeer.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
      }
      sent.length = 0;
      qPeer.length = 0;
      engHost.requestSnapshotSync("legacy-0");
      helperPeer.applyRemotePayload("host", sent.shift()!.raw);
      for (const m of qPeer.splice(0)) engHost.applyRemotePayload("legacy-0", m);
      expect(engHost.getTotalOverflowCount()).toBe(5);
      sent.length = 0;
      engHost.clearBoard();
      for (const s of sent.splice(0)) helperPeer.applyRemotePayload("host", s.raw);
      qPeer.length = 0;
    };

    for (let round = 1; round <= 3; round += 1) {
      seed5();
      const res = engHost.restoreOverflowShapesToNewPage();
      expect(res.syncStatus).toBe("pending");
      const txIds = new Set(sent.filter((s) => s.msg.kind === "snapshot_chunk").map((s) => s.msg.transferId));
      expect(txIds.size, `round ${round} dispatched transfers`).toBe(7);
      expect(engHost.queuedLegacyFallbackCount).toBe(0);

      // Expire round's transfers (31s) -> settles failed & releases all 7 slots!
      simNow += 31_000;
      engHost.processPendingSyncRecoveries(simNow);
      expect(engHost.failedRestoreBatchCount).toBe(round);
      expect(engHost.pendingRestoreBatchCount).toBe(0);
    }
    expect(engHost.exportOverflowPackage().shapeCount).toBe(15);
  });

  it("M27-02 (v0.7.28): incomplete handoff caused by temporary spill read failure records pendingSpillSegments and rehydrates ALL 4,000 shapes once storage recovers", () => {
    const spillStore = new Map<string, string>();
    let allowRead = true;
    const wireA: string[] = [];
    const wireB: string[] = [];
    const wireC: string[] = [];
    const storageAdapter = {
      writeSegment: (k: string, v: string) => { spillStore.set(k, v); return true; },
      readSegment: (k: string) => (allowRead ? (spillStore.get(k) ?? null) : null),
      deleteSegment: (k: string) => { spillStore.delete(k); },
    };

    const engA = new CollabBoardEngine({
      roomId: "r-m2702",
      targetId: "whiteboard",
      localPeerId: "peer-a",
      localDisplayName: "A",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false,
      overflowStorage: storageAdapter,
      onBroadcast: (w) => { wireA.push(w); return true; },
    });
    const engB = new CollabBoardEngine({
      roomId: "r-m2702",
      targetId: "whiteboard",
      localPeerId: "peer-b",
      localDisplayName: "B",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false,
      onBroadcast: (w) => { wireB.push(w); return true; },
    });
    const engC = new CollabBoardEngine({
      roomId: "r-m2702",
      targetId: "whiteboard",
      localPeerId: "peer-c",
      localDisplayName: "C",
      canPeerAnnotate: () => true,
      canPeerClearAll: () => false,
      onBroadcast: (w) => { wireC.push(w); return true; },
    });

    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.5 }] });
      engC.addLocalShape({ tool: "line", color: "#16a34a", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wireA.length = 0;
    wireB.length = 0;
    wireC.length = 0;
    engA.requestSnapshotSync("peer-b");
    engB.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireB.splice(0)) engA.applyRemotePayload("peer-b", m);
    wireA.length = 0;
    engA.requestSnapshotSync("peer-c");
    engC.applyRemotePayload("peer-a", wireA.shift()!);
    for (const m of wireC.splice(0)) engA.applyRemotePayload("peer-c", m);
    expect(spillStore.size).toBe(1);

    // 1. Simulate temporary storage read failure during meeting-end handoff!
    allowRead = false;
    const partialPkg = engA.exportOverflowPackage();
    expect(partialPkg.complete).toBe(false);
    expect(partialPkg.shapeCount).toBe(2000);
    expect(partialPkg.missingCount).toBe(2000);
    expect(partialPkg.unreadableSpillSegments).toHaveLength(1);

    // Detached entry created while engine reference is dropped (original spill key is NOT deleted!)
    const detachedEntry = {
      id: "det_m2702_1",
      targetId: "whiteboard",
      count: Math.max(partialPkg.shapeCount, partialPkg.expectedCount),
      json: partialPkg.json,
      complete: partialPkg.complete,
      missingCount: partialPkg.missingCount,
      pendingSpillSegments: partialPkg.unreadableSpillSegments,
      createdAtMs: 12345,
    };
    expect(spillStore.size).toBe(1);

    // 2. Retry while storage is STILL failing -> stays incomplete, preserves pendingSpillSegments & original spill key
    const stillBroken = rehydrateDetachedOverflowEntry(detachedEntry, storageAdapter.readSegment);
    expect(stillBroken.complete).toBe(false);
    expect(stillBroken.entry.missingCount).toBe(2000);
    expect(spillStore.size).toBe(1);

    // 3. Storage read recovers -> UI save retry rehydrates ALL 4,000 shapes WITHOUT needing the dropped engine!
    allowRead = true;
    const recovered = rehydrateDetachedOverflowEntry(detachedEntry, storageAdapter.readSegment);
    expect(recovered.complete).toBe(true);
    expect(recovered.recoveredShapeCount).toBe(2000);
    expect(recovered.recoveredSpillKeys).toHaveLength(1);
    const parsed = JSON.parse(recovered.entry.json) as { shapes: unknown[] };
    expect(parsed.shapes).toHaveLength(4000);

    // 4. After confirmed download, cleanup deletes the recovered `meetdx_ovf_*` spill key -> 0 orphan keys!
    clearDetachedOverflowStorageKeys([detachedEntry], storageAdapter.deleteSegment);
    expect(spillStore.size).toBe(0);
  });

  it("S27-C2 (v0.7.28): legacy v0.7.20 rejected=true/missing_key_or_receipt stops strictly after 3 retries (4 total transfers), cleans old transfers, and marks batch failed", () => {
    let simNow = 300_000;
    const sent: Array<{ target?: string; msg: { kind: string; transferId?: string } }> = [];
    const errorsHost: Array<{ peerId: string; reason: string }> = [];

    const engHost = new CollabBoardEngine({
      roomId: "r-s27c2",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw, target) => {
        sent.push({ target, msg: JSON.parse(raw) as { kind: string; transferId?: string } });
        return true;
      },
      onSyncError: (peerId, reason) => errorsHost.push({ peerId, reason }),
      now: () => simNow,
    });

    engHost.applyRemotePayload(
      "old-peer",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-s27c2",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: "s27c2-hello",
        seq: 1,
        kind: "collab_hello",
        capVersion: 2,
        encodings: ["json", "compact_v1"],
      })
    );

    // Seed 5 overflow shapes
    const qPeer: string[] = [];
    for (let i = 0; i < 2000; i += 1) {
      engHost.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    const tmpOld = new CollabBoardEngine({
      roomId: "r-s27c2",
      targetId: "whiteboard",
      localPeerId: "old-peer",
      localDisplayName: "OldPeer",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw) => { qPeer.push(raw); return true; },
      now: () => simNow,
    });
    for (let i = 0; i < 5; i += 1) {
      tmpOld.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    sent.length = 0;
    engHost.requestSnapshotSync("old-peer");
    tmpOld.applyRemotePayload("host", JSON.stringify(sent.shift()!.msg));
    for (const m of qPeer.splice(0)) engHost.applyRemotePayload("old-peer", m);
    engHost.clearBoard();
    sent.length = 0;

    // Initial restore -> Transfer #1
    const res = engHost.restoreOverflowShapesToNewPage();
    expect(res.syncStatus).toBe("pending");

    const seenTransferIds: string[] = [];
    const takeLatestTransferId = () => {
      const ids = Array.from(new Set(sent.filter((s) => s.msg.kind === "snapshot_chunk").map((s) => s.msg.transferId!)));
      sent.length = 0;
      return ids;
    };

    const initialIds = takeLatestTransferId();
    expect(initialIds).toHaveLength(1);
    seenTransferIds.push(initialIds[0]);

    // Simulate 3 legacy `missing_key_or_receipt` NACKs -> MUST retry 3 times (Transfers #2, #3, #4)!
    for (let retry = 1; retry <= 3; retry += 1) {
      const prevTid = seenTransferIds[seenTransferIds.length - 1];
      engHost.applyRemotePayload(
        "old-peer",
        JSON.stringify({
          v: COLLAB_PROTOCOL_VERSION,
          roomId: "r-s27c2",
          targetId: "whiteboard",
          boardEpoch: 2,
          opId: `legacy-nack-${retry}`,
          seq: retry,
          kind: "snapshot_ack",
          transferId: prevTid,
          complete: false,
          rejected: true,
          reason: "missing_key_or_receipt",
        })
      );
      expect(engHost.pendingRestoreBatchCount).toBe(1);
      expect(engHost.failedRestoreBatchCount).toBe(0);

      simNow += 2500;
      engHost.processPendingSyncRecoveries(simNow);
      const nextIds = takeLatestTransferId();
      expect(nextIds, `retry #${retry} transfer`).toHaveLength(1);
      seenTransferIds.push(nextIds[0]);
    }
    expect(seenTransferIds).toHaveLength(4); // 1 initial + 3 retries

    // 4th NACK MUST stop retrying immediately (0 new transfers!), mark batch failed, keep 5 recovery shapes & fire onSyncError!
    engHost.applyRemotePayload(
      "old-peer",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-s27c2",
        targetId: "whiteboard",
        boardEpoch: 2,
        opId: "legacy-nack-4",
        seq: 4,
        kind: "snapshot_ack",
        transferId: seenTransferIds[3],
        complete: false,
        rejected: true,
        reason: "missing_key_or_receipt",
      })
    );
    simNow += 5000;
    engHost.processPendingSyncRecoveries(simNow);
    expect(takeLatestTransferId()).toHaveLength(0);
    expect(engHost.pendingRestoreBatchCount).toBe(0);
    expect(engHost.failedRestoreBatchCount).toBe(1);
    expect(engHost.hasUnsavedOverflow).toBe(true);
    expect(engHost.exportOverflowPackage().shapeCount).toBe(5);
    expect(errorsHost.some((e) => e.peerId === "old-peer" && e.reason === "missing_key_or_receipt")).toBe(true);
  });
  it("M28-01 (v0.7.29): rejoining the same room/target creates unique owner-tagged spill keys so old recovery never mixes or deletes the later engine's spill, and forced key collision fails closed", () => {
    const spillStore = new Map<string, string>();
    let allowRead = true;
    const storageAdapter = {
      writeSegment: (k: string, v: string) => { spillStore.set(k, v); return true; },
      readSegment: (k: string) => (allowRead ? (spillStore.get(k) ?? null) : null),
      deleteSegment: (k: string) => { spillStore.delete(k); },
    };

    const build4000OverflowEngine = (peerTag: string) => {
      const wireMain: string[] = [];
      const wireP1: string[] = [];
      const wireP2: string[] = [];
      const mk = (id: string, q: string[], withStorage = false) =>
        new CollabBoardEngine({
          roomId: "room-repeat",
          targetId: "whiteboard",
          localPeerId: id,
          localDisplayName: id,
          canPeerAnnotate: () => true,
          canPeerClearAll: () => false,
          ...(withStorage ? { overflowStorage: storageAdapter } : {}),
          onBroadcast: (w) => { q.push(w); return true; },
        });
      const eng = mk(`${peerTag}-a`, wireMain, true);
      const p1 = mk(`${peerTag}-b`, wireP1);
      const p2 = mk(`${peerTag}-c`, wireP2);
      for (let i = 0; i < 2000; i += 1) {
        eng.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
        p1.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.4, y: 0.4 }, { x: 0.5, y: 0.5 }] });
        p2.addLocalShape({ tool: "line", color: "#16a34a", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
      }
      wireMain.length = 0;
      wireP1.length = 0;
      wireP2.length = 0;
      eng.requestSnapshotSync(`${peerTag}-b`);
      p1.applyRemotePayload(`${peerTag}-a`, wireMain.shift()!);
      for (const m of wireP1.splice(0)) eng.applyRemotePayload(`${peerTag}-b`, m);
      wireMain.length = 0;
      eng.requestSnapshotSync(`${peerTag}-c`);
      p2.applyRemotePayload(`${peerTag}-a`, wireMain.shift()!);
      for (const m of wireP2.splice(0)) eng.applyRemotePayload(`${peerTag}-c`, m);
      return eng;
    };

    // 1. Old session creates 4,000 overflow shapes (2,000 hot + 2,000 spilled)
    const oldEng = build4000OverflowEngine("old");
    const oldFullPkg = oldEng.exportOverflowPackage();
    expect(oldFullPkg.complete).toBe(true);
    const oldExpectedIds = new Set((JSON.parse(oldFullPkg.json) as { shapes: Array<{ id: string }> }).shapes.map((s) => s.id));
    expect(oldExpectedIds.size).toBe(4000);
    expect(spillStore.size).toBe(1);
    const oldKey = Array.from(spillStore.keys())[0];

    // 2. Temporary read failure during cleanup -> incomplete detached entry with ownership descriptor
    allowRead = false;
    const oldPartial = oldEng.exportOverflowPackage();
    expect(oldPartial.complete).toBe(false);
    expect(oldPartial.unreadableSpillSegments).toHaveLength(1);
    expect(oldPartial.unreadableSpillSegments[0].ownerId).toBeTruthy();
    expect(oldPartial.unreadableSpillSegments[0].shapeIdsDigest).toBeTruthy();
    const oldDetachedEntry = {
      id: "det_old_rejoin",
      targetId: "whiteboard",
      count: 4000,
      json: oldPartial.json,
      complete: false,
      missingCount: 2000,
      pendingSpillSegments: oldPartial.unreadableSpillSegments,
      createdAtMs: 1000,
    };

    // 3. Storage recovers and user rejoins the EXACT SAME room ("room-repeat") + target ("whiteboard")!
    allowRead = true;
    const newEng = build4000OverflowEngine("new");
    expect(spillStore.size).toBe(2); // DISTINCT spill keys — zero overwrite!
    const newKeys = Array.from(spillStore.keys()).filter((k) => k !== oldKey);
    expect(newKeys).toHaveLength(1);
    const newFullBefore = newEng.exportOverflowPackage();
    const newExpectedIds = new Set((JSON.parse(newFullBefore.json) as { shapes: Array<{ id: string }> }).shapes.map((s) => s.id));
    expect(newExpectedIds.size).toBe(4000);

    // 4. Saving old detached entry rehydrates ALL 4,000 ORIGINAL old IDs (0 new shapes mixed!) and cleans ONLY oldKey!
    const recovered = rehydrateDetachedOverflowEntry(oldDetachedEntry, storageAdapter.readSegment);
    expect(recovered.complete).toBe(true);
    const recoveredIds = new Set((JSON.parse(recovered.entry.json) as { shapes: Array<{ id: string }> }).shapes.map((s) => s.id));
    expect(recoveredIds.size).toBe(4000);
    for (const id of oldExpectedIds) expect(recoveredIds.has(id)).toBe(true);
    for (const id of newExpectedIds) expect(recoveredIds.has(id)).toBe(false);

    clearDetachedOverflowStorageKeys([oldDetachedEntry], storageAdapter.deleteSegment, storageAdapter.readSegment);
    for (const seg of recovered.recoveredSpillSegments) {
      deleteOwnedSpillSegment(seg, storageAdapter.deleteSegment, storageAdapter.readSegment);
    }
    expect(spillStore.has(oldKey)).toBe(false);
    expect(spillStore.has(newKeys[0])).toBe(true);

    // 5. Later engine's export MUST remain 100% complete with all 4,000 of its own shapes intact!
    const newFullAfter = newEng.exportOverflowPackage();
    expect(newFullAfter.complete).toBe(true);
    expect(newFullAfter.missingCount).toBe(0);
    expect(newFullAfter.shapeCount).toBe(4000);

    // 6. Adversarial forced key collision: pointing an old descriptor at newEng's key MUST fail ownership/digest check AND refuse deletion!
    const forgedCollisionEntry = {
      ...oldDetachedEntry,
      pendingSpillSegments: [{ ...oldPartial.unreadableSpillSegments[0], key: newKeys[0] }],
    };
    const rejectedCollision = rehydrateDetachedOverflowEntry(forgedCollisionEntry, storageAdapter.readSegment);
    expect(rejectedCollision.complete).toBe(false);
    expect(rejectedCollision.recoveredShapeCount).toBe(0);
    expect(deleteOwnedSpillSegment(forgedCollisionEntry.pendingSpillSegments[0], storageAdapter.deleteSegment, storageAdapter.readSegment)).toBe(false);
    expect(spillStore.has(newKeys[0])).toBe(true);
    expect(newEng.exportOverflowPackage().complete).toBe(true);
  });

  it("M28-02 (v0.7.29): partitionDetachedOverflowForSave rescues complete archives independently even when incomplete or legacy descriptor-less entries exist in the same list", () => {
    const spillStore = new Map<string, string>();
    const completeJson = JSON.stringify({
      version: 1,
      format: "meetdx-board-json",
      targetId: "screen:share-ok",
      clearEpoch: 1,
      pages: [{ id: "page-1", title: "Page 1", createdAtMs: 0 }],
      activePageId: "page-1",
      shapes: [{ id: "sh_ok_1" }],
    });
    const incompleteWithSeg = {
      id: "det_incomplete_1",
      targetId: "whiteboard",
      count: 4000,
      json: '{"shapes":[]}',
      complete: false,
      missingCount: 2000,
      pendingSpillSegments: [{ key: "meetdx_ovf_missing_1", count: 2000, ownerId: "eng_missing", segmentId: "eng_missing:1" }],
      createdAtMs: 1000,
    };
    const legacyNoDescriptorIncomplete = {
      id: "det_legacy_incomplete_2",
      targetId: "screen:old-share",
      count: 500,
      json: '{"shapes":[]}',
      complete: false,
      missingCount: 500,
      createdAtMs: 1001,
    };
    const completeEntry = {
      id: "det_complete_3",
      targetId: "screen:share-ok",
      count: 1,
      json: completeJson,
      complete: true,
      missingCount: 0,
      createdAtMs: 1002,
    };

    const res = partitionDetachedOverflowForSave(
      [incompleteWithSeg, legacyNoDescriptorIncomplete, completeEntry],
      (k) => spillStore.get(k) ?? null
    );
    expect(res.readyToSave).toHaveLength(1);
    expect(res.readyToSave[0].rehydrated.id).toBe("det_complete_3");
    expect(res.readyToSave[0].payload).toBe(completeJson);
    expect(res.remainingIncomplete).toHaveLength(2);
    expect(res.remainingIncomplete.map((e) => e.id)).toEqual(["det_incomplete_1", "det_legacy_incomplete_2"]);
    expect(res.totalMissingShapes).toBe(2500);
  });

  it("M28-03 (v0.7.29) (1/2): mixed 19-peer room (1 manager + 17 legacy + 1 modern) continues dispatching queued legacy peers even after modern peer exhausts 3 retries at 12s", () => {
    let simNow = 400_000;
    const sent: Array<{ target?: string; raw: string; msg: { kind: string; transferId?: string } }> = [];
    const qPeer: string[] = [];
    const engHost = new CollabBoardEngine({
      roomId: "r-m2803-mix",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw, target) => {
        sent.push({ target, raw, msg: JSON.parse(raw) as { kind: string; transferId?: string } });
        return true;
      },
      now: () => simNow,
    });
    const helperPeer = new CollabBoardEngine({
      roomId: "r-m2803-mix",
      targetId: "whiteboard",
      localPeerId: "legacy-0",
      localDisplayName: "legacy-0",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw) => { qPeer.push(raw); return true; },
      now: () => simNow,
    });

    // Register 17 legacy peers (capVersion=2) + 1 modern peer (capVersion=3)
    for (let i = 0; i < 17; i += 1) {
      engHost.applyRemotePayload(
        `legacy-${i}`,
        JSON.stringify({
          v: COLLAB_PROTOCOL_VERSION,
          roomId: "r-m2803-mix",
          targetId: "whiteboard",
          boardEpoch: 1,
          opId: `m2803-leg-${i}`,
          seq: 1,
          kind: "collab_hello",
          capVersion: 2,
          encodings: ["json", "compact_v1"],
        })
      );
    }
    engHost.applyRemotePayload(
      "modern-0",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m2803-mix",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: "m2803-mod-0",
        seq: 1,
        kind: "collab_hello",
        capVersion: 3,
        encodings: ["json", "compact_v1"],
        features: ["shape_add_batch_v1"],
      })
    );

    // Seed 5 overflow shapes
    for (let i = 0; i < 2000; i += 1) {
      engHost.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 5; i += 1) {
      helperPeer.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    sent.length = 0;
    qPeer.length = 0;
    engHost.requestSnapshotSync("legacy-0");
    helperPeer.applyRemotePayload("host", sent.shift()!.raw);
    for (const m of qPeer.splice(0)) engHost.applyRemotePayload("legacy-0", m);
    expect(engHost.getTotalOverflowCount()).toBe(5);
    sent.length = 0;
    engHost.clearBoard();
    sent.length = 0;

    // 1. Start mixed restore -> 12 legacy transfers + 5 queued + 1 modern batch
    const res = engHost.restoreOverflowShapesToNewPage();
    expect(res.syncStatus).toBe("pending");
    const wave1Legacy = new Set(sent.filter((s) => s.msg.kind === "snapshot_chunk").map((s) => s.msg.transferId));
    expect(wave1Legacy.size).toBe(12);
    expect(engHost.queuedLegacyFallbackCount).toBe(5);

    // 2. Step through 3s, 6s, 9s, 12s -> modern-0 exhausts 3 retries at 12s, but batch MUST stay pending for legacy peers!
    for (let step = 0; step < 4; step += 1) {
      simNow += 3000;
      engHost.processPendingSyncRecoveries(simNow);
    }
    expect(engHost.pendingRestoreBatchCount).toBe(1);
    expect(engHost.failedRestoreBatchCount).toBe(0);
    expect(engHost.queuedLegacyFallbackCount).toBe(5);

    // 3. At 31s -> first 12 legacy transfers expire -> remaining 5 queued legacy peers MUST dispatch!
    sent.length = 0;
    simNow += 19_000; // total elapsed = 31s
    engHost.processPendingSyncRecoveries(simNow);
    const wave2Legacy = new Set(sent.filter((s) => s.msg.kind === "snapshot_chunk").map((s) => s.msg.transferId));
    expect(wave2Legacy.size).toBe(5);
    expect(engHost.queuedLegacyFallbackCount).toBe(0);

    // 4. At 62s -> batch settles cleanly as failed with 0 queued, 0 pending, and 5 recovery shapes intact!
    simNow += 31_000;
    engHost.processPendingSyncRecoveries(simNow);
    expect(engHost.pendingRestoreBatchCount).toBe(0);
    expect(engHost.failedRestoreBatchCount).toBe(1);
    expect(engHost.queuedLegacyFallbackCount).toBe(0);
    expect(engHost.exportOverflowPackage().shapeCount).toBe(5);
  });

  it("M28-03 (v0.7.29) (2/2): modern peer rejection does not freeze queued legacy peers, and shared retry budget caps mixed deferred + normal NACKs at 3 total retries", () => {
    let simNow = 500_000;
    const sent: Array<{ target?: string; raw: string; msg: { kind: string; transferId?: string; batchId?: string } }> = [];
    const qPeer: string[] = [];
    const engHost = new CollabBoardEngine({
      roomId: "r-m2803-budget",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw, target) => {
        sent.push({ target, raw, msg: JSON.parse(raw) as { kind: string; transferId?: string; batchId?: string } });
        return true;
      },
      now: () => simNow,
    });
    const helperPeer = new CollabBoardEngine({
      roomId: "r-m2803-budget",
      targetId: "whiteboard",
      localPeerId: "legacy-0",
      localDisplayName: "legacy-0",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw) => { qPeer.push(raw); return true; },
      now: () => simNow,
    });

    engHost.applyRemotePayload(
      "legacy-0",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m2803-budget",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: "m2803-b-leg",
        seq: 1,
        kind: "collab_hello",
        capVersion: 2,
        encodings: ["json", "compact_v1"],
      })
    );
    engHost.applyRemotePayload(
      "modern-0",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m2803-budget",
        targetId: "whiteboard",
        boardEpoch: 1,
        opId: "m2803-b-mod",
        seq: 1,
        kind: "collab_hello",
        capVersion: 3,
        encodings: ["json", "compact_v1"],
        features: ["shape_add_batch_v1"],
      })
    );

    for (let i = 0; i < 2000; i += 1) {
      engHost.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 5; i += 1) {
      helperPeer.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    sent.length = 0;
    qPeer.length = 0;
    engHost.requestSnapshotSync("legacy-0");
    helperPeer.applyRemotePayload("host", sent.shift()!.raw);
    for (const m of qPeer.splice(0)) engHost.applyRemotePayload("legacy-0", m);
    sent.length = 0;
    engHost.clearBoard();
    sent.length = 0;

    const res = engHost.restoreOverflowShapesToNewPage();
    expect(res.batchId).toBeTruthy();

    const takeTid = () => {
      const ids = Array.from(new Set(sent.filter((s) => s.msg.kind === "snapshot_chunk").map((s) => s.msg.transferId!)));
      sent.length = 0;
      return ids;
    };
    const t1 = takeTid();
    expect(t1).toHaveLength(1);

    // Modern peer rejects immediately -> batch MUST stay pending while legacy-0 is still active!
    engHost.applyRemotePayload(
      "modern-0",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m2803-budget",
        targetId: "whiteboard",
        boardEpoch: 2,
        opId: "mod-reject-1",
        seq: 2,
        kind: "shape_batch_ack",
        batchId: res.batchId,
        complete: false,
        rejected: true,
        reason: "receiver_shape_limit_overflow",
      })
    );
    expect(engHost.pendingRestoreBatchCount).toBe(1);

    // Mixed NACKs on legacy-0: 2x `missing_key_or_receipt` + 1x `decode_failed` (3 retries total), then 4th MUST stop!
    let curTid = t1[0];
    for (const [idx, reason] of [
      [1, "missing_key_or_receipt"],
      [2, "missing_key_or_receipt"],
      [3, "decode_failed"],
    ] as const) {
      engHost.applyRemotePayload(
        "legacy-0",
        JSON.stringify({
          v: COLLAB_PROTOCOL_VERSION,
          roomId: "r-m2803-budget",
          targetId: "whiteboard",
          boardEpoch: 2,
          opId: `mix-nack-${idx}`,
          seq: 10 + idx,
          kind: "snapshot_ack",
          transferId: curTid,
          complete: false,
          rejected: true,
          reason,
        })
      );
      if (reason === "missing_key_or_receipt") {
        simNow += 2500;
        engHost.processPendingSyncRecoveries(simNow);
      }
      const next = takeTid();
      expect(next, `mixed retry #${idx} (${reason})`).toHaveLength(1);
      curTid = next[0];
    }

    // 4th NACK (`missing_key_or_receipt`) exceeds shared 3-retry ceiling -> stops immediately & settles batch failed!
    engHost.applyRemotePayload(
      "legacy-0",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m2803-budget",
        targetId: "whiteboard",
        boardEpoch: 2,
        opId: "mix-nack-4",
        seq: 14,
        kind: "snapshot_ack",
        transferId: curTid,
        complete: false,
        rejected: true,
        reason: "missing_key_or_receipt",
      })
    );
    simNow += 3000;
    engHost.processPendingSyncRecoveries(simNow);
    expect(takeTid()).toHaveLength(0);
    expect(engHost.pendingRestoreBatchCount).toBe(0);
    expect(engHost.failedRestoreBatchCount).toBe(1);
    expect(engHost.exportOverflowPackage().shapeCount).toBe(5);
  });
  it("FIX-01 / M30-01 (v0.8.0) (1/2): non-manager mixed restore (5 shapes) keeps retrying modern peer at 3s even when legacy single-op send fails", () => {
    let simNow = 600_000;
    let modernChunkAttempts = 0;
    let allowModernSend = false;
    const sent: Array<{ target?: string; raw: string; msg: { kind: string; batchId?: string } }> = [];
    const qPeer: string[] = [];

    const engGuest = new CollabBoardEngine({
      roomId: "r-m3001-5",
      targetId: "whiteboard",
      localPeerId: "guest",
      localDisplayName: "Guest",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw, target) => {
        const msg = JSON.parse(raw) as { kind: string; batchId?: string };
        if (target === "legacy-0" && msg.kind === "shape_add") {
          return false; // Legacy send fails!
        }
        if (target === "modern-0" && msg.kind === "shape_add_batch") {
          modernChunkAttempts += 1;
          if (!allowModernSend) return false; // Initial chunk send fails; retry should succeed!
        }
        sent.push({ target, raw, msg });
        return true;
      },
      now: () => simNow,
    });
    const engHost = new CollabBoardEngine({
      roomId: "r-m3001-5",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw) => { qPeer.push(raw); return true; },
      now: () => simNow,
    });

    // Seed 5 overflow shapes on guest
    for (let i = 0; i < 2000; i += 1) {
      engGuest.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 5; i += 1) {
      engHost.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    sent.length = 0;
    qPeer.length = 0;
    engGuest.requestSnapshotSync("host");
    engHost.applyRemotePayload("guest", sent.shift()!.raw);
    for (const m of qPeer.splice(0)) engGuest.applyRemotePayload("host", m);
    engHost.clearBoard();
    for (const m of qPeer.splice(0)) engGuest.applyRemotePayload("host", m);
    engGuest.handlePeerDisconnected("host");

    // Register 1 modern + 1 legacy peer
    engGuest.applyRemotePayload(
      "modern-0",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m3001-5",
        targetId: "whiteboard",
        boardEpoch: 2,
        opId: "m3001-mod-5",
        seq: 1,
        kind: "collab_hello",
        capVersion: 3,
        encodings: ["json", "compact_v1"],
        features: ["shape_add_batch_v1"],
      })
    );
    engGuest.applyRemotePayload(
      "legacy-0",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m3001-5",
        targetId: "whiteboard",
        boardEpoch: 2,
        opId: "m3001-leg-5",
        seq: 1,
        kind: "collab_hello",
        capVersion: 2,
        encodings: ["json", "compact_v1"],
      })
    );
    sent.length = 0;

    const res = engGuest.restoreOverflowShapesToNewPage();
    expect(res.ok).toBe(true);
    expect(res.syncStatus).toBe("partial_failed");
    expect(engGuest.pendingRestoreBatchCount).toBe(1); // MUST stay pending for modern-0!
    expect(modernChunkAttempts).toBe(1);

    // At 3s, modern-0 becomes sendable -> MUST retry and succeed!
    allowModernSend = true;
    simNow += 3000;
    engGuest.processPendingSyncRecoveries(simNow);
    expect(modernChunkAttempts).toBe(2);

    // When modern-0 ACKs complete -> batch settles as failed (legacy-0 failed) with recovery JSON kept!
    engGuest.applyRemotePayload(
      "modern-0",
      JSON.stringify({
        v: COLLAB_PROTOCOL_VERSION,
        roomId: "r-m3001-5",
        targetId: "whiteboard",
        boardEpoch: 2,
        opId: "m3001-mod-ack",
        seq: 2,
        kind: "shape_batch_ack",
        batchId: res.batchId,
        complete: true,
      })
    );
    expect(engGuest.pendingRestoreBatchCount).toBe(0);
    expect(engGuest.failedRestoreBatchCount).toBe(1);
    expect(engGuest.exportOverflowPackage().shapeCount).toBe(5);
  });

  it("FIX-01 / M30-01 (v0.8.0) (2/2): non-manager mixed restore (101 shapes) keeps retrying modern peer even when legacy peer is unsupported (>100 limit)", () => {
    let simNow = 700_000;
    let modernChunkAttempts = 0;
    const sent: Array<{ target?: string; raw: string }> = [];
    const qPeer: string[] = [];

    const engGuest = new CollabBoardEngine({
      roomId: "r-m3001-101",
      targetId: "whiteboard",
      localPeerId: "guest",
      localDisplayName: "Guest",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw, target) => {
        const msg = JSON.parse(raw) as { kind: string };
        if (target === "modern-0" && msg.kind === "shape_add_batch") {
          modernChunkAttempts += 1;
        }
        sent.push({ target, raw });
        return true;
      },
      now: () => simNow,
    });
    const engHost = new CollabBoardEngine({
      roomId: "r-m3001-101",
      targetId: "whiteboard",
      localPeerId: "host",
      localDisplayName: "Host",
      canPeerAnnotate: () => true,
      canPeerClearAll: (pid) => pid === "host",
      onBroadcast: (raw) => { qPeer.push(raw); return true; },
      now: () => simNow,
    });

    for (let i = 0; i < 2000; i += 1) {
      engGuest.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
    }
    for (let i = 0; i < 101; i += 1) {
      engHost.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    sent.length = 0;
    qPeer.length = 0;
    engGuest.requestSnapshotSync("host");
    engHost.applyRemotePayload("guest", sent.shift()!.raw);
    for (const m of qPeer.splice(0)) engGuest.applyRemotePayload("host", m);
    engHost.clearBoard();
    for (const m of qPeer.splice(0)) engGuest.applyRemotePayload("host", m);
    engGuest.handlePeerDisconnected("host");

    engGuest.applyRemotePayload("modern-0", JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION, roomId: "r-m3001-101", targetId: "whiteboard", boardEpoch: 2,
      opId: "m3001-101-mod", seq: 1, kind: "collab_hello", capVersion: 3, encodings: ["json", "compact_v1"], features: ["shape_add_batch_v1"],
    }));
    engGuest.applyRemotePayload("legacy-0", JSON.stringify({
      v: COLLAB_PROTOCOL_VERSION, roomId: "r-m3001-101", targetId: "whiteboard", boardEpoch: 2,
      opId: "m3001-101-leg", seq: 1, kind: "collab_hello", capVersion: 2, encodings: ["json", "compact_v1"],
    }));

    const res = engGuest.restoreOverflowShapesToNewPage();
    expect(res.syncStatus).toBe("partial_failed");
    expect(res.legacyUpgradeRequired).toBe(true);
    expect(engGuest.pendingRestoreBatchCount).toBe(1);
    const initialAttempts = modernChunkAttempts;
    expect(initialAttempts).toBe(5); // 101 shapes / 25 per chunk = 5 chunks

    // Advance 3s -> modern peer MUST receive retry chunks despite legacy peer failure!
    simNow += 3000;
    engGuest.processPendingSyncRecoveries(simNow);
    expect(modernChunkAttempts).toBe(initialAttempts * 2);
  });

  it("FIX-02 / N30-01 (v0.8.0): partial recovery of spill A preserves ownedSpillSegments so final save/dismiss cleans BOTH spill A and spill B without leaking keys", () => {
    const spillStore = new Map<string, string>();
    const blockedKeys = new Set<string>();
    const adapter = {
      writeSegment: (k: string, v: string) => { spillStore.set(k, v); return true; },
      readSegment: (k: string) => (blockedKeys.has(k) ? null : (spillStore.get(k) ?? null)),
      deleteSegment: (k: string) => { spillStore.delete(k); },
    };

    const mk = (id: string, q: string[], withStorage = false) =>
      new CollabBoardEngine({
        roomId: "r-n3001",
        targetId: "whiteboard",
        localPeerId: id,
        localDisplayName: id,
        canPeerAnnotate: () => true,
        canPeerClearAll: () => false,
        ...(withStorage ? { overflowStorage: adapter } : {}),
        onBroadcast: (w) => { q.push(w); return true; },
      });

    const wA: string[] = [];
    const wB: string[] = [];
    const wC: string[] = [];
    const wD: string[] = [];
    const engA = mk("a", wA, true);
    const engB = mk("b", wB);
    const engC = mk("c", wC);
    const engD = mk("d", wD);

    // 4 peers * 2,000 shapes = 8,000 total -> 2,000 active + 2,000 hot + 2x spill (4,000) = 6,000 overflow!
    for (let i = 0; i < 2000; i += 1) {
      engA.addLocalShape({ tool: "line", color: "#ef4444", width: 0.004, opacity: 1, points: [{ x: 0.1, y: 0.1 }, { x: 0.2, y: 0.2 }] });
      engB.addLocalShape({ tool: "line", color: "#2563eb", width: 0.004, opacity: 1, points: [{ x: 0.3, y: 0.3 }, { x: 0.4, y: 0.4 }] });
      engC.addLocalShape({ tool: "line", color: "#16a34a", width: 0.004, opacity: 1, points: [{ x: 0.5, y: 0.5 }, { x: 0.6, y: 0.6 }] });
      engD.addLocalShape({ tool: "line", color: "#9333ea", width: 0.004, opacity: 1, points: [{ x: 0.7, y: 0.7 }, { x: 0.8, y: 0.8 }] });
    }
    wA.length = 0; wB.length = 0; wC.length = 0; wD.length = 0;
    for (const [peer, pid, pq] of [[engB, "b", wB], [engC, "c", wC], [engD, "d", wD]] as const) {
      wA.length = 0;
      engA.requestSnapshotSync(pid);
      peer.applyRemotePayload("a", wA.shift()!);
      for (const m of pq.splice(0)) engA.applyRemotePayload(pid, m);
    }

    const keys = Array.from(spillStore.keys());
    expect(keys).toHaveLength(2);
    const [keyA, keyB] = keys;

    // 1. Both spill keys temporarily unreadable during cleanup
    blockedKeys.add(keyA);
    blockedKeys.add(keyB);
    const partialPkg = engA.exportOverflowPackage();
    expect(partialPkg.complete).toBe(false);
    expect(partialPkg.unreadableSpillSegments).toHaveLength(2);

    const incompleteEntry = {
      id: "det_n3001",
      targetId: "whiteboard",
      count: 6000,
      json: partialPkg.json,
      complete: false,
      missingCount: 4000,
      pendingSpillSegments: partialPkg.unreadableSpillSegments,
      ownedSpillSegments: partialPkg.unreadableSpillSegments,
      createdAtMs: 1000,
    };
    const unrelatedComplete = {
      id: "det_other",
      targetId: "screen:ok",
      count: 1,
      json: '{"version":1,"format":"meetdx-board-json","shapes":[{"id":"ok"}]}',
      complete: true,
      missingCount: 0,
      createdAtMs: 1001,
    };

    // 2. Recover ONLY spill A while B stays blocked -> save unrelated complete entry
    blockedKeys.delete(keyA);
    const pass1 = partitionDetachedOverflowForSave([incompleteEntry, unrelatedComplete], adapter.readSegment);
    expect(pass1.readyToSave).toHaveLength(1);
    expect(pass1.remainingIncomplete).toHaveLength(1);
    const updatedIncomplete = pass1.remainingIncomplete[0];
    expect(updatedIncomplete.pendingSpillSegments).toHaveLength(1); // Only B pending
    expect(updatedIncomplete.ownedSpillSegments).toHaveLength(2);   // BOTH A and B still owned!
    expect(spillStore.has(keyA)).toBe(true); // Not prematurely deleted!

    // 3. Now B recovers -> final save completes all 6,000 shapes AND cleans BOTH A and B!
    blockedKeys.delete(keyB);
    const pass2 = partitionDetachedOverflowForSave([updatedIncomplete], adapter.readSegment);
    expect(pass2.readyToSave).toHaveLength(1);
    expect((JSON.parse(pass2.readyToSave[0].payload) as { shapes: unknown[] }).shapes).toHaveLength(6000);
    clearDetachedOverflowStorageKeys([pass2.readyToSave[0].original], adapter.deleteSegment, adapter.readSegment);
    expect(spillStore.size).toBe(0);
  });

  it("C30-01 (v0.8.0): loadDetachedOverflowArchivesWithStatus distinguishes transient read_failed from empty storage", () => {
    const prevStorage = (globalThis as { sessionStorage?: unknown }).sessionStorage;
    Object.defineProperty(globalThis, "sessionStorage", {
      configurable: true,
      value: {
        getItem: () => { throw new Error("Transient SecurityError"); },
        setItem: () => {},
        removeItem: () => {},
      },
    });
    try {
      const failRes = loadDetachedOverflowArchivesWithStatus();
      expect(failRes.status).toBe("read_failed");
      expect(failRes.entries).toEqual([]);
      expect(failRes.error).toContain("Transient SecurityError");
    } finally {
      Object.defineProperty(globalThis, "sessionStorage", {
        configurable: true,
        value: prevStorage,
      });
    }
    const emptyRes = loadDetachedOverflowArchivesWithStatus();
    expect(emptyRes.status).toBe("empty");
    expect(emptyRes.entries).toEqual([]);
  });
});
