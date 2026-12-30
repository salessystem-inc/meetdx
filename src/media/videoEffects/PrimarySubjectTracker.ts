import type { TrackedFaceRegion } from "./FaceTracker";
import type { CropRectNormalized, SubjectTrackingStatus } from "./types";
import { FULL_FRAME_CROP } from "./types";

export const PRIMARY_SUBJECT_BACKEND_ID = "meetdx-seeded-instance-tracker-v2";

export interface NormalizedPoint {
  x: number;
  y: number;
}

export interface SubjectBoxNormalized {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PrimarySubjectAnchorGeometry {
  cx: number;
  cy: number;
  width: number;
  height: number;
  /** Ephemeral observation timestamp (ms); never persisted or serialized to diagnostics */
  observedAtMs?: number;
  /** Ephemeral expiry timestamp (ms) for handoff validation */
  expiresAtMs?: number;
}

export interface PrimarySubjectSelectionIntent {
  mode: "auto" | "explicit_point" | "reselect" | "handoff_target";
  cameraSourceEpoch: number;
  selectionRevision: number;
  /** Monotonic handoff counter incremented per Apply transaction (distinct from user selectionRevision) */
  handoffNonce?: number;
  rawPoint?: NormalizedPoint | null;
  anchorGeometry?: PrimarySubjectAnchorGeometry | null;
  /** Ephemeral in-memory torso color signature for cross-engine Apply handoff (never persisted/logged) */
  colorHist?: Float32Array | null;
  issuedAtMs: number;
}

export interface ObservedSubjectInstance {
  labelId: number;
  areaPx: number;
  areaRatio: number;
  cx: number;
  cy: number;
  bbox: SubjectBoxNormalized;
  colorHist: Float32Array;
  matchedFaceIndices: number[];
}

export interface PrimarySubjectFrameResult {
  status: SubjectTrackingStatus;
  primaryMask: Uint8ClampedArray;
  /** Fraction [0..1] of frame pixels kept in primaryMask (safe aggregate metric for diagnostics) */
  primaryMaskCoverage: number;
  observedSubjectCount: number;
  retainedSubjectCount: number;
  primaryBbox: SubjectBoxNormalized | null;
  primaryFaceIndices: number[];
  anchorGeometry: PrimarySubjectAnchorGeometry | null;
  /** Ephemeral session-only color histogram of tracked primary subject (never serialized) */
  colorHist: Float32Array | null;
  reselectionRequired: boolean;
  processingMs: number;
}

export interface PrimaryFaceOnlyResult {
  status: SubjectTrackingStatus;
  selectedFaces: TrackedFaceRegion[];
  observedFaceCount: number;
  retainedFaceCount: number;
  anchorGeometry: PrimarySubjectAnchorGeometry | null;
  reselectionRequired: boolean;
  processingMs: number;
}

interface TrackedSubjectState {
  cx: number;
  cy: number;
  vx: number;
  vy: number;
  width: number;
  height: number;
  areaRatio: number;
  colorHist: Float32Array;
  dominantR: number;
  dominantG: number;
  dominantB: number;
  lastSeenAtMs: number;
  consecutiveHits: number;
  lostSinceMs: number | null;
}

interface TrackedFaceOnlyState {
  cx: number;
  cy: number;
  width: number;
  height: number;
  lastSeenAtMs: number;
  lostSinceMs: number | null;
}

const COLOR_BINS_PER_CH = 4;
const COLOR_HIST_LEN = COLOR_BINS_PER_CH * COLOR_BINS_PER_CH * COLOR_BINS_PER_CH;
const FG_BINARY_THRESHOLD = 110;
const MIN_SUBJECT_AREA_RATIO = 0.008;
const SHORT_OCCLUSION_RECOVERY_MS = 1_600;
const LONG_ABSENCE_LOCKOUT_MS = 4_000;
export const DEFAULT_HANDOFF_ANCHOR_TTL_MS = 25_000;

function computeHistogramSimilarity(a: Float32Array, b: Float32Array): number {
  let bc = 0;
  for (let i = 0; i < COLOR_HIST_LEN; i += 1) {
    bc += Math.sqrt(a[i] * b[i]);
  }
  return Math.max(0, Math.min(1, bc));
}

function blendHistogram(dst: Float32Array, src: Float32Array, alpha: number): void {
  const keep = 1 - alpha;
  let sum = 0;
  for (let i = 0; i < COLOR_HIST_LEN; i += 1) {
    dst[i] = dst[i] * keep + src[i] * alpha;
    sum += dst[i];
  }
  if (sum > 0) {
    for (let i = 0; i < COLOR_HIST_LEN; i += 1) dst[i] /= sum;
  }
}

function dominantRgbFromHistogram(hist: Float32Array): [number, number, number] {
  let bestBin = 0;
  let bestVal = -1;
  for (let i = 0; i < COLOR_HIST_LEN; i += 1) {
    if (hist[i] > bestVal) {
      bestVal = hist[i];
      bestBin = i;
    }
  }
  const rb = (bestBin >> 4) & 3;
  const gb = (bestBin >> 2) & 3;
  const bb = bestBin & 3;
  return [rb * 64 + 32, gb * 64 + 32, bb * 64 + 32];
}

/**
 * Evaluates whether pixel RGB (r,g,b) is compatible with a tracked subject's 4x4x4 color histogram
 * (checking the exact bin and immediate neighbor bins for lighting tolerance).
 */
function pixelColorAffinity(hist: Float32Array, r: number, g: number, b: number): number {
  const rb = r >> 6;
  const gb = g >> 6;
  const bb = b >> 6;
  const exact = hist[(rb << 4) | (gb << 2) | bb];
  let best = exact;
  for (let dr = -1; dr <= 1; dr += 1) {
    const nr = rb + dr;
    if (nr < 0 || nr > 3) continue;
    for (let dg = -1; dg <= 1; dg += 1) {
      const ng = gb + dg;
      if (ng < 0 || ng > 3) continue;
      for (let db = -1; db <= 1; db += 1) {
        if (dr === 0 && dg === 0 && db === 0) continue;
        const nb = bb + db;
        if (nb < 0 || nb > 3) continue;
        const neighborWeight = hist[(nr << 4) | (ng << 2) | nb] * 0.45;
        if (neighborWeight > best) best = neighborWeight;
      }
    }
  }
  return best;
}

export function mapPreviewClickToRawPoint(params: {
  clickNormX: number;
  clickNormY: number;
  containerWidth: number;
  containerHeight: number;
  frameWidth: number;
  frameHeight: number;
  mirrored: boolean;
  crop?: CropRectNormalized;
  objectFit?: "contain" | "cover";
}): NormalizedPoint | null {
  const {
    clickNormX,
    clickNormY,
    containerWidth,
    containerHeight,
    frameWidth,
    frameHeight,
  } = params;
  if (
    containerWidth <= 0 ||
    containerHeight <= 0 ||
    frameWidth <= 0 ||
    frameHeight <= 0 ||
    clickNormX < 0 ||
    clickNormX > 1 ||
    clickNormY < 0 ||
    clickNormY > 1
  ) {
    return null;
  }
  const vidAspect = frameWidth / frameHeight;
  const boxAspect = containerWidth / containerHeight;
  let contentX = clickNormX;
  let contentY = clickNormY;

  if ((params.objectFit ?? "cover") === "cover") {
    if (vidAspect > boxAspect) {
      const visibleFrac = boxAspect / vidAspect;
      const pad = (1 - visibleFrac) / 2;
      contentX = pad + clickNormX * visibleFrac;
    } else {
      const visibleFrac = vidAspect / boxAspect;
      const pad = (1 - visibleFrac) / 2;
      contentY = pad + clickNormY * visibleFrac;
    }
  } else {
    if (vidAspect > boxAspect) {
      const drawH = boxAspect / vidAspect;
      const padY = (1 - drawH) / 2;
      if (clickNormY < padY || clickNormY > 1 - padY) return null;
      contentY = (clickNormY - padY) / drawH;
    } else {
      const drawW = vidAspect / boxAspect;
      const padX = (1 - drawW) / 2;
      if (clickNormX < padX || clickNormX > 1 - padX) return null;
      contentX = (clickNormX - padX) / drawW;
    }
  }

  const unmirroredX = params.mirrored ? 1 - contentX : contentX;
  const crop = params.crop ?? FULL_FRAME_CROP;
  return {
    x: Math.max(0, Math.min(1, crop.x + Math.max(0, Math.min(1, unmirroredX)) * crop.width)),
    y: Math.max(0, Math.min(1, crop.y + Math.max(0, Math.min(1, contentY)) * crop.height)),
  };
}

interface InternalSeed {
  seedId: number;
  x: number;
  y: number;
  bodyY: number;
  radiusX: number;
  faceIdx: number | null;
  colorR: number;
  colorG: number;
  colorB: number;
  fromTrackedPrimary: boolean;
  colorHist?: Float32Array | null;
}

function partitionForegroundInstances(params: {
  mask: Uint8ClampedArray;
  rgba: Uint8ClampedArray;
  rgbaWidth: number;
  rgbaHeight: number;
  width: number;
  height: number;
  faces: ReadonlyArray<TrackedFaceRegion>;
  trackedPrimary: TrackedSubjectState | null;
}): {
  labelMap: Int16Array;
  instances: ObservedSubjectInstance[];
} {
  const { mask, rgba, rgbaWidth, rgbaHeight, width, height, faces, trackedPrimary } = params;
  const totalPx = width * height;
  const labelMap = new Int16Array(totalPx);
  const compMap = new Int32Array(totalPx);
  const minCompPx = Math.max(6, Math.round(totalPx * MIN_SUBJECT_AREA_RATIO));

  const scaleX = rgbaWidth / width;
  const scaleY = rgbaHeight / height;
  const sampleRgbAt = (mx: number, my: number): [number, number, number] => {
    const rx = Math.min(rgbaWidth - 1, Math.max(0, Math.floor((mx + 0.5) * scaleX)));
    const ry = Math.min(rgbaHeight - 1, Math.max(0, Math.floor((my + 0.5) * scaleY)));
    const idx = (ry * rgbaWidth + rx) * 4;
    return [rgba[idx], rgba[idx + 1], rgba[idx + 2]];
  };

  const queue = new Int32Array(totalPx);
  interface RawComp {
    id: number;
    pixels: number[];
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }
  const comps: RawComp[] = [];
  let nextCompId = 0;

  for (let i = 0; i < totalPx; i += 1) {
    if (mask[i] < FG_BINARY_THRESHOLD || compMap[i] !== 0) continue;
    nextCompId += 1;
    let head = 0;
    let tail = 0;
    queue[tail++] = i;
    compMap[i] = nextCompId;
    const pixels: number[] = [];
    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;

    while (head < tail) {
      const cur = queue[head++];
      pixels.push(cur);
      const cx = cur % width;
      const cy = (cur - cx) / width;
      if (cx < minX) minX = cx;
      if (cx > maxX) maxX = cx;
      if (cy < minY) minY = cy;
      if (cy > maxY) maxY = cy;

      if (cx > 0) {
        const nb = cur - 1;
        if (compMap[nb] === 0 && mask[nb] >= FG_BINARY_THRESHOLD) {
          compMap[nb] = nextCompId;
          queue[tail++] = nb;
        }
      }
      if (cx + 1 < width) {
        const nb = cur + 1;
        if (compMap[nb] === 0 && mask[nb] >= FG_BINARY_THRESHOLD) {
          compMap[nb] = nextCompId;
          queue[tail++] = nb;
        }
      }
      if (cy > 0) {
        const nb = cur - width;
        if (compMap[nb] === 0 && mask[nb] >= FG_BINARY_THRESHOLD) {
          compMap[nb] = nextCompId;
          queue[tail++] = nb;
        }
      }
      if (cy + 1 < height) {
        const nb = cur + width;
        if (compMap[nb] === 0 && mask[nb] >= FG_BINARY_THRESHOLD) {
          compMap[nb] = nextCompId;
          queue[tail++] = nb;
        }
      }
    }

    if (pixels.length >= minCompPx) {
      comps.push({ id: nextCompId, pixels, minX, maxX, minY, maxY });
    }
  }

  let nextLabelId = 0;

  for (const comp of comps) {
    const seeds: InternalSeed[] = [];
    const compW = comp.maxX - comp.minX + 1;
    const compH = comp.maxY - comp.minY + 1;
    const compNormW = compW / width;
    const compAreaRatio = comp.pixels.length / totalPx;

    // 2a. Face seeds inside this component (when FaceTracker is active)
    for (let fi = 0; fi < faces.length; fi += 1) {
      const f = faces[fi];
      const fx = Math.min(width - 1, Math.max(0, Math.round(f.center.x * width)));
      const fy = Math.min(height - 1, Math.max(0, Math.round(f.center.y * height)));
      const fBodyY = Math.min(
        comp.maxY,
        Math.max(comp.minY, Math.round((f.bbox.y + f.bbox.height * 1.55) * height))
      );
      let belongs = compMap[fy * width + fx] === comp.id;
      if (!belongs) {
        belongs = compMap[fBodyY * width + fx] === comp.id;
      }
      if (belongs) {
        const [cr, cg, cb] = sampleRgbAt(fx, fBodyY);
        seeds.push({
          seedId: 0,
          x: fx,
          y: fy,
          bodyY: fBodyY,
          radiusX: Math.max(6, f.bbox.width * width * 1.25),
          faceIdx: fi,
          colorR: cr,
          colorG: cg,
          colorB: cb,
          fromTrackedPrimary: false,
        });
      }
    }

    // 2b. Tracked primary seed + M092-02 face-free touching/merged bystander detection!
    let trackedOverlapsComp = false;
    if (trackedPrimary) {
      const predNormX = Math.max(0, Math.min(1, trackedPrimary.cx + trackedPrimary.vx));
      const predNormY = Math.max(0, Math.min(1, trackedPrimary.cy + trackedPrimary.vy));
      const px = Math.min(width - 1, Math.max(0, Math.round(predNormX * width)));
      const py = Math.min(height - 1, Math.max(0, Math.round(predNormY * height)));
      trackedOverlapsComp =
        compMap[py * width + px] === comp.id ||
        (px >= comp.minX - 2 && px <= comp.maxX + 2 && py >= comp.minY - 2 && py <= comp.maxY + 2);

      if (trackedOverlapsComp) {
        const hasCloseSeed = seeds.some(
          (s) => Math.abs(s.x - px) < Math.max(8, trackedPrimary.width * width * 0.45)
        );
        if (!hasCloseSeed && seeds.length >= 1) {
          seeds.push({
            seedId: 0,
            x: px,
            y: Math.max(comp.minY, Math.round((predNormY - trackedPrimary.height * 0.25) * height)),
            bodyY: py,
            radiusX: Math.max(8, trackedPrimary.width * width * 0.52),
            faceIdx: null,
            colorR: trackedPrimary.dominantR,
            colorG: trackedPrimary.dominantG,
            colorB: trackedPrimary.dominantB,
            fromTrackedPrimary: true,
            colorHist: trackedPrimary.colorHist,
          });
        }

        // M092-02 (v0.9.3): Even when faces=[] (background-only mode, or turned-away bystander),
        // detect a touching/merging bystander inside `comp` using BOTH color-histogram disagreement
        // AND spatial envelope expansion relative to `trackedPrimary`!
        if (seeds.length <= 1) {
          const halfW = trackedPrimary.width * 0.5;
          const envMinX = (predNormX - halfW - 0.03) * width;
          const envMaxX = (predNormX + halfW + 0.03) * width;
          const expandedHorizontally = compNormW > trackedPrimary.width * 1.16;
          const expandedArea = compAreaRatio > trackedPrimary.areaRatio * 1.2;

          let foreignCount = 0;
          let foreignSumX = 0;
          let foreignSumY = 0;
          let foreignR = 0;
          let foreignG = 0;
          let foreignB = 0;
          let primaryMatchCount = 0;
          let primarySumX = 0;
          let primarySumY = 0;

          for (const idx of comp.pixels) {
            const x = idx % width;
            const y = (idx - x) / width;
            const [r, g, b] = sampleRgbAt(x, y);
            const affinity = pixelColorAffinity(trackedPrimary.colorHist, r, g, b);
            const outsideEnvX = x < envMinX || x > envMaxX;
            const colorMismatch = affinity < 0.04;
            if (colorMismatch || (outsideEnvX && (expandedHorizontally || expandedArea))) {
              foreignCount += 1;
              foreignSumX += x;
              foreignSumY += y;
              foreignR += r;
              foreignG += g;
              foreignB += b;
            } else {
              primaryMatchCount += 1;
              primarySumX += x;
              primarySumY += y;
            }
          }

          const minForeignPx = Math.max(minCompPx, Math.round(trackedPrimary.areaRatio * totalPx * 0.16));
          if (foreignCount >= minForeignPx && primaryMatchCount >= minCompPx) {
            const pCx = primarySumX / primaryMatchCount;
            const pCy = primarySumY / primaryMatchCount;
            const fCx = foreignSumX / foreignCount;
            const fCy = foreignSumY / foreignCount;
            const sepNorm = Math.abs(fCx - pCx) / width;

            // Create explicit tracked primary seed + foreign bystander seed so every bystander pixel is partitioned out!
            if (sepNorm >= 0.08 || expandedHorizontally || expandedArea) {
              seeds.length = 0;
              seeds.push({
                seedId: 0,
                x: Math.round(pCx),
                y: Math.max(comp.minY, Math.round(pCy - compH * 0.2)),
                bodyY: Math.round(pCy),
                radiusX: Math.max(6, trackedPrimary.width * width * 0.5),
                faceIdx: null,
                colorR: trackedPrimary.dominantR,
                colorG: trackedPrimary.dominantG,
                colorB: trackedPrimary.dominantB,
                fromTrackedPrimary: true,
                colorHist: trackedPrimary.colorHist,
              });
              seeds.push({
                seedId: 0,
                x: Math.round(fCx),
                y: Math.max(comp.minY, Math.round(fCy - compH * 0.2)),
                bodyY: Math.round(fCy),
                radiusX: Math.max(6, Math.max(compW - trackedPrimary.width * width, width * 0.12) * 0.55),
                faceIdx: null,
                colorR: Math.round(foreignR / foreignCount),
                colorG: Math.round(foreignG / foreignCount),
                colorB: Math.round(foreignB / foreignCount),
                fromTrackedPrimary: false,
                colorHist: null,
              });
            }
          }
        }
      }
    }

    // 2c. Fallback valley / left-right color-divergence split when faces=[] and no trackedPrimary split fired
    if (seeds.length <= 1) {
      if (compW >= Math.max(18, Math.round(width * 0.28)) && compH >= 10) {
        const colCounts = new Float32Array(compW);
        for (const idx of comp.pixels) {
          colCounts[(idx % width) - comp.minX] += 1;
        }
        const smooth = new Float32Array(compW);
        for (let x = 0; x < compW; x += 1) {
          let s = 0;
          let c = 0;
          for (let d = -2; d <= 2; d += 1) {
            const nx = x + d;
            if (nx >= 0 && nx < compW) {
              s += colCounts[nx];
              c += 1;
            }
          }
          smooth[x] = s / c;
        }
        const peaks: Array<{ x: number; val: number }> = [];
        for (let x = 2; x < compW - 2; x += 1) {
          if (
            smooth[x] >= compH * 0.35 &&
            smooth[x] >= smooth[x - 1] &&
            smooth[x] >= smooth[x + 1] &&
            smooth[x] >= smooth[x - 2] &&
            smooth[x] >= smooth[x + 2]
          ) {
            if (peaks.length === 0 || x - peaks[peaks.length - 1].x >= Math.max(8, Math.round(compW * 0.22))) {
              peaks.push({ x, val: smooth[x] });
            } else if (smooth[x] > peaks[peaks.length - 1].val) {
              peaks[peaks.length - 1] = { x, val: smooth[x] };
            }
          }
        }
        if (peaks.length >= 2) {
          const validatedPeaks = [peaks[0]];
          for (let k = 1; k < peaks.length; k += 1) {
            const prev = validatedPeaks[validatedPeaks.length - 1];
            const cur = peaks[k];
            let minValley = Number.POSITIVE_INFINITY;
            for (let vx = prev.x; vx <= cur.x; vx += 1) {
              if (smooth[vx] < minValley) minValley = smooth[vx];
            }
            if (minValley < Math.min(prev.val, cur.val) * 0.62) {
              validatedPeaks.push(cur);
            } else if (cur.val > prev.val) {
              validatedPeaks[validatedPeaks.length - 1] = cur;
            }
          }
          if (validatedPeaks.length >= 2) {
            seeds.length = 0;
            for (const pk of validatedPeaks) {
              const sx = comp.minX + pk.x;
              const sy = Math.round((comp.minY + comp.maxY) * 0.5);
              const [cr, cg, cb] = sampleRgbAt(sx, sy);
              seeds.push({
                seedId: 0,
                x: sx,
                y: Math.round(comp.minY + compH * 0.25),
                bodyY: sy,
                radiusX: Math.max(6, compW / (validatedPeaks.length * 1.6)),
                faceIdx: null,
                colorR: cr,
                colorG: cg,
                colorB: cb,
                fromTrackedPrimary: false,
              });
            }
          }
        }

        // Frame-1 touching people without faces: if a wide component (>=34% frame width) has strongly
        // distinct left vs right torso color histograms, seed both halves!
        if (seeds.length <= 1 && !trackedOverlapsComp && compNormW >= 0.34) {
          const midX = Math.round((comp.minX + comp.maxX) * 0.5);
          const leftHist = new Float32Array(COLOR_HIST_LEN);
          const rightHist = new Float32Array(COLOR_HIST_LEN);
          let lCnt = 0;
          let rCnt = 0;
          let lR = 0, lG = 0, lB = 0;
          let rR = 0, rG = 0, rB = 0;
          for (const idx of comp.pixels) {
            const x = idx % width;
            const y = (idx - x) / width;
            const [r, g, b] = sampleRgbAt(x, y);
            const bin = ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6);
            if (x < midX) {
              leftHist[bin] += 1; lCnt += 1; lR += r; lG += g; lB += b;
            } else {
              rightHist[bin] += 1; rCnt += 1; rR += r; rG += g; rB += b;
            }
          }
          if (lCnt >= minCompPx && rCnt >= minCompPx) {
            for (let b = 0; b < COLOR_HIST_LEN; b += 1) {
              leftHist[b] /= lCnt;
              rightHist[b] /= rCnt;
            }
            if (computeHistogramSimilarity(leftHist, rightHist) < 0.45) {
              const sy = Math.round((comp.minY + comp.maxY) * 0.5);
              seeds.length = 0;
              seeds.push({
                seedId: 0,
                x: Math.round((comp.minX + midX) * 0.5),
                y: Math.round(comp.minY + compH * 0.25),
                bodyY: sy,
                radiusX: Math.max(6, compW * 0.28),
                faceIdx: null,
                colorR: Math.round(lR / lCnt),
                colorG: Math.round(lG / lCnt),
                colorB: Math.round(lB / lCnt),
                fromTrackedPrimary: false,
                colorHist: leftHist,
              });
              seeds.push({
                seedId: 0,
                x: Math.round((midX + comp.maxX) * 0.5),
                y: Math.round(comp.minY + compH * 0.25),
                bodyY: sy,
                radiusX: Math.max(6, compW * 0.28),
                faceIdx: null,
                colorR: Math.round(rR / rCnt),
                colorG: Math.round(rG / rCnt),
                colorB: Math.round(rB / rCnt),
                fromTrackedPrimary: false,
                colorHist: rightHist,
              });
            }
          }
        }
      }
    }

    if (seeds.length <= 1) {
      nextLabelId += 1;
      for (const idx of comp.pixels) {
        labelMap[idx] = nextLabelId;
      }
    } else {
      for (const s of seeds) {
        nextLabelId += 1;
        s.seedId = nextLabelId;
      }
      for (const idx of comp.pixels) {
        const px = idx % width;
        const py = (idx - px) / width;
        const [r, g, b] = sampleRgbAt(px, py);

        let bestSeedId = seeds[0].seedId;
        let bestCost = Number.POSITIVE_INFINITY;
        let secondCost = Number.POSITIVE_INFINITY;

        for (const s of seeds) {
          const dx = (px - s.x) / Math.max(6, s.radiusX);
          const dy = (py - s.bodyY) / Math.max(8, compH * 0.65);
          const spatialCost = dx * dx * 1.35 + dy * dy * 0.45;
          const dr = (r - s.colorR) / 255;
          const dg = (g - s.colorG) / 255;
          const db = (b - s.colorB) / 255;
          let colorCost = (dr * dr + dg * dg + db * db) * 0.85;
          if (s.colorHist) {
            const aff = pixelColorAffinity(s.colorHist, r, g, b);
            colorCost += aff < 0.04 ? 0.95 : (1 - Math.min(1, aff * 3)) * 0.35;
          }
          const cost = spatialCost + colorCost;
          if (cost < bestCost) {
            secondCost = bestCost;
            bestCost = cost;
            bestSeedId = s.seedId;
          } else if (cost < secondCost) {
            secondCost = cost;
          }
        }

        const ambiguityMargin = secondCost - bestCost;
        if (secondCost < Number.POSITIVE_INFINITY && ambiguityMargin < 0.055 && bestCost > 0.22) {
          labelMap[idx] = -1;
        } else {
          labelMap[idx] = bestSeedId;
        }
      }
    }
  }

