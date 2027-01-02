import { applyAppearanceEnhancementRgba, type AppearanceRunMetrics } from "./AppearanceEnhancer";
import { cropMaskFloatBilinear, cropRgbaBilinear, isFullFrameCrop } from "./AutoFramer";
import { applyMaskWeightedBoxBlur, applySeparableBoxBlur, blurRadiusForIntensity } from "./BackgroundBlur";
import { computeChromaKeyMask } from "./ChromaKey";
import type { TrackedFaceRegion } from "./FaceTracker";
import type { LowLightEnhancer } from "./LowLightEnhancer";
import {
  FULL_FRAME_CROP,
  needsAppearanceEnhancement,
  needsBackgroundPrivacy,
  needsLowLightEnhancement,
  type CropRectNormalized,
  type VideoEffectPostProcessor,
  type VideoEffectsSettings,
} from "./types";

export function upsampleMaskBilinear(
  srcMask: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) return srcMask;
  const out = new Uint8ClampedArray(dstW * dstH);
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y += 1) {
    const fy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, fy - y0));
    const row0 = y0 * srcW;
    const row1 = y1 * srcW;
    for (let x = 0; x < dstW; x += 1) {
      const fx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, fx - x0));
      const top = srcMask[row0 + x0] + (srcMask[row0 + x1] - srcMask[row0 + x0]) * wx;
      const bot = srcMask[row1 + x0] + (srcMask[row1 + x1] - srcMask[row1 + x0]) * wx;
      out[y * dstW + x] = Math.round(top + (bot - top) * wy);
    }
  }
  return out;
}

/**
 * V-01 (v0.8.0): True box/area-average downsampling (replaces nearest-neighbor aliasing that destroys fine hair).
 * Falls back to bilinear interpolation when upsampling.
 */
export function downsampleRgbaAreaAverage(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8ClampedArray(dstW * dstH * 4);

  // Upsampling branch (bilinear)
  if (dstW >= srcW || dstH >= srcH) {
    const scaleX = srcW / dstW;
    const scaleY = srcH / dstH;
    for (let y = 0; y < dstH; y += 1) {
      const fy = (y + 0.5) * scaleY - 0.5;
      const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
      const y1 = Math.min(srcH - 1, y0 + 1);
      const wy = Math.max(0, Math.min(1, fy - y0));
      const r0 = y0 * srcW;
      const r1 = y1 * srcW;
      for (let x = 0; x < dstW; x += 1) {
        const fx = (x + 0.5) * scaleX - 0.5;
        const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
        const x1 = Math.min(srcW - 1, x0 + 1);
        const wx = Math.max(0, Math.min(1, fx - x0));
        const p00 = (r0 + x0) * 4;
        const p10 = (r0 + x1) * 4;
        const p01 = (r1 + x0) * 4;
        const p11 = (r1 + x1) * 4;
        const dp = (y * dstW + x) * 4;
        for (let c = 0; c < 3; c += 1) {
          const top = src[p00 + c] + (src[p10 + c] - src[p00 + c]) * wx;
          const bot = src[p01 + c] + (src[p11 + c] - src[p01 + c]) * wx;
          out[dp + c] = Math.round(top + (bot - top) * wy);
        }
        out[dp + 3] = 255;
      }
    }
    return out;
  }

  // True area-average downsampling
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;
  for (let y = 0; y < dstH; y += 1) {
    const sy0 = Math.floor(y * scaleY);
    const sy1 = Math.min(srcH, Math.max(sy0 + 1, Math.ceil((y + 1) * scaleY)));
    for (let x = 0; x < dstW; x += 1) {
      const sx0 = Math.floor(x * scaleX);
      const sx1 = Math.min(srcW, Math.max(sx0 + 1, Math.ceil((x + 1) * scaleX)));
      let sR = 0;
      let sG = 0;
      let sB = 0;
      let count = 0;
      for (let sy = sy0; sy < sy1; sy += 1) {
        const row = sy * srcW;
        for (let sx = sx0; sx < sx1; sx += 1) {
          const sp = (row + sx) * 4;
          sR += src[sp];
          sG += src[sp + 1];
          sB += src[sp + 2];
          count += 1;
        }
      }
      const dp = (y * dstW + x) * 4;
      const inv = count > 0 ? 1 / count : 1;
      out[dp] = Math.round(sR * inv);
      out[dp + 1] = Math.round(sG * inv);
      out[dp + 2] = Math.round(sB * inv);
      out[dp + 3] = 255;
    }
  }
  return out;
}

