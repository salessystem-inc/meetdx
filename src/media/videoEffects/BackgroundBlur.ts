import { BLUR_PRESET_INTENSITY, type BlurPreset } from "./types";

export function blurPresetToIntensity(preset: BlurPreset): number {
  return BLUR_PRESET_INTENSITY[preset];
}

export function blurIntensityToPreset(intensity: number): BlurPreset {
  if (intensity <= 38) return "light";
  if (intensity <= 72) return "standard";
  return "strong";
}

export function blurRadiusForIntensity(intensity: number, width: number): number {
  const clamped = Math.max(0, Math.min(100, intensity));
  if (clamped === 0) return 0;
  const scale = Math.max(0.5, width / 640);
  return Math.max(1, Math.round((1 + (clamped / 100) * 14) * scale));
}

export function applySeparableBoxBlur(
  src: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
  passes = 2
): Uint8ClampedArray {
  const r = Math.max(0, Math.min(Math.floor(radius), Math.max(width, height) - 1));
  if (r === 0 || width <= 1 || height <= 1) return new Uint8ClampedArray(src);

  let cur = new Uint8ClampedArray(src);
  const tmp = new Uint8ClampedArray(src.length);
  const dst = new Uint8ClampedArray(src.length);
  const windowSize = r * 2 + 1;

  for (let pass = 0; pass < passes; pass += 1) {
    for (let y = 0; y < height; y += 1) {
      const rowOff = y * width * 4;
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      for (let dx = -r; dx <= r; dx += 1) {
        const sx = Math.max(0, Math.min(width - 1, dx));
        const p = rowOff + sx * 4;
        sumR += cur[p];
        sumG += cur[p + 1];
        sumB += cur[p + 2];
      }
      for (let x = 0; x < width; x += 1) {
        const outP = rowOff + x * 4;
        tmp[outP] = Math.round(sumR / windowSize);
        tmp[outP + 1] = Math.round(sumG / windowSize);
        tmp[outP + 2] = Math.round(sumB / windowSize);
        tmp[outP + 3] = 255;

        const remP = rowOff + Math.max(0, x - r) * 4;
        const addP = rowOff + Math.min(width - 1, x + r + 1) * 4;
        sumR += cur[addP] - cur[remP];
        sumG += cur[addP + 1] - cur[remP + 1];
        sumB += cur[addP + 2] - cur[remP + 2];
      }
    }

    for (let x = 0; x < width; x += 1) {
      let sumR = 0;
      let sumG = 0;
      let sumB = 0;
      for (let dy = -r; dy <= r; dy += 1) {
        const sy = Math.max(0, Math.min(height - 1, dy));
        const p = (sy * width + x) * 4;
        sumR += tmp[p];
        sumG += tmp[p + 1];
        sumB += tmp[p + 2];
      }
      for (let y = 0; y < height; y += 1) {
        const outP = (y * width + x) * 4;
        dst[outP] = Math.round(sumR / windowSize);
        dst[outP + 1] = Math.round(sumG / windowSize);
        dst[outP + 2] = Math.round(sumB / windowSize);
        dst[outP + 3] = 255;

        const remP = (Math.max(0, y - r) * width + x) * 4;
        const addP = (Math.min(height - 1, y + r + 1) * width + x) * 4;
        sumR += tmp[addP] - tmp[remP];
        sumG += tmp[addP + 1] - tmp[remP + 1];
        sumB += tmp[addP + 2] - tmp[remP + 2];
      }
    }
    cur = new Uint8ClampedArray(dst);
  }
  return cur;
}
