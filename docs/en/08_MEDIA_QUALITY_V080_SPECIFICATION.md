# MeetDX v0.10.15 Media Quality Specification

## 1. Summary & v0.7.30 Residual Fixes
MeetDX v0.10.15 fixes FIX-01 (M30-01) and FIX-02 (N30-01), isolates C30-01 startup storage read failures, and introduces on-device video/audio quality improvements with zero external AI API or runtime CDN dependencies.

## 2. Unified 4-Stream Media Composer (`src/media/mediaComposer.ts`)
Separates raw capture, effective video, effective mic (at most 1 audio track), and composed outbound/recording streams across join, device switch, effect apply, camera recording, and composite meeting recording.

## 3. Video Pipeline (V-01..V-04 / PERF-01)
* **V-01 Edge Refinement:** Area-average downsampling, bilinear float confidence resampling with passed `temporalAlpha` and motion/interval adaptation, image-guided joint bilateral edge-band refinement, foreground edge decontamination, and mask-weighted normalized-convolution background blur.
* **V-02 Appearance Smoothing:** Landmark-protected bilateral skin smoothing (eyes, brows, lips protected; OFF by default, strength 30 when enabled, 0 = no-op) via shared local `FaceTracker`.
* **V-03 Low-Light Correction:** `off` / `auto` / `manual` with foreground-weighted luminance estimation, EMA anti-pulsing, highlight roll-off, and chroma preservation (applied after pre-key chroma masking, never brightening virtual backgrounds).
* **V-04 Auto Framing:** Smooth face-tracking crop up to 1.5x with deadband, hysteresis, velocity clamping, multi-face pull-out, unified crop transform for frame + masks, and inverse-mapped chroma eyedropper.
* **PERF-01:** Tracks stage timings, p50/p95 frame time, dropped frames, tier, and degraded reasons without ever dropping background privacy.

## 4. Audio Processing & Pre-Call Test (A-01 / UX-01)
* 4-mode control (`auto` / `standard` / `strong` / `off`) preserving `echoCancellation`, verifying native NS off before engaging local RNNoise WASM, honest fallback status when WASM/Worklet is unavailable, and explicit 5s (max 10s) local-only pre-call mic loopback test.

## 5. External Binary Pinning Note
Real `face_landmarker.task` and compiled Xiph RNNoise `rnnoise.wasm` binaries are NOT fabricated or spoofed in this staging archive. Build and pin exact commits, byte counts, and SHA-256 digests using `scripts/build-rnnoise-wasm.sh`, `scripts/audio-assets-manifest.json`, and format-aware verifiers in `scripts/prepare-mediapipe-assets.mjs`.
