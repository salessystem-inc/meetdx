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

/**
 * V-01 (v0.8.0): Mask-weighted normalized-convolution separable box blur.
 * Suppresses foreground color bleeding ("halo") into the blurred background by weighting
 * each source pixel with its background probability `1 - fgAlpha`!
 */
export function applyMaskWeightedBoxBlur(
  src: Uint8ClampedArray,
  fgMaskFloat: Float32Array,
  width: number,
  height: number,
  radius: number,
  passes = 2
): Uint8ClampedArray {
  const r = Math.max(0, Math.min(Math.floor(radius), Math.max(width, height) - 1));
  if (r === 0 || width <= 1 || height <= 1) return new Uint8ClampedArray(src);

  const count = width * height;
  const curR = new Float32Array(count);
  const curG = new Float32Array(count);
  const curB = new Float32Array(count);
  const curW = new Float32Array(count);
  const tmpR = new Float32Array(count);
  const tmpG = new Float32Array(count);
  const tmpB = new Float32Array(count);
  const tmpW = new Float32Array(count);

  for (let i = 0; i < count; i += 1) {
    const fgA = i < fgMaskFloat.length ? Math.max(0, Math.min(1, fgMaskFloat[i])) : 0;
    const bgW = Math.max(0.002, 1 - fgA);
    const p = i * 4;
    curR[i] = src[p] * bgW;
    curG[i] = src[p + 1] * bgW;
    curB[i] = src[p + 2] * bgW;
    curW[i] = bgW;
  }

  for (let pass = 0; pass < passes; pass += 1) {
    // Horizontal pass
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      let sR = 0;
      let sG = 0;
      let sB = 0;
      let sW = 0;
      for (let dx = -r; dx <= r; dx += 1) {
        const sx = Math.max(0, Math.min(width - 1, dx));
        const idx = row + sx;
        sR += curR[idx];
        sG += curG[idx];
        sB += curB[idx];
        sW += curW[idx];
      }
      for (let x = 0; x < width; x += 1) {
        const idx = row + x;
        const inv = sW > 1e-6 ? 1 / sW : 0;
        tmpR[idx] = sR * inv;
        tmpG[idx] = sG * inv;
        tmpB[idx] = sB * inv;
        tmpW[idx] = Math.min(1, sW / (r * 2 + 1));

        const remIdx = row + Math.max(0, x - r);
        const addIdx = row + Math.min(width - 1, x + r + 1);
        sR += curR[addIdx] - curR[remIdx];
        sG += curG[addIdx] - curG[remIdx];
        sB += curB[addIdx] - curB[remIdx];
        sW += curW[addIdx] - curW[remIdx];
      }
    }

    // Vertical pass
    for (let x = 0; x < width; x += 1) {
      let sR = 0;
      let sG = 0;
      let sB = 0;
      let sW = 0;
      for (let dy = -r; dy <= r; dy += 1) {
        const sy = Math.max(0, Math.min(height - 1, dy));
        const idx = sy * width + x;
        sR += tmpR[idx] * tmpW[idx];
        sG += tmpG[idx] * tmpW[idx];
        sB += tmpB[idx] * tmpW[idx];
        sW += tmpW[idx];
      }
      for (let y = 0; y < height; y += 1) {
        const idx = y * width + x;
        const inv = sW > 1e-6 ? 1 / sW : 0;
        const nr = sR * inv;
        const ng = sG * inv;
        const nb = sB * inv;
        const nw = Math.max(0.01, Math.min(1, sW / (r * 2 + 1)));
        curR[idx] = nr * nw;
        curG[idx] = ng * nw;
        curB[idx] = nb * nw;
        curW[idx] = nw;

        const remIdx = Math.max(0, y - r) * width + x;
        const addIdx = Math.min(height - 1, y + r + 1) * width + x;
        sR += tmpR[addIdx] * tmpW[addIdx] - tmpR[remIdx] * tmpW[remIdx];
        sG += tmpG[addIdx] * tmpW[addIdx] - tmpG[remIdx] * tmpW[remIdx];
        sB += tmpB[addIdx] * tmpW[addIdx] - tmpB[remIdx] * tmpW[remIdx];
        sW += tmpW[addIdx] - tmpW[remIdx];
      }
    }
  }

  const out = new Uint8ClampedArray(src.length);
  for (let i = 0; i < count; i += 1) {
    const p = i * 4;
    const inv = curW[i] > 1e-6 ? 1 / curW[i] : 0;
    if (inv > 0) {
      out[p] = Math.max(0, Math.min(255, Math.round(curR[i] * inv)));
      out[p + 1] = Math.max(0, Math.min(255, Math.round(curG[i] * inv)));
      out[p + 2] = Math.max(0, Math.min(255, Math.round(curB[i] * inv)));
    } else {
      out[p] = src[p];
      out[p + 1] = src[p + 1];
      out[p + 2] = src[p + 2];
    }
    out[p + 3] = 255;
  }
  return out;
}
