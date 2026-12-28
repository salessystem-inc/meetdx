import type { LowLightEnhancementSettings } from "./types";

/**
 * V-03 (v0.8.0): Temporally stabilized low-light tone & gamma adjustment.
 * - Uses foreground mask/center-weighted luminance estimation so bright background windows don't darken faces.
 * - Smooths target gain via EMA to eliminate brightness pulsing when a hand passes across the lens.
 * - Rolls off highlights smoothly and preserves chromaticity ratios (prevents oversaturation/color shifts).
 * - Does NOT require heavy AI/face models when used alone.
 */
export class LowLightEnhancer {
  private smoothedGamma = 1.0;
  private smoothedLift = 0.0;
  private lastMeanLuma = 0.5;
  private hasEstimate = false;

  public reset(): void {
    this.smoothedGamma = 1.0;
    this.smoothedLift = 0.0;
    this.lastMeanLuma = 0.5;
    this.hasEstimate = false;
  }

  public get activeGamma(): number {
    return this.smoothedGamma;
  }

  public get estimatedLuminance(): number {
    return this.lastMeanLuma;
  }

  public enhanceFrameRgba(params: {
    rgba: Uint8ClampedArray;
    width: number;
    height: number;
    settings: LowLightEnhancementSettings;
    foregroundMask?: Uint8ClampedArray | null;
  }): Uint8ClampedArray {
    const { rgba, width, height, settings, foregroundMask } = params;
    if (settings.mode === "off") {
      this.reset();
      return rgba;
    }
    if (settings.mode === "manual" && settings.strength <= 0) {
      this.smoothedGamma = 1.0;
      this.smoothedLift = 0.0;
      return rgba;
    }

    const pixelCount = width * height;
    if (pixelCount === 0 || rgba.length < pixelCount * 4) return rgba;

    let targetGamma = 1.0;
    let targetLift = 0.0;

    if (settings.mode === "manual") {
      const s = Math.max(0, Math.min(100, settings.strength)) / 100;
      targetGamma = 1.0 - s * 0.42; // down to 0.58 gamma (brighter shadows, controlled highlights)
      targetLift = s * 0.05;
      this.smoothedGamma = targetGamma;
      this.smoothedLift = targetLift;
    } else {
      // Auto mode: sample foreground-weighted luminance on a sparse grid for speed
      const stride = Math.max(1, Math.floor(Math.sqrt(pixelCount / 1600)));
      let sumL = 0;
      let sumW = 0;
      const hasMask = foregroundMask && foregroundMask.length === pixelCount;

      for (let y = 0; y < height; y += stride) {
        const dy = (y / height) - 0.45;
        for (let x = 0; x < width; x += stride) {
          const idx = y * width + x;
          let w = 1;
          if (hasMask) {
            w = foregroundMask[idx] / 255;
            if (w < 0.2) continue;
          } else {
            const dx = (x / width) - 0.5;
            w = Math.max(0.15, 1.0 - (dx * dx * 2.2 + dy * dy * 2.0));
          }
          const p = idx * 4;
          const luma = (0.2126 * rgba[p] + 0.7152 * rgba[p + 1] + 0.0722 * rgba[p + 2]) / 255;
          sumL += luma * w;
          sumW += w;
        }
      }
      const meanLuma = sumW > 0 ? sumL / sumW : 0.48;
      this.lastMeanLuma = meanLuma;
      const targetMid = 0.46;
      if (meanLuma < targetMid - 0.04) {
        const deficit = Math.min(1, (targetMid - meanLuma) / 0.36);
        targetGamma = Math.max(0.62, 1.0 - deficit * 0.38);
        targetLift = deficit * 0.035;
      }

      // Strong EMA anti-pulsing (reacts gently over ~15-20 frames)
      const alpha = this.hasEstimate ? 0.08 : 0.5;
      this.smoothedGamma = this.smoothedGamma * (1 - alpha) + targetGamma * alpha;
      this.smoothedLift = this.smoothedLift * (1 - alpha) + targetLift * alpha;
      this.hasEstimate = true;
    }

    if (Math.abs(this.smoothedGamma - 1.0) < 0.015 && this.smoothedLift < 0.005) {
      return rgba;
    }

    // Precompute 256-entry LUT with highlight roll-off so whites never clip harshly
    const lut = new Float32Array(256);
    for (let i = 0; i < 256; i += 1) {
      const n = i / 255;
      // Preserve pitch black shadow noise floor gently
      const lifted = n + this.smoothedLift * (1 - n) * Math.min(1, n * 6);
      const curved = Math.pow(Math.max(0, Math.min(1, lifted)), this.smoothedGamma);
      // Soft shoulder roll-off above 0.85
      lut[i] = curved > 0.85 ? 0.85 + (curved - 0.85) * 0.92 : curved;
    }

    const out = new Uint8ClampedArray(rgba.length);
    const hasMask = foregroundMask && foregroundMask.length === pixelCount;
    for (let i = 0; i < pixelCount; i += 1) {
      const p = i * 4;
      const fgBlend = hasMask ? foregroundMask[i] / 255 : 1;
      if (fgBlend <= 0.01) {
        out[p] = rgba[p];
        out[p + 1] = rgba[p + 1];
        out[p + 2] = rgba[p + 2];
        out[p + 3] = 255;
        continue;
      }
      const r = rgba[p];
      const g = rgba[p + 1];
      const b = rgba[p + 2];
      const origL = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
      const newL = lut[Math.max(0, Math.min(255, Math.round(origL * 255)))];
      // Preserve hue/chroma via clamped luminance ratio instead of raw per-channel boost
      const gain = origL > 0.015 ? Math.min(2.4, newL / origL) : 1 + this.smoothedLift * 3;
      const tR = Math.max(0, Math.min(255, r * gain));
      const tG = Math.max(0, Math.min(255, g * gain));
      const tB = Math.max(0, Math.min(255, b * gain));

      out[p] = Math.round(r + (tR - r) * fgBlend);
      out[p + 1] = Math.round(g + (tG - g) * fgBlend);
      out[p + 2] = Math.round(b + (tB - b) * fgBlend);
      out[p + 3] = 255;
    }
    return out;
  }
}