export function downsampleRgba(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8ClampedArray {
  return downsampleRgbaAreaAverage(src, srcW, srcH, dstW, dstH);
}

/**
 * V-01 (v0.8.0): Edge-band Joint Bilateral Mask Refinement in float precision!
 * Uses the original un-modified RGB frame as a guide ONLY within uncertain boundary bands
 * (`0.03 < alpha < 0.97` or local spatial gradient present) so solid foreground/background
 * interiors stay untouched while hair, ears, jaw, shoulders, and glasses align crisply to true image edges!
 */
export function refineMaskJointBilateralFloat(params: {
  srcMask: Uint8ClampedArray;
  srcW: number;
  srcH: number;
  guideRgba: Uint8ClampedArray;
  dstW: number;
  dstH: number;
  radius?: number;
  sigmaColor?: number;
  /** v0.10.0 (Pillar 2): Optional mask-resolution bystander exclusion map (`>0` = excluded non-primary person). Never interpolates alpha across excluded boundaries! */
  hardExclusionMask?: Uint8ClampedArray | null;
}): Float32Array {
  const { srcMask, srcW, srcH, guideRgba, dstW, dstH, hardExclusionMask } = params;
  const radius = Math.max(1, Math.min(3, params.radius ?? 2));
  const sigmaColor = params.sigmaColor ?? 16;
  const invTwoSigmaColorSq = 1 / (2 * sigmaColor * sigmaColor);

  // v0.10.0 (Pillar 2): Precompute spatial & color Gaussian LUTs (~4-5x faster CPU edge refinement!)
  const diam = radius * 2 + 1;
  const spatialLut = new Float32Array(diam * diam);
  const invTwoSpatialSq = 1 / (2 * radius * radius);
  for (let ky = -radius; ky <= radius; ky += 1) {
    for (let kx = -radius; kx <= radius; kx += 1) {
      spatialLut[(ky + radius) * diam + (kx + radius)] = Math.exp(
        -(kx * kx + ky * ky) * invTwoSpatialSq
      );
    }
  }
  const COLOR_LUT_SIZE = 256;
  const COLOR_LUT_MAX_DIST_SQ = 255 * 255;
  const colorLutScale = (COLOR_LUT_SIZE - 1) / COLOR_LUT_MAX_DIST_SQ;
  const colorLut = new Float32Array(COLOR_LUT_SIZE);
  for (let i = 0; i < COLOR_LUT_SIZE; i += 1) {
    colorLut[i] = Math.exp(-(i / colorLutScale) * invTwoSigmaColorSq);
  }

  const count = dstW * dstH;
  const coarse = new Float32Array(count);
  const hasExcl = Boolean(hardExclusionMask && hardExclusionMask.length === srcW * srcH);
  const exclDst = hasExcl ? new Uint8Array(count) : null;
  const scaleX = srcW / dstW;
  const scaleY = srcH / dstH;

  // Step 1: Bilinear float upsample (strictly respecting hard bystander exclusion boundaries)
  for (let y = 0; y < dstH; y += 1) {
    const fy = (y + 0.5) * scaleY - 0.5;
    const y0 = Math.max(0, Math.min(srcH - 1, Math.floor(fy)));
    const y1 = Math.min(srcH - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, fy - y0));
    const r0 = y0 * srcW;
    const r1 = y1 * srcW;
    const nyNearest = Math.max(0, Math.min(srcH - 1, Math.floor((y + 0.5) * scaleY)));
    const dstRow = y * dstW;
    for (let x = 0; x < dstW; x += 1) {
      const idx = dstRow + x;
      if (exclDst && hardExclusionMask) {
        const nxNearest = Math.max(0, Math.min(srcW - 1, Math.floor((x + 0.5) * scaleX)));
        if (hardExclusionMask[nyNearest * srcW + nxNearest] > 0) {
          exclDst[idx] = 1;
          coarse[idx] = 0;
          continue;
        }
      }
      const fx = (x + 0.5) * scaleX - 0.5;
      const x0 = Math.max(0, Math.min(srcW - 1, Math.floor(fx)));
      const x1 = Math.min(srcW - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, fx - x0));
      const top = srcMask[r0 + x0] + (srcMask[r0 + x1] - srcMask[r0 + x0]) * wx;
      const bot = srcMask[r1 + x0] + (srcMask[r1 + x1] - srcMask[r1 + x0]) * wx;
      coarse[idx] = (top + (bot - top) * wy) / 255;
    }
  }

  // Step 2: LUT-accelerated joint bilateral snap ONLY along uncertain hair/hand/shoulder edge pixels
  const refined = new Float32Array(coarse);
  for (let y = radius; y < dstH - radius; y += 1) {
    const rowOff = y * dstW;
    for (let x = radius; x < dstW - radius; x += 1) {
      const idx = rowOff + x;
      if (exclDst && exclDst[idx] > 0) {
        refined[idx] = 0;
        continue;
      }
      const cA = coarse[idx];
      // Fast interior/exterior skip (preserves solid foreground/background, saves CPU!)
      if (cA <= 0.02 || cA >= 0.98) {
        const edgeCheck =
          Math.abs(coarse[idx - 1] - cA) +
          Math.abs(coarse[idx + 1] - cA) +
          Math.abs(coarse[idx - dstW] - cA) +
          Math.abs(coarse[idx + dstW] - cA);
        if (edgeCheck < 0.05) continue;
      }

      const cp = idx * 4;
      const cR = guideRgba[cp];
      const cG = guideRgba[cp + 1];
      const cB = guideRgba[cp + 2];
      let sumA = 0;
      let sumW = 0;

      for (let ky = -radius; ky <= radius; ky += 1) {
        const row = (y + ky) * dstW;
        const sRow = (ky + radius) * diam;
        for (let kx = -radius; kx <= radius; kx += 1) {
          const nIdx = row + (x + kx);
          if (exclDst && exclDst[nIdx] > 0) continue;
          const np = nIdx * 4;
          const dR = guideRgba[np] - cR;
          const dG = guideRgba[np + 1] - cG;
          const dB = guideRgba[np + 2] - cB;
          const distSq = (dR * dR + dG * dG + dB * dB) * 0.333333;
          const cIdx = Math.min(COLOR_LUT_SIZE - 1, (distSq * colorLutScale) | 0);
          const w = spatialLut[sRow + (kx + radius)] * colorLut[cIdx];
          sumA += coarse[nIdx] * w;
          sumW += w;
        }
      }
      refined[idx] = sumW > 1e-6 ? Math.max(0, Math.min(1, sumA / sumW)) : cA;
    }
  }
  return refined;
}

