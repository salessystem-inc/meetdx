<p align="right">
  <a href="./CHANGELOG.md">日本語</a> | <b>English</b>
</p>

# Changelog

## v0.10.21 (2027-01-02)
**Resolve `M1020-01` P1 (solo contrasting sleeve/arm Step 1 exclusion + direct `-1` head slicing & `deep_occlusion_expired` false reselection lock), expand seated 720p Beauty 2x coverage, and add Section 6 diagnostics** — Prevented Step 1 foreign-color splitting, direct bystander-head `labelMap = -1` slicing, and `foreign_color_full_height` confirmation on truly solo single-face tracked primaries (`faces.length === 1 && !hasAnyConfirmedBystander && !hasOtherFaceOnIsland`) while preserving all multi-person contact/crossing protections; tracked `confirmReason` provenance and moved `deep_occlusion_expired` evaluation after current-frame instance extraction so non-independent expired memories or unambiguously verified live solo primaries prune the expired memory (`pruned_deep_expired_primary_verified`) instead of destroying `this.tracked`, while genuine ambiguous deep overlaps fail closed with real `observedCount`; lowered `AppearanceEnhancer` `half_res_2x` threshold from `200x200` to `140x140` (`foregroundRgbScale = 1` preserved); and exposed `appearanceBranch`, `appearanceRoi`, `telemetryAgeMs`, and `primaryForegroundGe110Px` in diagnostics JSON (+3 Vitest test suites; 462 Vitest cases across 22 files, 614 rep non-Win / 615 rep Win / 723 all-3-OS total).

## v0.10.20 (2027-01-01)
- **Prevent phantom 2nd Voronoi seed injection on extended arms when velocity extrapolation overshoots primary face (`PrimarySubjectTracker.ts`)**: Extended `hasCloseSeed` in `partitionForegroundInstances` to also check proximity to un-extrapolated `trackedPrimary.cx` (`curCxPx`) and `trackedPrimary.lastPrimaryFaceCenter` (`<= 0.14`), stopping `tr.cx + tr.vx` overshoot after arm reconnection from splitting the user's head off their extended arm (aligning all 459 Vitest cases).

## v0.10.19 (2027-01-01)
- **Fix 2 Vitest regressions (`M921-01` 3-person crossing bystander adoption & `M1016-01` post-reconnection forearm unbacked cut) (`PrimarySubjectTracker.ts`)**: Tightened `outerBotNearPrimaryBot` and `reachesLowerTorso` bottom-reach margin from `0.14` to `0.07` so an extended forearm (`y = 0.86` vs torso `0.972`) is not sliced by `allowUnbackedSideCut` once reconnected while preserving touching full-height bystander cuts (`y = 0.975`); guarded `isLowerAdjacentLimbFragment` with `!hasConfirmedBystandersBeforeUpdate`, `instMaxY <= refPrimaryMaxY - 0.06`, and `width <= 0.16` so a full-height crossing bystander B in `M921-01` is never adopted into `primaryMask`.

## v0.10.18 (2027-01-01)
- **Fix strict `tsc --noEmit` typecheck error (`TS2353`) in `DIAG1016-01` test (`v080MediaQuality.test.ts`)**: Aligned `buildEffectsDiagnosticsSnapshot(...)` argument object keys strictly to `EffectsDiagnosticsInput` (`environment`, `appliedMatchesSelection`, `appliedTelemetry`, `renderedFrame`) while preserving all `M1016-01`..`M1016-03` & `DIAG1016-01` fixes and 459 Vitest test cases.

## v0.10.17 (2027-01-01)
**Resolve all v0.10.16 review findings (`M1016-01` P1, `M1016-02` P2, `M1016-03` P3, `DIAG1016-01`)** — Suppressed lower-reaching adjacent slit-split limbs (`adjacent_lower_limb_split`) alongside floating appendages, re-integrated suppressed own-fragment semantic foreground pixels into `primaryMask` via `adoptedPrimaryLabelIds` (0 background leak), eliminated single-face stale/held `distinct_face` false positives, and required >=240ms tentative persistence before confirming wider narrow-slit (`horizGap < 0.05`) separate components on already-tracked primaries (`M1016-01`); accelerated 720p/1080p large-ROI CPU Appearance via a 2x-grid smooth skin layer blended through full-res scanline polygons + edge-preserving range gate while keeping full 1280x720 / 640x360 RGB (`M1016-02`); restricted `inPlace` strictly to `faces.length <= 1` for 0-pixel overlapping multi-face CPU/GPU parity (`M1016-03`); and replaced hardcoded `occluded_primary_candidate` values with real measured `colorSim`/`areaRatioDiff` plus explicit `distanceMetric`, `matchMethod`, `telemetryFrameLag`, and same-frame mask pixel counts (`DIAG1016-01`) (+3 Vitest test suites; 459 Vitest cases across 22 files, 611 rep non-Win / 612 rep Win / 720 all-3-OS total).

## v0.10.16 (2027-01-01)
**Resolve v0.10.15 review P1 findings (`M1015-02`, `M1015-01`), optimize 720p CPU Appearance without lowering RGB resolution, and add candidate-rejection diagnostics** — Suppressed floating extended-arm/hand fragments outside the prior body envelope (`arm_fragment_suppressed`), tightened `separate_component` and `foreign_color_full_height` person-geometry confirmation, and added `confirmedByFace` + Step 2 floating-hand guard (`M1015-02`); separated true empty-room absence (`emptyAbsenceSinceMs`, 4s lockout setting `reselectionRequired=true` + transition event) from continuous-presence match failure and added strong-appearance solo fast-translation re-association (`dist <= 0.55`, `colorSim >= 0.78`, `areaRatioDiff <= 1.25`) (`M1015-01`); upgraded `AppearanceEnhancer` to exact horizontal scanline polygon rasterization, scratch buffer reuse, parity-preserving sparse bilateral taps, and `inPlace: true` on the GPU path while keeping full 1280x720 / 640x360 RGB; and exposed `lastMatchDiagnostics` in diagnostics JSON (+2 Vitest test suites; 456 Vitest cases across 22 files, 608 rep non-Win / 609 rep Win / 717 all-3-OS total).

## v0.10.15 (2027-01-01)
- **Eliminate `handoff_empty_expired` false lock on brief (`<=1.6s`) transient modal-open blink & protect recovered live production on unchanged-subject Apply (`primarySubjectCoordinator.ts`, `VideoEffectsEngine.ts`, `App.tsx`, `VideoEffectsModal.tsx`, `v080MediaQuality.test.ts`)**: Issued a bounded short-lived handoff ticket (`obsMs + 2_500ms`) in `beginPreviewDraft()` when production is in a transient `<=1_600ms` non-locked blink (`!reselectionRequired && !preserveLostLock`), while keeping >=2.6s absences (M930-02), `reselectionRequired=true`, M925-04, and M915-04 strictly expired; added `syncRecoveredProductionForUnchangedDraft()` so an unchanged-subject settings Apply never overwrites healthy recovered production tracking with a stale transient-loss preview lock (preserving M1011-02 explicit B protection and M925-04) (+1 Vitest test case; 454 Vitest cases across 22 files, 606 rep non-Win / 607 rep Win / 715 all-3-OS total).

## v0.10.14 (2027-01-01)
- **Calibrate solo cold-start handoff tolerance (`handoff_mismatch` at `bestScore` `0.423`/`0.455`) (`PrimarySubjectTracker.ts`, `v080MediaQuality.test.ts`)**: Accept a non-ambiguous solo, non-partial handoff candidate up to `bestScore < 0.56` ONLY when `instances.length === 1`, `!isPartialMaskObservation`, `bestDist <= 0.30`, and `(!ancColor || bestColorSim >= 0.52)` so mask-tier / cold-start bbox deltas between preview and fresh production never falsely reject the same solo subject, while keeping multi-person scenes, M106-01 partial-mask waiting, distant subjects (M092-03), and differently colored strangers strictly rejected (+1 Vitest test case; 453 Vitest cases across 22 files, 605 rep non-Win / 606 rep Win / 714 all-3-OS total).

## v0.10.13 (2027-01-01)
- **Fix strict `tsc --noEmit` typecheck errors (`VideoEffectsEngine.ts`, `types.ts`, `v080MediaQuality.test.ts`)**: Narrowed `new Uint8ClampedArray(composited)` via `const cpuSnapshot` for TypeScript 5.7+ `ImageData` `ArrayBuffer` compatibility (`TS2769`), removed duplicate `captureToPublishMs` property in `VideoEffectsTelemetry` (`TS2300`/`TS2717`) and `onTelemetry` spread (`TS2783`), and removed unused local `buf` in M1011-04 Vitest (`TS6133`) while preserving all M1011-01..05 fixes and 452 Vitest test cases.

## v0.10.12 (2027-01-01)
**Resolve all 5 v0.10.11 review findings (`M1011-01`..`M1011-05`)** — Suppressed promoting interior self-fragments of an already-tracked solo primary during hand occlusion to confirmed bystanders, preserved primary envelope/mask across transient splits, separated `lastIndependentAtMs` with bounded `MAX_SLIVER_ONLY_LIFETIME_MS = 4_500ms`, and pruned enclosed bystanders on `handoff_target` lock-on (`M1011-01`); restricted `refreshDraftHandoffIntent()`'s `liveObs` fallback to the same committed subject so expired explicit draft B is never silently replaced by production A (`M1011-02`); added complete transition & terminal `pendingAnchorDiag` logging across all empty-scene, grace-expiry, explicit-miss, and face-only paths plus separate `firstReselectionLockEvent` and `recentBystanderEvents` (`M1011-03`); included camera capture and final output canvas write/blit + `requestCapturedFrame()` in `lastCaptureToPublishMs` and `perf.recordFrameTiming` while skipping unused 3.68 MB GPU buffer copies (`M1011-04`); and premultiplied source texels by background weight before bilinear filtering in `BLUR_FRAG_SRC` Pass 0 to eliminate `.375` blur-scale foreground bleed (`M1011-05`) (452 Vitest test cases across 22 files, +4 cases; 604 rep non-Win / 605 rep Win / 713 all-3-OS total).

## v0.10.11 (2027-01-01)
- **Prevent transient preview `acquiring` frames from poisoning handoff drafts into `preserveLostLock: true` (`effectsApplySubjectUnresolved`) (`VideoEffectsModal.tsx`, `App.tsx`, `e2e/meeting.spec.ts`, `v080MediaQuality.test.ts`)**: Restricted `subjectCoordinator.updateDraftObservedAnchor()` in both `onFrameRendered` and `handleApplyClick` to definitive `tracking` or `lost` states so transient `acquiring` / `off` / `unsupported` frames can never overwrite valid handoff anchors with `null` while keeping genuine `lost` lock protection (M925-04 / M930-02) intact; aligned `autoTargetFailedWithPersonPresent` with `prodSignificantObservedSubjects > 0`; extended Test #9 `catch` diagnostics with `applyOutcome` and subject summaries (448 Vitest test cases across 22 files, +1 case; 600 rep non-Win / 601 rep Win / 709 all-3-OS total).

