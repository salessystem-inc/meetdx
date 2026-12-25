import { isLocalOnlyAssetUrl } from "./builtinBackgrounds";

export interface SegmentationBackend {
  readonly name: string;
  init(): Promise<void>;
  segment(
    rgba: Uint8ClampedArray,
    width: number,
    height: number
  ): Promise<Uint8ClampedArray | null> | Uint8ClampedArray | null;
  dispose(): void;
}

export class LocalPersonSegmenterBackend implements SegmentationBackend {
  public readonly name = "local-person-segmenter-v1";
  private initialized = false;
  private prevMask: Float32Array | null = null;
  private prevWidth = 0;
  private prevHeight = 0;

  public async init(): Promise<void> {
    this.initialized = true;
  }

  public segment(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    temporalAlpha = 0.45
  ): Uint8ClampedArray {
    if (!this.initialized) {
      throw new Error("LocalPersonSegmenterBackend must be initialized before segment().");
    }
    const total = width * height;
    if (total === 0 || rgba.length < total * 4) {
      throw new Error("Invalid RGBA frame buffer passed to segmenter.");
    }

    let bgR = 0;
    let bgG = 0;
    let bgB = 0;
    let bgCount = 0;
    const borderX = Math.max(2, Math.floor(width * 0.12));
    const borderY = Math.max(2, Math.floor(height * 0.15));

    for (let y = 0; y < height; y += 2) {
      for (let x = 0; x < width; x += 2) {
        const isTopBorder = y < borderY;
        const isSideBorder = y < height * 0.72 && (x < borderX || x >= width - borderX);
        if (!isTopBorder && !isSideBorder) continue;
        const idx = (y * width + x) * 4;
        bgR += rgba[idx];
        bgG += rgba[idx + 1];
        bgB += rgba[idx + 2];
        bgCount += 1;
      }
    }
    if (bgCount > 0) {
      bgR /= bgCount;
      bgG /= bgCount;
      bgB /= bgCount;
    }

    let skinSumX = 0;
    let skinSumY = 0;
    let skinWeight = 0;
    const rawScore = new Float32Array(total);

    for (let y = 0; y < height; y += 1) {
      const ny = y / height;
      for (let x = 0; x < width; x += 1) {
        const i = y * width + x;
        const p = i * 4;
        const r = rgba[p];
        const g = rgba[p + 1];
        const b = rgba[p + 2];

        const luma = 0.299 * r + 0.587 * g + 0.114 * b;
        const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
        const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;

        const isSkin = luma > 35 && cb >= 77 && cb <= 129 && cr >= 131 && cr <= 176 && r > g * 0.92;
        if (isSkin && ny > 0.06 && ny < 0.85) {
          skinSumX += x;
          skinSumY += y;
          skinWeight += 1;
        }

        const dr = r - bgR;
        const dg = g - bgG;
        const db = b - bgB;
        const bgDist = Math.sqrt(dr * dr + dg * dg + db * db);
        const bgDiffScore = Math.min(1, Math.max(0, (bgDist - 24) / 56));
        rawScore[i] = isSkin ? Math.max(0.92, bgDiffScore) : bgDiffScore;
      }
    }

    const headCx = skinWeight >= 12 ? skinSumX / skinWeight / width : 0.5;
    const headCy = skinWeight >= 12 ? Math.min(0.45, Math.max(0.22, skinSumY / skinWeight / height)) : 0.34;

    const combined = new Float32Array(total);
    for (let y = 0; y < height; y += 1) {
      const ny = y / height;
      for (let x = 0; x < width; x += 1) {
        const nx = x / width;
        const i = y * width + x;
        const hdx = (nx - headCx) / 0.19;
        const hdy = (ny - headCy) / 0.24;
        const headD = hdx * hdx + hdy * hdy;
        const tdx = (nx - headCx) / 0.36;
        const tdy = (ny - Math.min(0.92, headCy + 0.44)) / 0.44;
        const torsoD = tdx * tdx + tdy * tdy;

        const shapeDist = Math.min(headD, torsoD);
        const spatialPrior =
          shapeDist <= 0.72
            ? 1.0
            : shapeDist >= 1.55
              ? 0.0
              : 1.0 - (shapeDist - 0.72) / (1.55 - 0.72);

        const cue = rawScore[i];
        let prob = spatialPrior * 0.62 + cue * 0.55;
        if (spatialPrior < 0.05 && cue < 0.78) prob *= 0.25;
        const clamped = Math.max(0, Math.min(1, (prob - 0.36) / 0.32));
        combined[i] = clamped * clamped * (3 - 2 * clamped);
      }
    }

    const horiz = new Float32Array(total);
    for (let y = 0; y < height; y += 1) {
      const row = y * width;
      for (let x = 0; x < width; x += 1) {
        const xm1 = x > 0 ? x - 1 : 0;
        const xp1 = x + 1 < width ? x + 1 : width - 1;
        horiz[row + x] = combined[row + xm1] * 0.25 + combined[row + x] * 0.5 + combined[row + xp1] * 0.25;
      }
    }

    const smoothed = new Float32Array(total);
    for (let y = 0; y < height; y += 1) {
      const ym1 = (y > 0 ? y - 1 : 0) * width;
      const y0 = y * width;
      const yp1 = (y + 1 < height ? y + 1 : height - 1) * width;
      for (let x = 0; x < width; x += 1) {
        smoothed[y0 + x] = horiz[ym1 + x] * 0.25 + horiz[y0 + x] * 0.5 + horiz[yp1 + x] * 0.25;
      }
    }

    const out = new Uint8ClampedArray(total);
    const useTemporal = this.prevMask !== null && this.prevWidth === width && this.prevHeight === height;
    const nextPrev = new Float32Array(total);
    for (let i = 0; i < total; i += 1) {
      const cur = smoothed[i];
      let val = cur;
      if (useTemporal && this.prevMask) {
        const prev = this.prevMask[i];
        const motion = Math.abs(cur - prev);
        const alpha = motion > 0.35 ? Math.min(0.85, temporalAlpha + 0.35) : temporalAlpha;
        val = prev * (1 - alpha) + cur * alpha;
      }
      nextPrev[i] = val;
      out[i] = Math.max(0, Math.min(255, Math.round(val * 255)));
    }

    this.prevMask = nextPrev;
    this.prevWidth = width;
    this.prevHeight = height;
    return out;
  }

