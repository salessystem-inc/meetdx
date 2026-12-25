import { isLocalOnlyAssetUrl } from "./builtinBackgrounds";

export interface CoverCropRect {
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

export function computeCoverCropRect(
  srcWidth: number,
  srcHeight: number,
  dstWidth: number,
  dstHeight: number
): CoverCropRect {
  if (srcWidth <= 0 || srcHeight <= 0 || dstWidth <= 0 || dstHeight <= 0) {
    return { sx: 0, sy: 0, sw: Math.max(1, srcWidth), sh: Math.max(1, srcHeight) };
  }
  const srcAspect = srcWidth / srcHeight;
  const dstAspect = dstWidth / dstHeight;
  if (srcAspect > dstAspect) {
    const sw = srcHeight * dstAspect;
    return { sx: (srcWidth - sw) / 2, sy: 0, sw, sh: srcHeight };
  }
  const sh = srcWidth / dstAspect;
  return { sx: 0, sy: (srcHeight - sh) / 2, sw: srcWidth, sh };
}

export interface DecodedBackgroundRgba {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
}

const MAX_CACHED_BACKGROUNDS = 12;

export class VirtualBackgroundCache {
  private readonly cache = new Map<string, DecodedBackgroundRgba>();

  public async loadRgba(url: string, targetWidth: number, targetHeight: number): Promise<DecodedBackgroundRgba> {
    if (!isLocalOnlyAssetUrl(url)) {
      throw new Error(`External background image URL is forbidden: ${url}`);
    }
    const cacheKey = `${url}|${targetWidth}x${targetHeight}`;
    const hit = this.cache.get(cacheKey);
    if (hit) {
      this.cache.delete(cacheKey);
      this.cache.set(cacheKey, hit);
      return hit;
    }
    if (typeof document === "undefined" || typeof Image === "undefined") {
      throw new Error("DOM Image/Canvas API unavailable for loading background image.");
    }
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Failed to load background image: ${url}`));
      el.src = url;
    });
    const natW = img.naturalWidth;
    const natH = img.naturalHeight;
    if (!natW || !natH) {
      throw new Error(`Decoded background image has zero dimensions: ${url}`);
    }
    const crop = computeCoverCropRect(natW, natH, targetWidth, targetHeight);
    const canvas = document.createElement("canvas");
    canvas.width = targetWidth;
    canvas.height = targetHeight;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("Failed to acquire 2D canvas context for background image.");
    ctx.drawImage(img, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, targetWidth, targetHeight);
    const imgData = ctx.getImageData(0, 0, targetWidth, targetHeight);
    const entry: DecodedBackgroundRgba = { rgba: imgData.data, width: targetWidth, height: targetHeight };

    if (this.cache.size >= MAX_CACHED_BACKGROUNDS) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) this.cache.delete(oldestKey);
    }
    this.cache.set(cacheKey, entry);
    return entry;
  }

  public clear(): void {
    this.cache.clear();
  }

  public get size(): number {
    return this.cache.size;
  }
}
