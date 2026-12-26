import { renderBoardToCanvas } from "../collab/collabBoardEngine";
import type { BoardShapeItem, LaserPointerState } from "../collab/types";

export type CompositeQualityPresetId = "low" | "standard" | "high";

export interface CompositeQualityPreset {
  id: CompositeQualityPresetId;
  width: number;
  height: number;
  fps: number;
  videoBitsPerSecond: number;
  audioBitsPerSecond: number;
}

export const COMPOSITE_QUALITY_PRESETS: Record<CompositeQualityPresetId, CompositeQualityPreset> = {
  low: {
    id: "low",
    width: 960,
    height: 540,
    fps: 15,
    videoBitsPerSecond: 1_200_000,
    audioBitsPerSecond: 64_000,
  },
  standard: {
    id: "standard",
    width: 1280,
    height: 720,
    fps: 24,
    videoBitsPerSecond: 2_500_000,
    audioBitsPerSecond: 96_000,
  },
  high: {
    id: "high",
    width: 1920,
    height: 1080,
    fps: 30,
    videoBitsPerSecond: 4_500_000,
    audioBitsPerSecond: 128_000,
  },
};

export interface SupportedRecordingFormat {
  mimeType: string;
  extension: "webm" | "mp4";
  label: string;
}

const CANDIDATE_FORMATS: SupportedRecordingFormat[] = [
  { mimeType: "video/webm;codecs=vp9,opus", extension: "webm", label: "WebM (VP9 + Opus)" },
  { mimeType: "video/webm;codecs=vp8,opus", extension: "webm", label: "WebM (VP8 + Opus)" },
  { mimeType: "video/webm", extension: "webm", label: "WebM (Default)" },
  { mimeType: "video/mp4;codecs=avc1.42E01E,mp4a.40.2", extension: "mp4", label: "MP4 (H.264 + AAC)" },
  { mimeType: "video/mp4", extension: "mp4", label: "MP4 (Default)" },
];

export function getSupportedRecordingFormats(): SupportedRecordingFormat[] {
  if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
    return [];
  }
  return CANDIDATE_FORMATS.filter((fmt) => {
    try {
      return MediaRecorder.isTypeSupported(fmt.mimeType);
    } catch {
      return false;
    }
  });
}

export interface CompositeParticipantInput {
  peerId: string;
  displayName: string;
  videoStream: MediaStream | null;
  audioStream: MediaStream | null;
  videoMuted: boolean;
  audioMuted: boolean;
  isActiveSpeaker?: boolean;
}

export interface CompositeSceneInput {
  participants: CompositeParticipantInput[];
  screenStream: MediaStream | null;
  screenLabel?: string;
  screenAnnotations?: {
    shapes: BoardShapeItem[];
    lasers: LaserPointerState[];
    pageId?: string;
  } | null;
  whiteboard?: {
    open: boolean;
    shapes: BoardShapeItem[];
    lasers: LaserPointerState[];
    pageId?: string;
  } | null;
}

export interface CompositeTileBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * P2-05 (v0.7.6): Scales layout dynamically to include ALL participants up to 32+ (server max_peers)
 * without silently truncating participant video tiles at 6 or 12!
 */
