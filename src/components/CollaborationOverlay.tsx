import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  COLLAB_COLOR_PRESETS,
  COLLAB_WIDTH_PRESETS,
  clientPointToNormalized,
  computeContainedContentRect,
  renderBoardToCanvas,
  utf8ByteLength,
  type CollabBoardEngine,
} from "../collab/collabBoardEngine";
import { MAX_BOARD_IMPORT_BYTES, type BoardShapeItem, type DrawingTool, type NormalizedPoint, type ShapeTool } from "../collab/types";
import type { MessageKey } from "../i18n/messages";

type TranslateFn = (key: MessageKey, params?: Record<string, string | number>) => string;

export interface CollaborationOverlayProps {
  mode: "screen_annotation" | "whiteboard";
  engine: CollabBoardEngine;
  revision: number;
  canAnnotate: boolean;
  canClearAll: boolean;
  interactive: boolean;
  contentAspectWidth?: number;
  contentAspectHeight?: number;
  t: TranslateFn;
  onClose?: () => void;
  onNotice?: (msg: string) => void;
}

const TOOL_LIST: Array<{ id: DrawingTool; key: MessageKey; shortcut: string }> = [
  { id: "pen", key: "collabToolPen", shortcut: "P" },
  { id: "highlighter", key: "collabToolHighlighter", shortcut: "H" },
  { id: "line", key: "collabToolLine", shortcut: "L" },
  { id: "arrow", key: "collabToolArrow", shortcut: "A" },
  { id: "rect", key: "collabToolRect", shortcut: "R" },
  { id: "ellipse", key: "collabToolEllipse", shortcut: "O" },
  { id: "text", key: "collabToolText", shortcut: "T" },
  { id: "eraser", key: "collabToolEraser", shortcut: "E" },
  { id: "laser", key: "collabToolLaser", shortcut: "K" },
];

