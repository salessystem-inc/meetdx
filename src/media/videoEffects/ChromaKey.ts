import { getActiveChromaHex, type ChromaKeySettings } from "./types";

export interface RgbColor {
  r: number;
  g: number;
  b: number;
}

export function hexToRgb(hex: string): RgbColor {
  const clean = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return { r: 0, g: 177, b: 64 };
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

export function rgbToHex(r: number, g: number, b: number): string {
  const clamp = (v: number) => Math.max(0, Math.min(255, Math.round(v)));
  const hex2 = (v: number) => clamp(v).toString(16).padStart(2, "0");
  return `#${hex2(r)}${hex2(g)}${hex2(b)}`;
}

export function rgbToCbCr(r: number, g: number, b: number): [number, number] {
  const cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
  return [cb, cr];
}

export function sampleChromaColorFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  normX: number,
  normY: number,
  mirrored: boolean
): string {
  const clampedX = Math.max(0, Math.min(1, normX));
  const clampedY = Math.max(0, Math.min(1, normY));
  const effectiveX = mirrored ? 1 - clampedX : clampedX;
  const cx = Math.min(width - 1, Math.max(0, Math.floor(effectiveX * width)));
  const cy = Math.min(height - 1, Math.max(0, Math.floor(clampedY * height)));

  let sumR = 0;
  let sumG = 0;
  let sumB = 0;
  let count = 0;
  for (let dy = -1; dy <= 1; dy += 1) {
    const y = cy + dy;
    if (y < 0 || y >= height) continue;
    for (let dx = -1; dx <= 1; dx += 1) {
      const x = cx + dx;
      if (x < 0 || x >= width) continue;
      const idx = (y * width + x) * 4;
      sumR += rgba[idx];
      sumG += rgba[idx + 1];
      sumB += rgba[idx + 2];
      count += 1;
    }
  }
  return count === 0 ? "#00b140" : rgbToHex(sumR / count, sumG / count, sumB / count);
}

export function computeChromaKeyMask(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  settings: ChromaKeySettings,
  outMask?: Uint8ClampedArray,
  spillTargetRgba?: Uint8ClampedArray
): Uint8ClampedArray {
  const pixelCount = width * height;
  const mask =
    outMask && outMask.length === pixelCount ? outMask : new Uint8ClampedArray(pixelCount);

  const keyRgb = hexToRgb(getActiveChromaHex(settings));
  const [keyCb, keyCr] = rgbToCbCr(keyRgb.r, keyRgb.g, keyRgb.b);

  const toleranceDist = 14 + (Math.max(0, Math.min(100, settings.tolerance)) / 100) * 78;
  const softnessDist = Math.max(2, 4 + (Math.max(0, Math.min(100, settings.edgeSoftness)) / 100) * 52);
  const spillStrength = Math.max(0, Math.min(100, settings.spillRemoval)) / 100;

  const dominantChannel: "r" | "g" | "b" =
    keyRgb.g >= keyRgb.r && keyRgb.g >= keyRgb.b
      ? "g"
      : keyRgb.b >= keyRgb.r && keyRgb.b >= keyRgb.g
        ? "b"
        : "r";

  for (let i = 0; i < pixelCount; i += 1) {
    const p = i * 4;
    const r = rgba[p];
    const g = rgba[p + 1];
    const b = rgba[p + 2];

    const cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
    const cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
    const dCb = cb - keyCb;
    const dCr = cr - keyCr;
    const dist = Math.sqrt(dCb * dCb + dCr * dCr);

    let alpha: number;
    if (dist <= toleranceDist) {
      alpha = 0;
    } else if (dist >= toleranceDist + softnessDist) {
      alpha = 255;
    } else {
      const t = (dist - toleranceDist) / softnessDist;
      alpha = Math.round(t * t * (3 - 2 * t) * 255);
    }
    mask[i] = alpha;

    if (spillTargetRgba && spillStrength > 0 && alpha > 0) {
      const spillZone = toleranceDist + softnessDist * 2.2;
      if (dist < spillZone) {
        const factor = spillStrength * Math.max(0, Math.min(1, 1 - dist / spillZone));
        if (dominantChannel === "g") {
          const neutral = (r + b) * 0.5;
          if (g > neutral) spillTargetRgba[p + 1] = Math.round(g - (g - neutral) * factor);
        } else if (dominantChannel === "b") {
          const neutral = (r + g) * 0.5;
          if (b > neutral) spillTargetRgba[p + 2] = Math.round(b - (b - neutral) * factor);
        } else {
          const neutral = (g + b) * 0.5;
          if (r > neutral) spillTargetRgba[p] = Math.round(r - (r - neutral) * factor);
        }
      }
    }
  }
  return mask;
}
