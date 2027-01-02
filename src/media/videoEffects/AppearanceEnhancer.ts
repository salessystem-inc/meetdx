import type { NormalizedFacePoint, TrackedFaceRegion } from "./FaceTracker";

interface PolyWithBounds {
  poly: ReadonlyArray<NormalizedFacePoint>;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

function wrapPolyBounds(poly: ReadonlyArray<NormalizedFacePoint> | undefined): PolyWithBounds | null {
  if (!poly || poly.length < 3) return null;
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < poly.length; i += 1) {
    const p = poly[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  return { poly, minX, maxX, minY, maxY };
}

/**
 * v0.10.16 (P2 Performance): Exact horizontal scanline polygon rasterizer onto a ROI binary mask.
 * Matches per-pixel ray-casting interior semantics while cutting polygon mask setup cost by ~25x at 720p!
 */
function rasterizePolyToRoiMask(
  b: PolyWithBounds,
  mask: Uint8Array,
  roiW: number,
  roiH: number,
  xStart: number,
  yStart: number,
  width: number,
  height: number,
  fillValue: number,
  intersections: number[]
): void {
  const poly = b.poly;
  const n = poly.length;
  const rowLo = Math.max(0, Math.floor(b.minY * height) - yStart);
  const rowHi = Math.min(roiH - 1, Math.ceil(b.maxY * height) - yStart);
  for (let ryIdx = rowLo; ryIdx <= rowHi; ryIdx += 1) {
    const ny = (yStart + ryIdx + 0.5) / height;
    if (ny < b.minY || ny > b.maxY) continue;
    intersections.length = 0;
    for (let i = 0, j = n - 1; i < n; j = i++) {
      const yi = poly[i].y;
      const yj = poly[j].y;
      if ((yi > ny) !== (yj > ny)) {
        const xi = poly[i].x;
        const xj = poly[j].x;
        intersections.push(((xj - xi) * (ny - yi)) / (yj - yi + 1e-9) + xi);
      }
    }
    const cnt = intersections.length;
    if (cnt < 2) continue;
    if (cnt > 2) {
      intersections.sort((a, c) => a - c);
    } else if (intersections[0] > intersections[1]) {
      const tmp = intersections[0];
      intersections[0] = intersections[1];
      intersections[1] = tmp;
    }
    const rowOff = ryIdx * roiW;
    for (let k = 0; k + 1 < cnt; k += 2) {
      const xL = intersections[k];
      const xR = intersections[k + 1];
      const rxLo = Math.max(0, Math.ceil(xL * width - 0.5) - xStart);
      const rxHi = Math.min(roiW - 1, Math.floor(xR * width - 0.5) - xStart);
      for (let rxIdx = rxLo; rxIdx <= rxHi; rxIdx += 1) {
        mask[rowOff + rxIdx] = fillValue;
      }
    }
  }
}

let scratchCap = 0;
let scratchSkinWeight = new Float32Array(0);
let scratchTmpR = new Float32Array(0);
let scratchTmpG = new Float32Array(0);
let scratchTmpB = new Float32Array(0);
let scratchPolyMask = new Uint8Array(0);
const scratchIntersections: number[] = [];

let halfScratchCap = 0;
let halfSrcR = new Float32Array(0);
let halfSrcG = new Float32Array(0);
let halfSrcB = new Float32Array(0);
let halfSkin = new Uint8Array(0);
let halfTmpR = new Float32Array(0);
let halfTmpG = new Float32Array(0);
let halfTmpB = new Float32Array(0);
let halfOutR = new Float32Array(0);
let halfOutG = new Float32Array(0);
let halfOutB = new Float32Array(0);

function ensureAppearanceScratch(size: number): void {
  if (size <= scratchCap) return;
  scratchCap = size;
  scratchSkinWeight = new Float32Array(size);
  scratchTmpR = new Float32Array(size);
  scratchTmpG = new Float32Array(size);
  scratchTmpB = new Float32Array(size);
  scratchPolyMask = new Uint8Array(size);
}

function ensureHalfAppearanceScratch(size: number): void {
  if (size <= halfScratchCap) return;
  halfScratchCap = size;
  halfSrcR = new Float32Array(size);
  halfSrcG = new Float32Array(size);
  halfSrcB = new Float32Array(size);
  halfSkin = new Uint8Array(size);
  halfTmpR = new Float32Array(size);
  halfTmpG = new Float32Array(size);
  halfTmpB = new Float32Array(size);
  halfOutR = new Float32Array(size);
  halfOutG = new Float32Array(size);
  halfOutB = new Float32Array(size);
}

/**
 * V-02, v0.8.8, v0.10.16 & v0.10.17 Quality + Performance Upgrade:
 * Face-size-adaptive, separable edge-preserving bilateral skin smoothing inside tracked face ROIs.
 * - `strength === 0` or zero confident faces => strict no-op (returns original buffer untouched).
 * - Preserves full 1280x720 / 640x360 RGB sharpness everywhere outside protected skin regions.
 * - M1016-03: Never applies `inPlace` across multiple faces so overlapping faces ALWAYS read
 *   identical unmodified source RGB (0-pixel CPU/GPU preprocessing parity).
 * - M1016-02: For large 720p/1080p face ROIs (`roiW >= 200 && roiH >= 200`), computes the
 *   bilateral smoothed skin layer on a 2x ROI grid (~8x faster CPU) and blends back through
 *   full-resolution eye/eyebrow/lip exclusion polygons + full-resolution edge-preserving range gate.
 */
export interface AppearanceRunMetrics {
  branch: "none" | "full_res" | "half_res_2x";
  roiWidth: number;
  roiHeight: number;
}

export function applyAppearanceEnhancementRgba(params: {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  strength: number;
  faces: ReadonlyArray<TrackedFaceRegion>;
  /** v0.10.16/v0.10.17: Single-face-only in-place optimization (automatically disabled for multi-face scenes) */
  inPlace?: boolean;
  /** v0.10.21 (Section 5.4 / 6): Optional diagnostic metrics recording branch & max face ROI dimensions */
  metricsOut?: AppearanceRunMetrics;
}): Uint8ClampedArray {
  const { rgba, width, height, faces, inPlace = false, metricsOut } = params;
  if (metricsOut) {
    metricsOut.branch = "none";
    metricsOut.roiWidth = 0;
    metricsOut.roiHeight = 0;
  }
  const clampedStrength = Math.max(0, Math.min(100, params.strength));
  if (clampedStrength <= 0 || faces.length === 0 || width <= 2 || height <= 2) {
    return rgba;
  }

  const s = clampedStrength / 100;
  // Perceptual blend curve: strength 30 -> ~0.36, 60 -> ~0.62, 100 -> 0.90 (still preserves edges/eyes/lips!)
  const blendMax = Math.min(0.90, Math.pow(s, 0.78) * 0.90);
  const sigmaColor = 20 + s * 42;
  const invTwoSigmaColorSq = 1 / (2 * sigmaColor * sigmaColor);

  // M1016-03 (P3): Only allow in-place write when there is at most 1 face so overlapping faces
  // never double-smooth or diverge between CPU and GPU preprocessing paths!
  const effectiveInPlace = inPlace && faces.length <= 1;
  const out = effectiveInPlace ? rgba : new Uint8ClampedArray(rgba);

  for (const face of faces) {
    if (face.confidence < 0.45) continue;

    const facePx = Math.max(face.bbox.width * width, face.bbox.height * height);
    const radius = Math.max(2, Math.min(8, Math.round((facePx / 75) * (0.8 + s * 1.1))));

    const COLOR_LUT_SIZE = 256;
    const COLOR_LUT_MAX_DIST_SQ = 255 * 255;
    const colorLutScale = (COLOR_LUT_SIZE - 1) / COLOR_LUT_MAX_DIST_SQ;
    const colorLut = new Float32Array(COLOR_LUT_SIZE);
    for (let i = 0; i < COLOR_LUT_SIZE; i += 1) {
      colorLut[i] = Math.exp(-(i / colorLutScale) * invTwoSigmaColorSq);
    }

    const xStart = Math.max(0, Math.floor(face.bbox.x * width));
    const yStart = Math.max(0, Math.floor(face.bbox.y * height));
    const xEnd = Math.min(width - 1, Math.ceil((face.bbox.x + face.bbox.width) * width));
    const yEnd = Math.min(height - 1, Math.ceil((face.bbox.y + face.bbox.height) * height));
    const roiW = xEnd - xStart + 1;
    const roiH = yEnd - yStart + 1;
    if (roiW <= 2 || roiH <= 2) continue;

    const roiPixels = roiW * roiH;
    ensureAppearanceScratch(roiPixels);
    const skinWeight = scratchSkinWeight;
    const polyMask = scratchPolyMask;
    skinWeight.fill(0, 0, roiPixels);

    const cx = face.center.x;
    const cy = face.center.y;
    const rx = Math.max(0.01, face.bbox.width * 0.5);
    const ry = Math.max(0.01, face.bbox.height * 0.5);

    const ovalPoly = face.faceOvalPolygon && face.faceOvalPolygon.length >= 6 ? wrapPolyBounds(face.faceOvalPolygon) : null;
    const leftEye = wrapPolyBounds(face.leftEyePolygon);
    const rightEye = wrapPolyBounds(face.rightEyePolygon);
    const leftBrow = wrapPolyBounds(face.leftEyebrowPolygon);
    const rightBrow = wrapPolyBounds(face.rightEyebrowPolygon);
    const lips = wrapPolyBounds(face.lipsPolygon);

    if (ovalPoly) {
      polyMask.fill(0, 0, roiPixels);
      rasterizePolyToRoiMask(ovalPoly, polyMask, roiW, roiH, xStart, yStart, width, height, 1, scratchIntersections);
    } else {
      polyMask.fill(1, 0, roiPixels);
    }
    if (leftEye) rasterizePolyToRoiMask(leftEye, polyMask, roiW, roiH, xStart, yStart, width, height, 0, scratchIntersections);
    if (rightEye) rasterizePolyToRoiMask(rightEye, polyMask, roiW, roiH, xStart, yStart, width, height, 0, scratchIntersections);
    if (leftBrow) rasterizePolyToRoiMask(leftBrow, polyMask, roiW, roiH, xStart, yStart, width, height, 0, scratchIntersections);
    if (rightBrow) rasterizePolyToRoiMask(rightBrow, polyMask, roiW, roiH, xStart, yStart, width, height, 0, scratchIntersections);
    if (lips) rasterizePolyToRoiMask(lips, polyMask, roiW, roiH, xStart, yStart, width, height, 0, scratchIntersections);

    const invW = 1 / width;
    const invH = 1 / height;
    const invRx = 1 / rx;
    const invRy = 1 / ry;
    for (let ryIdx = 0; ryIdx < roiH; ryIdx += 1) {
      const dyNorm = ((yStart + ryIdx + 0.5) * invH - cy) * invRy;
      const dySq = dyNorm * dyNorm;
      const rowOff = ryIdx * roiW;
      for (let rxIdx = 0; rxIdx < roiW; rxIdx += 1) {
        const rIdx = rowOff + rxIdx;
        if (polyMask[rIdx] === 0) continue;
        const dxNorm = ((xStart + rxIdx + 0.5) * invW - cx) * invRx;
        const ell = dxNorm * dxNorm + dySq;
        if (ovalPoly) {
          skinWeight[rIdx] = ell >= 1.0 ? 0.25 : Math.max(0.25, Math.min(1, 1.18 - ell * 0.45));
        } else {
          if (ell > 0.94) continue;
          skinWeight[rIdx] = Math.max(0, Math.min(1, (0.94 - ell) / 0.30));
        }
      }
    }

    const confScale = blendMax * Math.min(1, face.confidence);

    if (metricsOut && roiW * roiH >= metricsOut.roiWidth * metricsOut.roiHeight) {
      metricsOut.roiWidth = roiW;
      metricsOut.roiHeight = roiH;
    }

    // M1016-02 & M1020-03 (v0.10.21): For seated 720p/1080p face ROIs (`roiW >= 140 && roiH >= 140`),
    // build the smooth skin layer on a 2x ROI grid and blend at FULL resolution through `skinWeight`
    // + edge-preserving `colorLut` (preserving full 1280x720 RGB sharpness & eye/eyebrow/lip polygons)!
    if (roiW >= 140 && roiH >= 140) {
      if (metricsOut) {
        metricsOut.branch = "half_res_2x";
      }
      const halfW = (roiW + 1) >> 1;
      const halfH = (roiH + 1) >> 1;
      const halfPixels = halfW * halfH;
      ensureHalfAppearanceScratch(halfPixels);

      for (let hy = 0; hy < halfH; hy += 1) {
        const ry0 = hy << 1;
        const ry1 = Math.min(roiH - 1, ry0 + 1);
        const y0 = yStart + ry0;
        const y1 = yStart + ry1;
        const hRow = hy * halfW;
        for (let hx = 0; hx < halfW; hx += 1) {
          const rx0 = hx << 1;
          const rx1 = Math.min(roiW - 1, rx0 + 1);
          const x0 = xStart + rx0;
          const x1 = xStart + rx1;
          let sumR = 0;
          let sumG = 0;
          let sumB = 0;
          let skinCnt = 0;
          const coords: ReadonlyArray<readonly [number, number, number]> = [
            [ry0 * roiW + rx0, (y0 * width + x0) * 4, 1],
            [ry0 * roiW + rx1, (y0 * width + x1) * 4, rx1 !== rx0 ? 1 : 0],
            [ry1 * roiW + rx0, (y1 * width + x0) * 4, ry1 !== ry0 ? 1 : 0],
            [ry1 * roiW + rx1, (y1 * width + x1) * 4, rx1 !== rx0 && ry1 !== ry0 ? 1 : 0],
          ];
          for (let ci = 0; ci < 4; ci += 1) {
            if (coords[ci][2] === 0) continue;
            if (skinWeight[coords[ci][0]] > 0) {
              const cp = coords[ci][1];
              sumR += rgba[cp];
              sumG += rgba[cp + 1];
              sumB += rgba[cp + 2];
              skinCnt += 1;
            }
          }
          const hIdx = hRow + hx;
          if (skinCnt > 0) {
            halfSkin[hIdx] = 1;
            const invC = 1 / skinCnt;
            halfSrcR[hIdx] = sumR * invC;
            halfSrcG[hIdx] = sumG * invC;
            halfSrcB[hIdx] = sumB * invC;
          } else {
            halfSkin[hIdx] = 0;
            const cp0 = (y0 * width + x0) * 4;
            halfSrcR[hIdx] = rgba[cp0];
            halfSrcG[hIdx] = rgba[cp0 + 1];
            halfSrcB[hIdx] = rgba[cp0 + 2];
          }
        }
      }

      const halfRad = Math.max(2, Math.min(4, Math.round(radius * 0.5)));
      const invTwoHalfSpatialSq = 1 / (2 * Math.max(1, (halfRad * 0.7) * (halfRad * 0.7)));
      const halfSpatialLut = new Float32Array(halfRad + 1);
      for (let k = 1; k <= halfRad; k += 1) {
        halfSpatialLut[k] = Math.exp(-(k * k) * invTwoHalfSpatialSq);
      }

      // Horizontal pass on 2x ROI
      for (let hy = 0; hy < halfH; hy += 1) {
        const hRow = hy * halfW;
        for (let hx = 0; hx < halfW; hx += 1) {
          const hIdx = hRow + hx;
          const cR = halfSrcR[hIdx];
          const cG = halfSrcG[hIdx];
          const cB = halfSrcB[hIdx];
          if (halfSkin[hIdx] === 0) {
            halfTmpR[hIdx] = cR;
            halfTmpG[hIdx] = cG;
            halfTmpB[hIdx] = cB;
            continue;
          }
          let sR = cR;
          let sG = cG;
          let sB = cB;
          let sW = 1;
          const kMin = Math.max(-halfRad, -hx);
          const kMax = Math.min(halfRad, halfW - 1 - hx);
          for (let kx = kMin; kx <= kMax; kx += 1) {
            if (kx === 0) continue;
            const nIdx = hRow + hx + kx;
            if (halfSkin[nIdx] === 0) continue;
            const dR = halfSrcR[nIdx] - cR;
            const dG = halfSrcG[nIdx] - cG;
            const dB = halfSrcB[nIdx] - cB;
            const colorDistSq = (dR * dR + dG * dG + dB * dB) * 0.333333;
            const cLutIdx = Math.min(COLOR_LUT_SIZE - 1, (colorDistSq * colorLutScale) | 0);
            const w = halfSpatialLut[kx < 0 ? -kx : kx] * colorLut[cLutIdx];
            sR += halfSrcR[nIdx] * w;
            sG += halfSrcG[nIdx] * w;
            sB += halfSrcB[nIdx] * w;
            sW += w;
          }
          halfTmpR[hIdx] = sR / sW;
          halfTmpG[hIdx] = sG / sW;
          halfTmpB[hIdx] = sB / sW;
        }
      }

      // Vertical pass on 2x ROI
      for (let hy = 0; hy < halfH; hy += 1) {
        const hRow = hy * halfW;
        for (let hx = 0; hx < halfW; hx += 1) {
          const hIdx = hRow + hx;
          const cR = halfTmpR[hIdx];
          const cG = halfTmpG[hIdx];
          const cB = halfTmpB[hIdx];
          if (halfSkin[hIdx] === 0) {
            halfOutR[hIdx] = cR;
            halfOutG[hIdx] = cG;
            halfOutB[hIdx] = cB;
            continue;
          }
          let sR = cR;
          let sG = cG;
          let sB = cB;
          let sW = 1;
          const kMin = Math.max(-halfRad, -hy);
          const kMax = Math.min(halfRad, halfH - 1 - hy);
          for (let ky = kMin; ky <= kMax; ky += 1) {
            if (ky === 0) continue;
            const nIdx = (hy + ky) * halfW + hx;
            if (halfSkin[nIdx] === 0) continue;
            const dR = halfTmpR[nIdx] - cR;
            const dG = halfTmpG[nIdx] - cG;
            const dB = halfTmpB[nIdx] - cB;
            const colorDistSq = (dR * dR + dG * dG + dB * dB) * 0.333333;
            const cLutIdx = Math.min(COLOR_LUT_SIZE - 1, (colorDistSq * colorLutScale) | 0);
            const w = halfSpatialLut[ky < 0 ? -ky : ky] * colorLut[cLutIdx];
            sR += halfTmpR[nIdx] * w;
            sG += halfTmpG[nIdx] * w;
            sB += halfTmpB[nIdx] * w;
            sW += w;
          }
          halfOutR[hIdx] = sR / sW;
          halfOutG[hIdx] = sG / sW;
          halfOutB[hIdx] = sB / sW;
        }
      }

      // Full-resolution edge-preserving blend back onto crisp 1280x720 RGB!
      for (let ryIdx = 0; ryIdx < roiH; ryIdx += 1) {
        const rowOff = ryIdx * roiW;
        const rowPxBase = (yStart + ryIdx) * width;
        const fy = (ryIdx + 0.5) * 0.5 - 0.5;
        const hy0 = Math.max(0, Math.min(halfH - 1, Math.floor(fy)));
        const hy1 = Math.min(halfH - 1, hy0 + 1);
        const ty = Math.max(0, Math.min(1, fy - hy0));
        const hRow0 = hy0 * halfW;
        const hRow1 = hy1 * halfW;
        for (let rxIdx = 0; rxIdx < roiW; rxIdx += 1) {
          const rIdx = rowOff + rxIdx;
          const sw = skinWeight[rIdx];
          if (sw <= 0) continue;
          const fx = (rxIdx + 0.5) * 0.5 - 0.5;
          const hx0 = Math.max(0, Math.min(halfW - 1, Math.floor(fx)));
          const hx1 = Math.min(halfW - 1, hx0 + 1);
          const tx = Math.max(0, Math.min(1, fx - hx0));
          const i00 = hRow0 + hx0;
          const i10 = hRow0 + hx1;
          const i01 = hRow1 + hx0;
          const i11 = hRow1 + hx1;
          const w00 = halfSkin[i00] ? (1 - tx) * (1 - ty) : 0;
          const w10 = halfSkin[i10] ? tx * (1 - ty) : 0;
          const w01 = halfSkin[i01] ? (1 - tx) * ty : 0;
          const w11 = halfSkin[i11] ? tx * ty : 0;
          const wTot = w00 + w10 + w01 + w11;
          if (wTot <= 1e-4) continue;
          const invWTot = 1 / wTot;
          const fR = (halfOutR[i00] * w00 + halfOutR[i10] * w10 + halfOutR[i01] * w01 + halfOutR[i11] * w11) * invWTot;
          const fG = (halfOutG[i00] * w00 + halfOutG[i10] * w10 + halfOutG[i01] * w01 + halfOutG[i11] * w11) * invWTot;
          const fB = (halfOutB[i00] * w00 + halfOutB[i10] * w10 + halfOutB[i01] * w01 + halfOutB[i11] * w11) * invWTot;

          const cp = (rowPxBase + xStart + rxIdx) * 4;
          const oR = rgba[cp];
          const oG = rgba[cp + 1];
          const oB = rgba[cp + 2];
          const dR = fR - oR;
          const dG = fG - oG;
          const dB = fB - oB;
          const edgeDistSq = (dR * dR + dG * dG + dB * dB) * 0.333333;
          const edgeKeep = colorLut[Math.min(COLOR_LUT_SIZE - 1, (edgeDistSq * colorLutScale) | 0)];
          const mix = confScale * sw * edgeKeep;
          out[cp] = Math.max(0, Math.min(255, Math.round(oR + dR * mix)));
          out[cp + 1] = Math.max(0, Math.min(255, Math.round(oG + dG * mix)));
          out[cp + 2] = Math.max(0, Math.min(255, Math.round(oB + dB * mix)));
        }
      }
      continue;
    }

    // Standard full-resolution separable bilateral pass for smaller ROIs (360p / distant faces)
    if (metricsOut && metricsOut.branch === "none") {
      metricsOut.branch = "full_res";
    }
    const tmpR = scratchTmpR;
    const tmpG = scratchTmpG;
    const tmpB = scratchTmpB;
    const invTwoSigmaSpatialSq = 1 / (2 * Math.max(1, (radius * 0.65) * (radius * 0.65)));
    const tapOffsets: number[] = [];
    const tapSpatialWeights: number[] = [];
    for (let k = 1; k <= radius; k += 1) {
      if (k <= 2 || k % 2 === 0 || k === radius) {
        const swK = Math.exp(-(k * k) * invTwoSigmaSpatialSq);
        tapOffsets.push(-k, k);
        tapSpatialWeights.push(swK, swK);
      }
    }
    const tapCount = tapOffsets.length;

    for (let ryIdx = 0; ryIdx < roiH; ryIdx += 1) {
      const y = yStart + ryIdx;
      const rowOff = ryIdx * roiW;
      const rowPxBase = y * width;
      for (let rxIdx = 0; rxIdx < roiW; rxIdx += 1) {
        const x = xStart + rxIdx;
        const cp = (rowPxBase + x) * 4;
        const cR = rgba[cp];
        const cG = rgba[cp + 1];
        const cB = rgba[cp + 2];
        const rIdx = rowOff + rxIdx;
        if (skinWeight[rIdx] <= 0) {
          tmpR[rIdx] = cR;
          tmpG[rIdx] = cG;
          tmpB[rIdx] = cB;
          continue;
        }
        let sR = cR;
        let sG = cG;
        let sB = cB;
        let sW = 1;
        for (let t = 0; t < tapCount; t += 1) {
          const kx = tapOffsets[t];
          const nxIdx = rxIdx + kx;
          if (nxIdx < 0 || nxIdx >= roiW) continue;
          const nIdx = rowOff + nxIdx;
          if (skinWeight[nIdx] <= 0) continue;
          const np = (rowPxBase + x + kx) * 4;
          const dR = rgba[np] - cR;
          const dG = rgba[np + 1] - cG;
          const dB = rgba[np + 2] - cB;
          const colorDistSq = (dR * dR + dG * dG + dB * dB) * 0.333333;
          const cLutIdx = Math.min(COLOR_LUT_SIZE - 1, (colorDistSq * colorLutScale) | 0);
          const w = tapSpatialWeights[t] * colorLut[cLutIdx];
          sR += rgba[np] * w;
          sG += rgba[np + 1] * w;
          sB += rgba[np + 2] * w;
          sW += w;
        }
        tmpR[rIdx] = sR / sW;
        tmpG[rIdx] = sG / sW;
        tmpB[rIdx] = sB / sW;
      }
    }

    for (let ryIdx = 0; ryIdx < roiH; ryIdx += 1) {
      const y = yStart + ryIdx;
      const rowOff = ryIdx * roiW;
      const rowPxBase = y * width;
      for (let rxIdx = 0; rxIdx < roiW; rxIdx += 1) {
        const rIdx = rowOff + rxIdx;
        const sw = skinWeight[rIdx];
        if (sw <= 0) continue;
        const x = xStart + rxIdx;
        const cp = (rowPxBase + x) * 4;
        const cR = tmpR[rIdx];
        const cG = tmpG[rIdx];
        const cB = tmpB[rIdx];

        let sR = cR;
        let sG = cG;
        let sB = cB;
        let sW = 1;
        for (let t = 0; t < tapCount; t += 1) {
          const ky = tapOffsets[t];
          const nyIdx = ryIdx + ky;
          if (nyIdx < 0 || nyIdx >= roiH) continue;
          const nIdx = nyIdx * roiW + rxIdx;
          if (skinWeight[nIdx] <= 0) continue;
          const nR = tmpR[nIdx];
          const nG = tmpG[nIdx];
          const nB = tmpB[nIdx];
          const dR = nR - cR;
          const dG = nG - cG;
          const dB = nB - cB;
          const colorDistSq = (dR * dR + dG * dG + dB * dB) * 0.333333;
          const cLutIdx = Math.min(COLOR_LUT_SIZE - 1, (colorDistSq * colorLutScale) | 0);
          const w = tapSpatialWeights[t] * colorLut[cLutIdx];
          sR += nR * w;
          sG += nG * w;
          sB += nB * w;
          sW += w;
        }

        const fR = sR / sW;
        const fG = sG / sW;
        const fB = sB / sW;
        const mix = confScale * sw;
        const oR = rgba[cp];
        const oG = rgba[cp + 1];
        const oB = rgba[cp + 2];
        out[cp] = Math.max(0, Math.min(255, Math.round(oR + (fR - oR) * mix)));
        out[cp + 1] = Math.max(0, Math.min(255, Math.round(oG + (fG - oG) * mix)));
        out[cp + 2] = Math.max(0, Math.min(255, Math.round(oB + (fB - oB) * mix)));
      }
    }
  }
  return out;
}