export const CollaborationOverlay: React.FC<CollaborationOverlayProps> = ({
  mode,
  engine,
  revision,
  canAnnotate,
  canClearAll,
  interactive,
  contentAspectWidth = 16,
  contentAspectHeight = 9,
  t,
  onClose,
  onNotice,
}) => {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const [tool, setTool] = useState<DrawingTool>("pen");
  const [color, setColor] = useState<string>(COLLAB_COLOR_PRESETS[0]);
  const [strokeWidth, setStrokeWidth] = useState<number>(COLLAB_WIDTH_PRESETS[1].value);
  const [opacity, setOpacity] = useState<number>(1);
  const [draftShape, setDraftShape] = useState<BoardShapeItem | null>(null);
  const [textInputState, setTextInputState] = useState<{
    pt: NormalizedPoint;
    px: number;
    py: number;
    value: string;
  } | null>(null);
  const drawingPointsRef = useRef<NormalizedPoint[]>([]);
  const pointerActiveRef = useRef(false);

  const getContentRect = useCallback(() => {
    const el = containerRef.current;
    if (!el) return { x: 0, y: 0, width: 640, height: 360 };
    const rect = el.getBoundingClientRect();
    if (mode === "whiteboard") {
      return { x: 0, y: 0, width: rect.width, height: rect.height };
    }
    return computeContainedContentRect(
      rect.width,
      rect.height,
      contentAspectWidth,
      contentAspectHeight
    );
  }, [mode, contentAspectWidth, contentAspectHeight]);

  const redraw = useCallback(() => {
    const canvas = canvasRef.current;
    const container = containerRef.current;
    if (!canvas || !container) return;
    const rect = container.getBoundingClientRect();
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const targetW = Math.max(1, Math.round(rect.width * dpr));
    const targetH = Math.max(1, Math.round(rect.height * dpr));
    if (canvas.width !== targetW || canvas.height !== targetH) {
      canvas.width = targetW;
      canvas.height = targetH;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, rect.width, rect.height);

    const contentRect = getContentRect();
    const shapes = engine.getVisibleShapes();
    const allToDraw = draftShape ? [...shapes, draftShape] : shapes;
    renderBoardToCanvas(ctx, contentRect, allToDraw, engine.getActiveLasers(), {
      pageId: engine.currentActivePageId,
      backgroundFill: mode === "whiteboard" ? "#ffffff" : null,
    });
  }, [engine, draftShape, getContentRect, mode]);

  useEffect(() => {
    redraw();
  }, [redraw, revision]);

  // Periodically fade ephemeral lasers ONLY while lasers exist (low-CPU!)
  useEffect(() => {
    if (engine.getActiveLasers().length === 0) return;
    const timer = window.setInterval(() => redraw(), 120);
    return () => window.clearInterval(timer);
  }, [engine, revision, redraw]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => redraw());
    ro.observe(el);
    return () => ro.disconnect();
  }, [redraw]);

  // Accessible keyboard shortcuts (never steals keys while typing in an input/textarea!)
  useEffect(() => {
    if (!interactive || !canAnnotate) return;
    const onKeyDown = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === "INPUT" ||
          target.tagName === "TEXTAREA" ||
          target.tagName === "SELECT" ||
          target.isContentEditable)
      ) {
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "z") {
        ev.preventDefault();
        if (ev.shiftKey) engine.redoSelf();
        else engine.undoSelf();
        return;
      }
      if ((ev.ctrlKey || ev.metaKey) && ev.key.toLowerCase() === "y") {
        ev.preventDefault();
        engine.redoSelf();
        return;
      }
      const upper = ev.key.toUpperCase();
      const matched = TOOL_LIST.find((item) => item.shortcut === upper);
      if (matched && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        setTool(matched.id);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [interactive, canAnnotate, engine]);

  const toNormalized = (ev: React.PointerEvent<HTMLCanvasElement>): NormalizedPoint | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    return clientPointToNormalized(ev.clientX - rect.left, ev.clientY - rect.top, getContentRect());
  };

  const handlePointerDown = (ev: React.PointerEvent<HTMLCanvasElement>) => {
    if (!interactive || !canAnnotate) return;
    const pt = toNormalized(ev);
    if (!pt) return;

    if (tool === "text") {
      const rect = canvasRef.current?.getBoundingClientRect();
      setTextInputState({
        pt,
        px: rect ? ev.clientX - rect.left : 40,
        py: rect ? ev.clientY - rect.top : 40,
        value: "",
      });
      return;
    }

    ev.currentTarget.setPointerCapture?.(ev.pointerId);
    pointerActiveRef.current = true;

    if (tool === "laser") {
      engine.moveLocalLaser(pt, color);
      return;
    }

    if (tool === "eraser") {
      const hit = engine.findShapeAtPoint(pt);
      if (hit) {
        void engine.eraseShapeByIdAuthorized(hit.id).then((res) => {
          if (!res.ok && res.error) onNotice?.(`${t("collabManagerAuthFailed")} (${res.error})`);
        });
      }
      return;
    }

    drawingPointsRef.current = [pt];
    setDraftShape({
      id: "__draft__",
      pageId: engine.currentActivePageId,
      authorPeerId: "self",
      authorName: "",
      tool: tool as ShapeTool,
      color,
      width: strokeWidth,
      opacity,
      points: [pt],
      createdAtMs: Date.now(),
    });
  };

  const handlePointerMove = (ev: React.PointerEvent<HTMLCanvasElement>) => {
    if (!interactive || !canAnnotate || !pointerActiveRef.current) return;
    const pt = toNormalized(ev);
    if (!pt) return;

    if (tool === "laser") {
      engine.moveLocalLaser(pt, color);
      return;
    }
    if (tool === "eraser") {
      const hit = engine.findShapeAtPoint(pt);
      if (hit) {
        void engine.eraseShapeByIdAuthorized(hit.id).then((res) => {
          if (!res.ok && res.error) onNotice?.(`${t("collabManagerAuthFailed")} (${res.error})`);
        });
      }
      return;
    }
    if (tool === "pen" || tool === "highlighter") {
      if (drawingPointsRef.current.length < 480) {
        drawingPointsRef.current = [...drawingPointsRef.current, pt];
      }
    } else {
      drawingPointsRef.current = [drawingPointsRef.current[0] ?? pt, pt];
    }
    setDraftShape((prev) => (prev ? { ...prev, points: drawingPointsRef.current } : null));
  };

  const handlePointerUp = () => {
    if (!pointerActiveRef.current) return;
    pointerActiveRef.current = false;
    if (tool === "laser") {
      engine.moveLocalLaser(null, color);
      return;
    }
    if (tool === "eraser" || tool === "text") return;
    const pts = drawingPointsRef.current;
    drawingPointsRef.current = [];
    setDraftShape(null);
    if (pts.length > 0) {
      engine.addLocalShape({
        tool: tool as ShapeTool,
        color,
        width: strokeWidth,
        opacity,
        points: pts,
      });
    }
  };

  const commitTextShape = () => {
    if (!textInputState) return;
    const clean = textInputState.value.trim();
    if (clean) {
      engine.addLocalShape({
        tool: "text",
        color,
        width: strokeWidth,
        opacity,
        points: [textInputState.pt],
        text: clean,
      });
    }
    setTextInputState(null);
  };

  const handleExportPng = () => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const url = canvas.toDataURL("image/png");
    const a = document.createElement("a");
    a.href = url;
    a.download = `meetdx_${mode}_${Date.now()}.png`;
    a.click();
    onNotice?.(t("collabExportedPng"));
  };

  const handleExportJson = () => {
    const json = engine.exportJsonString();
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `meetdx_whiteboard_${Date.now()}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    if (utf8ByteLength(json) > MAX_BOARD_IMPORT_BYTES) {
      onNotice?.(t("collabExportedJsonLargeWarning"));
    } else {
      onNotice?.(t("collabExportedJson"));
    }
  };

  const handleExportOverflowJson = () => {
    const pkg = engine.exportOverflowPackage();
    // M22-01 (v0.7.23): NEVER mark saved or show success notice if any spilled segment was unreadable!
    if (!pkg.complete) {
      onNotice?.(t("collabExportOverflowIncomplete", { missing: pkg.missingCount }));
      return;
    }
    const blob = new Blob([pkg.json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `meetdx_whiteboard_archived_${Date.now()}.json`;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 5000);
    engine.markOverflowExported();
    if (pkg.exceedsImportLimit) {
      onNotice?.(t("collabExportedOverflowLargeWarning"));
    } else {
      onNotice?.(t("collabExportedOverflow"));
    }
  };

  const handleRestoreOverflow = () => {
    const res = engine.restoreOverflowShapesToNewPage();
    if (res.ok) {
      // M24-02 (v0.7.25): Never overwrite failure/upgrade notices with a generic success toast!
      if (res.syncStatus === "failed" || res.syncStatus === "partial_failed") {
        onNotice?.(
          res.legacyUpgradeRequired
            ? t("collabRestoredLocalLegacyUpgradeRequired", { count: res.restoredCount })
            : t("collabRestoredLocalSyncFailed", { count: res.restoredCount })
        );
      } else if (res.syncStatus === "dispatched_unconfirmed") {
        onNotice?.(t("collabRestoredLegacyUnconfirmed", { count: res.restoredCount }));
      } else {
        onNotice?.(t("collabRestoredOverflow", { count: res.restoredCount }));
      }
    } else if (res.error) {
      onNotice?.(res.error);
    }
  };

  const handleImportJsonFile = async (ev: React.ChangeEvent<HTMLInputElement>) => {
    const file = ev.target.files?.[0];
    ev.target.value = "";
    if (!file) return;
    const text = await file.text();
    const res = await engine.importJsonStringAuthorized(text);
    if (res.ok) {
      onNotice?.(t("collabImportedJson", { count: res.shapeCount }));
    } else {
      onNotice?.(`${t("collabImportFailed")}: ${res.error}`);
    }
  };

  const handleClearAll = async () => {
    if (!canClearAll) return;
    if (!window.confirm(t("collabClearConfirm"))) return;
    const res = await engine.clearBoardAuthorized(
      mode === "whiteboard" ? engine.currentActivePageId : undefined
    );
    if (!res.ok) {
      onNotice?.(`${t("collabManagerAuthFailed")}${res.error ? ` (${res.error})` : ""}`);
    }
  };

  const pages = engine.currentPages;
  const activePageId = engine.currentActivePageId;
  // M24-01 (v0.7.25): Show recovery Save UI whenever archived overflow OR pending/failed restore batches exist!
  const recoveryStatus =
    typeof engine.getOverflowRecoveryStatus === "function"
      ? engine.getOverflowRecoveryStatus()
      : {
          archivedCount: engine.getTotalOverflowCount(),
          pendingRestoreCount: 0,
          failedRestoreCount: 0,
          recoverableCount: engine.getTotalOverflowCount(),
          hasUnsavedOverflow: Boolean(engine.hasUnsavedOverflow),
          canRestore: engine.getTotalOverflowCount() > 0,
          hasPendingOrFailed:
            (engine.failedRestoreBatchCount ?? 0) > 0 ||
            (engine.pendingRestoreBatchCount ?? 0) > 0,
        };
  const showRecoveryBar =
    recoveryStatus.recoverableCount > 0 ||
    recoveryStatus.hasUnsavedOverflow ||
    recoveryStatus.hasPendingOrFailed;
  const recoveryBadgeText =
    recoveryStatus.archivedCount > 0 && recoveryStatus.failedRestoreCount > 0
      ? t("collabOverflowBannerWithFailed", {
          archived: recoveryStatus.archivedCount,
          failed: recoveryStatus.failedRestoreCount,
        })
      : recoveryStatus.archivedCount > 0
        ? t("collabOverflowBanner", { count: recoveryStatus.archivedCount })
        : recoveryStatus.failedRestoreCount > 0
          ? t("collabRecoveryFailedOnlyBanner", { count: recoveryStatus.failedRestoreCount })
          : recoveryStatus.pendingRestoreCount > 0
            ? t("collabRecoveryPendingBanner", { count: recoveryStatus.pendingRestoreCount })
            : t("collabRecoveryFailedGenericBanner");

  return (
    <div
      className={`collab-surface collab-surface--${mode}`}
      data-testid={mode === "whiteboard" ? "whiteboard-panel" : "screen-annotation-overlay"}
      data-shape-count={String(engine.getVisibleShapes().length)}
    >
      {interactive && (
        <div
          className="collab-toolbar"
          role="toolbar"
          aria-label={mode === "whiteboard" ? t("whiteboardTitle") : t("annotateTitle")}
          data-testid={mode === "whiteboard" ? "whiteboard-toolbar" : "annotation-toolbar"}
        >
          <div className="collab-toolbar-group">
            {TOOL_LIST.map((item) => (
              <button
                key={item.id}
                type="button"
                className={`small-btn${tool === item.id ? " primary" : ""}`}
                aria-pressed={tool === item.id}
                disabled={!canAnnotate}
                data-testid={`collab-tool-${item.id}`}
                title={`${t(item.key)} (${item.shortcut})`}
                onClick={() => setTool(item.id)}
              >
                {t(item.key)}
              </button>
            ))}
          </div>

          <div className="collab-toolbar-group">
            {COLLAB_COLOR_PRESETS.map((c) => (
              <button
                key={c}
                type="button"
                className={`collab-color-swatch${color === c ? " is-selected" : ""}`}
                style={{ backgroundColor: c }}
                aria-label={c}
                aria-pressed={color === c}
                disabled={!canAnnotate}
                onClick={() => setColor(c)}
              />
            ))}
            <select
              aria-label={t("collabStrokeWidthLabel")}
              className="collab-select"
              value={String(strokeWidth)}
              disabled={!canAnnotate}
              onChange={(e) => setStrokeWidth(Number(e.target.value))}
            >
              {COLLAB_WIDTH_PRESETS.map((w) => (
                <option key={w.labelKey} value={String(w.value)}>
                  {w.labelKey === "thin"
                    ? t("collabWidthThin")
                    : w.labelKey === "medium"
                      ? t("collabWidthMedium")
                      : t("collabWidthThick")}
                </option>
              ))}
            </select>
            <input
              type="range"
              aria-label={t("collabOpacityLabel")}
              min="0.2"
              max="1"
              step="0.1"
              value={opacity}
              disabled={!canAnnotate}
              style={{ width: 64 }}
              onChange={(e) => setOpacity(Number(e.target.value))}
            />
          </div>

          <div className="collab-toolbar-group">
            <button
              type="button"
              className="small-btn"
              data-testid="collab-undo-btn"
              disabled={!canAnnotate || !engine.canUndo}
              onClick={() => engine.undoSelf()}
            >
              {t("collabUndo")}
            </button>
            <button
              type="button"
              className="small-btn"
              data-testid="collab-redo-btn"
              disabled={!canAnnotate || !engine.canRedo}
              onClick={() => engine.redoSelf()}
            >
              {t("collabRedo")}
            </button>
            {canClearAll && (
              <button
                type="button"
                className="small-btn"
                data-testid="collab-clear-btn"
                onClick={() => void handleClearAll()}
              >
                {t("collabClearAll")}
              </button>
            )}
            <button
              type="button"
              className="small-btn"
              data-testid="collab-export-png-btn"
              onClick={handleExportPng}
            >
              {t("collabSavePng")}
            </button>
            {mode === "whiteboard" && (
              <>
                <button
                  type="button"
                  className="small-btn"
                  data-testid="collab-export-json-btn"
                  onClick={handleExportJson}
                >
                  {t("collabSaveJson")}
                </button>
                <button
                  type="button"
                  className="small-btn"
                  data-testid="collab-import-json-btn"
                  disabled={!canClearAll}
                  onClick={() => importInputRef.current?.click()}
                >
                  {t("collabLoadJson")}
                </button>
                <input
                  ref={importInputRef}
                  type="file"
                  accept="application/json,.json"
                  style={{ display: "none" }}
                  onChange={(e) => void handleImportJsonFile(e)}
                />
              </>
            )}
            {onClose && (
              <button
                type="button"
                className="small-btn"
                data-testid={mode === "whiteboard" ? "whiteboard-close-btn" : "annotation-close-btn"}
                onClick={onClose}
              >
                {t("close")}
              </button>
            )}
          </div>

          {mode === "whiteboard" && (
            <div className="collab-toolbar-group" data-testid="whiteboard-pages-bar">
              {pages.map((p, idx) => (
                <button
                  key={p.id}
                  type="button"
                  className={`small-btn${p.id === activePageId ? " primary" : ""}`}
                  onClick={() => engine.selectPage(p.id, true)}
                >
                  {idx + 1}
                </button>
              ))}
              {canAnnotate && (
                <button
                  type="button"
                  className="small-btn"
                  data-testid="whiteboard-add-page-btn"
                  onClick={() => engine.addPage()}
                >
                  + {t("collabAddPage")}
                </button>
              )}
              {canClearAll && pages.length > 1 && (
                <button
                  type="button"
                  className="small-btn"
                  data-testid="whiteboard-delete-page-btn"
                  onClick={() => {
                    void engine.deletePageAuthorized(activePageId).then((res) => {
                      if (!res.ok) {
                        onNotice?.(`${t("collabManagerAuthFailed")}${res.error ? ` (${res.error})` : ""}`);
                      }
                    });
                  }}
                >
                  {t("collabDeletePage")}
                </button>
              )}
              <button
                type="button"
                className={`small-btn${engine.isFollowingSharedPage ? " primary" : ""}`}
                data-testid="collab-follow-page-btn"
                aria-pressed={engine.isFollowingSharedPage}
                onClick={() => engine.setFollowSharedPage(!engine.isFollowingSharedPage)}
              >
                {engine.isFollowingSharedPage ? t("collabFollowPageOn") : t("collabFollowPageOff")}
              </button>
            </div>
          )}

          {showRecoveryBar && (
            <div className="collab-toolbar-group" data-testid="collab-overflow-bar">
              <span className="collab-readonly-badge" data-testid="collab-overflow-count">
                {recoveryBadgeText}
              </span>
              <button
                type="button"
                className="small-btn primary"
                data-testid="collab-export-overflow-btn"
                onClick={handleExportOverflowJson}
              >
                {t("collabSaveOverflowBtn")}
              </button>
              {canAnnotate && (
                <button
                  type="button"
                  className="small-btn"
                  data-testid="collab-restore-overflow-btn"
                  disabled={!recoveryStatus.canRestore}
                  onClick={handleRestoreOverflow}
                >
                  {t("collabRestoreOverflowBtn")}
                </button>
              )}
            </div>
          )}
          {!canAnnotate && (
            <span className="collab-readonly-badge" data-testid="collab-readonly-badge">
              {t("collabReadOnlyNotice")}
            </span>
          )}
        </div>
      )}

      <div ref={containerRef} className="collab-canvas-host">
        <canvas
          ref={canvasRef}
          className={`collab-canvas${interactive && canAnnotate ? " is-interactive" : ""}`}
          data-testid={mode === "whiteboard" ? "whiteboard-canvas" : "annotation-canvas"}
          style={{ touchAction: interactive && canAnnotate ? "none" : "auto" }}
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
        />
        {textInputState && (
          <div
            className="collab-text-popover"
            style={{ left: Math.max(8, textInputState.px), top: Math.max(8, textInputState.py) }}
          >
            <input
              autoFocus
              data-testid="collab-text-input"
              value={textInputState.value}
              maxLength={300}
              placeholder={t("collabTextPlaceholder")}
              onChange={(e) =>
                setTextInputState((prev) => (prev ? { ...prev, value: e.target.value } : null))
              }
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitTextShape();
                } else if (e.key === "Escape") {
                  setTextInputState(null);
                }
              }}
            />
            <button type="button" className="small-btn primary" onClick={commitTextShape}>
              OK
            </button>
          </div>
        )}
      </div>
    </div>
  );
};
