# MeetDX Backgrounds & Effects (Video Effects) Specification (v0.10.12)

## 1. Overview & Privacy Architecture

MeetDX v0.10.12 delivers **Background Blur**, **Virtual Backgrounds**, and **Chroma Key (Green Screen)** powered by a real trained neural-network person segmentation model with zero runtime external traffic.

* **Trained AI Person Segmentation (MediaPipe `ImageSegmenter` + `selfie_segmenter.tflite`):** Replaced color/ellipse heuristics with Google MediaPipe Tasks Vision (Apache-2.0) running a bundled TFLite Selfie Segmenter model locally via GPU delegate (with automatic local WASM CPU fallback). Empty scenes produce zero hallucinated person masks.
* **100% On-Device / Zero Runtime CDN:** WASM runtime and `.tflite` weights are staged at build time (`npm run prepare:models`) into `dist/models/mediapipe/` and loaded strictly via local relative URLs (`./models/mediapipe/`). Works completely offline / air-gapped.
* **Zero Idle Overhead & AI-Free Chroma Key:** Neither MediaPipe JS/WASM nor the `.tflite` model is imported or initialized when effects are `None` or when `Chroma Key` mode is selected.
* **Strict Fail-Closed Privacy (P1-01 / P1-02):**
  * Whenever an effect is active and processing cannot produce a live processed video track (Canvas unsupported, `captureStream()` failure, model init failure, missing background, corrupted settings), `resolveSafeOutboundCameraStream()` strips all raw camera video tracks and falls back to an **audio-only** stream instead of leaking unprocessed video.
  * Currently active custom backgrounds display an **In Use** badge and block both single and batch deletion so deleting an image can never silently disable background effects.

---

## 2. Feature & Recording Summary

* **Background Blur:** Light (25%) / Standard (55%, Recommended) / Strong (88%) presets + `0–100` slider with 2-pass separable box blur and temporal EMA smoothing.
* **Virtual Backgrounds:** Aspect-ratio-preserving `cover` compositing, 12 original MIT-licensed WebP built-in backgrounds (`public/backgrounds/*.webp`), and up to 50 custom JPEG/PNG/WebP images (20 MiB max, local `<data_dir>/backgrounds/` on Desktop/Portable or IndexedDB on Web).
* **Chroma Key:** Lightweight BT.601 YCbCr keying with Green/Blue/Custom presets, mirror-compensated preview eyedropper, tolerance/edge-softness/spill-removal sliders, and zero AI overhead.
* **Recording Consistency (P2-02):** Switching between active effects while recording your camera updates the continuous `outCanvas` recording stream seamlessly; toggling between `None <-> Active` during an active camera recording is explicitly locked to avoid raw video leakage or broken recordings.

---

## 2-B. v0.10.12 Transition Privacy, Track Serialization & Integrity Hardening
* **Immediate Raw Video Stop During Init (P1-01):** Switching `None -> Active` mid-call immediately replaces outbound camera video with an audio-only safe stream BEFORE awaiting MediaPipe WASM/model initialization, and verifies the first processed frame prior to resuming video.
* **Serialized Generation-Guarded Track Replacement (P1-02):** `MeetClient` serializes per-tag `replaceLocalStreamTracks()` calls with monotonic generation checks and a final-stage raw-camera track blocklist (`cameraEffectsRequired` / `registerRawCameraStream`) across all peers, late joiners, and reconnects.
* **Explicit Recording Source Tracking (P2-01):** `RecordingController` records `sourceKind: "camera" | "screen"` explicitly at recording start and keeps `isCameraRecordingLocked` active across `starting`, `recording`, and `stopping` even if screen sharing starts mid-recording.
* **Model Pinning & Init Timeouts (P2-02 / P2-03):** `@mediapipe/tasks-vision` is pinned to `0.10.128`, model URL is pinned to version `1` (`scripts/mediapipe-model-manifest.json`, zero `/latest/`) with byte-size (`250,177`), `TFL3`, and mandatory pinned SHA-256 (`490e9ea734313e0de10fa0cd9e3c6133e36ea4db2b7a49bde9ef019f72796b8e`; null/mismatched hashes abort the build) plus `LICENSE.txt`/`NOTICE.txt`/`MODEL_INTEGRITY.json`; module/WASM/GPU/CPU initialization enforces timeouts, `AbortSignal`, and automatic `.close()` of late-resolved instances.

## 3. Model, Dependency & Asset License Inventory

| Component | Source / Version | License | Notes |
| :--- | :--- | :--- | :--- |
| `@mediapipe/tasks-vision` (JS + WASM) | `0.10.128` (Google MediaPipe Authors) | Apache-2.0 | Bundled locally into `dist/models/mediapipe/wasm/` at build time (zero runtime CDN) |
| `selfie_segmenter_landscape.tflite` (fallback: `selfie_segmenter.tflite`) | Google MediaPipe Official Models | Apache-2.0 | Staged & verified (`TFL3` header) at build time into `dist/models/mediapipe/selfie_segmenter.tflite` |
| `public/backgrounds/*.webp` (12 files) | Original MeetDX assets | MIT | Commercial use & redistribution permitted |
| `ChromaKey` / `BackgroundBlur` / `VideoCompositor` / `src-tauri/src/backgrounds.rs` | In-house MeetDX code | MIT | Zero external network traffic |

---

## 4. Platform Verification Matrix

| Platform | Verification Status in v0.10.12 |
| :--- | :--- |
| **Ubuntu Linux + Chromium (Playwright CI)** | Verified via automated E2E with all external internet routes aborted (`page.route`), confirming local `selfie_segmenter.tflite` loading, In-Use delete lock, and remote `<video>` pixel color inspection |
| **Windows / macOS / Linux Physical Cameras & Benchmarks** | Rust unit tests and installers run on 3-OS CI; physical camera side-by-side visual comparisons and CPU/RAM/FPS benchmarks are not yet measured |
| **Firefox / Safari / Mobile Physical Devices** | Standard Web API compatible design; physical cross-browser long-run QA not yet executed |


---

*See [08_MEDIA_QUALITY_V080_SPECIFICATION.md](08_MEDIA_QUALITY_V080_SPECIFICATION.md) for v0.10.12 edge refinement, appearance smoothing, low-light correction, auto framing, and 4-mode audio noise suppression details.*