export function computeCompositeLayout(
  canvasWidth: number,
  canvasHeight: number,
  participantCount: number,
  hasPrimaryContent: boolean
): { primaryBox: CompositeTileBox | null; participantBoxes: CompositeTileBox[] } {
  const safeCount = Math.max(0, Math.floor(participantCount));
  const pad = safeCount > 16 ? 4 : safeCount > 8 ? 6 : 10;

  if (hasPrimaryContent) {
    const stripCols = safeCount <= 6 ? 1 : safeCount <= 16 ? 2 : safeCount <= 27 ? 3 : 4;
    const stripRatio = stripCols === 1 ? 0.24 : stripCols === 2 ? 0.30 : stripCols === 3 ? 0.36 : 0.42;
    const stripW = safeCount > 0 ? Math.round(canvasWidth * stripRatio) : 0;
    const primaryBox: CompositeTileBox = {
      x: pad,
      y: pad,
      width: Math.max(64, canvasWidth - stripW - pad * (stripW > 0 ? 3 : 2)),
      height: Math.max(64, canvasHeight - pad * 2),
    };
    const participantBoxes: CompositeTileBox[] = [];
    if (safeCount > 0 && stripW > 0) {
      const stripRows = Math.ceil(safeCount / stripCols);
      const cellW = Math.max(24, Math.floor((stripW - pad * (stripCols - 1)) / stripCols));
      const cellH = Math.max(24, Math.floor((canvasHeight - pad * (stripRows + 1)) / stripRows));
      const baseX = primaryBox.x + primaryBox.width + pad;
      for (let i = 0; i < safeCount; i += 1) {
        const col = i % stripCols;
        const row = Math.floor(i / stripCols);
        participantBoxes.push({
          x: baseX + col * (cellW + pad),
          y: pad + row * (cellH + pad),
          width: cellW,
          height: cellH,
        });
      }
    }
    return { primaryBox, participantBoxes };
  }

  const count = Math.max(1, safeCount);
  const cols = Math.ceil(Math.sqrt(count));
  const rows = Math.ceil(count / cols);
  const cellW = Math.max(24, Math.floor((canvasWidth - pad * (cols + 1)) / cols));
  const cellH = Math.max(24, Math.floor((canvasHeight - pad * (rows + 1)) / rows));
  const participantBoxes: CompositeTileBox[] = [];
  for (let i = 0; i < count; i += 1) {
    const col = i % cols;
    const row = Math.floor(i / cols);
    participantBoxes.push({
      x: pad + col * (cellW + pad),
      y: pad + row * (cellH + pad),
      width: cellW,
      height: cellH,
    });
  }
  return { primaryBox: null, participantBoxes };
}

export class MeetingCompositeSource {
  private readonly preset: CompositeQualityPreset;
  private readonly getScene: () => CompositeSceneInput;

  private canvas: HTMLCanvasElement | null = null;
  private ctx: CanvasRenderingContext2D | null = null;
  private audioCtx: AudioContext | null = null;
  private audioDest: MediaStreamAudioDestinationNode | null = null;
  private audioNodesByTrackId = new Map<
    string,
    { source: MediaStreamAudioSourceNode; gain: GainNode; track: MediaStreamTrack }
  >();
  private videoElsByStreamId = new Map<string, HTMLVideoElement>();
  private renderTimer: ReturnType<typeof setInterval> | null = null;
  private frameTick = 0;
  private outputStream: MediaStream | null = null;
  private disposed = false;

  constructor(presetId: CompositeQualityPresetId, getScene: () => CompositeSceneInput) {
    this.preset = COMPOSITE_QUALITY_PRESETS[presetId] ?? COMPOSITE_QUALITY_PRESETS.standard;
    this.getScene = getScene;
  }

  public get qualityPreset(): CompositeQualityPreset {
    return this.preset;
  }

  public start(): MediaStream {
    if (this.disposed) throw new Error("MeetingCompositeSource has already been disposed.");
    if (this.outputStream) return this.outputStream;
    if (typeof document === "undefined") {
      throw new Error("Composite recording requires a browser DOM canvas environment.");
    }

    const canvas = document.createElement("canvas");
    canvas.width = this.preset.width;
    canvas.height = this.preset.height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Failed to create 2D canvas context for composite recording.");
    this.canvas = canvas;
    this.ctx = ctx;

    const outTracks: MediaStreamTrack[] = [];
    const canvasStream = canvas.captureStream(this.preset.fps);
    for (const vt of canvasStream.getVideoTracks()) {
      outTracks.push(vt);
    }

    if (typeof AudioContext !== "undefined") {
      try {
        const audioCtx = new AudioContext();
        const dest = audioCtx.createMediaStreamDestination();
        this.audioCtx = audioCtx;
        this.audioDest = dest;
        const silentOsc = audioCtx.createOscillator();
        const silentGain = audioCtx.createGain();
        silentGain.gain.value = 0;
        silentOsc.connect(silentGain);
        silentGain.connect(dest);
        silentOsc.start();
        for (const at of dest.stream.getAudioTracks()) {
          outTracks.push(at);
        }
      } catch {
        // Video-only fallback if AudioContext unavailable
      }
    }

    this.outputStream = new MediaStream(outTracks);
    this.renderFrame();
    const intervalMs = Math.max(16, Math.round(1000 / this.preset.fps));
    this.renderTimer = setInterval(() => this.renderFrame(), intervalMs);
    return this.outputStream;
  }

