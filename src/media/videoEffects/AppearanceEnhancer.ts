import type { NormalizedFacePoint, TrackedFaceRegion } from "./FaceTracker";

function pointInPolygon(px: number, py: number, poly: ReadonlyArray<NormalizedFacePoint>): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].x;
    const yi = poly[i].y;
    const xj = poly[j].x;
    const yj = poly[j].y;
    const intersect = yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi + 1e-9) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * V-02 & v0.8.8 Quality Upgrade:
 * Face-size-adaptive, separable edge-preserving bilateral skin smoothing inside tracked face ROIs.
 * - `strength === 0` or zero confident faces => strict no-op (returns original buffer untouched).
 * - Adapts filter radius proportionally to face bounding-box pixel size (consistent visible effect
 *   across 360p, 720p, and 1080p cameras without O(R^2) CPU blowup).
 * - Uses a perceptual strength curve so 0 -> 30 -> 60 -> 100 yields clear, monotonic, natural improvement
 *   while strictly protecting eyes, eyebrows, lips, hairline, and strong edges (glasses/contours).
 * - Never reshapes faces, never whitens skin uniformly, and never touches background pixels.
 */
export function applyAppearanceEnhancementRgba(params: {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  strength: number;
  faces: ReadonlyArray<TrackedFaceRegion>;
}): Uint8ClampedArray {
  const { rgba, width, height, faces } = params;
  const clampedStrength = Math.max(0, Math.min(100, params.strength));
  if (clampedStrength <= 0 || faces.length === 0 || width <= 2 || height <= 2) {
    return rgba;
  }

  const s = clampedStrength / 100;
  // Perceptual blend curve: strength 30 -> ~0.36, 60 -> ~0.62, 100 -> 0.90 (still preserves edges/eyes/lips!)
  const blendMax = Math.min(0.90, Math.pow(s, 0.78) * 0.90);
  const sigmaColor = 20 + s * 42;
  const invTwoSigmaColorSq = 1 / (2 * sigmaColor * sigmaColor);

  const out = new Uint8ClampedArray(rgba);

  for (const face of faces) {
    if (face.confidence < 0.45) continue;

    const facePx = Math.max(face.bbox.width * width, face.bbox.height * height);
    // Scale radius to face pixel size so 720p/1080p gets the same visual smoothing scale as 360p!
    const radius = Math.max(2, Math.min(8, Math.round((facePx / 75) * (0.8 + s * 1.1))));
    const invTwoSigmaSpatialSq = 1 / (2 * Math.max(1, (radius * 0.65) * (radius * 0.65)));

    const xStart = Math.max(0, Math.floor(face.bbox.x * width));
    const yStart = Math.max(0, Math.floor(face.bbox.y * height));
    const xEnd = Math.min(width - 1, Math.ceil((face.bbox.x + face.bbox.width) * width));
    const yEnd = Math.min(height - 1, Math.ceil((face.bbox.y + face.bbox.height) * height));
    const roiW = xEnd - xStart + 1;
    const roiH = yEnd - yStart + 1;
    if (roiW <= 2 || roiH <= 2) continue;

    const cx = face.center.x;
    const cy = face.center.y;
    const rx = Math.max(0.01, face.bbox.width * 0.5);
    const ry = Math.max(0.01, face.bbox.height * 0.5);

    // Precompute ROI skin protection weight (0 = outside oval or inside protected eye/brow/lip)
    const skinWeight = new Float32Array(roiW * roiH);
    for (let ryIdx = 0; ryIdx < roiH; ryIdx += 1) {
      const y = yStart + ryIdx;
      const ny = (y + 0.5) / height;
      const dyNorm = (ny - cy) / ry;
      for (let rxIdx = 0; rxIdx < roiW; rxIdx += 1) {
        const x = xStart + rxIdx;
        const nx = (x + 0.5) / width;
        const dxNorm = (nx - cx) / rx;

        let w = 0;
        if (face.faceOvalPolygon && face.faceOvalPolygon.length >= 6) {
          if (!pointInPolygon(nx, ny, face.faceOvalPolygon)) continue;
          const ell = dxNorm * dxNorm + dyNorm * dyNorm;
          w = ell >= 1.0 ? 0.25 : Math.max(0.25, Math.min(1, 1.18 - ell * 0.45));
        } else {
          const ell = dxNorm * dxNorm + dyNorm * dyNorm;
          if (ell > 0.94) continue;
          w = Math.max(0, Math.min(1, (0.94 - ell) / 0.30));
        }

        // Strictly protect eyes, eyebrows, and lips!
        if (face.leftEyePolygon && pointInPolygon(nx, ny, face.leftEyePolygon)) continue;
        if (face.rightEyePolygon && pointInPolygon(nx, ny, face.rightEyePolygon)) continue;
        if (face.leftEyebrowPolygon && pointInPolygon(nx, ny, face.leftEyebrowPolygon)) continue;
        if (face.rightEyebrowPolygon && pointInPolygon(nx, ny, face.rightEyebrowPolygon)) continue;
        if (face.lipsPolygon && pointInPolygon(nx, ny, face.lipsPolygon)) continue;

        skinWeight[ryIdx * roiW + rxIdx] = w;
      }
    }

    // Fast separable edge-preserving bilateral pass 1 (Horizontal) inside ROI: O(roiW * roiH * R)
    const tmpR = new Float32Array(roiW * roiH);
    const tmpG = new Float32Array(roiW * roiH);
    const tmpB = new Float32Array(roiW * roiH);
    for (let ryIdx = 0; ryIdx < roiH; ryIdx += 1) {
      const y = yStart + ryIdx;
      const rowOff = ryIdx * roiW;
      for (let rxIdx = 0; rxIdx < roiW; rxIdx += 1) {
        const x = xStart + rxIdx;
        const cp = (y * width + x) * 4;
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
        const kxMin = Math.max(-radius, -rxIdx);
        const kxMax = Math.min(radius, roiW - 1 - rxIdx);
        for (let kx = kxMin; kx <= kxMax; kx += 1) {
          if (kx === 0) continue;
          const nIdx = rowOff + rxIdx + kx;
          if (skinWeight[nIdx] <= 0) continue; // Never bleed protected eye/brow/lip/bg colors into skin!
          const np = (y * width + (x + kx)) * 4;
          const dR = rgba[np] - cR;
          const dG = rgba[np + 1] - cG;
          const dB = rgba[np + 2] - cB;
          const colorDistSq = (dR * dR + dG * dG + dB * dB) * 0.333333;
          const w = Math.exp(-(kx * kx) * invTwoSigmaSpatialSq - colorDistSq * invTwoSigmaColorSq);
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

    // Separable edge-preserving bilateral pass 2 (Vertical) + blend into output
    for (let ryIdx = 0; ryIdx < roiH; ryIdx += 1) {
      const y = yStart + ryIdx;
      const rowOff = ryIdx * roiW;
      for (let rxIdx = 0; rxIdx < roiW; rxIdx += 1) {
        const rIdx = rowOff + rxIdx;
        const sw = skinWeight[rIdx];
        if (sw <= 0) continue;
        const x = xStart + rxIdx;
        const cp = (y * width + x) * 4;
        const cR = tmpR[rIdx];
        const cG = tmpG[rIdx];
        const cB = tmpB[rIdx];

        let sR = cR;
        let sG = cG;
        let sB = cB;
        let sW = 1;
        const kyMin = Math.max(-radius, -ryIdx);
        const kyMax = Math.min(radius, roiH - 1 - ryIdx);
        for (let ky = kyMin; ky <= kyMax; ky += 1) {
          if (ky === 0) continue;
          const nIdx = (ryIdx + ky) * roiW + rxIdx;
          if (skinWeight[nIdx] <= 0) continue;
          const nR = tmpR[nIdx];
          const nG = tmpG[nIdx];
          const nB = tmpB[nIdx];
          const dR = nR - cR;
          const dG = nG - cG;
          const dB = nB - cB;
          const colorDistSq = (dR * dR + dG * dG + dB * dB) * 0.333333;
          const w = Math.exp(-(ky * ky) * invTwoSigmaSpatialSq - colorDistSq * invTwoSigmaColorSq);
          sR += nR * w;
          sG += nG * w;
          sB += nB * w;
          sW += w;
        }

        const fR = sR / sW;
        const fG = sG / sW;
        const fB = sB / sW;
        const mix = blendMax * sw * Math.min(1, face.confidence);
        out[cp] = Math.max(0, Math.min(255, Math.round(rgba[cp] + (fR - rgba[cp]) * mix)));
        out[cp + 1] = Math.max(0, Math.min(255, Math.round(rgba[cp + 1] + (fG - rgba[cp + 1]) * mix)));
        out[cp + 2] = Math.max(0, Math.min(255, Math.round(rgba[cp + 2] + (fB - rgba[cp + 2]) * mix)));
      }
    }
  }
  return out;
}
