import { applySeparableBoxBlur, blurRadiusForIntensity } from "./BackgroundBlur";
import { computeChromaKeyMask } from "./ChromaKey";
import type { VideoEffectPostProcessor, VideoEffectsSettings } from "./types";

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

export function downsampleRgba(
  src: Uint8ClampedArray,
  srcW: number,
  srcH: number,
  dstW: number,
  dstH: number
): Uint8ClampedArray {
  if (srcW === dstW && srcH === dstH) return src;
  const out = new Uint8ClampedArray(dstW * dstH * 4);
  const stepX = srcW / dstW;
  const stepY = srcH / dstH;
  for (let y = 0; y < dstH; y += 1) {
    const sy = Math.min(srcH - 1, Math.floor((y + 0.5) * stepY));
    const sRow = sy * srcW;
    const dRow = y * dstW;
    for (let x = 0; x < dstW; x += 1) {
      const sx = Math.min(srcW - 1, Math.floor((x + 0.5) * stepX));
      const sp = (sRow + sx) * 4;
      const dp = (dRow + x) * 4;
      out[dp] = src[sp];
      out[dp + 1] = src[sp + 1];
      out[dp + 2] = src[sp + 2];
      out[dp + 3] = 255;
    }
  }
  return out;
}

export function compositeVideoFrameRgba(params: {
  foregroundRgba: Uint8ClampedArray;
  width: number;
  height: number;
  settings: VideoEffectsSettings;
  aiMask?: Uint8ClampedArray | null;
  aiMaskWidth?: number;
  aiMaskHeight?: number;
  backgroundRgba?: Uint8ClampedArray | null;
  postProcessors?: ReadonlyArray<VideoEffectPostProcessor>;
}): Uint8ClampedArray {
  const { foregroundRgba, width, height, settings } = params;
  const pixelCount = width * height;
  const fg = new Uint8ClampedArray(foregroundRgba);

  let fullMask: Uint8ClampedArray;
  if (settings.detectionMode === "chroma_key") {
    fullMask = computeChromaKeyMask(foregroundRgba, width, height, settings.chromaKey, undefined, fg);
  } else {
    if (!params.aiMask || !params.aiMaskWidth || !params.aiMaskHeight) {
      throw new Error("AI segmentation mask is unavailable (fail-closed).");
    }
    fullMask = upsampleMaskBilinear(params.aiMask, params.aiMaskWidth, params.aiMaskHeight, width, height);
  }

  let bgRgba: Uint8ClampedArray;
  if (settings.effect === "blur") {
    const bw = Math.max(16, Math.floor(width / 2));
    const bh = Math.max(16, Math.floor(height / 2));
    const down = downsampleRgba(foregroundRgba, width, height, bw, bh);
    const radius = blurRadiusForIntensity(settings.blurIntensity, bw);
    const blurredSmall = applySeparableBoxBlur(down, bw, bh, radius, 2);
    bgRgba = downsampleRgba(blurredSmall, bw, bh, width, height);
  } else if (settings.effect === "virtual_background") {
    if (!params.backgroundRgba || params.backgroundRgba.length !== pixelCount * 4) {
      throw new Error("Virtual background image buffer is unavailable (fail-closed).");
    }
    bgRgba = params.backgroundRgba;
  } else {
    bgRgba = fg;
  }

  const out = new Uint8ClampedArray(pixelCount * 4);
  for (let i = 0; i < pixelCount; i += 1) {
    const a = fullMask[i] / 255;
    const invA = 1 - a;
    const p = i * 4;
    out[p] = Math.round(fg[p] * a + bgRgba[p] * invA);
    out[p + 1] = Math.round(fg[p + 1] * a + bgRgba[p + 1] * invA);
    out[p + 2] = Math.round(fg[p + 2] * a + bgRgba[p + 2] * invA);
    out[p + 3] = 255;
  }

  if (params.postProcessors && params.postProcessors.length > 0) {
    for (const proc of params.postProcessors) {
      proc.processFrame(out, width, height, fullMask);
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