  private getOrCreateVideoEl(stream: MediaStream): HTMLVideoElement {
    let el = this.videoElsByStreamId.get(stream.id);
    if (!el) {
      el = document.createElement("video");
      el.muted = true;
      el.playsInline = true;
      el.autoplay = true;
      el.srcObject = stream;
      void el.play().catch(() => {});
      this.videoElsByStreamId.set(stream.id, el);
    } else if (el.srcObject !== stream) {
      el.srcObject = stream;
      void el.play().catch(() => {});
    }
    return el;
  }

  private syncAudioTracks(scene: CompositeSceneInput): void {
    const audioCtx = this.audioCtx;
    const dest = this.audioDest;
    if (!audioCtx || !dest) return;

    const wantedTracks = new Map<string, { track: MediaStreamTrack; muted: boolean }>();
    for (const p of scene.participants) {
      if (!p.audioStream) continue;
      for (const at of p.audioStream.getAudioTracks()) {
        if (at.readyState === "live" && at.id) {
          wantedTracks.set(at.id, { track: at, muted: p.audioMuted || !at.enabled });
        }
      }
    }
    if (scene.screenStream) {
      for (const at of scene.screenStream.getAudioTracks()) {
        if (at.readyState === "live" && at.id && !wantedTracks.has(at.id)) {
          wantedTracks.set(at.id, { track: at, muted: !at.enabled });
        }
      }
    }

    for (const [tid, node] of Array.from(this.audioNodesByTrackId.entries())) {
      if (!wantedTracks.has(tid) || node.track.readyState !== "live") {
        try {
          node.source.disconnect();
          node.gain.disconnect();
        } catch {
          // ignore
        }
        this.audioNodesByTrackId.delete(tid);
      }
    }

    for (const [tid, info] of wantedTracks.entries()) {
      let node = this.audioNodesByTrackId.get(tid);
      if (!node) {
        try {
          const singleStream = new MediaStream([info.track]);
          const source = audioCtx.createMediaStreamSource(singleStream);
          const gain = audioCtx.createGain();
          gain.gain.value = info.muted ? 0 : 1;
          source.connect(gain);
          gain.connect(dest);
          node = { source, gain, track: info.track };
          this.audioNodesByTrackId.set(tid, node);
        } catch {
          // ignore
        }
      } else {
        node.gain.gain.value = info.muted ? 0 : 1;
      }
    }
  }

  private drawVideoContained(
    ctx: CanvasRenderingContext2D,
    el: HTMLVideoElement,
    box: CompositeTileBox
  ): { x: number; y: number; width: number; height: number } {
    const vw = el.videoWidth || 16;
    const vh = el.videoHeight || 9;
    const boxAspect = box.width / box.height;
    const vidAspect = vw / vh;
    let dx = box.x;
    let dy = box.y;
    let dw = box.width;
    let dh = box.height;
    if (vidAspect > boxAspect) {
      dh = box.width / vidAspect;
      dy = box.y + (box.height - dh) / 2;
    } else {
      dw = box.height * vidAspect;
      dx = box.x + (box.width - dw) / 2;
    }
    ctx.drawImage(el, dx, dy, dw, dh);
    return { x: dx, y: dy, width: dw, height: dh };
  }