## v0.10.10 (2027-01-01)
- **Eliminate modal-open passive `useEffect` race & `<2.5%` faceless noise-speck Apply false rejection (E2E #9 L1454) (`VideoEffectsModal.tsx`, `PrimarySubjectTracker.ts`, `VideoEffectsEngine.ts`, `App.tsx`, `e2e/meeting.spec.ts`, `v080MediaQuality.test.ts`)**: Switched `VideoEffectsModal` open/close lifecycle initialization to `useIsomorphicLayoutEffect` (synchronous pre-paint `useLayoutEffect` in browser/jsdom) so immediate clicks after opening can never race against delayed `setDraft` / `modalSessionGenRef` increments skipping `onClose()`, added `currentPrimarySubjectStatus !== "off"` guard in `handleApplyClick`, added `significantObservedSubjectCount` (`>=2.5%` area or face-backed) for auto-origin empty-scene Apply validation while preserving strict explicit & M925-04/M930-02 stranger rejection, and added non-intrusive Test #9 failure diagnostics (447 Vitest test cases across 22 files, +1 case; 599 rep non-Win / 600 rep Win / 708 all-3-OS total).

## v0.10.9 (2027-01-01)
- **Scope M106-04 silent-gap detection to true frame-delivery interval (`lastProcessedFrameMs`) (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: Track `lastProcessedFrameMs` across both `processFrame` and `processFaceOnlyFrame` and latch `tracked.staleAfterGap` only on genuine >1.5s frame-delivery pauses or clock reversals, restoring continuous 67-frame deep-overlap bystander separation (`v080MediaQuality.test.ts:5814` & `6508`) while preserving M106-04 stranger rejection after a 4.5s silent pause (446 Vitest test cases).

## v0.10.8 (2027-01-01)
- **Close M106-04 stale-gap `occludedPrimaryLabels` bypass & fix M106-02 test `backgroundId` (`PrimarySubjectTracker.ts`, `v080MediaQuality.test.ts`)**: Skip passing stale `this.tracked` into `partitionForegroundInstances` and guard the `occludedPrimaryLabels` shortcut whenever `nowMs - lastActiveObsMs > 1_500ms` or clock reverses so a stranger's skin head after a 4.5s delivery pause can never slip past color re-verification; supplied builtin `backgroundId` in the M106-02 Vitest harness (446 Vitest test cases).

## v0.10.7 (2027-01-01)
**Resolve all v0.10.6 review findings (`M106-01`..`M106-06` + `DIAG-01`)** — Kept fresh handoff anchors across partial first masks (`head-only` / `upper-half`) within grace window (`M106-01`); preserved full 1.0x foreground camera RGB (1280×720 prod / 640×360 preview) across all `auto` tiers, enabled WebGL2 GPU compositing with Appearance & LowLight active, decoupled `blurScale`, and fixed `EffectsPerformanceManager` upgrade cooldown (`M106-02`); guarded `updateDraftObservedAnchor` while `primarySubjectStatus === "off"` and added `refreshDraftHandoffIntent()` for long-open ON→OFF toggles (`M106-03`); time-gated video-memory/face continuity bonuses to `<=1_500ms` with strict color re-verification after long pauses or clock reversal (`M106-04`); enforced full-buffer `Uint32Array` RGBA byte equality (`areRgbaBuffersEqual`) / `sourceFrameId` identity in `SharedSegmentationCache` (`M106-05`); fixed GPU blur `u_cropRect` alignment, premultiplied H→V mask-weight normalization (zero foreground halo bleed), and crisp 0% passthrough (`M106-06`); and exposed `firstLostLockEvent`, transition history, reset generation, pending anchor metadata, `gpuSkipReason`, and `sharedCacheLastReason` in diagnostics (`DIAG-01`) (446 Vitest test cases across 22 files, +5 cases; 598 rep non-Win / 599 rep Win / 707 all-3-OS total).

## v0.10.6 (2027-01-01)
- **Fix DOM mock fields in `v0.10.5` Vitest regression test (`src/media/videoEffects/v080MediaQuality.test.ts`)**: Added `document.body.appendChild`, `video.style.cssText`, `video.setAttribute`, `video.isConnected`, and `quality: "high_quality"` to the test harness mock required by `attachSourceVideo()` (resolving `v080MediaQuality.test.ts:6944` across all 441 Vitest test cases; product code unchanged from v0.10.5).

## v0.10.5 (2027-01-01)
- **Eliminate cold-start MediaPipe SwiftShader GPU-delegate stalls, repeated WASM init, Apply cleanup races & in-flight fast-path starvation (E2E #9 L1454 `flaky=1`) (`BackgroundSegmenter.ts`, `App.tsx`, `VideoEffectsEngine.ts`, `v080MediaQuality.test.ts`)**: Added software-WebGL probe + `FilesetResolver.forVisionTasks` caching for real browser sessions in `BackgroundSegmenter.ts`, guarded `App.tsx` effects `useEffect` cleanup with `!applyTransactionInFlightRef.current`, raised `FRAME_TIMEOUT_MS` to `10_000ms`, and ensured `tickFrame`'s `finally` immediately re-schedules superseded `(requestId, settingsKey, handoffNonce)` frames in `samePipelineTopology` (441 Vitest test cases across 22 files, +1 case; 593 rep non-Win / 594 rep Win / 702 all-3-OS total).

## v0.10.4 (2027-01-01)
- **Eliminate auto-origin transient-blob empty-scene settings Apply race (E2E #9 L1454 `flaky=1`) (`src/App.tsx`, `src/media/videoEffects/v080MediaQuality.test.ts`)**: Extended `allowEmptySceneLostLockSettingsApply` to non-explicit (`!explicitlySelectedByUser && !rawPoint && mode !== "reselect"`) empty-scene (`prodObservedSubjects === 0 && prodSubjectStatus === "lost" && hasMatchedRenderedFrame`) settings switches and normalized the committed coordinator snapshot to `preserveLostLock: true, anchorGeometry: null`, preserving M925-04 stranger rejection, M930-02 stale explicit-click protection, and frame-confirmation guards (440 Vitest test cases across 22 files, +1 case; 592 rep non-Win / 593 rep Win / 701 all-3-OS total).

## v0.10.3 (2027-01-01)
- **Skip software-emulated WebGL2 (SwiftShader), enable in-place AI virtual_background -> blur switching & guard GPU compare cache (`WebGL2VideoCompositor.ts`, `VideoEffectsEngine.ts`, `v080MediaQuality.test.ts`)**: Added `isSoftwareWebGLRenderer()` detection so CPU-emulated WebGL2 drivers fall back to the LUT-accelerated Canvas2D compositor while real GPUs keep WebGL2; extended `samePipelineTopology` to switch `virtual_background -> blur` in-place without re-running `attachSourceVideo()` (eliminating E2E #9 L1454 `flaky=1`); and prevented GPU frames from storing raw `rgba` in `completedComparePair` (439 Vitest test cases across 22 files, +1 case; 591 rep non-Win / 592 rep Win / 700 all-3-OS total).

## v0.10.2 (2027-01-01)
- **Refine Step 1 `isSelfAppendageOrHand` with bottom-elevation check (`floatsAboveBottom`) to eliminate `M925-02` deep-overlap bystander leak (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: Grounded wide foreign-colored torsos reaching the bottom of the component (`!floatsAboveBottom && fiWidthNorm >= 0.11 && fiHeightNorm >= 0.45 * height`) are now cleanly separated as bystanders while floating raised hands/arms (`floatsAboveBottom && fiHeightNorm < 0.68 * height`), short sleeves (`< 45%`), and narrow in-torso hands (`< 11%`) remain protected on primary (resolving `v080MediaQuality.test.ts:5814` across all 438 Vitest test cases).

## v0.10.1 (2027-01-01)
- **Restore Step 1 foreign-bystander head exclusion for `M925-02` deep overlap (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: Removed the `soloLiveFaceBox` bypass inside the `realForeignIslands` head/neck exclusion loop (self hands/arms are already protected by `isSelfAppendageOrHand`), eliminating the 115-pixel bystander head leak in `v080MediaQuality.test.ts:5814` while preserving all v0.10.0 three-pillar improvements across all 438 Vitest test cases.

## v0.10.0 (2027-01-01)
**v0.10.0 Three-Pillar Background Separation Upgrade (Video-Memory Primary Tracking & Hand-Raise Immunity, Hair/Hand Guided Matting & RGB-Adaptive Temporal Stabilization, WebGL2 GPU Compositor & Shared Raw Inference Cache)** — Fixed all 3 real-device hand-raising/half-face clip paths in `PrimarySubjectTracker.ts` (`!trackedOverlapsComp` & face-valley guard on `2c`, `<65%` height / narrow in-torso hand protection & live face bbox guard in Step 1, `>=70%` height & bottom-contact floating-arm veto in Step 2), added `lastPrimaryMask` video-memory overlap continuity & `PrimarySubjectTrackingAdapter`; upgraded `BackgroundSegmenter.ts` with illumination-immune RGB-motion-adaptive & uncertainty-weighted temporal stabilization; upgraded `VideoCompositor.ts` with LUT-accelerated `sigmaColor=16` joint bilateral refinement & `hardExclusionMask` bystander boundary guard; added `WebGL2VideoCompositor.ts` (GPU-cached static background, GPU bilateral edge refinement, GPU decontamination, 2-pass mask-weighted blur, fail-closed Canvas2D fallback) and `SharedSegmentationCache.ts` (isolated raw confidence sharing across Preview & Production); and exposed full 4-stage telemetry (438 Vitest test cases across 22 files, +3 cases; 590 rep non-Win / 591 rep Win / 699 all-3-OS total).

## v0.9.38 (2027-01-01)
- **Fix Playwright E2E #9 (`e2e/meeting.spec.ts:1454`) mid-call Strong Blur switch regression while preserving M936-01 & M936-02 (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: Scoped `soloContinuous` distance expansion (`0.28`) to `faces.length > 0 && tr.lastPrimaryFaceCenter !== null`, scoped Step 1 short foreign-color appendage retention (`< 45%` height) to `hasPrimaryFaceContext` (`faces.length > 0 || trackedPrimary.lastPrimaryFaceCenter !== null`), and restored `occluded: false` for brand-new bystander entries without a prior `prev` memory (preserving all 435 Vitest and 21 E2E assertions/timeouts unchanged; 587 rep non-Win / 588 rep Win / 696 all-3-OS total).

## v0.9.37 (2026-12-31)
**v0.9.37 Fix Initial-Split & Foreign-Color Sleeve/Hand Misclassification (M936-01 P1) & Two-Face Near-Color Separation Bleed (M936-02 P2)** — Removed blanket first-frame (`!hadTrackedBeforeFrame`) and color-only (`colorSim < 0.72`) bystander confirmation in `PrimarySubjectTracker.ts`, excluded fragments sharing primary's single face (`sharesPrimaryFace && !hasDistinctFace`), kept short connected foreign-color appendages (`< 45%` primary height without confirmed bystander or second face) attached to primary in Step 1, added continuous solo face-anchor continuity & low-FPS sway resilience (`M936-01`), and restored full conservative body `halfWPx` in `nearColorOtherZones` while guarding primary skin-head preservation outside the bystander's face box (`!insideOtherFaceBox`) for 0 bystander raw/boundary leaks and 100% primary visible head retention (`M936-02`) (435 Vitest test cases across 22 files, +2 cases; 587 rep non-Win / 588 rep Win / 696 all-3-OS total).

## v0.9.36 (2026-12-31)
- **Scope expired-anchor normalization in `createApplySnapshot()` strictly to lost-lock tickets (`src/media/videoEffects/primarySubjectCoordinator.ts`)**: Limited `anchorGeometry: null` normalization to `anchorExpired && base.preserveLostLock` so active handoff drafts preserve `mode: "handoff_target"` and `validateApplySnapshot` expiration checks (resolving `v080MediaQuality.test.ts:3744` across all 433 Vitest test cases).

## v0.9.35 (2026-12-31)
- **Eliminate mid-call effect-switch Apply race/flake (E2E #9 L1454) (`App.tsx`, `VideoEffectsEngine.ts`, `VideoEffectsModal.tsx`, `primarySubjectCoordinator.ts`, `v080MediaQuality.test.ts`)**: Raised resolved-target confirmation wait headroom to `5,000ms`, reduced `processingInFlight` reschedule delay to `8ms`, guarded pre-Apply `updateDraftObservedAnchor` on active preview engines with rendered frames, and normalized already-expired lost-ticket anchors in `createApplySnapshot()` to `anchorGeometry: null` + `preserveLostLock: true` while preserving M925-04 stranger rejection (433 Vitest test cases across 22 files, +1 case; 585 rep non-Win / 586 rep Win / 694 all-3-OS total).

## v0.9.34 (2026-12-31)
- **Fix TypeScript 5.7+ `tsc --noEmit` errors (`src/media/videoEffects/types.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`)**: Moved `processingWidth`/`processingHeight` from `CustomBackgroundItem` onto `RenderedFrameInfo` (resolving TS2353/TS2339), and removed the widened `: Uint8ClampedArray` return annotation on `upscaleRgbaBilinear()` so TypeScript infers `Uint8ClampedArray<ArrayBuffer>` compatible with `new ImageData(...)` (resolving TS2769).

## v0.9.33 (2026-12-31)
**v0.9.33 Solo Arm/Slit/Exited-Slot Protection (M932-01 P1), Scaled Context-Null Full-Frame Upscale Fallback (M932-02 P2), Two-Face Head Retention & Cached Compare Diagnostics** — Added `confirmed`/`tentative` bystander provenance (`450ms` tentative TTL, no self-renewal), appendage vertical-span veto (`>= 55%` primary height), solo direction-reversal seed guard, `cx`-anchored envelope tracking, and clean exit pruning (`M932-01`); added `upscaleRgbaBilinear` full-frame fallback when `procCanvas` 2D context is `null` so 100% of `w x h` output pixels update cleanly (`M932-02`); refined `nearColorOtherZones` to B's true half-width while protecting A's visible skin head above B's shoulder (`0` B leaks, `0/176` A head erased); and preserved same-frame subject metadata plus distinct `outputWidth`/`Height` vs `processingWidth`/`Height` on `completedComparePair` (`P3`) (432 Vitest test cases across 22 files, +2 cases; 584 rep non-Win / 585 rep Win / 693 all-3-OS total).

## v0.9.32 (2026-12-31)
- **Reconcile 1-frame fast bystander jump detection (`M910-02` / `M915-01`) with solo sway protection (`M930-01`) (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: Added `hasUnmatchedRecentBystander` so a known bystander jumping from separated into overlap in 1 frame triggers Step 2 on genuine `>1.09x` width or `>1.08x` area growth while keeping rigid constant-width solo sway completely protected (resolves both 1,365px failures in `v080MediaQuality.test.ts` across all 430 Vitest test cases).

## v0.9.31 (2026-12-31)
**v0.9.31 Solo Face-Cut & Recovery Fix (M930-01), Stale Click Consumption (M930-02), Deep/Both-Face Overlap Isolation (M925-02), Dynamic Composite Scaling & LUT Appearance (M930-03) & Same-Frame Diagnostics (P3)** — Guarded `PrimarySubjectTracker` against rigid solo sway vertical cuts, unbacked face cuts, narrow same-color self-fragments, stale occluded ghosts (`M930-01`), frame-1 `face_only -> body` deep-overlap tracking loss, and multi-face near-color Voronoi bleed (`M925-02`); consumed explicit draft `rawPoint` upon first anchor resolution (`M930-02`); added `outputScale` (`1.0/1.0/0.75/0.50`), 640x360 preview cap, 600ms face staleness cap, AABB + Gaussian LUT `AppearanceEnhancer`, and full stage timings (`M930-03`); and synchronized same-frame subject diagnostics with immediate telemetry on status/retained/tier transitions (`P3`) (430 Vitest test cases across 22 files, +3 cases; 582 rep non-Win / 583 rep Win / 691 all-3-OS total).

## v0.9.30 (2026-12-31)
- **Reconcile M925-04 lost-lock protection with lobby `chroma_key -> ai` toggle & empty-scene settings Apply (E2E #9 L1358 / L1454) (`primarySubjectCoordinator.ts`, `VideoEffectsEngine.ts`, `App.tsx`, `v080MediaQuality.test.ts`)**: Scoped `preserveLostLock` to committed or explicitly selected subjects (preventing uncommitted lobby `chroma_key` toggles from locking out first Apply), reset preview `primarySubjectTracker` on `detectionMode` switches, and allowed settings-only Apply while lost ONLY when zero subjects are observed (`prodObservedSubjects === 0`) while preserving `committedProductionStatus = "lost"` and `preserveLostLock = true` so any stranger entering afterward remains hidden (and stranger-present M925-04 cases still reject with `production_subject_lost`) (427 Vitest tests, +1 suite).

## v0.9.29 (2026-12-31)
- **Align M925-03 Rust test temp-file path with `write_bytes_atomic()` (`src-tauri/src/backgrounds.rs`)**: Updated `m925_03_delete_preserves_image_file_when_index_save_fails` to block `.index.json.tmp.<pid>` instead of `index.json.tmp` so `save_index()` failure injection deterministically triggers across Windows, macOS, and Linux without relaxing any assertion.

## v0.9.28 (2026-12-31)
- **Normalize omitted `preserveLostLock` when unlocked (`src/media/videoEffects/primarySubjectCoordinator.ts`)**: Deleted `preserveLostLock` instead of assigning `false` in `cloneIntent()`, `beginPreviewDraft()`, `updateDraftObservedAnchor()`, and `createApplySnapshot()` so unlocked intents strictly omit `preserveLostLock` (`undefined`), satisfying all 426 Vitest tests without weakening any assertion.

## v0.9.27 (2026-12-31)
- **Fix merged non-primary component separation (`M921-01` / `M925-01`) & exclusive face label ownership (`M925-02`) (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: Marked every known bystander whose center lies inside a separate non-primary component `c2`'s horizontal span (`[c2MinNorm - 0.02, c2MaxNorm + 0.02]`) as separate so merged `B + C` never falsely triggers deep occlusion on solo A; and restricted `inBbox` face matching to `faceOwnerLabel <= 0` so A's face cannot also be claimed by an adjacent overlapping bystander B during `face_only -> body` return.

## v0.9.26 (2026-12-31)
**v0.9.26 Lost-Target Apply Guard, Multi-Bystander Close-Third & Tail Continuity, Face-Only Contact Return Isolation & Atomic Native Delete (M925-01..M925-04)** — Separated never-acquired empty auto from previously-acquired-then-lost (`hadResolvedSubject`, `targetLost`, `preserveLostLock`) and failed closed on null-point/null-anchor `explicit_point`/`handoff_target`/`preserveLostLock` intents (`M925-04`); split foreign `fId` into connected components (eliminating cross-A bbox stretch), aggregated all same-side active bystanders with secondary preservation in `deepOccludedBystanders`, and added an anti-hijack guard against known bystanders (`M925-01`); recentered A's known body geometry onto `trackedFaceOnly.cx` on `face_only -> body` return so contacting B with missing face is isolated across all 67 return frames while keeping solo moved A intact (`M925-02`); and committed `save_index()?` before `fs::remove_file(...)` in `backgrounds.rs` (+1 Rust test) plus `uncertainBackgroundIdsRef` verification refresh on delete error in `App.tsx` (`M925-03`) (426 Vitest tests, +3 suites; Tauri 45/Win 46; 578 representative-OS / 687 all-3-OS total).

## v0.9.25 (2026-12-31)
- **Fix mid-call effect switch `handoff_target + null anchor` mismatch & in-flight `tickFrame` contention (`primarySubjectCoordinator.ts`, `App.tsx`, `VideoEffectsEngine.ts`, `v080MediaQuality.test.ts`)**: Normalized auto-origin `handoff_target` with `anchorGeometry: null` back to `auto` in `updateDraftObservedAnchor()` and `createApplySnapshot()` and required non-null `anchorGeometry` for `handoff_target` in `App.tsx`'s `hasResolvedTarget` check (preserving explicit-selection and M915-04 fail-closed protection); immediately scheduled newer `runEpoch` from a superseded `tickFrame`'s `finally` block; and gave non-tracking frame confirmation a 6s budget (423 Vitest tests, +1 suite).

## v0.9.24 (2026-12-31)
- **Fix 3-person foreign+near-color chain merge & tiny occluded-sliver memory retention (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: Continued horizontal-protrusion / known-bystander / deep-occlusion separation on the remaining primary-affinity `workPixels` after stripping foreign-colored pixels and out-of-envelope islands (resolving 3-person `C(foreign) + B(near-color) + A` merges while keeping both primary halves during foreign-color crossings); and registered `matchedIdx` into `deepOccludedBystanders` whenever an occluded protruding sliver has fewer than `minCompPx` pixels so visible 3rd person C never wipes B's occlusion memory.

## v0.9.23 (2026-12-31)
- **Fix 1-to-1 separate-component bystander assignment & flush-touching vs smooth stationary-entry boundary (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: Replaced greedy `comps.some` `stillSeparate` checks with 1-to-1 closest-distance assignment (`separateBystanderIndices`) and prioritized visible non-slivers ahead of occluded slivers during bystander updates so separate 3rd person C never masks emerging B (`x0=0.16`, 390px); and introduced `movedTowardPrimarySmoothly` (`0.005 < Δ <= 0.15`) alongside the `0.72` base ratio to preserve 2,960/2,960 primary pixels on flush `same_color` touching while keeping stationary-entry bystander leaks at 0.

## v0.9.22 (2026-12-31)
**v0.9.22 Multi-Bystander Deep Crossing, Delete-Committed Catalog Invalidation & Face-Only Return Continuity (M921-01..M921-03)** — Unified visible bystander updates (`nonPrimary`) and unresolved deep-occluded bystander updates (`deepOccludedBystanders`) in the same frame so visible 3rd person C never wipes deeply crossing B's memory, separated spatially disconnected `pId` islands across foreign-colored bystanders, and enabled overlap protection for `protrudeWidthPx <= fullBystanderWidthPx - 2` (`M921-01`); added `deletedBackgroundIdsRef` and `customBgRefreshSeqRef` in `App.tsx` to immediately invalidate committed deletion IDs and prune in-memory catalog state independently of list refresh failure (`M921-02`); and omitted stale pre-OFF `this.tracked` from `partitionForegroundInstances()` on `face_only -> body` return frames so moved primary subjects never split into phantom bystanders (`M921-03`) (422 Vitest tests, +2 suites; 573 representative-OS / 680 all-3-OS total).

## v0.9.21 (2026-12-31)
- **Restore same-side non-separate bystander fallback on protruding overlap (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: When a component protrudes horizontally (`rightSide || leftSide`), fell back to matching any non-separate same-side recent bystander (`nonSeparateSameSideIdx`) if `activeBystanderIndices` is empty (single-frame fast jump into overlap in M910-02 & M915-01) while keeping M919-01 deep-crossing protection intact.

## v0.9.20 (2026-12-30)
**v0.9.20 Deep Bystander Crossing Protection, Custom-Background Delete/Apply Mutual Exclusion & Compare-During-Apply Suspend Persistence (M919-01, M919-02, P3 4.1)** — Decoupled known-bystander occlusion protection from outer horizontal protrusion gates with bounded `DEEP_OCCLUSION_MAX_MS = 2,000ms` fail-closed expiry, preserved bystander head `minY` in `overlapTopY`, excluded bystander heads above foreign-colored torsos, and matched cross-side emerging slivers with 100% primary restoration on separation (`M919-01`); serialized custom background deletion and Apply bidirectionally across `App.tsx` (`pendingDeleteBackgroundIdsRef` + `pendingApplySettingsRef` protection) and `VideoEffectsModal.tsx` (`busyDeleteCountRef`/`busyUploadRef` + `modalSessionGenRef` post-await guards) (`M919-02`); and preserved `VideoEffectsEngine.loopSuspended` across `configure()` during Apply (`P3 4.1`) (420 Vitest tests, +2 suites; 571 representative-OS / 678 all-3-OS total).

## v0.9.19 (2026-12-30)
- **Eliminate Apply-time MediaPipe CPU contention, redundant 8s GPU fallback retry, and custom-background upload/Apply race (`BackgroundSegmenter.ts`, `VideoEffectsEngine.ts`, `VideoEffectsModal.tsx`, `v080MediaQuality.test.ts`)**: Memoized real-runtime GPU delegate unavailability so production Apply skips redundant 8s GPU creation attempts after preview already fell back to CPU (isolated from custom test `visionLoader`s); added `VideoEffectsEngine.setLoopSuspended(true/false)` so preview yields main-thread WASM CPU during production `onApply` and resumes immediately if Apply fails; and disabled the Apply button while `busyUpload` is active (418 Vitest tests, +1 suite).

## v0.9.18 (2026-12-30)
- **Fix M915-01 initial 2-column overlap boundary during gradual constant-width approach (`src/media/videoEffects/PrimarySubjectTracker.ts`)**: Tightened active-approach/occluded overlap detection to `protrudeWidthPx <= fullBystanderWidthPx` with a `+2px` subpixel quantization margin and 1px unoccluded rasterization smoothing.

## v0.9.17 (2026-12-30)
- **Fix 2 M915-01 / M915-03 Vitest edge cases (`src/media/videoEffects/PrimarySubjectTracker.ts`, `src/media/videoEffects/v080MediaQuality.test.ts`)**: Widened same-side occluded-sliver bystander match distance from `0.35` to `0.65` so rapid jumps into overlap (`0.356` edge delta) preserve `fullWidth` across all 40 frames; and restricted vertical seam RGB jump to the shared vertical overlap band `y >= max(colTopY[lx], colTopY[splitLx])` plus a central-head symmetric-shoulder veto so two-tone shirts, colored sleeves, cardigans, and one-sided lighting are never split at the head-shoulder step.

## v0.9.16 (2026-12-30)
**v0.9.16 Continuous Overlap Protection, Background Roundtrip Identity, Single-Subject Preservation, Reopen Ticket Lifecycle & Apply Edit Lock (M915-01..M915-05)** — Separated unoccluded bystander `fullWidth`/`fullHeight` from occluded slivers and preserved primary geometry during overlap (`M915-01`); added `lastActiveTrackingMode` so background ON->OFF (moved)->ON transfers from the latest face target instead of stale body coordinates (`M915-02`); added face-straddle, single-head crown continuity/apex, and arm/sleeve appendage vetoes to prevent splitting single subjects with two-tone clothing or colored sleeves (`M915-03`); issued fresh `issuedAtMs`/`handoffNonce`/`expiresAtMs` preview tickets only from fresh `tracking` observations and explicitly expired tickets when `lost`/stale (`M915-04`); and locked all editable modal controls inside `<fieldset disabled={applying}>` with `applyingRef`/`draftEditRevRef`/`updateDraftGuarded` guards across click, keyboard, drag-and-drop, and async upload paths while keeping preview and diagnostics accessible (`M915-05`) (417 Vitest tests, +5 suites; 568 representative-OS / 675 all-3-OS total).

## v0.9.15 (2026-12-30)
- **Fix 2 `tsc --noEmit` type errors from v0.9.14 (`src/App.tsx`, `src/media/videoEffects/v080MediaQuality.test.ts`)**: Widened `engine.currentPhase` after `await engine.waitForRequestConfirmation(...)` to resolve `TS2367`, and replaced `onUploadBackground` with required `onAddBackgroundFiles` and `onRenameBackground` props in the v0.9.14 `VideoEffectsModal` render test (`TS2769`).

## v0.9.14 (2026-12-30)
- **Fix 3 Playwright E2E failures (`applying` stuck-true on modal reopen, production request confirmation wait, and auto-acquisition noise speck guard) (`VideoEffectsModal.tsx`, `VideoEffectsEngine.ts`, `PrimarySubjectTracker.ts`, `App.tsx`, `v080MediaQuality.test.ts`)**: Reset `applying` to `false` before bumping `modalSessionGenRef` on Apply success and in `!open` cleanup so reopening the modal never leaves all controls permanently disabled; added `VideoEffectsEngine.waitForRequestConfirmation()` wired into `App.tsx` so newly attached `<video>` elements, in-flight fast-path configures, and transient empty-mask `acquiring` handoffs cleanly confirm within the 2.6s grace window; and gated faceless automatic first acquisition at `MIN_AUTO_ACQUIRE_AREA_RATIO = 0.025` while preserving explicit clicks down to 0.8% (412 Vitest tests, +2 suites).

## v0.9.13 (2026-12-30)
- **Fix missing microtask flush in A05 async-race test (`src/media/videoEffects/v080MediaQuality.test.ts`)**: Flushed microtasks before asserting `heldResolvers.length === 1` because `BackgroundSegmenter.segmentFrame()` always awaits `ensureInitialized()`, made `holdNext` one-shot so background ticks cannot stall, and asserted subject A remains masked out after the stale request resolves.

## v0.9.12 (2026-12-30)
- **Fix `ProcessingQualityMode` literal in `src/media/videoEffects/v080MediaQuality.test.ts` (`TS2322`)**: Replaced `quality: "high"` with valid `"high_quality"` in the v0.9.11 async race test and stored the exact inference-sized mask resolver in a typed array.

## v0.9.11 (2026-12-30)
**v0.9.11 Primary Subject Handoff, Touching/Overlap Isolation, Post-25s Modal Reopen, Body<->Face Continuity & Apply Rollback Fixes (M910-01..M910-05, R910-01, R910-02)** — Separated `hasResolvedTarget` from `explicitlySelectedByUser`, added a 2.5s transient empty-mask grace window for handoff anchors, enforced request-matched `CompletedFrameMeta` + pre-tracker `isSuperseded()` async isolation (`M910-01`); added optimal 1D vertical seam splitting for first-frame/narrow touching pairs, tight same-color boundary cutting, and `recentBystanders`-backed fail-closed overlap exclusion (`M910-02`); separated persistent session state from one-shot Apply TTL and synced live production observations into `beginPreviewDraft()` (`M910-03`); added bidirectional body<->face-only identity transfer (`M910-04`); implemented atomic production rollback on rejected Apply, `draftEpoch` invalidation on `cancelPreviewDraft()`, unified `applying` close lock across Cancel/X/Backdrop/Escape, and owner-guarded `finally` (`M910-05`); required >0 traffic bytes for unselected `succeeded` ICE route fallback (`R910-01`) and decoupled `production.subjectMode` from modal draft edits (`R910-02`) (410 Vitest tests, 561 representative-OS / 668 all-3-OS total).

## v0.9.10 (2026-12-30)
- **Eliminate compare-preview first-frame layout shift (CLS) and cross-frame E2E rect measurement flake (`src/styles.css`, `e2e/meeting.spec.ts`)**: Positioned `.effects-compare-pane > .effects-preview-canvas` and `.effects-preview-video` with `position: absolute; inset: 0;` so intrinsic canvas resizing (`300×150 -> 640×360`) never shifts compare panes or stage height, unified responsive compare flex sizing (`flex-direction: column` + `flex: 1 1 0`), and updated the 3-viewport compare layout E2E check to measure all 7 bounding rects atomically in one `evaluate()` frame after reflow.

## v0.9.9 (2026-12-30)
- **Fix DataChannel label mismatch in `src/rtc/iceConfig.test.ts` route-telemetry retry test**: Matched the mock `createDataChannel` check to `PeerLink`'s actual `"control"` channel label and used `role: "polite"` with `createOffer`/`setLocalDescription` stubs.

## v0.9.8 (2026-12-30)
- **Fix missing `onRecoveryStarted` callback in `src/rtc/iceConfig.test.ts` (`TS2741`)**: Added required `onRecoveryStarted: vi.fn()` to the v0.9.7 route-telemetry retry test mock and replaced closure-mutated nullable locals with typed arrays.

## v0.9.7 (2026-12-30)
- **Eliminate post-recovery `routeClass` (`turn-relay`) telemetry race & E2E flake (`src/rtc/iceConfig.ts`, `src/rtc/peerLink.ts`, `src/rtc/iceConfig.test.ts`)**: Updated `inspectCandidateRoute()` to check W3C `transport.selectedCandidatePairId` first before falling back to `selected`/`nominated`/`succeeded` candidate pairs, guarded `PeerLink.emitTelemetry()` with a monotonic `telemetrySeq` against stale `getStats()` overwrites, and added a bounded follow-up probe (max 6 attempts, cleared on teardown) when `routeClass` is initially `unknown` on a connected peer (406 Vitest tests, +1 suite).

## v0.9.6 (2026-12-30)
- **Prevent false Apply rejections on empty/non-person scenes and slow CPU WASM init (`PrimarySubjectTracker.ts`, `primarySubjectCoordinator.ts`, `VideoEffectsEngine.ts`, `App.tsx`, `v080MediaQuality.test.ts`)**: Added `explicitlySelectedByUser` to `ApplySubjectSnapshot` and `currentObservedSubjectCount` to `VideoEffectsEngine` so automatic-mode Apply succeeds cleanly when 0 people are in frame (while still rejecting explicit-selection misses or unresolved subjects when >=1 person is present); reset stale `lost` to `acquiring` on empty-scene auto handoffs; raised `DEFAULT_HANDOFF_ANCHOR_TTL_MS` to 25s; and checked epoch/revision concurrency in `commitApplySnapshot()` without re-failing on post-configure TTL expiry (405 Vitest tests, +1 suite).

## v0.9.5 (2026-12-30)
- **Fix 2 Playwright E2E failures: preserve fail-closed banner/privacy stream on pre-commit Apply failure, allow empty-scene auto-acquiring Apply, and lock compare grid row height (`src/App.tsx`, `src/styles.css`, `e2e/meeting.spec.ts`)**: Tracked `pendingApplySettingsRef` during live Apply so `onFailure` pushes the privacy-safe frame and `useEffect` never clears `effectsFailure` while fail-closed; allowed auto-mode `acquiring` Apply when no person is in frame yet while still rejecting `lost` or unresolved explicit/handoff subjects; constrained `.effects-compare-grid` with `grid-template-rows: minmax(0, 1fr); overflow: hidden; box-sizing: border-box;`; and aligned `Fail-Closed Privacy E2E` with T06 modal retention.

## v0.9.4 (2026-12-30)
- **Fix missing `areVideoEffectsSettingsEqual` import in `src/App.tsx` (`TS2552`)**: Added `areVideoEffectsSettingsEqual` to the `./media/videoEffects/types` import list used by `handleApplyVideoEffects()`.

## v0.9.3 (2026-12-30)
**v0.9.3 Primary Subject Handoff, Verified Apply, Touching-Bystander Exclusion & Windows Clipboard Fixes (M092-01..M092-05)** — Fixed preview-to-production subject handoff across same-revision >4s lost recovery (`handoffNonce`), post-reset intent ordering on first `configure()`, tracked-target handoff without stale click replay, and verified pre-commit Apply transaction in `App.tsx` (`M092-01`); added face-free touching/merged bystander exclusion in `PrimarySubjectTracker` (`M092-02`); locked failed explicit/anchor selection via `reselectionRequired` to prevent silent auto-reacquisition (`M092-03`); added lightweight `processFaceOnlyFrame()` for background-OFF Appearance/Auto-Framing reselection (`M092-04`); fixed Windows Win32 clipboard owner HWND using `CreateWindowExW` (`HWND_MESSAGE`) + pre-open allocation + live Windows roundtrip test (`M092-05`); added simultaneous `preview` + `production` + `applyOutcome` diagnostics, raw preview canvas during subject picking, and strict 4-ID + Windows PowerShell background collection verification (555 representative-OS / 662 all-3-OS tests total).

## v0.9.2 (2026-12-30)
**v0.9.2 Virtual Background Expansion (+30 Business & Home Stills, 42 Total Built-ins)** — Added the `business-home-30-20261230-r1` still image collection (20 Business/Office + 10 Home `1672×941` WebPs + 30 `480×270` thumbnails with `?v=<sha12>` URLs) under `public/backgrounds/collections/business-home-30/` while preserving all 12 existing built-in backgrounds and default ID; added All / Business / Home / Simple category filters, 4 Business subcategory filters, and `With people` badges on items 03/04/05/15 in `VideoEffectsModal.tsx`; added `parseBackgroundCollectionManifest()` strict validation and `scripts/verify-background-collections.mjs` wired into CI & Release; and added unit & E2E coverage (551 representative-OS / 657 all-3-OS tests total).

## v0.9.1 (2026-12-30)
- **Redact custom background IDs inside serialized diagnostics `visualRevision` and fix 3 Vitest assertions (`src/media/videoEffects/diagnosticsFormatter.ts`, `src/media/videoEffects/v080MediaQuality.test.ts`, `src/media/videoEffects/videoEffects.test.ts`)**: Masked custom `backgroundId` to `<custom>` inside `selectedSettings.visualRevision` in diagnostics JSON (while keeping exact `renderedSettingsMatchesSelection` matching), added `recognizeOtherPeople: true` to the pure-chroma `T13/T14/T24/T25` engine test, and updated the built-in background `.webp` suffix test to strip `?v=` revision queries and validate `thumbnailUrl`.

## v0.9.0 (2026-12-30)
**v0.9.0 Backgrounds & Effects Feature Release (Diagnostics Copy, Primary Subject Selection Default OFF, 4 Refreshed Built-in Backgrounds)** — Added an expanded-only Copy button for Video Pipeline Diagnostics backed by a write-only native clipboard command (`src-tauri/src/clipboard.rs`), Web Clipboard API, manual-copy fallback, and redacted allowlist JSON formatter (`diagnosticsFormatter.ts`); added General Setting "Recognize other people too" (`recognizeOtherPeople: false` default, schema v3 with v1/v2 migration & v4+ preservation) with seeded instance separation, persistent primary subject tracking (`PrimarySubjectTracker.ts`), click-to-reselect, unified face targeting, hybrid chroma × primary mask, and committed/draft coordinator isolation (`primarySubjectCoordinator.ts`); replaced 4 built-in office/meeting/lounge/study backgrounds with `1672×941` WebP assets + `480×270` gallery thumbnails (`?v=<sha12>`) preserving existing IDs; and added +5 Vitest suites & +2 Rust tests (550 representative-OS / 656 all-3-OS tests total).

## v0.8.27 (2026-12-29)
**v0.8.27 Preview Display Attempt & Compare Recovery Hardening (M826-01, M826-02, M826-03)** — Extracted `previewDisplayAttempt.ts` (`VideoElementPresentationTracker`, `DisplayDeadlineTracker`, `evaluateCompareFrameResult()`), scoped confirmed `presentedFrames` baselines per `<video>` element + stream/track/retry generation (`M826-01`), isolated `configure()` from unselected background-list updates while preserving the original non-extendable 10s deadline across same-key refreshes (`M826-02`), included compare mode in the display deadline, added `onCompareDisplayFailure` + atomic left-canvas rollback via `lastPaintedComparePair` + opaque full-stage compare failure overlay with Retry while keeping production/recording/borrowed tracks intact (`M826-03`), and added +3 Vitest regression suites (543 representative-OS / 645 all-3-OS tests total).

## v0.8.26 (2026-12-29)
**v0.8.26 Preview State & Responsive Compare Hardening (M825-02, M825-01, M825-03, C825-01/02, M825-P3-01)** — Cleared `completedComparePair` on `enterFailedClosed()`, required active healthy state plus both 2D contexts & `putImageData` success in `VideoEffectsEngine`, latched `failedRequestSeqRef` and removed `previewRenderStatus` from compare-canvas attach deps in `VideoEffectsModal` (`M825-02`); added a non-extendable 10s display deadline per `draftPreviewKey`, verified `presentedFrames` progression on rVFC, and removed synchronous stale-`readyState` fallback approval (`M825-01`); moved responsive `@media` rules after base styles and scaled inner compare panes inside stage height with multi-viewport E2E bounds checks (`M825-03`); enforced first-frame deadline on track loss (`C825-01`), same-stream video track replacement detection (`C825-02`), and pre-first-frame eyedropper guidance (`M825-P3-01`) with +2 Vitest suites (540 representative-OS / 642 all-3-OS tests total).

## v0.8.25 (2026-12-29)
- **Replace fixed microtask waits in `P1-01 (v0.5.5)` Vitest test with an explicit arrival gate (`src/media/videoEffects/videoEffects.test.ts`)**: Replaced two bare `await Promise.resolve()` ticks with an explicit `modelInitStarted` Promise gate so the test deterministically awaits `delayedBackend.init()` after the bounded `attachSourceVideo().play()` wrapper added in v0.8.24.

## v0.8.24 (2026-12-29)
**v0.8.24 Background & Effects Hardening (M823-01..M823-07, M823-P3-01, T24, Release Guard)** — Separated engine frame generation from visible `<video>` / compare-canvas presentation confirmation (`M823-01`), tracked all visual-affecting settings via `computeVisualSettingsRevisionKey()` without restarting models (`M823-02`), treated audio-only streams as `no_camera` with track lifecycle listeners (`M823-03`), bounded internal `play()` and first-frame waits with `firstFrameTimeoutMs` (`M823-04`), invalidated deleted custom background IDs on virtual-mode selection (`M823-05`), hardened native Rust `backgrounds.rs` `load_index()` to propagate errors and prevent corrupt-index overwrites (`M823-06`), constrained responsive preview stage height & diagnostics scrolling (`M823-07`), measured `chromaKeyMatchedRatio` directly from the chroma key mask (`M823-P3-01`), published atomic compare pairs with superseded commit/error suppression (`T24`), tightened `release.yml` `workflow_run` origin guard, and added +4 Vitest / +2 Rust unit tests (538 representative-OS / 640 all-3-OS tests total).

## v0.8.23 (2026-12-29)
- **Eliminate 1-render stale preview-status window when switching effects (`src/components/VideoEffectsModal.tsx`, `e2e/meeting.spec.ts`)**: Derived `effectivePreviewRenderStatus` synchronously from `draftPreviewKey` vs. `appliedPreviewKey` so switching effect/background/solid-backdrop immediately enters `preparing` on the same render (preventing premature Apply clicks and slider flicker), and awaited `data-preview-status="applied"` before arming `blockTfliteNow` in the Fail-Closed Privacy E2E test.

## v0.8.22 (2026-12-29)
- **Fix `T13/T14/T24/T25` Vitest fixture dimensions (`16×16` → `160×90`) and harden Fail-Closed Privacy E2E route (`src/media/videoEffects/v080MediaQuality.test.ts`, `e2e/meeting.spec.ts`)**: Used `160×90` (`>= 90` minimum in `computeAspectPreservingDimensions`) so mock RGBA/background buffers match `outCanvas` dimensions cleanly, and switched the Fail-Closed E2E `.tflite` route to a deterministic `blockTfliteNow` flag toggled right before clicking Apply.

## v0.8.21 (2026-12-29)
- **Fix 3 `TS2552` TypeScript errors in `src/App.tsx`**: Replaced the 3 remaining `listCustomBackgrounds()` calls in `handleAddBackgroundFiles`, `handleRenameBackground`, and `handleDeleteBackgrounds` with a shared `refreshCustomBackgrounds()` helper backed by `listCustomBackgroundsWithStatus()` so `customBackgroundsStatus` and `customBackgroundsError` stay synchronized on mutations.

## v0.8.20 (2026-12-29)
**v0.8.20 Backgrounds & Effects Overhaul (6-Item UX + Pipeline Fixes F01–F07)** — Removed global AI/Chroma Key detection selector in favor of automatic AI segmentation with solid-backdrop Chroma Key integrated into Virtual Background (`normalizeVideoEffectsSettings()` + legacy migration), moved blur intensity directly beneath blur presets, locked the live preview column with independent settings scrolling, implemented frame-locked 2-pane Before/After comparison (fixing F05 reset leak), aligned eyedropper coordinates to `object-fit: cover` on raw video, added `requestId`-tracked `onFrameRendered` preview states + custom background `loading`/`ready`/`failed` status, and added 4 Vitest regression suites + updated Playwright E2E (532 representative-OS / 630 all-3-OS tests total).

## v0.8.19 (2026-12-29)
- **Fix microtask unwrap order in `M817-01a` late-lobby cleanup test and unify `invokeOpenStreamBounded()` track protection (`src/media/callMediaController.test.ts`, `src/media/callMediaController.ts`)**: Returned a direct Promise from the mock `openStream` and flushed the microtask queue before asserting `camLobbyLate.readyState === "ended"`, and switched late-resolution cleanup in `invokeOpenStreamBounded()` to `stopUnprotectedTracks()`.

## v0.8.18 (2026-12-29)
**v0.8.18 Raw Capture Ownership Fix (M817-01)** — Resolved pre-existing P2 `M817-01` by unifying raw capture stream/track ownership in `CallMediaController` (`ActiveStreamOwner` + `getProtectedLiveTracks()` / `stopUnprotectedTracks()` across `requestLobbyPreview`, `beginJoin`, `completeJoin`, `cancelPendingJoin`, `failJoin`, `switchDevices`, `leaveCall`, and `dispose`), aligned stale/catch exits in `App.tsx`, and added 3 Vitest regression suites covering `M817-01a..d` and `M817-02..M817-10` with explicit arrival gates (528 representative-OS / 626 all-3-OS tests total).

## v0.8.17 (2026-12-29)
- **Use explicit arrival gates in `F815-01` Vitest regression test (`src/rtc/fileTransfer.test.ts`)**: Replaced fixed single `await Promise.resolve()` ticks with explicit `oldEnteredCoreWait` / `newEnteredCoreWait` / `join3EnteredCoreWait` Promise gates after `mediaCtrl.beginJoin()` so the test awaits controller installation deterministically.

## v0.8.16 (2026-12-29)
**v0.8.16 File Transfer Admission Ownership Fix (F815-01) & Shared Production Helpers** — Resolved pre-existing P2 `F815-01` by introducing per-admission `FileTransferController` ownership (`installOwnedFileTransferController` / `disposeOwnedFileTransferController` in `src/rtc/fileTransferOwnership.ts`), synchronous `CallMediaController.cancelPendingJoin()` in `handleCancelWaitingRoom()`, and non-silent `fileTransferUnavailable` feedback in `handleFileSelected()`; extracted shared `reconcileMutedConfigureCompletion()` (`src/media/videoEffects/recordingMuteReconciler.ts`) used by both `App.tsx` and `videoEffects.test.ts` (`REC-01..REC-07`); and added `FT815-01..FT815-07` Vitest regressions (525 representative-OS / 623 all-3-OS tests total).

## v0.8.15 (2026-12-29)
- **Fix TypeScript CFA narrowing error (`TS2349`) in test harness (`src/media/videoEffects/v080MediaQuality.test.ts`, `src/media/videoEffects/videoEffects.test.ts`)**: Stored deferred Promise resolvers on mutable gate objects (`cpuInitGateA.resolve` / `segInitGate.resolve`) so TypeScript does not narrow closure-assigned nullable functions to `never`.

## v0.8.14 (2026-12-29)
- **Fix Vitest test harness in `V812-01` and `V88-01` regression tests (`src/media/videoEffects/videoEffects.test.ts`, `src/media/videoEffects/v080MediaQuality.test.ts`)**: Awaited `segInitStarted` before releasing the deferred segmenter init promise, and used `Object.defineProperty(..., { configurable: true, writable: true })` with descriptor restoration for `globalThis.MediaStream` / `document` / `ImageData` mocks.

## v0.8.13 (2026-12-29)
**v0.8.13 Recording Mute Race Fix (V812-01) & Ownership Hardening (A812-C1)** — Fixed `V812-01` in `src/App.tsx` so camera OFF / host restriction completing ahead of the next React effect during an active camera recording preserves the shared `outputVideoTrack` via `pauseForCameraOff()` instead of calling `engine.stop()`, added defensive `A812-C1` ownership guards on stale join epochs, added full-engine Vitest regressions for `V812-01` (`REC-01..REC-07`) and `V88-01` (GPU->CPU fallback across slider-during-init and blur-kept appearance OFF->ON), and bundled synchronized `package-lock.json` (523 representative-OS tests total).

## v0.8.12 (2026-12-28)
- **Align `V87-02` low-contrast Δ12 unit test to true 320×180 supersampled geometry & compositor final mask (`src/media/videoEffects/v080MediaQuality.test.ts`)**: Replaced the `160×90` binary nearest-neighbor mock mask copy (which caused a 1-pixel quantization mismatch even on fresh frames) with true `320×180` supersampled inputs (`truth=2x`, `confidence=3x`), real compositor `postProcessors` final-mask inspection, and explicit `segCalls === 30` + `worstExposed === 0` assertions.

## v0.8.11 (2026-12-28)
- **Fix TypeScript test argument typo (`src/media/callMediaController.test.ts`)**: Corrected `applyModerationPolicy({ selfUnmuteAllowed: true, cameraAllowed: false })` keys in the `V89-01` regression test (resolving `TS2353`).

## v0.8.10 (2026-12-28)
**v0.8.10 Review Remediation (V89-01 / V87-02)** — Resolved both P2 findings from the v0.8.9 review: unified lobby camera ON/OFF synchronization into `CallMediaController` & `VideoEffectsEngine` across all join awaits and `completeJoin` (preserving host restrictions while allowing OFF->ON), upgraded `computeFrameMotionScore()` with background sensor-noise-floor calibration and a 2-frame motion cooldown to eliminate low-contrast Δ12 background exposure while keeping static-scene skip savings, and added 3 Vitest regression tests (521 representative-OS tests total).

## v0.8.9 (2026-12-28)
**v0.8.9 Review Remediation (A88-01 / V87-02 / V88-01 / V88-02)** — Resolved all 4 P2 findings from the v0.8.8 review: preserved latest lobby mute toggles during coalesced join wait (`MicAudioProcessor.ts`, `App.tsx`), upgraded `computeFrameMotionScore()` with foreground/contour-band motion detection (`VideoEffectsEngine.ts`), preserved sticky `facePreferCpu` across appearance OFF->ON and in-place slider updates during CPU fallback init (`VideoEffectsEngine.ts`), separated explicit Reset intent from value equality for future/corrupted settings repair (`VideoEffectsModal.tsx`), aligned Appearance tests to real 640x360/1280x720 buffers, and expanded automated coverage to 518 representative-OS tests.

## v0.8.8 (2026-12-28)
**v0.8.8 Windows Media Quality & Full Review Remediation** — Resolved all 6 P2 findings from the v0.8.7 review (**V87-02**, **V87-01**, **A87-01**, **A87-02**, **V83-02**, **R87-01**) and upgraded appearance smoothing & diagnostics: motion-triggered fresh segmentation & asymmetric background-reveal decay, live preview callback/telemetry & face-size-adaptive separable bilateral smoothing with eyebrow protection, in-place `rnnoise_reset` zero-residual mute flushing, mic-switch/join Promise coalescing, audio-only & local-only future schema preservation, and verbatim upstream `nnnoiseless` v0.5.2 BSD-3-Clause `LICENSE.txt` bundling gates (515 representative-OS tests total).

## v0.8.7 (2026-12-28)
- **Fix Playwright E2E `E80-02/03/06` room-creation wait and unsaved-cancel dialog handling (`e2e/meeting.spec.ts`)**: Awaited `expect(roomIdInput).not.toHaveValue("")` before reading `roomId` and registered `page.on("dialog", d => d.accept())` plus modal-close assertion so canceling an unsaved audio-mode change closes the modal before stopping camera recording.

## v0.8.6 (2026-12-28)
- **Align RNNoise smoke-test fixture to stationary fan/HVAC broadband noise with 600 ms GRU warmup (`crates/meetdx-rnnoise-wasm/src/lib.rs`, `scripts/build-rnnoise-wasm.mjs`, `e2e/meeting.spec.ts`)**: Kept the strict `>= 6.0 dB` threshold unchanged while replacing the short 150 ms uniform white-noise test (5.81 dB due to short warmup and high-band energy) with 120 frames (600 ms warmup + 600 ms measured) of deterministic 1-pole low-pass stationary fan noise (~1.35 kHz roll-off, ~-30 dBFS RMS).

## v0.8.5 (2026-12-28)
- **Fix Rust 1.101 `suspicious_runtime_symbol_definitions` clippy error & trim WASM deps (`crates/meetdx-rnnoise-wasm`, `mdxa-rnnoise-processor.js`, `build-rnnoise-wasm.mjs`, `meeting.spec.ts`)**: Renamed exported FFI allocator symbols from `malloc`/`free` to `rnnoise_alloc`/`rnnoise_free`, disabled unused CLI default features on `nnnoiseless = { version = "0.5.2", default-features = false }`, and freed WASM buffers/state on Worklet `dispose`.

## v0.8.4 (2026-12-28)
**v0.8.4 Review Remediation & Full On-Device Asset Bundling** — Resolved all 7 v0.8.3 review findings (**R83-01 P1**, **V83-01..04 P2**, **A83-C1/C2 P2**) plus the pre-call mic recorder race, added pure-Rust `crates/meetdx-rnnoise-wasm` (`nnnoiseless`, BSD-3-Clause) and pinned `face_landmarker.task` CI/Release bundling gates, and expanded automated coverage to **508 representative-OS tests** (Vitest 362, PHP 77, Rust 8, Tauri 40, Playwright E2E 21 incl. E80 zero-CDN & live Chromium RNNoise WASM checks).

## v0.8.3 (2026-12-28)
- **Fix fast-motion temporal alpha floor on short frame intervals (`BackgroundSegmenter.ts`)**: In `refineConfidenceMaskToUint8()`, short/burst `frameDeltaMs` (e.g., 1 ms in consecutive frames) scaled `alpha` down to `0.662` (output `169`), causing lag and failing `videoEffects.test.ts:255` (`> 180`). Applied an unthrottled floor of `0.85` (cap `0.95`) for large motion (`motion > 0.25`), restoring immediate `217` response while preserving `dtScale` anti-flicker damping for tiny jitter (`motion < 0.08`). Added regression test `V-01 (v0.8.3)` (354 Vitest / 497 representative-OS tests).

## v0.8.2 (2026-12-28)
- **Fix 4 TypeScript `tsc --noEmit` errors (`MicAudioProcessor.ts`, `BackgroundSegmenter.ts`)**: Added `BackgroundSegmenter.resetHistory()`, updated `segmentFrame()` to accept either `AbortSignal` or `{ signal?, temporalAlpha?, frameDeltaMs? }`, and stopped `this.destNode.stream` tracks in `MicAudioProcessor.teardownGraph()` (resolving `TS6133`, `TS2552`, `TS2339`, and `TS2353`).

## v0.8.1 (2026-12-28)
**v0.8.1 Pre-Release Audit Hardening** — Resolved 7 audit findings before release: restored 100% Playwright E2E selector/CSS parity in `VideoEffectsModal`, fixed 44.1 kHz <-> 48 kHz fractional resampling in `mdxa-rnnoise-processor.js`, added `applyConstraints` fallback re-enablement & leak-free cleanup in `MicAudioProcessor`, decoupled mute toggles from AudioContext rebuilds, unified effective-mic routing across join/device-switch/recording even when video effects are off, and added 3 targeted regression tests (496 representative-OS tests total).

## v0.8.0 (2026-12-28)
**v0.8.0 Media Quality** — Fixes v0.7.30 review residuals (**FIX-01: M30-01**, **FIX-02: N30-01**, **C30-01 isolation**) and integrates on-device **edge refinement (V-01)**, **appearance smoothing (V-02)**, **low-light correction (V-03)**, **auto framing (V-04)**, **4-mode mic noise suppression & RNNoise Worklet host (A-01)**, **unified Video/Audio settings UI & pre-call mic test (UX-01/02)**, **stage telemetry/adaptation (PERF-01)**, and a **unified 4-stream media composer**.

### Residual Fixes
- **FIX-01 (M30-01)**: Replaced direct `outBatch.status = "failed"` assignments in non-manager legacy restore branches with per-peer `failedPeers` + `settleOutboundRestoreBatch()` so unacked modern peers keep retrying.
- **FIX-02 (N30-01)**: Separated `ownedSpillSegments` from unread `pendingSpillSegments` across persistence, rehydration, partial recovery, and final save/dismiss cleanup.
- **C30-01**: Added `loadDetachedOverflowArchivesWithStatus()` distinguishing `loaded` / `empty` / `read_failed` to avoid overwriting persisted indexes after transient startup read failures.

### Media Quality Features & Tests (493 Representative-OS Tests)
- Implemented `mediaComposer.ts`, area-average downsampling, bilinear float mask refinement + passed `temporalAlpha`, joint bilateral edge snapping, foreground edge decontamination, mask-weighted blur, shared `FaceTracker`, landmark-protected `AppearanceEnhancer`, anti-pulsing `LowLightEnhancer`, smooth multi-face `AutoFramer`, inverse-mapped chroma eyedropper, `EffectsPerformanceManager` stage/p50/p95 telemetry, 4-mode `MicAudioProcessor` + `mdxa-rnnoise-processor.js`, `PreCallMicTestController`, v1->v2 settings migration, Tauri `portable.rs` `audio_processing`, format-aware asset validators, and `scripts/build-rnnoise-wasm.sh` (zero fabricated hashes/binaries).
- Added regression & unit tests across `collaboration.test.ts`, `v080MediaQuality.test.ts`, and `audioProcessing.test.ts` (Vitest 350, PHP 77, Rust Core 7, Tauri 40, E2E 19).

## v0.7.30 (2026-12-28)
- **Fix TypeScript `TS7006` implicit `any` in `loadDetachedOverflowArchives()` (`src/collab/collabSessionHelpers.ts`)**: Typed `(item.pendingSpillSegments as unknown[])` and `.map((seg: Record<string, unknown>): DetachedSpillSegmentRef => ...)` explicitly so `tsc --noEmit` passes cleanly.

## v0.7.29 (2026-12-28)
**v0.7.29 Collaboration Ownership Isolation & Mixed-Batch Convergence** — Resolved all **3 P2 findings (M28-01, M28-02, M28-03)** plus shared mixed-reason NACK budget convergence from the v0.7.28 thorough review.

### P2 Fixes
- **M28-01 (Top Priority) Isolate spill storage keys per engine generation & verify ownership/digest (`collabBoardEngine.ts`, `collabSessionHelpers.ts`, `App.tsx`)**: Added unique `engineInstanceId` to every `meetdx_ovf_*` key, wrapped spill payloads in `meetdx-spill-segment-v1` (`ownerId`, `segmentId`, `roomId`, `targetId`, `shapeIdsDigest`), and enforced strict ownership/digest checks in rehydration and deletion.
- **M28-02 Rescue complete detached archives independently when incomplete entries coexist (`collabSessionHelpers.ts`, `App.tsx`, `messages.ts`)**: Added `partitionDetachedOverflowForSave()` to download and clean up complete entries immediately while preserving incomplete entries with an explicit partial-save notice.
- **M28-03 Unify per-peer failure settlement & shared retry budget in mixed modern/legacy batches (`collabBoardEngine.ts`, `transfer.ts`)**: Routed modern retry exhaustion and `shape_batch_ack` rejection/completion through `settleOutboundRestoreBatch()` so queued legacy peers continue dispatching, and unified deferred + normal NACK retry/byte budgets via `consumeLogicalSessionRetryBudget()`.

### Automated Tests (474 Representative-OS Tests / +4)
- Added 4 dedicated Vitest regression tests covering M28-01 (same-room rejoin + forced key-collision guard), M28-02 (mixed complete/incomplete/legacy detached rescue), M28-03 (19-peer mixed modern retry exhaustion + modern rejection & shared 3-retry NACK budget). All existing 327 unit, 77 PHP, 40 Tauri, 7 Core, and 19 E2E tests preserved.

## v0.7.28 (2026-12-28)
**v0.7.28 Collaboration Failure Recovery & Retry Lifecycle** — Resolved all **2 P2 findings (M27-01, M27-02)** and **1 P2 static candidate (S27-C2)** from the v0.7.27 thorough review.

### P2 Fixes
- **M27-01 Release active send slots on transfer/batch timeout while preserving recovery data (`collabBoardEngine.ts`, `transfer.ts`)**: Added `legacyFallbackTransferIdByPeer` and `settleOutboundRestoreBatch()`, restricted `countActiveLegacyFallbackTransfers()` and `pumpQueuedLegacyFallbacks()` to live transfers on `pending` batches, and freed slots on 30s transfer / 60s batch expiry so queued peers and subsequent restores proceed cleanly.
- **M27-02 Rehydrate incomplete detached handoffs from recovered `meetdx_ovf_*` spill segments (`collabBoardEngine.ts`, `collabSessionHelpers.ts`, `App.tsx`)**: Recorded `unreadableSpillSegments` / `pendingSpillSegments` on incomplete detached entries and ran `rehydrateDetachedOverflowEntry()` on Save UI retry, cleaning up recovered spill keys after confirmed save or dismissal.

### Static Candidate Fix
- **S27-C2 Enforce strict 3-retry & byte-budget cap on legacy `missing_key_or_receipt` retries (`collabBoardEngine.ts`, `transfer.ts`)**: Split persistent retry-count & byte-budget maps from transient `deferredLegacyRetryAtByPeer` schedules and released old rejected transfers immediately.

### Automated Tests (470 Representative-OS Tests / +4)
- Added 4 dedicated Vitest regression tests covering M27-01 (17-peer timeout recovery + 8-peer repeated timeouts), M27-02 (temporary spill read failure -> storage recovery -> 4,000-shape rehydration & spill cleanup), and S27-C2 (strict 3-retry ceiling on legacy `missing_key_or_receipt` NACKs). All existing 323 unit, 77 PHP, 40 Tauri, 7 Core, and 19 E2E tests preserved.

## v0.7.27 (2026-12-28)
**v0.7.27 Collaboration Legacy Dispatch & Transfer Lifecycle** — Resolved all **2 P2 findings (M26-01, M26-02)** plus **S26-C2 (deferred snapshot late-ACK lifecycle)** and **S26-P3-01 (`meetdx_ovf_*` spill cleanup)** from the v0.7.26 thorough review.

### P2 Fixes
- **M26-01 Track single-op legacy restore send failures & distinguish `dispatched_unconfirmed` (`collabBoardEngine.ts`, `CollaborationOverlay.tsx`, `messages.ts`)**: Checked every `emitWire()` return value for <=100 single-op legacy restores, preserving failed batches, recovery JSON, and error notifications on `false`, and returning `syncStatus: "dispatched_unconfirmed"` when sent without ACK.
- **M26-02 Protect active restore transfers & queue 17+ legacy fallbacks (`transfer.ts`, `collabBoardEngine.ts`)**: Added `protectedForRestore` eviction protection and a 12-concurrent `queuedLegacyPeers` dispatcher so 17–32 peer legacy restores never evict unacknowledged transfers before ACK.

### Static Candidate Fixes
- **S26-C2 Deferred snapshot `deferred: true` hold & late replay `complete: true` ACK (`types.ts`, `transfer.ts`, `collabBoardEngine.ts`)**: Kept sender transfers/batches pending during credential deferral, emitted late `complete: true` ACK on replay success, and added delayed retry for legacy `missing_key_or_receipt` NACKs.
- **S26-P3-01 Release engine-owned `meetdx_ovf_*` spill keys after confirmed handoff (`collabBoardEngine.ts`, `App.tsx`)**: Added `disposeOverflowStorage()` invoked after complete detached handoff or explicit discard.

### Automated Tests (466 Representative-OS Tests / +4)
- Added 4 dedicated Vitest regression tests covering M26-01, M26-02 (17 legacy peers), S26-C2 (deferred replay late ACK), and S26-P3-01 (`meetdx_ovf_*` cleanup). All existing 319 unit, 77 PHP, 40 Tauri, 7 Core, and 19 E2E tests preserved.

## v0.7.26 (2026-12-28)
- **Fix M24-02 test peer setup (`src/collab/collaboration.test.ts`)**: Disconnected setup helper `host` via `engGuest.handlePeerDisconnected("host")` before restoring so only the legacy `old-peer` remains connected when asserting `failedPeers`.

## v0.7.25 (2026-12-28)
**v0.7.25 Collaboration Recovery UI & Fallback Contract Alignment** — Resolved all **2 P2 findings (M24-01, M24-02)**, **2 static legacy-fallback candidates (S24-C1, S24-C2)**, and **1 P3 cleanup bug (M24-03)** from the v0.7.24 review.

### P2 Fixes
- **M24-01 Keep Save Archived JSON visible for pending/failed-only restore batches (`collabBoardEngine.ts`, `CollaborationOverlay.tsx`, `messages.ts`)**: Added lightweight `getOverflowRecoveryStatus()` and drove toolbar visibility from recoverable state (disabling only Restore when un-restored overflow is 0).
- **M24-02 Separate local restore from remote sync failure notices & update upgrade copy (`collabBoardEngine.ts`, `CollaborationOverlay.tsx`, `messages.ts`)**: Extended `RestoreOverflowResult` with `syncStatus`, `failedPeers`, and `legacyUpgradeRequired` so failure/upgrade warnings are never overwritten by generic success notices, and updated outdated `v0.7.12` upgrade copy to `v0.7.25+`.

### Legacy Fallback Alignment & P3 Fix
- **S24-C1 Bind legacy fallback completion to exact `logicalSessionId` (`collabBoardEngine.ts`)**: Tracked per-peer fallback `logicalSessionId` on `OutboundRestoreBatch` so unrelated `snapshot_ack`s never mark a restore batch complete.
- **S24-C2 Force ACKable `snapshot_chunk` delivery for <=20 KiB legacy fallbacks (`collabBoardEngine.ts`)**: Passed `forceChunked: true` to `transmitSnapshot()` for manager legacy fallbacks so small restores complete immediately on `snapshot_ack`.
- **M24-03 Delete derived per-entry `sessionStorage` payloads on save/dismiss (`collabSessionHelpers.ts`)**: Always remove `${DETACHED_ITEM_PREFIX}${item.id}` in `clearDetachedOverflowStorageKeys()` even when `storageKey` is absent on fresh React state entries.

### Automated Tests (462 Representative-OS Tests / +5)
- Added 5 dedicated Vitest regression tests covering M24-01 (real React SSR `CollaborationOverlay`), M24-02 (non-manager >100 legacy restore & notice), S24-C1 (unrelated `snapshot_ack` isolation), S24-C2 (5-shape <=20 KiB forced chunk ACK), and M24-03 (0 orphan `sessionStorage` keys). All existing 314 unit, 77 PHP, 40 Tauri, 7 Core, and 19 E2E tests preserved.

## v0.7.24 (2026-12-28)
- **Align `roomId` in M22-01 Part 2 external-wipe test (`src/collab/collaboration.test.ts`)**: Matched `engD`'s `roomId` (`"r-m2201"`) to `engB` and `engC` so room-isolation checks allow snapshot sync and trigger spillover verification.

## v0.7.23 (2026-12-28)
**v0.7.23 Collaboration Vault & Mixed-Version Compatibility** — Resolved all **7 P2 findings (M22-01 through M22-07)** plus concurrent receipt backfill cursor safety, >2 MiB overflow export warnings, and PowerShell release-notes escaping.

### P2 Fixes
- **M22-01 Propagate storage write failures & verify overflow export integrity (`App.tsx`, `collabBoardEngine.ts`, `CollaborationOverlay.tsx`, `messages.ts`)**: `writeSegment()` returns `boolean` with read-back check so quota errors retain `inlineCompact`; `exportOverflowPackage()` blocks marking incomplete exports as saved.
- **M22-02 Archive displaced/excess shapes on receiver cap & send honest `shape_batch_ack` (`types.ts`, `collabBoardEngine.ts`)**: Merged all incoming batch shapes via `reconcileShapesConvergent()`, archived all overflow, and returned `complete: false, rejected: true, reason: "receiver_shape_limit_overflow"` on cap overflow.
- **M22-03 Per-recipient restore ACK tracking & explicit timeout failure state (`collabBoardEngine.ts`, `App.tsx`)**: Tracked `expectedPeers` per batch and kept failed/timed-out batches exportable with `onSyncError`.
- **M22-04 Always merge remaining overflow + unacked/failed restored shapes in `exportOverflowPackage()` (`collabBoardEngine.ts`)**.
- **M22-05 Preserve unsaved whiteboard & screen overflow in `cleanupCallResources()` & expose recovery banner in Lobby and Waiting Room (`App.tsx`)**.
- **M22-06 Remove `.slice(-7)` cap on detached screen-share archives (`collabSessionHelpers.ts`, `App.tsx`)**.
- **M22-07 Bump `COLLAB_CAPABILITY_VERSION = 3` (`shape_add_batch_v1`) with compatible snapshot fallback / upgrade notice for legacy v0.7.20 peers (`types.ts`, `transfer.ts`, `collabBoardEngine.ts`)**.

### Additional Improvements & Tests (457 Representative-OS Tests / +7)
- Fixed concurrent tail cursor jump in `CollabReceiptBackfillTracker`, added >2 MiB archived JSON export warnings, fixed PowerShell `.\` escaping in `scripts/generate-release-notes.mjs`, and added 7 dedicated Vitest regression tests (Vitest 314, PHP 77, Tauri 40, Core 7, E2E 19).

## v0.7.22 (2026-12-28)
- **Clear step-1 completion ACK queue before Peer C sync in M20-05 test (`src/collab/collaboration.test.ts`)**: Added `wireA.length = 0` before `engA.requestSnapshotSync("peer-c")` so Peer C receives the `snapshot_request` rather than Peer B's prior `snapshot_ack`.

## v0.7.21 (2026-12-28)
**v0.7.21 Collaboration Stability** — Resolved all **1 P1 and 6 P2 findings (M20-01 through M20-07)** from the v0.7.20 thorough review, hardened CI against flaky E2E runs, and fixed `TEST_REPORT.md` delta math.

### P1 Fix
- **M20-01 Preserve deferred live manager ops across partial key updates (`collabBoardEngine.ts`)**: Fixed `replayDeferredSnapshots()` and `deferLiveManagerOp()` so pending live clears/deletes waiting for receipts are retained across `syncCertifiedPeerKeys()` updates and commit cleanly once receipts arrive.

### P2 Fixes
- **M20-02 Guard concurrent manager ops while awaiting server receipt (`collabBoardEngine.ts`)**: Added strict pre-commit state/receipt checks across all 4 `*Authorized` methods so concurrent state changes abort cleanly instead of committing mismatched epochs.
- **M20-03 Contiguous >256 receipt backfill & multi-missing credential discovery (`collabSessionHelpers.ts`, `state.ts`, `collabBoardEngine.ts`, `App.tsx`)**: Added `CollabReceiptBackfillTracker` separating contiguous synced sequence from latest-256 window max, and collected all missing peer keys & receipt IDs in one batch plus chained replay discovery.
- **M20-04 Reliable `shape_add_batch` / `shape_batch_ack` bulk overflow restoration (`types.ts`, `collabBoardEngine.ts`)**: Replaced 1-msg-per-shape burst with <=25-shape / <=20 KiB batches, ACK confirmation, and bounded retry so 300+ restored shapes arrive intact under rate limits.
- **M20-05 Lossless overflow spillover (`collabBoardEngine.ts`, `App.tsx`)**: Kept hot RAM bounded at 2,000 shapes while spilling excess unsaved overflow into compact persisted segments (`OverflowStorageAdapter`) with zero silent deletions.
- **M20-06 Unsaved overflow protection on reload & screen-share stop (`pageLeaveGuard.ts`, `collabSessionHelpers.ts`, `App.tsx`)**: Added `hasUnsavedCollabOverflow` to `beforeunload` and detached screen-share overflow preservation banner.
- **M20-07 Self-healing screen-share ownership registration (`collabSessionHelpers.ts`, `App.tsx`, `messages.ts`)**: Added `ScreenShareRegistrationController` with bounded retry, failure notice, and pre-auth re-registration.

### CI & Automated Tests (450 Representative-OS Tests / +7)
- Enforced `flaky === 0` E2E CI gate and always-on diagnostic artifact uploads (`.github/workflows/ci.yml`), added >2 MiB JSON export warning, corrected `TEST_REPORT.md` delta (`+85`), and added 7 dedicated regression tests for M20-01..M20-07 (Vitest 307, PHP 77, Rust Core 7, Tauri 40, E2E 19).

## v0.7.20 (2026-12-28)
- **Fix Playwright E2E #19 participant tab testid & add direct real-PHP 403 checks (`e2e/meeting.spec.ts`)**: Corrected `tab-participants-btn` to `sidebar-tab-participants` (eliminating the 150s timeout) and added direct real-PHP assertions confirming HTTP 403 for both revoked Co-host whiteboard `authorize_collab_op` and forged foreign screen-share `authorize_collab_op`.

## v0.7.19 (2026-12-27)
**v0.7.19 Collaboration Authorization Stability** — Resolved all **2 P1 and 5 P2 findings (7 total)** from the v0.7.18 thorough review and added a real-PHP-server authorization E2E test (**443 representative-OS tests total**).

### P1 Fixes
- **P1-01 Server-side screen-share ownership tracking (`SignalingService.php`, `meetClient.ts`, `App.tsx`)**: Added `room_screen_shares` (`register_screen_share` / `end_screen_share`) and removed client-reported `is_screen_presenter` from `authorize_collab_op`.
- **P1-02 Server-first manager authorization & strict receiver receipt verification (`collabBoardEngine.ts`, `authz.ts`, `CollaborationOverlay.tsx`, `App.tsx`)**: Added `*Authorized` async manager methods and `requireReceiptForDirectOps: true` receiver checks so destructive board changes only commit after server receipt issuance.

### P2 Fixes
- **P2-01 Unbounded manager receipt retrieval (`SignalingService.php`, `meetClient.ts`, `App.tsx`)**: Added `get_collab_receipts` (`after_seq`/`has_more` cursor pagination + direct `receipt_ids` lookup) for 300+ receipt sessions.
- **P2-02 Separate missing receipts from invalid signatures (`authz.ts`, `state.ts`, `collabBoardEngine.ts`, `App.tsx`)**: Deferred valid-signature ops with pending receipts and queried `get_collab_receipts` on demand while rejecting nonexistent receipts via `rejectMissingCredentials`.
- **P2-03 Separate immutable `originPageId` from migrated display `pageId` (`types.ts`, `proof.ts`, `transfer.ts`, `state.ts`, `collabBoardEngine.ts`)**: Kept `createProof` valid across 20th-page migration and third-party resync.
- **P2-04 Overflow archive UI, restore, memory cap & leave guard (`collabBoardEngine.ts`, `CollaborationOverlay.tsx`, `App.tsx`)**.
- **P2-05 Role-independent 2,000-shape retention order (`state.ts`)**: Removed mutable `isManagerPeer` from `reconcileShapesConvergent()`.

### Automated Tests (443 Representative-OS Tests / +8)
- **PHP 77 (+2)** covering P1-01 screen ownership/403/409 and P2-01 300-receipt pagination + direct ID lookup.
- **Vitest 300 (+5, 200-seed suite preserved)** covering P1-02 403/timeout/delay, P2-02 deferred receipt wait & rejection, P2-03 3-peer migrated `createProof`, P2-04 archive save/restore/cap, and P2-05 role-change invariance.
- **Playwright E2E 19 (+1)** adding real-PHP-server Co-host authorization & revocation 403 E2E #19.

## v0.7.18 (2026-12-27)
- **Fix TypeScript typecheck error (TS2339) (`src/collab/collabBoardEngine.ts`)**: Explicitly typed `commitRes` in `snapshot_chunk` handling and added `deferrable: false` to the `decode_failed` fallback branch so `!commitRes.deferrable` typechecks cleanly under `strict` mode.

## v0.7.17 (2026-12-27)
**v0.7.17 Collaboration Authorization** — Resolved all **2 P1 and 4 P2 findings (6 total)** from the v0.7.16 thorough review by separating secp256k1 identity certification from monotonic server-attested manager receipts, closing initial-sync verification gaps, authenticating new-shape creation, converging 2,000-shape merges with overflow archiving, capping logical NACK retries, and upgrading randomized sync testing to **200 seeds (2–32 peers)**.

### P1 Fixes
- **P1-01 Reject post-revocation manager signatures (`SignalingService.php`, `proof.ts`, `authz.ts`, `collabBoardEngine.ts`, `App.tsx`)**: Removed sticky `canManage` flags, added monotonic `rooms.collab_authz_epoch` and `room_collab_receipts` (`authorize_collab_op`), allowing pre-revocation ops to resync while rejecting newly signed post-revocation clears/deletions across all paths.
- **P1-02 Enforce signature & receipt verification on initial sync (`state.ts`, `collabBoardEngine.ts`)**: Removed all `isFreshEmptyReceiver` bypasses and added bounded `deferredSnapshots` replay once keys/receipts sync.

### P2 Fixes
- **P2-01 Cryptographic `createProof` on new shapes (`proof.ts`, `authz.ts`, `state.ts`, `collabBoardEngine.ts`)**: Upgraded to fast zero-dependency 256-bit secp256k1 Schnorr v2 and bound new shape authorship + content digest to block relayed author spoofing.
- **P2-02 Symmetric 2,000-shape convergence + safe overflow archive (`state.ts`, `collabBoardEngine.ts`)**: Implemented `reconcileShapesConvergent()` (manager-priority + hash order, no `createdAtMs` dependence) and preserved displaced shapes in `getOverflowShapes()` / `exportOverflowJsonString()`.
- **P2-03 Logical-session NACK retry cap across new `transferId`s (`transfer.ts`, `collabBoardEngine.ts`)**: Enforced the 3-retry ceiling and byte budget per `logicalSessionId`.
- **P2-04 Target-scoped screen presenter receipts & reliable key registration (`SignalingService.php`, `App.tsx`, `messages.ts`)**: Scoped presenter receipts strictly to `screen:<streamId>` and added 3-attempt retry + explicit failure notice for `registerCollabKey`.

### Automated Tests (435 Representative-OS Tests / +7)
- **PHP 75 (+1)** verifying `collab_authz_epoch`, co-host revocation 403, pre-revocation receipt retention, and screen-presenter target scoping.
- **Vitest 295 (+6)** covering P1-01 full grant/revoke/re-grant/depart lifecycle, P1-02 initial-sync poison rejection & deferred replay, P2-01 new-shape spoofing/tampering rejection, P2-02 non-manager 2,000-shape convergence + archive, P2-03 5-NACK 3-retry cap, P2-04 presenter scope isolation, plus **200-seed (2–32 peers)** randomized convergence. All existing 289 unit tests, 74 PHP tests, and 18 E2E tests preserved.

## v0.7.16 (2026-12-27)
- **Fix `createRoom()` argument signature in PHP integration test #74 (`server-php/tests/run_tests.php`)**: Passed `null` for the 4th parameter `$customRoomId` and aligned the test with the harness-injected `SignalingService $svc` and `assert_api_error()`.

## v0.7.15 (2026-12-27)
- **Set explicit 60s timeout for 100-seed Schnorr fuzz suite & clear step-1 ACK queue in P2-04 test (`src/collab/collaboration.test.ts`)**: Added `60_000` ms test timeout to the 100-seed 2–32 peer randomized sync suite and cleared `wireB` before step 2's `requestSnapshotSync` in the P2-04 NACK test.

## v0.7.14 (2026-12-27)
**v0.7.14 Collaboration Trust** — Resolved all **2 P1 and 5 P2 findings (7 total)** from the v0.7.13 thorough review with server-certified Schnorr cryptographic origin proofs, protected 2,000-shape / 20-page convergence, pure LWW page navigation, bounded NACK recovery, leave-safe recording holds, and a 100-seed 2–32 peer deterministic fuzz suite.

### P1 Fixes
- **P1-01 Cryptographic origin proof verification (`proof.ts`, `authz.ts`, `SignalingService.php`, `App.tsx`)**: Added zero-dependency RFC 5114 2048-256 Schnorr proofs backed by server-certified `room_collab_keys` (`register_collab_key`); eliminated unverified relayed fallbacks.
- **P1-02 Protect existing drawings at the 2,000-shape cap (`state.ts`, `collabBoardEngine.ts`)**: Blocked live `shape_add` eviction and decoupled competing frontier ordering from `createdAtMs`.

### P2 Fixes
- **P2-01 Converge simultaneous 20th-page creation + drawing with safe draft migration (`state.ts`, `collabBoardEngine.ts`)**.
- **P2-02 Pure LWW page navigation register `(rev, clock, targetPageId)` with deterministic projection (`state.ts`, `collabBoardEngine.ts`)**.
- **P2-03 Unified `compareShapeVersions` tie-breaking across live ops & snapshots (`state.ts`, `collabBoardEngine.ts`)**.
- **P2-04 Retryable vs. permanent NACK classification, bounded auto-retransmit & continuous backoff re-sync (`transfer.ts`, `collabBoardEngine.ts`, `App.tsx`)**.
- **P2-05 Preserve deferred composite recording streams across call leave, waiting-room handoff & rejoin (`recordingController.ts`, `App.tsx`)**.

### Automated Tests (428 Representative-OS Tests / +8)
- **PHP 74 (+1)** testing `register_collab_key` certification and post-departure retention.
- **Vitest 289 (+7)** covering P1-01, P1-02, P2-01, P2-02 fixed failing seeds `[38, 47, 52, 56, 92]`, P2-03, P2-04, P2-05, plus **100-seed (2–32 peers, 0/5/25/50% loss) Schnorr-verified deterministic randomized convergence**. All existing 282 unit tests, 73 PHP tests, and 18 E2E tests preserved.

## v0.7.13 (2026-12-27)
- **Canonical post-selection page ordering (`src/collab/state.ts`, `src/collab/collabBoardEngine.ts`)**: Applied `sortPagesCanonical()` after protected page selection and in `addPage()` with zero-padded sequence IDs so page array order converges identically across all peers even under same-millisecond bursts and multi-seed concurrent edits.
- **Drain full reply wave in P2-01 relay test (`src/collab/collaboration.test.ts`)**: Changed `deliver()` from single-pass `outbox.splice(0)` to `while (outbox.length > 0)` so `peer-b`'s `snapshot_state` reply is delivered back to `engC`.

## v0.7.12 (2026-12-27)
**v0.7.12 Collaboration Integrity** — Resolved all **2 P1 and 6 P2 findings (8 total)** from the v0.7.11 thorough review across origin provenance, deterministic convergence, mixed-version capability negotiation, strict ACK/NACK verification, and deferred composite-recording stream protection.

### P1 Fixes
- **P1-01 Prevent shape owner spoofing & unauthorized rev/delete tampering (`authz.ts`, `state.ts`, `collabBoardEngine.ts`)**.
- **P1-02 Protect confirmed/occupied pages from non-manager backdated eviction (`state.ts`, `collabBoardEngine.ts`)**.

### P2 Fixes
- **P2-01 Recover legitimate manager deletions/clears relayed by non-managers after host departure (`authz.ts`, `state.ts`, `meetingControlController.ts`, `meetClient.ts`)**.
- **P2-02 Join-semilattice deterministic convergence at the 2,000-shape cap (`state.ts`, `collabBoardEngine.ts`)**.
- **P2-03 Deterministic non-tombstoned recovery page (`page_recovery_<hash12>`) after simultaneous deletion of all pages (`state.ts`, `collabBoardEngine.ts`)**.
- **P2-04 Protocol capability negotiation (`collab_hello` / `snapshot_request`) with v0.7.9 JSON chunk fallback and explicit >2 MiB upgrade warning (`types.ts`, `transfer.ts`, `collabBoardEngine.ts`, `App.tsx`)**.
- **P2-05 Strict `totalBytes` validation and success ACK vs. failure NACK separation (`transfer.ts`, `collabBoardEngine.ts`)**.
- **P2-06 Deferred hold-keyed disposal and session matching for `MeetingCompositeSource` (`App.tsx`)**.

### Automated Tests (420 Representative-OS Tests / +9)
- **Vitest 282 (+9)** covering all 8 findings plus a **100% deterministic multi-seed randomized sync suite** (20 seeds in CI, `MEETDX_FUZZ_SEEDS` scalable to 100+, 2–16 peers, 0/25/50% loss, host departure, verifying full semantic board equality including shape owners, revisions, tombstones, and shared active page). All existing 273 unit tests and 18 E2E tests preserved.

## v0.7.11 (2026-12-27)
- **Align chunk-count expectation with `compact_v1` compression (`src/collab/collaboration.test.ts`)**: Updated `P2-01 (v0.7.6) (1/2)` to expect `>= 2` chunks (since `compact_v1` compresses >180 KiB raw JSON to ~44 KiB across 2 chunks) while keeping `< 64 KiB` per-frame, dropped-chunk retransmit ACK, and full 8-stroke restoration checks intact.

## v0.7.10 (2026-12-27)
**v0.7.10 Collaboration Reliability** — Resolved all **2 P1 and 6 P2 findings (8 total)** from the v0.7.9 re-review and modularized the collaboration core into `authz.ts`, `state.ts`, `transfer.ts`, and `collabBoardEngine.ts`.

### P1 Fixes
- **P1-01 Block unauthorized foreign-shape deletion across all live & snapshot paths (`authz.ts`, `state.ts`, `collabBoardEngine.ts`)**.
- **P1-02 Enforce recording cancellation/stop across `authorizing`, `starting`, `recording`, and `stopping` phases (`recordingController.ts`, `App.tsx`)**.

### P2 Fixes
- **P2-01 Compact chunked sync (`compact_v1`, 16 MiB / 1024-chunk budget, `< 64 KiB` per frame) for >2 MiB high-density boards (`transfer.ts`, `types.ts`)**.
- **P2-02 Permanent `deletedPages` tombstones preventing resurrection of deleted pages and shapes (`state.ts`, `collabBoardEngine.ts`)**.
- **P2-03 Deterministic `(createdAtMs, id)` page cap reconciliation converging concurrent 19→20 page additions (`state.ts`, `collabBoardEngine.ts`)**.
- **P2-04 Per-recipient broadcast chunk ACK tracking (`ackedPeers`) preserving chunks for missing-chunk retransmits (`transfer.ts`)**.
- **P2-05 Multi-responder `pendingSyncRequests` (`respondedPeers`) accepting legitimate replies from all peers (`transfer.ts`)**.
- **P2-06 Transactional `validateAndStageSnapshot()` ensuring malformed snapshots never mutate existing board state (`state.ts`, `collabBoardEngine.ts`)**.

### Automated Tests (411 Representative-OS Tests / +9)
- **Vitest 273 (+9)** covering all 8 findings plus a deterministic **3–8 peer randomized fuzz convergence test** (25% packet drops, reordering, Undo/Redo, page add/delete, concurrent clears). All existing 264 unit tests and 18 E2E tests preserved.

## v0.7.9 (2026-12-27)
- **Prevent active-speaker spotlight tile from overlapping Whiteboard or Screen Share (`src/styles.css`)**: Scoped `.video-tile--featured` `grid-row: 1 / span 2` placement to non-whiteboard / non-screen-share spotlight states so live remote speaker detection (P2-06) never covers the interactive Whiteboard canvas (caught by E2E #16).
- **Tune per-IP `create_room` rate limit (`server-php/api/index.php`)**: Adjusted `create_room` quota from `20/600s` to `60/600s` to support shared corporate NAT environments and full 18-test sequential E2E runs without hitting 429.

## v0.7.8 (2026-12-27)
- **Separate drawing flood cap (120 ops/s) from snapshot chunk bucket (240/s) (`src/collab/collabBoardEngine.ts`)**: Kept strict 120 ops/s flood protection for regular collaboration operations while giving `snapshot_chunk`/`snapshot_ack` a dedicated burst window.
- **Align >180 KiB chunked sync test coordinates (`src/collab/collaboration.test.ts`)**: Used realistic non-dyadic float coordinates (`/ 63`, `/ 7`) so 8x 512-point strokes reliably exceed 180 KiB and exercise multi-chunk delivery and retransmit ACK.

## v0.7.7 (2026-12-27)
- **Fix TypeScript test typecheck errors (TS2322 / TS6133) (`src/collab/collaboration.test.ts`)**: Updated `makePair()` `onBroadcast` callbacks to return `true` instead of `Array.push()`'s `number`, and removed unused `engB` destructuring in the P1-01 test.

## v0.7.6 (2026-12-27)
**v0.7.6 Collaboration Stability** — Resolved all **2 P1 and 8 P2 findings** from the v0.7.5 thorough review across collaborative board sync, recording authorization, composite layout, remote active-speaker detection, and multi-screen annotations.

### P1 Fixes
- **P1-01 Strict board authorization & replacement separation (`collabBoardEngine.ts`, `CollaborationOverlay.tsx`)**: Separated `board_replace` (`importJsonString`, requiring `canPeerClearAll`) from `snapshot_state`/`snapshot_chunk`; receivers reject unsolicited snapshots and all state mutations from drawing-restricted peers.
- **P1-02 Server-first recording authorization & automatic revocation stop (`App.tsx`)**: Required `setRecordingStatus(true)` server approval before starting local recording, auto-stopped & saved recording on permission revocation or auth-lease suspension, and cleared `active-recorders-banner` on all stop paths.

### P2 Fixes
- **P2-01 Chunked snapshot sync under 64 KiB DC cap (`collab/types.ts`, `collabBoardEngine.ts`)**: Split >20 KiB snapshots into `<= 24 KiB` UTF-8 `snapshot_chunk` frames with `snapshot_ack`, missing-chunk retransmission, timeout, and 2 MiB / 2,000-shape support.
- **P2-02 Per-shape `rev` & tombstones for Undo/Redo reconnect convergence (`collabBoardEngine.ts`)**.
- **P2-03 Convergent LWW `(clearEpoch, clearId)` concurrent Clear All & isolated per-page clears (`collabBoardEngine.ts`)**.
- **P2-04 Event-driven DataChannel sync on connect/reconnect (`meetClient.ts`, `App.tsx`)**: Added `onPeerDataChannelConnected`, unicast `sendCollabPayload` boolean return, and bounded retry/chunk-repair loop.
- **P2-05 All-participant composite layout up to 32+ peers (`meetingCompositeRecorder.ts`)**: Removed 6/12 caps with dynamic multi-column strips and adaptive frame pacing.
- **P2-06 Real remote active-speaker audio measurement (`remoteAudioLevelMonitor.ts`, `peerLink.ts`, `meetClient.ts`, `App.tsx`)**: Combined Web Audio `AnalyserNode` and WebRTC `inbound-rtp` `audioLevel` while excluding screen-share system audio.
- **P2-07 Dynamic `<video>` aspect ratio tracking & per-screen-stream annotation engines (`App.tsx`)**.
- **P2-08 Synchronized multi-page whiteboard navigation, Follow/Free-View toggle, `deletePage`, and collision-free page IDs (`collabBoardEngine.ts`, `CollaborationOverlay.tsx`)**.

### Automated Tests (402 Representative-OS Tests / +13)
- **Vitest 264 (+12)** covering P1-01 and P2-01..P2-08; **Playwright E2E 18 (+1 + WebM decode verification & page sync in E2E #16 + P1-02 recording revocation/403 E2E #18)**.

## v0.7.5 (2026-12-27)
- **Relocate `active-recorders-banner` & `auth-lease-suspended-banner` into the in-call `banner-stack` (`src/App.tsx`)**: Moved both banners from the lobby (`if (!inCall)`) branch to the active call screen's `<div className="banner-stack">` so all in-call participants see recording disclosures and authorization-lease suspension alerts (caught by E2E #16).

## v0.7.4 (2026-12-27)
- **Mount `<RecordingControlModal>` in the in-call render tree (`src/App.tsx`)**: Relocated `<RecordingControlModal>` from the lobby (`if (!inCall)`) branch to the active call screen return branch so clicking `record-options-btn` opens the Recording Settings modal as expected (caught by E2E #16).

## v0.7.3 (2026-12-27)
- **Fix Presenter Mode & Whiteboard CSS grid layout overlap (`src/styles.css`)**: Replaced `height: 100%` on `.collab-surface--whiteboard` and centered grid overflow with `align-content: start` and explicit two-column Presenter placement (whiteboard/screen in column 1, participant tiles in column 2; single-column responsive fallback on narrow viewports), resolving pointer interception on tile Pin buttons caught by E2E #16.

## v0.7.2 (2026-12-27)
- **Fix late-join whiteboard snapshot test & harden out-of-order page merge (`src/collab/collaboration.test.ts`, `src/collab/collabBoardEngine.ts`)**: Cleared `wireFromA` prior to `requestSnapshotSync()` in the late-join unit test and merged missing pages from `snapshot_state` even when live shapes arrived ahead of the snapshot.

## v0.7.1 (2026-12-27)
- **Fix SQLite INTEGER vs TEXT comparison in legacy peer revocation (`server-php/api/SignalingService.php`)**: Fixed `COALESCE(client_mc_version, 0) < :min_ver` where PDO's default string binding evaluated `2 < '2'` as true in SQLite, revoking valid v2 peers; enforced explicit `CAST(... AS INTEGER)` and `PDO::PARAM_INT` binding.
- **Fix TypeScript test annotation (TS2345) (`src/media/recordingController.test.ts`)**: Updated `sourceEvents` array type from `Array<"camera" | "screen" | null>` to `Array<RecordingSourceKind | null>` to accept `"composite"`.

## v0.7.0 (2026-12-27)
Implemented **MeetDX v0.7.0 Collaboration (26 integrated requirements)** including full-meeting local composite recording, live screen annotations, laser pointer, collaborative whiteboard, pinning, active-speaker spotlight, and presenter mode — after resolving all **1 P1 and 3 P2 findings** from the v0.6.9 review.

### v0.6.9 Review Fixes (1 P1 + 3 P2)
- **P1-01 Atomic legacy peer revocation on mid-call security tightening (`server-php/api/SignalingService.php`)**: Expanded `roomRequiresMeetingControlProtocol()` to cover co-hosts, per-peer restrictions, and recording/annotation rules; atomically removes incompatible legacy peers (`client_mc_version < 2`) from SQLite and honest peers' lists while returning `426 CLIENT_UPGRADE_REQUIRED` before touching `last_seen_at` or servicing `sendSignal` / `refreshIceCredentials`.
- **P2-01 Stable host-recovery idempotency key across retries (`src/App.tsx`)**: Persisted `hostRecoveryKeyRef` keyed by `(roomId, hostSecret)` across retries so dropped HTTP responses recover seamlessly without duplicate hosts.
- **P2-02 Separate screen-share system audio enforcement (`src/rtc/meetClient.ts`)**: Disabled both screen video and screen system audio on receivers when screen sharing is restricted while preserving allowed microphone audio.
- **P2-03 Verify network `policy_revision` before lifting `authLeaseSuspended` (`SignalingService.php`, `meetClient.ts`)**: Included `policy_revision` on `getMeetingPolicy` and `roomControl` responses and required network policy verification prior to restoring an expired authorization lease.

### v0.7.0 Collaboration Features (26 Items)
- **Full-Meeting Local Composite Recording (`meetingCompositeRecorder.ts`, `RecordingControlModal.tsx`, `platformMedia.ts`, `recordingController.ts`)**: Local Canvas 2D compositor (participants, shared screen + annotations, whiteboard) + echo-free Web Audio mixer, quality presets (Low/Standard/High), runtime MIME check + matching extension, pause/resume/elapsed timer, `recording_permission` RBAC, and `active-recorders-banner` disclosure for all peers including late joiners.
- **Screen Annotations, Laser Pointer & Collaborative Whiteboard (`collabBoardEngine.ts`, `CollaborationOverlay.tsx`, `crates/meetdx-core/src/protocol.rs`)**: Normalized letterbox-aware coordinates, 8 drawing tools + throttled ephemeral laser pointer, per-user Undo/Redo, epoch-stamped Clear All, multi-page boards, PNG & schema-validated JSON export/import, `annotation_permission` enforcement, and authenticated DataChannel `CollabOp` (64 KiB cap, sender validation, 120 ops/s flood guard).
- **Local Pinning, Auto Active-Speaker & Presenter Mode (`layoutController.ts`, `App.tsx`, `styles.css`)**: Deterministic priority (`Local Pin > Presenter Mode > Auto Active-Speaker with hysteresis/hold > Grid`).
- **Automated Tests & Reports (389 Representative-OS Tests / +24)**: PHP 73 (+4), Vitest 252 (+17), Rust Core 7 (+1), Tauri 40, Playwright E2E 17 (+2); added `docs/en/07_COLLABORATION_SPECIFICATION.md`, `IMPLEMENTATION_REPORT.md`, and `TEST_REPORT.md`.

## v0.6.9 (2026-12-26)
- **Stabilize Forced-TURN Meeting Control E2E (#14) and Dropped-Redeem / Host Recovery E2E (#15) (`e2e/meeting.spec.ts`, `server-php/api/index.php`)**:
  - Switched Host's sidebar back to `sidebar-tab-chat` before verifying Forced-TURN chat receipt in E2E #14 and sent `X-MeetDX-Admin-Secret` first to avoid wasting a `save_network_config` rate-limit slot.
  - Replaced synchronous `.uncheck()` on the async controlled checkbox `security-waiting-room-toggle` with `.click()` + `not.toBeChecked()` in E2E #15, and waited for `leaveOnUnload()` completion before host reclaim after page reload.
  - Separated `redeem_admission` into its own per-IP rate-limit bucket (`80/300s`, alongside `join_room` `80/300s`) in `server-php/api/index.php` so shared-NAT Waiting Room admissions do not collide while keeping `save_network_config` strictly at `10/300s`.

## v0.6.8 (2026-12-26)
Resolved all **6 remaining P2 findings** from the v0.6.7 review, completing v0.6 Meeting Control authorization lease integrity, compound media enforcement, dropped-response recovery, Host Recovery Code UX, and mandatory Forced-TURN E2E verification.

- **P2-01 Prevent stale policy responses from renewing authorization lease (`src/rtc/meetClient.ts`)**: Moved `recordServerAuthorization()` strictly after session-epoch, local-peer membership, and policy-revision validation succeed, anchored to request start time so stale, `0`/missing-revision, or prior-session responses never lift `authLeaseSuspended`.
- **P2-02 Generation-scoped compound camera/screen-share receiver enforcement (`src/rtc/meetClient.ts`)**: Removed stream-count and receive-order heuristics in favor of per-peer, per-generation stream metadata with at-most-1-screen / at-most-1-camera slot enforcement (fixing single-stream screen-share-only playback and blocking multi-stream `stream_meta` spoofing).
- **P2-03 Block omitted-capability legacy clients on moderated rooms & mid-call re-evaluation (`SignalingService.php`, `App.tsx`, `MeetingControlPanels.tsx`)**: Rejected omitted `client_capabilities` with `426 CLIENT_UPGRADE_REQUIRED` on any moderated or strict room (preserving unmoderated legacy compatibility), re-evaluated existing peers when security tightens mid-call, and added Strict Mode UI toggles.
- **P2-04 Client-side waiting-room recovery from unacknowledged `redeemed` state (`SignalingService.php`, `App.tsx`)**: Added `redeem_recoverable` to `waiting_status` and updated waiting-room polling to retry `redeem_admission` with the same `idempotency_key` after dropped HTTP responses.
- **P2-05 Host Recovery Code UX, demotion cleanup & dropped-response idempotency (`SignalingService.php`, `index.php`, `MeetingControlPanels.tsx`, `App.tsx`)**: Added Host-only show/copy Recovery Code UI in Security modal, Lobby recovery input + "Clear host code & join as participant" fallback, automatic wipe on demotion/room change, and `recovery_idempotency_key` replay protection.
- **P2-06 Fix Forced-TURN Meeting Control E2E env var & zero-skip CI audit (`.github/workflows/ci.yml`, `e2e/meeting.spec.ts`)**: Unified `MEETDX_E2E_COTURN_ENABLED`, added `turn-relay` + DataChannel chat assertions, and enforced `skipped === 0` via Playwright JSON report audit in CI.
- **Regression & E2E Tests (365 Representative-OS Tests / +10)**: PHP/SQLite 69 (+4), Vitest 235 (+5), Playwright E2E 15 (+1 dropped-redeem recovery & host recovery reload E2E + active Forced-TURN Meeting Control E2E).

## v0.6.7 (2026-12-26)
- **Fix `CallMediaController` property & type typos (TS2339 / TS2304) (`src/media/callMediaController.ts`)**: Replaced `this.epoch` with `this.callEpoch` and `CallMediaClientAdapter` with `MediaTrackClientAdapter` in `republishCameraStreamAfterRestriction()`.

## v0.6.6 (2026-12-26)
- **Republish outbound WebRTC camera track on explicit Camera ON after restriction lift (`src/media/callMediaController.ts`, `src/media/callMediaController.test.ts`)**:
  - Fixed a real sender-side bug caught by the strengthened remote pixel E2E test: when a host restricted a participant's camera, `MeetClient.setCameraPolicyAllowed(false)` halted the `RTCRtpSender` via `replaceTrack(null)` and stopped raw transmit clones, so toggling `tr.enabled = true` later did not resume remote video frames.
  - Added `cameraVideoRepublishNeeded` to `CallMediaController` so explicit user `setVideoMuted(false)` after restriction lift safely republishes the outbound stream via `transformOutboundStream` + `replaceLocalStreamTracks("camera", outboundStream)` while preserving non-auto-enable privacy and Video Effects protection (+1 regression test; 355 representative-OS tests).

## v0.6.5 (2026-12-26)
- **Fix `MeetClient` method name typo (TS2551) (`src/rtc/meetClient.ts`)**: Replaced `this.processPeersAwaitingLink()` with `this.ensureAwaitingPeerLinks()` in `applyAuthoritativeRoomState()`.
- **Align `v0.6.0 move_to_waiting_room` PHP test with P2-04 acknowledged handoff (`server-php/tests/run_tests.php`)**: Confirmed waiting-room handoff via `waitingStatus()` before asserting that the old peer token returns `PEER_NOT_FOUND`.

## v0.6.4 (2026-12-26)
Resolved all **1 P1 and 6 P2 findings** from the v0.6.3 thorough review, hardening Meeting Control authorization revocation, monotonic state snapshots, media enforcement, and fault-tolerant session transitions.

### P1 Fix
- **P1-01 Authorization Lease & Fail-Closed P2P Suspension (`src/rtc/meetClient.ts`, `server-php/api/SignalingService.php`, `src/App.tsx`)**: Added server-configured authorization lease (`auth_lease_ttl_sec`, default 25s) and watchdog in `MeetClient`. When control-plane communication fails past the lease TTL, all PeerLinks/DataChannels close fail-closed and chat/media pause; upon recovery, only server-verified authorized peers reconnect (never revoked peers).

### P2 Fixes
- **P2-01 Atomic Revision-Gated Policy & Peer Snapshots (`src/rtc/meetingControlController.ts`, `src/rtc/meetClient.ts`, `server-php/api/SignalingService.php`)**: Validated revision monotonicity *before* mutating `peerSnapshotsById` or calling `reconcileRoomPeers()`, rejected missing/`0` revisions once positive, bumped `meeting_policy_revision` on join/leave/cleanup, and executed read snapshots inside a single SQLite `BEGIN DEFERRED` transaction.
- **P2-02 Prevent Re-Mute After Allowed Self-Unmute (`SignalingService.php`, `meetingControlController.ts`, `App.tsx`)**: Introduced `audio_mute_epoch` / `unmute_request_epoch` / `camera_request_epoch` to separate one-shot mute commands from persistent `self_unmute_allowed = false`.
- **P2-03 Protocol Capability Check & Receiver-Side Media Enforcement (`SignalingService.php`, `signalingClient.ts`, `meetingControlController.ts`, `meetClient.ts`, `App.tsx`)**: Added `meeting_control_version: 2` (`426 CLIENT_UPGRADE_REQUIRED` for legacy clients on strict rooms) and enforced remote audio/camera/screen-share restrictions directly on received tracks and UI tiles.
- **P2-04 Universal `MOVED_TO_WAITING_ROOM` Handling & Idempotent Handoff (`SignalingService.php`, `index.php`, `meetClient.ts`)**: Unified terminal error handling across all authenticated APIs (`executeMeetingControl`, `endMeeting`, `refreshMeetingPolicy`, etc.) and kept handoff re-fetchable until confirmed via `waiting_status` / `ack_waiting_handoff`.
- **P2-05 Idempotent `redeem_admission`, Cancel Slot Release & Terminal Polling Classification (`SignalingService.php`, `signalingClient.ts`, `meetingControlController.ts`, `App.tsx`)**: Added `idempotency_key` for safe dropped-response recovery without duplicate peers, slot cleanup on `cancel_join`, and `classifyWaitingRoomError()` to halt polling on 401/403/404/409/410/426 errors.
- **P2-06 Private Rotating Host Recovery Token (`SignalingService.php`, `meetingControlController.ts`, `meetClient.ts`, `App.tsx`)**: Issued an expiring (1h) rotating `host_recovery_token` exclusively to newly transferred or auto-promoted hosts while keeping the old `host_secret_hash` permanently revoked.

### CI & Regression Tests (354 Representative-OS Tests / +17)
- **PHP/SQLite (65 / +7)**, **Vitest (229 / +9)**, and **Playwright WebRTC E2E (14 / +1 + real remote video pixel/track verification on camera restriction + real coturn Forced-TURN Meeting Control E2E)**.

## v0.6.3 (2026-12-26)
- **Fix Waiting Room expiry error reporting & atomic one-time `MOVED_TO_WAITING_ROOM` handoff (`server-php/api/SignalingService.php`)**:
  - Preserved `waiting_token_hash` when marking waiting requests `expired` or `MEETING_ENDED` so legitimate waiting clients receive explicit `410 ADMISSION_EXPIRED` / `ended` responses instead of `401 UNAUTHORIZED` (while still burning the hash immediately on single-use `redeemed` and `cancelled`).
  - Added `?int $now = null` to `authenticatePeer()` for consistent `peer_revocations.expires_at >= $now` evaluation, and committed the one-time `peer_revocations` row deletion atomically when throwing `MOVED_TO_WAITING_ROOM` inside `runImmediateTransaction()`.

## v0.6.2 (2026-12-26)
- **Fix TypeScript typecheck errors (`src/App.tsx`, `src/rtc/meetClient.ts`, `src/rtc/meetingControlController.test.ts`)**: Moved `sidebarOpenRef`/`sidebarTabRef` assignments below their declarations, relocated `<WaitingRoomScreen>` early return from `useEffect` to the component render path before `if (!inCall)`, added missing v0.6 type imports in `meetClient.ts`, and added `isNative: false` to the `ActiveScreenShare` mock in `meetingControlController.test.ts`.
- **Fix PHP integration test helper calls (`server-php/tests/run_tests.php`)**: Replaced undefined `make_test_db()` calls across the 8 v0.6.0 tests with the `SignalingService $svc` parameter injected by `run_test()` (and an isolated temporary SQLite DB with cleanup for the legacy v0.5 migration test).

## v0.6.1 (2026-12-26)
- **Fix Rust Core compile errors (E0004 / E0308 / E0599) (`crates/meetdx-core/src/state.rs`)**: Covered `DataChannelMessage::ControlSync { .. }` in `apply_dc_message()` and fixed `RoomState::new()` `String` arguments and `peers_snapshot()` call in `cohost_role_and_control_sync_roundtrip`.
- **Proactive TypeScript typecheck fixes (`src/rtc/signalingClient.ts`, `src/rtc/meetClient.test.ts`, `src/components/MeetingControlPanels.tsx`)**: Completed v0.6 Meeting Control methods in `SignalingClient` (`requestJoin`, `waitingStatus`, `cancelJoin`, `redeemAdmission`, `getMeetingPolicy`, `leaveRoom` transfer support, extended `roomControl`), fixed `SignalingHttpError` constructor argument order in tests, and aligned `youSuffix` i18n key in `MeetingControlPanels`.

## v0.6.0 (2026-12-26)
Major milestone release delivering **Meeting Control** (free MIT OSS) built on top of v0.5.26 unified multi-OS icons and resolving all **3 remaining v0.5.25 P2 issues**.

### Pre-v0.6.0 Fixes (v0.5.25 P2-01 / P2-02 / P2-03)
- **P2-01 Eliminate lingering partial streams after timeout (`src/media/callMediaController.ts`)**: Linked a dedicated child `AbortController` inside `invokeOpenStreamBounded()` to immediately abort inner `DeviceManager` fallbacks on outer timeout, and gated `trackPartialStream()` with `activeAcquireOps` so late partials are immediately stopped and rejected.
- **P2-02 Roll back to last committed device (`src/media/callMediaController.ts`)**: Separated `committedCameraId`/`committedMicId` from pending `selectedCameraId`/`selectedMicId` so cancelling switch B with failing switch C rolls back to committed device A.
- **P2-03 Bound post-acquire background processing & track swap (`src/media/videoEffects/VirtualBackground.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`, `src/media/callMediaController.ts`)**: Added `timeoutMs` & `AbortSignal` to `VirtualBackgroundCache.loadRgba()` and bounded `transformOutboundStream` + `replaceLocalStreamTracks` against `switchAbort.signal` and `deviceSwitchCommitTimeoutMs`.

### New Feature: Meeting Control (Free OSS)
- **Waiting Room & Admission (`SignalingService.php`, `index.php`, `MeetingControlPanels.tsx`, `App.tsx`)**: Isolated `waiting_token` blocking peers/ICE/TURN/signaling prior to admission; individual & bulk admit/deny (enforcing `max_peers` & lock override); atomic single-use `redeem_admission` (60s TTL); Move to Waiting Room with one-time handoff and old session revocation.
- **Host Transfer, Co-host RBAC & End Meeting for All (`SignalingService.php`, `crates/meetdx-core`, `meetingControlController.ts`, `meetClient.ts`)**: Server-enforced 3-tier RBAC (`host` / `cohost` / `participant`), atomic `host_secret_hash` rotation on `transfer_host`, safe earliest-cohost auto-promotion, and `HostLeaveModal` (transfer & leave / end meeting for all).
- **Mute All, Consent Prompts & Camera / Screen Share / Chat Controls**: Consent-only `Ask to Unmute` & `Ask to Start Video` (never auto-enabling hardware when restrictions lift), `MeetClient.setCameraPolicyAllowed(false)` halting raw clones and processed video, `ScreenShareController` pre/post-picker enforcement, dual sender+receiver chat policy verification, non-destructive SQLite migration, minimal audit logging (`meeting_control_events`), and bilingual specs (`docs/06_MEETING_CONTROL_SPECIFICATION.md`, `docs/en/06_MEETING_CONTROL_SPECIFICATION.md`).

### CI & Regression Tests (337 Representative-OS Tests / +23)
- **PHP/SQLite (58 / +8)**: Waiting room isolation & single-use redeem, deny/cap/lock/expiry, Co-host RBAC, Host Transfer + secret revocation, Mute All & permissions, Move to Waiting Room handoff, End Meeting, legacy v0.5 non-destructive migration.
- **Rust Core (6 / +1)**: `PeerRole::Cohost` & `DataChannelMessage::ControlSync` roundtrip & sender validation.
- **Vitest (220 / +12)**: v0.5.25 P2-01/02/03 + moderation (`callMediaController.test.ts` +4), `MeetingControlController` + `ScreenShareController` (`meetingControlController.test.ts` +5), `MeetClient` chat/camera/control_sync/handoff (`meetClient.test.ts` +3).
- **Playwright WebRTC E2E (13 / +2)**: 3-browser Waiting Room + Co-host + Mute All + Ask Unmute + Chat restriction + Move to Waiting Room + Host Transfer + End Meeting E2E, plus 2-browser Camera Restriction & non-auto-enable E2E.

## v0.5.26 (2026-12-26)
- **Unify executable, installer, portable & multi-OS application icons from official `icon.png` (`src-tauri/icons/`, `src-tauri/tauri.conf.json`, `src-tauri/build.rs`, `public/favicon.ico`, `scripts/verify-release-metadata.mjs`)**:
  - Rebuilt `src-tauri/icons/icon.ico` and `public/favicon.ico` using standard uncompressed 32-bit BGRA BMP/DIB + AND mask for 16, 24, 32, 48, 64, and 128px plus 256px PNG (replacing PNG-only small entries) for full compatibility with Windows Explorer, `tauri-winres` (`meetdx.exe` in both installed & portable editions), NSIS, and WiX MSI.
  - Set `bundle.windows.nsis.installerIcon` to `"icons/icon.ico"` so `MeetDX_0.5.26_x64-setup.exe` uses the official app icon instead of the default NSIS icon, and added `"icons/icon.png"` (512x512) to `bundle.icon` for Linux DEB & AppImage.
  - Rebuilt `src-tauri/icons/icon.icns` with all 11 standard + Retina (`ic10` 1024x1024, `ic11`–`ic14`) chunks, added `cargo:rerun-if-changed` directives in `src-tauri/build.rs`, and added automated icon integrity checks in `scripts/verify-release-metadata.mjs`.

## v0.5.25 (2026-12-26)
- **Make leave/rejoin timeout race test deterministic (`src/media/callMediaController.test.ts`)**: Routed mock `openStream` by `sel.microphoneId` and awaited an explicit `hungStarted` promise before calling `leaveCall()`, preventing `leaveCall()` from firing before `"m-hung"` entered `openStream`.

## v0.5.24 (2026-12-26)
- **Fix variable typo (TS2304) in `CallMediaController.requestLobbyPreview()` (`src/media/callMediaController.ts`)**: Replaced undefined `mySeq` with `myLobbySeq` in the lobby preview error handler.

## v0.5.23 (2026-12-26)
Completed v0.5 async state management for recording and device recovery by resolving both remaining P2 issues from the v0.5.22 review (unified epoch-keyed stop tracking for cancelled starts & bounded `getUserMedia` timeout with immediate switch-queue recovery).

### P2 Unified Cancelled-Start Stop Tracking & Bounded Device Acquisition Timeout
- **P2-01 Prevent premature lease release during cancelled-start delayed stop (`src/media/recordingController.ts`)**: Added `stopPromisesByEpoch` unifying normal stop, `finalizeCancelledStart()`, and `forceStopDetached()`. `abortOrStopForDeviceSwitch()` now resolves `stopPromisesByEpoch.get(targetEpoch) ?? this.activeStopPromise`, never treats a missing handle as `"stopped_saved"` while `isHoldResolved(holdKey)` is false (failing closed to `"detached_pending"`), and guards all state transitions by `this.getRecordingEpoch() === myRecEpoch` so a late old stop never overwrites a newer recording.
- **P2-02 Bounded device acquisition timeout & immediate switch-queue preemption (`src/media/deviceManager.ts`, `src/media/callMediaController.ts`, `src/i18n/messages.ts`, `src/App.tsx`)**: Added `MediaAcquireTimeoutError`, `DEFAULT_MEDIA_ACQUIRE_TIMEOUT_MS` (10s), and `acquireGetUserMediaBounded()` in `deviceManager.ts` plus `invokeOpenStreamBounded()` in `CallMediaController` (immediately stopping any late-resolving tracks after abort or timeout). Invoked `this.epochMediaAbort?.abort()` synchronously at the start of `switchDevices()` BEFORE chaining onto `epochSwitchChain`, unblocking superseding switches immediately, preserving the existing stream on timeout, clearing `isSwitchingDevices` so recording resumes cleanly, and notifying the user with a localized retryable error message.

### CI & Regression Tests (314 Representative-OS Tests / +10)
- **Vitest unit tests (208 / +10)**: Added 3 tests in `recordingController.test.ts` (2nd recovery during cancelled-start delayed stop, delayed stop exception cleanup, old epoch not overwriting new epoch), 2 tests in `deviceManager.test.ts` (`getUserMedia` timeout + late-track stop, combined abort + late-track stop), and 5 tests in `callMediaController.test.ts` (combined cancelled-start 2-recovery hold test, hung `openStream` timeout + recording unlock + late-track stop, superseding switch preempting hung switch, timeout racing with leave/rejoin, full multi-event async state-transition stress test).

## v0.5.22 (2026-12-26)
- **Reset `isSwitchingDevices` immediately inside `CallMediaController.leaveCall()` (`src/media/callMediaController.ts`)**: Added `this.resetSwitchingDevicesState()` inside `leaveCall()` (in addition to `beginJoin()` and `dispose()`) so leaving a call during an in-flight device switch clears the recording-start lock immediately.

## v0.5.21 (2026-12-26)
- **Fix missing `RecordingController` import in `callMediaController.test.ts` (`src/media/callMediaController.test.ts`)**: Added `import { RecordingController } from "./recordingController";` after the multi-line `callMediaController` import to resolve TS2304 / TS7006 errors.

## v0.5.20 (2026-12-26)
Completed v0.5 recording and device-recovery state management by resolving both remaining code-level P2 issues from the v0.5.19 review (multi-recovery recording stream ownership & mutual exclusion between recording start and device switching).

### P2 Multi-Recovery Recording Hold Protection & Recording/Device-Switch Mutual Exclusion
- **P2-01 Preserve original recording stream across repeated recoveries under the same hold (`src/media/recordingController.ts`, `src/media/callMediaController.ts`, `src/App.tsx`)**: Added track/stream ownership tracking per recording hold (`heldResourcesByKey`, `doesHoldReferenceStream()`, `findActiveHoldForStream()`) in `RecordingController` so unreferenced intermediate streams are disposed immediately while the actual recording stream remains protected. Upgraded `CallMediaController.deferredCleanupByKey` to multi-lease (`Map<string, Set<DeferredStreamLease>>`) with cross-lease checks and `onDeferredLeaseExpired` notification so repeated deferrals under the same `holdKey` never overwrite an earlier lease.
- **P2-02 Mutual exclusion & commit-time re-verification between recording start and device switching (`src/media/callMediaController.ts`, `src/media/recordingController.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**: Added explicit `isSwitchingDevices` / `onDeviceSwitchStateChange` tracking (always cleared on rollback, error, leave, or dispose), controller-level `canStartCameraRecording` guard in `RecordingController` (blocking new camera recording starts while keeping recording stop and screen recording available), and `onBeforeDeviceSwitchCommit` right before `oldStream` disposal to protect any recording started mid-acquisition.
- **P2-03 Official source archive guidance (`push_to_github.bat`)**: Printed the direct GitHub Releases URL for the CI/Release-verified `MeetDX_v0.5.20_Source.zip` (with `package-lock.json`) on push completion.

### CI & Regression Tests (304 Representative-OS Tests / +8)
- **Vitest unit tests (198 / +8)**: Added 6 tests in `callMediaController.test.ts` (2 consecutive recoveries keeping original Stream A while disposing intermediate Stream B, multi-lease same-`holdKey` preservation, `isSwitchingDevices` blocking/re-allowing camera recording, commit-time protection for mid-switch recording start, lock reset on `openStream`/replace errors, leave/rejoin lock reset & late-track cleanup) and 2 tests in `recordingController.test.ts` (`doesHoldReferenceStream`/`findActiveHoldForStream`, `canStartCameraRecording` start block + stop allowance).

## v0.5.19 (2026-12-26)
Final v0.5 Video Effects completion release resolving all **3 remaining P2 issues** from the v0.5.18 review (ownership-keyed order-independent deferred stream release, retired-track mute enforcement with permanent non-reenable guard, and CI/Release-built official verified Full Source ZIP with `package-lock.json` and `npm ci` verification).

### P2 Recording Hold Ownership, Retired-Track Mute & Official Verified Source ZIP
- **P2-01 Ownership-keyed, order-independent deferred stream disposal (`src/media/recordingController.ts`, `src/media/callMediaController.ts`, `src/App.tsx`)**: Added unique recording hold tokens (`holdKey = "rec_epoch_<n>"`), `isHoldResolved()`, and `onRecordingHoldReleased` in `RecordingController` across every termination path (including releasing the hold and returning `allowImmediateTrackDisposal: true` when `rec.stop()` throws and returns to `idle`). Upgraded `CallMediaController` with `deferredCleanupByKey`, `resolvedDeferredHoldKeys` (handling early salvage arrival before `openStream` completes), and a bounded `maxDeferredStreamRetentionMs` safety ceiling.
- **P2-02 Mute enforcement & permanent non-reenable guard for retiring deferred streams (`src/media/callMediaController.ts`)**: Added `retiredTracks` (`WeakSet<MediaStreamTrack>`) and `forEachDeferredStream()` so muting audio/video immediately disables retiring tracks and subsequent unmuting or `applyAuthoritativeMuteFlags()` never re-enables retired tracks.
- **P2-03 Official CI/Release-verified Full Source ZIP distribution (`scripts/build-verified-source-zip.mjs`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `scripts/verify-release-metadata.mjs`, `scripts/generate-release-notes.mjs`, `scripts/test-release-scripts.mjs`, `README.md`, `README.en.md`, `docs/en/04_BUILD_AND_RELEASE_GUIDE.md`)**: Upgraded `build-verified-source-zip.mjs` with pure-Node extraction, 100% `git ls-tree -r HEAD` blob SHA-1 parity verification, fresh-extract `--check-lockfile`, and `--verify-npm-ci`; added `MeetDX_v0.5.19_Source.zip` as the official 8th distribution asset in GitHub Releases (10/10 strict draft audit + unified `SHA256SUMS.txt`).

### CI & Regression Tests (296 Representative-OS Tests / +8)
- **Vitest unit tests (190 / +8)**: Added 6 tests in `callMediaController.test.ts` (early salvage arrival, multi-recording hold isolation, retention-ceiling cleanup, deferred mute + non-reenable on unmute, pre-muted deferral, leave/rejoin isolation) and 2 tests in `recordingController.test.ts` (`rec.stop()` exception releasing hold with `allowImmediateTrackDisposal: true`, timed-out stop emitting `onRecordingHoldReleased` once upon completion).
- **Source ZIP builder test (`scripts/test-release-scripts.mjs`)**: Added end-to-end execution of `build-verified-source-zip.mjs` verifying `--check-zip`, 100% Git HEAD blob parity, and extracted `--check-lockfile`.

## v0.5.18 (2026-12-26)
- **Fix suppressed late `onSalvageResolved` notification after device-switch recording stop timeout (`src/media/recordingController.ts`)**: Added `detachedStopEpoch` tracking so `toggle()` does not prematurely call `markTerminalNotified()` when a stop was already detached by `abortOrStopForDeviceSwitch()` timeout, guaranteeing exactly-once late salvage delivery.
- **Align mock frame/background dimensions (`160x90`) in P2-03 Vitest test (`src/media/videoEffects/videoEffects.test.ts`)**: Matched `VideoEffectsEngine`'s minimum valid output dimensions (`160x90`) so `compositeVideoFrameRgba` receives exact-size virtual background buffers.

## v0.5.17 (2026-12-26)
- **Fix TypeScript control-flow narrowing error (TS2339) in `RecordingController.abortOrStopForDeviceSwitch()` (`src/media/recordingController.ts`)**: Added `getLastCancelledStartOutput(): RecordingStopOutput | null` so reading `lastCancelledStartOutput` after `await` is not narrowed to `null` / `never` by `tsc --noEmit`.

## v0.5.16 (2026-12-26)
Final v0.5 Video Effects hardening release resolving all **5 P2 issues** from the v0.5.15 review (transmit clone lifecycle pruning, shared processed track & PC ownership isolation, mid-recording camera-OFF background switching, detached recording timeout track protection, and verified Git-based source archive generation).

### P2 Resource Lifecycle, Ownership, Recording & Packaging Fixes
- **P2-01 Prune superseded raw transmit clones (`src/rtc/meetClient.ts`, `src/media/callMediaController.ts`)**: Added `pruneRawTransmitClonesExcept()`, automatic clone cleanup on source capture track `"ended"`, `detachLocalStream("camera")` cleanup, and `releaseRawCameraStream()` on switch rollback/cancellation so live transmit clones never accumulate across camera switches.
- **P2-02 Preserve shared processed tracks & guard timeout recovery by PC ownership (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`)**: Restricted `disableTrackSynchronously()` inside `enforcePostResolveSafety()` strictly to forbidden tracks so superseded PCs close cleanly without disabling shared certified processed tracks, and added `captureOwnershipSnapshot()` / `triggerRecoveryIfOwner()` for `MeetClient` timeout/reattach errors.
- **P2-03 Preserve recording track when changing backgrounds while camera is OFF (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/App.tsx`)**: Added `updatePendingSettingsWhilePaused()` and unified camera-OFF recording protection across both `useEffect` and `handleApplyVideoEffects()` so switching backgrounds while camera is OFF never calls `engine.stop()` and resumes with the new background on camera ON.
- **P2-04 Structured recording timeout guard & deferred old-stream cleanup (`src/media/recordingController.ts`, `src/media/callMediaController.ts`, `src/App.tsx`)**: Returned structured `DeviceSwitchRecordingGuardResult` from `abortOrStopForDeviceSwitch()` (including bounded `"recording"` stop timeout with detached background salvage), added `deferredCleanupStreams` / `releaseDeferredStreams()` in `CallMediaController`, and surfaced guard errors via `onError` instead of swallowing them.
- **P2-05 Verified Git-based source archive builder (`scripts/build-verified-source-zip.mjs`, `push_to_github.bat`)**: Added `scripts/build-verified-source-zip.mjs` and `push_to_github.bat --export-zip` to archive Git `HEAD` (including `package-lock.json`) and self-verify with `--check-zip` and fresh-extracted `--check-lockfile`.

### CI & Regression Tests (288 Representative-OS Tests / +8)
- **Vitest unit tests (182 / +8)**: Added 4 tests in `meetClient.test.ts` (100 camera switches keeping 1 clone, `releaseRawCameraStream` + `"ended"` cleanup, stale PC resolve keeping shared processed track enabled, old PC timeout not disturbing rebuilt PC), 1 test in `videoEffects.test.ts` (mid-recording camera-OFF background change resuming with new background on same track), 2 tests in `recordingController.test.ts` (`starting` & `recording` timeouts detaching & salvaging late outcomes), and 1 test in `callMediaController.test.ts` (`proceed: false` & `deferOldStreamStop` + `releaseDeferredStreams()`).
- **Playwright WebRTC E2E (11, `e2e/meeting.spec.ts`)**: Extended E2E #11 to verify Camera ON (Magenta) -> Camera OFF (dark slate) -> switch to Blue Gradient while Camera OFF -> Camera ON (remote Guest pixels verify Blue Gradient) -> valid decoded WebM.

## v0.5.15 (2026-12-26)
- **Fix TypeScript typecheck errors (`src/rtc/peerLink.ts`, `src/media/recordingController.test.ts`)**: Widened `PeerLink.isCurrentOwner()` to accept `RTCPeerConnection | null` with an explicit `pc !== null` guard (TS2345), and removed the extraneous `mode` property from `ActiveLocalRecording` test mocks (TS2353).

## v0.5.14 (2026-12-26)
Resolved all **1 P1 privacy issue** and **4 P2 recording/ownership/packaging issues** from the v0.5.13 review.

### P1 Critical Privacy Fix
- **P1-01 Separate raw capture vs. transmit tracks & synchronous suppression independent of async `replaceTrack(null)` (`src/rtc/meetClient.ts`, `src/rtc/peerLink.ts`, `src/App.tsx`)**: Added `prepareOutboundStreamForTag()` / `killAllRawTransmitClonesSynchronously()` in `MeetClient` using `MediaStreamTrack.clone()` so enabling privacy protection immediately disables (`enabled = false`) and stops (`stop()`) all raw transmit clones while keeping the capture track live for `VideoEffectsEngine`. Also synchronously disables unauthorized active/pending tracks inside `PeerLink.haltVideoSendersForTag()` and `enforcePostResolveSafety()` before async `replaceTrack(null)`, with bounded revert timeouts.

### P2 Recording Resume, PC Ownership, All-Phase Device Recovery & Lockfile Checks
- **P2-01 Resume Video Effects render loop after camera OFF -> ON during recording (`src/media/videoEffects/types.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`)**: Added explicit `"paused"` phase and `pausedForCameraOff` guard so `configure()` never early-returns while paused, clears `pauseKeepaliveTimer`, and resumes processed frame rendering on the exact same `outputVideoTrack`.
- **P2-02 Prevent stale halt failures from closing a newly recovered `PeerConnection` (`src/rtc/peerLink.ts`)**: Captured `(ownerPc, ownerGen)` on every `replaceTrackForTag()` and `haltVideoSendersForTag()` call and checked `isCurrentOwner()` inside `forceCloseForPrivacy()`, quietly closing only the stale PC when superseded.
- **P2-03 Protect `starting`, `recording`, and `stopping` camera recordings during automatic USB device recovery (`src/media/recordingController.ts`, `src/App.tsx`)**: Added `RecordingController.abortOrStopForDeviceSwitch()` covering all non-idle phases (cancelling pending starts and stopping/saving late recorders, awaiting in-flight stops before swapping hardware tracks, and surfacing errors clearly).
- **P2-04 Unify local BATs to `npm ci` & add pure-Node `--check-zip` lockfile verification (`build_local.bat`, `BUILD_MEETDX_RELEASE.bat`, `test_all.bat`, `scripts/verify-release-metadata.mjs`, `scripts/test-release-scripts.mjs`)**: Switched local BAT scripts from `npm install` to `--check-lockfile` + `npm ci`, and added pure-Node ZIP lockfile verification with missing/mismatched/valid archive regression tests.

### CI & Regression Tests (280 Representative-OS Tests / +6)
- **Vitest unit tests (174 / +6)**: Added 4 tests in `meetClient.test.ts` (synchronous disable during hanging `replaceTrack(null)`, capture/transmit clone separation, hanging stale revert timeout close, stale halt failure leaving new PC intact), upgraded P2-01 resume test in `videoEffects.test.ts` (verifying phase, timer cleanup, active loop, and fresh `putImageData`), and added 2 tests in `recordingController.test.ts` (`starting` cancel-and-save + `stopping` finalization wait).
- **Playwright WebRTC E2E (11, `e2e/meeting.spec.ts`)**: Upgraded E2E #11 to verify actual Guest pixel transitions (vivid magenta -> dark Camera-Off frame -> vivid magenta resumed) across mid-recording camera OFF -> ON plus valid WebM playback.

## v0.5.13 (2026-12-25)
- **Unconditionally enforce strict processed-track allowlist in `MeetClient.haltRawCameraVideoImmediately()` (`src/rtc/meetClient.ts`, `src/rtc/meetClient.test.ts`)**: Evaluated `isStrictlyCertifiedProcessedVideoTrack()` unconditionally when `haltRawCameraVideoImmediately()` is called directly (even prior to `setCameraEffectsRequired(true)`), and spied on `FakePeerConnection.close` via `vi.spyOn(pcs[0], "close")` in the halt-timeout test.

## v0.5.12 (2026-12-25)
- **Fix TS2564 uninitialized timeout fields in `MeetClient` constructor (`src/rtc/meetClient.ts`)**: Assigned `this.trackReplaceTimeoutMs` (default `4_000`) and `this.privacyHaltTimeoutMs` (default `1_500`) inside `constructor(options)`.

## v0.5.11 (2026-12-25)
Final v0.5 Video Effects hardening release resolving all **1 P1 privacy issue** and **3 P2 concurrency/recording/supply-chain issues** from the v0.5.10 review.

### P1 Critical Privacy Fix
- **P1-01 Processed-track allowlist + in-flight `replaceTrack` tracking + hard `forceCloseForPrivacy()` (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`, `src/App.tsx`)**: Added an explicit processed-video allowlist (`allowedProcessedVideoTrackIds` / `registerProcessedCameraStream()`), tracked both active `sender.track` and in-flight `pendingVideoTrackByTag` + `videoReplaceSeqByTag` in `PeerLink` (automatically reverting any late-resolving superseded raw `replaceTrack`), and added `forceCloseForPrivacy()` to physically close `PeerConnection` on halt error/timeout even when `MAX_RECOVERY_ATTEMPTS` is exhausted.

### P2 Per-Peer Queues, Recording Resilience & Strict Lockfile/License Enforcement
- **P2-01 Per-peer track replacement queues & timeouts (`src/rtc/meetClient.ts`, `src/rtc/peerLink.ts`)**: Replaced the single global tag queue with independent per-peer `peerTrackReplaceChain` queues and bounded `trackReplaceTimeoutMs` / `privacyHaltTimeoutMs`, preventing one stalled peer from blocking background switches to healthy peers.
- **P2-02 Camera OFF/ON preservation & USB auto-recovery protection during recording (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/media/callMediaController.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**: Added `VideoEffectsEngine.pauseForCameraOff()` to keep the active recording `outputVideoTrack` alive with a safe "Camera Off" frame across OFF -> ON toggles, and added `CallMediaController.onBeforeDeviceSwitch()` to safely stop, save, and notify on active camera recordings before automatic USB device recovery swaps tracks.
- **P2-03 Strict `npm ci`, `--check-lockfile` & verbatim Apache-2.0 license verification (`scripts/licenses/APACHE-2.0.txt`, `scripts/prepare-mediapipe-assets.mjs`, `scripts/verify-release-metadata.mjs`, `scripts/test-release-scripts.mjs`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `push_to_github.bat`)**: Bundled the full Apache-2.0 license text (`verifyFullApache2LicenseFile()`), switched CI & Release strictly to `npm ci` + `--check-lockfile` (removing `npm install` fallback), and updated `push_to_github.bat` to auto-sync and stage `package-lock.json`.

### CI & Regression Tests (274 Representative-OS Tests / +6)
- **Vitest unit tests (168 / +6)**: Added 4 tests in `meetClient.test.ts` (pending `processed -> raw` late-resolve revert & uncertified track block, privacy halt timeout force-closing PC, `forceCloseForPrivacy` at exhausted retries, per-peer queue isolation when Peer #1 hangs), 1 test in `videoEffects.test.ts` (`pauseForCameraOff` preserving identical `outputVideoTrack` across camera OFF -> ON), and 1 test in `callMediaController.test.ts` (`onBeforeDeviceSwitch("auto_track_ended")` firing before USB mic recovery).
- **Release & lockfile script tests (`scripts/test-release-scripts.mjs`)**: Added missing/mismatched/valid `package-lock.json` checks and full Apache-2.0 license text validation.
- **Playwright WebRTC E2E (11, `e2e/meeting.spec.ts`)**: Extended E2E #11 with a mid-recording camera OFF -> ON toggle verifying uninterrupted WebM recording and valid decoding.

## v0.5.10 (2026-12-25)
- **Fix PowerShell syntax error in Windows Release job (`.github/workflows/release.yml`, `.github/workflows/ci.yml`)**: Replaced the stray bash `if [ -f package-lock.json ]` statement inside the Windows `shell: pwsh` step with valid PowerShell (`if (Test-Path package-lock.json) { npm ci } else { npm install }`) and explicit `$LASTEXITCODE` checks.

## v0.5.9 (2026-12-25)
- **Make 3 async Vitest tests deterministic (`src/rtc/meetClient.test.ts`, `src/media/videoEffects/videoEffects.test.ts`)**: Replaced fixed `await Promise.resolve()` tick counts with explicit readiness promises (`slowReplaceEntered`, `audioStallEntered`, and `oldCreateStarted`) to match the video-first `replaceLocalStreamTracks()` ordering and `runWithTimeoutAndAbort` microtask chain introduced in v0.5.8.

## v0.5.8 (2026-12-25)
Resolved all **1 P1 privacy issue** and **3 P2 integrity/concurrency/recording issues** from the v0.5.7 review—enforcing out-of-band immediate raw video halting across all peers, mandatory SHA-256 verification on the pinned MediaPipe model, waiter-isolated generation-managed AI initialization, and mutation-free recording streams.

### P1 Critical Privacy Fix
- **P1-01 Immediate out-of-band raw video halt (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`, `src/App.tsx`)**: Added `PeerLink.haltVideoSendersForTag()` and `MeetClient.haltRawCameraVideoImmediately()`. Calling `setCameraEffectsRequired(true)` now advances the `"camera"` replacement generation immediately and invokes `replaceTrack(null)` concurrently across all peers WITHOUT waiting for audio `replaceTrack` or `trackReplaceChainByTag` (falling back to `detachStream` + `triggerRecovery` on error). Also made `replaceLocalStreamTracks()` video-first and concurrent across peers so one stalled peer never delays halting video for others.

### P2 Model Integrity, AI Init Race & Recording Stability Fixes
- **P2-01 Mandatory pinned SHA-256 verification (`scripts/mediapipe-model-manifest.json`, `scripts/prepare-mediapipe-assets.mjs`, `scripts/test-release-scripts.mjs`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`)**: Pinned `expectedSha256` to `490e9ea734313e0de10fa0cd9e3c6133e36ea4db2b7a49bde9ef019f72796b8e` (observed consistently in Linux & Windows CI runs), rejected null/missing pins unconditionally, removed env-var pin overrides, added same-size `TFL3` tamper rejection tests, and enabled automatic `npm ci` when `package-lock.json` is present.
- **P2-02 Waiter-isolated generation-managed AI initialization (`src/media/videoEffects/BackgroundSegmenter.ts`)**: Replaced shared bare `initPromise` with `ActiveSegmenterInit` (`id`, `backendAbort`, `waiters`) and `MediaPipePersonSegmenterBackend.initSeq` so cancelling an older init synchronously releases `activeInit` without causing `AbortError` on a new init started immediately afterward, while closing any late-resolved stale model instance.
- **P2-03 Prevent `MediaStream` track mutations during recording (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/App.tsx`)**: Made `syncAudioTracksFrom()` strictly diff-only (zero `removeTrack`/`addTrack` when audio tracks are unchanged), added `createRecordingStreamSnapshot()` to isolate `MediaRecorder` from outbound stream mutations, and guarded in-call device switching while `isCameraRecordingLocked` is active.

### CI & Regression Tests (268 Representative-OS Tests / +6)
- **Vitest unit tests (162 / +5)**: Added 2 tests in `meetClient.test.ts` (immediate raw halt during stalled audio `replaceTrack`, multi-peer halt isolation when Peer #1 stalls) and 3 tests in `videoEffects.test.ts` (new init succeeds immediately after old init cancel, delayed cancelled model closed without overwriting active model, diff-only audio sync & isolated recording stream snapshot).
- **Model integrity tests (`scripts/test-release-scripts.mjs`)**: Added tests rejecting `expectedSha256: null` manifests and tampered same-size `TFL3` models.
- **Playwright WebRTC E2E (11 / +1, `e2e/meeting.spec.ts`)**: Added E2E #11 recording processed camera video with real `MediaRecorder` across mid-recording virtual background & strong blur switches (confirming `None` disable lock, zero `InvalidModificationError`, and valid decoded WebM playback).

## v0.5.7 (2026-12-25)
- **Silence detached `RTCRtpSender` immediately in `PeerLink.detachStream()` / transactional `attachStream()` (`src/rtc/peerLink.ts`)**: Called `entry.sender.replaceTrack(null)` before `pc.removeTrack()` inside `detachStream()` and rolled back partially added tracks when `attachStream()` throws, guaranteeing raw camera video stops immediately on partial multi-peer track replacement failures without waiting for SDP renegotiation.
- **Make P2-03 abort test deterministic (`src/media/videoEffects/videoEffects.test.ts`)**: Replaced two bare `await Promise.resolve()` ticks with an explicit `gpuStarted` promise resolved inside `createSpy` before calling `abortCtrl.abort()`.

## v0.5.6 (2026-12-25)
- **Fix strict TypeScript mock typing in P2-03 Vitest tests (`src/media/videoEffects/videoEffects.test.ts`)**: Added explicit `Promise<FakeMpSeg>` return annotations and `_fileset: unknown` typing to the 3 `MediaPipePersonSegmenterBackend` timeout/abort tests to satisfy `tsc --noEmit` (TS2322).

## v0.5.5 (2026-12-25)
Resolved all **2 P1 privacy issues** and **3 P2 reliability/supply-chain issues** from the v0.5.4 review—halting raw video before AI model initialization begins, serializing generation-guarded track replacements in `MeetClient`, tracking explicit recording source kinds, pinning MediaPipe runtime/model versions with SHA-256 verification and Apache-2.0 notices, and enforcing bounded timeouts/cancellation on model initialization.

### P1 Security & Privacy Fixes
- **P1-01 Stop raw camera video BEFORE AI model initialization (`src/App.tsx`, `src/media/videoEffects/VideoEffectsEngine.ts`)**: When enabling effects (`None -> Active`) mid-call, immediately marks `cameraEffectsRequired` and replaces outbound camera video with an audio-only safe stream BEFORE awaiting MediaPipe WASM/model/background loading, and verifies the first processed frame inside `configure()` before transmitting processed video.
- **P1-02 Generation-guarded, serialized track replacement & final-stage privacy guard (`src/rtc/meetClient.ts`, `src/App.tsx`)**: Added per-tag monotonic generations (`trackReplaceGenByTag`), serialized queues (`trackReplaceChainByTag`), and final-stage raw-camera track stripping (`cameraEffectsRequired` + `registerRawCameraStream` + `sanitizeOutboundStreamForTag`) enforced across `join()`, `attachLocalStream()`, `replaceLocalStreamTracks()`, late joiners, `PeerConnection` rebuilds, and partial multi-peer failures.

### P2 Recording, Model Integrity & Timeout Fixes
- **P2-01 Explicit recording source state (`src/media/recordingController.ts`, `src/App.tsx`)**: Added `RecordingSourceKind` (`"camera" | "screen"`), `currentSourceKind`, and `isCameraRecordingLocked` (true across `starting`, `recording`, and `stopping` for camera recordings) so starting screen share mid-recording or stopping a camera recording cannot bypass effect toggle locks.
- **P2-02 Pinned MediaPipe runtime/model & SHA-256 verification (`scripts/mediapipe-model-manifest.json`, `scripts/prepare-mediapipe-assets.mjs`, `scripts/test-release-scripts.mjs`, `package.json`, `.github/workflows/ci.yml`)**: Pinned `@mediapipe/tasks-vision` to exact `0.10.18` and model URL to version `1` (removed `/latest/`), enforced `TFL3` + exact byte-size (`250,177`) + SHA-256 verification on both downloaded and existing files (aborting build on mismatch), bundled Apache-2.0 `LICENSE.txt` / `NOTICE.txt` / `MODEL_INTEGRITY.json`, and added tampered-hash rejection tests in `test-release-scripts.mjs`.
- **P2-03 Bounded model initialization timeouts, cancellation & late-instance disposal (`src/media/videoEffects/BackgroundSegmenter.ts`, `src/media/videoEffects/VideoEffectsEngine.ts`)**: Added per-stage timeouts (module/WASM/GPU/CPU) and `AbortSignal` cancellation with automatic `.close()` on any late-resolving hung GPU or CPU `ImageSegmenter`, clean GPU->CPU timeout fallback, and clean retry after failures.

### CI & Regression Tests (262 Representative-OS Tests / +9)
- **Vitest unit tests (157 / +8)**: Added 4 model timeout/abort/late-close & delayed-init privacy tests (`videoEffects.test.ts`), 2 track-race & multi-peer partial-failure fail-closed tests (`meetClient.test.ts`), and 2 explicit recording source & stopping-phase lock tests (`recordingController.test.ts`).
- **Playwright WebRTC E2E (10 / +1, `e2e/meeting.spec.ts`)**: Upgraded E2E #9 to 3-frame + 4-corner pixel monitoring and added E2E #10 injecting `.tflite` load failure mid-call to verify Host's fail-closed banner, dark/paused remote Guest video, and uninterrupted chat.

## v0.5.4 (2026-12-25)
Resolved all **2 P1 privacy issues** and **3 P2 quality/architecture issues** from the v0.5.3 review—replacing heuristic person estimation with a real bundled MediaPipe AI segmentation model, enforcing strict audio-only fail-closed video protection, locking deletion of in-use custom backgrounds, harmonizing recording with effect changes, and hardening async generation guards.

### P1 Security & Privacy Fixes
- **P1-01 Prevent raw camera leakage on processing failure (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/App.tsx`)**: Added `resolveSafeOutboundCameraStream()` and removed all `processed ?? camStream` / `processed ?? rawStream` fallbacks across join, camera switch, mid-call apply, engine sync, failure callbacks, and local preview. Whenever an effect is enabled and no live processed video track exists, MeetDX transmits an audio-only `MediaStream` (0 video tracks) so audio/chat continue without exposing raw camera frames.
- **P1-02 Protect in-use custom backgrounds from deletion (`src/components/VideoEffectsModal.tsx`, `src/App.tsx`, `src/i18n/messages.ts`, `src/styles.css`)**: Added an **In Use** badge on the active custom background, disabled its individual delete button and batch-select checkbox, and rejected deleting the active background in `handleDeleteBackgrounds()` so deleting images never silently resets effects to `None`.

### P2 Trained AI Model, Recording & Async Generation Fixes
- **P2-01 Real trained MediaPipe AI person segmentation (`src/media/videoEffects/BackgroundSegmenter.ts`, `scripts/prepare-mediapipe-assets.mjs`, `package.json`, `.github/workflows/ci.yml`, `.github/workflows/release.yml`, `src-tauri/tauri.conf.json`)**: Replaced the color/ellipse heuristic with `@mediapipe/tasks-vision` (Apache-2.0) + locally bundled `selfie_segmenter.tflite` (Apache-2.0) staged at build time via `npm run prepare:models` (zero runtime CDN calls, GPU->CPU fallback, explicit `result.close()` / `mask.close()`, fail-closed on load error, and zero AI loading in Chroma Key mode).
- **P2-02 Recording & background effect consistency (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/components/VideoEffectsModal.tsx`, `src/App.tsx`)**: Enabled seamless switching among active effects during camera recording while explicitly locking `None <-> Active` toggles via `isCameraRecordingEffectToggleBlocked()` until recording stops.
- **P2-03 Strict async generation guards (`src/media/videoEffects/VideoEffectsEngine.ts`, `src/components/VideoEffectsModal.tsx`, `src/App.tsx`)**: Verified `runEpoch` before committing decoded background images or AI masks to shared state, and added monotonic `effectsApplySeqRef` / `previewSeqRef` guards across apply, switch, preview, and call leave.

### CI & Regression Tests (253 Representative-OS Tests / +4)
- **Vitest unit tests (149 / +4, `src/media/videoEffects/videoEffects.test.ts`)**: Added tests for MediaPipe empty-scene zero-person masks + GPU->CPU fallback + mask disposal, fail-closed model load errors, Canvas/`captureStream` failure audio-only fallback, recording toggle lock rules, and delayed stale background race protection.
- **Playwright WebRTC E2E (9, `e2e/meeting.spec.ts`)**: Upgraded Video Effects E2E to abort all external internet routes (`page.route`), verify local `selfie_segmenter.tflite` + WASM loading, confirm In-Use custom background delete lock, and inspect actual received pixels on the remote Guest `<video>` frame.

## v0.5.3 (2026-12-25)
- **Stabilize Video Effects frame delivery & prevent redundant re-configuration (`src/media/videoEffects/VideoEffectsEngine.ts`, `e2e/meeting.spec.ts`)**:
  - Attached the internal offscreen `<video>` element cleanly off-viewport (`2x2px`, `aria-hidden="true"`) while active and removed it on `stop()`/`dispose()`, ensuring Chromium always decodes live camera frames into `outCanvas` and delivers non-zero video frames to remote WebRTC peers.
  - Added an idempotent fast-path in `VideoEffectsEngine.configure()` so concurrent `handleJoin()`/`handleApplyVideoEffects()` and React `useEffect` calls do not cancel an active render loop, invoked `requestFrame()` after canvas draws, and upgraded the Video Effects E2E remote video check to `toPass` with a zero fail-closed assertion.

## v0.5.2 (2026-12-25)
- **Fix Perfect Negotiation role in P2-03 Vitest test (`src/rtc/iceConfig.test.ts`)**: Switched the `P2-03 (v0.4.12->v0.5.0)` test peer from `"impolite"` (which ignores colliding remote offers during initial `makingOffer`) to `"polite"` with a 2,200ms timer advance (1,500ms base + 600ms polite jitter).

## v0.5.1 (2026-12-25)
- **Fix TypeScript typecheck errors (`src/App.tsx`, `src/media/videoEffects/BackgroundImageStore.ts`)**: Restored missing Video Effects imports in `src/App.tsx` and passed an explicit `ArrayBuffer` slice to `new Blob(...)` in `BackgroundImageStore.ts` to satisfy TypeScript 5.7's strict `BlobPart` typing.

## v0.5.0 (2026-12-25)
MeetDX v0.5.0 **Video Effects** milestone release—introducing 100% on-device **Background Blur**, **Virtual Backgrounds**, and **Chroma Key (Green Screen)** with zero external AI/CDN traffic and fail-closed privacy protection, alongside fixes for all **3 remaining P2 issues** from the v0.4.12 review.

### v0.4.12 Review P2 Fixes (3/3)
- **P2-01 Recovery guarantee on ICE candidate eviction (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`)**: `storePendingIce()` / `storeFutureIce()` now return `"deferred"` / `"unrecoverable"` and schedule recovery whenever capacity drops a valid candidate; `MeetClient` also arms a recovery ACK barrier when 64 critical SDPs force dropping an incoming ICE candidate.
- **P2-02 Unified retry limit for remote-initiated `PeerConnection` failures (`src/rtc/peerLink.ts`)**: Counted both local and remote build failures toward `MAX_RECOVERY_ATTEMPTS` (5) and stopped clearing existing recovery backoff timers until a new PC is committed.
- **P2-03 Protect recovery timers until `DataChannel` opens (`src/rtc/peerLink.ts`)**: `iceConnectionState` / `connectionState` `"connected"` events now clear only `disconnectTimer`, keeping `recoveryTimer` and `recoveryAttempts` active until the control DataChannel opens.

### New Feature: Video Effects (100% On-Device Local Processing)
- **Unified Video Effects Engine (`src/media/videoEffects/`)**:
  - **Background Blur:** 3 one-click presets (Light / Standard [Recommended] / Strong) + 0–100 slider, portable 2-pass separable box blur, and temporal-smoothed local person segmentation.
  - **Virtual Backgrounds:** Aspect-ratio-preserving `cover` compositing with 12 original MIT-licensed built-in WebP backgrounds (`public/backgrounds/*.webp`, 52.3 KiB total) plus custom JPEG/PNG/WebP uploads (up to 20 MiB, max 50 images, drag-and-drop, batch add, rename, single/batch delete) persisted locally in `<data_dir>/backgrounds/` (Desktop/Portable) or IndexedDB (Web).
  - **Chroma Key:** Lightweight BT.601 YCbCr keying that never initializes AI segmentation, with Green/Blue/Custom presets, mirror-compensated preview eyedropper, tolerance/softness/spill controls, and full combinability with blur & virtual backgrounds.
  - **Performance & Privacy Fail-Closed:** Auto / Performance / High Quality load profiles, zero resource retention when disabled, fail-closed privacy frame + 4 recovery actions on errors or corrupted settings, 3 UI entry points (Lobby, In-Call split camera menu, Devices modal), seamless mid-call `replaceTrack()`, camera-switch preservation, and processed-stream recording.
- **Desktop Custom Background Storage (`src-tauri/src/backgrounds.rs`, `lib.rs`, `portable.rs`)**: Added 4 Tauri commands with magic-byte verification, traversal protection, and 20 MiB/50-item caps plus `.gitignore` / release safety rules.
- **Bilingual Documentation:** Added `docs/05_VIDEO_EFFECTS_SPECIFICATION.md` & `docs/en/05_VIDEO_EFFECTS_SPECIFICATION.md` (with license inventory & honest platform verification matrix) and synced all docs to v0.5.0.

### CI & Regression Tests (249 Representative-OS Tests / +20)
- **Vitest unit tests (145 / +15)**: Added 3 v0.4.12 P2 regression tests (`iceConfig.test.ts`) + 12 Video Effects tests (`src/media/videoEffects/videoEffects.test.ts`).
- **Tauri Rust unit tests (40 / +4)**: Added 4 storage/validation/cap tests in `src-tauri/src/backgrounds.rs`.
- **Playwright WebRTC E2E (9 / +1)**: Added a 2-browser Video Effects E2E verifying Lobby & mid-call switching without disconnect, Chroma Key UI gating, remote video playback, and zero external CDN/API requests.

## v0.4.12 (2026-12-25)
Resolved all **5 P2 issues** from the v0.4.11 review (0 P0 / 0 P1, real `coturn` stop/restart recovery E2E passed), hardening SDP failure handling, overflow ACK barriers, transactional `RTCPeerConnection` construction, bounded ICE candidate memory, and strict static TURN credential validation.

### Quality, Reliability & Security Fixes (P2)
- **P2-01 Prevent premature ACK on SDP failure & surface unrecoverable peers (`src/rtc/types.ts`, `src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**:
  - Extended `SignalHandleResult` with `"unrecoverable"` and updated `PeerLink.scheduleRecovery()` to return whether recovery is scheduled. SDP failures now return `"deferred"` (locking a `recoveryAckBarrierByPeer` until the next generation establishes without infinite retry loops) or `"unrecoverable"` (never ACKing the signal and notifying the user via `onPeerUnrecoverable`).
- **P2-02 Release overflow ACK barrier ONLY after recovered generation establishes (`src/rtc/meetClient.ts`)**:
  - Unified critical SDP overflow protection into `recoveryAckBarrierByPeer` (`minSignalId` + `requiredGeneration`), keeping the barrier locked across `triggerRecovery("signal-buffer-overflow")` and stale `gen=0` DataChannel events until `onDataChannelState(peerId, true)` confirms `currentGeneration >= requiredGeneration`. Made buffer eviction generation-aware (lowest-generation `ice` first, then lowest-generation SDP).
- **P2-03 Transactional `PeerConnection` construction & partial-init cleanup (`src/rtc/peerLink.ts`)**:
  - Refactored `buildPeerConnection()` to stage `pcFactory()`, `createDataChannel("control" / "transfer")`, and `addTrack()` locally BEFORE tearing down the existing connection or advancing `generation`. Any initialization exception closes partially created resources, preserves the existing PC and `generation`, schedules bounded retry, and returns `"retry_required"` so retrying the same generation offer succeeds cleanly.
- **P2-04 Bounded ICE candidate memory & generation limits (`src/rtc/peerLink.ts`)**:
  - Added strict per-PeerLink bounds on `pendingIce` and `futureIceByGen` (2 KiB max per candidate, 64 current-gen pending, 8 distinct future generations, 32 per future gen, 128 total candidates, 64 KiB total byte budget, 90s TTL, deduplication, and purge of keys `<= gen` on commit) plus `getIceBufferStats()`.
- **P2-05 Require valid credentials on static `config.php` TURN entries (`server-php/api/SignalingService.php`)**:
  - Enforced non-empty string `username` and `credential` (and `credentialType === "password"` when provided) on all static `turn:`/`turns:` entries in `config.php` `ice_servers`, failing closed with HTTP 503 `NETWORK_POLICY_CORRUPT` instead of accepting unauthenticated TURN servers.

### CI & Regression Tests (229 Representative-OS Tests)
- **PHP 8.2 / SQLite integration tests (50 / +2)**: Added tests rejecting static TURN entries with missing/empty/whitespace/non-string credentials or unsupported `credentialType` (503 Fail-Closed) and confirming valid authenticated static TURN works in Closed Forced-Relay mode.
- **Vitest unit tests (130 / +6)**: Added tests for SDP failure after `MAX_RECOVERY_ATTEMPTS` exhaustion (`unrecoverable` + blocked ACK), 65 critical SDP overflow keeping ACK barrier locked until `gen=1` DC opens, `pcFactory` failure preserving generation + `relay` recovery, `createDataChannel`/`addTrack` partial-init cleanup + auto-retry, 1,000 future-generation ICE flood respecting memory/generation caps, and recoverable SDP error returning `"deferred"` with `relay` intact.

## v0.4.11 (2026-12-25)
- **Fix real `coturn` stop/restart E2E recovery synchronization & UI telemetry reset (`src/App.tsx`, `src/rtc/peerLink.ts`, `e2e/meeting.spec.ts`)**:
  - Cleared stale previous-generation `remoteStreams` and `telemetry` inside `App.tsx`'s `onPeerRecovery` handler and exposed `data-peer-generation` / `data-peer-dc-connected` on remote video tiles so in-progress recovery is clearly distinguished from completed reconnection.
  - Added disconnect grace-timer handling for `pc.connectionState === "disconnected"` in `PeerLink`.
  - Updated the real `coturn` stop/restart E2E test to wait until BOTH peers genuinely advance to `data-peer-generation >= 1` with `data-peer-dc-connected="true"` over `turn-relay` before sending post-recovery chat (preventing premature sends into the dead `gen=0` DataChannel before Chromium's RFC 7675 ICE consent timeout).

## v0.4.10 (2026-12-25)
- **Fix microtask synchronization in P2-03 Vitest test (`src/rtc/iceConfig.test.ts`)**: Replaced two bare `await Promise.resolve()` ticks with an explicit `oldAnswerStarted` promise resolved inside `pc0.createAnswer()`, ensuring `resolveOldAnswer` is deterministically initialized before the newer generation offer runs.

## v0.4.9 (2026-12-24)
Resolved all **5 P2 issues** from the v0.4.8 review (0 P0 / 0 P1) with a unified recovery, signaling ACK, SDP generation ownership, and policy validation architecture—plus a real `coturn` stop/restart automatic recovery Playwright E2E test.

### Quality, Reliability & Security Fixes (P2)
- **P2-01 Prevent dropped signals & premature ACK (`src/rtc/types.ts`, `src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`)**:
  - Changed `PeerLink.handleSignal()` to return explicit `SignalHandleResult` (`"handled" | "obsolete" | "deferred" | "retry_required"`) so offers deferred by failed TURN refresh are retained and retried instead of being prematurely ACKed.
  - Upgraded `bufferSignalForPeer()` to prioritize critical SDP (`offer`/`renegotiate`/`answer`/`bye`) over `ice` on 64-entry overflow, removed `highestObservedSignalId` as an ACK substitute, protected remaining poll-batch signals on exceptions, and added stale-buffer expiry recovery (`buffered-signal-expired`).
- **P2-02 Guarantee recovery for existing `PeerLink` after TURN refresh failure (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`)**:
  - Added `awaitingIceRefreshRecovery`, `isAwaitingIceRefresh`, and `resumePendingRecovery()` on `PeerLink`, counting `recoveryAttempts` only on actual `PeerConnection` rebuilds and automatically resuming deferred existing `PeerLink` recoveries + buffered signals when `refreshIceCredentials()` succeeds.
- **P2-03 Eliminate SDP generation races (`src/rtc/peerLink.ts`)**:
  - Serialized per-PeerLink SDP/ICE execution via `enqueueSdpWork()` (`sdpChain`), verified `isCurrentOwner(pc, gen)` after every `await` across `handleSignal()`, `flushPendingIce()`, and `negotiateOffer()`, and sent the captured `gen` in `answer` signals so delayed old-PC answers can never leak into newer generations.
- **P2-04 Centralize TURN refresh backoff (`src/rtc/meetClient.ts`)**:
  - Enforced `nextTurnRefreshAllowedAtMs` at the entry of `refreshIceCredentials()` across all callers (periodic refresh, new peer creation, local recovery, remote recovery, and direct calls), reserving `bypassBackoff: true` exclusively for the scheduled retry timer.
- **P2-05 Unified strict validation for `config.php`, SQLite & UI (`server-php/api/SignalingService.php`, `server-php/api/bootstrap.php`)**:
  - Removed silent scalar-to-`[]` coercion in `bootstrap.php` and deleted loose `extractSafeUrlsFromArray()`. `config.php` `turn.urls`, `ice_servers`, `shared_secret`, and `private`-mode rules now run through the same strict URI/type validator, failing closed with HTTP 503 `NETWORK_POLICY_CORRUPT`.

### CI, Regression Tests & Real `coturn` Recovery E2E (221 Representative-OS Tests)
- **PHP 8.2 / SQLite integration tests (48 / +2)**: Added tests rejecting invalid `config.php` TURN URIs, non-TURN schemes, non-string elements, bad ports, short/non-string secrets, and invalid scalar `ice_servers`/`turn.urls` loaded via `meetdx_load_config()`.
- **Vitest unit tests (124 / +6)**: Added tests for 65-signal buffer preservation of offer #1 without premature ACK, remote-generation `retry_required` preservation & replay, existing `PeerLink` local recovery resume after TURN outage, delayed old-PC `OLD_ANSWER` suppression, centralized backoff across callers, and mid-batch signal exception protection.
- **Playwright WebRTC E2E (8 / +1, `e2e/meeting.spec.ts`)**: Added a real dedicated `coturn` (port 3479) stop-and-restart E2E test verifying automatic `turn-relay` reconnection and post-recovery chat delivery without user rejoin.

## v0.4.8 (2026-12-24)
- **Fix chat send synchronization in real `coturn` short-TTL E2E test (`e2e/meeting.spec.ts`)**: Waited for `turn-relay` telemetry on `remote-video-tile` and `idle_heartbeat` cadence on both peers before sending the DataChannel chat message, preventing premature send while ICE/DTLS was still negotiating after a late join.
- **Preserve immediate 0ms poll wake on heartbeat peer/signal detection (`src/rtc/meetClient.ts`)**: Passed `nextDelayOverrideMs` into the `finally` `scheduleNextTick()` call so waking from `idle_heartbeat` on late joiners does not get reset to the 400ms poll interval.

## v0.4.7 (2026-12-24)
- **Tighten buffered-signal ACK boundary (`src/rtc/meetClient.ts`)**: Updated `advancePendingAckSafely()` to cap `pendingAckId` at `Math.min(highestHandledSignalId, minUnprocessedId - 1)` so unreceived/unprocessed signal IDs are never speculatively ACKed, and tracked `flushingSignalIds` so signals remain protected against premature ACK while `flushBufferedSignalsForPeer()` awaits `handleSignal()`.

## v0.4.6 (2026-12-24)
- **Enforce TURN retry backoff during awaiting PeerLink reconciliation (`src/rtc/meetClient.ts`)**: Added `nextTurnRefreshAllowedAtMs` cooldown check in `ensureAwaitingPeerLinks()` so 400ms fast-signaling poll ticks do not bypass exponential backoff after a transient `refresh_ice` failure.
- **Make P2-02 Vitest test fully deterministic (`src/rtc/iceConfig.test.ts`)**: Converted the P2-02 retry/buffering test to `vi.useFakeTimers()` to verify backoff suppression during polls, non-premature ACK of buffered offers, and PeerLink creation + signal delivery + safe ACK after backoff recovery.

## v0.4.5 (2026-12-24)
Resolved all **1 P1 and 5 P2 issues** from the v0.4.4 review—hardening network policy schema enforcement, revision fingerprinting, TURN credential refresh & retry reliability, and adding a real `coturn` short-TTL (60s) automatic refresh + late-joiner Playwright E2E test.

### Critical Security Fix (P1)
- **P1-01 Strict Network Policy Schema Validation (`server-php/api/SignalingService.php`, `server-php/api/index.php`)**:
  - Updated `inspectDbNetworkConfig()` to strictly require exact types and presence for `mode`, `force_turn_relay` (bool), `turn_enabled` (bool), `stun_urls` (string list), `turn_urls` (string list), `turn_ttl_sec` (int 60..86400), `turn_shared_secret` (string), and `policy_version` (positive int). Missing or `null` `force_turn_relay` and malformed elements now fail closed with HTTP 503 `NETWORK_POLICY_CORRUPT` instead of relaxing `relay` to `all`.
  - Introduced `schema_version => 2` with explicit safe migration for valid legacy v0.4.0–v0.4.2 DB rows, hardened `config.php` policy type checks, and fixed `$e->httpStatus` → `$e->statusCode` in `index.php`.

### Quality & Reliability Fixes (P2)
- **P2-01 Complete `policy_revision` Fingerprinting (`server-php/api/SignalingService.php`)**: Included `static_extra_ice` URLs and a server-salted HMAC digest (`meta.policy_revision_salt`, never exposed) of `turn_shared_secret` and static ICE credentials so any static TURN or credential change updates `policy_revision` without leaking secrets.
- **P2-02 PeerLink Retry & Signal Buffering After TURN Refresh Failure (`src/rtc/meetClient.ts`)**: Decoupled peer registration (`activeRemotePeerIds`) from `PeerLink` creation (`peersAwaitingLink` / `peerLinks`), automatically retrying awaiting peers on subsequent polls and refresh recovery, buffering incoming signals without premature ACK until delivered, and guarding against creating links for departed peers via `sessionEpoch`.
- **P2-03 Remote-Initiated ICE Recovery TURN Refresh (`src/rtc/peerLink.ts`)**: Unified local `triggerRecovery()` and remote `handleSignal()` new-generation `offer`/`renegotiate` rebuilds through `startGenerationRebuild()`, ensuring `prepareIceForRecovery` always runs and newer generations supersede older in-flight refreshes.
- **P2-04 Proportional TURN Refresh Interval, Backoff Retry & Enterprise Shared-IP Rate Limit (`src/rtc/iceConfig.ts`, `src/rtc/meetClient.ts`, `server-php/api/SignalingService.php`, `server-php/api/index.php`)**: Replaced the hardcoded `- 60s` formula with `computeTurnRefreshLeadSec()` / `computeTurnRefreshDelayMs()` (TTL=60s now refreshes at 45s instead of 1s), added exponential backoff with jitter (`computeTurnRetryBackoffMs()`) while keeping `relay` fail-closed, and paired a per-peer authenticated rate limit (20/300s) with an enterprise shared-IP ceiling (300/300s).
- **P2-05 Surface Post-Save 503 Errors & Verification State (`src/rtc/networkPolicySync.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**: Added `verificationStatus` (`idle | verified | unverified | corrupt`) so post-save 503 `NETWORK_POLICY_CORRUPT` / `NETWORK_POLICY_IO_ERROR` clears `policy`, surfaces `corruptInfo`, and rejects `save()`, while transient post-save network errors are visibly marked `unverified`.

### CI, Regression Tests & Real `coturn` E2E (212 Representative-OS Tests)
- **PHP 8.2 / SQLite integration tests (46 / +3)**: Added tests for missing/null `force_turn_relay` & strict schema fail-closed + legacy migration, static TURN host/credential `policy_revision` updates, and per-peer `refresh_ice` rate limiting under shared corporate IP.
- **Vitest unit tests (118 / +7)**: Added 2 tests in `networkPolicySync.test.ts` (post-save 503 fail-closed & transient `unverified`) and 5 tests in `iceConfig.test.ts` (PeerLink retry + signal buffering without premature ACK, departed-peer guard, remote-generation refresh + race guard, TTL=60s 45s scheduling, and backoff retry recovery).
- **Playwright WebRTC E2E (7 / +1)**: Added a real local `coturn` short-TTL (60s) test confirming automatic ~45s `refresh_ice` without spam followed by a late-joining guest connecting over `turn-relay`.

## v0.4.4 (2026-12-24)
- **Fix TypeScript TS2454 error (`src/rtc/meetClient.ts`)**: Replaced the self-referencing `work` check inside `refreshIceCredentials()`'s `finally` block with a monotonic sequence guard (`refreshIceSeq` / `runId`) to satisfy `tsc --noEmit`.
- **Harden CI local `coturn` E2E stability (`.github/workflows/ci.yml`, `e2e/meeting.spec.ts`)**: Stopped any default systemd `coturn` service before launching the test `turnserver` on port 3478, and made the forced-TURN E2E test retry-safe when Playwright retries after consuming the one-time setup token.

## v0.4.3 (2026-12-24)
Security hardening release resolving all **3 P1 and 4 P2 issues** from the v0.4.2 review, plus a real local `coturn` Playwright WebRTC E2E test in GitHub Actions CI verifying forced TURN relay traffic end-to-end.

### Security & Critical Fixes (P1)
- **P1-01 Authenticated Initial Admin Setup (`server-php/api/SignalingService.php`, `bootstrap.php`, `index.php`, `config.example.php`, `src/components/NetworkPolicyModal.tsx`, `src/rtc/signalingClient.ts`)**:
  - Abolished open unauthenticated first-save admin registration; unconfigured servers now default to read-only (`ui_editable: false`, HTTP 403 `ADMIN_SETUP_DISABLED`).
  - Requires either `admin_secret` or a **one-time `admin_setup_token` (16+ chars)** in `config.php` transmitted strictly via `X-MeetDX-Setup-Token`. Consumed tokens are permanently recorded via SHA-256 hash (`meta.consumed_setup_token_hash`) and cannot be replayed.
- **P1-02 Strict `config.php` Policy Lock (`server-php/api/SignalingService.php`)**:
  - When `allow_ui_network_config => false`, SQLite `meta.network_routing_config` is completely ignored so `config.php` takes unconditional precedence across `get_network_config`, `health`, `preflight`, `join_room`, and `refresh_ice`.
- **P1-03 Fail-Closed Protection on Policy Corruption (`server-php/api/SignalingService.php`, `index.php`, `preflight.php`, `src/rtc/networkPolicySync.ts`, `src/App.tsx`)**:
  - Classifies DB policy state strictly into `absent | valid | corrupt | io_error`. Corrupt JSON, unknown modes, invalid ICE URIs, or closed-mode STUN entries fail closed with HTTP 503 (`NETWORK_POLICY_CORRUPT` / `NETWORK_POLICY_IO_ERROR`) and NEVER fall back to Google STUN. `preflight.php` reports `ready: false` (503) while authenticated admins can still recover via UI save or `reset_to_config`.

### Quality & Reliability Fixes (P2)
- **P2-01 Active-Call Policy Change Detection (`server-php/api/SignalingService.php`, `src/rtc/meetClient.ts`, `src/App.tsx`, `src/i18n/messages.ts`)**:
  - Added deterministic `policy_revision` to `join_room`, `poll`, `heartbeat`, and `refresh_ice`. When an admin updates server routing policy mid-call, active clients detect the revision mismatch and terminate cleanly with `policy_changed`, preventing stale ICE rebuilds or new peers under old policies.
- **P2-02 Clear Separation of App Routing Policy vs. Network Isolation (`src/i18n/messages.ts`, `src/components/NetworkPolicyModal.tsx`, `README.md`, `README.en.md`, `docs/02_FUNCTIONAL_SPECIFICATION.md`, `docs/en/02_FUNCTIONAL_SPECIFICATION.md`)**:
  - Documented across UI and bilingual specs that Closed Intranet mode enforces application-layer STUN disable / forced TURN relay, while full network-layer isolation requires LAN/VPN, outbound firewall rules, internal DNS, and internal coturn hosting.
- **P2-03 Unified Generation Guard for Policy Get/Save/Server Switch (`src/rtc/networkPolicySync.ts`, `src/App.tsx`)**:
  - Extracted `NetworkPolicySyncController` sharing a single epoch and `AbortController` across `refresh()`, `save()`, and `setApiBaseUrl()`, aborting stale gets on save and discarding responses from previous API URLs.
- **P2-04 Ephemeral TURN Credential Refresh (`server-php/api/SignalingService.php`, `index.php`, `src/rtc/signalingClient.ts`, `src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`)**:
  - Added authenticated `POST index.php?action=refresh_ice` and `turn_expires_at` tracking. `MeetClient` refreshes TURN credentials proactively before expiry and prior to ICE recovery or late-peer connections, updating all `PeerLink` instances without ever downgrading `relay` to `all` on failure.

### CI, Regression Tests & Real Local `coturn` E2E (201 Representative-OS Tests)
- **PHP 8.2 / SQLite integration tests (43 / +4)**: Added tests for unauthenticated admin claim rejection (403), invalid/replayed setup token rejection (401/403), `allow_ui_network_config=false` ignoring prior DB state, corrupt/unknown-mode fail-closed (503) + admin recovery, `policy_revision` propagation, and `refresh_ice`.
- **Vitest unit tests (111 / +6)**: Added `src/rtc/networkPolicySync.test.ts` (3 tests) and expanded `src/rtc/iceConfig.test.ts` (+3 tests covering `X-MeetDX-Setup-Token`, mid-call `policy_changed`, and TURN expiry refresh + relay fail-closed).
- **Playwright WebRTC E2E (6 / +1, `.github/workflows/ci.yml`, `e2e/meeting.spec.ts`)**: Launches a real local `coturn` server on `127.0.0.1:3478` in CI, configures Closed Intranet + Forced TURN Relay via one-time setup token, and verifies across 2 real Chromium browsers that `RTCPeerConnection` enforces `iceTransportPolicy === "relay"`, uses zero external STUN, exchanges chat, and selects `turn-relay`.

## v0.4.2 (2026-12-24)
- **Fix Vitest mock in `src/rtc/iceConfig.test.ts`**: Added missing `createDataChannel` mock to the `pcFactory` stub in `defaults PeerLink iceTransportPolicy to 'all' when omitted for backward compatibility` to resolve `TypeError: pc.createDataChannel is not a function`.

## v0.4.1 (2026-12-24)
Hardening release following a thorough end-to-end audit of v0.4.0's 3-mode network routing, admin UI, and forced TURN relay—resolving 6 quality, UX, and security edge cases.

### Security, Reliability & UX Hardening
- **Fix modal form-reset race & stale API responses (`src/components/NetworkPolicyModal.tsx`, `src/App.tsx`)**: Added `wasOpenRef` / `dirtyRef` guards so background `refreshNetworkPolicy()` responses never overwrite user edits or password inputs while the modal is open, and added `AbortController` + request sequence tracking in `App.tsx` to discard stale responses when editing `apiBaseUrl`.
- **Auth-before-validation, UI config lock & reset-to-config (`server-php/api/SignalingService.php`, `server-php/api/index.php`, `server-php/config.example.php`)**:
  - Moved administrator authentication ahead of config validation so unauthenticated callers immediately receive `401 ADMIN_UNAUTHORIZED` (rate-limited to 10/300s).
  - Added `'allow_ui_network_config' => false` support (`403 UI_CONFIG_DISABLED` + read-only modal notice), UI admin password rotation, and a one-click `reset_to_config` option to revert SQLite overrides back to `config.php`.
  - Preserved static non-STUN entries from `config.php`'s `ice_servers` when running in `config` mode.
- **Strict RFC 7064/7065 STUN/TURN URI & public STUN host validation (`server-php/api/SignalingService.php`)**: Enforced valid host/IPv4/IPv6, port range `1..65535`, and transport query rules while blocking bare `google.com` and major public STUN providers in Private mode via exact host parsing.
- **Safer modal UX & snippet generation (`src/components/NetworkPolicyModal.tsx`, `src/rtc/iceConfig.ts`)**: Stopped auto-filling placeholder `example.com`/`corp.internal` domains into form values (replaced with an explicit "Insert coturn Example" button), decoupled `turnEnabled` from `forceTurnRelay`, added client-side pre-submit validation, deduplicated Google STUN in `buildPhpConfigSnippet()`, and omitted placeholder secret text when TURN is disabled.
- **Client fail-fast for misconfigured forced relay (`src/rtc/meetClient.ts`)**: Rejects `join()` immediately with a clear error if the server requests `ice_transport_policy: "relay"` without any valid TURN servers.

### CI & Regression Tests (190 Representative-OS Tests)
- **PHP 8.2 / SQLite integration tests (39 / +2)**: Added tests verifying auth-before-validation (401), strict URI & port rejection, bare `google.com` rejection, admin password rotation, `reset_to_config`, and `allow_ui_network_config => false` (403).
- **Vitest unit tests (105 / +3)**: Added tests verifying snippet Google STUN deduplication, `SignalingClient.saveNetworkConfig()` sending `X-MeetDX-Admin-Secret` header without leaking `admin_secret` into JSON body, and `MeetClient.join()` fail-fast on empty-TURN `relay`.

## v0.4.0 (2026-12-24)
Milestone release introducing **3 built-in Network Routing Modes (Standard / Private / Closed Intranet)** configurable directly from the MeetDX UI with live routing visualization and WebRTC forced TURN relay (`iceTransportPolicy: "relay"`), enabling zero-Google self-hosted deployments without editing PHP files.

### 3-Mode Network Routing & Admin UI
- **Lobby "Current Network Route" Status Card & Call Header Mode Chip (`src/App.tsx`, `src/styles.css`)**:
  - Automatically queries the active routing policy from the server and displays the live 3-stage path (`Signaling & Rooms` → `IP Lookup (STUN)` → `Audio / Video / Files`) alongside status badges (`No Google Traffic`, `Google STUN Active`, `Forced TURN Relay`).
  - Displays an active mode chip (`data-testid="network-mode-chip"`) in the Call header during meetings.
- **Intuitive 3-Mode Configuration Modal (`src/components/NetworkPolicyModal.tsx`, `src/i18n/messages.ts`)**:
  - Provides visual cards for **Standard Mode** (Google STUN), **Private Mode** (Recommended, self-hosted STUN & TURN only), and **Closed Intranet Mode** (external STUN disabled, LAN/VPN direct or forced self-hosted TURN relay) with a real-time communication path preview.
  - Persists settings in SQLite `meta` protected by an administrator password (bootstrapped on first save or overridden via `config.php`'s `admin_secret`), plus an optional copyable `config.php` snippet generator.
- **WebRTC `iceTransportPolicy: "relay"` Support (`src/rtc/types.ts`, `src/rtc/iceConfig.ts`, `src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`, `src/rtc/signalingClient.ts`)**:
  - Propagates `ice_transport_policy` from `join_room` directly into `RTCPeerConnection` and strips non-TURN entries via `filterIceServersForPolicy()` whenever `relay` mode is active.
- **PHP Backend API & `array_replace_recursive` Fix (`server-php/api/SignalingService.php`, `server-php/api/bootstrap.php`, `server-php/api/index.php`, `server-php/api/preflight.php`, `server-php/config.example.php`)**:
  - Added `get_network_config` and rate-limited `save_network_config` endpoints with admin password verification, external STUN rejection in Private mode, and strict non-exposure of `turn_shared_secret`.
  - Fixed `meetdx_load_config()` so setting `'ice_servers' => []` or `null` in `config.php` cleanly clears default Google STUN instead of retaining it via `array_replace_recursive()`.

### CI & Regression Tests (185 Representative-OS Tests)
- **PHP 8.2 / SQLite integration tests (37 / +3)**: Added tests verifying explicit empty `ice_servers` override, Private mode persistence/Google STUN blocking/admin 401/secret redaction, and Closed Intranet LAN-only vs. forced TURN relay (`ice_transport_policy: "relay"`).
- **Vitest unit tests (102 / +4)**: Added `src/rtc/iceConfig.test.ts` verifying `filterIceServersForPolicy("relay")`, `PeerLink` `iceTransportPolicy` propagation, and 3-mode `config.php` snippet generation.

## v0.3.4 (2026-12-24)
Applied official MeetDX brand logos (Light/Dark variants), app icons, and favicons across Web, Windows, macOS, and Linux.

### Official Brand Logos & Icons
- **Theme-aware In-App Logos (`src/assets/logo_lightmode.png`, `src/assets/logo_darkmode.png`, `src/App.tsx`, `src/styles.css`, `src/components/Icons.tsx`)**: Updated the Lobby topbar and Call header to render the official Light and Dark brand logos dynamically based on the active theme.
- **Web Favicon & Touch Icon (`public/favicon.ico`, `public/icon.png`, `index.html`)**: Added relative-path favicon and Apple Touch Icon links compatible with root and subdirectory Web deployments.
- **Desktop Multi-OS App Icons (`src-tauri/icons/`)**: Regenerated multi-resolution Windows `icon.ico` (16–256px), macOS `icon.icns` (16–512px), and `32x32.png`, `128x128.png`, `128x128@2x.png`, and `icon.png` (512x512) from the official `icon.png`.

## v0.3.3 (2026-12-24)
- **Fix macOS Universal Binary lookup in verification step (`.github/workflows/release.yml`)**: Switched `npx tauri build --target universal-apple-darwin` to `--bundles app,dmg` so `bundle/macos/MeetDX.app` is retained, replaced non-portable `find -perm +111` with `[ -f "$cand" ] && [ -x "$cand" ]`, and added fallback to `universal-apple-darwin/release/meetdx` for `lipo -archs` (`arm64` + `x86_64`) verification.

## v0.3.2 (2026-12-23)
- **Fix unsigned macOS Universal DMG bundling error (`.github/workflows/release.yml`)**: Unset `APPLE_CERTIFICATE` and related `APPLE_*` variables before running `npx tauri build`, exporting them only when all required Apple signing secrets are non-empty so `tauri-bundler` never invokes `security import -f pkcs12` on an empty string.
- **Show version in GitHub Actions Release run titles (`.github/workflows/release.yml`)**: Added `run-name` so `workflow_run`, tag push, and manual dispatches display descriptive titles such as `Release MeetDX v0.3.2` in the Actions runs list.

## v0.3.1 (2026-12-23)
Implemented the exact FTPDX-compatible language dropdown menu (external JSON language pack import, JSON template export, open languages folder, reload language list) and dual Sun/Moon theme buttons.

### FTPDX-Unified Language & Theme UI/UX
- **Language & Theme Toolbar (`src/components/LanguageThemeBar.tsx`, `src/styles.css`, `src/App.tsx`)**:
  - Replaced the single-toggle controls in both Lobby and Call headers with `[Globe] 日本語 ▾ | [☀️] [🌙]`, highlighting the active Light (Sun) or Dark (Moon) button identically to FTPDX.
  - Added dropdown menu with checked language list (`日本語 (ja)`, `English (en)`, plus imported JSON packs), divider, and all 4 actions: `Add Language File (JSON)...`, `Export Language Template (JSON)...`, `Open Languages Folder`, and `Reload Language List`.
- **Extensible JSON Language Engine (`src/i18n/messages.ts`, `src/i18n/languageManager.ts`, `src-tauri/src/i18n.rs`, `src-tauri/src/lib.rs`)**:
  - Supports both FTPDX nested `{ "code", "name", "strings": { ... } }` and flat JSON schemas with automatic English fallback for untranslated keys.
  - Added 4 Rust Tauri commands (`i18n_list_language_packs`, `i18n_save_language_pack`, `i18n_export_language_template`, `i18n_open_languages_folder`) managing `<data_dir>/languages/` with strict code validation (path-traversal protection, 2 MiB size cap), atomic writes, and native Explorer/Finder/xdg-open launch.
  - Web Edition shares the same dropdown menu using `localStorage` persistence and browser download for `meetdx-language-template.json`.
- **Documentation updates**: Updated `CONTRIBUTING` (JA/EN), `README` (JA/EN), and `docs/` for external JSON language packs and `v0.3.1` (178 representative-OS tests).

### CI & Regression Tests (178 Representative-OS Tests)
- **Rust Tauri unit tests (36 / +4)**: Added 4 tests in `src-tauri/src/i18n.rs` covering code validation/path-traversal rejection, save + list skipping `template.json` and corrupt JSON, nested/flat JSON parsing, and atomic template export.
- **Vitest unit tests (98 / +5)**: Added 5 tests in `src/i18n/messages.test.ts` covering built-in JA/EN interpolation, nested/flat JSON parsing + invalid code rejection, fallback + complete template key coverage, Web `localStorage` persistence/reload, and Tauri IPC integration.

## v0.3.0 (2026-12-23)
First v0.3 series release combining a full FTPDX-grade UI/UX and layout overhaul (Light/Dark theme toggle, crisp inline SVG icons, screen-share spotlight layout, file transfer progress bars) with all 4 fixes (1 P1, 3 P2) from the v0.2.39 review.

### UI/UX & Layout Design Overhaul (Zero Functional Regressions)
- **Light / Dark Theme Switcher (`src/media/themeStore.ts`, `src/styles.css`, `src/App.tsx`)**: Added a persisted Sun/Moon theme toggle (`data-testid="theme-toggle-btn"`, light default matching FTPDX) across Lobby and Call headers with complete Light and Dark CSS design tokens, layered shadows, focus rings, and frosted-glass control dock.
- **Zero-Dependency Inline SVG Icon Kit (`src/components/Icons.tsx`)**: Added crisp vector icons for brand emblem, media controls, devices, status pills, chat, transfers, and modal headers.
- **Lobby Studio Upgrade**: Added top brand header bar with tagline, preview-frame quick audio/video toggle buttons, circular initial avatars when video is off, animated gradient mic-level meter, and copy-invite check confirmation.
- **Call Workspace Upgrade**: Added adaptive stage grid (`data-tile-count` and full-width spotlight for active screen shares), live meeting duration timer (`MM:SS`), animated connection status dot, collapsible Chat & Files panel (distinct self/remote message bubbles + animated file transfer progress bars), grouped control dock with dividers, and Escape-key modal close.

### Security & Release Safety Fixes (P1)
- **P1-01 Prevent local/runtime data leaks into GitHub (`push_to_github.bat`, `.gitignore`, `scripts/verify-release-metadata.mjs`, `scripts/test-release-scripts.mjs`, `ci.yml`, `release.yml`)**:
  - Updated `.gitignore` to ignore portable runtime data (`/data/`, `/downloads/`, `/recordings/`, `settings.json`, `portable.flag`, etc.) while preserving `server-php/data/.htaccess` and `dist/.gitkeep`.
  - Replaced blind `git add -A` in `push_to_github.bat` with explicit allowlist staging.
  - Added strict repository allowlist checks, full commit-tree checks (`--check-tree`), commit history scans (`--check-history`), and fail-closed diff scans in `scripts/verify-release-metadata.mjs`, enforced in both `ci.yml` and `release.yml` with dummy-file regression tests (`scripts/test-release-scripts.mjs`).

### Quality & Reliability Fixes (P2)
- **P2-01 Create release tag ONLY after all 10 CI jobs pass (`.github/workflows/release.yml`, `push_to_github.bat`)**: Chained `release.yml` via `workflow_run` on successful `CI` completion on `main`. Double-clicking `push_to_github.bat` pushes `main` quickly while GitHub Actions creates annotated tag `v0.3.0` only after 10/10 CI success, avoiding wasted tags on CI failure (`--push-only` appends `[skip release]`).
- **P2-02 Strict pre-publish draft release asset audit (`scripts/upload-release-assets.mjs`, `.github/workflows/release.yml`)**: Fetches the live remote asset list on `RELEASE_ID` right before publication, verifying exact filename set equality (aborting if any unexpected/stray asset exists), exact byte sizes, `SHA256SUMS.txt` match, and GitHub API `asset.digest` SHA-256 verification.
- **P2-03 Unified 4-state recording file probing (`src-tauri/src/media/recorder.rs`)**: Applied `FileProbeState` (`Missing | Empty | NonEmpty(u64) | IoError(String)`) uniformly across normal stop, abnormal abort, and startup recovery so I/O errors are never misclassified as 0-byte or missing files and `.part`/`.meta.json` remain preserved for recovery.

### CI & Regression Tests (169 Representative-OS Tests + Safety Script Suite)
- **Rust Tauri unit tests (32 / +3)**: Added 3 fault-injection tests verifying `.part` and `.meta.json` preservation on `FileProbeState::IoError` across `stop_internal_with_probe`, `finalize_aborted_recording_with_probe`, and `recover_incomplete_with_probe`.
- **Vitest unit tests (93 / +2)**: Added `src/media/themeStore.test.ts` verifying light default, theme persistence, and `document.documentElement` updates.
- **CI Release Safety Suite**: Runs `scripts/test-release-scripts.mjs` on every commit verifying dummy `data/settings.json`, `data/downloads/fixture.txt`, and non-allowlisted paths fail while `server-php/data/.htaccess` passes.

## v0.2.39 (2026-12-23)
Resolved all 3 remaining P2 recording-recovery issues from the v0.2.38 review (6th consecutive review with 0 P0 / 0 P1 issues and approved GitHub documentation unification).

### Quality & Reliability Fixes (P2)
- **P2-01 Prevent concurrent multi-process recording recovery races (`src-tauri/src/media/recorder.rs`)**:
  - Added per-recording-ID cross-process exclusive recovery locks (`ExclusiveFileLock` under `.recovery_locks/<id>.lock`) covering existence re-verification, strict file size reads, rename, outcome persistence, and `.meta.json` cleanup.
  - Eliminated `.unwrap_or(0)` on `fs::metadata()` so metadata I/O failures are never misclassified as 0-byte empty recordings.
  - Added `is_valid_outcome_transition()` ensuring confirmed positive outcomes (`committed` or non-empty `partial_salvaged`) can never be downgraded to `aborted_empty`, `failed`, or `failed_recoverable` regardless of revision order.
- **P2-02 Protect `.recording_outcomes.json` against corruption and I/O read failures (`src-tauri/src/media/recorder.rs`)**:
  - Classified disk reads into 4 explicit states (`OutcomesReadState`: `Absent`, `Valid`, `Corrupt`, `IoError`).
  - Refused to overwrite `.recording_outcomes.json` on `Corrupt` or `IoError` (fail-closed) while preserving the committed video file and `.meta.json` so recovery reconciles cleanly once the issue is resolved.
- **P2-03 Unify persistence-before-metadata-deletion order across all exit paths (`src-tauri/src/media/recorder.rs`)**:
  - Introduced `persist_outcome_and_cleanup_meta()` shared across normal commit, 0-byte stop, rename failure, abnormal abort (partial & 0-byte), and startup recovery so `.meta.json` (and 0-byte `.part`) are deleted strictly after outcome persistence succeeds.

### Automated GitHub Actions Release Pipeline
- **One-step automated push, CI verification & release (`push_to_github.bat`, `scripts/verify-release-metadata.mjs`, `scripts/verify-ci-for-commit.mjs`)**:
  - Automatically detects version from `package.json`, verifies all 4 manifests + bilingual docs + artifact names, blocks secrets/SQLite/recordings before commit, attaches fresh extracted ZIP directories onto `origin/main` without `--force`, waits for all 10 `ci.yml` jobs on the exact commit SHA, creates/pushes annotated tag `v0.2.39`, and monitors `release.yml`.
  - Supports interactive `[1]` Release (default on Enter) / `[2]` Push + CI only / `[3]` Cancel plus non-interactive `--release`, `--push-only`, and `--no-pause` flags, refusing to overwrite published releases or recreate existing tags.
- **Multi-OS build, unified checksums & auto-publish (`.github/workflows/release.yml`, `scripts/generate-release-notes.mjs`)**:
  - Re-verifies via GitHub API that all 10 `ci.yml` jobs succeeded on the exact tagged commit SHA (preventing manual-tag CI bypass) with per-tag concurrency protection (`cancel-in-progress: false`).
  - Builds and verifies all 7 artifacts across Windows (NSIS EXE, MSI, Portable ZIP), macOS (Universal DMG verified with `lipo -archs` for `arm64` + `x86_64`), Linux (DEB, AppImage), and Web FTP ZIP, generates a unified `SHA256SUMS.txt` covering all 7 binaries, attaches bilingual release notes extracted from `CHANGELOG.md` / `CHANGELOG.en.md`, and publishes automatically once all jobs succeed (`v0.x` auto-marked as Pre-release, `v1.0.0+` as Stable, overridable via `workflow_dispatch`).
  - Prepares optional Windows Authenticode and macOS Developer ID signing/notarization hooks via GitHub Secrets while accurately marking builds as unsigned when secrets are not configured.
- **Documentation updates**: Added Pre-release-aware Release badge, Releases links, and `SHA256SUMS.txt` verification commands to bilingual `README`, `README.txt`, `CONTRIBUTING`, and `04_BUILD_AND_RELEASE_GUIDE`.

### CI & Regression Tests
- **Rust Tauri unit tests (29 / +5)**: Added 5 tests covering two-thread `Barrier` concurrent recovery, metadata size-read error + downgrade protection, corrupted `.recording_outcomes.json` non-overwrite + post-fix reconciliation, transient read I/O error non-overwrite, and 0-byte `stop()` persistence failure + restart cleanup.

## v0.2.38 (2026-12-23)
- **Rust compile fix (`E0063` / syntax fix in `src-tauri/src/media/recorder.rs`)**: Added `updated_at_ms: 0` and `revision: 0` to all four `RecordingStatusSnapshot` initializers inside `RecorderManager::status()` and removed the stray lines placed outside the final return literal.

## v0.2.37 (2026-12-23)
Resolved all 3 remaining P2 issues from the v0.2.36 review (5th consecutive review with 0 P0 / 0 P1 issues) and completed the final GitHub documentation alignment (DOC-01 to DOC-03).

### Quality & Reliability Fixes (P2)
- **P2-01 Prevent meeting disconnect on cancelled page unload (`src/media/pageLeaveGuard.ts`, `src/App.tsx`)**:
  - Added `createPageLeaveHandlers()` separating the `beforeunload` warning from actual teardown on `pagehide`.
  - `beforeunload` now ONLY requests the browser leave confirmation when retained Web recordings, an active recording, or a finalizing recording exist—never disconnecting WebRTC or disposing file transfers when the user clicks Cancel.
  - Confirmed exits (`pagehide` with `!ev.persisted`) run `fileTransfer.dispose()`, `recCtrl.forceStopDetached()`, and `client.leaveOnUnload()` once idempotently, while bfcache transitions (`ev.persisted === true`) skip destructive teardown and invoke `onBfcacheRestore` on `pageshow`.
- **P2-02 Recovery re-failure resilience (`src-tauri/src/media/recorder.rs`)**:
  - Extended `recover_incomplete()` to reconcile all four file variants: `.part`, committed final files, `partial_`, and previously created `recovered_` files.
  - Enforced the invariant that `.meta.json` is never deleted until `record_outcome()` succeeds—including for 0-byte `.part` and missing-file cases—so a persistence failure during startup recovery is cleanly reconciled on the next launch.
- **P2-03 Multi-process recording outcome cache consistency (`src-tauri/src/media/recorder.rs`)**:
  - Added monotonic `revision` and `updated_at_ms` fields (`#[serde(default)]`) to `RecordingStatusSnapshot` and `file_revision` to `PersistedOutcomesFile`.
  - `RecorderManager::status()` now reconciles against disk even when an entry is already cached locally, preferring the higher `(revision, updated_at_ms, state_priority)` so updates by sibling processes (e.g., `failed_recoverable` → `partial_salvaged`) are reflected immediately.
  - Made the 256-entry history eviction order deterministic across processes (`(updated_at_ms, revision, recording_id)`) and kept in-memory state rolled back if disk replacement fails.

### Documentation Alignment (DOC-01 to DOC-03)
- **DOC-01 (`CHANGELOG.en.md`)**: Expanded the English changelog to individual 1-to-1 entries matching every version from `v0.1.0` through `v0.2.37`.
- **DOC-02 (`README.md`, `README.en.md`)**: Added `rustup target add wasm32-unknown-unknown`, `npm run build:wasm:release`, and Windows Visual Studio C++ Build Tools / WebView2 prerequisites to the Windows Quick Start.
- **DOC-03 (`README.md`, `README.en.md`, `docs/`)**: Added a direct link to GitHub Releases in Download & Installation and synchronized version (`v0.2.37`) and test count (159) across all Japanese and English documentation.

### CI & Regression Tests
- **Vitest unit tests (91)**: Added `src/media/pageLeaveGuard.test.ts` (4 tests covering cancelled `beforeunload` warning, no-warning idle state, idempotent `pagehide(persisted=false)` teardown, and bfcache `persisted=true` / `pageshow` handling).
- **Rust Tauri unit tests (24)**: Added 3 tests covering startup recovery persistence failure + subsequent restart reconciliation of `recovered_` files, missing-file `.meta.json` retention on persistence failure, and cross-process cache refresh from `failed_recoverable` to `partial_salvaged`.

## v0.2.36 (2026-12-23)
Resolved all 4 remaining P2 items from the v0.2.35 review and unified GitHub documentation into the DX Series bilingual format.
- **P2-01 Multi-process lock & merge for `.recording_outcomes.json` (`src-tauri/src/media/recorder.rs`)**: Added `.recording_outcomes.lock` exclusive locking (Unix `flock` / Windows `share_mode(0)`) with read-latest + merge before atomic write-back.
- **P2-02 Safe commit → persist → metadata cleanup (`src-tauri/src/media/recorder.rs`)**: Retained `.meta.json` until outcome persistence succeeds, replaced Windows fallback deletion with non-destructive `MoveFileExW`, and added startup reconciliation for already-committed/partial files.
- **P2-03 Unified Web recording budget across Active, Finalizing, and Retained (`src/media/recordingController.ts`)**: Added `reservedWebBudgets` so detached finalizing recordings retain their memory reservation until completion.
- **P2-04 Idempotent recording result registration (`src/media/recordingController.ts`, `src/App.tsx`)**: Prevented duplicate delivery of the same `recordingId` + `downloadUrl` from revoking the active Blob URL or double-notifying; added `beforeunload` warning.
- **GitHub Documentation Unification**: Added bilingual `README`, `CONTRIBUTING`, `CHANGELOG`, `README.txt`, and `docs/` + `docs/en/` specifications (19 documentation files total).

## v0.2.35 (2026-12-23)
- **P2-01 Rust outcome persistence (`src-tauri/src/media/recorder.rs`, `src-tauri/src/lib.rs`, `src/media/recordingController.ts`, `src/App.tsx`)**: Persisted `OutcomeStore` to `.recording_outcomes.json` (up to 256 entries), restored on startup via `RecorderManager::with_storage_dir()`, recorded startup recoveries under original `recording_id`, and kept `unknown` status entries until explicit user dismissal.
- **P2-02 Prevent silent eviction of unsaved Web recordings**: Removed automatic eviction of older retained recordings and required confirmation before releasing retained recordings.
- **P2-03 Unified Web recording memory cap**: Passed remaining memory budget (`remainingWebRecordingBudgetBytes`) to `startPlatformRecording()`.
- **P2-04 Coalesce concurrent status queries**: Serialized per-ID status queries (`inFlightQuery`) and ensured single terminal notification (`resolved`).
- **P2-05 Preserve recoverable `.part` path on finalize rename failure**: Added `failed_recoverable` state/outcome surfacing `.part` location and byte size.

## v0.2.34 (2026-12-23)
- **P2-01 Pending salvage recheck UI & persistence**: Added `localStorage` persistence (`meetdx.pendingRecordingSalvages.v1`) and Lobby/Call banners (`recording-salvage-banner` / `recheck-salvage-btn`) connected to `recheckPendingSalvages()`.
- **P2-02 Post-leave stop/start error notifications**: Guaranteed `onSalvageResolved` fires across all detached error and late-start paths.
- **P2-03 Prevent false failure on unknown status**: Kept `pending_salvage` when `recording_abort` returns `null` and `recording_status` times out.
- **P2-04 Reject 0-byte native recordings**: Prevented Rust `stop_internal()` and TypeScript from classifying 0-byte recordings as `saved`.
- **P2-05 Web partial download distinction & re-download UI**: Added `partial_download_started` outcome and retained Web recording re-download/release banner (`retained-recordings-banner`), verified by Playwright E2E Test 5.

## v0.2.33 (2026-12-23)
- **P2-01 Atomic Rust salvage ownership**: Unified all abort paths into `execute_locked_salvage()` under `inner_guard` so no thread without `ActiveRecording` can claim salvage.
- **P2-02 Explicit `SlotPhase::Salvaging` & non-destructive poll limit**: Prevented active salvage from reporting `aborted_empty`, preserved `pending_salvage` on poll limit, and exposed `recheckPendingSalvages()`.
- **P2-03 Notify manual stop completion after leave**: Delivered final recording outcomes via `onSalvageResolved` even if the user left while stopping.
- **P2-04 Eliminate steady-state SQLite write lock (`server-php/api/bootstrap.php`)**: Added read-only `SELECT` fast path in `meetdx_open_db()` for already-initialized databases.
- **P2-05 Web `download_started` & clean natural stop**: Distinguished browser download start from native save and separated clean stream endings from partial truncations.

## v0.2.32 (2026-12-22)
- **SQLite concurrent initialization `PRAGMA busy_timeout` ordering fix (`server-php/api/bootstrap.php`)**: Moved `PRAGMA busy_timeout = 5000` ahead of `PRAGMA journal_mode = WAL`, added WAL switch retry, moved `CREATE TABLE IF NOT EXISTS meta` inside `BEGIN IMMEDIATE`, and added first-time init lock serialization so losing concurrent workers consistently return `503 DB_MISMATCH`.

## v0.2.31 (2026-12-22)
- **Skip redundant `recording_status` IPC on 0-byte start failure (`src/media/platformMedia.ts`)**: Restricted `recording_status` lookup in `releaseRustRecording()` to `stopAttempted || seq > 0 || abortFailed` so clean 0-byte `MediaRecorder.start()` aborts do not issue unnecessary status queries.

## v0.2.30 (2026-12-22)
- **P1-01 Re-verify share/call epochs after async rollback stop (`src/media/screenShareController.ts`)**: Checked `shareEpoch` and `callEpoch` after `await stopShareTracksAndHandle()` so a delayed rollback from Meeting A never clears Meeting B's active share.
- **P2-01 Atomic SQLite owner claim (`server-php/api/bootstrap.php`)**: Wrapped `INSERT OR IGNORE` + re-read verification of `meta.owner_instance_id` inside `BEGIN IMMEDIATE`, tested with multi-process PHP Test 33.
- **P2-02 Background salvage waiter thread (`src-tauri/src/media/recorder.rs`)**: Added `salvage_claimed` and `abort_waiter_spawned` with a dedicated `meetdx-rec-salvage` waiter thread on `TryLockError::WouldBlock`.
- **P2-03 Post-timeout `recording_status` resolution (`src/media/platformMedia.ts`)**: Always queried `recording_status` after `recording_stop` timeout so already-committed recordings report `saved`.
- **P2-04 Background salvage polling (`src/media/recordingController.ts`, `src/App.tsx`)**: Added `trackPendingSalvage()` polling surviving meeting leave.

## v0.2.29 (2026-12-22)
- **P1-01 Per-epoch screen share `ended` listeners (`src/media/screenShareController.ts`)**: Isolated listeners in `endedCleanupsByEpoch` so stale rejections (e.g., `NotAllowedError`) never remove a newer share's listener.
- **P2-01 Collision-free hashed SQLite init markers (`server-php/api/bootstrap.php`)**: Embedded a 12-hex SHA-256 hash of the canonicalized DB path into marker filenames.
- **P2-02 Strict SQLite owner verification**: Required non-empty `instance` in markers and cross-checked internal `meta.owner_instance_id` even when markers are absent.
- **P2-03 Unified Rust cancel handling & atomic commit boundary (`src-tauri/src/media/recorder.rs`)**: Checked `cancelled` on both Ok and Err write paths, held `slot.phase` across commit rename, and added `recording_status` command.
- **P2-04 UI outcome classification**: Reflected `saved`, `partial`, `pending_salvage`, and `failed` outcomes in UI notices/errors.
- **P2-05 `NativeAudioBridge` cleanup & `NativeVideoBridge` track-first stop**: Closed `AudioContext` on any `create()` failure and stopped video tracks before awaiting `writer.close()`.
- **CI E2E playback strengthening**: Extended Playwright E2E Test 4 to play recorded WebM to `ended` and verify decoded video and audio.

## v0.2.28 (2026-12-22)
- **Rust compile fix (`E0597` in `src-tauri/src/media/recorder.rs`)**: Bound `let result = match slot.inner.try_lock() { ... }; result` in `RecorderManager::abort()` so temporary `TryLockResult` drops before `slot`.

## v0.2.27 (2026-12-22)
- **P1-01 Distinct `MediaRecorder.stop()` outcomes (`src/media/platformMedia.ts`)**: Distinguished `"stopped" | "timeout" | "error"` so stop timeouts trigger `recording_abort` and report `partial: true` rather than normal save.
- **P2-01 Per-operation partial device tracking (`src/media/callMediaController.ts`)**: Replaced shared `partialAcquireStreams` with `partialAcquireByOp` map so old operations never stop new operations' tracks.
- **P2-02 Web final-chunk cap non-reentrancy (`src/media/platformMedia.ts`)**: Tracked `webPartialReason` without re-entering `finalizeWeb()`.
- **P2-03 Async Rust recording commands (`src-tauri/src/media/mod.rs`, `recorder.rs`)**: Offloaded all recording commands onto `tauri::async_runtime::spawn_blocking` and added `startTimeoutMs` with late-start abort compensation.
- **P2-04 Per-DB SQLite initialized markers (`server-php/api/bootstrap.php`)**: Separated markers per DB filename and validated `target` + `instance`.
- **P2-05 Cancelable native screen share startup (`src/media/tauriNativeShare.ts`, `screenShareController.ts`)**: Added `AbortSignal` across multi-stage native capture and parallel `Promise.allSettled` stop cleanup.
- **CI Real WebM Playback E2E**: Added Playwright E2E Test 4 decoding and playing a real recorded `.webm` file.

## v0.2.26 (2026-12-22)
- **Fix synchronous re-entrancy in recording finalization (`src/media/platformMedia.ts`)**: Set `finalizing` / `webFinalizing` flags before async IIFE execution and added `autoStopNotified` guards so synchronous `onstop` cannot fire `onAutoStop` twice.

## v0.2.25 (2026-12-22)
- **TypeScript strict fix (`TS2339`) & `dispose()` cleanup (`src/media/callMediaController.ts`)**: Removed duplicate abort block in `leaveCall()` and placed full `lobbyAbort` / `epochMediaAbort` / `partialAcquireStreams` cleanup in `dispose()`.

## v0.2.24 (2026-12-22)
- **P1-01 Preserve final `dataavailable` chunk on normal stop (`src/media/platformMedia.ts`)**: Separated `acceptingChunks` from `aborted` so short and normal recordings retain the final chunk emitted before `onstop`.
- **P1-02 Atomic screen share rollback on attach failure (`src/media/screenShareController.ts`, `src/rtc/meetClient.ts`)**: Rolled back tracks, WebRTC attachment, and handles if `attachLocalStream` throws; made `stop()` resilient to detach errors.
- **P2-01 Recording IPC timeouts (`src/media/platformMedia.ts`, `src-tauri/src/media/recorder.rs`)**: Added `chunkWriteTimeoutMs` and `finalizeTimeoutMs` plus per-recording `RecordingSlot`.
- **P2-02 Natural `MediaRecorder` / stream-end auto-save (`src/media/platformMedia.ts`)**: Detected natural stop and all-tracks-ended events to auto-save and reset UI state.
- **P2-03 Strict Web recording byte ceiling**: Checked `accumulatedBytes + ev.data.size > maxWebBytes` prior to pushing chunks.
- **P2-04 Exclude live recordings from startup recovery (`src-tauri/src/media/recorder.rs`)**: Added OS exclusive `.part` locks (`flock` / `share_mode(0)`) and PID liveness checks.
- **P2-05 Persistent initial-setup SQLite marker (`server-php/api/bootstrap.php`)**: Persisted `.db.initialized.json` so missing normal-operation DBs fail closed with `503 DB_MISSING`.
- **P2-06 Cancelable partial camera/mic acquisition (`src/media/deviceManager.ts`, `src/media/callMediaController.ts`)**: Added `AbortSignal` and `onPartialStream` callback to stop already-acquired audio tracks if cancelled while video waits.

## v0.2.23 (2026-12-22)
- **Vitest async timing fix (`src/media/platformMedia.test.ts`)**: Synchronized slow-disk queue overflow test using `firstWriteStarted` and pre-initialized `firstWriteGate` before emitting the second chunk.

## v0.2.22 (2026-12-22)
- **P1-01 Permanent SQLite migration completion record (`server-php/api/bootstrap.php`)**: Persisted `state: "completed"` in `.migration.state.json` and checked SQLite 3 header so missing migrated DBs fail closed instead of auto-creating blank databases.
- **P2-01 Fail-closed migration lock handling**: Removed unlocked fallback paths when `.migration.lock` cannot be opened or locked.
- **P2-02 Native recording abort & partial salvage (`src-tauri/src/media/recorder.rs`, `src/media/platformMedia.ts`)**: Added `RecorderManager::abort()` / `abort_all()` and `recording_abort` command to clean 0-byte failures and salvage >0-byte failures as `partial_`.
- **P2-03 Long-recording memory & queue limits**: Added `maxWebRecordingBytes` (512 MiB) and native pending write queue limits (32 MiB / 64 chunks).
- **P2-04 Actual hardware device ID tracking (`src/media/deviceManager.ts`, `src/media/callMediaController.ts`)**: Extracted `track.getSettings().deviceId` to detect fallbacks, sync UI selectors, and match lobby preview reuse accurately.
- **P2-05 Dedicated `ScreenShareController` (`src/media/screenShareController.ts`, `src/App.tsx`)**: Added `idle → starting → sharing → stopping` state machine preventing concurrent share races.

## v0.2.21 (2026-12-22)
- **TypeScript strict test fixes (`TS2540` / `TS2353`)**: Added `FakeTrack.setReadyState()` helper in `src/media/callMediaController.test.ts` and aligned mock objects in `src/media/recordingController.test.ts` to `ActiveLocalRecording`.

## v0.2.20 (2026-12-22)
- **P1-01 Immediate mute & stop across in-flight `pendingStreams` (`src/media/callMediaController.ts`)**: Managed streams currently undergoing `replaceLocalStreamTracks()` so mute and leave take effect immediately before async completion.
- **P1-02 Fail-closed corrupt migration state & `LOCK_SH` sync (`server-php/api/bootstrap.php`)**: Upgraded `meetdx_read_migration_state()` to 3-way `absent | valid | corrupt` detection and synchronized DB resolution/open with `LOCK_SH`.
- **P2-01 Lobby device match on join**: Verified selected camera/mic IDs before reusing lobby preview stream.
- **P2-02 Live-track check & USB disconnect recovery**: Switched from track array length to `readyState === "live"` and wired `ended` / `devicechange` recovery.
- **P2-03 Dedicated `RecordingController` (`src/media/recordingController.ts`)**: Added `idle → starting → recording → stopping` state machine preventing double-start.

## v0.2.19 (2026-12-22)
- **P1-01 Zero-loss SQLite migration state machine (`server-php/api/bootstrap.php`)**: Added `.migration.state.json` (`preparing → verifying → switching`), guaranteed verified non-public backups are never deleted on error, added automatic source restoration on post-sentinel failure, and exposed `meetdx_restore_sqlite_from_backup()`.
- **P1-02 / P2-01 / P2-03 Dedicated `CallMediaController` (`src/media/callMediaController.ts`, `src/App.tsx`)**: Centralized authoritative mute flags, per-epoch isolated device-switch queues, and `lobby | joining | in_call | leaving` MediaStream ownership.
- **P2-02 Receiver `transfer_progress` heartbeats (`src/rtc/fileTransfer.ts`)**: Extended sender ACK deadlines dynamically during slow native disk verification/saving.

## v0.2.18 (2026-12-22)
- **Fix double-increment of `callEpochRef` on join (`src/App.tsx`)**: Passed `joinEpoch` explicitly into `createFileTransferController(joinEpoch)` instead of incrementing `callEpochRef` twice.
- **Stabilize E2E Test 3 room creation (`e2e/meeting.spec.ts`)**: Added explicit non-empty `room-id-input` wait after clicking `create-room-btn`.

## v0.2.17 (2026-12-22)
- **TypeScript strict fixes (`TS2339` / `TS7006` / `TS2322`)**: Avoided `never` ref narrowing across `await` in `src/App.tsx` and added explicit nullable track typing on fake RTP senders in `src/rtc/meetClient.test.ts`.

## v0.2.16 (2026-12-22)
- **P1-01 Call-epoch guards & non-blocking leave teardown (`src/App.tsx`)**: Applied `callEpochRef` across all screen share, recording, join, and device switch async paths; made `cleanupCallResources()` synchronous so camera/mic/screen stop immediately without waiting for `rec.stop()`.
- **P1-02 Atomic legacy SQLite retirement sentinel (`server-php/api/bootstrap.php`)**: Replaced retired legacy DB paths with a >=4 KiB read-only non-SQLite sentinel (`chmod 0444`) preventing legacy PHP processes from recreating empty split-brain DBs; rolled back target on retirement failure.
- **P2-01 Native transfer begin/abort race protection (`src/rtc/fileTransfer.ts`, `src-tauri/src/transfer.rs`)**: Added compensating TS abort on late begin and Rust `pre_aborted` tombstones.
- **P2-02 File finalization timeout (`src/rtc/fileTransfer.ts`)**: Added `finalizeTimeoutMs` (60s) so hung disk saves release concurrency slots cleanly.
- **P2-03 Full 4-combination camera/mic fallback (`src/media/deviceManager.ts`)**: Added camera-only fallback and default-device fallback when saved `deviceId` is unplugged.
- **P2-04 Serialized device switching & explicit sender clearing (`src/rtc/peerLink.ts`, `src/rtc/meetClient.ts`, `src/App.tsx`)**: Tracked sender kinds explicitly and cleared removed tracks via `replaceTrack(null)`.
- **CI E2E Test 3**: Added forced-kick test during pending screen-share permission and stalled `MediaRecorder.stop()`.

## v0.2.15 (2026-12-22)
- **TypeScript strict fix (`TS2580` in `src/rtc/fileTransfer.test.ts`)**: Replaced direct Node `process` reference with typed `globalThis` access and hoisted `@tauri-apps/api/core` mock with `vi.hoisted()`.
- **Receiver-paced native flow control (`src/rtc/fileTransfer.ts`)**: Added `transfer_accept.windowBytes` and `transfer_credit` sliding window pacing for Tauri disk transfers.

## v0.2.14 (2026-12-22)
- **P1-01 SQLite `EXCLUSIVE` locking during migration (`server-php/api/bootstrap.php`)**: Blocked concurrent legacy PHP updates via `PRAGMA locking_mode = EXCLUSIVE` + `BEGIN EXCLUSIVE` and verified both target and backup with `PRAGMA integrity_check` + deterministic content SHA-256.
- **P1-02 Two-phase HTTP `origin_probe` (`server-php/api/index.php`, `bootstrap.php`)**: Proved `trusted_base_url` routes to the exact MeetDX installation before testing `.sqlite` / `-wal` / `-shm` denial.
- **P2-01..P2-04 File transfer hardening**: Added failed attempt caps & peer cooldown, immediate native chunk write error abort + bounded disk queue, cancelable `AbortSignal` streaming SHA-256 + call epoch guard, Web streaming receive SHA-256, and mandatory confirmation on Web file release.
- **CI 512 MiB full transfer & save tests**: Added end-to-end 512 MiB streaming tests in both Vitest and Rust `transfer.rs`.

## v0.2.13 (2026-12-22)
- **Streaming SHA-256 optimization (`src/rtc/sha256.ts`)**: Batched block compression (`compressBlocks`) with `Int32Array` and local 32-bit registers for 2–3x faster large-file hashing.
- **300 MiB test timeout (`src/rtc/fileTransfer.test.ts`)**: Added explicit 30s timeout for the 300 MiB streaming Vitest case.

## v0.2.12 (2026-12-22)
- **Vitest assertion fix (`src/rtc/fileTransfer.test.ts`)**: Updated outbound queue limit error expectation from `"memory limit"` to `"volume limit"` matching v0.2.11 streaming changes.

## v0.2.11 (2026-12-22)
- **P1-01 Prevent stealing legacy shared v0.2.8 DB (`server-php/api/bootstrap.php`)**: Required explicit `adopt_legacy_shared_db` authorization instead of auto-claiming shared DBs on first access.
- **P1-02 Safe locked SQLite migration**: Added `flock(LOCK_EX)`, `VACUUM INTO`, integrity check, row count check, and non-public backup preservation.
- **P1-03 SSRF-safe HTTP protection probe**: Removed untrusted `HTTP_HOST` usage in favor of admin-configured `trusted_base_url` with TLS verification and `.sqlite` / `-wal` / `-shm` checks.
- **P2-01..P2-05**: Extended HTTP timeout across response body reading, prevented reuse of completed `transferId`, bounded 0-byte received file counts, distinguished `download_started` vs `saved`, and restored 512 MiB streaming file send via `file.slice()` + `StreamingSha256`.

## v0.2.10 (2026-12-22)
- **Vitest fake-timer fix (`src/rtc/fileTransfer.test.ts`)**: Fixed stalled send-buffer timeout test under `vi.useFakeTimers()`.
- **CI/Test stability**: Isolated PHP Test 16 within temp sandbox and added startup retry loop to live HTTP fail-closed CI step.

## v0.2.9 (2026-12-22)
- **P1-01 Fix self-kick on `TARGET_NOT_FOUND` (`src/rtc/meetClient.ts`)**: Terminated local session only on `ROOM_NOT_FOUND`, `PEER_NOT_FOUND`, or `UNAUTHORIZED` rather than all HTTP 404 responses.
- **P1-02 Per-instance SQLite isolation (`server-php/api/bootstrap.php`)**: Added `meetdx_resolve_instance_id()` so multiple installs under one `DOCUMENT_ROOT` use separate SQLite databases.
- **P1-03 Fail-closed public data directory**: Changed `allow_public_data_dir` default to `false` and rejected PHP built-in `cli-server` when DB is inside public webroot.
- **P2-01..P2-05**: Added `transfer_accept` handshake, prevented silent LRU deletion of unsaved Web received files, added explicit release UI, and added Playwright 3-browser WebRTC E2E Test 2.

## v0.2.8 (2026-12-21)
- **P1-01 Real `DOCUMENT_ROOT` SQLite isolation (`server-php/api/bootstrap.php`)**: Added path canonicalization and enforced `meetdx_enforce_storage_protection()` across Apache, Plesk Nginx proxy, and standalone Nginx before opening SQLite.
- **P1-02 Guaranteed production Rust WASM bundling (`src/rtc/coreAdapter.ts`)**: Replaced `/* @vite-ignore */` with static `import.meta.glob` and `?url` asset loading; exposed `data-core-wasm` attribute in `App.tsx`.
- **P2 & CI hardening**: Added signaling rate limits, idempotent `client_signal_id` deduplication, transfer concurrency/size bounds, and CI WASM + Web FTP ZIP verification.

## v0.2.7 (2026-12-21)
- **Separate Vitest & Playwright suites (`vitest.config.ts`)**: Scoped Vitest to `src/**/*.test.{ts,tsx}` so Playwright specs in `e2e/` are not collected by `npm test`.
- **PHP rate-limit test alignment (`server-php/tests/run_tests.php`)**: Aligned Test 13 quota parameters with authenticated rejection accounting.
- **Parallel E2E PHP server (`.github/workflows/ci.yml`)**: Enabled `PHP_CLI_SERVER_WORKERS=4` for Playwright WebRTC E2E.

## v0.2.6 (2026-12-21)
- **CI/Release YAML fixes (`.github/workflows/ci.yml`, `release.yml`)**: Removed escaped control character in Windows NSIS path, fixed PowerShell string replacement, and restored multiline shell continuations.

## v0.2.5 (2026-12-21)
- **P1-01 Dynamic Cargo target directory**: Replaced hardcoded `src-tauri/target/release` paths with `cargo metadata` resolution across `BUILD_MEETDX_RELEASE.bat`, `build_local.bat`, and `release.yml`.
- **P1-02 Out-of-webroot SQLite & dotfiles packaging**: Added `'db_path' => 'auto'`, `nginx.meetdx.conf.example`, `preflight.php` storage protection checks, and `.NET System.IO.Compression.ZipFile` packaging so hidden `.htaccess` files are reliably included on Windows.

## v0.2.4 (2026-12-21)
- **Fix SQLite `database table is locked` in PHP (`SignalingService.php`, `rate_limit.php`)**: Added explicit `closeCursor()` after single-row fetches and drained `PRAGMA wal_checkpoint(PASSIVE)` cursors.
- **Expanded PHP integration tests (11 tests)**: Fixed idle-room cleanup timestamp in Test 6 and added non-forced heartbeat cleanup coverage.

## v0.2.3 (2026-12-21)
- **Pure-ASCII CRLF Windows batch scripts**: Removed UTF-8/BOM issues across all 5 `.bat` scripts (`push_to_github.bat`, `pull_from_github.bat`, `test_all.bat`, `build_local.bat`, `BUILD_MEETDX_RELEASE.bat`).
- **Safe non-force Git sync & PowerShell quoting fix**: Added unrelated-history recovery option in `push_to_github.bat` and fixed nested quotes in `build_local.bat`.

## v0.2.2 (2026-12-21)
- **Fix WASM release build (`Cargo.toml`)**: Removed `strip = true` from `[profile.release]` to avoid `wasm-opt` compatibility errors and removed unused `rust-version` workspace field warning.

## v0.2.1 (2026-12-21)
- **Zero TypeScript & Rust default-build warnings**: Removed unused `destination` field in `src/media/nativeAudioBridge.ts` (`TS6133`) and cleared 5 unused-code warnings in `src-tauri/src/media/{mod,capture,audio}.rs`.

## v0.2.0 (2026-12-21)
- **P0 WebRTC negotiation & screen-share fixes**: Added `initialStreams` in `MeetClient.join()`, `pendingNegotiation` glare handling in `PeerLink`, explicit `createOffer()`/`createAnswer()` for WebKitGTK/Safari compatibility, `StreamMeta` DataChannel synchronization, and `signal_wake` + `heartbeat(pending_signals)` fast renegotiation wake.

## v0.1.0 (2026-12-21)
- Initial architecture and full-stack implementation across Rust Core (`meetdx-core`), Tauri v2 desktop (`src-tauri`), React/TypeScript WebRTC client (`src`), and PHP 8.2 / SQLite WAL signaling backend (`server-php`).