/**
 * V-01 & V83-01 (v0.8.4): Original-background color decontamination on semi-transparent boundary bands.
 * Estimates the ORIGINAL camera background color `B_old` from nearby low-alpha (`<= 0.12`) camera pixels
 * (and guards low-alpha extrapolation with nearby solid foreground pixels `>= 0.88`).
 * NEVER uses the replacement virtual background color `B_new` as `B_old`!
 */
export function decontaminateEdgeForegroundRgba(
  fgRgba: Uint8ClampedArray,
  originalCameraRgba: Uint8ClampedArray,
  alphaFloat: Float32Array,
  width: number,
  height: number,
  strength = 0.85
): void {
  if (strength <= 0 || width <= 0 || height <= 0) return;
  const clampedStrength = Math.max(0, Math.min(1, strength));
  const radius = 4;

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    for (let x = 0; x < width; x += 1) {
      const i = rowOff + x;
      const a = alphaFloat[i];
      if (a <= 0.05 || a >= 0.95) continue;

      let bgR = 0;
      let bgG = 0;
      let bgB = 0;
      let bgW = 0;
      let fgR = 0;
      let fgG = 0;
      let fgB = 0;
      let fgW = 0;

      const yMin = Math.max(0, y - radius);
      const yMax = Math.min(height - 1, y + radius);
      const xMin = Math.max(0, x - radius);
      const xMax = Math.min(width - 1, x + radius);

      for (let ny = yMin; ny <= yMax; ny += 1) {
        const dy = ny - y;
        const nRow = ny * width;
        for (let nx = xMin; nx <= xMax; nx += 1) {
          const dx = nx - x;
          const nIdx = nRow + nx;
          const na = alphaFloat[nIdx];
          if (na <= 0.12) {
            const w = (1 - na) / (1 + (dx * dx + dy * dy) * 0.25);
            const np = nIdx * 4;
            bgR += originalCameraRgba[np] * w;
            bgG += originalCameraRgba[np + 1] * w;
            bgB += originalCameraRgba[np + 2] * w;
            bgW += w;
          } else if (na >= 0.88) {
            const w = na / (1 + (dx * dx + dy * dy) * 0.25);
            const np = nIdx * 4;
            fgR += originalCameraRgba[np] * w;
            fgG += originalCameraRgba[np + 1] * w;
            fgB += originalCameraRgba[np + 2] * w;
            fgW += w;
          }
        }
      }

      if (bgW < 0.15) continue;

      const bOldR = bgR / bgW;
      const bOldG = bgG / bgW;
      const bOldB = bgB / bgW;
      const hasNearFg = fgW >= 0.15;
      const fNearR = hasNearFg ? fgR / fgW : 0;
      const fNearG = hasNearFg ? fgG / fgW : 0;
      const fNearB = hasNearFg ? fgB / fgW : 0;

      const p = i * 4;
      const invA = 1 / Math.max(0.22, a);
      const oneMinusA = 1 - a;
      const edgeW = Math.sin(Math.PI * a) * clampedStrength;

      let estR = Math.max(0, Math.min(255, (fgRgba[p] - bOldR * oneMinusA) * invA));
      let estG = Math.max(0, Math.min(255, (fgRgba[p + 1] - bOldG * oneMinusA) * invA));
      let estB = Math.max(0, Math.min(255, (fgRgba[p + 2] - bOldB * oneMinusA) * invA));

      if (hasNearFg && a < 0.35) {
        const pull = ((0.35 - a) / 0.35) * 0.5;
        estR = estR * (1 - pull) + fNearR * pull;
        estG = estG * (1 - pull) + fNearG * pull;
        estB = estB * (1 - pull) + fNearB * pull;
      }

      fgRgba[p] = Math.round(fgRgba[p] + (estR - fgRgba[p]) * edgeW);
      fgRgba[p + 1] = Math.round(fgRgba[p + 1] + (estG - fgRgba[p + 1]) * edgeW);
      fgRgba[p + 2] = Math.round(fgRgba[p + 2] + (estB - fgRgba[p + 2]) * edgeW);
    }
  }
}

