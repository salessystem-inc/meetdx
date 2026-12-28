import type { TrackedFaceRegion } from "./FaceTracker";
import { FULL_FRAME_CROP, type AutoFramingSettings, type CropRectNormalized } from "./types";

/**
 * V-04 (v0.8.0): Smooth face-tracking camera auto-framer.
 * - Detects from the UN-CROPPED raw frame so people entering from the side are seen immediately.
 * - Uses deadband + hysteresis + bounded velocity to prevent nauseating jitter.
 * - Multi-face safe: smoothly widens to fit ALL detected faces or full frame (never crops someone out).
 * - Face-loss safe: gently eases back to full frame after brief hysteresis window.
 */
export class AutoFramer {
  private currentCrop: CropRectNormalized = { ...FULL_FRAME_CROP };
  private targetCrop: CropRectNormalized = { ...FULL_FRAME_CROP };
  private lastFaceSeenAtMs = 0;
  private lastUpdateAtMs = 0;

  public get crop(): CropRectNormalized {
    return { ...this.currentCrop };
  }

  public get activeZoom(): number {
    return this.currentCrop.width > 0 ? Math.round((1 / this.currentCrop.width) * 100) / 100 : 1;
  }

  public reset(): void {
    this.currentCrop = { ...FULL_FRAME_CROP };
    this.targetCrop = { ...FULL_FRAME_CROP };
    this.lastFaceSeenAtMs = 0;
    this.lastUpdateAtMs = 0;
  }

  public update(params: {
    faces: ReadonlyArray<TrackedFaceRegion>;
    settings: AutoFramingSettings;
    nowMs: number;
  }): CropRectNormalized {
    const { faces, settings, nowMs } = params;
    if (!settings.enabled) {
      this.reset();
      return { ...FULL_FRAME_CROP };
    }

    const dtSec = this.lastUpdateAtMs > 0 ? Math.max(0.01, Math.min(0.25, (nowMs - this.lastUpdateAtMs) / 1000)) : 0.033;
    this.lastUpdateAtMs = nowMs;
    const maxZoom = Math.max(1.0, Math.min(1.5, settings.maxZoom));
    const confident = faces.filter((f) => f.confidence >= 0.5);

    if (confident.length === 0) {
      // Hold briefly during short blink/occlusion, then gently return to full frame after 1.2s
      if (this.lastFaceSeenAtMs === 0 || nowMs - this.lastFaceSeenAtMs > 1200) {
        this.targetCrop = { ...FULL_FRAME_CROP };
      }
    } else {
      this.lastFaceSeenAtMs = nowMs;
      // Union bbox of ALL confident faces (preserves everyone in multi-person scenes!)
      let minX = 1;
      let minY = 1;
      let maxX = 0;
      let maxY = 0;
      for (const f of confident) {
        minX = Math.min(minX, f.bbox.x);
        minY = Math.min(minY, f.bbox.y);
        maxX = Math.max(maxX, f.bbox.x + f.bbox.width);
        maxY = Math.max(maxY, f.bbox.y + f.bbox.height);
      }

      if (confident.length >= 2) {
        // Multi-face framing: generous headroom/shoulder margin -> widens gently toward full frame
        const spanW = maxX - minX;
        const spanH = maxY - minY;
        const desiredW = Math.min(1, Math.max(1 / maxZoom, spanW * 2.1));
        const desiredH = Math.min(1, Math.max(1 / maxZoom, spanH * 2.4));
        const side = Math.max(desiredW, desiredH);
        if (side >= 0.92) {
          this.targetCrop = { ...FULL_FRAME_CROP };
        } else {
          const cx = (minX + maxX) * 0.5;
          const cy = (minY + maxY) * 0.48;
          const x = Math.max(0, Math.min(1 - side, cx - side * 0.5));
          const y = Math.max(0, Math.min(1 - side, cy - side * 0.46));
          this.targetCrop = this.applyDeadband({ x, y, width: side, height: side });
        }
      } else {
        // Single face: frame head & shoulders comfortably
        const f = confident[0];
        const desiredFrac = Math.max(f.bbox.width * 2.6, f.bbox.height * 2.75);
        const side = Math.max(1 / maxZoom, Math.min(1, desiredFrac));
        const x = Math.max(0, Math.min(1 - side, f.center.x - side * 0.5));
        const y = Math.max(0, Math.min(1 - side, f.center.y - side * 0.42));
        this.targetCrop = this.applyDeadband({ x, y, width: side, height: side });
      }
    }

    // Velocity-clamped smooth interpolation (prevents sudden jumps or jitter)
    const maxDelta = dtSec * 0.45;
    const step = (cur: number, tgt: number): number => {
      const diff = tgt - cur;
      const clamped = Math.max(-maxDelta, Math.min(maxDelta, diff * Math.min(1, dtSec * 5)));
      return cur + clamped;
    };

    const nextW = Math.max(1 / maxZoom, Math.min(1, step(this.currentCrop.width, this.targetCrop.width)));
    const nextH = nextW; // Uniform isotropic zoom => zero face stretching across 4:3, 16:9, or portrait!
    const nextX = Math.max(0, Math.min(1 - nextW, step(this.currentCrop.x, this.targetCrop.x)));
    const nextY = Math.max(0, Math.min(1 - nextH, step(this.currentCrop.y, this.targetCrop.y)));
    this.currentCrop = { x: nextX, y: nextY, width: nextW, height: nextH };
    return { ...this.currentCrop };
  }