  interface Accum {
    areaPx: number;
    sumX: number;
    sumY: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
    hist: Float32Array;
    histCount: number;
  }
  const accMap = new Map<number, Accum>();

  for (let i = 0; i < totalPx; i += 1) {
    const lid = labelMap[i];
    if (lid <= 0) continue;
    const x = i % width;
    const y = (i - x) / width;
    let acc = accMap.get(lid);
    if (!acc) {
      acc = {
        areaPx: 0,
        sumX: 0,
        sumY: 0,
        minX: width,
        maxX: 0,
        minY: height,
        maxY: 0,
        hist: new Float32Array(COLOR_HIST_LEN),
        histCount: 0,
      };
      accMap.set(lid, acc);
    }
    acc.areaPx += 1;
    acc.sumX += x;
    acc.sumY += y;
    if (x < acc.minX) acc.minX = x;
    if (x > acc.maxX) acc.maxX = x;
    if (y < acc.minY) acc.minY = y;
    if (y > acc.maxY) acc.maxY = y;

    if ((i & 1) === 0) {
      const [r, g, b] = sampleRgbAt(x, y);
      const bin = ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6);
      acc.hist[bin] += 1;
      acc.histCount += 1;
    }
  }

  const instances: ObservedSubjectInstance[] = [];
  for (const [lid, acc] of accMap.entries()) {
    if (acc.areaPx < minCompPx) continue;
    if (acc.histCount > 0) {
      for (let b = 0; b < COLOR_HIST_LEN; b += 1) acc.hist[b] /= acc.histCount;
    }
    const bbox: SubjectBoxNormalized = {
      x: acc.minX / width,
      y: acc.minY / height,
      width: (acc.maxX - acc.minX + 1) / width,
      height: (acc.maxY - acc.minY + 1) / height,
    };
    const matchedFaceIndices: number[] = [];
    for (let fi = 0; fi < faces.length; fi += 1) {
      const f = faces[fi];
      const fx = Math.min(width - 1, Math.max(0, Math.round(f.center.x * width)));
      const fy = Math.min(height - 1, Math.max(0, Math.round(f.center.y * height)));
      const inLabel = labelMap[fy * width + fx] === lid;
      const inBbox =
        f.center.x >= bbox.x - 0.04 &&
        f.center.x <= bbox.x + bbox.width + 0.04 &&
        f.center.y >= bbox.y - 0.06 &&
        f.center.y <= bbox.y + bbox.height * 0.7;
      if (inLabel || inBbox) {
        matchedFaceIndices.push(fi);
      }
    }
    instances.push({
      labelId: lid,
      areaPx: acc.areaPx,
      areaRatio: acc.areaPx / totalPx,
      cx: acc.sumX / (acc.areaPx * width),
      cy: acc.sumY / (acc.areaPx * height),
      bbox,
      colorHist: acc.hist,
      matchedFaceIndices,
    });
  }

  return { labelMap, instances };
}