export function compositeVideoFrameRgba(params: {
  foregroundRgba: Uint8ClampedArray;
  width: number;
  height: number;
  settings: VideoEffectsSettings;
  aiMask?: Uint8ClampedArray | null;
  aiMaskWidth?: number;
  aiMaskHeight?: number;
  primarySubjectMask?: Uint8ClampedArray | null;
  primarySubjectMaskWidth?: number;
  primarySubjectMaskHeight?: number;
  /** v0.10.0 (Pillar 2): Optional bystander exclusion mask (`>0` = excluded non-primary person) */
  hardExclusionMask?: Uint8ClampedArray | null;
  backgroundRgba?: Uint8ClampedArray | null;
  faces?: ReadonlyArray<TrackedFaceRegion>;
  lowLightEnhancer?: LowLightEnhancer | null;
  crop?: CropRectNormalized | null;
  edgeRefineRadius?: number;
  /** M106-02: Independent background blur internal scale (0.25..0.5) so auto tiers scale blur cost without shrinking foreground RGB */
  blurScale?: number;
  applyAppearanceThisFrame?: boolean;
  postProcessors?: ReadonlyArray<VideoEffectPostProcessor>;
  metricsOut?: {
    chromaKeyMatchedRatio?: number;
    edgeRefineMs?: number;
    appearanceMs?: number;
    lowLightMs?: number;
    cropMs?: number;
    appearanceExecuted?: boolean;
    appearanceBranch?: AppearanceRunMetrics["branch"];
    appearanceRoi?: { width: number; height: number } | null;
  };
}): Uint8ClampedArray {
  const { foregroundRgba, width, height, settings } = params;
  const pixelCount = width * height;
  const hasBgPrivacy = needsBackgroundPrivacy(settings);
  const fgWorking = new Uint8ClampedArray(foregroundRgba);

  // 1. Obtain high-precision alpha mask from RAW un-color-corrected image!
  let maskFloat: Float32Array | null = null;
  let maskUint8ForAux: Uint8ClampedArray | null = null;

  const tEdge0 = performance.now();
  if (hasBgPrivacy) {
    if (settings.detectionMode === "chroma_key") {
      const chromaMask = computeChromaKeyMask(foregroundRgba, width, height, settings.chromaKey, undefined, fgWorking);
      maskFloat = new Float32Array(pixelCount);
      let keyMatchedSum = 0;
      for (let i = 0; i < pixelCount; i += 1) {
        const fgAlpha = chromaMask[i] / 255;
        maskFloat[i] = fgAlpha;
        keyMatchedSum += 1 - fgAlpha;
      }
      if (params.metricsOut) {
        params.metricsOut.chromaKeyMatchedRatio = pixelCount > 0 ? keyMatchedSum / pixelCount : 0;
      }
      if (!settings.recognizeOtherPeople) {
        const subjSrc = params.primarySubjectMask ?? params.aiMask;
        const subjW = params.primarySubjectMaskWidth ?? params.aiMaskWidth;
        const subjH = params.primarySubjectMaskHeight ?? params.aiMaskHeight;
        if (subjSrc && subjW && subjH) {
          const primaryFloat = refineMaskJointBilateralFloat({
            srcMask: subjSrc,
            srcW: subjW,
            srcH: subjH,
            guideRgba: foregroundRgba,
            dstW: width,
            dstH: height,
            radius: params.edgeRefineRadius ?? 2,
            hardExclusionMask: params.hardExclusionMask,
          });
          maskUint8ForAux = new Uint8ClampedArray(pixelCount);
          for (let i = 0; i < pixelCount; i += 1) {
            const combined = maskFloat[i] * primaryFloat[i];
            maskFloat[i] = combined;
            maskUint8ForAux[i] = Math.round(combined * 255);
          }
        } else {
          maskUint8ForAux = chromaMask;
        }
      } else {
        maskUint8ForAux = chromaMask;
      }
    } else {
      if (!params.aiMask || !params.aiMaskWidth || !params.aiMaskHeight) {
        throw new Error("AI segmentation mask is unavailable (fail-closed).");
      }
      maskFloat = refineMaskJointBilateralFloat({
        srcMask: params.aiMask,
        srcW: params.aiMaskWidth,
        srcH: params.aiMaskHeight,
        guideRgba: foregroundRgba,
        dstW: width,
        dstH: height,
        radius: params.edgeRefineRadius ?? 2,
        hardExclusionMask: params.hardExclusionMask,
      });
      maskUint8ForAux = new Uint8ClampedArray(pixelCount);
      for (let i = 0; i < pixelCount; i += 1) maskUint8ForAux[i] = Math.round(maskFloat[i] * 255);
    }
  }

  if (params.metricsOut) {
    params.metricsOut.edgeRefineMs = Math.round((performance.now() - tEdge0) * 10) / 10;
  }

  // 2. V-02: Apply natural landmark-protected appearance smoothing ONLY to foreground face skin
  let fgEnhanced: Uint8ClampedArray = fgWorking;
  const tApp0 = performance.now();
  const appRunMetrics: AppearanceRunMetrics = { branch: "none", roiWidth: 0, roiHeight: 0 };
  const runAppearance = Boolean(
    needsAppearanceEnhancement(settings) &&
      params.applyAppearanceThisFrame !== false &&
      params.faces &&
      params.faces.length > 0
  );
  if (runAppearance && params.faces) {
    fgEnhanced = applyAppearanceEnhancementRgba({
      rgba: fgEnhanced,
      width,
      height,
      strength: settings.appearance.strength,
      faces: params.faces,
      metricsOut: appRunMetrics,
    });
  }
  if (params.metricsOut) {
    params.metricsOut.appearanceExecuted = runAppearance;
    params.metricsOut.appearanceMs = Math.round((performance.now() - tApp0) * 10) / 10;
    params.metricsOut.appearanceBranch = appRunMetrics.branch;
    params.metricsOut.appearanceRoi =
      appRunMetrics.roiWidth > 0 && appRunMetrics.roiHeight > 0
        ? { width: appRunMetrics.roiWidth, height: appRunMetrics.roiHeight }
        : null;
  }

  // 3. V-03: Apply temporally stabilized low-light enhancement to foreground only (never virtual bg!)
  const tLow0 = performance.now();
  if (needsLowLightEnhancement(settings) && params.lowLightEnhancer) {
    fgEnhanced = params.lowLightEnhancer.enhanceFrameRgba({
      rgba: fgEnhanced,
      width,
      height,
      settings: settings.lowLight,
      foregroundMask: maskUint8ForAux,
    });
  }
  if (params.metricsOut) {
    params.metricsOut.lowLightMs = Math.round((performance.now() - tLow0) * 10) / 10;
  }

  // 4. V-04: Apply EXACT SAME uniform crop/zoom transform to foreground, raw blur source, and masks!
  const tCrop0 = performance.now();
  const crop = params.crop ?? FULL_FRAME_CROP;
  const doCrop = !isFullFrameCrop(crop);
  const finalFg = doCrop ? cropRgbaBilinear(fgEnhanced, width, height, crop) : fgEnhanced;
  const finalBlurSrc = doCrop ? cropRgbaBilinear(foregroundRgba, width, height, crop) : foregroundRgba;
  const finalMaskFloat = maskFloat ? (doCrop ? cropMaskFloatBilinear(maskFloat, width, height, crop) : maskFloat) : null;
  if (params.metricsOut) {
    params.metricsOut.cropMs = Math.round((performance.now() - tCrop0) * 10) / 10;
  }

  // No background effect (appearance / lowLight / autoFraming only)
  if (!hasBgPrivacy || !finalMaskFloat) {
    const out = new Uint8ClampedArray(finalFg);
    if (params.postProcessors && params.postProcessors.length > 0) {
      for (const proc of params.postProcessors) {
        proc.processFrame(out, width, height, null);
      }
    }
    return out;
  }

  // 5. Build background (mask-weighted normalized blur prevents halo; virtual bg stays un-cropped/un-brightened!)
  let bgRgba: Uint8ClampedArray;
  if (settings.effect === "blur") {
    const bScale = Math.max(0.25, Math.min(0.5, params.blurScale ?? 0.5));
    const bw = Math.max(16, Math.floor(width * bScale));
    const bh = Math.max(16, Math.floor(height * bScale));
    const radius = blurRadiusForIntensity(settings.blurIntensity, bw);
    if (radius <= 0) {
      // M106-06: Intensity 0 -> keep exact crisp unblurred background (matching GPU u_mode=2!)
      bgRgba = finalBlurSrc;
    } else {
      const down = downsampleRgbaAreaAverage(finalBlurSrc, width, height, bw, bh);
      const smallMask = new Float32Array(bw * bh);
      const sx = width / bw;
      const sy = height / bh;
      for (let y = 0; y < bh; y += 1) {
        const py = Math.min(height - 1, Math.floor((y + 0.5) * sy));
        for (let x = 0; x < bw; x += 1) {
          const px = Math.min(width - 1, Math.floor((x + 0.5) * sx));
          smallMask[y * bw + x] = finalMaskFloat[py * width + px];
        }
      }
      const blurredSmall =
        settings.detectionMode === "ai"
          ? applyMaskWeightedBoxBlur(down, smallMask, bw, bh, radius, 2)
          : applySeparableBoxBlur(down, bw, bh, radius, 2);
      bgRgba = downsampleRgbaAreaAverage(blurredSmall, bw, bh, width, height);
    }
  } else if (settings.effect === "virtual_background") {
    if (!params.backgroundRgba || params.backgroundRgba.length !== pixelCount * 4) {
      throw new Error("Virtual background image buffer is unavailable (fail-closed).");
    }
    bgRgba = params.backgroundRgba;
  } else {
    bgRgba = finalFg;
  }

  // 6. Subtle foreground edge color decontamination on AI semi-transparent bands
  const compositeFg = new Uint8ClampedArray(finalFg);
  if (settings.detectionMode === "ai" && settings.effect === "virtual_background") {
    decontaminateEdgeForegroundRgba(compositeFg, finalBlurSrc, finalMaskFloat, width, height, 0.85);
  }

  const out = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0; i < pixelCount; i += 1) {
    const a = finalMaskFloat[i];
    const invA = 1 - a;
    const p = i * 4;
    out[p] = Math.round(compositeFg[p] * a + bgRgba[p] * invA);
    out[p + 1] = Math.round(compositeFg[p + 1] * a + bgRgba[p + 1] * invA);
    out[p + 2] = Math.round(compositeFg[p + 2] * a + bgRgba[p + 2] * invA);
    out[p + 3] = 255;
  }

  if (params.postProcessors && params.postProcessors.length > 0) {
    const finalMaskU8 = new Uint8ClampedArray(pixelCount);
    for (let i = 0; i < pixelCount; i += 1) finalMaskU8[i] = Math.round(finalMaskFloat[i] * 255);
    for (const proc of params.postProcessors) {
      proc.processFrame(out, width, height, finalMaskU8);
    }
  }
  return out;
}

export function renderPrivacySafeCanvasFrame(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  label = "Camera paused for privacy"
): void {
  ctx.save();
  ctx.fillStyle = "#181d27";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "rgba(255, 255, 255, 0.08)";
  ctx.beginPath();
  ctx.arc(width / 2, height / 2 - 14, Math.min(width, height) * 0.11, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = "#cbd5e1";
  ctx.font = `600 ${Math.max(13, Math.round(height * 0.036))}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, width / 2, height / 2 + Math.min(width, height) * 0.16);
  ctx.restore();
}
