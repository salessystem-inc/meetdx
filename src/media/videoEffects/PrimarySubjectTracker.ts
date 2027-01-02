import type { TrackedFaceRegion } from "./FaceTracker";
import type { CropRectNormalized, SubjectTrackingStatus } from "./types";
import { FULL_FRAME_CROP } from "./types";

export const PRIMARY_SUBJECT_BACKEND_ID = "meetdx-video-memory-tracker-v4";

/**
 * v0.10.0 (Pillar 1 — OSS Report Section 4.1): Swappable tracking adapter contract so
 * future backends (e.g. BodyPix multi-person or offline-verified Mask Tracker) can be
 * benchmarked side-by-side against the same compositor & test suite.
 */
export interface PrimarySubjectTrackingAdapter {
  readonly backendId: string;
  readonly currentStatus: SubjectTrackingStatus;
  readonly isReselectionRequired: boolean;
  reset(cameraSourceEpoch?: number): void;
  applySelectionIntent(intent: PrimarySubjectSelectionIntent | null): void;
  processFrame(params: {
    semanticMask: Uint8ClampedArray;
    maskWidth: number;
    maskHeight: number;
    rgba: Uint8ClampedArray;
    rgbaWidth: number;
    rgbaHeight: number;
    faces: ReadonlyArray<TrackedFaceRegion>;
    nowMs: number;
  }): PrimarySubjectFrameResult;
}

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
  /** Ephemeral expiry timestamp (ms) for one-shot handoff validation */
  expiresAtMs?: number;
}

export interface PrimarySubjectSelectionIntent {
  mode: "auto" | "explicit_point" | "reselect" | "handoff_target";
  cameraSourceEpoch: number;
  selectionRevision: number;
  /** Monotonic handoff counter incremented per Apply/preview transaction */
  handoffNonce?: number;
  rawPoint?: NormalizedPoint | null;
  anchorGeometry?: PrimarySubjectAnchorGeometry | null;
  /** Ephemeral in-memory torso color signature for cross-engine handoff (never persisted/logged) */
  colorHist?: Float32Array | null;
  issuedAtMs: number;
  /** M925-04: True when a previously acquired primary subject is currently lost — Apply MUST NOT re-acquire a stranger! */
  preserveLostLock?: boolean;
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
  /** v0.10.10: Count of observed instances meeting auto-subject significance (>=2.5% area or face-backed) */
  significantObservedSubjectCount?: number;
  retainedSubjectCount: number;
  primaryBbox: SubjectBoxNormalized | null;
  primaryFaceIndices: number[];
  anchorGeometry: PrimarySubjectAnchorGeometry | null;
  /** Ephemeral session-only color histogram of tracked primary subject (never serialized) */
  colorHist: Float32Array | null;
  reselectionRequired: boolean;
  processingMs: number;
  /** v0.10.0 (Pillar 1): Video-memory mask overlap ratio [0..1] & bystander diagnostics */
  maskOverlapRatio?: number | null;
  confirmedBystanderCount?: number;
  tentativeBystanderCount?: number;
  /** v0.10.7 (DIAG-01): Transition cause for this frame */
  transitionReason?: string | null;
}

export interface SubjectTransitionEvent {
  seq: number;
  atMs: number;
  fromStatus: SubjectTrackingStatus;
  toStatus: SubjectTrackingStatus;
  fromReselectionRequired: boolean;
  toReselectionRequired: boolean;
  reason: string;
  resetGeneration: number;
  observedCount: number;
  bestScore?: number | null;
  ambiguous?: boolean;
}

export interface PendingAnchorDiagnostic {
  issuedAtMs: number | null;
  observedAtMs: number | null;
  expiresAtMs: number | null;
  graceDeadlineMs: number | null;
  consumedAtMs: number | null;
  state: "none" | "pending" | "consumed" | "expired" | "failed";
}

export interface BystanderDiagnosticEvent {
  seq: number;
  atMs: number;
  action:
    | "confirmed"
    | "self_fragment_suppressed"
    | "arm_fragment_suppressed"
    | "pruned_sliver_expired"
    | "pruned_handoff_enclosed"
    | "pruned_solo_exit"
    | "pruned_deep_expired_primary_verified"
    | "deep_occlusion_expired";
  minX: number;
  maxX: number;
  reason: string;
}

export interface CandidateMatchDiagnostic {
  labelId: number;
  cx: number;
  cy: number;
  dist: number;
  distanceMetric: "horizontal_dx" | "euclidean_2d";
  matchMethod: "occluded_primary" | "normal" | "solo_fast_translation" | "lockout";
  colorSim: number;
  areaRatioDiff: number;
  reason: string;
}

export interface LastMatchDiagnostics {
  atMs: number;
  predX: number;
  predY: number;
  maxAllowedDist: number;
  absenceMs: number;
  emptyAbsenceMs: number;
  candidates: CandidateMatchDiagnostic[];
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
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  width: number;
  height: number;
  areaRatio: number;
  colorHist: Float32Array;
  dominantR: number;
  dominantG: number;
  dominantB: number;
  lastPrimaryFaceCenter: NormalizedPoint | null;
  lastPrimaryFaceBox: SubjectBoxNormalized | null;
  lastSeenAtMs: number;
  consecutiveHits: number;
  lostSinceMs: number | null;
  /** v0.10.0 (Pillar 1): Previous primary mask memory for hand-over-face / gesture continuity */
  lastPrimaryMask?: Uint8ClampedArray | null;
  lastPrimaryMaskW?: number;
  lastPrimaryMaskH?: number;
  /** M106-04 (v0.10.9): Set after a silent frame-delivery pause (>1.5s) or clock reversal until re-verified */
  staleAfterGap?: boolean;
  /** M1015-01 (v0.10.16): Timestamp when scene actually became empty (observedSubjectCount===0), distinct from match-failure lostSinceMs */
  emptyAbsenceSinceMs?: number | null;
}

interface TrackedFaceOnlyState {
  cx: number;
  cy: number;
  width: number;
  height: number;
  lastSeenAtMs: number;
  lostSinceMs: number | null;
}

interface RecentBystanderMemory {
  cx: number;
  cy: number;
  vx: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  /** Full unoccluded width/height observed when separated (never shrunk by occluded slivers!) */
  fullWidth: number;
  fullHeight: number;
  /** Effective known width (kept at fullWidth during occlusion for continuous protection) */
  width: number;
  height: number;
  /** Most recent raw visible fragment width (may be a thin sliver while occluded) */
  visibleWidth: number;
  occluded: boolean;
  /** M919-01: Timestamp when bystander became deeply occluded (zero protrusion on either side), or null */
  deepOccludedSinceMs: number | null;
  fullObservedAtMs: number;
  colorHist: Float32Array;
  lastSeenAtMs: number;
  /** M932-01 (P1): Distinguish independently confirmed bystanders from tentative self-derived fragments */
  evidence?: "confirmed" | "tentative";
  /** M1011-01 (P1): Timestamp of last truly independent (non-sliver, non-self-cut) observation */
  lastIndependentAtMs?: number;
  /** M1011-01 (P1): Origin classification */
  origin?: "independent" | "self_fragment";
  /** M1015-02 (P1): True if this bystander was ever backed by a distinct detected face */
  confirmedByFace?: boolean;
  /** M1016-01 (P1): First observation timestamp for narrow-gap tentative persistence promotion */
  firstSeenAtMs?: number;
  /** M1020-01 (P1): Exact provenance reason that promoted this bystander to confirmed */
  confirmReason?: "distinct_face" | "separate_component" | "foreign_color_full_height";
}

export interface PrimarySubjectTrackerSnapshot {
  status: SubjectTrackingStatus;
  tracked: TrackedSubjectState | null;
  trackedFaceOnly: TrackedFaceOnlyState | null;
  lastActiveTrackingMode: "body" | "face_only" | null;
  recentBystanders: RecentBystanderMemory[];
  lastAppliedSelectionRevision: number;
  lastAppliedHandoffNonce: number;
  lastCameraSourceEpoch: number;
  pendingExplicitPoint: NormalizedPoint | null;
  pendingAnchorGeometry: PrimarySubjectAnchorGeometry | null;
  pendingAnchorColorHist: Float32Array | null;
  pendingAnchorGraceDeadlineMs: number | null;
  reselectionRequired: boolean;
}