export class PrimarySubjectTracker {
  private status: SubjectTrackingStatus = "acquiring";
  private tracked: TrackedSubjectState | null = null;
  private trackedFaceOnly: TrackedFaceOnlyState | null = null;
  private lastAppliedSelectionRevision = -1;
  private lastAppliedHandoffNonce = -1;
  private lastCameraSourceEpoch = -1;
  private pendingExplicitPoint: NormalizedPoint | null = null;
  private pendingAnchorGeometry: PrimarySubjectAnchorGeometry | null = null;
  private pendingAnchorColorHist: Float32Array | null = null;
  /** M092-03: True after an explicit point or handoff anchor fails to resolve — blocks silent auto-acquisition! */
  private reselectionRequired = false;

  public get currentStatus(): SubjectTrackingStatus {
    return this.status;
  }

  public get isReselectionRequired(): boolean {
    return this.reselectionRequired;
  }

  public get currentColorHist(): Float32Array | null {
    return this.tracked ? new Float32Array(this.tracked.colorHist) : null;
  }

  public reset(cameraSourceEpoch?: number): void {
    this.status = "acquiring";
    this.tracked = null;
    this.trackedFaceOnly = null;
    this.pendingExplicitPoint = null;
    this.pendingAnchorGeometry = null;
    this.pendingAnchorColorHist = null;
    this.reselectionRequired = false;
    this.lastAppliedSelectionRevision = -1;
    this.lastAppliedHandoffNonce = -1;
    if (cameraSourceEpoch !== undefined) {
      this.lastCameraSourceEpoch = cameraSourceEpoch;
    }
  }

