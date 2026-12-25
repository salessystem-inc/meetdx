# MeetDX Backgrounds & Effects (Video Effects) Specification (v0.5.0)

## 1. Overview & Design Principles

MeetDX v0.5.0 introduces **Background Blur**, **Virtual Backgrounds**, and **Chroma Key (Green Screen)** as free, MIT-licensed open-source features with zero usage caps.

* **100% On-Device Local Processing (Zero External Traffic):** Person segmentation, blur, background compositing, and chroma keying run strictly inside the user's device. Camera frames and custom background images are never sent to external AI APIs or CDNs.
* **Closed-Network Ready:** All 12 built-in WebP backgrounds are bundled locally (`public/backgrounds/*.webp`), enabling offline and closed-intranet operation.
* **Zero Idle Overhead:** When effect is set to `None`, no segmenter, canvases, or frame timers are allocated.
* **Fail-Closed Privacy Protection:** If initialization, mask generation, background loading, processing timeout, or settings parsing fails while an effect is enabled, MeetDX pauses raw camera output with a zero-camera-pixel privacy frame instead of leaking unprocessed video.

---

## 2. Feature Specification

### 2-1. Background Blur
* Three one-click presets: **Light Blur (25%)**, **Standard Blur (55%, Recommended)**, and **Strong Blur (88%)**.
* `0–100` intensity slider under Advanced Settings synchronized with presets.
* Portable 2-pass separable sliding-window box blur compatible across desktop WebViews and browsers.

### 2-2. Virtual Backgrounds
* Aspect-ratio-preserving `cover` crop prevents stretching across any camera resolution.
* **12 Original Built-in WebP Backgrounds (`public/backgrounds/*.webp`, 52.3 KiB total):**
  * Business (5): Bright Office, Modern Meeting Room, Executive Reception, Simple Study, Minimal Office
  * Simple (4): White, Light Gray, Dark Gray, Navy Blue
  * Gradient (3): Blue Gradient, Green Gradient, MeetDX Brand
* **Custom Backgrounds:** Supports JPEG, PNG, and WebP (up to 20 MiB per file, up to 50 images, auto-optimized to <= 1920×1080) with file picker, drag-and-drop, batch upload, rename, single delete, and multi-select delete. Stored locally in `<data_dir>/backgrounds/` (Desktop & Portable) or IndexedDB (Web).

### 2-3. Chroma Key (Green Screen)
* Independent BT.601 YCbCr chroma-distance engine that never initializes or runs AI segmentation.
* Supports Green (default), Blue, and Custom Color via color picker or mirror-compensated preview eyedropper.
* Advanced controls: Color Tolerance, Edge Softness, Color Spill Removal, and Reset. Combinable with blur, built-in backgrounds, and custom backgrounds.

### 2-4. Entry Points & Preview/Live Separation
1. **Lobby Screen:** "Backgrounds & Effects" button on the camera preview stage.
2. **In-Call Camera Split Menu:** Arrow button beside Camera ON/OFF -> "Backgrounds & Effects" (with active effect indicator & tooltip).
3. **Devices Settings Modal:** "Backgrounds & Effects" button.

Preview rendering runs in an isolated `VideoEffectsEngine` instance so live transmitted video during a meeting does not change until the user clicks **Apply**.

---

## 3. Quality Profiles & Privacy Disclaimer

| Quality | Behavior |
| :--- | :--- |
| **Auto (Recommended)** | Dynamically scales mask resolution (256×144 down to 112×63) and inference stride (`frameSkip` 1–3) based on measured processing time |
| **Performance** | Fixed lightweight profile (144×81, `frameSkip=2`, 20fps) |
| **High Quality** | Fixed high-detail profile (256×144, `frameSkip=1`, 30fps) |

> [!WARNING]
> **Privacy Limitation Notice**
> Local person segmentation cannot guarantee 100% concealment of confidential physical items under all lighting or motion conditions. Do not rely on background blur or virtual backgrounds as the sole safeguard for sensitive physical documents.

---

## 4. License & Dependency Inventory

| Component | Type | License | External Calls / Redistribution |
| :--- | :--- | :--- | :--- |
| `LocalPersonSegmenterBackend` | In-house TypeScript | MIT | Zero external CDN/model traffic |
| `ChromaKey` / `BackgroundBlur` / `VideoCompositor` | In-house TypeScript | MIT | Zero third-party dependencies |
| `public/backgrounds/*.webp` (12 files) | Original project-generated WebP assets | MIT | Commercial use & redistribution permitted |
| `src-tauri/src/backgrounds.rs` | In-house Rust (std + existing `serde`) | MIT | Zero new Cargo crates added |

---

## 5. Platform Verification Matrix

| Platform | Implementation | Verification Status in v0.5.0 |
| :--- | :--- | :--- |
| **Ubuntu Linux + Chromium (Playwright)** | Canvas 2D + `captureStream()` + WebRTC `replaceTrack()` | Automated CI E2E (including zero-external-request check) |
| **Windows / macOS / Linux Desktop (Tauri)** | WebView + Rust local `backgrounds.rs` | Rust unit tests run on 3-OS CI; physical camera FPS/CPU benchmarks not yet measured |
| **Chrome / Edge / Firefox / Safari / Mobile** | Standard Canvas 2D / `captureStream()` / IndexedDB | Cross-browser physical device QA & long-duration benchmarks not yet measured |
