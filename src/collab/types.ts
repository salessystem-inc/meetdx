export const COLLAB_PROTOCOL_VERSION = 1;
export const COLLAB_CAPABILITY_VERSION = 2;
export const BOARD_EXPORT_FORMAT = "meetdx-board-json";
export const BOARD_EXPORT_VERSION = 1;
/** Ceiling for user-uploaded JSON file imports and legacy v0.7.9 JSON sync */
export const MAX_BOARD_IMPORT_BYTES = 2 * 1024 * 1024; // 2 MiB
/** Ceiling for live P2P chunked snapshot sync (compact_v1) */
export const MAX_SNAPSHOT_TRANSFER_BYTES = 16 * 1024 * 1024; // 16 MiB
export const MAX_SNAPSHOT_CHUNK_BYTES = 24 * 1024; // 24 KiB UTF-8 per chunk (< 64 KiB DC cap after envelope)
export const MAX_SNAPSHOT_CHUNKS = 1024;
export const SNAPSHOT_TRANSFER_TIMEOUT_MS = 15_000;
export const MAX_OPS_PER_BOARD = 2000;
export const MAX_POINTS_PER_STROKE = 512;
export const MAX_TEXT_ITEM_CHARS = 300;
export const MAX_PAGES_PER_WHITEBOARD = 20;

export type SnapshotWireEncoding = "json" | "compact_v1";

export type DrawingTool =
  | "pen"
  | "highlighter"
  | "line"
  | "arrow"
  | "rect"
  | "ellipse"
  | "text"
  | "eraser"
  | "laser";

export type ShapeTool = Exclude<DrawingTool, "eraser" | "laser">;

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface BoardShapeItem {
  id: string;
  pageId: string;
  authorPeerId: string;
  authorName: string;
  tool: ShapeTool;
  color: string;
  width: number;
  opacity: number;
  points: NormalizedPoint[];
  text?: string;
  createdAtMs: number;
  /** Monotonic per-shape revision for deterministic Undo/Redo/Tombstone convergence */
  rev?: number;
  /** P1-01 / P2-01 (v0.7.12): Actor who performed the latest rev/delete mutation */
  lastModifiedByPeerId?: string;
  /** P1-01 / P2-01 (v0.7.12): Origin opId & optional cryptographic proof for relayed provenance */
  originOpId?: string;
  originProof?: string;
  /** Clear generation tuple under which this shape was created */
  boardEpoch?: number;
  boardClearId?: string;
  pageClearEpoch?: number;
  pageClearId?: string;
  deleted?: boolean;
  deletedByPeerId?: string;
}

export interface LaserPointerState {
  peerId: string;
  displayName: string;
  color: string;
  targetId: string;
  pageId: string;
  x: number;
  y: number;
  updatedAtMs: number;
}

export interface WhiteboardPageMeta {
  id: string;
  title: string;
  createdAtMs: number;
  /** P1-02 (v0.7.12): Creator & frontier metadata protecting confirmed existing pages */
  createdByPeerId?: string;
  parentLastPageId?: string;
}

export interface ClearWatermark {
  epoch: number;
  clearId: string;
  /** P2-01 (v0.7.12): Original manager who issued this clear */
  clearByPeerId?: string;
  originProof?: string;
}

/** Persistent tombstone preventing resurrection of deleted pages & their shapes */
export interface PageDeletionTombstone {
  pageId: string;
  deletedByPeerId: string;
  deleteId: string;
  deletedAtMs: number;
  originProof?: string;
}

export interface CollabBoardSnapshot {
  version: typeof BOARD_EXPORT_VERSION;
  format: typeof BOARD_EXPORT_FORMAT;
  targetId: string;
  clearEpoch: number;
  clearId?: string;
  clearByPeerId?: string;
  clearOriginProof?: string;
  pageClearWatermarks?: Record<string, ClearWatermark>;
  deletedPages?: Record<string, PageDeletionTombstone>;
  pages: WhiteboardPageMeta[];
  activePageId: string;
  sharedActivePageRev?: number;
  sharedActivePageClock?: string;
  shapes: BoardShapeItem[];
}

export interface CollabPeerCapabilities {
  capVersion: number;
  encodings: SnapshotWireEncoding[];
}

export type CollabWireMessage =
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "collab_hello";
      capVersion: number;
      encodings: SnapshotWireEncoding[];
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      boardClearId?: string;
      pageClearEpoch?: number;
      pageClearId?: string;
      opId: string;
      seq: number;
      kind: "shape_add";
      shape: BoardShapeItem;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      boardClearId?: string;
      opId: string;
      seq: number;
      kind: "shape_set_deleted";
      shapeId: string;
      deleted: boolean;
      shapeRev?: number;
      originProof?: string;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      clearId?: string;
      clearByPeerId?: string;
      originProof?: string;
      opId: string;
      seq: number;
      kind: "board_clear";
      pageId?: string;
      pageClearEpoch?: number;
      pageClearId?: string;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      clearId?: string;
      opId: string;
      seq: number;
      kind: "board_replace";
      snapshot: CollabBoardSnapshot;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "page_add";
      page: WhiteboardPageMeta;
      switchToPage?: boolean;
      pageNavRev?: number;
      pageNavClock?: string;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "page_select";
      pageId: string;
      pageNavRev?: number;
      pageNavClock?: string;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "page_delete";
      pageId: string;
      deleteId?: string;
      originProof?: string;
      nextActivePageId: string;
      pageNavRev?: number;
      pageNavClock?: string;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "laser";
      pageId: string;
      x: number;
      y: number;
      color: string;
      displayName: string;
      active: boolean;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "snapshot_request";
      syncRequestId?: string;
      capVersion?: number;
      encodings?: SnapshotWireEncoding[];
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "snapshot_state";
      inReplyToRequestId?: string;
      snapshot: CollabBoardSnapshot;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "snapshot_chunk";
      transferId: string;
      inReplyToRequestId?: string;
      isBoardReplace?: boolean;
      encoding?: SnapshotWireEncoding;
      chunkIndex: number;
      totalChunks: number;
      totalBytes: number;
      data: string;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "snapshot_ack";
      transferId: string;
      inReplyToRequestId?: string;
      complete: boolean;
      rejected?: boolean;
      reason?: string;
      missingIndices?: number[];
    };

export interface ContentRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