  public applySelectionIntent(intent: PrimarySubjectSelectionIntent | null): void {
    if (!intent) return;
    if (
      this.lastCameraSourceEpoch !== -1 &&
      intent.cameraSourceEpoch !== this.lastCameraSourceEpoch
    ) {
      this.reset(intent.cameraSourceEpoch);
    }
    this.lastCameraSourceEpoch = intent.cameraSourceEpoch;

    const revChanged = intent.selectionRevision !== this.lastAppliedSelectionRevision;
    const handoffNonce = intent.handoffNonce ?? -1;
    const handoffChanged = handoffNonce >= 0 && handoffNonce !== this.lastAppliedHandoffNonce;

    // M092-01-A (v0.9.3): Accept a new Apply handoff (`handoffChanged`) even when `selectionRevision`
    // is unchanged (e.g. production was `lost` >4s while preview tracked the person cleanly)!
    if (!revChanged && !handoffChanged) {
      return;
    }

    this.lastAppliedSelectionRevision = intent.selectionRevision;
    if (handoffNonce >= 0) {
      this.lastAppliedHandoffNonce = handoffNonce;
    }

    // M092-01-C: When a freshly observed tracked target (`anchorGeometry`) is provided via handoff,
    // resolve via that tracked target rather than replaying a stale initial click coordinate!
    if (intent.mode === "handoff_target" && intent.anchorGeometry) {
      this.tracked = null;
      this.trackedFaceOnly = null;
      this.reselectionRequired = false;
      this.status = "acquiring";
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = { ...intent.anchorGeometry };
      this.pendingAnchorColorHist = intent.colorHist ? new Float32Array(intent.colorHist) : null;
      return;
    }

    if (intent.mode === "explicit_point") {
      this.tracked = null;
      this.trackedFaceOnly = null;
      this.reselectionRequired = false;
      this.status = "acquiring";
      if (intent.anchorGeometry && !intent.rawPoint) {
        this.pendingExplicitPoint = null;
        this.pendingAnchorGeometry = { ...intent.anchorGeometry };
        this.pendingAnchorColorHist = intent.colorHist ? new Float32Array(intent.colorHist) : null;
      } else {
        this.pendingExplicitPoint = intent.rawPoint ? { ...intent.rawPoint } : null;
        this.pendingAnchorGeometry = intent.anchorGeometry ? { ...intent.anchorGeometry } : null;
        this.pendingAnchorColorHist = intent.colorHist ? new Float32Array(intent.colorHist) : null;
      }
    } else if (intent.mode === "reselect") {
      this.tracked = null;
      this.trackedFaceOnly = null;
      this.reselectionRequired = false;
      this.status = "acquiring";
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = intent.anchorGeometry ? { ...intent.anchorGeometry } : null;
      this.pendingAnchorColorHist = intent.colorHist ? new Float32Array(intent.colorHist) : null;
    } else if (intent.anchorGeometry && (handoffChanged || !this.tracked || this.status === "lost")) {
      this.tracked = null;
      this.trackedFaceOnly = null;
      this.reselectionRequired = false;
      this.status = "acquiring";
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = { ...intent.anchorGeometry };
      this.pendingAnchorColorHist = intent.colorHist ? new Float32Array(intent.colorHist) : null;
    } else if (intent.mode === "auto" && handoffChanged && !intent.anchorGeometry && this.status === "lost") {
      // Fresh auto-mode Apply when preview sees an empty scene: clear stale transient `lost` state to `acquiring`
      this.tracked = null;
      this.trackedFaceOnly = null;
      this.reselectionRequired = false;
      this.status = "acquiring";
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = null;
      this.pendingAnchorColorHist = null;
    }
  }

