import type { TrackedFaceRegion } from "./FaceTracker";
import type { CropRectNormalized, SubjectTrackingStatus } from "./types";
import { FULL_FRAME_CROP } from "./types";

export const PRIMARY_SUBJECT_BACKEND_ID = "meetdx-seeded-instance-tracker-v1";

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
}

export interface PrimarySubjectSelectionIntent {
  mode: "auto" | "explicit_point" | "reselect";
  cameraSourceEpoch: number;
  selectionRevision: number;
  rawPoint?: NormalizedPoint | null;
  anchorGeometry?: PrimarySubjectAnchorGeometry | null;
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
  observedSubjectCount: number;
  retainedSubjectCount: number;
  primaryBbox: SubjectBoxNormalized | null;
  primaryFaceIndices: number[];
  anchorGeometry: PrimarySubjectAnchorGeometry | null;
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
  lastSeenAtMs: number;
  consecutiveHits: number;
  lostSinceMs: number | null;
}

const COLOR_BINS_PER_CH = 4;
const COLOR_HIST_LEN = COLOR_BINS_PER_CH * COLOR_BINS_PER_CH * COLOR_BINS_PER_CH;
const FG_BINARY_THRESHOLD = 110;
const MIN_SUBJECT_AREA_RATIO = 0.008;
const SHORT_OCCLUSION_RECOVERY_MS = 1_600;
const LONG_ABSENCE_LOCKOUT_MS = 4_000;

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

    if (trackedPrimary) {
      const px = Math.min(width - 1, Math.max(0, Math.round((trackedPrimary.cx + trackedPrimary.vx) * width)));
      const py = Math.min(height - 1, Math.max(0, Math.round((trackedPrimary.cy + trackedPrimary.vy) * height)));
      const nearTracked =
        compMap[py * width + px] === comp.id ||
        (px >= comp.minX - 2 && px <= comp.maxX + 2 && py >= comp.minY - 2 && py <= comp.maxY + 2);
      if (nearTracked) {
        const hasCloseSeed = seeds.some(
          (s) => Math.abs(s.x - px) < Math.max(8, trackedPrimary.width * width * 0.45)
        );
        if (!hasCloseSeed && seeds.length >= 1) {
          const [cr, cg, cb] = sampleRgbAt(px, py);
          seeds.push({
            seedId: 0,
            x: px,
            y: Math.max(comp.minY, Math.round((trackedPrimary.cy - trackedPrimary.height * 0.25) * height)),
            bodyY: py,
            radiusX: Math.max(8, trackedPrimary.width * width * 0.55),
            faceIdx: null,
            colorR: cr,
            colorG: cg,
            colorB: cb,
            fromTrackedPrimary: true,
          });
        }
      }
    }

    if (seeds.length <= 1) {
      const compW = comp.maxX - comp.minX + 1;
      const compH = comp.maxY - comp.minY + 1;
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
          const dy = (py - s.bodyY) / Math.max(8, (comp.maxY - comp.minY + 1) * 0.65);
          const spatialCost = dx * dx * 1.35 + dy * dy * 0.45;
          const dr = (r - s.colorR) / 255;
          const dg = (g - s.colorG) / 255;
          const db = (b - s.colorB) / 255;
          const colorCost = (dr * dr + dg * dg + db * db) * 0.55;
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
        if (secondCost < Number.POSITIVE_INFINITY && ambiguityMargin < 0.045 && bestCost > 0.25) {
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
  private lastAppliedSelectionRevision = -1;
  private lastCameraSourceEpoch = -1;
  private pendingExplicitPoint: NormalizedPoint | null = null;
  private pendingAnchorGeometry: PrimarySubjectAnchorGeometry | null = null;

  public get currentStatus(): SubjectTrackingStatus {
    return this.status;
  }

  public reset(cameraSourceEpoch?: number): void {
    this.status = "acquiring";
    this.tracked = null;
    this.pendingExplicitPoint = null;
    this.pendingAnchorGeometry = null;
    this.lastAppliedSelectionRevision = -1;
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
    if (intent.selectionRevision === this.lastAppliedSelectionRevision) {
      return;
    }
    this.lastAppliedSelectionRevision = intent.selectionRevision;
    if (intent.mode === "explicit_point" && intent.rawPoint) {
      this.tracked = null;
      this.status = "acquiring";
      this.pendingExplicitPoint = { ...intent.rawPoint };
      this.pendingAnchorGeometry = intent.anchorGeometry ? { ...intent.anchorGeometry } : null;
    } else if (intent.mode === "reselect") {
      this.tracked = null;
      this.status = "acquiring";
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = intent.anchorGeometry ? { ...intent.anchorGeometry } : null;
    } else if (intent.anchorGeometry && !this.tracked) {
      this.pendingAnchorGeometry = { ...intent.anchorGeometry };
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
      if (this.tracked) {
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
        observedSubjectCount: 0,
        retainedSubjectCount: 0,
        primaryBbox: null,
        primaryFaceIndices: [],
        anchorGeometry: null,
        processingMs: Math.round((performance.now() - t0) * 10) / 10,
      };
    }

    let chosen: ObservedSubjectInstance | null = null;

    if (this.pendingExplicitPoint) {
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
      if (chosen) {
        this.lockOn(chosen, nowMs);
      } else {
        this.tracked = null;
        this.status = "lost";
      }
    } else if (this.pendingAnchorGeometry && !this.tracked) {
      const anc = this.pendingAnchorGeometry;
      let bestScore = Number.POSITIVE_INFINITY;
      let secondScore = Number.POSITIVE_INFINITY;
      let bestInst: ObservedSubjectInstance | null = null;
      for (const inst of instances) {
        const dist = Math.hypot(inst.cx - anc.cx, inst.cy - anc.cy);
        const sizeDiff =
          Math.abs(inst.bbox.width - anc.width) + Math.abs(inst.bbox.height - anc.height);
        const score = dist * 1.4 + sizeDiff * 0.6;
        if (score < bestScore) {
          secondScore = bestScore;
          bestScore = score;
          bestInst = inst;
        } else if (score < secondScore) {
          secondScore = score;
        }
      }
      this.pendingAnchorGeometry = null;
      const isAmbiguous =
        bestInst !== null &&
        secondScore < Number.POSITIVE_INFINITY &&
        secondScore - bestScore < 0.04;
      if (bestInst && bestScore < 0.36 && !isAmbiguous) {
        chosen = bestInst;
        this.lockOn(bestInst, nowMs);
      } else {
        this.status = "lost";
      }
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
        observedSubjectCount,
        retainedSubjectCount: 0,
        primaryBbox: null,
        primaryFaceIndices: [],
        anchorGeometry: null,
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
    for (let y = 1; y < maskHeight - 1; y += 1) {
      const row = y * maskWidth;
      for (let x = 1; x < maskWidth - 1; x += 1) {
        const i = row + x;
        if (primaryMask[i] > 0 || labelMap[i] !== 0) continue;
        const sem = semanticMask[i];
        if (sem < 16) continue;
        if (
          labelMap[i - 1] === chosenId ||
          labelMap[i + 1] === chosenId ||
          labelMap[i - maskWidth] === chosenId ||
          labelMap[i + maskWidth] === chosenId
        ) {
          softOut[i] = sem;
        }
      }
    }

    return {
      status: "tracking",
      primaryMask: softOut,
      observedSubjectCount,
      retainedSubjectCount: 1,
      primaryBbox: { ...chosen.bbox },
      primaryFaceIndices: [...chosen.matchedFaceIndices],
      anchorGeometry: {
        cx: chosen.cx,
        cy: chosen.cy,
        width: chosen.bbox.width,
        height: chosen.bbox.height,
      },
      processingMs: Math.round((performance.now() - t0) * 10) / 10,
    };
  }

  private lockOn(inst: ObservedSubjectInstance, nowMs: number): void {
    this.tracked = {
      cx: inst.cx,
      cy: inst.cy,
      vx: 0,
      vy: 0,
      width: inst.bbox.width,
      height: inst.bbox.height,
      areaRatio: inst.areaRatio,
      colorHist: new Float32Array(inst.colorHist),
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
