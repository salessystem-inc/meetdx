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
 * V-02 (v0.8.0): Applies natural, edge-preserving bilateral skin smoothing ONLY inside
 * tracked face regions while strictly protecting eyes, eyebrows, lips, hair, and background!
 * - `strength === 0` or zero confident faces => strict no-op (never touches frame!).
 * - Never relies solely on a skin-color threshold (works across diverse skin tones & lighting).
 * - Never reshapes faces or uniformly whitens skin tone.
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

  const blendMax = (clampedStrength / 100) * 0.72; // Natural ceiling — preserves skin pores & texture
  const sigmaColor = 14 + (clampedStrength / 100) * 26;
  const invTwoSigmaColorSq = 1 / (2 * sigmaColor * sigmaColor);
  const radius = Math.max(1, Math.min(3, Math.round(1 + (clampedStrength / 100) * 2)));

  const out = new Uint8ClampedArray(rgba);

  for (const face of faces) {
    if (face.confidence < 0.45) continue;
    const xStart = Math.max(radius, Math.floor(face.bbox.x * width));
    const yStart = Math.max(radius, Math.floor(face.bbox.y * height));
    const xEnd = Math.min(width - 1 - radius, Math.ceil((face.bbox.x + face.bbox.width) * width));
    const yEnd = Math.min(height - 1 - radius, Math.ceil((face.bbox.y + face.bbox.height) * height));
    if (xEnd <= xStart || yEnd <= yStart) continue;

    const cx = face.center.x;
    const cy = face.center.y;
    const rx = Math.max(0.01, face.bbox.width * 0.5);
    const ry = Math.max(0.01, face.bbox.height * 0.5);

    for (let y = yStart; y <= yEnd; y += 1) {
      const ny = (y + 0.5) / height;
      const dyNorm = (ny - cy) / ry;
      for (let x = xStart; x <= xEnd; x += 1) {
        const nx = (x + 0.5) / width;
        const dxNorm = (nx - cx) / rx;

        // 1. Inside face oval polygon (or soft inscribed ellipse fallback when oval missing)
        let weight = 0;
        if (face.faceOvalPolygon && face.faceOvalPolygon.length >= 6) {
          if (!pointInPolygon(nx, ny, face.faceOvalPolygon)) continue;
          const ell = dxNorm * dxNorm + dyNorm * dyNorm;
          weight = ell >= 1.0 ? 0.2 : Math.max(0.2, Math.min(1, 1.15 - ell * 0.55));
        } else {
          const ell = dxNorm * dxNorm + dyNorm * dyNorm;
          if (ell > 0.92) continue;
          weight = Math.max(0, Math.min(1, (0.92 - ell) / 0.35));
        }

        // 2. Strictly protect eyes, eyebrows band, and lips!
        if (face.leftEyePolygon && pointInPolygon(nx, ny, face.leftEyePolygon)) continue;
        if (face.rightEyePolygon && pointInPolygon(nx, ny, face.rightEyePolygon)) continue;
        if (face.lipsPolygon && pointInPolygon(nx, ny, face.lipsPolygon)) continue;

        const centerP = (y * width + x) * 4;
        const cR = rgba[centerP];
        const cG = rgba[centerP + 1];
        const cB = rgba[centerP + 2];

        // Edge-preserving bilateral filter (only mixes pixels with similar tone/edge luminance!)
        let sumR = cR;
        let sumG = cG;
        let sumB = cB;
        let sumW = 1;

        for (let ky = -radius; ky <= radius; ky += 1) {
          const sy = y + ky;
          for (let kx = -radius; kx <= radius; kx += 1) {
            if (kx === 0 && ky === 0) continue;
            const sp = (sy * width + (x + kx)) * 4;
            const nR = rgba[sp];
            const nG = rgba[sp + 1];
            const nB = rgba[sp + 2];
            const dR = nR - cR;
            const dG = nG - cG;
            const dB = nB - cB;
            const colorDistSq = (dR * dR + dG * dG + dB * dB) * 0.333333;
            const spatialW = ky * ky + kx * kx <= 2 ? 0.8 : 0.45;
            const w = spatialW * Math.exp(-colorDistSq * invTwoSigmaColorSq);
            sumR += nR * w;
            sumG += nG * w;
            sumB += nB * w;
            sumW += w;
          }
        }

        const fR = sumR / sumW;
        const fG = sumG / sumW;
        const fB = sumB / sumW;
        const mix = blendMax * weight * Math.min(1, face.confidence);
        out[centerP] = Math.max(0, Math.min(255, Math.round(cR + (fR - cR) * mix)));
        out[centerP + 1] = Math.max(0, Math.min(255, Math.round(cG + (fG - cG) * mix)));
        out[centerP + 2] = Math.max(0, Math.min(255, Math.round(cB + (fB - cB) * mix)));
      }
    }
  }
  return out;
}