  public processFrame(params: {
    semanticMask: Uint8ClampedArray;
    maskWidth: number;
    maskHeight: number;
    rgba: Uint8ClampedArray;
    rgbaWidth: number;
    rgbaHeight: number;
    faces: ReadonlyArray<TrackedFaceRegion>;
    nowMs: number;
  }): PrimarySubjectFrameResult {
    const t0 = performance.now();
    const { semanticMask, maskWidth, maskHeight, rgba, rgbaWidth, rgbaHeight, faces, nowMs } = params;
    const totalPx = maskWidth * maskHeight;
    const emptyMask = new Uint8ClampedArray(totalPx);

    const { labelMap, instances } = partitionForegroundInstances({
      mask: semanticMask,
      rgba,
      rgbaWidth,
      rgbaHeight,
      width: maskWidth,
      height: maskHeight,
      faces,
      trackedPrimary: this.tracked,
    });

    const observedSubjectCount = instances.length;

    if (observedSubjectCount === 0) {
      // M092-03: If a deliberate selection/handoff was pending and nobody is present, fail explicitly & require reselection!
      if (this.pendingExplicitPoint || this.pendingAnchorGeometry) {
        this.pendingExplicitPoint = null;
        this.pendingAnchorGeometry = null;
        this.pendingAnchorColorHist = null;
        this.tracked = null;
        this.reselectionRequired = true;
        this.status = "lost";
      } else if (this.reselectionRequired) {
        this.status = "lost";
      } else if (this.tracked) {
        if (this.tracked.lostSinceMs === null) {
          this.tracked.lostSinceMs = nowMs;
        }
        this.status = "lost";
      } else {
        this.status = "acquiring";
      }
      return {
        status: this.status,
        primaryMask: emptyMask,
        primaryMaskCoverage: 0,
        observedSubjectCount: 0,
        retainedSubjectCount: 0,
        primaryBbox: null,
        primaryFaceIndices: [],
        anchorGeometry: null,
        colorHist: null,
        reselectionRequired: this.reselectionRequired,
        processingMs: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    let chosen: ObservedSubjectInstance | null = null;

    if (this.pendingAnchorGeometry && !this.pendingExplicitPoint) {
      const anc = this.pendingAnchorGeometry;
      const ancColor = this.pendingAnchorColorHist;
      const expired =
        typeof anc.expiresAtMs === "number" &&
        Number.isFinite(anc.expiresAtMs) &&
        nowMs > anc.expiresAtMs;
      this.pendingAnchorGeometry = null;
      this.pendingAnchorColorHist = null;

      if (expired) {
        this.tracked = null;
        this.reselectionRequired = true;
        this.status = "lost";
      } else {
        let bestScore = Number.POSITIVE_INFINITY;
        let secondScore = Number.POSITIVE_INFINITY;
        let bestInst: ObservedSubjectInstance | null = null;
        for (const inst of instances) {
          const dist = Math.hypot(inst.cx - anc.cx, inst.cy - anc.cy);
          const sizeDiff =
            Math.abs(inst.bbox.width - anc.width) + Math.abs(inst.bbox.height - anc.height);
          const colorPenalty = ancColor
            ? (1 - computeHistogramSimilarity(ancColor, inst.colorHist)) * 0.9
            : 0;
          const score = dist * 1.4 + sizeDiff * 0.6 + colorPenalty;
          if (score < bestScore) {
            secondScore = bestScore;
            bestScore = score;
            bestInst = inst;
          } else if (score < secondScore) {
            secondScore = score;
          }
        }
        const isAmbiguous =
          bestInst !== null &&
          secondScore < Number.POSITIVE_INFINITY &&
          secondScore - bestScore < 0.05;
        if (bestInst && bestScore < 0.42 && !isAmbiguous) {
          chosen = bestInst;
          this.reselectionRequired = false;
          this.lockOn(bestInst, nowMs);
        } else {
          // M092-03: Failed/ambiguous handoff anchor -> stay `lost` until explicit reselection!
          this.tracked = null;
          this.reselectionRequired = true;
          this.status = "lost";
        }
      }
    } else if (this.pendingExplicitPoint) {
      const pt = this.pendingExplicitPoint;
      const px = Math.min(maskWidth - 1, Math.max(0, Math.round(pt.x * maskWidth)));
      const py = Math.min(maskHeight - 1, Math.max(0, Math.round(pt.y * maskHeight)));
      const hitLabel = labelMap[py * maskWidth + px];
      if (hitLabel > 0) {
        chosen = instances.find((inst) => inst.labelId === hitLabel) ?? null;
      }
      if (!chosen) {
        let bestDist = 0.18;
        for (const inst of instances) {
          const inBox =
            pt.x >= inst.bbox.x &&
            pt.x <= inst.bbox.x + inst.bbox.width &&
            pt.y >= inst.bbox.y &&
            pt.y <= inst.bbox.y + inst.bbox.height;
          const dist = Math.hypot(inst.cx - pt.x, inst.cy - pt.y);
          if (inBox || dist < bestDist) {
            bestDist = inBox ? 0 : dist;
            chosen = inst;
          }
        }
      }
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = null;
      this.pendingAnchorColorHist = null;
      if (chosen) {
        this.reselectionRequired = false;
        this.lockOn(chosen, nowMs);
      } else {
        // M092-03: Missed explicit click -> stay `lost` on subsequent frames (NEVER auto-select someone else)!
        this.tracked = null;
        this.reselectionRequired = true;
        this.status = "lost";
      }
    } else if (this.reselectionRequired) {
      this.status = "lost";
    } else if (this.tracked) {
      const tr = this.tracked;
      const absenceMs = tr.lostSinceMs !== null ? nowMs - tr.lostSinceMs : 0;

      if (tr.lostSinceMs !== null && absenceMs > LONG_ABSENCE_LOCKOUT_MS) {
        this.status = "lost";
      } else {
        const predX = Math.max(0, Math.min(1, tr.cx + tr.vx));
        const predY = Math.max(0, Math.min(1, tr.cy + tr.vy));
        const maxAllowedDist =
          tr.lostSinceMs !== null && absenceMs <= SHORT_OCCLUSION_RECOVERY_MS
            ? 0.24
            : 0.22;

        let bestCost = Number.POSITIVE_INFINITY;
        let bestInst: ObservedSubjectInstance | null = null;
        for (const inst of instances) {
          const dist = Math.hypot(inst.cx - predX, inst.cy - predY);
          const colorSim = computeHistogramSimilarity(tr.colorHist, inst.colorHist);
          const areaRatioDiff =
            Math.abs(inst.areaRatio - tr.areaRatio) / Math.max(0.02, tr.areaRatio);

          if (dist > maxAllowedDist) continue;
          if (colorSim < 0.52 && dist > 0.12) continue;
          if (areaRatioDiff > 1.8 && colorSim < 0.65) continue;

          const cost = dist * 2.2 + (1 - colorSim) * 1.15 + Math.min(1.5, areaRatioDiff) * 0.35;
          if (cost < bestCost) {
            bestCost = cost;
            bestInst = inst;
          }
        }

        if (bestInst && bestCost < 0.92) {
          chosen = bestInst;
          this.updateTracked(bestInst, nowMs);
        } else {
          if (tr.lostSinceMs === null) {
            tr.lostSinceMs = nowMs;
          }
          tr.vx *= 0.5;
          tr.vy *= 0.5;
          this.status = "lost";
        }
      }
    } else {
      let bestScore = Number.NEGATIVE_INFINITY;
      for (const inst of instances) {
        const centerDist = Math.hypot(inst.cx - 0.5, inst.cy - 0.52);
        const faceBonus = inst.matchedFaceIndices.length > 0 ? 0.25 : 0;
        const score = Math.sqrt(inst.areaRatio) * 1.35 + (1 - centerDist) * 0.65 + faceBonus;
        if (score > bestScore) {
          bestScore = score;
          chosen = inst;
        }
      }
      if (chosen) {
        this.lockOn(chosen, nowMs);
      }
    }

    if (!chosen || this.status !== "tracking") {
      return {
        status: this.status,
        primaryMask: emptyMask,
        primaryMaskCoverage: 0,
        observedSubjectCount,
        retainedSubjectCount: 0,
        primaryBbox: null,
        primaryFaceIndices: [],
        anchorGeometry: null,
        colorHist: null,
        reselectionRequired: this.reselectionRequired,
        processingMs: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    const primaryMask = new Uint8ClampedArray(totalPx);
    const chosenId = chosen.labelId;
    for (let i = 0; i < totalPx; i += 1) {
      if (labelMap[i] === chosenId) {
        primaryMask[i] = semanticMask[i];
      }
    }

    const softOut = new Uint8ClampedArray(primaryMask);
    let nonZeroCount = 0;
    for (let y = 0; y < maskHeight; y += 1) {
      const row = y * maskWidth;
      for (let x = 0; x < maskWidth; x += 1) {
        const i = row + x;
        if (primaryMask[i] > 0) {
          nonZeroCount += 1;
          continue;
        }
        if (y === 0 || y === maskHeight - 1 || x === 0 || x === maskWidth - 1) continue;
        if (labelMap[i] !== 0) continue;
        const sem = semanticMask[i];
        if (sem < 16) continue;
        if (
          labelMap[i - 1] === chosenId ||
          labelMap[i + 1] === chosenId ||
          labelMap[i - maskWidth] === chosenId ||
          labelMap[i + maskWidth] === chosenId
        ) {
          softOut[i] = sem;
          nonZeroCount += 1;
        }
      }
    }

    return {
      status: "tracking",
      primaryMask: softOut,
      primaryMaskCoverage: totalPx > 0 ? Math.round((nonZeroCount / totalPx) * 1000) / 1000 : 0,
      observedSubjectCount,
      retainedSubjectCount: 1,
      primaryBbox: { ...chosen.bbox },
      primaryFaceIndices: [...chosen.matchedFaceIndices],
      anchorGeometry: {
        cx: chosen.cx,
        cy: chosen.cy,
        width: chosen.bbox.width,
        height: chosen.bbox.height,
        observedAtMs: nowMs,
        expiresAtMs: nowMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS,
      },
      colorHist: this.tracked ? new Float32Array(this.tracked.colorHist) : new Float32Array(chosen.colorHist),
      reselectionRequired: false,
      processingMs: Math.round((performance.now() - t0) * 10) / 10,
    };
  }

  /**
   * M092-04 (v0.9.3): Lightweight face-only primary subject tracking for background-OFF
   * Appearance Enhancement & Auto-Framing — shares selectionIntent, revision, handoffNonce,
   * expiry, and reselectionRequired state WITHOUT loading/running the person segmenter!
   */
  public processFaceOnlyFrame(params: {
    faces: ReadonlyArray<TrackedFaceRegion>;
    nowMs: number;
  }): PrimaryFaceOnlyResult {
    const t0 = performance.now();
    const { faces, nowMs } = params;

    if (faces.length === 0) {
      if (this.pendingExplicitPoint || this.pendingAnchorGeometry) {
        this.pendingExplicitPoint = null;
        this.pendingAnchorGeometry = null;
        this.pendingAnchorColorHist = null;
        this.trackedFaceOnly = null;
        this.reselectionRequired = true;
        this.status = "lost";
      } else if (this.reselectionRequired) {
        this.status = "lost";
      } else if (this.trackedFaceOnly) {
        if (this.trackedFaceOnly.lostSinceMs === null) {
          this.trackedFaceOnly.lostSinceMs = nowMs;
        }
        this.status = "lost";
      } else {
        this.status = "acquiring";
      }
      return {
        status: this.status,
        selectedFaces: [],
        observedFaceCount: 0,
        retainedFaceCount: 0,
        anchorGeometry: null,
        reselectionRequired: this.reselectionRequired,
        processingMs: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    let chosenFace: TrackedFaceRegion | null = null;

    if (this.pendingAnchorGeometry && !this.pendingExplicitPoint) {
      const anc = this.pendingAnchorGeometry;
      const expired =
        typeof anc.expiresAtMs === "number" &&
        Number.isFinite(anc.expiresAtMs) &&
        nowMs > anc.expiresAtMs;
      this.pendingAnchorGeometry = null;
      this.pendingAnchorColorHist = null;

      if (expired) {
        this.trackedFaceOnly = null;
        this.reselectionRequired = true;
        this.status = "lost";
      } else {
        let bestDist = Number.POSITIVE_INFINITY;
        let secondDist = Number.POSITIVE_INFINITY;
        let bestFace: TrackedFaceRegion | null = null;
        for (const f of faces) {
          const d = Math.hypot(f.center.x - anc.cx, f.center.y - anc.cy);
          if (d < bestDist) {
            secondDist = bestDist;
            bestDist = d;
            bestFace = f;
          } else if (d < secondDist) {
            secondDist = d;
          }
        }
        const isAmbiguous =
          bestFace !== null && secondDist < Number.POSITIVE_INFINITY && secondDist - bestDist < 0.04;
        if (bestFace && bestDist <= 0.34 && !isAmbiguous) {
          chosenFace = bestFace;
          this.reselectionRequired = false;
          this.lockFaceOnly(bestFace, nowMs);
        } else {
          this.trackedFaceOnly = null;
          this.reselectionRequired = true;
          this.status = "lost";
        }
      }
    } else if (this.pendingExplicitPoint) {
      const pt = this.pendingExplicitPoint;
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = null;
      this.pendingAnchorColorHist = null;

      let bestDist = 0.24;
      for (const f of faces) {
        const pad = 0.04;
        const inBox =
          pt.x >= f.bbox.x - pad &&
          pt.x <= f.bbox.x + f.bbox.width + pad &&
          pt.y >= f.bbox.y - pad &&
          pt.y <= f.bbox.y + f.bbox.height + pad;
        const d = Math.hypot(f.center.x - pt.x, f.center.y - pt.y);
        if (inBox || d < bestDist) {
          bestDist = inBox ? 0 : d;
          chosenFace = f;
        }
      }
      if (chosenFace) {
        this.reselectionRequired = false;
        this.lockFaceOnly(chosenFace, nowMs);
      } else {
        this.trackedFaceOnly = null;
        this.reselectionRequired = true;
        this.status = "lost";
      }
    } else if (this.reselectionRequired) {
      this.status = "lost";
    } else if (this.trackedFaceOnly) {
      const tf = this.trackedFaceOnly;
      const absenceMs = tf.lostSinceMs !== null ? nowMs - tf.lostSinceMs : 0;
      if (tf.lostSinceMs !== null && absenceMs > LONG_ABSENCE_LOCKOUT_MS) {
        this.status = "lost";
      } else {
        let bestDist = 0.26;
        for (const f of faces) {
          const d = Math.hypot(f.center.x - tf.cx, f.center.y - tf.cy);
          if (d < bestDist) {
            bestDist = d;
            chosenFace = f;
          }
        }
        if (chosenFace) {
          this.lockFaceOnly(chosenFace, nowMs);
        } else {
          if (tf.lostSinceMs === null) tf.lostSinceMs = nowMs;
          this.status = "lost";
        }
      }
    } else {
      let best = faces[0];
      let bestScore = Number.NEGATIVE_INFINITY;
      for (const f of faces) {
        const area = f.bbox.width * f.bbox.height;
        const centerDist = Math.hypot(f.center.x - 0.5, f.center.y - 0.45);
        const score = Math.sqrt(Math.max(0, area)) * 1.4 + (1 - centerDist) * 0.6;
        if (score > bestScore) {
          bestScore = score;
          best = f;
        }
      }
      chosenFace = best;
      this.lockFaceOnly(best, nowMs);
    }

    if (!chosenFace || this.status !== "tracking") {
      return {
        status: this.status,
        selectedFaces: [],
        observedFaceCount: faces.length,
        retainedFaceCount: 0,
        anchorGeometry: null,
        reselectionRequired: this.reselectionRequired,
        processingMs: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    return {
      status: "tracking",
      selectedFaces: [chosenFace],
      observedFaceCount: faces.length,
      retainedFaceCount: 1,
      anchorGeometry: {
        cx: chosenFace.center.x,
        cy: chosenFace.center.y,
        width: chosenFace.bbox.width,
        height: chosenFace.bbox.height,
        observedAtMs: nowMs,
        expiresAtMs: nowMs + DEFAULT_HANDOFF_ANCHOR_TTL_MS,
      },
      reselectionRequired: false,
      processingMs: Math.round((performance.now() - t0) * 10) / 10,
    };
  }

  private lockFaceOnly(f: TrackedFaceRegion, nowMs: number): void {
    this.trackedFaceOnly = {
      cx: f.center.x,
      cy: f.center.y,
      width: f.bbox.width,
      height: f.bbox.height,
      lastSeenAtMs: nowMs,
      lostSinceMs: null,
    };
    this.status = "tracking";
  }

  private lockOn(inst: ObservedSubjectInstance, nowMs: number): void {
    const [dr, dg, db] = dominantRgbFromHistogram(inst.colorHist);
    this.tracked = {
      cx: inst.cx,
      cy: inst.cy,
      vx: 0,
      vy: 0,
      width: inst.bbox.width,
      height: inst.bbox.height,
      areaRatio: inst.areaRatio,
      colorHist: new Float32Array(inst.colorHist),
      dominantR: dr,
      dominantG: dg,
      dominantB: db,
      lastSeenAtMs: nowMs,
      consecutiveHits: 1,
      lostSinceMs: null,
    };
    this.status = "tracking";
  }

  private updateTracked(inst: ObservedSubjectInstance, nowMs: number): void {
    if (!this.tracked) {
      this.lockOn(inst, nowMs);
      return;
    }
    const tr = this.tracked;
    const rawVx = inst.cx - tr.cx;
    const rawVy = inst.cy - tr.cy;
    tr.vx = Math.max(-0.08, Math.min(0.08, tr.vx * 0.6 + rawVx * 0.4));
    tr.vy = Math.max(-0.08, Math.min(0.08, tr.vy * 0.6 + rawVy * 0.4));
    tr.cx = inst.cx;
    tr.cy = inst.cy;
    tr.width = tr.width * 0.7 + inst.bbox.width * 0.3;
    tr.height = tr.height * 0.7 + inst.bbox.height * 0.3;
    tr.areaRatio = tr.areaRatio * 0.75 + inst.areaRatio * 0.25;
    blendHistogram(tr.colorHist, inst.colorHist, 0.14);
    const [dr, dg, db] = dominantRgbFromHistogram(tr.colorHist);
    tr.dominantR = dr;
    tr.dominantG = dg;
    tr.dominantB = db;
    tr.lastSeenAtMs = nowMs;
    tr.consecutiveHits += 1;
    tr.lostSinceMs = null;
    this.status = "tracking";
  }
}

export function selectPrimaryFaces(params: {
  faces: ReadonlyArray<TrackedFaceRegion>;
  recognizeOtherPeople: boolean;
  primaryFaceIndices?: ReadonlyArray<number> | null;
  primaryStatus?: SubjectTrackingStatus;
  preferredAnchor?: PrimarySubjectAnchorGeometry | null;
}): TrackedFaceRegion[] {
  const { faces, recognizeOtherPeople, primaryFaceIndices, primaryStatus, preferredAnchor } = params;
  if (recognizeOtherPeople) {
    return [...faces];
  }
  if (faces.length === 0) return [];
  if (primaryStatus === "lost") {
    return [];
  }
  if (primaryFaceIndices && primaryFaceIndices.length > 0) {
    const out: TrackedFaceRegion[] = [];
    for (const idx of primaryFaceIndices) {
      if (idx >= 0 && idx < faces.length) out.push(faces[idx]);
    }
    if (out.length > 0) return [out[0]];
  }
  if (primaryFaceIndices && primaryFaceIndices.length === 0 && primaryStatus === "tracking") {
    return [];
  }
  if (preferredAnchor) {
    let bestFace: TrackedFaceRegion | null = null;
    let bestDist = 0.26;
    for (const f of faces) {
      const d = Math.hypot(f.center.x - preferredAnchor.cx, f.center.y - preferredAnchor.cy);
      if (d < bestDist) {
        bestDist = d;
        bestFace = f;
      }
    }
    return bestFace ? [bestFace] : [];
  }
  let best = faces[0];
  let bestScore = Number.NEGATIVE_INFINITY;
  for (const f of faces) {
    const area = f.bbox.width * f.bbox.height;
    const centerDist = Math.hypot(f.center.x - 0.5, f.center.y - 0.45);
    const score = Math.sqrt(Math.max(0, area)) * 1.4 + (1 - centerDist) * 0.6;
    if (score > bestScore) {
      bestScore = score;
      best = f;
    }
  }
  return [best];
}
