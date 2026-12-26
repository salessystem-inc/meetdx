export const COLLAB_PROTOCOL_VERSION = 1;
export const BOARD_EXPORT_FORMAT = "meetdx-board-json";
export const BOARD_EXPORT_VERSION = 1;
export const MAX_BOARD_IMPORT_BYTES = 2 * 1024 * 1024;
export const MAX_OPS_PER_BOARD = 2000;
export const MAX_POINTS_PER_STROKE = 512;
export const MAX_TEXT_ITEM_CHARS = 300;
export const MAX_PAGES_PER_WHITEBOARD = 20;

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
}

export interface CollabBoardSnapshot {
  version: typeof BOARD_EXPORT_VERSION;
  format: typeof BOARD_EXPORT_FORMAT;
  targetId: string;
  clearEpoch: number;
  pages: WhiteboardPageMeta[];
  activePageId: string;
  shapes: BoardShapeItem[];
}

export type CollabWireMessage =
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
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
      opId: string;
      seq: number;
      kind: "shape_set_deleted";
      shapeId: string;
      deleted: boolean;
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "board_clear";
      pageId?: string;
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
    }
  | {
      v: typeof COLLAB_PROTOCOL_VERSION;
      roomId: string;
      targetId: string;
      boardEpoch: number;
      opId: string;
      seq: number;
      kind: "snapshot_state";
      snapshot: CollabBoardSnapshot;
    };

export interface ContentRect {
  x: number;
  y: number;
  width: number;
  height: number;
}