const COLOR_BINS_PER_CH = 4;
const COLOR_HIST_LEN = COLOR_BINS_PER_CH * COLOR_BINS_PER_CH * COLOR_BINS_PER_CH;
const FG_BINARY_THRESHOLD = 110;
const MIN_SUBJECT_AREA_RATIO = 0.008;
const MIN_AUTO_ACQUIRE_AREA_RATIO = 0.025;
const SHORT_OCCLUSION_RECOVERY_MS = 1_600;
const LONG_ABSENCE_LOCKOUT_MS = 4_000;
/** M1015-01 (v0.10.16): Lockout threshold when a person stays continuously visible but unmatchable */
const LONG_CONTINUOUS_MATCH_FAILURE_LOCKOUT_MS = 15_000;
/** M106-04 (v0.10.7): Max source-frame interval where short video-memory / face-continuity bonuses apply */
const MAX_CONTINUOUS_MEMORY_GAP_MS = 1_500;
const MAX_TRANSITION_HISTORY = 12;
const HANDOFF_EMPTY_GRACE_MS = 2_500;
const RECENT_BYSTANDER_TTL_MS = 2_000;
const TENTATIVE_BYSTANDER_TTL_MS = 450;
const DEEP_OCCLUSION_MAX_MS = 2_000;
/** M1011-01 (v0.10.12): Max lifetime of a sliver-only occluded bystander with zero fresh independent observation */
const MAX_SLIVER_ONLY_LIFETIME_MS = 4_500;
const MAX_BYSTANDER_EVENT_HISTORY = 12;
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
  recentBystanders: ReadonlyArray<RecentBystanderMemory>;
}): {
  labelMap: Int16Array;
  instances: ObservedSubjectInstance[];
  occludedFragmentLabels: Set<number>;
  occludedPrimaryLabels: Set<number>;
  deepOccludedBystanders: Array<{
    bystanderIndex: number;
    compMinNorm: number;
    compMaxNorm: number;
  }>;
  unbackedCutLabels: Set<number>;
  labelCompIds: Map<number, number>;
} {
  const {
    mask,
    rgba,
    rgbaWidth,
    rgbaHeight,
    width,
    height,
    faces,
    trackedPrimary,
    recentBystanders,
  } = params;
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
  const occludedFragmentLabels = new Set<number>();
  const occludedPrimaryLabels = new Set<number>();
  const unbackedCutLabels = new Set<number>();
  const labelCompIds = new Map<number, number>();
  const deepOccludedBystanders: Array<{
    bystanderIndex: number;
    compMinNorm: number;
    compMaxNorm: number;
  }> = [];

  for (const comp of comps) {
    const seeds: InternalSeed[] = [];
    const compW = comp.maxX - comp.minX + 1;
    const compH = comp.maxY - comp.minY + 1;
    const compNormW = compW / width;

    const colCounts = new Int32Array(compW);
    const colTopY = new Int32Array(compW).fill(height);
    const colBotY = new Int32Array(compW).fill(-1);
    const colBins = new Int32Array(compW * COLOR_HIST_LEN);
    const crownMaxY = comp.minY + Math.max(4, Math.round(compH * 0.24));
    const colCrownCount = new Int32Array(compW);
    const colCrownR = new Float32Array(compW);
    const colCrownG = new Float32Array(compW);
    const colCrownB = new Float32Array(compW);
    const colPixels: Array<Array<[number, number, number, number]>> = Array.from(
      { length: compW },
      () => []
    );

    for (const idx of comp.pixels) {
      const x = idx % width;
      const y = (idx - x) / width;
      const lx = x - comp.minX;
      colCounts[lx] += 1;
      if (y < colTopY[lx]) colTopY[lx] = y;
      if (y > colBotY[lx]) colBotY[lx] = y;
      const [r, g, b] = sampleRgbAt(x, y);
      colPixels[lx].push([y, r, g, b]);
      if (y <= crownMaxY) {
        colCrownCount[lx] += 1;
        colCrownR[lx] += r;
        colCrownG[lx] += g;
        colCrownB[lx] += b;
      }
      const bin = ((r >> 6) << 4) | ((g >> 6) << 2) | (b >> 6);
      colBins[lx * COLOR_HIST_LEN + bin] += 1;
    }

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

    let directPartitioned = false;
    let trackedOverlapsComp = false;

    // 2b. Tracked primary seed + M092-02/M910-02 touching & same-color overlapping bystander exclusion!
    if (trackedPrimary) {
      const predNormX = Math.max(0, Math.min(1, trackedPrimary.cx + trackedPrimary.vx));
      const predNormY = Math.max(0, Math.min(1, trackedPrimary.cy + trackedPrimary.vy));
      const predMinX = Math.max(0, trackedPrimary.minX + trackedPrimary.vx);
      const predMaxX = Math.min(1, trackedPrimary.maxX + trackedPrimary.vx);
      const px = Math.min(width - 1, Math.max(0, Math.round(predNormX * width)));
      const py = Math.min(height - 1, Math.max(0, Math.round(predNormY * height)));
      trackedOverlapsComp =
        compMap[py * width + px] === comp.id ||
        (px >= comp.minX - 2 && px <= comp.maxX + 2 && py >= comp.minY - 2 && py <= comp.maxY + 2);

      if (trackedOverlapsComp) {
        const curCxPx = Math.min(width - 1, Math.max(0, Math.round(trackedPrimary.cx * width)));
        const closeSeedRadius = Math.max(8, trackedPrimary.width * width * 0.45);
        // v0.10.20 (M1016-01): Never inject a phantom 2nd `fromTrackedPrimary` seed onto the user's
        // own extended arm when velocity extrapolation `tr.cx + tr.vx` overshoots their own face!
        const seedMatchesPriorPrimaryFace = Boolean(
          trackedPrimary.lastPrimaryFaceCenter &&
            seeds.some(
              (s) =>
                s.faceIdx !== null &&
                faces[s.faceIdx] &&
                Math.hypot(
                  faces[s.faceIdx].center.x - trackedPrimary.lastPrimaryFaceCenter!.x,
                  faces[s.faceIdx].center.y - trackedPrimary.lastPrimaryFaceCenter!.y
                ) <= 0.14
            )
        );
        const hasCloseSeed =
          seedMatchesPriorPrimaryFace ||
          seeds.some(
            (s) => Math.abs(s.x - px) < closeSeedRadius || Math.abs(s.x - curCxPx) < closeSeedRadius
          );
        const compAreaRatio = comp.pixels.length / totalPx;
        // M932-01 (P1): NEVER inject a phantom second seed onto a single-person-sized component
        // when the user reverses direction at low FPS and `predNormX` overshoots their single face!
        const compCouldHoldTwo =
          compNormW > trackedPrimary.width * 1.14 ||
          compAreaRatio > trackedPrimary.areaRatio * 1.14 ||
          recentBystanders.some((rb) => rb.evidence !== "tentative");
        if (!hasCloseSeed && seeds.length >= 1 && compCouldHoldTwo) {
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

        if (seeds.length <= 1) {
          const envMinPx = Math.round(predMinX * width);
          const envMaxPx = Math.round(predMaxX * width);

          // M919-01 & M921-01 (P1): Assign each separate component (`c2.id !== comp.id`) 1-to-1 to its
          // closest matching `recentBystanders` entry so separate 3rd person C claims ONLY `rb_C` and
          // NEVER falsely marks an emerging/crossing `rb_B` as `stillSeparate`!
          const separateBystanderIndices = new Set<number>();
          const sepPairs: Array<{ c2Id: number; bi: number; dist: number }> = [];
          for (const c2 of comps) {
            if (c2.id === comp.id) continue;
            const c2Cx = ((c2.minX + c2.maxX) * 0.5) / width;
            for (let bi = 0; bi < recentBystanders.length; bi += 1) {
              const rb = recentBystanders[bi];
              const predRbCx = rb.cx + rb.vx;
              const dCur = Math.abs(c2Cx - rb.cx);
              const dPred = Math.abs(c2Cx - predRbCx);
              const dist = Math.min(dCur, dPred);
              if (dCur < 0.16 || dPred < 0.22) {
                sepPairs.push({ c2Id: c2.id, bi, dist });
              }
            }
          }
          sepPairs.sort((a, b) => a.dist - b.dist);
          const claimedC2 = new Set<number>();
          for (const pair of sepPairs) {
            if (claimedC2.has(pair.c2Id) || separateBystanderIndices.has(pair.bi)) continue;
            claimedC2.add(pair.c2Id);
            separateBystanderIndices.add(pair.bi);
          }
          // v0.9.27 (M921-01 / M925-01): If 2+ bystanders (e.g. B and C) merged into ONE separate
          // non-primary component `c2` completely outside primary `comp`, mark EVERY bystander whose
          // center `rb.cx` lies directly inside `c2`'s horizontal span as separate so the second
          // bystander NEVER falsely triggers deep occlusion on solo primary A!
          for (let bi = 0; bi < recentBystanders.length; bi += 1) {
            if (separateBystanderIndices.has(bi)) continue;
            const rb = recentBystanders[bi];
            const insideSeparateComp = comps.some((c2) => {
              if (c2.id === comp.id) return false;
              const c2MinNorm = c2.minX / width;
              const c2MaxNorm = (c2.maxX + 1) / width;
              return rb.cx >= c2MinNorm - 0.02 && rb.cx <= c2MaxNorm + 0.02;
            });
            if (insideSeparateComp) {
              separateBystanderIndices.add(bi);
            }
          }

          let colorForeignCount = 0;
          let primaryMatchCount = 0;
          for (const idx of comp.pixels) {
            const x = idx % width;
            const y = (idx - x) / width;
            const [r, g, b] = sampleRgbAt(x, y);
            if (pixelColorAffinity(trackedPrimary.colorHist, r, g, b) < 0.04) {
              colorForeignCount += 1;
            } else {
              primaryMatchCount += 1;
            }
          }

          const minForeignPx = Math.max(
            minCompPx,
            Math.round(trackedPrimary.areaRatio * totalPx * 0.14)
          );

          let workPixels: number[] = comp.pixels;
          let workMinX = comp.minX;
          let workMaxX = comp.maxX;
          let workMinY = comp.minY;
          let workColTopY = colTopY;

          // Step 1: Foreign-color separation (e.g. different-colored B or 3rd person C touching A+B)
          if (colorForeignCount >= minForeignPx && primaryMatchCount >= minCompPx) {
            const pId = ++nextLabelId;
            const rawFId = ++nextLabelId;
            for (const idx of comp.pixels) {
              const x = idx % width;
              const y = (idx - x) / width;
              const [r, g, b] = sampleRgbAt(x, y);
              labelMap[idx] = pixelColorAffinity(trackedPrimary.colorHist, r, g, b) < 0.04 ? rawFId : pId;
            }
            // M925-01: Split `rawFId` into spatially connected foreign islands and drop < minCompPx edge specks
            // so a 1px anti-aliased edge on the far side of A can NEVER stretch C's bbox across A!
            const fVisited = new Uint8Array(totalPx);
            const fQueue: number[] = [];
            const realForeignIslands: Array<{
              labelId: number;
              minX: number;
              maxX: number;
              minY: number;
            }> = [];
            for (const startIdx of comp.pixels) {
              if (labelMap[startIdx] !== rawFId || fVisited[startIdx]) continue;
              fVisited[startIdx] = 1;
              fQueue.length = 0;
              fQueue.push(startIdx);
              const fPix: number[] = [];
              let fiMinX = width;
              let fiMaxX = -1;
              let fiMinY = height;
              let fiMaxY = -1;
              let head = 0;
              while (head < fQueue.length) {
                const cur = fQueue[head++];
                fPix.push(cur);
                const cx0 = cur % width;
                const cy0 = (cur - cx0) / width;
                if (cx0 < fiMinX) fiMinX = cx0;
                if (cx0 > fiMaxX) fiMaxX = cx0;
                if (cy0 < fiMinY) fiMinY = cy0;
                if (cy0 > fiMaxY) fiMaxY = cy0;
                if (cx0 > 0) {
                  const nb = cur - 1;
                  if (labelMap[nb] === rawFId && !fVisited[nb]) { fVisited[nb] = 1; fQueue.push(nb); }
                }
                if (cx0 + 1 < width) {
                  const nb = cur + 1;
                  if (labelMap[nb] === rawFId && !fVisited[nb]) { fVisited[nb] = 1; fQueue.push(nb); }
                }
                if (cy0 > 0) {
                  const nb = cur - width;
                  if (labelMap[nb] === rawFId && !fVisited[nb]) { fVisited[nb] = 1; fQueue.push(nb); }
                }
                if (cy0 + 1 < height) {
                  const nb = cur + width;
                  if (labelMap[nb] === rawFId && !fVisited[nb]) { fVisited[nb] = 1; fQueue.push(nb); }
                }
              }
              // M936-01 (P1): A short connected foreign-color region (e.g., an extended red sleeve or
              // bare hand raised in front of a dark shirt, height < 45% of primary) with NO matching
              // confirmed bystander and NO distinct second face is a self-appendage — keep it on `pId`!
              const fiHeightNorm = fiMaxY >= fiMinY ? (fiMaxY - fiMinY + 1) / height : 0;
              const fiMinNorm = fiMinX / width;
              const fiMaxNorm = (fiMaxX + 1) / width;
              const fiCxNorm = (fiMinNorm + fiMaxNorm) * 0.5;
              const matchesConfirmedBystander = recentBystanders.some(
                (rb) =>
                  rb.evidence !== "tentative" &&
                  (Math.abs(rb.cx - fiCxNorm) < 0.24 ||
                    (rb.occluded && rb.maxX >= fiMinNorm - 0.02 && rb.minX <= fiMaxNorm + 0.02))
              );
              const singleSeedFaceIdx = seeds.length === 1 ? seeds[0].faceIdx : null;
              const hasOtherFaceOnIsland = faces.some(
                (f, fi) =>
                  fi !== singleSeedFaceIdx &&
                  f.center.x >= fiMinNorm - 0.04 &&
                  f.center.x <= fiMaxNorm + 0.04
              );
              const fiWidthNorm = fiMaxX >= fiMinX ? (fiMaxX - fiMinX + 1) / width : 0;
              const overlapsPrimaryEnv = fiMaxNorm >= predMinX && fiMinNorm <= predMaxX;
              const floatsAboveBottom =
                fiMaxY >= 0 && fiMaxY < comp.maxY - Math.round(height * 0.12);
              const hasPrimaryFaceContext =
                faces.length > 0 || trackedPrimary.lastPrimaryFaceCenter !== null;
              const hasAnyConfirmedBystander = recentBystanders.some(
                (rb) => rb.evidence !== "tentative"
              );
              // M1020-01 (P1): When the scene is truly solo (0 confirmed bystanders ever observed
              // and <= 1 detected face, with NO second face on this island), a connected foreign-colored
              // sleeve, jacket, or lit forearm on the tracked user's OWN silhouette MUST NOT be split out
              // as a bystander or feed the bystander-head `-1` slicer! (Real multi-person touching/overlap
              // cases like M925-02, M919-01, M921-01, M092-02 have an independently confirmed bystander in
              // `recentBystanders` or a 2nd detected face.)
              const soloConnectedContrastSleeveOrArm =
                hasPrimaryFaceContext &&
                faces.length === 1 &&
                !hasAnyConfirmedBystander &&
                !hasOtherFaceOnIsland;
              const isSelfAppendageOrHand =
                soloConnectedContrastSleeveOrArm ||
                (hasPrimaryFaceContext &&
                  !matchesConfirmedBystander &&
                  !hasOtherFaceOnIsland &&
                  (fiHeightNorm < trackedPrimary.height * 0.45 ||
                    (floatsAboveBottom && fiHeightNorm < trackedPrimary.height * 0.68) ||
                    (fiWidthNorm < 0.11 && overlapsPrimaryEnv)));
              if (fPix.length < minCompPx) {
                for (const pixIdx of fPix) labelMap[pixIdx] = -1;
              } else if (isSelfAppendageOrHand) {
                for (const pixIdx of fPix) labelMap[pixIdx] = pId;
              } else {
                const fIslId = realForeignIslands.length === 0 ? rawFId : ++nextLabelId;
                if (fIslId !== rawFId) {
                  for (const pixIdx of fPix) labelMap[pixIdx] = fIslId;
                }
                realForeignIslands.push({
                  labelId: fIslId,
                  minX: fiMinX,
                  maxX: fiMaxX,
                  minY: fiMinY,
                });
              }
            }
            if (realForeignIslands.length === 0) {
              for (const idx of comp.pixels) {
                labelMap[idx] = 0;
              }
            } else {
            // M919-01 & M925-02: Exclude each real full-height foreign bystander's skin-colored head/neck
            // sitting above its torso (self hands/arms are already kept on `pId` by `isSelfAppendageOrHand`).
            const aHeadMinX = Math.round((predNormX - trackedPrimary.width * 0.25) * width);
            const aHeadMaxX = Math.round((predNormX + trackedPrimary.width * 0.25) * width);
            for (const fIsl of realForeignIslands) {
              const fCx = (fIsl.minX + fIsl.maxX) * 0.5;
              const fW = fIsl.maxX - fIsl.minX + 1;
              const headHalfW = Math.max(4, fW * 0.36);
              const headTopY = Math.max(comp.minY, fIsl.minY - Math.max(10, Math.round(fW * 0.85)));
              for (const idx of comp.pixels) {
                if (labelMap[idx] !== pId) continue;
                const x = idx % width;
                const y = (idx - x) / width;
                if (Math.abs(x - fCx) <= headHalfW && y >= headTopY && y <= fIsl.minY + 3) {
                  labelMap[idx] = x >= aHeadMinX && x <= aHeadMaxX ? -1 : fIsl.labelId;
                }
              }
            }
            // M921-01 & v0.9.24: Separate spatially disconnected `pId` islands; keep ALL islands
            // overlapping tracked primary's horizontal envelope `[predMinX - 0.02, predMaxX + 0.02]`
            // (so foreign-color crossing splitting A temporarily keeps both halves of A), while
            // ejecting islands strictly outside A's envelope (e.g. 3rd person C separated by B)!
            const pVisited = new Uint8Array(totalPx);
            const pIslands: Array<{
              pixels: number[];
              cx: number;
              cy: number;
              minNormX: number;
              maxNormX: number;
            }> = [];
            const pQueue: number[] = [];
            for (const startIdx of comp.pixels) {
              if (labelMap[startIdx] !== pId || pVisited[startIdx]) continue;
              pVisited[startIdx] = 1;
              pQueue.length = 0;
              pQueue.push(startIdx);
              const islandPix: number[] = [];
              let iMinX = width;
              let iMaxX = -1;
              let sumX = 0;
              let sumY = 0;
              let head = 0;
              while (head < pQueue.length) {
                const cur = pQueue[head++];
                islandPix.push(cur);
                const cx0 = cur % width;
                const cy0 = (cur - cx0) / width;
                if (cx0 < iMinX) iMinX = cx0;
                if (cx0 > iMaxX) iMaxX = cx0;
                sumX += cx0;
                sumY += cy0;
                if (cx0 > 0) {
                  const nb = cur - 1;
                  if (labelMap[nb] === pId && !pVisited[nb]) { pVisited[nb] = 1; pQueue.push(nb); }
                }
                if (cx0 + 1 < width) {
                  const nb = cur + 1;
                  if (labelMap[nb] === pId && !pVisited[nb]) { pVisited[nb] = 1; pQueue.push(nb); }
                }
                if (cy0 > 0) {
                  const nb = cur - width;
                  if (labelMap[nb] === pId && !pVisited[nb]) { pVisited[nb] = 1; pQueue.push(nb); }
                }
                if (cy0 + 1 < height) {
                  const nb = cur + width;
                  if (labelMap[nb] === pId && !pVisited[nb]) { pVisited[nb] = 1; pQueue.push(nb); }
                }
              }
              pIslands.push({
                pixels: islandPix,
                cx: sumX / islandPix.length / width,
                cy: sumY / islandPix.length / height,
                minNormX: iMinX / width,
                maxNormX: (iMaxX + 1) / width,
              });
            }
            const keptWorkPixels: number[] = [];
            for (const isl of pIslands) {
              if (isl.maxNormX >= predMinX - 0.02 && isl.minNormX <= predMaxX + 0.02) {
                for (const pixIdx of isl.pixels) keptWorkPixels.push(pixIdx);
              } else {
                const extraId = ++nextLabelId;
                for (const pixIdx of isl.pixels) {
                  labelMap[pixIdx] = extraId;
                }
              }
            }
            if (keptWorkPixels.length === 0 && pIslands.length > 0) {
              let bestIslandIdx = 0;
              let bestIslandDist = Number.POSITIVE_INFINITY;
              for (let ii = 0; ii < pIslands.length; ii += 1) {
                const d = Math.hypot(pIslands[ii].cx - predNormX, pIslands[ii].cy - predNormY);
                if (d < bestIslandDist) {
                  bestIslandDist = d;
                  bestIslandIdx = ii;
                }
              }
              for (const pixIdx of pIslands[bestIslandIdx].pixels) {
                labelMap[pixIdx] = pId;
                keptWorkPixels.push(pixIdx);
              }
            }
            for (const fIsl of realForeignIslands) {
              if (fIsl.minX <= envMaxPx && fIsl.maxX >= envMinPx) {
                occludedPrimaryLabels.add(pId);
              }
              const strippedForeignCx = ((fIsl.minX + fIsl.maxX) * 0.5) / width;
              let bestForeignBi = -1;
              let bestForeignDist = 0.18;
              for (let bi = 0; bi < recentBystanders.length; bi += 1) {
                if (separateBystanderIndices.has(bi)) continue;
                const d = Math.abs(strippedForeignCx - recentBystanders[bi].cx);
                if (d < bestForeignDist) {
                  bestForeignDist = d;
                  bestForeignBi = bi;
                }
              }
              if (bestForeignBi >= 0) {
                separateBystanderIndices.add(bestForeignBi);
              }
            }
            if (keptWorkPixels.length > 0) {
              workPixels = keptWorkPixels;
              workMinX = width;
              workMaxX = -1;
              workMinY = height;
              for (const idx of workPixels) {
                const x = idx % width;
                const y = (idx - x) / width;
                if (x < workMinX) workMinX = x;
                if (x > workMaxX) workMaxX = x;
                if (y < workMinY) workMinY = y;
              }
              const wLen = Math.max(1, workMaxX - workMinX + 1);
              workColTopY = new Int32Array(wLen).fill(height);
              for (const idx of workPixels) {
                const x = idx % width;
                const y = (idx - x) / width;
                const lx = x - workMinX;
                if (y < workColTopY[lx]) workColTopY[lx] = y;
              }
            }
            directPartitioned = true;
            }
          }

          // Step 2 (v0.9.24): Continue horizontal-protrusion / known-bystander / deep-occlusion separation
          // on `workPixels` (either the full component OR the primary-affinity island remaining after
          // stripping a foreign-colored 3rd person C from a 3-person merge `C + B + A`!)
          const workCompW = Math.max(1, workMaxX - workMinX + 1);
          const workCompNormW = workCompW / width;
          const workAreaRatio = workPixels.length / totalPx;
          const workMinNorm = workMinX / width;
          const workMaxNorm = (workMaxX + 1) / width;
          const rightProtrudeNorm = workMaxNorm - predMaxX;
          const leftProtrudeNorm = predMinX - workMinNorm;
          const activeBystanderIndices: number[] = [];
          for (let bi = 0; bi < recentBystanders.length; bi += 1) {
            if (separateBystanderIndices.has(bi)) continue;
            const rb = recentBystanders[bi];
            // M932-01 (P1): Only independently confirmed bystanders may drive Step 2 exclusion/cuts!
            if (rb.evidence === "tentative") continue;
            const predRbMin = Math.max(0, Math.min(rb.minX, rb.minX + rb.vx)) - 0.04;
            const predRbMax = Math.min(1, Math.max(rb.maxX, rb.maxX + rb.vx)) + 0.04;
            if (rb.occluded || (predRbMax >= workMinNorm && predRbMin <= workMaxNorm)) {
              activeBystanderIndices.push(bi);
            }
          }

          const hasActiveBystander = activeBystanderIndices.length > 0;
          const hasUnmatchedRecentBystander = recentBystanders.some(
            (rb, bi) => !separateBystanderIndices.has(bi) && rb.evidence !== "tentative"
          );
          // M930-01 & M910-02/M915-01:
          // - When a bystander is actively overlapping (`hasActiveBystander`), check width, area, or protrusion.
          // - When a known bystander vanished from their separate slot (`hasUnmatchedRecentBystander`, e.g. fast
          //   1-frame jump into overlap), require genuine width (>1.09x) or area (>1.08x) growth so fast
          //   overlap jumps are caught while constant-width rigid solo sway still NEVER slices the user!
          // - When truly solo, require strong width/area growth (>1.14x).
          const expandedHorizontally = hasActiveBystander
            ? workCompNormW > trackedPrimary.width * 1.09 ||
              rightProtrudeNorm > 0.02 ||
              leftProtrudeNorm > 0.02
            : hasUnmatchedRecentBystander
              ? workCompNormW > trackedPrimary.width * 1.09
              : workCompNormW > trackedPrimary.width * 1.14;
          const expandedArea =
            workAreaRatio >
            trackedPrimary.areaRatio * (hasActiveBystander || hasUnmatchedRecentBystander ? 1.08 : 1.14);

          if (workPixels.length > 0 && (expandedHorizontally || expandedArea || hasActiveBystander)) {
            const protrudeThresh = hasActiveBystander ? 0.004 : 0.015;
            const rightSide =
              rightProtrudeNorm >= leftProtrudeNorm && rightProtrudeNorm > protrudeThresh;
            const leftSide = !rightSide && leftProtrudeNorm > protrudeThresh;

            if (rightSide || leftSide) {
              const boundaryTargetPx = rightSide ? envMaxPx : envMinPx;
              let bestSeamX = boundaryTargetPx;
              let bestStepScore = 0;
              let bystanderTopY = workMinY;

              const searchLo = Math.max(
                workMinX + 2,
                boundaryTargetPx - Math.max(4, Math.round(width * 0.04))
              );
              const searchHi = Math.min(
                workMaxX - 2,
                boundaryTargetPx + Math.max(4, Math.round(width * 0.04))
              );
              for (let sx = searchLo; sx <= searchHi; sx += 1) {
                const lx = sx - workMinX;
                const stepY = Math.abs(workColTopY[lx] - workColTopY[lx - 1]);
                if (stepY > bestStepScore) {
                  bestStepScore = stepY;
                  bestSeamX = sx;
                  bystanderTopY = rightSide ? workColTopY[lx] : workColTopY[lx - 1];
                }
              }

              // M925-01 (P1): Evaluate ALL same-side active bystanders (never just the first `.find()` element!)
              // so when close 3rd person C (w=0.068) AND crossing B (w=0.182) merge on the same side of A,
              // we protect the combined span & preserve EVERY active bystander's occlusion memory!
              const sameSideActiveIndices = activeBystanderIndices.filter((bi) => {
                const rb = recentBystanders[bi];
                return rightSide ? rb.cx > trackedPrimary.cx : rb.cx < trackedPrimary.cx;
              });
              const nonSeparateSameSideIndices: number[] = [];
              for (let bi = 0; bi < recentBystanders.length; bi += 1) {
                if (separateBystanderIndices.has(bi)) continue;
                const rb = recentBystanders[bi];
                if (rb.evidence === "tentative") continue;
                if (rightSide ? rb.cx > trackedPrimary.cx : rb.cx < trackedPrimary.cx) {
                  nonSeparateSameSideIndices.push(bi);
                }
              }
              const candidateSideIndices =
                sameSideActiveIndices.length > 0
                  ? sameSideActiveIndices
                  : nonSeparateSameSideIndices.length > 0
                    ? nonSeparateSameSideIndices
                    : activeBystanderIndices.filter((bi) => recentBystanders[bi].occluded).length > 0
                      ? activeBystanderIndices.filter((bi) => recentBystanders[bi].occluded)
                      : activeBystanderIndices;

              const sortedSideIndices = [...candidateSideIndices].sort((a, b) => {
                const ra = recentBystanders[a];
                const rb = recentBystanders[b];
                if (ra.occluded !== rb.occluded) return ra.occluded ? -1 : 1;
                const da = Math.abs(ra.cx - trackedPrimary.cx);
                const db = Math.abs(rb.cx - trackedPrimary.cx);
                return da - db;
              });
              const matchedIdx = sortedSideIndices[0];
              const sideBystander =
                matchedIdx !== undefined ? recentBystanders[matchedIdx] : undefined;

              const hasClearStep = bestStepScore >= Math.max(3, Math.round(height * 0.05));
              const protrudeWidthPx = rightSide
                ? workMaxX - bestSeamX + 1
                : bestSeamX - workMinX;

              const seamNormX = bestSeamX / width;
              const cutsDetectedFace = faces.some(
                (f) => seamNormX > f.bbox.x + 0.005 && seamNormX < f.bbox.x + f.bbox.width - 0.005
              );
              // M932-01 (P1) Appendage Veto: Measure vertical span strictly OUTSIDE primary's
              // horizontal envelope (`envMaxPx` / `envMinPx`). An extended arm/hand/elbow has
              // vertical span < 55% of primary's height and MUST NOT trigger an unbacked person cut!
              let outerMinY = height;
              let outerMaxY = -1;
              let workMaxY = -1;
              for (const idx of workPixels) {
                const ox = idx % width;
                const oy = (idx - ox) / width;
                if (oy > workMaxY) workMaxY = oy;
                if ((rightSide && ox > envMaxPx) || (!rightSide && ox < envMinPx)) {
                  if (oy < outerMinY) outerMinY = oy;
                  if (oy > outerMaxY) outerMaxY = oy;
                }
              }
              const outerSpanNorm = outerMaxY >= outerMinY ? (outerMaxY - outerMinY + 1) / height : 0;
              // v0.10.19 (M1016-01): Require an unbacked full-person protrusion to reach within 7%
              // of primary's bottom edge so a raised/lowered forearm (e.g. y=0.86 vs torso y=0.972)
              // is NEVER sliced off by `allowUnbackedSideCut`, while touching bystanders at frame bottom still cut!
              const outerBotNearPrimaryBot =
                outerMaxY >= 0 && workMaxY >= 0 && outerMaxY >= workMaxY - Math.round(height * 0.07);
              // v0.10.0 (Pillar 1): A raised arm beside the head floats above the bottom of the frame
              // (`!outerBotNearPrimaryBot`) or spans <70% height — NEVER cut it as an unbacked bystander!
              const isFullHeightPersonProtrusion =
                outerSpanNorm >= trackedPrimary.height * 0.7 && outerBotNearPrimaryBot;
              const minUnbackedProtrudePx =
                faces.length === 1 && !hasActiveBystander
                  ? Math.max(8, Math.round(width * 0.1))
                  : Math.max(6, Math.round(width * 0.065));

              const allowUnbackedSideCut =
                !cutsDetectedFace &&
                isFullHeightPersonProtrusion &&
                (workCompNormW > trackedPrimary.width * 1.18 ||
                  workAreaRatio > trackedPrimary.areaRatio * 1.18) &&
                (hasClearStep || protrudeWidthPx >= Math.max(8, Math.round(width * 0.085))) &&
                protrudeWidthPx >= minUnbackedProtrudePx;

              // M1015-02 (P1): If a narrow, never-face-backed bystander memory only overlaps a floating
              // upper protrusion (not reaching lower torso), treat it as a raised arm/hand rather than slicing!
              const sideBystanderIsFloatingHandOnly = Boolean(
                sideBystander &&
                  !sideBystander.confirmedByFace &&
                  sideBystander.fullWidth < 0.14 &&
                  !outerBotNearPrimaryBot &&
                  !sideBystander.occluded
              );

              if ((sideBystander && !sideBystanderIsFloatingHandOnly) || allowUnbackedSideCut) {
                const pId = ++nextLabelId;
                const fId = ++nextLabelId;
                if (!sideBystander) {
                  unbackedCutLabels.add(fId);
                }
                let combinedFullNormW = 0;
                let anyOccluded = false;
                let anyApproaching = false;
                let anyMovedSmoothly = false;
                let minSideBystanderY = height;
                const outerEdgeNow = rightSide ? (workMaxX + 1) / width : workMinX / width;
                for (const bi of sortedSideIndices) {
                  const rb = recentBystanders[bi];
                  combinedFullNormW += Math.min(0.35, Math.max(0.06, rb.fullWidth));
                  if (rb.occluded) anyOccluded = true;
                  if (rightSide ? rb.vx < -0.005 : rb.vx > 0.005) anyApproaching = true;
                  const oPrev = rightSide ? rb.maxX : rb.minX;
                  const inD = rightSide ? oPrev - outerEdgeNow : outerEdgeNow - oPrev;
                  if (inD > 0.005 && inD <= 0.15) anyMovedSmoothly = true;
                  minSideBystanderY = Math.min(minSideBystanderY, Math.round(rb.minY * height));
                }
                const singleMaxCap = sortedSideIndices.length > 1 ? 0.58 : 0.35;
                const fullBystanderNormW = sideBystander
                  ? Math.min(singleMaxCap, Math.max(0.08, combinedFullNormW))
                  : 0;
                const fullBystanderWidthPx = Math.ceil(fullBystanderNormW * width);
                const hasOverlapUncertainty =
                  Boolean(sideBystander) &&
                  (protrudeWidthPx < Math.round(fullBystanderWidthPx * 0.72) ||
                    ((anyApproaching || anyMovedSmoothly || anyOccluded || sortedSideIndices.length > 1) &&
                      protrudeWidthPx <= fullBystanderWidthPx));

                const overlapWidthPx = hasOverlapUncertainty ? fullBystanderWidthPx + 2 : 0;
                const overlapTopY = sideBystander
                  ? hasClearStep
                    ? Math.min(bystanderTopY, minSideBystanderY)
                    : minSideBystanderY
                  : hasClearStep
                    ? bystanderTopY
                    : workMinY;
                const uncertainMinX = rightSide
                  ? Math.max(workMinX, workMaxX - overlapWidthPx + 1)
                  : workMinX;
                const uncertainMaxX = rightSide
                  ? workMaxX
                  : Math.min(workMaxX, workMinX + overlapWidthPx - 1);

                if (hasOverlapUncertainty) {
                  occludedFragmentLabels.add(fId);
                  occludedPrimaryLabels.add(pId);
                }

                let sliverPxCount = 0;
                for (const idx of workPixels) {
                  const x = idx % width;
                  const y = (idx - x) / width;
                  const isProtruding = rightSide ? x >= bestSeamX : x < bestSeamX;
                  if (isProtruding) {
                    labelMap[idx] = fId;
                    sliverPxCount += 1;
                  } else if (
                    hasOverlapUncertainty &&
                    x >= uncertainMinX &&
                    x <= uncertainMaxX &&
                    y >= overlapTopY
                  ) {
                    labelMap[idx] = -1;
                  } else {
                    labelMap[idx] = pId;
                  }
                }
                // v0.9.24 & v0.9.26 (M925-01): Register ALL merged same-side bystanders into
                // `deepOccludedBystanders` whenever multiple bystanders share a sliver OR the sliver is
                // < minCompPx; `buildAdvancedDeepBystanders(prevBystanders, usedPrev)` automatically skips
                // whichever one `fId` matched and preserves every remaining occluded bystander (e.g. B when fId matched C)!
                if (hasOverlapUncertainty && (sortedSideIndices.length > 1 || sliverPxCount < minCompPx)) {
                  for (const bi of sortedSideIndices) {
                    deepOccludedBystanders.push({
                      bystanderIndex: bi,
                      compMinNorm: workMinNorm,
                      compMaxNorm: workMaxNorm,
                    });
                  }
                }
                directPartitioned = true;
              }
            } else if (hasActiveBystander) {
              // M919-01 & M925-01: Only trigger DEEP OCCLUSION for bystanders genuinely occluded,
              // already overlapping A, or actively approaching into A — NEVER for a stationary separate
              // bystander that simply exited the frame!
              const deepCandidateIndices = activeBystanderIndices.filter((bi) => {
                const rb = recentBystanders[bi];
                const isDuplicateOfSeparate =
                  workCompNormW <= trackedPrimary.width * 1.06 &&
                  workAreaRatio <= trackedPrimary.areaRatio * 1.06 &&
                  Array.from(separateBystanderIndices).some((si) => {
                    const sep = recentBystanders[si];
                    return (
                      sep &&
                      Math.abs(sep.fullWidth - rb.fullWidth) <= 0.04 &&
                      computeHistogramSimilarity(sep.colorHist, rb.colorHist) >= 0.85
                    );
                  });
                if (isDuplicateOfSeparate) return false;
                if (rb.occluded) return true;
                if (rb.maxX > workMinNorm && rb.minX < workMaxNorm) return true;
                const approachingIntoA =
                  (rb.cx < trackedPrimary.cx && rb.vx > 0.005) ||
                  (rb.cx > trackedPrimary.cx && rb.vx < -0.005);
                if (approachingIntoA) {
                  return rb.maxX + rb.vx > workMinNorm && rb.minX + rb.vx < workMaxNorm;
                }
                return false;
              });
              if (deepCandidateIndices.length > 0) {
                const primaryBIdx = deepCandidateIndices[0];
                const rb = recentBystanders[primaryBIdx];
                const pId = ++nextLabelId;
                occludedPrimaryLabels.add(pId);
                let minBystanderY = Math.round(rb.minY * height);
                for (const bi of deepCandidateIndices) {
                  minBystanderY = Math.min(minBystanderY, Math.round(recentBystanders[bi].minY * height));
                  deepOccludedBystanders.push({
                    bystanderIndex: bi,
                    compMinNorm: workMinNorm,
                    compMaxNorm: workMaxNorm,
                  });
                }
                const overlapTopY = Math.max(workMinY, minBystanderY - 1);
                for (const idx of workPixels) {
                  const y = (idx - (idx % width)) / width;
                  labelMap[idx] = y >= overlapTopY ? -1 : pId;
                }
                directPartitioned = true;
              }
            }
          }
        }
      }
    }

    // 2c. M910-02 First-Frame & Unseeded Touching-People Splitter (any width & asymmetric pairs)
    // v0.10.0 (Pillar 1): Guard with `!trackedOverlapsComp` so raising an arm/hand beside the head
    // on an ALREADY-TRACKED solo user NEVER wipes the live face seed or cuts half the face off!
    if (!directPartitioned && !trackedOverlapsComp && seeds.length <= 1) {
      if (compW >= Math.max(16, Math.round(width * 0.22)) && compH >= 10) {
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
            if (
              peaks.length === 0 ||
              x - peaks[peaks.length - 1].x >= Math.max(8, Math.round(compW * 0.22))
            ) {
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
          const valleyCutsSingleFace =
            faces.length === 1 &&
            validatedPeaks.length >= 2 &&
            (() => {
              const f0 = faces[0];
              for (let k = 1; k < validatedPeaks.length; k += 1) {
                const aX = validatedPeaks[k - 1].x;
                const bX = validatedPeaks[k].x;
                let minVx = aX;
                let minV = Number.POSITIVE_INFINITY;
                for (let vx = aX; vx <= bX; vx += 1) {
                  if (smooth[vx] < minV) {
                    minV = smooth[vx];
                    minVx = vx;
                  }
                }
                const vNormX = (comp.minX + minVx) / width;
                if (vNormX > f0.bbox.x + 0.005 && vNormX < f0.bbox.x + f0.bbox.width - 0.005) {
                  return true;
                }
              }
              return false;
            })();
          if (validatedPeaks.length >= 2 && !valleyCutsSingleFace) {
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

      // Optimal 1D vertical seam cut scanning every split column (prefix hist + local RGB jump + top-contour step)
      if (seeds.length <= 1 && !trackedOverlapsComp && compW >= Math.max(12, Math.round(width * 0.16))) {
        const minSideW = Math.max(5, Math.round(width * 0.06));
        const totalHist = new Float32Array(COLOR_HIST_LEN);
        let totalCount = 0;
        for (let lx = 0; lx < compW; lx += 1) {
          totalCount += colCounts[lx];
          const base = lx * COLOR_HIST_LEN;
          for (let b = 0; b < COLOR_HIST_LEN; b += 1) {
            totalHist[b] += colBins[base + b];
          }
        }

        const leftAcc = new Float32Array(COLOR_HIST_LEN);
        const leftNorm = new Float32Array(COLOR_HIST_LEN);
        const rightNorm = new Float32Array(COLOR_HIST_LEN);
        let leftCount = 0;

        // Precompute prefix/suffix vertical spans for arm/sleeve appendage veto (M915-03)
        const prefixMinY = new Int32Array(compW);
        const prefixMaxY = new Int32Array(compW);
        const suffixMinY = new Int32Array(compW);
        const suffixMaxY = new Int32Array(compW);
        for (let lx = 0; lx < compW; lx += 1) {
          prefixMinY[lx] = lx === 0 ? colTopY[lx] : Math.min(prefixMinY[lx - 1], colTopY[lx]);
          prefixMaxY[lx] = lx === 0 ? colBotY[lx] : Math.max(prefixMaxY[lx - 1], colBotY[lx]);
        }
        for (let lx = compW - 1; lx >= 0; lx -= 1) {
          suffixMinY[lx] = lx === compW - 1 ? colTopY[lx] : Math.min(suffixMinY[lx + 1], colTopY[lx]);
          suffixMaxY[lx] = lx === compW - 1 ? colBotY[lx] : Math.max(suffixMaxY[lx + 1], colBotY[lx]);
        }

        const minBodySideW = Math.max(minSideW, Math.round(width * 0.085));
        const crownApexTolerance = Math.max(3, Math.round(compH * 0.12));

        let bestSplitLx = -1;
        let bestSplitScore = 0;
        let bestHistSim = 1;
        let bestLocalJump = 0;
        let bestTopStep = 0;

        for (let lx = 0; lx < compW - 1; lx += 1) {
          leftCount += colCounts[lx];
          const base = lx * COLOR_HIST_LEN;
          for (let b = 0; b < COLOR_HIST_LEN; b += 1) {
            leftAcc[b] += colBins[base + b];
          }
          const splitLx = lx + 1;
          if (splitLx < minBodySideW || compW - splitLx < minBodySideW) continue;
          const rightCount = totalCount - leftCount;
          if (leftCount < minCompPx || rightCount < minCompPx) continue;

          // M915-03 Veto 1: Never cut through a detected face!
          const splitNormX = (comp.minX + splitLx) / width;
          const cutsSingleFace = faces.some(
            (f) => splitNormX > f.bbox.x + 0.005 && splitNormX < f.bbox.x + f.bbox.width - 0.005
          );
          if (cutsSingleFace) continue;

          // M915-03 Veto 2: Arm / sleeve appendage check — both halves must have full-body vertical height (>=62% compH)
          const leftH = prefixMaxY[lx] - prefixMinY[lx] + 1;
          const rightH = suffixMaxY[splitLx] - suffixMinY[splitLx] + 1;
          if (Math.min(leftH, rightH) < compH * 0.62) continue;

          // M915-03 Veto 3: Single central head + symmetric shoulders (protects cardigans / open jackets / single-person shoulders!)
          const leftTopDrop = (prefixMinY[lx] - comp.minY) / Math.max(1, compH);
          const rightTopDrop = (suffixMinY[splitLx] - comp.minY) / Math.max(1, compH);
          const outerRightDrop = (colTopY[compW - 1] - comp.minY) / Math.max(1, compH);
          const outerLeftDrop = (colTopY[0] - comp.minY) / Math.max(1, compH);
          if (
            (leftTopDrop >= 0.20 && outerRightDrop >= 0.20) ||
            (rightTopDrop >= 0.20 && outerLeftDrop >= 0.20)
          ) {
            continue;
          }

          const topStepPx = Math.abs(colTopY[splitLx] - colTopY[lx]);

          // M915-03 Veto 4: Single-head crown continuity & smooth head-apex veto!
          const bothInCrown =
            colTopY[lx] <= comp.minY + crownApexTolerance &&
            colTopY[splitLx] <= comp.minY + crownApexTolerance;
          if (bothInCrown && topStepPx <= 2) {
            let crownColorDiff = 1;
            if (colCrownCount[lx] > 0 && colCrownCount[splitLx] > 0) {
              const cdR = (colCrownR[lx] / colCrownCount[lx] - colCrownR[splitLx] / colCrownCount[splitLx]) / 255;
              const cdG = (colCrownG[lx] / colCrownCount[lx] - colCrownG[splitLx] / colCrownCount[splitLx]) / 255;
              const cdB = (colCrownB[lx] / colCrownCount[lx] - colCrownB[splitLx] / colCrownCount[splitLx]) / 255;
              crownColorDiff = Math.sqrt(cdR * cdR + cdG * cdG + cdB * cdB);
            }
            const probeSpan = Math.min(4, splitLx - 1, compW - 1 - splitLx);
            const leftSlopesDown =
              probeSpan >= 2 && colTopY[Math.max(0, lx - probeSpan)] > colTopY[lx] + 1;
            const rightSlopesDown =
              probeSpan >= 2 && colTopY[Math.min(compW - 1, splitLx + probeSpan)] > colTopY[splitLx] + 1;
            if (crownColorDiff < 0.22 || (leftSlopesDown && rightSlopesDown)) {
              continue;
            }
          }

          // M915-03: Compare adjacent-column RGB strictly in the SHARED vertical overlap band
          // `y >= max(colTopY[lx], colTopY[splitLx])` so a single person's head rising above a
          // same-colored shoulder NEVER creates a spurious local color jump!
          const sharedTopY = Math.max(colTopY[lx], colTopY[splitLx]);
          let lShR = 0, lShG = 0, lShB = 0, lShCnt = 0;
          for (const [py, pr, pg, pb] of colPixels[lx]) {
            if (py >= sharedTopY) {
              lShR += pr; lShG += pg; lShB += pb; lShCnt += 1;
            }
          }
          let rShR = 0, rShG = 0, rShB = 0, rShCnt = 0;
          for (const [py, pr, pg, pb] of colPixels[splitLx]) {
            if (py >= sharedTopY) {
              rShR += pr; rShG += pg; rShB += pb; rShCnt += 1;
            }
          }
          if (lShCnt === 0 || rShCnt === 0) continue;

          for (let b = 0; b < COLOR_HIST_LEN; b += 1) {
            leftNorm[b] = leftAcc[b] / leftCount;
            rightNorm[b] = (totalHist[b] - leftAcc[b]) / rightCount;
          }
          const histSim = computeHistogramSimilarity(leftNorm, rightNorm);

          const dR = (lShR / lShCnt - rShR / rShCnt) / 255;
          const dG = (lShG / lShCnt - rShG / rShCnt) / 255;
          const dB = (lShB / lShCnt - rShB / rShCnt) / 255;
          const localJump = Math.sqrt(dR * dR + dG * dG + dB * dB);

          const topStepNorm = topStepPx / Math.max(1, height);

          const score = (1 - histSim) * 1.6 + localJump * 1.4 + topStepNorm * 2.0;
          if (score > bestSplitScore) {
            bestSplitScore = score;
            bestSplitLx = splitLx;
            bestHistSim = histSim;
            bestLocalJump = localJump;
            bestTopStep = topStepPx;
          }
        }

        const strongColorSeam = bestHistSim < 0.48 && bestLocalJump >= 0.22;
        const strongContourSeam =
          bestTopStep >= Math.max(3, Math.round(height * 0.06)) &&
          bestLocalJump >= 0.16 &&
          (bestHistSim < 0.55 || compNormW >= 0.34);

        if (bestSplitLx > 0 && (strongColorSeam || strongContourSeam)) {
          const splitX = comp.minX + bestSplitLx;
          const leftLabel = ++nextLabelId;
          const rightLabel = ++nextLabelId;
          for (const idx of comp.pixels) {
            const x = idx % width;
            labelMap[idx] = x < splitX ? leftLabel : rightLabel;
          }
          directPartitioned = true;
        }
      }
    }

    if (!directPartitioned) {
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
        let primarySeed: InternalSeed | null = null;
        if (trackedPrimary) {
          const pPx = Math.max(0, Math.min(width - 1, Math.round((trackedPrimary.cx + trackedPrimary.vx) * width)));
          let bestDx = Number.POSITIVE_INFINITY;
          for (const s of seeds) {
            const dx = Math.abs(s.x - pPx);
            if (dx < bestDx) {
              bestDx = dx;
              primarySeed = s;
            }
          }
        }
        const primaryFaceRegion =
          primarySeed && primarySeed.faceIdx !== null && faces[primarySeed.faceIdx]
            ? faces[primarySeed.faceIdx]
            : null;
        const nearColorOtherZones: Array<{
          cxPx: number;
          halfWPx: number;
          topYPx: number;
          bodyStartYPx: number;
          r: number;
          g: number;
          b: number;
          otherFaceBox: { x: number; y: number; width: number; height: number } | null;
        }> = [];
        if (primarySeed) {
          for (const s of seeds) {
            if (s.seedId === primarySeed.seedId) continue;
            const cdR = (s.colorR - primarySeed.colorR) / 255;
            const cdG = (s.colorG - primarySeed.colorG) / 255;
            const cdB = (s.colorB - primarySeed.colorB) / 255;
            const colorDist = Math.sqrt(cdR * cdR + cdG * cdG + cdB * cdB);
            if (colorDist < 0.16) {
              const sNormX = s.x / width;
              let bestRb: RecentBystanderMemory | null = null;
              let bestRbD = 0.45;
              for (const rb of recentBystanders) {
                if (rb.evidence === "tentative") continue;
                const d = Math.abs(rb.cx - sNormX);
                if (d < bestRbD) {
                  bestRbD = d;
                  bestRb = rb;
                }
              }
              // M936-02 (P2): Use the full conservative body half-width (`Math.max(s.radiusX * 0.72, ...) + 1.5`)
              // so occluded Voronoi slivers never shrink B's torso exclusion band during contact or separation
              // (0 B raw + 0 B boundary bleed), while preserving A's visible skin head strictly outside B's face box!
              const halfWPx =
                Math.max(
                  s.radiusX * 0.72,
                  bestRb ? bestRb.fullWidth * 0.5 * width : 0.095 * width
                ) + 1.5;
              const otherFace = s.faceIdx !== null && faces[s.faceIdx] ? faces[s.faceIdx] : null;
              const topYPx = otherFace
                ? Math.max(comp.minY, Math.round(otherFace.bbox.y * height))
                : comp.minY;
              const bodyStartYPx = otherFace
                ? Math.round((otherFace.bbox.y + otherFace.bbox.height * 0.85) * height)
                : topYPx;
              occludedFragmentLabels.add(s.seedId);
              nearColorOtherZones.push({
                cxPx: s.x,
                halfWPx,
                topYPx,
                bodyStartYPx,
                r: s.colorR,
                g: s.colorG,
                b: s.colorB,
                otherFaceBox: otherFace ? otherFace.bbox : null,
              });
            }
          }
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
          } else if (primarySeed && bestSeedId === primarySeed.seedId && nearColorOtherZones.length > 0) {
            const nx0 = (px + 0.5) / width;
            const ny0 = (py + 0.5) / height;
            const insidePrimaryFaceBox = Boolean(
              primaryFaceRegion &&
                nx0 >= primaryFaceRegion.bbox.x &&
                nx0 <= primaryFaceRegion.bbox.x + primaryFaceRegion.bbox.width &&
                ny0 >= primaryFaceRegion.bbox.y &&
                ny0 <= primaryFaceRegion.bbox.y + primaryFaceRegion.bbox.height
            );
            let inOtherZone = false;
            for (const z of nearColorOtherZones) {
              if (Math.abs(px - z.cxPx) <= z.halfWPx && py >= z.topYPx) {
                const insideOtherFaceBox = Boolean(
                  z.otherFaceBox &&
                    nx0 >= z.otherFaceBox.x &&
                    nx0 <= z.otherFaceBox.x + z.otherFaceBox.width &&
                    ny0 >= z.otherFaceBox.y &&
                    ny0 <= z.otherFaceBox.y + z.otherFaceBox.height
                );
                if (py < z.bodyStartYPx && insidePrimaryFaceBox && !insideOtherFaceBox) {
                  // Above bystander's shoulder, inside primary's head bbox & strictly outside B's face box:
                  // preserve primary's visible skin head without ever leaking B's head during deep separation!
                  const zDr = (r - z.r) / 255;
                  const zDg = (g - z.g) / 255;
                  const zDb = (b - z.b) / 255;
                  if (Math.sqrt(zDr * zDr + zDg * zDg + zDb * zDb) >= 0.16) {
                    continue;
                  }
                }
                inOtherZone = true;
                break;
              }
            }
            if (inOtherZone) {
              labelMap[idx] = -1;
              occludedPrimaryLabels.add(primarySeed.seedId);
            } else {
              labelMap[idx] = bestSeedId;
            }
          } else {
            labelMap[idx] = bestSeedId;
          }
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
    if (!labelCompIds.has(lid) && compMap[i] > 0) {
      labelCompIds.set(lid, compMap[i]);
    }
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
      const faceOwnerLabel = labelMap[fy * width + fx];
      const inLabel = faceOwnerLabel === lid;
      // v0.9.27 (M925-02): If the face center pixel already belongs to a concrete labeled person
      // (`faceOwnerLabel > 0`), NEVER assign that face to an adjacent overlapping bystander via `inBbox` padding!
      const inBbox =
        faceOwnerLabel <= 0 &&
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

  return {
    labelMap,
    instances,
    occludedFragmentLabels,
    occludedPrimaryLabels,
    deepOccludedBystanders,
    unbackedCutLabels,
    labelCompIds,
  };
}

export class PrimarySubjectTracker implements PrimarySubjectTrackingAdapter {
  public readonly backendId = PRIMARY_SUBJECT_BACKEND_ID;
  private status: SubjectTrackingStatus = "acquiring";
  private tracked: TrackedSubjectState | null = null;
  private trackedFaceOnly: TrackedFaceOnlyState | null = null;
  private lastActiveTrackingMode: "body" | "face_only" | null = null;
  private recentBystanders: RecentBystanderMemory[] = [];
  private lastAppliedSelectionRevision = -1;
  private lastAppliedHandoffNonce = -1;
  private lastCameraSourceEpoch = -1;
  private pendingExplicitPoint: NormalizedPoint | null = null;
  private pendingAnchorGeometry: PrimarySubjectAnchorGeometry | null = null;
  private pendingAnchorColorHist: Float32Array | null = null;
  /** M910-01: Short grace window for transient empty first frame during handoff_target */
  private pendingAnchorGraceDeadlineMs: number | null = null;
  private pendingAnchorIssuedAtMs: number | null = null;
  private pendingAnchorDiag: PendingAnchorDiagnostic | null = null;
  /** M092-03: True after an explicit point or handoff anchor fails to resolve — blocks silent auto-acquisition! */
  private reselectionRequired = false;
  private trackerResetGeneration = 0;
  private lastResetReason: string | null = null;
  private transitionSeq = 0;
  private lastTransitionReason: string | null = null;
  private firstLostLockEvent: SubjectTransitionEvent | null = null;
  private firstReselectionLockEvent: SubjectTransitionEvent | null = null;
  private transitionHistory: SubjectTransitionEvent[] = [];
  private bystanderEventSeq = 0;
  private bystanderEventHistory: BystanderDiagnosticEvent[] = [];
  private lastMatchDiagnostics: LastMatchDiagnostics | null = null;
  /** M106-04 (v0.10.9): Wall-clock timestamp of last delivered frame (body or face-only) to detect silent delivery pauses */
  private lastProcessedFrameMs: number | null = null;

  public get currentStatus(): SubjectTrackingStatus {
    return this.status;
  }

  public get isReselectionRequired(): boolean {
    return this.reselectionRequired;
  }

  public getDiagnosticsSummary(): {
    trackerResetGeneration: number;
    lastResetReason: string | null;
    lastTransitionReason: string | null;
    firstLostLockEvent: SubjectTransitionEvent | null;
    firstReselectionLockEvent: SubjectTransitionEvent | null;
    recentSubjectTransitions: SubjectTransitionEvent[];
    recentBystanderEvents: BystanderDiagnosticEvent[];
    lastMatchDiagnostics: LastMatchDiagnostics | null;
    pendingAnchorDiag: PendingAnchorDiagnostic | null;
    confirmedBystanderCount: number;
    tentativeBystanderCount: number;
  } {
    const counts = this.getBystanderCounts();
    return {
      trackerResetGeneration: this.trackerResetGeneration,
      lastResetReason: this.lastResetReason,
      lastTransitionReason: this.lastTransitionReason,
      firstLostLockEvent: this.firstLostLockEvent ? { ...this.firstLostLockEvent } : null,
      firstReselectionLockEvent: this.firstReselectionLockEvent
        ? { ...this.firstReselectionLockEvent }
        : null,
      recentSubjectTransitions: this.transitionHistory.map((e) => ({ ...e })),
      recentBystanderEvents: this.bystanderEventHistory.map((e) => ({ ...e })),
      lastMatchDiagnostics: this.lastMatchDiagnostics
        ? {
            ...this.lastMatchDiagnostics,
            candidates: this.lastMatchDiagnostics.candidates.map((c) => ({ ...c })),
          }
        : null,
      pendingAnchorDiag: this.pendingAnchorDiag ? { ...this.pendingAnchorDiag } : null,
      confirmedBystanderCount: counts.confirmed,
      tentativeBystanderCount: counts.tentative,
    };
  }

  private recordBystanderEvent(params: {
    atMs: number;
    action: BystanderDiagnosticEvent["action"];
    minX: number;
    maxX: number;
    reason: string;
  }): void {
    this.bystanderEventHistory.push({
      seq: ++this.bystanderEventSeq,
      atMs: params.atMs,
      action: params.action,
      minX: Math.round(params.minX * 1000) / 1000,
      maxX: Math.round(params.maxX * 1000) / 1000,
      reason: params.reason,
    });
    if (this.bystanderEventHistory.length > MAX_BYSTANDER_EVENT_HISTORY) {
      this.bystanderEventHistory.shift();
    }
  }

  private getBystanderCounts(): { confirmed: number; tentative: number } {
    let confirmed = 0;
    let tentative = 0;
    for (const rb of this.recentBystanders) {
      if (rb.evidence === "tentative") tentative += 1;
      else confirmed += 1;
    }
    return { confirmed, tentative };
  }

  private recordTransition(params: {
    atMs: number;
    fromStatus: SubjectTrackingStatus;
    toStatus: SubjectTrackingStatus;
    fromReselection: boolean;
    toReselection: boolean;
    reason: string;
    observedCount: number;
    bestScore?: number | null;
    ambiguous?: boolean;
  }): void {
    this.lastTransitionReason = params.reason;
    const statusOrLockChanged =
      params.fromStatus !== params.toStatus || params.fromReselection !== params.toReselection;
    const isImportantReason =
      params.reason.startsWith("handoff_") ||
      params.reason.startsWith("source_") ||
      params.reason.startsWith("deep_occlusion");
    if (!statusOrLockChanged && !isImportantReason) return;
    const evt: SubjectTransitionEvent = {
      seq: ++this.transitionSeq,
      atMs: params.atMs,
      fromStatus: params.fromStatus,
      toStatus: params.toStatus,
      fromReselectionRequired: params.fromReselection,
      toReselectionRequired: params.toReselection,
      reason: params.reason,
      resetGeneration: this.trackerResetGeneration,
      observedCount: params.observedCount,
      bestScore: params.bestScore ?? null,
      ambiguous: params.ambiguous,
    };
    this.transitionHistory.push(evt);
    if (this.transitionHistory.length > MAX_TRANSITION_HISTORY) {
      this.transitionHistory.shift();
    }
    if (
      !this.firstLostLockEvent &&
      ((!params.fromReselection && params.toReselection) ||
        (params.fromStatus === "tracking" && params.toStatus === "lost"))
    ) {
      this.firstLostLockEvent = { ...evt };
    }
    if (!this.firstReselectionLockEvent && !params.fromReselection && params.toReselection) {
      this.firstReselectionLockEvent = { ...evt };
    }
  }

  public get currentColorHist(): Float32Array | null {
    return this.tracked ? new Float32Array(this.tracked.colorHist) : null;
  }

  public captureStateSnapshot(): PrimarySubjectTrackerSnapshot {
    return {
      status: this.status,
      tracked: this.tracked
        ? {
            ...this.tracked,
            colorHist: new Float32Array(this.tracked.colorHist),
            lastPrimaryFaceCenter: this.tracked.lastPrimaryFaceCenter
              ? { ...this.tracked.lastPrimaryFaceCenter }
              : null,
            lastPrimaryFaceBox: this.tracked.lastPrimaryFaceBox
              ? { ...this.tracked.lastPrimaryFaceBox }
              : null,
            lastPrimaryMask: this.tracked.lastPrimaryMask
              ? new Uint8ClampedArray(this.tracked.lastPrimaryMask)
              : null,
          }
        : null,
      trackedFaceOnly: this.trackedFaceOnly ? { ...this.trackedFaceOnly } : null,
      lastActiveTrackingMode: this.lastActiveTrackingMode,
      recentBystanders: this.recentBystanders.map((b) => ({
        ...b,
        colorHist: new Float32Array(b.colorHist),
      })),
      lastAppliedSelectionRevision: this.lastAppliedSelectionRevision,
      lastAppliedHandoffNonce: this.lastAppliedHandoffNonce,
      lastCameraSourceEpoch: this.lastCameraSourceEpoch,
      pendingExplicitPoint: this.pendingExplicitPoint ? { ...this.pendingExplicitPoint } : null,
      pendingAnchorGeometry: this.pendingAnchorGeometry ? { ...this.pendingAnchorGeometry } : null,
      pendingAnchorColorHist: this.pendingAnchorColorHist
        ? new Float32Array(this.pendingAnchorColorHist)
        : null,
      pendingAnchorGraceDeadlineMs: this.pendingAnchorGraceDeadlineMs,
      reselectionRequired: this.reselectionRequired,
    };
  }

  public restoreStateSnapshot(snap: PrimarySubjectTrackerSnapshot): void {
    this.status = snap.status;
    this.tracked = snap.tracked
      ? {
          ...snap.tracked,
          colorHist: new Float32Array(snap.tracked.colorHist),
          lastPrimaryFaceCenter: snap.tracked.lastPrimaryFaceCenter
            ? { ...snap.tracked.lastPrimaryFaceCenter }
            : null,
          lastPrimaryFaceBox: snap.tracked.lastPrimaryFaceBox
            ? { ...snap.tracked.lastPrimaryFaceBox }
            : null,
          lastPrimaryMask: snap.tracked.lastPrimaryMask
            ? new Uint8ClampedArray(snap.tracked.lastPrimaryMask)
            : null,
        }
      : null;
    this.trackedFaceOnly = snap.trackedFaceOnly ? { ...snap.trackedFaceOnly } : null;
    this.lastActiveTrackingMode = snap.lastActiveTrackingMode;
    this.recentBystanders = snap.recentBystanders.map((b) => ({
      ...b,
      colorHist: new Float32Array(b.colorHist),
    }));
    this.lastAppliedSelectionRevision = snap.lastAppliedSelectionRevision;
    this.lastAppliedHandoffNonce = snap.lastAppliedHandoffNonce;
    this.lastCameraSourceEpoch = snap.lastCameraSourceEpoch;
    this.pendingExplicitPoint = snap.pendingExplicitPoint ? { ...snap.pendingExplicitPoint } : null;
    this.pendingAnchorGeometry = snap.pendingAnchorGeometry ? { ...snap.pendingAnchorGeometry } : null;
    this.pendingAnchorColorHist = snap.pendingAnchorColorHist
      ? new Float32Array(snap.pendingAnchorColorHist)
      : null;
    this.pendingAnchorGraceDeadlineMs = snap.pendingAnchorGraceDeadlineMs;
    this.reselectionRequired = snap.reselectionRequired;
  }

  public reset(cameraSourceEpoch?: number, reason = "explicit_reset"): void {
    this.trackerResetGeneration += 1;
    this.lastResetReason = reason;
    this.firstLostLockEvent = null;
    this.firstReselectionLockEvent = null;
    this.bystanderEventHistory = [];
    this.lastMatchDiagnostics = null;
    this.lastTransitionReason = `reset:${reason}`;
    this.status = "acquiring";
    this.tracked = null;
    this.trackedFaceOnly = null;
    this.lastActiveTrackingMode = null;
    this.recentBystanders = [];
    this.pendingExplicitPoint = null;
    this.pendingAnchorGeometry = null;
    this.pendingAnchorColorHist = null;
    this.pendingAnchorGraceDeadlineMs = null;
    this.pendingAnchorIssuedAtMs = null;
    this.pendingAnchorDiag = null;
    this.reselectionRequired = false;
    this.lastAppliedSelectionRevision = -1;
    this.lastAppliedHandoffNonce = -1;
    this.lastProcessedFrameMs = null;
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
      this.reset(intent.cameraSourceEpoch, "camera_source_epoch_changed");
    }
    this.lastCameraSourceEpoch = intent.cameraSourceEpoch;

    const revChanged = intent.selectionRevision !== this.lastAppliedSelectionRevision;
    const handoffNonce = intent.handoffNonce ?? -1;
    const handoffChanged = handoffNonce >= 0 && handoffNonce !== this.lastAppliedHandoffNonce;

    if (!revChanged && !handoffChanged) {
      return;
    }

    this.lastAppliedSelectionRevision = intent.selectionRevision;
    if (handoffNonce >= 0) {
      this.lastAppliedHandoffNonce = handoffNonce;
    }

    const computeGraceDeadline = (anc: PrimarySubjectAnchorGeometry | null | undefined): number | null => {
      if (!anc) return null;
      const baseMs = intent.issuedAtMs || Date.now();
      const graceEnd = baseMs + HANDOFF_EMPTY_GRACE_MS;
      if (typeof anc.expiresAtMs === "number" && Number.isFinite(anc.expiresAtMs)) {
        return Math.min(anc.expiresAtMs, graceEnd);
      }
      return graceEnd;
    };

    if (intent.mode === "handoff_target") {
      if (intent.anchorGeometry) {
        this.tracked = null;
        this.trackedFaceOnly = null;
        this.lastActiveTrackingMode = null;
        this.reselectionRequired = false;
        this.status = "acquiring";
        this.pendingExplicitPoint = null;
        this.pendingAnchorGeometry = { ...intent.anchorGeometry };
        this.pendingAnchorColorHist = intent.colorHist ? new Float32Array(intent.colorHist) : null;
        this.pendingAnchorGraceDeadlineMs = computeGraceDeadline(intent.anchorGeometry);
        this.pendingAnchorIssuedAtMs = intent.issuedAtMs ?? Date.now();
        this.pendingAnchorDiag = {
          issuedAtMs: this.pendingAnchorIssuedAtMs,
          observedAtMs: intent.anchorGeometry.observedAtMs ?? null,
          expiresAtMs: intent.anchorGeometry.expiresAtMs ?? null,
          graceDeadlineMs: this.pendingAnchorGraceDeadlineMs,
          consumedAtMs: null,
          state: "pending",
        };
      } else {
        this.tracked = null;
        this.trackedFaceOnly = null;
        this.lastActiveTrackingMode = null;
        this.pendingExplicitPoint = null;
        this.pendingAnchorGeometry = null;
        this.pendingAnchorColorHist = null;
        this.pendingAnchorGraceDeadlineMs = null;
        this.reselectionRequired = true;
        this.status = "lost";
      }
      return;
    }

    if (intent.mode === "explicit_point") {
      if (!intent.rawPoint && !intent.anchorGeometry) {
        this.tracked = null;
        this.trackedFaceOnly = null;
        this.lastActiveTrackingMode = null;
        this.pendingExplicitPoint = null;
        this.pendingAnchorGeometry = null;
        this.pendingAnchorColorHist = null;
        this.pendingAnchorGraceDeadlineMs = null;
        this.reselectionRequired = true;
        this.status = "lost";
        return;
      }
      this.tracked = null;
      this.trackedFaceOnly = null;
      this.lastActiveTrackingMode = null;
      this.reselectionRequired = false;
      this.status = "acquiring";
      if (intent.anchorGeometry && !intent.rawPoint) {
        this.pendingExplicitPoint = null;
        this.pendingAnchorGeometry = { ...intent.anchorGeometry };
        this.pendingAnchorColorHist = intent.colorHist ? new Float32Array(intent.colorHist) : null;
        this.pendingAnchorGraceDeadlineMs = computeGraceDeadline(intent.anchorGeometry);
      } else {
        this.pendingExplicitPoint = intent.rawPoint ? { ...intent.rawPoint } : null;
        this.pendingAnchorGeometry = intent.anchorGeometry ? { ...intent.anchorGeometry } : null;
        this.pendingAnchorColorHist = intent.colorHist ? new Float32Array(intent.colorHist) : null;
        this.pendingAnchorGraceDeadlineMs = null;
      }
    } else if (intent.mode === "reselect") {
      this.tracked = null;
      this.trackedFaceOnly = null;
      this.lastActiveTrackingMode = null;
      this.reselectionRequired = false;
      this.status = "acquiring";
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = intent.anchorGeometry ? { ...intent.anchorGeometry } : null;
      this.pendingAnchorColorHist = intent.colorHist ? new Float32Array(intent.colorHist) : null;
      this.pendingAnchorGraceDeadlineMs = null;
    } else if (intent.preserveLostLock && !intent.anchorGeometry) {
      this.tracked = null;
      this.trackedFaceOnly = null;
      this.lastActiveTrackingMode = null;
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = null;
      this.pendingAnchorColorHist = null;
      this.pendingAnchorGraceDeadlineMs = null;
      this.reselectionRequired = true;
      this.status = "lost";
    } else if (intent.anchorGeometry && (handoffChanged || !this.tracked || this.status === "lost")) {
      this.tracked = null;
      this.trackedFaceOnly = null;
      this.lastActiveTrackingMode = null;
      this.reselectionRequired = false;
      this.status = "acquiring";
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = { ...intent.anchorGeometry };
      this.pendingAnchorColorHist = intent.colorHist ? new Float32Array(intent.colorHist) : null;
      this.pendingAnchorGraceDeadlineMs = computeGraceDeadline(intent.anchorGeometry);
    } else if (
      intent.mode === "auto" &&
      handoffChanged &&
      !intent.anchorGeometry &&
      !intent.preserveLostLock &&
      this.status === "lost"
    ) {
      this.tracked = null;
      this.trackedFaceOnly = null;
      this.lastActiveTrackingMode = null;
      this.reselectionRequired = false;
      this.status = "acquiring";
      this.pendingExplicitPoint = null;
      this.pendingAnchorGeometry = null;
      this.pendingAnchorColorHist = null;
      this.pendingAnchorGraceDeadlineMs = null;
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
    const prevStatusBeforeFrame = this.status;
    const prevReselBeforeFrame = this.reselectionRequired;
    const prevTrackedBeforeFrame = this.tracked
      ? {
          cx: this.tracked.cx,
          cy: this.tracked.cy,
          minX: this.tracked.minX,
          maxX: this.tracked.maxX,
          minY: this.tracked.minY,
          maxY: this.tracked.maxY,
          width: this.tracked.width,
          height: this.tracked.height,
          areaRatio: this.tracked.areaRatio,
          lastPrimaryFaceCenter: this.tracked.lastPrimaryFaceCenter
            ? { ...this.tracked.lastPrimaryFaceCenter }
            : null,
          lastPrimaryFaceBox: this.tracked.lastPrimaryFaceBox
            ? { ...this.tracked.lastPrimaryFaceBox }
            : null,
          lastPrimaryMask: this.tracked.lastPrimaryMask
            ? new Uint8ClampedArray(this.tracked.lastPrimaryMask)
            : null,
          lastPrimaryMaskW: this.tracked.lastPrimaryMaskW ?? 0,
          lastPrimaryMaskH: this.tracked.lastPrimaryMaskH ?? 0,
        }
      : null;

    const expiredDeepBystanders: RecentBystanderMemory[] = [];
    this.recentBystanders = this.recentBystanders.filter((b) => {
      if (b.deepOccludedSinceMs !== null && nowMs - b.deepOccludedSinceMs > DEEP_OCCLUSION_MAX_MS) {
        if (b.evidence !== "tentative") {
          expiredDeepBystanders.push(b);
        }
        return false;
      }
      // M1011-01 (P1): Sliver-only occluded bystander memories MUST NOT self-renew indefinitely
      // without fresh independent observation!
      if (b.occluded) {
        const indepAt = b.lastIndependentAtMs ?? b.fullObservedAtMs;
        if (nowMs - indepAt > MAX_SLIVER_ONLY_LIFETIME_MS) {
          this.recordBystanderEvent({
            atMs: nowMs,
            action: "pruned_sliver_expired",
            minX: b.minX,
            maxX: b.maxX,
            reason: "sliver_without_independent_observation_expired",
          });
          return false;
        }
      }
      const ttlMs = b.evidence === "tentative" ? TENTATIVE_BYSTANDER_TTL_MS : RECENT_BYSTANDER_TTL_MS;
      return nowMs - b.lastSeenAtMs <= ttlMs;
    });

    // M921-03 & M925-02 (P1): When returning from background-OFF `face_only` mode, recenter A's known
    // body geometry (`width`, `areaRatio`, `colorHist`) onto A's FRESH `trackedFaceOnly.cx`!
    const recenteredFaceReturnPrimary: TrackedSubjectState | null =
      this.lastActiveTrackingMode === "face_only" &&
      this.tracked &&
      this.trackedFaceOnly &&
      this.trackedFaceOnly.lostSinceMs === null
        ? {
            ...this.tracked,
            cx: this.trackedFaceOnly.cx,
            vx: 0,
            vy: 0,
            minX: Math.max(0, this.trackedFaceOnly.cx - this.tracked.width * 0.5),
            maxX: Math.min(1, this.trackedFaceOnly.cx + this.tracked.width * 0.5),
            lastPrimaryFaceCenter: { x: this.trackedFaceOnly.cx, y: this.trackedFaceOnly.cy },
          }
        : null;
    // M106-04 (v0.10.9): Measure TRUE silent frame-delivery gap (`nowMs - lastProcessedFrameMs`),
    // distinct from continuous frames where primary is temporarily occluded/lost (e.g. M925-02 67-frame
    // overlap at 45ms cadence). After a genuine >1.5s delivery pause or clock reversal, mark tracked
    // state `staleAfterGap` and omit it from Step 1/2 splitting until re-verified!
    const deliveryDeltaMs =
      this.lastProcessedFrameMs !== null ? nowMs - this.lastProcessedFrameMs : 0;
    const isSilentDeliveryGap =
      this.lastProcessedFrameMs !== null &&
      (deliveryDeltaMs > MAX_CONTINUOUS_MEMORY_GAP_MS || deliveryDeltaMs < -250);
    this.lastProcessedFrameMs = nowMs;
    if (isSilentDeliveryGap && this.tracked) {
      this.tracked.staleAfterGap = true;
      this.tracked.lastPrimaryMask = null;
      this.tracked.vx = 0;
      this.tracked.vy = 0;
    }
    const staleDeliveryGapBeforePartition =
      isSilentDeliveryGap || Boolean(this.tracked?.staleAfterGap);
    const partitionTrackedPrimary = staleDeliveryGapBeforePartition
      ? null
      : this.lastActiveTrackingMode === "face_only"
        ? recenteredFaceReturnPrimary
        : this.tracked;

    const {
      labelMap,
      instances,
      occludedFragmentLabels,
      occludedPrimaryLabels,
      deepOccludedBystanders,
      unbackedCutLabels,
      labelCompIds,
    } = partitionForegroundInstances({
      mask: semanticMask,
      rgba,
      rgbaWidth,
      rgbaHeight,
      width: maskWidth,
      height: maskHeight,
      faces,
      trackedPrimary: partitionTrackedPrimary,
      recentBystanders: this.recentBystanders,
    });

    const observedSubjectCount = instances.length;
    let significantObservedSubjectCount = 0;
    for (const inst of instances) {
      if (inst.areaRatio >= MIN_AUTO_ACQUIRE_AREA_RATIO || inst.matchedFaceIndices.length > 0) {
        significantObservedSubjectCount += 1;
      }
    }

    // M1020-01 (P1): Evaluate expired deep-occlusion bystander memories WITH the live current-frame
    // observations! Never destroy a valid tracked primary purely because a non-independent color-split
    // memory expired OR when the live frame unambiguously confirms the solo primary (matching face,
    // appearance, and solo geometry). Genuine ambiguous deep overlaps (e.g. M919-01 independent
    // bystander with faces=[] or widened merged blob) still fail-closed with REAL observedCount!
    if (
      expiredDeepBystanders.length > 0 &&
      this.tracked &&
      !this.pendingAnchorGeometry &&
      !this.pendingExplicitPoint
    ) {
      const anyIndependentExpired = expiredDeepBystanders.some(
        (b) =>
          b.confirmedByFace === true ||
          b.confirmReason === "distinct_face" ||
          b.confirmReason === "separate_component" ||
          (b.confirmReason === undefined && b.origin !== "self_fragment")
      );
      const anyFaceBackedExpired = expiredDeepBystanders.some(
        (b) => b.confirmedByFace === true || b.confirmReason === "distinct_face"
      );
      let liveSoloPrimaryVerified = false;
      if (
        !staleDeliveryGapBeforePartition &&
        !anyFaceBackedExpired &&
        instances.length === 1 &&
        faces.length === 1 &&
        this.tracked.lastPrimaryFaceCenter !== null
      ) {
        const solo = instances[0];
        const f0 = faces[0];
        const faceDist = Math.hypot(
          f0.center.x - this.tracked.lastPrimaryFaceCenter.x,
          f0.center.y - this.tracked.lastPrimaryFaceCenter.y
        );
        const bodyDist = Math.hypot(solo.cx - this.tracked.cx, solo.cy - this.tracked.cy);
        const colorSim = computeHistogramSimilarity(this.tracked.colorHist, solo.colorHist);
        const areaDiff =
          Math.abs(solo.areaRatio - this.tracked.areaRatio) / Math.max(0.02, this.tracked.areaRatio);
        if (
          solo.matchedFaceIndices.includes(0) &&
          faceDist <= 0.16 &&
          bodyDist <= 0.16 &&
          colorSim >= 0.78 &&
          solo.bbox.width <= this.tracked.width * 1.15 &&
          areaDiff <= 0.35
        ) {
          liveSoloPrimaryVerified = true;
        }
      }

      if (!anyIndependentExpired || liveSoloPrimaryVerified) {
        for (const b of expiredDeepBystanders) {
          this.recordBystanderEvent({
            atMs: nowMs,
            action: "pruned_deep_expired_primary_verified",
            minX: b.minX,
            maxX: b.maxX,
            reason: !anyIndependentExpired
              ? `non_independent_${b.confirmReason ?? "color_split"}_expired`
              : "solo_primary_verified_on_deep_expiry",
          });
        }
      } else {
        for (const b of expiredDeepBystanders) {
          this.recordBystanderEvent({
            atMs: nowMs,
            action: "deep_occlusion_expired",
            minX: b.minX,
            maxX: b.maxX,
            reason: b.confirmReason ?? "independent_bystander_deep_timeout",
          });
        }
        const fromSt = this.status;
        const fromRs = this.reselectionRequired;
        this.tracked = null;
        this.reselectionRequired = true;
        this.status = "lost";
        this.recordTransition({
          atMs: nowMs,
          fromStatus: fromSt,
          toStatus: "lost",
          fromReselection: fromRs,
          toReselection: true,
          reason: "deep_occlusion_expired",
          observedCount: observedSubjectCount,
        });
      }
    }

    const buildAdvancedDeepBystanders = (
      prevList: ReadonlyArray<RecentBystanderMemory>,
      skipIndices?: ReadonlySet<number>
    ): RecentBystanderMemory[] => {
      const result: RecentBystanderMemory[] = [];
      const seenIdx = new Set<number>();
      for (const entry of deepOccludedBystanders) {
        if (seenIdx.has(entry.bystanderIndex) || skipIndices?.has(entry.bystanderIndex)) {
          continue;
        }
        const prev = prevList[entry.bystanderIndex];
        if (!prev) continue;
        seenIdx.add(entry.bystanderIndex);
        const nextMinX = Math.max(
          entry.compMinNorm,
          Math.min(entry.compMaxNorm - prev.fullWidth, prev.minX + prev.vx)
        );
        const nextMaxX = Math.min(entry.compMaxNorm, nextMinX + prev.fullWidth);
        result.push({
          ...prev,
          cx: (nextMinX + nextMaxX) * 0.5,
          minX: nextMinX,
          maxX: nextMaxX,
          occluded: true,
          deepOccludedSinceMs: prev.deepOccludedSinceMs ?? nowMs,
          colorHist: new Float32Array(prev.colorHist),
          lastSeenAtMs: nowMs,
        });
      }
      return result;
    };

    if (observedSubjectCount === 0) {
      if (deepOccludedBystanders.length > 0 && this.tracked) {
        const advancedDeep = buildAdvancedDeepBystanders(this.recentBystanders);
        if (advancedDeep.length > 0) {
          this.recentBystanders = advancedDeep;
        }
        this.status = "lost";
        this.recordTransition({
          atMs: nowMs,
          fromStatus: prevStatusBeforeFrame,
          toStatus: "lost",
          fromReselection: prevReselBeforeFrame,
          toReselection: this.reselectionRequired,
          reason: "deep_occlusion_empty_remnant",
          observedCount: 0,
        });
        const deepBystCounts = this.getBystanderCounts();
        return {
          status: this.status,
          primaryMask: emptyMask,
          primaryMaskCoverage: 0,
          observedSubjectCount: 0,
          significantObservedSubjectCount: 0,
          retainedSubjectCount: 0,
          primaryBbox: null,
          primaryFaceIndices: [],
          anchorGeometry: null,
          colorHist: null,
          reselectionRequired: this.reselectionRequired,
          processingMs: Math.round((performance.now() - t0) * 10) / 10,
          maskOverlapRatio: null,
          confirmedBystanderCount: deepBystCounts.confirmed,
          tentativeBystanderCount: deepBystCounts.tentative,
          transitionReason: "deep_occlusion_empty_remnant",
        };
      }
      let emptyReason: string | null = null;
      if (this.pendingAnchorGeometry && !this.pendingExplicitPoint) {
        const anc = this.pendingAnchorGeometry;
        const expiredAnchor =
          typeof anc.expiresAtMs === "number" &&
          Number.isFinite(anc.expiresAtMs) &&
          nowMs > anc.expiresAtMs;
        const graceExpired =
          this.pendingAnchorGraceDeadlineMs === null || nowMs > this.pendingAnchorGraceDeadlineMs;
        if (!expiredAnchor && !graceExpired) {
          this.status = "acquiring";
        } else {
          this.pendingAnchorGeometry = null;
          this.pendingAnchorColorHist = null;
          this.pendingAnchorGraceDeadlineMs = null;
          if (this.pendingAnchorDiag) {
            this.pendingAnchorDiag = {
              ...this.pendingAnchorDiag,
              consumedAtMs: nowMs,
              state: expiredAnchor ? "expired" : "failed",
            };
          }
          this.tracked = null;
          this.reselectionRequired = true;
          this.status = "lost";
          emptyReason = expiredAnchor ? "handoff_empty_expired" : "handoff_empty_grace_expired";
        }
      } else if (this.pendingExplicitPoint) {
        this.pendingExplicitPoint = null;
        this.pendingAnchorGeometry = null;
        this.pendingAnchorColorHist = null;
        this.pendingAnchorGraceDeadlineMs = null;
        if (this.pendingAnchorDiag && this.pendingAnchorDiag.state === "pending") {
          this.pendingAnchorDiag = { ...this.pendingAnchorDiag, consumedAtMs: nowMs, state: "failed" };
        }
        this.tracked = null;
        this.reselectionRequired = true;
        this.status = "lost";
        emptyReason = "explicit_point_empty_scene";
      } else if (this.reselectionRequired) {
        this.status = "lost";
      } else if (this.tracked) {
        if (this.tracked.lostSinceMs === null) {
          this.tracked.lostSinceMs = nowMs;
        }
        if (this.tracked.emptyAbsenceSinceMs == null) {
          this.tracked.emptyAbsenceSinceMs = nowMs;
        }
        this.status = "lost";
        if (prevStatusBeforeFrame !== "lost") {
          emptyReason = "empty_scene_subject_lost";
        }
      } else {
        this.status = "acquiring";
      }
      if (emptyReason) {
        this.recordTransition({
          atMs: nowMs,
          fromStatus: prevStatusBeforeFrame,
          toStatus: this.status,
          fromReselection: prevReselBeforeFrame,
          toReselection: this.reselectionRequired,
          reason: emptyReason,
          observedCount: 0,
        });
      }
      const emptyBystCounts = this.getBystanderCounts();
      return {
        status: this.status,
        primaryMask: emptyMask,
        primaryMaskCoverage: 0,
        observedSubjectCount: 0,
        significantObservedSubjectCount: 0,
        retainedSubjectCount: 0,
        primaryBbox: null,
        primaryFaceIndices: [],
        anchorGeometry: null,
        colorHist: null,
        reselectionRequired: this.reselectionRequired,
        processingMs: Math.round((performance.now() - t0) * 10) / 10,
        maskOverlapRatio: null,
        confirmedBystanderCount: emptyBystCounts.confirmed,
        tentativeBystanderCount: emptyBystCounts.tentative,
        transitionReason: emptyReason ?? this.lastTransitionReason,
      };
    }

    let chosen: ObservedSubjectInstance | null = null;
    let matchedMaskOverlap: number | null = null;
    let frameTransitionReason: string | null = null;

    if (this.pendingAnchorGeometry && !this.pendingExplicitPoint) {
      const anc = this.pendingAnchorGeometry;
      const ancColor = this.pendingAnchorColorHist;
      const expired =
        typeof anc.expiresAtMs === "number" &&
        Number.isFinite(anc.expiresAtMs) &&
        nowMs > anc.expiresAtMs;
      const graceActive =
        this.pendingAnchorGraceDeadlineMs !== null &&
        nowMs <= this.pendingAnchorGraceDeadlineMs;

      if (expired) {
        this.pendingAnchorGeometry = null;
        this.pendingAnchorColorHist = null;
        this.pendingAnchorGraceDeadlineMs = null;
        if (this.pendingAnchorDiag) {
          this.pendingAnchorDiag = { ...this.pendingAnchorDiag, consumedAtMs: nowMs, state: "expired" };
        }
        this.tracked = null;
        this.reselectionRequired = true;
        this.status = "lost";
        frameTransitionReason = "handoff_expired";
        this.recordTransition({
          atMs: nowMs,
          fromStatus: prevStatusBeforeFrame,
          toStatus: "lost",
          fromReselection: prevReselBeforeFrame,
          toReselection: true,
          reason: "handoff_expired",
          observedCount: observedSubjectCount,
        });
      } else {
        let bestScore = Number.POSITIVE_INFINITY;
        let secondScore = Number.POSITIVE_INFINITY;
        let bestInst: ObservedSubjectInstance | null = null;
        let bestDist = Number.POSITIVE_INFINITY;
        let bestColorSim = 1;
        for (const inst of instances) {
          const dist = Math.hypot(inst.cx - anc.cx, inst.cy - anc.cy);
          const sizeDiff =
            Math.abs(inst.bbox.width - anc.width) + Math.abs(inst.bbox.height - anc.height);
          const colorSim = ancColor ? computeHistogramSimilarity(ancColor, inst.colorHist) : 1;
          const colorPenalty = ancColor ? (1 - colorSim) * 0.9 : 0;
          const score = dist * 1.4 + sizeDiff * 0.6 + colorPenalty;
          if (score < bestScore) {
            secondScore = bestScore;
            bestScore = score;
            bestInst = inst;
            bestDist = dist;
            bestColorSim = colorSim;
          } else if (score < secondScore) {
            secondScore = score;
          }
        }
        const isAmbiguous =
          bestInst !== null &&
          secondScore < Number.POSITIVE_INFINITY &&
          secondScore - bestScore < 0.05;

        const ancMinX = anc.cx - anc.width * 0.5;
        const ancMaxX = anc.cx + anc.width * 0.5;
        const ancMinY = anc.cy - anc.height * 0.5;
        const ancMaxY = anc.cy + anc.height * 0.5;
        const overlapsAnchorBox =
          bestInst !== null &&
          bestInst.bbox.x <= ancMaxX + 0.04 &&
          bestInst.bbox.x + bestInst.bbox.width >= ancMinX - 0.04 &&
          bestInst.bbox.y <= ancMaxY + 0.04 &&
          bestInst.bbox.y + bestInst.bbox.height >= ancMinY - 0.04;
        const isPartialMaskObservation =
          bestInst !== null &&
          overlapsAnchorBox &&
          (bestInst.bbox.height < anc.height * 0.85 || bestInst.bbox.width < anc.width * 0.85);

        // v0.10.14: On cold-start preview -> production handoff (where different mask tiers or ~0.5s
        // initialization introduce slight bbox/shift variance like score 0.42..0.55), accept a solo
        // non-partial subject ONLY when spatial shift is bounded (`bestDist <= 0.30`) and appearance
        // color matches (`!ancColor || bestColorSim >= 0.52`). Multi-person scenes, partial first
        // masks (M106-01), distant subjects (M092-03), and differently colored strangers remain rejected.
        const soloHandoffWithinColdStartTolerance =
          instances.length === 1 &&
          bestInst !== null &&
          !isPartialMaskObservation &&
          bestDist <= 0.30 &&
          (!ancColor || bestColorSim >= 0.52) &&
          bestScore < 0.56;

        if (bestInst && !isAmbiguous && (bestScore < 0.42 || soloHandoffWithinColdStartTolerance)) {
          this.pendingAnchorGeometry = null;
          this.pendingAnchorColorHist = null;
          this.pendingAnchorGraceDeadlineMs = null;
          if (this.pendingAnchorDiag) {
            this.pendingAnchorDiag = { ...this.pendingAnchorDiag, consumedAtMs: nowMs, state: "consumed" };
          }
          chosen = bestInst;
          this.reselectionRequired = false;
          // M1011-01 (Requirement D): Prune stale bystander memories enclosed inside the newly
          // accepted handoff subject so post-save frames NEVER spiral into false deep-occlusion loss!
          this.lockOn(bestInst, faces, nowMs, true);
          frameTransitionReason = "handoff_accepted";
          this.recordTransition({
            atMs: nowMs,
            fromStatus: prevStatusBeforeFrame,
            toStatus: "tracking",
            fromReselection: prevReselBeforeFrame,
            toReselection: false,
            reason: "handoff_accepted",
            observedCount: observedSubjectCount,
            bestScore: Math.round(bestScore * 1000) / 1000,
          });
        } else {
          // M106-01 (P1): Do NOT prematurely discard a fresh handoff anchor when a single partial
          // mask (e.g. head-only or upper-half inside the anchor envelope) arrives during the grace window!
          // Keep output hidden (`acquiring` -> empty mask) and wait to re-match the next full mask.

          if (graceActive && !isAmbiguous && isPartialMaskObservation) {
            this.status = "acquiring";
            this.reselectionRequired = false;
            frameTransitionReason = "handoff_partial_mask_waiting";
            this.recordTransition({
              atMs: nowMs,
              fromStatus: prevStatusBeforeFrame,
              toStatus: "acquiring",
              fromReselection: prevReselBeforeFrame,
              toReselection: false,
              reason: "handoff_partial_mask_waiting",
              observedCount: observedSubjectCount,
              bestScore: Number.isFinite(bestScore) ? Math.round(bestScore * 1000) / 1000 : null,
            });
          } else {
            this.pendingAnchorGeometry = null;
            this.pendingAnchorColorHist = null;
            this.pendingAnchorGraceDeadlineMs = null;
            if (this.pendingAnchorDiag) {
              this.pendingAnchorDiag = { ...this.pendingAnchorDiag, consumedAtMs: nowMs, state: "failed" };
            }
            this.tracked = null;
            this.reselectionRequired = true;
            this.status = "lost";
            const failReason = isAmbiguous
              ? "handoff_ambiguous"
              : !graceActive && isPartialMaskObservation
                ? "handoff_grace_expired"
                : "handoff_mismatch";
            frameTransitionReason = failReason;
            this.recordTransition({
              atMs: nowMs,
              fromStatus: prevStatusBeforeFrame,
              toStatus: "lost",
              fromReselection: prevReselBeforeFrame,
              toReselection: true,
              reason: failReason,
              observedCount: observedSubjectCount,
              bestScore: Number.isFinite(bestScore) ? Math.round(bestScore * 1000) / 1000 : null,
              ambiguous: isAmbiguous,
            });
          }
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
      this.pendingAnchorGraceDeadlineMs = null;
      if (chosen) {
        this.reselectionRequired = false;
        this.lockOn(chosen, faces, nowMs, true);
        frameTransitionReason = "explicit_point_accepted";
        this.recordTransition({
          atMs: nowMs,
          fromStatus: prevStatusBeforeFrame,
          toStatus: "tracking",
          fromReselection: prevReselBeforeFrame,
          toReselection: false,
          reason: "explicit_point_accepted",
          observedCount: observedSubjectCount,
        });
      } else {
        this.tracked = null;
        this.reselectionRequired = true;
        this.status = "lost";
        frameTransitionReason = "explicit_point_missed_subject";
        this.recordTransition({
          atMs: nowMs,
          fromStatus: prevStatusBeforeFrame,
          toStatus: "lost",
          fromReselection: prevReselBeforeFrame,
          toReselection: true,
          reason: "explicit_point_missed_subject",
          observedCount: observedSubjectCount,
        });
      }
    } else if (this.reselectionRequired) {
      this.status = "lost";
    } else if (this.lastActiveTrackingMode === "face_only") {
      // M915-02 (P1): Returning from Background-OFF face-only mode to Background-ON body mode!
      // NEVER revert to stale pre-OFF `this.tracked` coordinates; match strictly against the latest face target!
      const tf = this.trackedFaceOnly;
      if (tf && tf.lostSinceMs === null) {
        let bestInst: ObservedSubjectInstance | null = null;
        let bestDist = Number.POSITIVE_INFINITY;
        let secondDist = Number.POSITIVE_INFINITY;
        for (const inst of instances) {
          let faceMatchDist = Number.POSITIVE_INFINITY;
          for (const fi of inst.matchedFaceIndices) {
            const f = faces[fi];
            if (!f) continue;
            const d = Math.hypot(f.center.x - tf.cx, f.center.y - tf.cy);
            if (d < faceMatchDist) faceMatchDist = d;
          }
          const insideUpperBody =
            tf.cx >= inst.bbox.x - 0.04 &&
            tf.cx <= inst.bbox.x + inst.bbox.width + 0.04 &&
            tf.cy >= inst.bbox.y - 0.06 &&
            tf.cy <= inst.bbox.y + inst.bbox.height * 0.68;
          const bodyDist = insideUpperBody ? Math.abs(inst.cx - tf.cx) * 0.6 : Number.POSITIVE_INFINITY;
          const d = Math.min(faceMatchDist, bodyDist);
          if (d < bestDist) {
            secondDist = bestDist;
            bestDist = d;
            bestInst = inst;
          } else if (d < secondDist) {
            secondDist = d;
          }
        }
        const isAmbiguous =
          bestInst !== null && secondDist < Number.POSITIVE_INFINITY && secondDist - bestDist < 0.04;
        if (bestInst && bestDist <= 0.18 && !isAmbiguous) {
          chosen = bestInst;
          if (occludedPrimaryLabels.has(bestInst.labelId) && recenteredFaceReturnPrimary) {
            this.tracked = {
              ...recenteredFaceReturnPrimary,
              colorHist: new Float32Array(recenteredFaceReturnPrimary.colorHist),
              lastSeenAtMs: nowMs,
              lostSinceMs: null,
            };
            this.lastActiveTrackingMode = "body";
            this.status = "tracking";
          } else {
            this.lockOn(bestInst, faces, nowMs);
          }
        } else {
          // M925-02 (P1): Preserve `this.tracked` across frame-1 `face_only -> body` return lost
          // so subsequent frames still separate deeply overlapping bystanders!
          this.status = "lost";
        }
      } else {
        this.tracked = null;
        this.status = "lost";
      }
    } else if (this.tracked) {
      const tr = this.tracked;
      const absenceMs = tr.lostSinceMs !== null ? nowMs - tr.lostSinceMs : 0;
      // M106-04 (v0.10.9): Gate video-memory & face-continuity bonuses on true delivery continuity
      // (`!isSilentDeliveryGap && !tr.staleAfterGap`) AND bounded time since last observation.
      const timestampReversed = deliveryDeltaMs < -250;
      const hasStaleDeliveryGap = isSilentDeliveryGap || Boolean(tr.staleAfterGap);
      const sinceLastSeenMs = nowMs - tr.lastSeenAtMs;
      const isRecentContinuousFrame =
        !hasStaleDeliveryGap &&
        sinceLastSeenMs >= 0 &&
        sinceLastSeenMs <= MAX_CONTINUOUS_MEMORY_GAP_MS;
      if (hasStaleDeliveryGap) {
        tr.lastPrimaryMask = null;
        tr.vx = 0;
        tr.vy = 0;
      }

      const emptyAbsenceMs =
        tr.emptyAbsenceSinceMs != null ? nowMs - tr.emptyAbsenceSinceMs : 0;
      const isTrueEmptyAbsenceLockout =
        tr.emptyAbsenceSinceMs != null && emptyAbsenceMs > LONG_ABSENCE_LOCKOUT_MS;
      const isLongContinuousFailureLockout =
        tr.lostSinceMs !== null && absenceMs > LONG_CONTINUOUS_MATCH_FAILURE_LOCKOUT_MS;

      if (isTrueEmptyAbsenceLockout || isLongContinuousFailureLockout) {
        this.status = "lost";
        this.reselectionRequired = true;
        frameTransitionReason = isTrueEmptyAbsenceLockout
          ? "long_absence_lockout"
          : "continuous_match_failure_lockout";
        this.lastMatchDiagnostics = {
          atMs: nowMs,
          predX: Math.round(tr.cx * 1000) / 1000,
          predY: Math.round(tr.cy * 1000) / 1000,
          maxAllowedDist: 0,
          absenceMs,
          emptyAbsenceMs,
          candidates: instances.slice(0, 6).map((inst) => ({
            labelId: inst.labelId,
            cx: Math.round(inst.cx * 1000) / 1000,
            cy: Math.round(inst.cy * 1000) / 1000,
            dist: Math.round(Math.hypot(inst.cx - tr.cx, inst.cy - tr.cy) * 1000) / 1000,
            distanceMetric: "euclidean_2d",
            matchMethod: "lockout",
            colorSim: Math.round(computeHistogramSimilarity(tr.colorHist, inst.colorHist) * 1000) / 1000,
            areaRatioDiff:
              Math.round(
                (Math.abs(inst.areaRatio - tr.areaRatio) / Math.max(0.02, tr.areaRatio)) * 1000
              ) / 1000,
            reason: frameTransitionReason!,
          })),
        };
        if (
          prevStatusBeforeFrame !== "lost" ||
          !prevReselBeforeFrame ||
          this.lastTransitionReason !== frameTransitionReason
        ) {
          this.recordTransition({
            atMs: nowMs,
            fromStatus: prevStatusBeforeFrame,
            toStatus: "lost",
            fromReselection: prevReselBeforeFrame,
            toReselection: true,
            reason: frameTransitionReason,
            observedCount: observedSubjectCount,
          });
        }
      } else {
        const predX = hasStaleDeliveryGap ? tr.cx : Math.max(0, Math.min(1, tr.cx + tr.vx));
        const predY = hasStaleDeliveryGap ? tr.cy : Math.max(0, Math.min(1, tr.cy + tr.vy));
        const hasConfirmedBystanders = this.recentBystanders.some((rb) => rb.evidence !== "tentative");
        const soloContinuousFace =
          isRecentContinuousFrame &&
          tr.lostSinceMs === null &&
          instances.length === 1 &&
          !hasConfirmedBystanders &&
          faces.length > 0 &&
          tr.lastPrimaryFaceCenter !== null;
        // v0.10.0 & M106-04: Video-memory mask overlap helper (ONLY active within continuous frame gap <= 1.5s!)
        const prevMask =
          isRecentContinuousFrame &&
          tr.lastPrimaryMask &&
          tr.lastPrimaryMaskW === maskWidth &&
          tr.lastPrimaryMaskH === maskHeight
            ? tr.lastPrimaryMask
            : null;
        let prevMaskFgCount = 0;
        if (prevMask) {
          for (let i = 0; i < totalPx; i += 1) {
            if (prevMask[i] >= FG_BINARY_THRESHOLD) prevMaskFgCount += 1;
          }
        }
        const computeMaskOverlap = (labelId: number): number => {
          if (!prevMask || prevMaskFgCount <= 0) return 0;
          let inter = 0;
          for (let i = 0; i < totalPx; i += 1) {
            if (prevMask[i] >= FG_BINARY_THRESHOLD && labelMap[i] === labelId) inter += 1;
          }
          return inter / prevMaskFgCount;
        };

        const soloContinuousWithPriorFace =
          isRecentContinuousFrame &&
          tr.lostSinceMs === null &&
          instances.length === 1 &&
          !hasConfirmedBystanders &&
          tr.lastPrimaryFaceCenter !== null;
        const maxAllowedDist =
          tr.lostSinceMs !== null && absenceMs <= SHORT_OCCLUSION_RECOVERY_MS
            ? 0.24
            : soloContinuousFace || soloContinuousWithPriorFace
              ? 0.28
              : 0.22;

        let bestCost = Number.POSITIVE_INFINITY;
        let bestInst: ObservedSubjectInstance | null = null;
        let bestOverlapScore = 0;
        const candDiags: CandidateMatchDiagnostic[] = [];
        for (const inst of instances) {
          if (!hasStaleDeliveryGap && occludedPrimaryLabels.has(inst.labelId)) {
            const dx = Math.abs(inst.cx - predX);
            if (dx <= 0.20) {
              const cost = dx * 1.5;
              if (cost < bestCost) {
                bestCost = cost;
                bestInst = inst;
                bestOverlapScore = computeMaskOverlap(inst.labelId);
              }
              if (candDiags.length < 6) {
                const occColorSim = computeHistogramSimilarity(tr.colorHist, inst.colorHist);
                const occAreaDiff =
                  Math.abs(inst.areaRatio - tr.areaRatio) / Math.max(0.02, tr.areaRatio);
                candDiags.push({
                  labelId: inst.labelId,
                  cx: Math.round(inst.cx * 1000) / 1000,
                  cy: Math.round(inst.cy * 1000) / 1000,
                  dist: Math.round(dx * 1000) / 1000,
                  distanceMetric: "horizontal_dx",
                  matchMethod: "occluded_primary",
                  colorSim: Math.round(occColorSim * 1000) / 1000,
                  areaRatioDiff: Math.round(occAreaDiff * 1000) / 1000,
                  reason: "occluded_primary_candidate",
                });
              }
            }
            continue;
          }
          const dist = Math.hypot(inst.cx - predX, inst.cy - predY);
          const colorSim = computeHistogramSimilarity(tr.colorHist, inst.colorHist);
          const areaRatioDiff =
            Math.abs(inst.areaRatio - tr.areaRatio) / Math.max(0.02, tr.areaRatio);
          const pushDiag = (
            reason: string,
            method: CandidateMatchDiagnostic["matchMethod"] = "normal"
          ) => {
            if (candDiags.length < 6) {
              candDiags.push({
                labelId: inst.labelId,
                cx: Math.round(inst.cx * 1000) / 1000,
                cy: Math.round(inst.cy * 1000) / 1000,
                dist: Math.round(dist * 1000) / 1000,
                distanceMetric: "euclidean_2d",
                matchMethod: method,
                colorSim: Math.round(colorSim * 1000) / 1000,
                areaRatioDiff: Math.round(areaRatioDiff * 1000) / 1000,
                reason,
              });
            }
          };

          const belongsToKnownBystander = this.recentBystanders.some((rb) => {
            if (rb.occluded || rb.evidence === "tentative") return false;
            const dToB = Math.hypot(inst.cx - rb.cx, inst.cy - rb.cy);
            return dToB < 0.08 && dist > dToB + 0.08;
          });
          if (belongsToKnownBystander) {
            pushDiag("known_bystander_match");
            continue;
          }

          const maskOverlap = computeMaskOverlap(inst.labelId);
          // Continuous video-memory lock ONLY when `isRecentContinuousFrame` (<= 1.5s since last observation)!
          const strongContinuousMaskMemory =
            soloContinuousWithPriorFace && maskOverlap >= 0.48 && dist <= 0.28;

          // M1015-01 (P1): Allow evidence-backed solo fast translation / rapid edge-return re-association
          // up to `dist <= 0.55` ONLY when delivery is continuous (`!hasStaleDeliveryGap`), scene is solo
          // (`instances.length === 1 && !hasConfirmedBystanders`), appearance strongly matches (`colorSim >= 0.78`),
          // scale is consistent (`areaRatioDiff <= 1.25`), and either a face is attached or colorSim >= 0.86.
          const soloFastTranslationMatch =
            !hasStaleDeliveryGap &&
            !hasConfirmedBystanders &&
            instances.length === 1 &&
            dist > maxAllowedDist &&
            dist <= 0.55 &&
            colorSim >= 0.78 &&
            areaRatioDiff <= 1.25 &&
            (inst.matchedFaceIndices.length > 0 || colorSim >= 0.86);

          if (dist > maxAllowedDist && !soloFastTranslationMatch) {
            pushDiag("distance_exceeded");
            continue;
          }
          if (hasStaleDeliveryGap && colorSim < 0.58) {
            pushDiag("stale_gap_color_mismatch");
            continue;
          }
          if (!strongContinuousMaskMemory && !soloFastTranslationMatch) {
            if (dist > 0.22 && colorSim < 0.72) {
              pushDiag("dist_color_mismatch");
              continue;
            }
            if (colorSim < 0.52 && dist > 0.12) {
              pushDiag("color_mismatch");
              continue;
            }
            if (areaRatioDiff > 1.8 && colorSim < 0.65) {
              pushDiag("area_color_mismatch");
              continue;
            }
          }

          let faceContinuityBonus = 0;
          if (
            isRecentContinuousFrame &&
            tr.lostSinceMs === null &&
            tr.lastPrimaryFaceCenter &&
            inst.matchedFaceIndices.length > 0
          ) {
            const matchedFace = faces[inst.matchedFaceIndices[0]];
            if (
              matchedFace &&
              Math.hypot(
                matchedFace.center.x - tr.lastPrimaryFaceCenter.x,
                matchedFace.center.y - tr.lastPrimaryFaceCenter.y
              ) <= 0.16
            ) {
              faceContinuityBonus = 0.25;
            }
          }
          const maskContinuityBonus = strongContinuousMaskMemory
            ? Math.min(0.45, maskOverlap * 0.52)
            : 0;
          const distPenalty = soloFastTranslationMatch
            ? Math.min(dist, 0.28) * 1.6 + Math.max(0, dist - 0.28) * 0.65
            : dist * 2.2;
          const soloFaceIdentityBonus =
            soloFastTranslationMatch && inst.matchedFaceIndices.length > 0 ? 0.18 : 0;

          const cost = Math.max(
            0,
            distPenalty +
              (1 - colorSim) * (strongContinuousMaskMemory ? 0.55 : 1.15) +
              Math.min(1.5, areaRatioDiff) * 0.35 -
              faceContinuityBonus -
              maskContinuityBonus -
              soloFaceIdentityBonus
          );
          pushDiag(
            cost < 0.92 ? "eligible" : "cost_exceeded",
            soloFastTranslationMatch ? "solo_fast_translation" : "normal"
          );
          if (cost < bestCost) {
            bestCost = cost;
            bestInst = inst;
            bestOverlapScore = maskOverlap;
          }
        }
        this.lastMatchDiagnostics = {
          atMs: nowMs,
          predX: Math.round(predX * 1000) / 1000,
          predY: Math.round(predY * 1000) / 1000,
          maxAllowedDist,
          absenceMs,
          emptyAbsenceMs,
          candidates: candDiags,
        };

        if (bestInst && bestCost < 0.92) {
          chosen = bestInst;
          matchedMaskOverlap = prevMask ? Math.round(bestOverlapScore * 1000) / 1000 : null;
          this.updateTracked(bestInst, faces, nowMs, occludedPrimaryLabels.has(bestInst.labelId));
          if (prevStatusBeforeFrame !== "tracking") {
            frameTransitionReason = hasStaleDeliveryGap ? "reverified_after_gap" : "tracking_recovered";
            this.recordTransition({
              atMs: nowMs,
              fromStatus: prevStatusBeforeFrame,
              toStatus: "tracking",
              fromReselection: prevReselBeforeFrame,
              toReselection: this.reselectionRequired,
              reason: frameTransitionReason,
              observedCount: observedSubjectCount,
              bestScore: Math.round(bestCost * 1000) / 1000,
            });
          }
        } else {
          if (tr.lostSinceMs === null) {
            tr.lostSinceMs = hasStaleDeliveryGap ? tr.lastSeenAtMs : nowMs;
          }
          tr.vx *= 0.5;
          tr.vy *= 0.5;
          this.status = "lost";
          frameTransitionReason = timestampReversed
            ? "source_timestamp_reversed"
            : hasStaleDeliveryGap
              ? "source_frame_gap_reverify_failed"
              : "tracking_match_failed";
          this.recordTransition({
            atMs: nowMs,
            fromStatus: prevStatusBeforeFrame,
            toStatus: "lost",
            fromReselection: prevReselBeforeFrame,
            toReselection: this.reselectionRequired,
            reason: frameTransitionReason,
            observedCount: observedSubjectCount,
            bestScore: Number.isFinite(bestCost) ? Math.round(bestCost * 1000) / 1000 : null,
          });
        }
      }
    } else if (this.trackedFaceOnly) {
      const tf = this.trackedFaceOnly;
      let bestInst: ObservedSubjectInstance | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      for (const inst of instances) {
        let faceMatchDist = Number.POSITIVE_INFINITY;
        for (const fi of inst.matchedFaceIndices) {
          const f = faces[fi];
          if (!f) continue;
          const d = Math.hypot(f.center.x - tf.cx, f.center.y - tf.cy);
          if (d < faceMatchDist) faceMatchDist = d;
        }
        const insideUpperBody =
          tf.cx >= inst.bbox.x - 0.04 &&
          tf.cx <= inst.bbox.x + inst.bbox.width + 0.04 &&
          tf.cy >= inst.bbox.y - 0.06 &&
          tf.cy <= inst.bbox.y + inst.bbox.height * 0.68;
        const bodyDist = insideUpperBody ? Math.abs(inst.cx - tf.cx) * 0.6 : Number.POSITIVE_INFINITY;
        const d = Math.min(faceMatchDist, bodyDist);
        if (d < bestDist) {
          bestDist = d;
          bestInst = inst;
        }
      }
      if (bestInst && bestDist <= 0.18) {
        chosen = bestInst;
        this.lockOn(bestInst, faces, nowMs);
      } else {
        this.status = "lost";
      }
    } else {
      let bestScore = Number.NEGATIVE_INFINITY;
      for (const inst of instances) {
        // v0.9.14: Ignore tiny face-less noise specks (<2.5% frame area) during automatic first acquisition
        // while keeping explicit user clicks & face-backed subjects responsive down to 0.8%.
        if (inst.areaRatio < MIN_AUTO_ACQUIRE_AREA_RATIO && inst.matchedFaceIndices.length === 0) {
          continue;
        }
        const centerDist = Math.hypot(inst.cx - 0.5, inst.cy - 0.52);
        const faceBonus = inst.matchedFaceIndices.length > 0 ? 0.25 : 0;
        const score = Math.sqrt(inst.areaRatio) * 1.35 + (1 - centerDist) * 0.65 + faceBonus;
        if (score > bestScore) {
          bestScore = score;
          chosen = inst;
        }
      }
      if (chosen) {
        this.lockOn(chosen, faces, nowMs);
      } else {
        this.status = "acquiring";
      }
    }

    if (!chosen || this.status !== "tracking") {
      const lostBystCounts = this.getBystanderCounts();
      return {
        status: this.status,
        primaryMask: emptyMask,
        primaryMaskCoverage: 0,
        observedSubjectCount,
        significantObservedSubjectCount,
        retainedSubjectCount: 0,
        primaryBbox: null,
        primaryFaceIndices: [],
        anchorGeometry: null,
        colorHist: null,
        reselectionRequired: this.reselectionRequired,
        processingMs: Math.round((performance.now() - t0) * 10) / 10,
        maskOverlapRatio: null,
        confirmedBystanderCount: lostBystCounts.confirmed,
        tentativeBystanderCount: lostBystCounts.tentative,
        transitionReason: frameTransitionReason ?? this.lastTransitionReason,
      };
    }

    // M915-01, M919-01, M921-01 & M1016-01 (P1): Unified multi-bystander update from immutable `prevBystanders` snapshot!
    // Track label IDs of suppressed own-limb / interior self-fragments so their current semantic foreground
    // pixels are re-integrated into `primaryMask` (keeping arms/body intact during transient splits with 0 background leak!).
    const adoptedPrimaryLabelIds = new Set<number>([chosen!.labelId]);
    const nonPrimary = instances.filter((inst) => inst.labelId !== chosen!.labelId);
    if (nonPrimary.length > 0 || deepOccludedBystanders.length > 0) {
      const prevBystanders = this.recentBystanders;
      const hasConfirmedBystandersBeforeUpdate = prevBystanders.some((b) => b.evidence !== "tentative");
      const updatedBystanders: RecentBystanderMemory[] = [];
      const usedPrev = new Set<number>();
      const primaryRefCx = this.tracked ? this.tracked.cx : chosen!.cx;
      const chosenMinX = chosen!.bbox.x;
      const chosenMaxX = chosen!.bbox.x + chosen!.bbox.width;
      const chosenCompId = labelCompIds.get(chosen!.labelId) ?? 0;
      const chosenFaceSet = new Set(chosen!.matchedFaceIndices);
      const primaryFaceBox =
        chosen!.matchedFaceIndices.length > 0 && faces[chosen!.matchedFaceIndices[0]]
          ? faces[chosen!.matchedFaceIndices[0]].bbox
          : null;
      const orderedNonPrimary = [...nonPrimary].sort(
        (a, b) => Number(occludedFragmentLabels.has(a.labelId)) - Number(occludedFragmentLabels.has(b.labelId))
      );
      for (const inst of orderedNonPrimary) {
        const isOccludedSliver = occludedFragmentLabels.has(inst.labelId);
        const onRight = inst.cx >= primaryRefCx;
        let matchIdx = -1;
        let bestDist = Number.POSITIVE_INFINITY;
        for (let bi = 0; bi < prevBystanders.length; bi += 1) {
          if (usedPrev.has(bi)) continue;
          const prev = prevBystanders[bi];
          const prevOnRight = prev.cx >= primaryRefCx;
          // Allow an already-occluded bystander to match an emerging sliver on the opposite side after crossing!
          if (isOccludedSliver && !prev.occluded && prevOnRight !== onRight) continue;
          if (!isOccludedSliver && (prev.deepOccludedSinceMs !== null || prev.occluded)) {
            const matchesPrevWidth = Math.abs(inst.bbox.width - prev.fullWidth) <= 0.08;
            const maxOccEmergeDist = matchesPrevWidth ? 0.28 : 0.14;
            if (Math.hypot(inst.cx - prev.cx, inst.cy - prev.cy) > maxOccEmergeDist) {
              continue;
            }
          }
          const edgeDist = isOccludedSliver
            ? Math.abs(
                onRight
                  ? inst.bbox.x + inst.bbox.width - prev.maxX
                  : inst.bbox.x - prev.minX
              )
            : Math.hypot(inst.cx - prev.cx, inst.cy - prev.cy);
          const maxMatchDist = isOccludedSliver ? 0.65 : 0.28;
          if (edgeDist < maxMatchDist && edgeDist < bestDist) {
            bestDist = edgeDist;
            matchIdx = bi;
          }
        }
        const prev = matchIdx >= 0 ? prevBystanders[matchIdx] : null;
        if (matchIdx >= 0) usedPrev.add(matchIdx);

        if (isOccludedSliver && prev) {
          const nextMaxX = onRight
            ? inst.bbox.x + inst.bbox.width
            : Math.min(1, inst.bbox.x + prev.fullWidth);
          const nextMinX = onRight ? Math.max(0, nextMaxX - prev.fullWidth) : inst.bbox.x;
          const edgeDelta = onRight ? nextMaxX - prev.maxX : nextMinX - prev.minX;
          const nextVx = Math.max(-0.12, Math.min(0.12, prev.vx * 0.5 + edgeDelta * 0.5));
          const sliverHasDistinctFace = inst.matchedFaceIndices.some((fi) => !chosenFaceSet.has(fi));
          updatedBystanders.push({
            cx: (nextMinX + nextMaxX) * 0.5,
            cy: prev.cy,
            vx: nextVx,
            minX: nextMinX,
            maxX: nextMaxX,
            minY: Math.min(prev.minY, inst.bbox.y),
            maxY: Math.max(prev.maxY, inst.bbox.y + inst.bbox.height),
            fullWidth: prev.fullWidth,
            fullHeight: prev.fullHeight,
            width: prev.fullWidth,
            height: prev.fullHeight,
            visibleWidth: inst.bbox.width,
            occluded: true,
            deepOccludedSinceMs: null,
            fullObservedAtMs: prev.fullObservedAtMs,
            colorHist: new Float32Array(prev.colorHist),
            lastSeenAtMs: nowMs,
            evidence: prev.evidence ?? "confirmed",
            // M1011-01 (P1): NEVER renew `lastIndependentAtMs` from a self-derived sliver alone!
            lastIndependentAtMs: sliverHasDistinctFace
              ? nowMs
              : (prev.lastIndependentAtMs ?? prev.fullObservedAtMs),
            origin: prev.origin ?? "independent",
            confirmedByFace: Boolean(prev.confirmedByFace || sliverHasDistinctFace),
            confirmReason: prev.confirmReason,
          });
        } else {
          const instMinX = inst.bbox.x;
          const instMaxX = inst.bbox.x + inst.bbox.width;
          const colorSimToPrimary = this.tracked
            ? computeHistogramSimilarity(this.tracked.colorHist, inst.colorHist)
            : 0;
          const instCompId = labelCompIds.get(inst.labelId) ?? 0;
          const sameCompAsChosen = chosenCompId > 0 && instCompId === chosenCompId;
          const horizGap = Math.max(0, Math.max(instMinX - chosenMaxX, chosenMinX - instMaxX));
          const sharesPrimaryFace = inst.matchedFaceIndices.some((fi) => chosenFaceSet.has(fi));
          const straddlesPrimaryFace = Boolean(
            primaryFaceBox &&
              instMinX <= primaryFaceBox.x + primaryFaceBox.width &&
              instMaxX >= primaryFaceBox.x
          );
          const isUnbackedCut = unbackedCutLabels.has(inst.labelId);
          const refPrimaryH = Math.max(chosen!.bbox.height, this.tracked?.height ?? 0);
          const refPrimaryArea = Math.max(chosen!.areaRatio, prevTrackedBeforeFrame?.areaRatio ?? 0);
          const chosenMaxY = chosen!.bbox.y + chosen!.bbox.height;
          const refPrimaryMaxY = Math.max(chosenMaxY, prevTrackedBeforeFrame?.maxY ?? chosenMaxY);
          const instMaxY = inst.bbox.y + inst.bbox.height;
          // M1015-02 & v0.10.19 (P1): A standing/seated person reaches within 7% of primary's
          // bottom edge; a raised arm/forearm stops clearly above primary's bottom!
          const reachesLowerTorso = instMaxY >= refPrimaryMaxY - 0.07;
          const hasFullPersonHeight = inst.bbox.height >= refPrimaryH * 0.62 && reachesLowerTorso;

          // M1016-01 (P1): Never treat a single stale/held face (faces.length === 1 when chosen has
          // no matched face, e.g. 120-486ms FaceTracker lag after a horizontal shift) as a distinct
          // second person's face! Genuine 2nd-person face requires >=2 faces / primary having its own
          // face, an already-confirmed bystander, OR a face clearly distant from primary's prior face
          // on a full-body separated component.
          const hasDistinctFace = inst.matchedFaceIndices.some((fi) => {
            if (chosenFaceSet.has(fi)) return false;
            if (chosenFaceSet.size > 0 || faces.length >= 2) return true;
            if (prev && prev.evidence !== "tentative") return true;
            const f = faces[fi];
            const priorFaceCenter = prevTrackedBeforeFrame?.lastPrimaryFaceCenter ?? null;
            const nearPriorPrimaryFace = Boolean(
              f &&
                priorFaceCenter &&
                Math.hypot(f.center.x - priorFaceCenter.x, f.center.y - priorFaceCenter.y) <= 0.22
            );
            if (nearPriorPrimaryFace) return false;
            return reachesLowerTorso && horizGap >= 0.06;
          });

          // M936-01 (P1): Two halves sharing primary's single face index (e.g. initial vertical slit
          // across the user) are fragments of ONE person — never record as an independent bystander!
          if (sharesPrimaryFace && !hasDistinctFace) {
            adoptedPrimaryLabelIds.add(inst.labelId);
            continue;
          }

          // M1015-02 & M1016-01 (P1): Suppress BOTH floating appendages (`!reachesLowerTorso`) AND
          // narrow lower-reaching adjacent slit-split limbs (`horizGap < 0.05`, `width <= 0.18`,
          // `area <= 0.78 * refPrimaryArea`, `faces.length <= 1`) on an already-tracked solo primary!
          // Re-integrate their current semantic foreground pixels into `primaryMask` (0 background leak!).
          const isFloatingAppendageFragment = Boolean(
            prevTrackedBeforeFrame &&
              !prev &&
              !hasDistinctFace &&
              !sameCompAsChosen &&
              !reachesLowerTorso &&
              horizGap <= 0.18
          );
          const isLowerAdjacentLimbFragment = Boolean(
            prevTrackedBeforeFrame &&
              !prev &&
              !hasConfirmedBystandersBeforeUpdate &&
              !hasDistinctFace &&
              !sameCompAsChosen &&
              instMaxY <= refPrimaryMaxY - 0.06 &&
              horizGap < 0.05 &&
              inst.bbox.width <= 0.16 &&
              inst.areaRatio <= refPrimaryArea * 0.78 &&
              faces.length <= 1
          );
          if (isFloatingAppendageFragment || isLowerAdjacentLimbFragment) {
            adoptedPrimaryLabelIds.add(inst.labelId);
            this.recordBystanderEvent({
              atMs: nowMs,
              action: "arm_fragment_suppressed",
              minX: instMinX,
              maxX: instMaxX,
              reason: isFloatingAppendageFragment
                ? "floating_appendage_outside_envelope"
                : "adjacent_lower_limb_split",
            });
            continue;
          }

          // M1011-01 (P1): Detect when an already-tracked solo primary splits temporarily (e.g. hand
          // raised in front of face with `faces=[]` + vertical semantic slit) into two pieces inside
          // the primary's OWN prior envelope/mask! Never promote a self-fragment to a confirmed bystander!
          let isInteriorSelfFragment = false;
          if (prevTrackedBeforeFrame && !prev && !hasDistinctFace) {
            const unionMinX = Math.min(chosenMinX, instMinX);
            const unionMaxX = Math.max(chosenMaxX, instMaxX);
            const unionWidth = unionMaxX - unionMinX;
            const withinPriorEnvelope =
              instMinX >= prevTrackedBeforeFrame.minX - 0.04 &&
              instMaxX <= prevTrackedBeforeFrame.maxX + 0.04 &&
              unionWidth <= Math.max(prevTrackedBeforeFrame.width * 1.18, prevTrackedBeforeFrame.width + 0.045);
            const priorFace = prevTrackedBeforeFrame.lastPrimaryFaceBox;
            const straddlesPriorFaceWhileOccluded = Boolean(
              faces.length === 0 &&
                priorFace &&
                instMinX <= priorFace.x + priorFace.width &&
                instMaxX >= priorFace.x &&
                unionWidth <= prevTrackedBeforeFrame.width * 1.25
            );
            let highPrevPrimaryMaskOverlap = false;
            if (
              prevTrackedBeforeFrame.lastPrimaryMask &&
              prevTrackedBeforeFrame.lastPrimaryMaskW === maskWidth &&
              prevTrackedBeforeFrame.lastPrimaryMaskH === maskHeight &&
              unionWidth <= prevTrackedBeforeFrame.width * 1.22
            ) {
              let instPx = 0;
              let overlapPx = 0;
              const pMask = prevTrackedBeforeFrame.lastPrimaryMask;
              for (let pi = 0; pi < totalPx; pi += 1) {
                if (labelMap[pi] === inst.labelId) {
                  instPx += 1;
                  if (pMask[pi] >= FG_BINARY_THRESHOLD) overlapPx += 1;
                }
              }
              if (instPx > 0 && overlapPx / instPx >= 0.6) {
                highPrevPrimaryMaskOverlap = true;
              }
            }
            isInteriorSelfFragment =
              withinPriorEnvelope || straddlesPriorFaceWhileOccluded || highPrevPrimaryMaskOverlap;
          }

          if (isInteriorSelfFragment) {
            adoptedPrimaryLabelIds.add(inst.labelId);
            this.recordBystanderEvent({
              atMs: nowMs,
              action: "self_fragment_suppressed",
              minX: instMinX,
              maxX: instMaxX,
              reason: "interior_split_of_tracked_primary",
            });
            // Preserve the tracked primary's unshrunk prior envelope so restoring the whole mask
            // on the next frame immediately keeps 100% of head & body without triggering Step 2 cuts!
            if (this.tracked && prevTrackedBeforeFrame) {
              this.tracked.minX = prevTrackedBeforeFrame.minX;
              this.tracked.maxX = prevTrackedBeforeFrame.maxX;
              this.tracked.width = Math.max(this.tracked.width, prevTrackedBeforeFrame.width);
              this.tracked.cx = prevTrackedBeforeFrame.cx;
              this.tracked.areaRatio = Math.max(this.tracked.areaRatio, prevTrackedBeforeFrame.areaRatio);
              if (prevTrackedBeforeFrame.lastPrimaryMask) {
                this.tracked.lastPrimaryMask = new Uint8ClampedArray(prevTrackedBeforeFrame.lastPrimaryMask);
                this.tracked.lastPrimaryMaskW = prevTrackedBeforeFrame.lastPrimaryMaskW;
                this.tracked.lastPrimaryMaskH = prevTrackedBeforeFrame.lastPrimaryMaskH;
              }
            }
            continue;
          }

          // M936-01, M1011-01, M1015-02 & M1016-01 (P1): Require genuine independent person evidence!
          // On an already-tracked user (`prevTrackedBeforeFrame !== null`), a brand-new faceless
          // component separated only by a tiny mask slit (`horizGap < 0.05`) starts as `tentative`
          // and promotes to `confirmed` only after >= 240ms of independent separate persistence!
          const separateHasPersonGeometry =
            (reachesLowerTorso && inst.bbox.height >= refPrimaryH * 0.55) ||
            (horizGap > 0.18 && inst.bbox.width >= 0.065);
          const narrowSlitPersisted = Boolean(
            prev &&
              prev.evidence === "tentative" &&
              horizGap >= 0.012 &&
              nowMs - (prev.firstSeenAtMs ?? prev.fullObservedAtMs) >= 240
          );
          const separateGapConfirmed =
            horizGap >= 0.05 || !prevTrackedBeforeFrame || narrowSlitPersisted;
          let isConfirmed = false;
          if (prev && prev.evidence !== "tentative") {
            isConfirmed = true;
          } else if (hasDistinctFace) {
            isConfirmed = true;
          } else if (
            !sameCompAsChosen &&
            horizGap >= 0.012 &&
            !straddlesPrimaryFace &&
            separateHasPersonGeometry &&
            separateGapConfirmed
          ) {
            isConfirmed = true;
          } else if (
            sameCompAsChosen &&
            !isUnbackedCut &&
            (hasConfirmedBystandersBeforeUpdate || faces.length !== 1) &&
            colorSimToPrimary < 0.72 &&
            hasFullPersonHeight &&
            inst.bbox.width >= 0.07 &&
            !straddlesPrimaryFace
          ) {
            isConfirmed = true;
          }

          if (
            !isConfirmed &&
            this.tracked &&
            inst.bbox.width < 0.095 &&
            colorSimToPrimary >= 0.8 &&
            instMinX <= this.tracked.maxX + 0.02 &&
            instMaxX >= this.tracked.minX - 0.02
          ) {
            continue;
          }

          const evidence: "confirmed" | "tentative" = isConfirmed ? "confirmed" : "tentative";
          const isIndependentObs = Boolean(
            hasDistinctFace ||
              (!sameCompAsChosen && horizGap >= 0.012 && !straddlesPrimaryFace)
          );
          if (evidence === "confirmed" && (!prev || prev.evidence === "tentative")) {
            this.recordBystanderEvent({
              atMs: nowMs,
              action: "confirmed",
              minX: instMinX,
              maxX: instMaxX,
              reason: hasDistinctFace
                ? "distinct_face"
                : !sameCompAsChosen
                  ? "separate_component"
                  : "foreign_color_full_height",
            });
          }
          // Tentative memories NEVER self-renew indefinitely from same-component re-cuts!
          const seenAtMs = evidence === "tentative" && prev && sameCompAsChosen ? prev.lastSeenAtMs : nowMs;
          const indepAtMs = isIndependentObs
            ? nowMs
            : (prev?.lastIndependentAtMs ?? prev?.fullObservedAtMs ?? nowMs);
          const nextVx = prev
            ? Math.max(-0.12, Math.min(0.12, prev.vx * 0.4 + (inst.cx - prev.cx) * 0.6))
            : 0;
          const stableFullW =
            prev && !prev.occluded && Math.abs(inst.bbox.width - prev.fullWidth) <= 0.015
              ? Math.max(inst.bbox.width, prev.fullWidth)
              : inst.bbox.width;
          updatedBystanders.push({
            cx: inst.cx,
            cy: inst.cy,
            vx: nextVx,
            minX: instMinX,
            maxX: instMaxX,
            minY: inst.bbox.y,
            maxY: inst.bbox.y + inst.bbox.height,
            fullWidth: stableFullW,
            fullHeight: inst.bbox.height,
            width: stableFullW,
            height: inst.bbox.height,
            visibleWidth: inst.bbox.width,
            occluded: false,
            deepOccludedSinceMs: null,
            fullObservedAtMs: isIndependentObs ? nowMs : (prev?.fullObservedAtMs ?? nowMs),
            colorHist: new Float32Array(inst.colorHist),
            lastSeenAtMs: seenAtMs,
            evidence,
            lastIndependentAtMs: indepAtMs,
            origin: "independent",
            confirmedByFace: Boolean(hasDistinctFace || prev?.confirmedByFace),
            firstSeenAtMs: prev?.firstSeenAtMs ?? nowMs,
            confirmReason:
              evidence === "confirmed"
                ? (prev?.evidence !== "tentative" && prev?.confirmReason
                    ? prev.confirmReason
                    : hasDistinctFace
                      ? "distinct_face"
                      : !sameCompAsChosen
                        ? "separate_component"
                        : "foreign_color_full_height")
                : prev?.confirmReason,
          });
        }
      }
      const advancedDeep = buildAdvancedDeepBystanders(prevBystanders, usedPrev);
      for (const deepMem of advancedDeep) {
        const alreadyVisibleSamePerson = updatedBystanders.some(
          (u) =>
            !u.occluded &&
            Math.abs(u.fullWidth - deepMem.fullWidth) <= 0.05 &&
            Math.abs(u.cx - deepMem.cx) <= 0.26
        );
        if (!alreadyVisibleSamePerson) {
          updatedBystanders.push(deepMem);
        }
      }
      this.recentBystanders = updatedBystanders;
    } else if (this.recentBystanders.length > 0) {
      // M932-01 (P1 — old-bystander-slot): When ONLY unoccluded primary A is present (`nonPrimary=[]` &
      // `deepOccludedBystanders=[]`), any previously separate (`!occluded`) bystander completely outside A
      // has exited the scene — prune immediately so walking into their old spot NEVER slices A's face!
      const cMin = chosen!.bbox.x;
      const cMax = chosen!.bbox.x + chosen!.bbox.width;
      this.recentBystanders = this.recentBystanders.filter(
        (rb) => rb.occluded || (rb.maxX >= cMin - 0.02 && rb.minX <= cMax + 0.02)
      );
    }

    const primaryMask = new Uint8ClampedArray(totalPx);
    for (let i = 0; i < totalPx; i += 1) {
      if (adoptedPrimaryLabelIds.has(labelMap[i])) {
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
          adoptedPrimaryLabelIds.has(labelMap[i - 1]) ||
          adoptedPrimaryLabelIds.has(labelMap[i + 1]) ||
          adoptedPrimaryLabelIds.has(labelMap[i - maskWidth]) ||
          adoptedPrimaryLabelIds.has(labelMap[i + maskWidth])
        ) {
          softOut[i] = sem;
          nonZeroCount += 1;
        }
      }
    }

    if (this.tracked) {
      const keptWholeEnvelope =
        !prevTrackedBeforeFrame ||
        chosen.bbox.width >= prevTrackedBeforeFrame.width * 0.82;
      if (keptWholeEnvelope || !this.tracked.lastPrimaryMask) {
        this.tracked.lastPrimaryMask = new Uint8ClampedArray(primaryMask);
        this.tracked.lastPrimaryMaskW = maskWidth;
        this.tracked.lastPrimaryMaskH = maskHeight;
      }
    }
    let confirmedBystanderCount = 0;
    let tentativeBystanderCount = 0;
    for (const rb of this.recentBystanders) {
      if (rb.evidence === "tentative") tentativeBystanderCount += 1;
      else confirmedBystanderCount += 1;
    }

    return {
      status: "tracking",
      primaryMask: softOut,
      primaryMaskCoverage: totalPx > 0 ? Math.round((nonZeroCount / totalPx) * 1000) / 1000 : 0,
      observedSubjectCount,
      significantObservedSubjectCount,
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
      maskOverlapRatio: matchedMaskOverlap,
      confirmedBystanderCount,
      tentativeBystanderCount,
      transitionReason: frameTransitionReason ?? this.lastTransitionReason,
    };
  }

  public processFaceOnlyFrame(params: {
    faces: ReadonlyArray<TrackedFaceRegion>;
    nowMs: number;
  }): PrimaryFaceOnlyResult {
    const t0 = performance.now();
    const { faces, nowMs } = params;
    this.lastProcessedFrameMs = nowMs;
    const prevFaceStatus = this.status;
    const prevFaceResel = this.reselectionRequired;

    if (faces.length === 0) {
      let emptyFaceReason: string | null = null;
      if (this.pendingAnchorGeometry && !this.pendingExplicitPoint) {
        const anc = this.pendingAnchorGeometry;
        const expiredAnchor =
          typeof anc.expiresAtMs === "number" &&
          Number.isFinite(anc.expiresAtMs) &&
          nowMs > anc.expiresAtMs;
        const graceExpired =
          this.pendingAnchorGraceDeadlineMs === null || nowMs > this.pendingAnchorGraceDeadlineMs;
        if (!expiredAnchor && !graceExpired) {
          this.status = "acquiring";
        } else {
          this.pendingAnchorGeometry = null;
          this.pendingAnchorColorHist = null;
          this.pendingAnchorGraceDeadlineMs = null;
          if (this.pendingAnchorDiag) {
            this.pendingAnchorDiag = {
              ...this.pendingAnchorDiag,
              consumedAtMs: nowMs,
              state: expiredAnchor ? "expired" : "failed",
            };
          }
          this.trackedFaceOnly = null;
          this.reselectionRequired = true;
          this.status = "lost";
          emptyFaceReason = expiredAnchor
            ? "face_only_handoff_expired"
            : "face_only_handoff_grace_expired";
        }
      } else if (this.pendingExplicitPoint) {
        this.pendingExplicitPoint = null;
        this.pendingAnchorGeometry = null;
        this.pendingAnchorColorHist = null;
        this.pendingAnchorGraceDeadlineMs = null;
        this.trackedFaceOnly = null;
        this.reselectionRequired = true;
        this.status = "lost";
        emptyFaceReason = "face_only_explicit_point_empty";
      } else if (this.reselectionRequired) {
        this.status = "lost";
      } else if (this.trackedFaceOnly) {
        if (this.trackedFaceOnly.lostSinceMs === null) {
          this.trackedFaceOnly.lostSinceMs = nowMs;
        }
        this.lastActiveTrackingMode = "face_only";
        this.status = "lost";
        if (prevFaceStatus !== "lost") emptyFaceReason = "face_only_empty_lost";
      } else if (this.tracked) {
        this.lastActiveTrackingMode = "face_only";
        this.status = "lost";
        if (prevFaceStatus !== "lost") emptyFaceReason = "face_only_empty_lost";
      } else {
        this.status = "acquiring";
      }
      if (emptyFaceReason) {
        this.recordTransition({
          atMs: nowMs,
          fromStatus: prevFaceStatus,
          toStatus: this.status,
          fromReselection: prevFaceResel,
          toReselection: this.reselectionRequired,
          reason: emptyFaceReason,
          observedCount: 0,
        });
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
      this.pendingAnchorGraceDeadlineMs = null;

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
      this.pendingAnchorGraceDeadlineMs = null;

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
    } else if (this.lastActiveTrackingMode === "body" && this.tracked) {
      // M915-02: Transitioning from Body -> Face-Only uses the latest Body state (never stale old face coordinates!)
      const tr = this.tracked;
      let bestFace: TrackedFaceRegion | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      let secondDist = Number.POSITIVE_INFINITY;
      for (const f of faces) {
        const refX = tr.lastPrimaryFaceCenter ? tr.lastPrimaryFaceCenter.x : tr.cx;
        const refY = tr.lastPrimaryFaceCenter
          ? tr.lastPrimaryFaceCenter.y
          : tr.minY + tr.height * 0.24;
        const inBody =
          f.center.x >= tr.minX - 0.05 &&
          f.center.x <= tr.maxX + 0.05 &&
          f.center.y >= tr.minY - 0.08 &&
          f.center.y <= tr.minY + tr.height * 0.7;
        const d = Math.hypot(f.center.x - refX, f.center.y - refY);
        if (!inBody && d > 0.16) continue;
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
      if (bestFace && bestDist <= 0.24 && !isAmbiguous) {
        chosenFace = bestFace;
        this.lockFaceOnly(bestFace, nowMs);
      } else {
        this.trackedFaceOnly = null;
        this.lastActiveTrackingMode = "face_only";
        this.status = "lost";
      }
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
    } else if (this.tracked) {
      // M910-04 (A21): Body -> Face-Only transition! Transfer ONLY to the face matching `this.tracked`!
      const tr = this.tracked;
      let bestFace: TrackedFaceRegion | null = null;
      let bestDist = Number.POSITIVE_INFINITY;
      let secondDist = Number.POSITIVE_INFINITY;
      for (const f of faces) {
        const refX = tr.lastPrimaryFaceCenter ? tr.lastPrimaryFaceCenter.x : tr.cx;
        const refY = tr.lastPrimaryFaceCenter
          ? tr.lastPrimaryFaceCenter.y
          : tr.minY + tr.height * 0.24;
        const inBody =
          f.center.x >= tr.minX - 0.05 &&
          f.center.x <= tr.maxX + 0.05 &&
          f.center.y >= tr.minY - 0.08 &&
          f.center.y <= tr.minY + tr.height * 0.7;
        const d = Math.hypot(f.center.x - refX, f.center.y - refY);
        if (!inBody && d > 0.16) continue;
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
      if (bestFace && bestDist <= 0.24 && !isAmbiguous) {
        chosenFace = bestFace;
        this.lockFaceOnly(bestFace, nowMs);
      } else {
        this.status = "lost";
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
    this.lastActiveTrackingMode = "face_only";
    this.status = "tracking";
  }

  private lockOn(
    inst: ObservedSubjectInstance,
    faces: ReadonlyArray<TrackedFaceRegion>,
    nowMs: number,
    pruneEnclosedBystanders = false
  ): void {
    const [dr, dg, db] = dominantRgbFromHistogram(inst.colorHist);
    const primaryFace =
      inst.matchedFaceIndices.length > 0 && faces[inst.matchedFaceIndices[0]]
        ? faces[inst.matchedFaceIndices[0]]
        : null;
    this.tracked = {
      cx: inst.cx,
      cy: inst.cy,
      vx: 0,
      vy: 0,
      minX: inst.bbox.x,
      maxX: inst.bbox.x + inst.bbox.width,
      minY: inst.bbox.y,
      maxY: inst.bbox.y + inst.bbox.height,
      width: inst.bbox.width,
      height: inst.bbox.height,
      areaRatio: inst.areaRatio,
      colorHist: new Float32Array(inst.colorHist),
      dominantR: dr,
      dominantG: dg,
      dominantB: db,
      lastPrimaryFaceCenter: primaryFace ? { ...primaryFace.center } : null,
      lastPrimaryFaceBox: primaryFace ? { ...primaryFace.bbox } : null,
      lastSeenAtMs: nowMs,
      consecutiveHits: 1,
      lostSinceMs: null,
      emptyAbsenceSinceMs: null,
    };
    if (primaryFace) {
      this.trackedFaceOnly = {
        cx: primaryFace.center.x,
        cy: primaryFace.center.y,
        width: primaryFace.bbox.width,
        height: primaryFace.bbox.height,
        lastSeenAtMs: nowMs,
        lostSinceMs: null,
      };
    } else {
      this.trackedFaceOnly = null;
    }
    if (pruneEnclosedBystanders) {
      const cMin = inst.bbox.x;
      const cMax = inst.bbox.x + inst.bbox.width;
      this.recentBystanders = this.recentBystanders.filter((rb) => {
        const enclosed = rb.minX >= cMin - 0.015 && rb.maxX <= cMax + 0.015;
        if (enclosed) {
          this.recordBystanderEvent({
            atMs: nowMs,
            action: "pruned_handoff_enclosed",
            minX: rb.minX,
            maxX: rb.maxX,
            reason: "enclosed_inside_locked_primary",
          });
          return false;
        }
        return true;
      });
    }
    this.lastActiveTrackingMode = "body";
    this.status = "tracking";
  }

  private updateTracked(
    inst: ObservedSubjectInstance,
    faces: ReadonlyArray<TrackedFaceRegion>,
    nowMs: number,
    isOccluded = false
  ): void {
    if (!this.tracked) {
      this.lockOn(inst, faces, nowMs);
      return;
    }
    const tr = this.tracked;
    tr.staleAfterGap = false;
    tr.emptyAbsenceSinceMs = null;
    if (!isOccluded) {
      const rawVx = inst.cx - tr.cx;
      const rawVy = inst.cy - tr.cy;
      tr.vx = Math.max(-0.08, Math.min(0.08, tr.vx * 0.6 + rawVx * 0.4));
      tr.vy = Math.max(-0.08, Math.min(0.08, tr.vy * 0.6 + rawVy * 0.4));
      tr.cx = inst.cx;
      tr.cy = inst.cy;
      tr.width = tr.width * 0.7 + inst.bbox.width * 0.3;
      tr.height = tr.height * 0.7 + inst.bbox.height * 0.3;
      // M932-01 (P1): Anchor horizontal envelope to current `cx` & smoothed `width` so moving back
      // and forth at low FPS never leaves `minX`/`maxX` lagging far behind the user's true body!
      tr.minX = Math.max(0, tr.cx - tr.width * 0.5);
      tr.maxX = Math.min(1, tr.cx + tr.width * 0.5);
      tr.minY = tr.minY * 0.65 + inst.bbox.y * 0.35;
      tr.maxY = tr.maxY * 0.65 + (inst.bbox.y + inst.bbox.height) * 0.35;
      tr.areaRatio = tr.areaRatio * 0.75 + inst.areaRatio * 0.25;
      blendHistogram(tr.colorHist, inst.colorHist, 0.14);
      const [dr, dg, db] = dominantRgbFromHistogram(tr.colorHist);
      tr.dominantR = dr;
      tr.dominantG = dg;
      tr.dominantB = db;
    } else {
      tr.vx *= 0.5;
      tr.vy *= 0.5;
    }
    const primaryFace =
      inst.matchedFaceIndices.length > 0 && faces[inst.matchedFaceIndices[0]]
        ? faces[inst.matchedFaceIndices[0]]
        : null;
    if (primaryFace) {
      tr.lastPrimaryFaceCenter = { ...primaryFace.center };
      tr.lastPrimaryFaceBox = { ...primaryFace.bbox };
      this.trackedFaceOnly = {
        cx: primaryFace.center.x,
        cy: primaryFace.center.y,
        width: primaryFace.bbox.width,
        height: primaryFace.bbox.height,
        lastSeenAtMs: nowMs,
        lostSinceMs: null,
      };
    } else if (!isOccluded) {
      this.trackedFaceOnly = null;
    }
    tr.lastSeenAtMs = nowMs;
    tr.consecutiveHits += 1;
    tr.lostSinceMs = null;
    this.lastActiveTrackingMode = "body";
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