  public dispose(): void {
    this.initialized = false;
    this.prevMask = null;
    this.prevWidth = 0;
    this.prevHeight = 0;
  }
}

export interface BackgroundSegmenterOptions {
  backend?: SegmentationBackend;
  localModelUrl?: string;
}

export class BackgroundSegmenter {
  private readonly backend: SegmentationBackend;
  private readonly localModelUrl?: string;
  private initialized = false;
  private initPromise: Promise<void> | null = null;
  private disposed = false;

  constructor(options: BackgroundSegmenterOptions = {}) {
    if (options.localModelUrl && !isLocalOnlyAssetUrl(options.localModelUrl)) {
      throw new Error(
        `External CDN model URLs are forbidden for offline/closed-network privacy: ${options.localModelUrl}`
      );
    }
    this.localModelUrl = options.localModelUrl;
    this.backend = options.backend ?? new LocalPersonSegmenterBackend();
  }

  public get isInitialized(): boolean {
    return this.initialized;
  }

  public get modelUrl(): string | undefined {
    return this.localModelUrl;
  }

  public async ensureInitialized(): Promise<void> {
    if (this.disposed) throw new Error("BackgroundSegmenter has been disposed.");
    if (this.initialized) return;
    if (!this.initPromise) {
      this.initPromise = this.backend
        .init()
        .then(() => {
          if (!this.disposed) this.initialized = true;
        })
        .catch((err) => {
          this.initPromise = null;
          throw err;
        });
    }
    await this.initPromise;
  }

  public async segmentFrame(
    rgba: Uint8ClampedArray,
    width: number,
    height: number
  ): Promise<Uint8ClampedArray> {
    await this.ensureInitialized();
    const mask = await this.backend.segment(rgba, width, height);
    if (!mask || mask.length !== width * height) {
      throw new Error("Segmentation mask unavailable or invalid dimensions.");
    }
    return mask;
  }

  public dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.initialized = false;
    this.initPromise = null;
    this.backend.dispose();
  }
}