  private drawParticipantTile(
    ctx: CanvasRenderingContext2D,
    p: CompositeParticipantInput,
    box: CompositeTileBox
  ): void {
    ctx.save();
    ctx.fillStyle = "#1e293b";
    ctx.fillRect(box.x, box.y, box.width, box.height);

    const hasLiveVideo =
      !p.videoMuted &&
      Boolean(p.videoStream?.getVideoTracks().some((t) => t.readyState === "live" && t.enabled));

    if (hasLiveVideo && p.videoStream) {
      const el = this.getOrCreateVideoEl(p.videoStream);
      if (el.readyState >= 2 && el.videoWidth > 0) {
        this.drawVideoContained(ctx, el, box);
      }
    } else {
      const r = Math.min(34, Math.min(box.width, box.height) * 0.22);
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      ctx.beginPath();
      ctx.arc(cx, cy, r, 0, Math.PI * 2);
      ctx.fillStyle = "#334155";
      ctx.fill();
      ctx.fillStyle = "#f8fafc";
      ctx.font = `700 ${Math.max(14, Math.round(r * 0.9))}px system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText((p.displayName.trim()[0] ?? "M").toUpperCase(), cx, cy);
    }

    ctx.strokeStyle = p.isActiveSpeaker ? "#22c55e" : "#334155";
    ctx.lineWidth = p.isActiveSpeaker ? 3 : 1;
    ctx.strokeRect(box.x, box.y, box.width, box.height);

    const label = `${p.displayName}${p.audioMuted ? " (Muted)" : ""}`;
    ctx.font = "600 13px system-ui, sans-serif";
    const textW = Math.min(box.width - 16, ctx.measureText(label).width + 14);
    ctx.fillStyle = "rgba(15, 23, 42, 0.78)";
    ctx.fillRect(box.x + 8, box.y + box.height - 30, textW, 22);
    ctx.fillStyle = "#f8fafc";
    ctx.textAlign = "left";
    ctx.textBaseline = "middle";
    ctx.fillText(label, box.x + 15, box.y + box.height - 19, box.width - 26);
    ctx.restore();
  }

  private renderFrame(): void {
    if (this.disposed || !this.ctx || !this.canvas) return;
    const ctx = this.ctx;
    const w = this.canvas.width;
    const h = this.canvas.height;
    const scene = this.getScene();
    this.frameTick += 1;
    if (scene.participants.length > 16 && this.frameTick % 2 === 1) return;
    this.syncAudioTracks(scene);

    const activeStreamIds = new Set<string>();
    if (scene.screenStream) activeStreamIds.add(scene.screenStream.id);
    for (const p of scene.participants) {
      if (p.videoStream) activeStreamIds.add(p.videoStream.id);
    }
    for (const [sid, el] of Array.from(this.videoElsByStreamId.entries())) {
      if (!activeStreamIds.has(sid)) {
        el.srcObject = null;
        this.videoElsByStreamId.delete(sid);
      }
    }

    ctx.fillStyle = "#0f172a";
    ctx.fillRect(0, 0, w, h);

    const hasWhiteboard = Boolean(scene.whiteboard?.open);
    const hasScreen = Boolean(
      !hasWhiteboard &&
        scene.screenStream?.getVideoTracks().some((t) => t.readyState === "live" && t.enabled)
    );
    const hasPrimary = hasWhiteboard || hasScreen;
    const layout = computeCompositeLayout(w, h, scene.participants.length, hasPrimary);

    if (layout.primaryBox) {
      const box = layout.primaryBox;
      if (hasWhiteboard && scene.whiteboard) {
        renderBoardToCanvas(ctx, box, scene.whiteboard.shapes, scene.whiteboard.lasers, {
          pageId: scene.whiteboard.pageId,
          backgroundFill: "#ffffff",
        });
      } else if (hasScreen && scene.screenStream) {
        ctx.fillStyle = "#020617";
        ctx.fillRect(box.x, box.y, box.width, box.height);
        const el = this.getOrCreateVideoEl(scene.screenStream);
        let contentRect = box;
        if (el.readyState >= 2 && el.videoWidth > 0) {
          contentRect = this.drawVideoContained(ctx, el, box);
        }
        if (scene.screenAnnotations) {
          renderBoardToCanvas(
            ctx,
            contentRect,
            scene.screenAnnotations.shapes,
            scene.screenAnnotations.lasers,
            { pageId: scene.screenAnnotations.pageId }
          );
        }
      }
      ctx.strokeStyle = "#334155";
      ctx.lineWidth = 1;
      ctx.strokeRect(box.x, box.y, box.width, box.height);
    }

    for (let i = 0; i < layout.participantBoxes.length; i += 1) {
      const p = scene.participants[i];
      if (!p) break;
      this.drawParticipantTile(ctx, p, layout.participantBoxes[i]);
    }
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.renderTimer !== null) {
      clearInterval(this.renderTimer);
      this.renderTimer = null;
    }
    if (this.outputStream) {
      for (const tr of this.outputStream.getTracks()) {
        try { tr.stop(); } catch { /* ignore */ }
      }
      this.outputStream = null;
    }
    for (const node of this.audioNodesByTrackId.values()) {
      try {
        node.source.disconnect();
        node.gain.disconnect();
      } catch { /* ignore */ }
    }
    this.audioNodesByTrackId.clear();
    if (this.audioCtx) {
      void this.audioCtx.close().catch(() => {});
      this.audioCtx = null;
      this.audioDest = null;
    }
    for (const el of this.videoElsByStreamId.values()) {
      el.srcObject = null;
    }
    this.videoElsByStreamId.clear();
    this.canvas = null;
    this.ctx = null;
  }
}