  private applyDeadband(candidate: CropRectNormalized): CropRectNormalized {
    const deadband = 0.045;
    const cxCur = this.targetCrop.x + this.targetCrop.width * 0.5;
    const cyCur = this.targetCrop.y + this.targetCrop.height * 0.5;
    const cxNew = candidate.x + candidate.width * 0.5;
    const cyNew = candidate.y + candidate.height * 0.5;
    const move = Math.hypot(cxNew - cxCur, cyNew - cyCur);
    const zoomDiff = Math.abs(candidate.width - this.targetCrop.width);
    if (move < deadband && zoomDiff < 0.05) {
      return this.targetCrop;
    }
    return candidate;
  }
}

export function isFullFrameCrop(crop: CropRectNormalized): boolean {
  return (
    Math.abs(crop.x) < 0.002 &&
    Math.abs(crop.y) < 0.002 &&
    Math.abs(crop.width - 1) < 0.002 &&
    Math.abs(crop.height - 1) < 0.002
  );
}

/**
 * Crops RGBA image with bilinear interpolation using exact normalized coordinates.
 */
export function cropRgbaBilinear(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  crop: CropRectNormalized
): Uint8ClampedArray {
  if (isFullFrameCrop(crop) || width <= 1 || height <= 1) return src;
  const out = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const sy = (crop.y + ((y + 0.5) / height) * crop.height) * height - 0.5;
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(sy)));
    const y1 = Math.min(height - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, sy - y0));
    const r0 = y0 * width;
    const r1 = y1 * width;
    for (let x = 0; x < width; x += 1) {
      const sx = (crop.x + ((x + 0.5) / width) * crop.width) * width - 0.5;
      const x0 = Math.max(0, Math.min(width - 1, Math.floor(sx)));
      const x1 = Math.min(width - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, sx - x0));

      const i00 = (r0 + x0) * 4;
      const i10 = (r0 + x1) * 4;
      const i01 = (r1 + x0) * 4;
      const i11 = (r1 + x1) * 4;
      const dp = (y * width + x) * 4;

      for (let c = 0; c < 3; c += 1) {
        const top = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * wx;
        const bot = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * wx;
        out[dp + c] = Math.round(top + (bot - top) * wy);
      }
      out[dp + 3] = 255;
    }
  }
  return out;
}

/**
 * Crops a Float32Array alpha mask with the EXACT SAME normalized crop transform as the video frame!
 */
export function cropMaskFloatBilinear(
  src: Float32Array,
  width: number,
  height: number,
  crop: CropRectNormalized
): Float32Array {
  if (isFullFrameCrop(crop) || width <= 1 || height <= 1) return src;
  const out = new Float32Array(width * height);
  for (let y = 0; y < height; y += 1) {
    const sy = (crop.y + ((y + 0.5) / height) * crop.height) * height - 0.5;
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(sy)));
    const y1 = Math.min(height - 1, y0 + 1);
    const wy = Math.max(0, Math.min(1, sy - y0));
    const r0 = y0 * width;
    const r1 = y1 * width;
    for (let x = 0; x < width; x += 1) {
      const sx = (crop.x + ((x + 0.5) / width) * crop.width) * width - 0.5;
      const x0 = Math.max(0, Math.min(width - 1, Math.floor(sx)));
      const x1 = Math.min(width - 1, x0 + 1);
      const wx = Math.max(0, Math.min(1, sx - x0));
      const top = src[r0 + x0] + (src[r0 + x1] - src[r0 + x0]) * wx;
      const bot = src[r1 + x0] + (src[r1 + x1] - src[r1 + x0]) * wx;
      out[y * width + x] = top + (bot - top) * wy;
    }
  }
  return out;
}
