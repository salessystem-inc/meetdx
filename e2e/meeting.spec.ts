import { spawn, type ChildProcess } from "node:child_process";
import { expect, test } from "@playwright/test";

test.describe("MeetDX 2-Client Real WebRTC Meeting E2E (v0.10.21)", () => {
  test("preflight passes, production Rust WASM loads, 2 browsers connect via WebRTC P2P, exchange chat & verified file ACK, and host kick ends all original MediaStreamTracks", async ({
    browser,
    request,
  }) => {
    // 1. Verify PHP preflight endpoint reports ready=true, SQLite WAL, and outside_webroot protection
    const preflight = await request.get("/api/preflight.php");
    expect(preflight.status()).toBe(200);
    const pfJson = await preflight.json();
    expect(pfJson.ready).toBe(true);
    expect(pfJson.checks.sqlite_wal.ok).toBe(true);
    expect(pfJson.checks.storage_protection.ok).toBe(true);
    expect(pfJson.checks.storage_protection.outside_webroot).toBe(true);

    const hostCtx = await browser.newContext({
      permissions: ["camera", "microphone"],
    });
    const guestCtx = await browser.newContext({
      permissions: ["camera", "microphone"],
    });

    const hostPage = await hostCtx.newPage();
    const guestPage = await guestCtx.newPage();

    // Instrument Guest's getUserMedia BEFORE page load to directly track every MediaStreamTrack
    await guestPage.addInitScript(() => {
      const w = window as unknown as { __meetdxCapturedTracks?: MediaStreamTrack[] };
      w.__meetdxCapturedTracks = [];
      const orig = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
        const stream = await orig(constraints);
        for (const tr of stream.getTracks()) {
          w.__meetdxCapturedTracks!.push(tr);
        }
        return stream;
      };
    });

    try {
      await hostPage.goto("/");
      await guestPage.goto("/");

      // 2. Verify REAL Rust WASM core loaded in production bundle (P1-02 / CI-02)
      await expect(hostPage.getByTestId("lobby-screen")).toHaveAttribute(
        "data-core-wasm",
        "true",
        { timeout: 15_000 }
      );
      await expect(guestPage.getByTestId("lobby-screen")).toHaveAttribute(
        "data-core-wasm",
        "true",
        { timeout: 15_000 }
      );

      // 3. Host creates room and joins with fake camera/mic
      await hostPage.getByTestId("display-name-input").fill("HostE2E");
      await hostPage.getByTestId("create-room-btn").click();

      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("");
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible();
      await expect(hostPage.getByTestId("core-runtime-chip")).toHaveAttribute(
        "data-core-wasm",
        "true"
      );

      // 4. Guest joins the same room
      await guestPage.getByTestId("display-name-input").fill("GuestE2E");
      await guestPage.getByTestId("room-id-input").fill(roomId);
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible();
      await expect(guestPage.getByTestId("core-runtime-chip")).toHaveAttribute(
        "data-core-wasm",
        "true"
      );

      // Confirm Guest actually acquired live camera/mic tracks
      const guestInitialTracks = await guestPage.evaluate(() => {
        const w = window as unknown as { __meetdxCapturedTracks?: MediaStreamTrack[] };
        const tracks = w.__meetdxCapturedTracks ?? [];
        return {
          total: tracks.length,
          live: tracks.filter((tr) => tr.readyState === "live").length,
        };
      });
      expect(guestInitialTracks.total).toBeGreaterThanOrEqual(2);
      expect(guestInitialTracks.live).toBeGreaterThanOrEqual(2);

      // 5. Both peers establish real WebRTC P2P video & DataChannel (idle_heartbeat)
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2");
      await expect(guestPage.getByTestId("participants-chip")).toContainText("2");

      await expect(hostPage.getByTestId("cadence-chip")).toHaveAttribute(
        "data-cadence",
        "idle_heartbeat",
        { timeout: 25_000 }
      );
      await expect(guestPage.getByTestId("cadence-chip")).toHaveAttribute(
        "data-cadence",
        "idle_heartbeat",
        { timeout: 25_000 }
      );

      await expect(async () => {
        const hostRemoteDims = await hostPage
          .locator('[data-testid="remote-video-tile"] video')
          .first()
          .evaluate((v: HTMLVideoElement) => ({
            readyState: v.readyState,
            width: v.videoWidth,
          }));
        expect(hostRemoteDims.readyState).toBeGreaterThanOrEqual(2);
        expect(hostRemoteDims.width).toBeGreaterThan(0);

        const guestRemoteDims = await guestPage
          .locator('[data-testid="remote-video-tile"] video')
          .first()
          .evaluate((v: HTMLVideoElement) => ({
            readyState: v.readyState,
            width: v.videoWidth,
          }));
        expect(guestRemoteDims.readyState).toBeGreaterThanOrEqual(2);
        expect(guestRemoteDims.width).toBeGreaterThan(0);
      }).toPass({ timeout: 20_000 });

      // 6. Bidirectional P2P DataChannel chat (validated through real Rust WASM apply_dc_message_from)
      await hostPage.getByTestId("chat-input").fill("Hello Guest via Rust WASM + WebRTC!");
      await hostPage.getByTestId("chat-send-btn").click();
      await expect(guestPage.getByTestId("chat-messages")).toContainText(
        "Hello Guest via Rust WASM + WebRTC!"
      );

      // 7. P2P File transfer with SHA-256 verification ACK back to sender
      const sampleBytes = Buffer.from("MeetDX v0.10.21 verified file payload\n".repeat(200));
      await hostPage.getByTestId("file-upload-input").setInputFiles({
        name: "e2e-check.txt",
        mimeType: "text/plain",
        buffer: sampleBytes,
      });

      await expect(
        guestPage.locator('[data-testid="transfer-card-receive"][data-status="verified"]')
      ).toBeVisible({ timeout: 15_000 });
      await expect(
        hostPage.locator('[data-testid="transfer-card-send"][data-status="verified"]')
      ).toBeVisible({ timeout: 15_000 });

      // 8. Host kicks Guest -> Guest returns to lobby, sees notice, and ALL originally acquired MediaStreamTracks are ended
      await hostPage.getByTestId("kick-btn-GuestE2E").click();

      await expect(guestPage.getByTestId("lobby-screen")).toBeVisible({
        timeout: 15_000,
      });
      await expect(guestPage.getByTestId("termination-banner")).toBeVisible();

      const guestPostKickTracks = await guestPage.evaluate(() => {
        const w = window as unknown as { __meetdxCapturedTracks?: MediaStreamTrack[] };
        const tracks = w.__meetdxCapturedTracks ?? [];
        return {
          total: tracks.length,
          live: tracks.filter((tr) => tr.readyState === "live").length,
          ended: tracks.filter((tr) => tr.readyState === "ended").length,
        };
      });
      expect(guestPostKickTracks.total).toBeGreaterThanOrEqual(2);
      expect(guestPostKickTracks.live).toBe(0);
      expect(guestPostKickTracks.ended).toBe(guestPostKickTracks.total);

      await hostPage.getByTestId("leave-btn").click();
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible();
    } finally {
      await hostCtx.close();
      await guestCtx.close();
    }
  });
  test("P1-01 / CI: 3-browser meeting stays alive for Host and PeerC when PeerB leaves", async ({
    browser,
  }) => {
    const hostCtx = await browser.newContext({ permissions: ["camera", "microphone"] });
    const peerBCtx = await browser.newContext({ permissions: ["camera", "microphone"] });
    const peerCCtx = await browser.newContext({ permissions: ["camera", "microphone"] });

    const hostPage = await hostCtx.newPage();
    const peerBPage = await peerBCtx.newPage();
    const peerCPage = await peerCCtx.newPage();

    try {
      await Promise.all([hostPage.goto("/"), peerBPage.goto("/"), peerCPage.goto("/")]);

      await hostPage.getByTestId("display-name-input").fill("Host3");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("");
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible();

      await peerBPage.getByTestId("display-name-input").fill("PeerB");
      await peerBPage.getByTestId("room-id-input").fill(roomId);
      await peerBPage.getByTestId("join-room-btn").click();
      await expect(peerBPage.getByTestId("call-screen")).toBeVisible();

      await peerCPage.getByTestId("display-name-input").fill("PeerC");
      await peerCPage.getByTestId("room-id-input").fill(roomId);
      await peerCPage.getByTestId("join-room-btn").click();
      await expect(peerCPage.getByTestId("call-screen")).toBeVisible();

      // All 3 peers join and reach stable P2P mesh
      for (const p of [hostPage, peerBPage, peerCPage]) {
        await expect(p.getByTestId("participants-chip")).toContainText("3", {
          timeout: 25_000,
        });
        await expect(p.getByTestId("cadence-chip")).toHaveAttribute(
          "data-cadence",
          "idle_heartbeat",
          { timeout: 30_000 }
        );
      }

      // PeerB leaves the room
      await peerBPage.getByTestId("leave-btn").click();
      await expect(peerBPage.getByTestId("lobby-screen")).toBeVisible();

      // Host and PeerC MUST remain inside the call (NOT falsely disconnected!)
      await expect(hostPage.getByTestId("call-screen")).toBeVisible();
      await expect(peerCPage.getByTestId("call-screen")).toBeVisible();
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", {
        timeout: 15_000,
      });
      await expect(peerCPage.getByTestId("participants-chip")).toContainText("2", {
        timeout: 15_000,
      });

      // Verify Host <-> PeerC P2P chat and live remote video continue uninterrupted
      await hostPage.getByTestId("chat-input").fill("Still talking after PeerB left!");
      await hostPage.getByTestId("chat-send-btn").click();
      await expect(peerCPage.getByTestId("chat-messages")).toContainText(
        "Still talking after PeerB left!"
      );

      await expect(async () => {
        const dims = await peerCPage
          .locator('[data-testid="remote-video-tile"] video')
          .first()
          .evaluate((v: HTMLVideoElement) => ({
            readyState: v.readyState,
            width: v.videoWidth,
          }));
        expect(dims.readyState).toBeGreaterThanOrEqual(2);
        expect(dims.width).toBeGreaterThan(0);
      }).toPass({ timeout: 15_000 });

      await hostPage.getByTestId("leave-btn").click();
      await peerCPage.getByTestId("leave-btn").click();
    } finally {
      await hostCtx.close();
      await peerBCtx.close();
      await peerCCtx.close();
    }
  });
  test("P1-01 / CI (v0.10.21): leaving or being kicked while screen-share permission is pending or recording stop stalls releases all tracks and never leaks into next meeting", async ({
    browser,
  }) => {
    const hostCtx = await browser.newContext({ permissions: ["camera", "microphone"] });
    const guestCtx = await browser.newContext({ permissions: ["camera", "microphone"] });

    const hostPage = await hostCtx.newPage();
    const guestPage = await guestCtx.newPage();

    // Instrument Guest with controllable delayed getDisplayMedia AND stalled MediaRecorder.stop
    await guestPage.addInitScript(() => {
      const w = window as unknown as {
        __meetdxScreenTracks?: MediaStreamTrack[];
        __meetdxCamTracks?: MediaStreamTrack[];
        __resolvePendingDisplayMedia?: () => void;
      };
      w.__meetdxScreenTracks = [];
      w.__meetdxCamTracks = [];

      const origGum = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
      navigator.mediaDevices.getUserMedia = async (constraints?: MediaStreamConstraints) => {
        const s = await origGum(constraints);
        for (const tr of s.getTracks()) w.__meetdxCamTracks!.push(tr);
        return s;
      };

      // Mock getDisplayMedia that waits until __resolvePendingDisplayMedia() is invoked
      navigator.mediaDevices.getDisplayMedia = () => {
        return new Promise<MediaStream>((resolve) => {
          w.__resolvePendingDisplayMedia = () => {
            const canvas = document.createElement("canvas");
            canvas.width = 320;
            canvas.height = 180;
            const ctx = canvas.getContext("2d");
            if (ctx) {
              ctx.fillStyle = "#1d5fd1";
              ctx.fillRect(0, 0, 320, 180);
            }
            const stream = canvas.captureStream(5);
            for (const tr of stream.getTracks()) {
              w.__meetdxScreenTracks!.push(tr);
            }
            resolve(stream);
          };
        });
      };

      // Make MediaRecorder.stop hang (never fire onstop) to prove Leave does NOT block media teardown
      const OrigMR = window.MediaRecorder;
      if (typeof OrigMR === "function") {
        const origStop = OrigMR.prototype.stop;
        OrigMR.prototype.stop = function () {
          // Intentionally stall onstop for this test while still detaching recording
          void origStop;
        };
      }
    });

    try {
      await Promise.all([hostPage.goto("/"), guestPage.goto("/")]);

      // Room 1: Host creates & joins, Guest joins
      await hostPage.getByTestId("display-name-input").fill("HostRoom1");
      await hostPage.getByTestId("create-room-btn").click();
      const hostRoom1Input = hostPage.getByTestId("room-id-input");
      await expect(hostRoom1Input).not.toHaveValue("");
      const room1Id = await hostRoom1Input.inputValue();
      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible();

      await guestPage.getByTestId("display-name-input").fill("GuestA");
      await guestPage.getByTestId("room-id-input").fill(room1Id);
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible();
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", {
        timeout: 20_000,
      });

      // Guest starts recording (whose stop() will stall) AND clicks Screen Share (permission held pending)
      await guestPage.getByTestId("record-btn").click();
      await guestPage.getByTestId("screen-share-btn").click();

      // Wait until getDisplayMedia hook is registered and pending
      await expect(async () => {
        const pending = await guestPage.evaluate(
          () => typeof (window as unknown as { __resolvePendingDisplayMedia?: unknown }).__resolvePendingDisplayMedia === "function"
        );
        expect(pending).toBe(true);
      }).toPass({ timeout: 5_000 });

      // Host kicks Guest WHILE screen-share dialog is pending AND recording is active
      await hostPage.getByTestId("kick-btn-GuestA").click();

      // Guest MUST return to lobby immediately (not blocked by stalled MediaRecorder.stop) with all cam/mic tracks ended
      await expect(guestPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await expect(guestPage.getByTestId("termination-banner")).toBeVisible();

      const camTracksAfterKick = await guestPage.evaluate(() => {
        const w = window as unknown as { __meetdxCamTracks?: MediaStreamTrack[] };
        const tracks = w.__meetdxCamTracks ?? [];
        return {
          total: tracks.length,
          live: tracks.filter((tr) => tr.readyState === "live").length,
        };
      });
      expect(camTracksAfterKick.total).toBeGreaterThanOrEqual(2);
      expect(camTracksAfterKick.live).toBe(0);

      // Guest now creates & joins a COMPLETELY NEW Room 2
      const guestRoom2Input = guestPage.getByTestId("room-id-input");
      await guestRoom2Input.fill("");
      await guestPage.getByTestId("create-room-btn").click();
      await expect(guestRoom2Input).not.toHaveValue("");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible();

      // Now the delayed Room 1 getDisplayMedia permission resolves!
      await guestPage.evaluate(() => {
        (window as unknown as { __resolvePendingDisplayMedia?: () => void }).__resolvePendingDisplayMedia?.();
      });

      // The stale Room 1 screen-share track MUST be stopped immediately and NEVER shown in Room 2!
      await expect(async () => {
        const screenState = await guestPage.evaluate(() => {
          const w = window as unknown as { __meetdxScreenTracks?: MediaStreamTrack[] };
          const tracks = w.__meetdxScreenTracks ?? [];
          return {
            total: tracks.length,
            live: tracks.filter((tr) => tr.readyState === "live").length,
          };
        });
        expect(screenState.total).toBeGreaterThanOrEqual(1);
        expect(screenState.live).toBe(0);
      }).toPass({ timeout: 5_000 });

      await expect(guestPage.getByTestId("local-screen-tile")).toHaveCount(0);

      await hostPage.getByTestId("leave-btn").click();
      await guestPage.getByTestId("leave-btn").click();
    } finally {
      await hostCtx.close();
      await guestCtx.close();
    }
  });
  test("CI-02 (v0.10.21): Web recording produces a real non-empty WebM file that decodes and plays back with valid video dimensions", async ({
    browser,
  }) => {
    const ctx = await browser.newContext({
      permissions: ["camera", "microphone"],
      acceptDownloads: true,
    });
    const page = await ctx.newPage();

    try {
      await page.goto("/");
      await page.getByTestId("display-name-input").fill("RecorderE2E");
      await page.getByTestId("create-room-btn").click();
      const roomInput = page.getByTestId("room-id-input");
      await expect(roomInput).not.toHaveValue("");
      await page.getByTestId("join-room-btn").click();
      await expect(page.getByTestId("call-screen")).toBeVisible();

      // Ensure local preview video is actively producing frames before recording
      await expect(async () => {
        const localDims = await page
          .locator('[data-testid="local-video-tile"] video')
          .first()
          .evaluate((v: HTMLVideoElement) => ({
            readyState: v.readyState,
            width: v.videoWidth,
          }));
        expect(localDims.readyState).toBeGreaterThanOrEqual(2);
        expect(localDims.width).toBeGreaterThan(0);
      }).toPass({ timeout: 15_000 });

      // Start real MediaRecorder WebM recording, capture ~2.4s, then stop and capture downloaded file
      await page.getByTestId("record-btn").click();
      await expect(page.locator(".status-chip.rec")).toBeVisible({ timeout: 10_000 });
      await page.waitForTimeout(2400);

      const [download] = await Promise.all([
        page.waitForEvent("download", { timeout: 15_000 }),
        page.getByTestId("record-btn").click(),
      ]);

      expect(download.suggestedFilename()).toMatch(/^meetdx_.*\.webm$/);
      const filePath = await download.path();
      expect(filePath).toBeTruthy();

      const fs = await import("node:fs");
      const rawBytes = fs.readFileSync(filePath!);
      expect(rawBytes.byteLength).toBeGreaterThan(1000);
      // Verify EBML/WebM container magic header (0x1A 0x45 0xDF 0xA3)
      expect(rawBytes[0]).toBe(0x1a);
      expect(rawBytes[1]).toBe(0x45);
      expect(rawBytes[2]).toBe(0xdf);
      expect(rawBytes[3]).toBe(0xa3);

      // Load the actual saved .webm file into a <video> element and verify real decoding & playback!
      const b64 = rawBytes.toString("base64");
      const playback = await page.evaluate(async (base64Data: string) => {
        const bin = atob(base64Data);
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        const blob = new Blob([u8], { type: "video/webm" });
        const url = URL.createObjectURL(blob);
        const v = document.createElement("video");
        v.muted = true;
        v.playsInline = true;
        v.src = url;
        document.body.appendChild(v);

        try {
          await new Promise<void>((resolve, reject) => {
            const t = setTimeout(() => reject(new Error("Timed out loading recorded WebM")), 10_000);
            v.onloadeddata = () => {
              clearTimeout(t);
              resolve();
            };
            v.onerror = () => {
              clearTimeout(t);
              reject(new Error("Video element failed to decode recorded WebM"));
            };
          });

          // Play recorded WebM all the way to natural end (`ended`) at 2x speed to verify
          // complete duration, final frame integrity, AND decoded audio track presence!
          v.playbackRate = 2.0;
          const reachedEnded = new Promise<boolean>((resolve) => {
            const guard = setTimeout(() => resolve(false), 8000);
            v.onended = () => {
              clearTimeout(guard);
              resolve(true);
            };
          });

          await v.play();
          const endedCleanly = await reachedEnded;
          const extendedVideo = v as HTMLVideoElement & {
            webkitAudioDecodedByteCount?: number;
            webkitVideoDecodedByteCount?: number;
            captureStream?: () => MediaStream;
          };
          const capturedAudioTracks =
            typeof extendedVideo.captureStream === "function"
              ? extendedVideo.captureStream().getAudioTracks().length
              : 0;

          return {
            readyState: v.readyState,
            videoWidth: v.videoWidth,
            videoHeight: v.videoHeight,
            currentTime: v.currentTime,
            duration: Number.isFinite(v.duration) ? v.duration : v.currentTime,
            endedCleanly,
            audioDecodedBytes: extendedVideo.webkitAudioDecodedByteCount ?? 0,
            videoDecodedBytes: extendedVideo.webkitVideoDecodedByteCount ?? 0,
            capturedAudioTracks,
          };
        } finally {
          v.pause();
          v.remove();
          URL.revokeObjectURL(url);
        }
      }, b64);

      expect(playback.readyState).toBeGreaterThanOrEqual(2);
      expect(playback.videoWidth).toBeGreaterThan(0);
      expect(playback.videoHeight).toBeGreaterThan(0);
      expect(playback.endedCleanly).toBe(true);
      // Recorded ~2.4s of fake camera+mic -> played through to end with >= 1.2s of real decoded timeline
      expect(playback.currentTime).toBeGreaterThanOrEqual(1.2);
      expect(playback.videoDecodedBytes).toBeGreaterThan(0);
      expect(
        playback.audioDecodedBytes > 0 || playback.capturedAudioTracks > 0
      ).toBe(true);

      await page.getByTestId("leave-btn").click();
      await expect(page.getByTestId("lobby-screen")).toBeVisible();
    } finally {
      await ctx.close();
    }
  });
  test("CI-01 & CI-03 (v0.10.21): user rechecks pending recording salvage via UI button AND re-downloads/releases retained Web recording", async ({
    browser,
  }) => {
    // --- Part A: Web recording retains Blob URL for re-download and explicit release ---
    const webCtx = await browser.newContext({
      permissions: ["camera", "microphone"],
      acceptDownloads: true,
    });
    const webPage = await webCtx.newPage();

    try {
      await webPage.goto("/");
      await webPage.getByTestId("display-name-input").fill("WebRecUser");
      await webPage.getByTestId("create-room-btn").click();
      const webRoomInput = webPage.getByTestId("room-id-input");
      await expect(webRoomInput).not.toHaveValue("");
      await webPage.getByTestId("join-room-btn").click();
      await expect(webPage.getByTestId("call-screen")).toBeVisible();

      await webPage.getByTestId("record-btn").click();
      await expect(webPage.locator(".status-chip.rec")).toBeVisible({ timeout: 10_000 });
      await webPage.waitForTimeout(1200);

      // Stop recording -> initial download triggers AND retained re-download banner appears
      const [firstDownload] = await Promise.all([
        webPage.waitForEvent("download", { timeout: 15_000 }),
        webPage.getByTestId("record-btn").click(),
      ]);
      expect(firstDownload.suggestedFilename()).toMatch(/^meetdx_.*\.webm$/);
      await expect(webPage.getByTestId("retained-recordings-banner")).toBeVisible();

      // User clicks "Download Again" button -> second download succeeds from retained Blob URL
      const [secondDownload] = await Promise.all([
        webPage.waitForEvent("download", { timeout: 15_000 }),
        webPage.getByTestId("recording-redownload-btn").click(),
      ]);
      expect(secondDownload.suggestedFilename()).toBe(firstDownload.suggestedFilename());

      // P2-02: Cancelling the release confirmation dialog MUST keep the retained recording intact!
      webPage.once("dialog", (d) => d.dismiss());
      await webPage.getByTestId("recording-release-btn").click();
      await expect(webPage.getByTestId("retained-recordings-banner")).toBeVisible();

      // Accepting the release confirmation dialog frees the retained recording cleanly
      webPage.once("dialog", (d) => d.accept());
      await webPage.getByTestId("recording-release-btn").click();
      await expect(webPage.getByTestId("retained-recordings-banner")).toHaveCount(0);

      await webPage.getByTestId("leave-btn").click();
    } finally {
      await webCtx.close();
    }

    // --- Part B: Native pending_salvage -> UI banner appears -> user clicks Check Save Status -> resolves to partial saved ---
    const tauriCtx = await browser.newContext({
      permissions: ["camera", "microphone"],
    });
    const tauriPage = await tauriCtx.newPage();

    await tauriPage.addInitScript(() => {
      const state = {
        salvageResolved: false,
        statusQueries: 0,
      };
      (window as unknown as { __meetdxSetSalvageReady?: () => void }).__meetdxSetSalvageReady =
        () => {
          state.salvageResolved = true;
        };

      (window as unknown as { __TAURI_INTERNALS__: Record<string, unknown> }).__TAURI_INTERNALS__ =
        {
          transformCallback: () => 0,
          invoke: async (cmd: string, args?: Record<string, unknown>) => {
            if (cmd === "get_runtime_info") {
              return {
                version: "0.2.34",
                is_portable: true,
                data_dir: "/tmp/meetdx-e2e",
                os: "linux",
                arch: "x86_64",
              };
            }
            if (cmd === "media_check_permissions") {
              return { screen_capture: "granted", system_audio: "granted", backend: "webview_standard" };
            }
            if (cmd === "load_settings") {
              return {
                display_name: "NativeRecUser",
                server_url: "http://127.0.0.1:4173/api",
                theme: "light",
                locale: "en",
                default_audio_muted: false,
                default_video_muted: false,
                preferred_audio_device_id: null,
                preferred_video_device_id: null,
                preferred_speaker_device_id: null,
              };
            }
            if (cmd === "save_settings") return null;
            if (cmd === "recording_recover_incomplete") return [];
            if (cmd === "recording_start") {
              return {
                recording_id: "rec_e2e_salvage_1",
                part_path: "/tmp/meetdx-e2e/rec_e2e_salvage_1.webm.part",
                final_path: "/tmp/meetdx-e2e/rec_e2e_salvage_1.webm",
              };
            }
            if (cmd === "recording_append_chunk") {
              return { recording_id: "rec_e2e_salvage_1", last_seq: 1, total_bytes: 4096 };
            }
            if (cmd === "recording_stop") {
              throw new Error("Simulated slow disk flush error");
            }
            if (cmd === "recording_abort") {
              throw new Error("Recording rec_e2e_salvage_1 abort signaled while disk I/O is busy");
            }
            if (cmd === "recording_status") {
              state.statusQueries += 1;
              const recId = String(args?.recordingId ?? "rec_e2e_salvage_1");
              if (!state.salvageResolved) {
                return {
                  recording_id: recId,
                  state: "salvaging",
                  final_path: null,
                  total_bytes: 0,
                  error: null,
                };
              }
              return {
                recording_id: recId,
                state: "partial_salvaged",
                final_path: "/tmp/meetdx-e2e/partial_rec_e2e_salvage_1.webm",
                total_bytes: 4096,
                error: "Salvaged after slow disk completed",
              };
            }
            return null;
          },
        };
    });

    try {
      await tauriPage.goto("/");
      await expect(tauriPage.getByTestId("api-url-input")).toHaveValue(
        "http://127.0.0.1:4173/api"
      );
      await tauriPage.getByTestId("create-room-btn").click();
      const nativeRoomInput = tauriPage.getByTestId("room-id-input");
      await expect(nativeRoomInput).not.toHaveValue("");
      await tauriPage.getByTestId("join-room-btn").click();
      await expect(tauriPage.getByTestId("call-screen")).toBeVisible();

      // Start & stop recording -> enters pending_salvage -> UI salvage banner & recheck button appear!
      await tauriPage.getByTestId("record-btn").click();
      await expect(tauriPage.locator(".status-chip.rec")).toBeVisible({ timeout: 10_000 });
      await tauriPage.waitForTimeout(800);
      await tauriPage.getByTestId("record-btn").click();

      await expect(tauriPage.getByTestId("recording-salvage-banner")).toBeVisible({
        timeout: 10_000,
      });
      await expect(tauriPage.getByTestId("recheck-salvage-btn")).toBeVisible();

      // Even after leaving the call back to the lobby, the salvage banner MUST remain visible!
      await tauriPage.getByTestId("leave-btn").click();
      await expect(tauriPage.getByTestId("lobby-screen")).toBeVisible();
      await expect(tauriPage.getByTestId("recording-salvage-banner")).toBeVisible();

      // Now disk salvage completes in Rust -> user clicks "Check Save Status" -> banner clears & saved path shown!
      await tauriPage.evaluate(() => {
        (window as unknown as { __meetdxSetSalvageReady?: () => void }).__meetdxSetSalvageReady?.();
      });
      await tauriPage.getByTestId("recheck-salvage-btn").click();

      await expect(tauriPage.getByTestId("recording-salvage-banner")).toHaveCount(0, {
        timeout: 10_000,
      });
      await expect(tauriPage.getByTestId("notice-banner")).toContainText(
        "/tmp/meetdx-e2e/partial_rec_e2e_salvage_1.webm"
      );
    } finally {
      await tauriCtx.close();
    }
  });
  test("v0.10.21 Real coturn E2E: enforces Closed Intranet Forced TURN Relay (iceTransportPolicy=relay, zero external STUN, verified turn-relay route)", async ({
    browser,
    request,
  }) => {
    const coturnEnabled = process.env.MEETDX_E2E_COTURN_ENABLED === "1";
    const coturnSecret =
      process.env.MEETDX_E2E_COTURN_SECRET ?? "meetdx-ci-coturn-secret-key-2026-test";
    const setupToken =
      process.env.MEETDX_E2E_SETUP_TOKEN ?? "meetdx-ci-e2e-setup-token-2026";
    const adminPass = "E2eCoturnAdmin2026!";

    test.skip(!coturnEnabled, "Local coturn not enabled in this environment");

    const unauthRes = await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
      data: {
        mode: "closed",
        force_turn_relay: false,
        turn_enabled: false,
        new_admin_secret: "Attacker123!",
      },
    });
    expect([401, 403]).toContain(unauthRes.status());

    const closedRelayBody = {
      mode: "closed",
      stun_urls: [],
      turn_enabled: true,
      turn_urls: [
        "turn:127.0.0.1:3478?transport=udp",
        "turn:127.0.0.1:3478?transport=tcp",
      ],
      turn_shared_secret: coturnSecret,
      turn_ttl_sec: 600,
      force_turn_relay: true,
    };
    let saveRes = await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
      headers: { "X-MeetDX-Setup-Token": setupToken },
      data: {
        ...closedRelayBody,
        new_admin_secret: adminPass,
      },
    });
    if (saveRes.status() === 401 || saveRes.status() === 403) {
      // Retry-safe: if Playwright retried after attempt #1 already consumed setupToken, authenticate with adminPass
      saveRes = await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
        headers: { "X-MeetDX-Admin-Secret": adminPass },
        data: closedRelayBody,
      });
    }
    expect(saveRes.ok()).toBe(true);
    const savedPolicy = (await saveRes.json()) as {
      mode: string;
      ice_transport_policy: string;
      external_stun_used: boolean;
    };
    expect(savedPolicy.mode).toBe("closed");
    expect(savedPolicy.ice_transport_policy).toBe("relay");
    expect(savedPolicy.external_stun_used).toBe(false);

    const ctx1 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctx2 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctx1.newPage();
    const guestPage = await ctx2.newPage();

    const spyScript = () => {
      const OrigPc = window.RTCPeerConnection;
      const recorded: Array<{ iceTransportPolicy?: string; iceServers?: RTCIceServer[] }> = [];
      (window as unknown as { __meetdxPcConfigs: typeof recorded }).__meetdxPcConfigs = recorded;
      const WrappedPc = function (this: RTCPeerConnection, cfg?: RTCConfiguration) {
        recorded.push({
          iceTransportPolicy: cfg?.iceTransportPolicy,
          iceServers: cfg?.iceServers ? JSON.parse(JSON.stringify(cfg.iceServers)) : [],
        });
        return new OrigPc(cfg);
      } as unknown as typeof RTCPeerConnection;
      WrappedPc.prototype = OrigPc.prototype;
      window.RTCPeerConnection = WrappedPc;
    };
    await hostPage.addInitScript(spyScript);
    await guestPage.addInitScript(spyScript);

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("network-route-card")).toHaveAttribute(
        "data-network-mode",
        "closed",
        { timeout: 10_000 }
      );

      await hostPage.getByTestId("display-name-input").fill("ClosedHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("network-mode-chip")).toHaveAttribute("data-network-mode", "closed");
      await expect(hostPage.getByTestId("network-mode-chip")).toHaveAttribute("data-ice-policy", "relay");

      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("ClosedGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 25_000 });
      await expect(hostPage.getByTestId("cadence-chip")).toHaveAttribute(
        "data-cadence",
        "idle_heartbeat",
        { timeout: 25_000 }
      );

      await hostPage.getByTestId("chat-input").fill("Hello via forced local coturn relay!");
      await hostPage.getByTestId("chat-send-btn").click();
      await expect(guestPage.getByTestId("chat-messages")).toContainText(
        "Hello via forced local coturn relay!",
        { timeout: 15_000 }
      );

      for (const page of [hostPage, guestPage]) {
        const cfgs = await page.evaluate(
          () =>
            (
              window as unknown as {
                __meetdxPcConfigs?: Array<{
                  iceTransportPolicy?: string;
                  iceServers?: RTCIceServer[];
                }>;
              }
            ).__meetdxPcConfigs ?? []
        );
        expect(cfgs.length).toBeGreaterThan(0);
        for (const c of cfgs) {
          expect(c.iceTransportPolicy).toBe("relay");
          const urls = (c.iceServers ?? []).flatMap((s) =>
            Array.isArray(s.urls) ? s.urls : [s.urls]
          );
          expect(urls.length).toBeGreaterThan(0);
          for (const u of urls) {
            expect(u.startsWith("turn:127.0.0.1:3478")).toBe(true);
            expect(u.includes("google.com")).toBe(false);
          }
        }
      }

      await expect(hostPage.locator('[data-testid="remote-video-tile"]')).toContainText(
        "turn-relay",
        { timeout: 15_000 }
      );
    } finally {
      await ctx1.close();
      await ctx2.close();
      await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
        headers: { "X-MeetDX-Admin-Secret": adminPass },
        data: { reset_to_config: true },
      });
    }
  });
  test("v0.10.21 Real coturn E2E (2/2): short TTL=60s automatically refreshes TURN credentials once (~45s, zero spam) and late-joining guest connects via turn-relay", async ({
    browser,
    request,
  }) => {
    test.setTimeout(120_000);

    const coturnEnabled = process.env.MEETDX_E2E_COTURN_ENABLED === "1";
    const coturnSecret =
      process.env.MEETDX_E2E_COTURN_SECRET ?? "meetdx-ci-coturn-secret-key-2026-test";
    const setupToken =
      process.env.MEETDX_E2E_SETUP_TOKEN ?? "meetdx-ci-e2e-setup-token-2026";
    const adminPass = "E2eCoturnAdmin2026!";

    test.skip(!coturnEnabled, "Local coturn not enabled in this environment");

    const shortTtlBody = {
      mode: "closed",
      stun_urls: [],
      turn_enabled: true,
      turn_urls: [
        "turn:127.0.0.1:3478?transport=udp",
        "turn:127.0.0.1:3478?transport=tcp",
      ],
      turn_shared_secret: coturnSecret,
      turn_ttl_sec: 60,
      force_turn_relay: true,
    };

    // Authenticate with adminPass (from Test 6) or fallback to setupToken if run standalone
    let saveRes = await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
      headers: { "X-MeetDX-Admin-Secret": adminPass },
      data: shortTtlBody,
    });
    if (saveRes.status() === 401 || saveRes.status() === 403) {
      saveRes = await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
        headers: { "X-MeetDX-Setup-Token": setupToken },
        data: { ...shortTtlBody, new_admin_secret: adminPass },
      });
    }
    expect(saveRes.ok()).toBe(true);

    const ctx1 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctx2 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctx1.newPage();
    const guestPage = await ctx2.newPage();

    const refreshPayloads: Array<{
      ice_transport_policy?: string;
      turn_expires_at?: number;
      ice_servers?: RTCIceServer[];
    }> = [];

    hostPage.on("response", async (res) => {
      if (res.url().includes("action=refresh_ice") && res.status() === 200) {
        try {
          const json = (await res.json()) as {
            ice_transport_policy?: string;
            turn_expires_at?: number;
            ice_servers?: RTCIceServer[];
          };
          refreshPayloads.push(json);
        } catch {
          // ignore
        }
      }
    });

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("network-route-card")).toHaveAttribute(
        "data-network-mode",
        "closed",
        { timeout: 10_000 }
      );
      await hostPage.getByTestId("display-name-input").fill("RefreshHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      // Wait for the automatic ~45s TURN credential refresh (proves TTL=60s does NOT spam at 1s!)
      await expect
        .poll(() => refreshPayloads.length, { timeout: 60_000, intervals: [1000] })
        .toBeGreaterThanOrEqual(1);

      expect(refreshPayloads.length).toBeLessThanOrEqual(2);
      expect(refreshPayloads[0].ice_transport_policy).toBe("relay");
      const refreshedUrls = (refreshPayloads[0].ice_servers ?? []).flatMap((s) =>
        Array.isArray(s.urls) ? s.urls : [s.urls]
      );
      expect(refreshedUrls.length).toBeGreaterThan(0);
      for (const u of refreshedUrls) {
        expect(u.startsWith("turn:127.0.0.1:3478")).toBe(true);
      }

      // Now connect a late-joining Guest AFTER Host refreshed credentials!
      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("LateGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 25_000 });
      // Wait for real coturn TURN relay & WebRTC DataChannel to establish before sending chat
      await expect(hostPage.locator('[data-testid="remote-video-tile"]')).toContainText(
        "turn-relay",
        { timeout: 25_000 }
      );
      await expect(guestPage.getByTestId("cadence-chip")).toHaveAttribute(
        "data-cadence",
        "idle_heartbeat",
        { timeout: 25_000 }
      );
      await expect(hostPage.getByTestId("cadence-chip")).toHaveAttribute(
        "data-cadence",
        "idle_heartbeat",
        { timeout: 25_000 }
      );

      await hostPage.getByTestId("chat-input").fill("Connected after short-TTL TURN refresh!");
      await hostPage.getByTestId("chat-send-btn").click();
      await expect(guestPage.getByTestId("chat-messages")).toContainText(
        "Connected after short-TTL TURN refresh!",
        { timeout: 15_000 }
      );
    } finally {
      await ctx1.close();
      await ctx2.close();
      await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
        headers: { "X-MeetDX-Admin-Secret": adminPass },
        data: { reset_to_config: true },
      });
    }
  });
  test("v0.10.21 Real coturn E2E (3/3): killing and restarting coturn automatically recovers existing Forced-TURN peer connection without rejoining", async ({
    browser,
    request,
  }) => {
    test.setTimeout(150_000);

    const coturnEnabled = process.env.MEETDX_E2E_COTURN_ENABLED === "1";
    const coturnSecret =
      process.env.MEETDX_E2E_COTURN_SECRET ?? "meetdx-ci-coturn-secret-key-2026-test";
    const setupToken =
      process.env.MEETDX_E2E_SETUP_TOKEN ?? "meetdx-ci-e2e-setup-token-2026";
    const adminPass = "E2eCoturnAdmin2026!";
    const dedicatedPort = 3479;

    test.skip(!coturnEnabled, "Local coturn not enabled in this environment");

    const spawnTurn = (): ChildProcess =>
      spawn(
        "turnserver",
        [
          "--listening-ip=127.0.0.1",
          "--relay-ip=127.0.0.1",
          "--external-ip=127.0.0.1",
          `--listening-port=${dedicatedPort}`,
          "--allow-loopback-peers",
          "--use-auth-secret",
          `--static-auth-secret=${coturnSecret}`,
          "--realm=meetdx.local",
          "--no-tls",
          "--no-dtls",
          "--no-cli",
          "--simple-log",
        ],
        { stdio: "ignore" }
      );

    let turnProc: ChildProcess | null = spawnTurn();
    await new Promise((r) => setTimeout(r, 800));

    const relayBody = {
      mode: "closed",
      stun_urls: [],
      turn_enabled: true,
      turn_urls: [
        `turn:127.0.0.1:${dedicatedPort}?transport=udp`,
        `turn:127.0.0.1:${dedicatedPort}?transport=tcp`,
      ],
      turn_shared_secret: coturnSecret,
      turn_ttl_sec: 300,
      force_turn_relay: true,
    };

    let saveRes = await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
      headers: { "X-MeetDX-Admin-Secret": adminPass },
      data: relayBody,
    });
    if (saveRes.status() === 401 || saveRes.status() === 403) {
      saveRes = await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
        headers: { "X-MeetDX-Setup-Token": setupToken },
        data: { ...relayBody, new_admin_secret: adminPass },
      });
    }
    expect(saveRes.ok()).toBe(true);

    const ctx1 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctx2 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctx1.newPage();
    const guestPage = await ctx2.newPage();

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("network-route-card")).toHaveAttribute(
        "data-network-mode",
        "closed",
        { timeout: 10_000 }
      );
      await hostPage.getByTestId("display-name-input").fill("RestartHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("RestartGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      // 1. Verify initial Forced-TURN connection & chat #1
      await expect(hostPage.locator('[data-testid="remote-video-tile"]')).toContainText(
        "turn-relay",
        { timeout: 25_000 }
      );
      await expect(hostPage.getByTestId("cadence-chip")).toHaveAttribute(
        "data-cadence",
        "idle_heartbeat",
        { timeout: 25_000 }
      );
      await hostPage.getByTestId("chat-input").fill("Before coturn outage");
      await hostPage.getByTestId("chat-send-btn").click();
      await expect(guestPage.getByTestId("chat-messages")).toContainText(
        "Before coturn outage",
        { timeout: 15_000 }
      );

      // 2. Kill dedicated coturn process to sever TURN relay allocations
      const exited = new Promise<void>((resolve) => {
        if (!turnProc || turnProc.exitCode !== null) {
          resolve();
          return;
        }
        turnProc.once("exit", () => resolve());
        turnProc.kill("SIGTERM");
      });
      await exited;
      turnProc = null;

      // Restart coturn after 3s: all prior gen=0 TURN allocations are permanently wiped by the restart,
      // so Chromium's RFC 7675 ICE consent checks MUST fail and trigger automatic PeerLink recovery (gen >= 1).
      await new Promise((r) => setTimeout(r, 3_000));
      turnProc = spawnTurn();
      await new Promise((r) => setTimeout(r, 1_000));

      // 3. Wait until BOTH peers have genuinely advanced to recovery generation >= 1 (NOT stale gen=0!),
      //    re-opened their DataChannel over turn-relay, and settled back to idle_heartbeat!
      await expect(hostPage.getByTestId("call-screen")).toBeVisible();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible();

      const hostRemoteTile = hostPage.locator('[data-testid="remote-video-tile"]');
      const guestRemoteTile = guestPage.locator('[data-testid="remote-video-tile"]');

      await expect(hostRemoteTile).toHaveAttribute("data-peer-generation", /^[1-9]\d*$/, {
        timeout: 60_000,
      });
      await expect(guestRemoteTile).toHaveAttribute("data-peer-generation", /^[1-9]\d*$/, {
        timeout: 45_000,
      });
      await expect(hostRemoteTile).toHaveAttribute("data-peer-dc-connected", "true", {
        timeout: 30_000,
      });
      await expect(guestRemoteTile).toHaveAttribute("data-peer-dc-connected", "true", {
        timeout: 30_000,
      });
      await expect(hostRemoteTile).toContainText("turn-relay", { timeout: 30_000 });
      await expect(hostPage.getByTestId("cadence-chip")).toHaveAttribute(
        "data-cadence",
        "idle_heartbeat",
        { timeout: 30_000 }
      );
      await expect(guestPage.getByTestId("cadence-chip")).toHaveAttribute(
        "data-cadence",
        "idle_heartbeat",
        { timeout: 30_000 }
      );

      // 4. Now send chat #2 over the genuinely recovered gen >= 1 turn-relay DataChannel!
      await hostPage.getByTestId("chat-input").fill("Auto-recovered after coturn restart!");
      await hostPage.getByTestId("chat-send-btn").click();
      await expect(guestPage.getByTestId("chat-messages")).toContainText(
        "Auto-recovered after coturn restart!",
        { timeout: 20_000 }
      );
    } finally {
      if (turnProc && turnProc.exitCode === null) {
        turnProc.kill("SIGTERM");
      }
      await ctx1.close();
      await ctx2.close();
      await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
        headers: { "X-MeetDX-Admin-Secret": adminPass },
        data: { reset_to_config: true },
      });
    }
  });
  test("v0.10.21 Video Effects E2E: offline bundled MediaPipe AI + custom background In-Use delete protection + remote pixel verification with external internet blocked", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const ctx1 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctx2 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctx1.newPage();
    const guestPage = await ctx2.newPage();

    // Strict air-gapped simulation: ABORT every non-localhost external HTTP/HTTPS request
    // AND record local MediaPipe model/WASM fetches to prove real trained TFLite ran offline!
    const externalRequests: string[] = [];
    const localModelRequests: string[] = [];
    for (const page of [hostPage, guestPage]) {
      await page.route("**/*", async (route) => {
        const url = route.request().url();
        if (url.startsWith("http://") || url.startsWith("https://")) {
          if (!url.startsWith("http://127.0.0.1:") && !url.startsWith("http://localhost:")) {
            externalRequests.push(url);
            await route.abort("internetdisconnected");
            return;
          }
          if (url.includes("/models/mediapipe/")) {
            localModelRequests.push(url);
          }
        }
        await route.continue();
      });
    }

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });

      // 1. Open "Backgrounds & Effects" from Lobby & upload a solid bright-magenta 64x64 PNG background
      await hostPage.getByTestId("lobby-effects-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toBeVisible();
      await expect(hostPage.getByTestId("effects-local-processing-note")).toBeVisible();

      // v0.10.21: Verify global detection radio is gone, blur slider sits inline under blur,
      // solid-backdrop toggle appears ONLY in Virtual Background mode, 2-pane compare works,
      // and preview stays visible inside viewport when scrolling settings to bottom!
      await expect(hostPage.getByTestId("effects-detect-ai")).toHaveCount(0);
      await expect(hostPage.getByTestId("effects-detect-chroma")).toHaveCount(0);
      await expect(hostPage.getByTestId("effects-solid-backdrop-toggle")).toHaveCount(0);
      await expect(hostPage.getByTestId("effects-chroma-controls")).toHaveCount(0);

      // Select Blur -> inline intensity slider appears directly underneath (no accordion!)
      await hostPage.getByTestId("effect-card-blur-standard").click();
      await expect(hostPage.getByTestId("effects-blur-slider")).toBeVisible();
      await expect(hostPage.getByTestId("effects-solid-backdrop-toggle")).toHaveCount(0);

      // Toggle 2-pane Before/After compare & verify both panes render while settings scroll independently
      await hostPage.getByTestId("effects-compare-toggle-btn").click();
      await expect(hostPage.getByTestId("effects-compare-grid")).toBeVisible();
      await expect(hostPage.getByTestId("effects-compare-before-pane")).toBeVisible();
      await expect(hostPage.getByTestId("effects-compare-after-pane")).toBeVisible();
      await hostPage.getByTestId("effects-controls-col").evaluate((el) => { el.scrollTop = el.scrollHeight; });
      // M825-03 / A16 (v0.10.21): Verify ENTIRE preview stage, BOTH inner compare panes, labels & Compare button
      // fit unclipped inside preview-col & viewport across default AND responsive narrow/short viewports (700x700, 1280x540)!
      const origViewport = hostPage.viewportSize() ?? { width: 1280, height: 720 };
      for (const vp of [origViewport, { width: 700, height: 700 }, { width: 1280, height: 540 }]) {
        await hostPage.setViewportSize(vp);
        // v0.10.21: Wait two animation frames for responsive reflow, then measure ALL 7 rects atomically in one frame!
        const boxes = await hostPage.evaluate(async () => {
          await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
          const rectOf = (id: string) => {
            const el = document.querySelector(`[data-testid="${id}"]`);
            if (!el) return null;
            const r = el.getBoundingClientRect();
            return { x: r.x, y: r.y, width: r.width, height: r.height };
          };
          return {
            colBox: rectOf("effects-preview-col"),
            stageBox: rectOf("effects-preview-stage"),
            beforePaneBox: rectOf("effects-compare-before-pane"),
            afterPaneBox: rectOf("effects-compare-after-pane"),
            beforeLabelBox: rectOf("effects-compare-before-label"),
            afterLabelBox: rectOf("effects-compare-after-label"),
            cmpBtnBox: rectOf("effects-compare-toggle-btn"),
          };
        });
        const { colBox, stageBox, beforePaneBox, afterPaneBox, beforeLabelBox, afterLabelBox, cmpBtnBox } = boxes;
        expect(colBox).not.toBeNull();
        expect(stageBox).not.toBeNull();
        expect(beforePaneBox).not.toBeNull();
        expect(afterPaneBox).not.toBeNull();
        expect(beforeLabelBox).not.toBeNull();
        expect(afterLabelBox).not.toBeNull();
        expect(cmpBtnBox).not.toBeNull();
        expect(stageBox!.y).toBeGreaterThanOrEqual(colBox!.y - 2);
        expect(stageBox!.y + stageBox!.height).toBeLessThanOrEqual(colBox!.y + colBox!.height + 2);
        expect(beforePaneBox!.y + beforePaneBox!.height).toBeLessThanOrEqual(stageBox!.y + stageBox!.height + 2);
        expect(afterPaneBox!.y + afterPaneBox!.height).toBeLessThanOrEqual(stageBox!.y + stageBox!.height + 2);
        expect(beforeLabelBox!.y + beforeLabelBox!.height).toBeLessThanOrEqual(beforePaneBox!.y + beforePaneBox!.height + 2);
        expect(afterLabelBox!.y + afterLabelBox!.height).toBeLessThanOrEqual(afterPaneBox!.y + afterPaneBox!.height + 2);
        expect(cmpBtnBox!.y + cmpBtnBox!.height).toBeLessThanOrEqual(colBox!.y + colBox!.height + 2);
      }
      await hostPage.setViewportSize(origViewport);
      await hostPage.getByTestId("effects-compare-toggle-btn").click();
      await expect(hostPage.getByTestId("effects-compare-grid")).toHaveCount(0);

      // Select Virtual Background mode -> solid-backdrop toggle appears & toggles chroma controls
      // v0.10.21 (D01, P01, B02): Verify diagnostics Copy button appears ONLY when expanded,
      // recognizeOtherPeople defaults OFF, and updated builtin background uses thumbnail in gallery!
      await expect(hostPage.getByTestId("effects-diagnostics-copy-btn")).toHaveCount(0);
      await hostPage.getByTestId("effects-diagnostics-summary").click();
      await expect(hostPage.getByTestId("effects-diagnostics-copy-btn")).toBeVisible();
      await hostPage.getByTestId("effects-diagnostics-summary").click();
      await expect(hostPage.getByTestId("effects-diagnostics-copy-btn")).toHaveCount(0);
      await expect(hostPage.getByTestId("effects-recognize-others-checkbox")).not.toBeChecked();
      await expect(
        hostPage.locator('[data-testid="effect-card-builtin_biz_bright_office"] img')
      ).toHaveAttribute("src", /backgrounds\/thumbnails\/biz_bright_office\.webp\?v=/);
      // v0.10.21: Verify Business/Home category filters, 人物入り badge on collection item 03, and Home thumbnail!
      await hostPage.getByTestId("effects-bg-filter-business").click();
      await expect(hostPage.getByTestId("effects-bg-subcategory-filters")).toBeVisible();
      await expect(hostPage.getByTestId("effect-people-badge-builtin_biz20_03_engineering_team")).toBeVisible();
      await hostPage.getByTestId("effects-bg-filter-home").click();
      await expect(
        hostPage.locator('[data-testid="effect-card-builtin_home10_21_compact_apartment"] img')
      ).toHaveAttribute("src", /collections\/business-home-30\/thumbnails\/home10_21_compact_apartment\.webp\?v=/);
      await hostPage.getByTestId("effects-bg-filter-all").click();

      await hostPage.getByTestId("effect-mode-virtual-bg").click();
      await expect(hostPage.getByTestId("effects-solid-backdrop-toggle")).toBeVisible();
      await expect(hostPage.getByTestId("effects-chroma-controls")).toHaveCount(0);
      await hostPage.getByTestId("effects-solid-backdrop-toggle").check();
      await expect(hostPage.getByTestId("effects-chroma-controls")).toBeVisible();
      await hostPage.getByTestId("effects-solid-backdrop-toggle").uncheck();
      await expect(hostPage.getByTestId("effects-chroma-controls")).toHaveCount(0);

      // Generate a real valid 64x64 solid vivid magenta (#ee18cc) PNG inside the browser for testing!
      const magentaPngBase64 = await hostPage.evaluate(() => {
        const c = document.createElement("canvas");
        c.width = 64;
        c.height = 64;
        const ctx = c.getContext("2d")!;
        ctx.fillStyle = "#ee18cc";
        ctx.fillRect(0, 0, 64, 64);
        return c.toDataURL("image/png").split(",")[1];
      });
      await hostPage.getByTestId("effects-bg-file-input").setInputFiles({
        name: "magenta-probe.png",
        mimeType: "image/png",
        buffer: Buffer.from(magentaPngBase64, "base64"),
      });

      // Apply the uploaded custom magenta background with real MediaPipe AI segmentation!
      await expect(hostPage.locator('[data-testid^="effect-card-custom-"]')).toHaveCount(1, {
        timeout: 10_000,
      });
      await hostPage.getByTestId("effects-apply-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toHaveCount(0);

      // Verify P1-02: re-open modal -> active custom background shows "In Use" badge & disabled delete button!
      await hostPage.getByTestId("lobby-effects-btn").click();
      await expect(hostPage.getByTestId("effect-in-use-badge")).toBeVisible();
      await expect(hostPage.locator('[data-testid^="effect-delete-custom-"]').first()).toBeDisabled();
      await hostPage.getByTestId("effects-cancel-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toHaveCount(0);

      // 2. Create room & join with real MediaPipe AI Virtual Background active (external internet blocked!)
      await hostPage.getByTestId("display-name-input").fill("EffectsHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("call-effect-indicator")).toBeVisible();
      await expect(hostPage.getByTestId("effects-fail-closed-banner")).toHaveCount(0);

      // Confirm local bundled MediaPipe TFLite model + WASM actually loaded from 127.0.0.1!
      await expect(async () => {
        expect(localModelRequests.some((u) => u.includes("selfie_segmenter.tflite"))).toBe(true);
        expect(localModelRequests.some((u) => u.includes("/models/mediapipe/wasm/"))).toBe(true);
      }).toPass({ timeout: 25_000 });

      // 3. Guest joins & establishes P2P video + chat
      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("EffectsGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 25_000 });
      await expect(hostPage.getByTestId("cadence-chip")).toHaveAttribute(
        "data-cadence",
        "idle_heartbeat",
        { timeout: 25_000 }
      );

      // 4. PIXEL-LEVEL REMOTE VERIFICATION: inspect actual received frames on Guest's <video>!
      //    On Chromium's synthetic non-person test feed, real MediaPipe selfie_segmenter.tflite
      //    must replace the background with our vivid magenta (#ee18cc: high R & B, low G) —
      //    proving BOTH real AI background replacement AND that raw test bars are NOT sent!
      await expect(async () => {
        const stats = await guestPage
          .locator('[data-testid="remote-video-tile"] video')
          .first()
          .evaluate(async (vid: HTMLVideoElement) => {
            if (vid.readyState < 2 || vid.videoWidth === 0 || vid.videoHeight === 0) {
              return { w: 0, h: 0, samples: [] as Array<{ avgR: number; avgG: number; avgB: number; cornerMagenta: boolean }> };
            }
            const c = document.createElement("canvas");
            c.width = 64;
            c.height = 36;
            const ctx = c.getContext("2d", { willReadFrequently: true })!;
            const samples: Array<{ avgR: number; avgG: number; avgB: number; cornerMagenta: boolean }> = [];
            for (let s = 0; s < 3; s += 1) {
              ctx.drawImage(vid, 0, 0, 64, 36);
              const data = ctx.getImageData(0, 0, 64, 36).data;
              let r = 0, g = 0, b = 0;
              const n = 64 * 36;
              for (let i = 0; i < n; i += 1) {
                r += data[i * 4];
                g += data[i * 4 + 1];
                b += data[i * 4 + 2];
              }
              const corners = [[4, 4], [59, 4], [4, 31], [59, 31]];
              const cornerMagenta = corners.every(([cx, cy]) => {
                const idx = (cy * 64 + cx) * 4;
                return data[idx] > 140 && data[idx + 2] > 120 && data[idx + 1] < 100;
              });
              samples.push({ avgR: r / n, avgG: g / n, avgB: b / n, cornerMagenta });
              await new Promise((res) => setTimeout(res, 120));
            }
            return { w: vid.videoWidth, h: vid.videoHeight, samples };
          });
        expect(stats.w).toBeGreaterThan(0);
        expect(stats.h).toBeGreaterThan(0);
        expect(stats.samples.length).toBe(3);
        for (const frameSample of stats.samples) {
          expect(frameSample.avgR).toBeGreaterThan(140);
          expect(frameSample.avgB).toBeGreaterThan(120);
          expect(frameSample.avgG).toBeLessThan(100);
          expect(frameSample.cornerMagenta).toBe(true);
        }
      }).toPass({ timeout: 30_000 });

      // 5. Switch effect mid-call via Camera Split Menu -> Strong Blur WITHOUT disconnecting!
      await hostPage.getByTestId("call-camera-menu-btn").click();
      await expect(hostPage.getByTestId("call-camera-menu")).toBeVisible();
      await hostPage.getByTestId("call-menu-effects-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toBeVisible();

      await hostPage.getByTestId("effect-card-blur-strong").click();
      await hostPage.getByTestId("effects-apply-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toHaveCount(0);
      await expect(hostPage.getByTestId("effects-fail-closed-banner")).toHaveCount(0);

      // Meeting remains live without reconnecting -> exchange chat cleanly!
      await expect(hostPage.getByTestId("call-screen")).toBeVisible();
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2");
      await hostPage.getByTestId("chat-input").fill("Real MediaPipe AI switched mid-call offline!");
      await hostPage.getByTestId("chat-send-btn").click();
      await expect(guestPage.getByTestId("chat-messages")).toContainText(
        "Real MediaPipe AI switched mid-call offline!",
        { timeout: 15_000 }
      );

      // 6. Strict zero-CDN / zero-external-API verification!
      expect(externalRequests).toEqual([]);
    } catch (testErr) {
      try {
        const summaryBtn = hostPage.getByTestId("effects-diagnostics-summary");
        if (await summaryBtn.count()) {
          const panelOpen = await hostPage
            .getByTestId("effects-diagnostics-panel")
            .evaluate((el) => (el as HTMLDetailsElement).open)
            .catch(() => false);
          if (!panelOpen) {
            await summaryBtn.click().catch(() => {});
            await hostPage.waitForTimeout(100);
          }
        }
        const diagState = await hostPage.evaluate(() => {
          const rawDiag = document.querySelector('[data-testid="effects-diagnostics-pre"]')?.textContent ?? null;
          let parsedDiag: Record<string, any> | null = null;
          if (rawDiag) {
            try { parsedDiag = JSON.parse(rawDiag); } catch { parsedDiag = null; }
          }
          return {
            modalCount: document.querySelectorAll('[data-testid="video-effects-modal"]').length,
            localError: document.querySelector('[data-testid="effects-local-error-banner"]')?.textContent ?? null,
            failClosedBanner: document.querySelector('[data-testid="effects-fail-closed-banner"]')?.textContent ?? null,
            previewStatus: document.querySelector('[data-testid="effects-preview-status"]')?.getAttribute("data-preview-status") ?? null,
            applyBtnDisabled: (document.querySelector('[data-testid="effects-apply-btn"]') as HTMLButtonElement | null)?.disabled ?? null,
            playbackError: document.querySelector('[data-testid="effects-playback-error"]')?.textContent ?? null,
            applyOutcome: parsedDiag?.applyOutcome ?? null,
            previewSubject: parsedDiag?.preview
              ? {
                  status: parsedDiag.preview.subjectStatus,
                  observed: parsedDiag.preview.observedSubjectCount,
                  retained: parsedDiag.preview.retainedSubjectCount,
                  resel: parsedDiag.preview.reselectionRequired,
                  lastReason: parsedDiag.preview.lastTransitionReason,
                  firstLost: parsedDiag.preview.firstLostLockEvent,
                }
              : null,
            productionSubject: parsedDiag?.production
              ? {
                  status: parsedDiag.production.subjectStatus,
                  observed: parsedDiag.production.observedSubjectCount,
                  retained: parsedDiag.production.retainedSubjectCount,
                  resel: parsedDiag.production.reselectionRequired,
                  lastReason: parsedDiag.production.lastTransitionReason,
                  firstLost: parsedDiag.production.firstLostLockEvent,
                }
              : null,
          };
        });
        console.error("[E2E Test #9 Diagnostics]", JSON.stringify(diagState));
      } catch {
        // ignore diagnostic read error
      }
      throw testErr;
    } finally {
      await ctx1.close();
      await ctx2.close();
    }
  });
  test("v0.10.21 Fail-Closed Privacy E2E: injected MediaPipe model load failure pauses raw camera video with dark privacy frame on remote peer while chat stays live", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const ctx1 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctx2 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctx1.newPage();
    const guestPage = await ctx2.newPage();

    // v0.10.21: Allow preview model fetches (with Cache-Control: no-store so production fetches fresh)
    // until right before clicking Apply, then deterministically abort production engine's model fetch!
    let blockTfliteNow = false;
    await hostPage.route("**/models/mediapipe/*.tflite", async (route) => {
      if (!blockTfliteNow) {
        const resp = await route.fetch();
        await route.fulfill({
          response: resp,
          headers: { ...resp.headers(), "cache-control": "no-store" },
        });
        return;
      }
      await route.abort("failed");
    });

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("display-name-input").fill("PrivacyHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();
      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("PrivacyGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 25_000 });
      await expect(hostPage.getByTestId("cadence-chip")).toHaveAttribute("data-cadence", "idle_heartbeat", { timeout: 25_000 });

      await hostPage.getByTestId("call-camera-menu-btn").click();
      await hostPage.getByTestId("call-menu-effects-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toBeVisible();
      await hostPage.getByTestId("effect-card-blur-standard").click();
      await expect(hostPage.getByTestId("effects-preview-status")).toHaveAttribute("data-preview-status", "applied", { timeout: 25_000 });
      await expect(hostPage.getByTestId("effects-apply-btn")).toBeEnabled({ timeout: 5_000 });
      blockTfliteNow = true;
      await hostPage.getByTestId("effects-apply-btn").click();

      await expect(hostPage.getByTestId("effects-fail-closed-banner")).toBeVisible({ timeout: 20_000 });
      // T06 (v0.10.21): Failed production Apply MUST keep modal open (never silently close as success!)
      await expect(hostPage.getByTestId("video-effects-modal")).toBeVisible();

      await expect(async () => {
        const frameInfo = await guestPage.evaluate(() => {
          const vid = document.querySelector('[data-testid="remote-video-tile"] video') as HTMLVideoElement | null;
          if (!vid || vid.readyState < 2 || vid.videoWidth === 0 || vid.videoHeight === 0) {
            return { pausedOrSafe: true, avgLuma: 0, maxGreenExcess: 0 };
          }
          const c = document.createElement("canvas");
          c.width = 64;
          c.height = 36;
          const ctx = c.getContext("2d", { willReadFrequently: true })!;
          ctx.drawImage(vid, 0, 0, 64, 36);
          const data = ctx.getImageData(0, 0, 64, 36).data;
          let sumLuma = 0;
          let maxGreenExcess = 0;
          const n = 64 * 36;
          for (let i = 0; i < n; i += 1) {
            const r = data[i * 4];
            const g = data[i * 4 + 1];
            const b = data[i * 4 + 2];
            sumLuma += 0.299 * r + 0.587 * g + 0.114 * b;
            const ge = g - Math.max(r, b);
            if (ge > maxGreenExcess) maxGreenExcess = ge;
          }
          const avgLuma = sumLuma / n;
          return { pausedOrSafe: avgLuma < 75 && maxGreenExcess < 40, avgLuma, maxGreenExcess };
        });
        expect(frameInfo.pausedOrSafe).toBe(true);
      }).toPass({ timeout: 20_000 });

      // Close modal (accepting unsaved changes confirm) to verify chat works on call screen while fail-closed privacy stays active!
      hostPage.once("dialog", (dlg) => void dlg.accept());
      await hostPage.getByTestId("effects-close-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toHaveCount(0);
      await expect(hostPage.getByTestId("effects-fail-closed-banner")).toBeVisible();
      await hostPage.getByTestId("chat-input").fill("Fail-closed privacy active; chat works!");
      await hostPage.getByTestId("chat-send-btn").click();
      await expect(guestPage.getByTestId("chat-messages")).toContainText("Fail-closed privacy active; chat works!", { timeout: 15_000 });
    } finally {
      await ctx1.close();
      await ctx2.close();
    }
  });
  test("v0.10.21 Real MediaRecorder + Camera OFF/ON Frame Recovery E2E: verifies remote pixels change to dark Camera-Off frame and genuinely resume processed background on camera ON while recording valid WebM", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const ctx1 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctx2 = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctx1.newPage();
    const guestPage = await ctx2.newPage();

    const sampleRemoteVideoStats = async () =>
      guestPage
        .locator('[data-testid="remote-video-tile"] video')
        .first()
        .evaluate((vid: HTMLVideoElement) => {
          if (vid.readyState < 2 || vid.videoWidth === 0 || vid.videoHeight === 0) {
            return { w: 0, h: 0, avgR: 0, avgG: 0, avgB: 0, avgLuma: 0 };
          }
          const c = document.createElement("canvas");
          c.width = 64;
          c.height = 36;
          const ctx = c.getContext("2d", { willReadFrequently: true })!;
          ctx.drawImage(vid, 0, 0, 64, 36);
          const data = ctx.getImageData(0, 0, 64, 36).data;
          let r = 0, g = 0, b = 0, luma = 0;
          const n = 64 * 36;
          for (let i = 0; i < n; i += 1) {
            const pr = data[i * 4];
            const pg = data[i * 4 + 1];
            const pb = data[i * 4 + 2];
            r += pr;
            g += pg;
            b += pb;
            luma += 0.299 * pr + 0.587 * pg + 0.114 * pb;
          }
          return {
            w: vid.videoWidth,
            h: vid.videoHeight,
            avgR: r / n,
            avgG: g / n,
            avgB: b / n,
            avgLuma: luma / n,
          };
        });

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });

      // 1. Configure Virtual Background (Vivid Magenta #ee18cc) + Solid-Backdrop Chroma Key in Lobby
      await hostPage.getByTestId("lobby-effects-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toBeVisible();
      const magentaPngBase64 = await hostPage.evaluate(() => {
        const c = document.createElement("canvas");
        c.width = 64;
        c.height = 64;
        const ctx = c.getContext("2d")!;
        ctx.fillStyle = "#ee18cc";
        ctx.fillRect(0, 0, 64, 64);
        return c.toDataURL("image/png").split(",")[1];
      });
      await hostPage.getByTestId("effects-bg-file-input").setInputFiles({
        name: "rec-magenta.png",
        mimeType: "image/png",
        buffer: Buffer.from(magentaPngBase64, "base64"),
      });
      await expect(hostPage.locator('[data-testid^="effect-card-custom-"]')).toHaveCount(1, {
        timeout: 10_000,
      });
      await hostPage.getByTestId("effects-solid-backdrop-toggle").check();
      await expect(hostPage.getByTestId("effects-chroma-controls")).toBeVisible();
      await hostPage.getByTestId("effects-recognize-others-checkbox").check();
      await hostPage.getByTestId("effects-apply-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toHaveCount(0);

      await hostPage.getByTestId("display-name-input").fill("RecEffectsHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("RecEffectsGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 25_000 });

      // Wait until Guest actually receives processed magenta frames before recording
      await expect(async () => {
        const s = await sampleRemoteVideoStats();
        expect(s.w).toBeGreaterThan(0);
        expect(s.avgR).toBeGreaterThan(110);
        expect(s.avgB).toBeGreaterThan(95);
      }).toPass({ timeout: 25_000 });

      // 2. Start real MediaRecorder recording of processed camera stream
      await hostPage.getByTestId("record-btn").click();
      await expect(hostPage.locator(".status-chip.rec")).toBeVisible({ timeout: 10_000 });
      await hostPage.waitForTimeout(800);

      // 3. Verify disabling to "None" is blocked while recording, then switch to Blue Gradient & back to Magenta
      await hostPage.getByTestId("call-camera-menu-btn").click();
      await hostPage.getByTestId("call-menu-effects-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toBeVisible();
      await expect(hostPage.getByTestId("effects-recording-lock-banner")).toBeVisible();

      await hostPage.getByTestId("effect-card-none").click();
      await expect(hostPage.getByTestId("effects-apply-btn")).toBeDisabled();

      await hostPage.getByTestId("effect-card-builtin_grad_blue").click();
      await expect(hostPage.getByTestId("effects-apply-btn")).toBeEnabled({ timeout: 20_000 });
      await hostPage.getByTestId("effects-apply-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toHaveCount(0);
      await hostPage.waitForTimeout(700);

      // Switch back to our vivid magenta custom background to test Camera OFF -> ON recovery!
      await hostPage.getByTestId("call-camera-menu-btn").click();
      await hostPage.getByTestId("call-menu-effects-btn").click();
      await hostPage.locator('[data-testid^="effect-card-custom-"] button.effect-card-hit').first().click();
      await hostPage.getByTestId("effects-apply-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toHaveCount(0);

      await expect(async () => {
        const s = await sampleRemoteVideoStats();
        expect(s.avgR).toBeGreaterThan(110);
        expect(s.avgB).toBeGreaterThan(95);
      }).toPass({ timeout: 15_000 });

      // 4. P2-01 & P2-03 (v0.10.21): Toggle camera OFF during active recording -> Guest MUST receive dark "Camera Off" frame!
      await hostPage.getByTestId("call-video-toggle-btn").click();
      await expect(hostPage.locator(".status-chip.rec")).toBeVisible();
      await expect(async () => {
        const s = await sampleRemoteVideoStats();
        expect(s.avgLuma).toBeLessThan(75);
        expect(s.avgR).toBeLessThan(75);
      }).toPass({ timeout: 15_000 });

      // 4b. P2-03 (v0.10.21): WHILE camera is OFF during recording, switch background from Magenta -> Blue Gradient!
      await hostPage.getByTestId("call-camera-menu-btn").click();
      await hostPage.getByTestId("call-menu-effects-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toBeVisible();
      await hostPage.getByTestId("effect-card-builtin_grad_blue").click();
      await hostPage.getByTestId("effects-apply-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toHaveCount(0);
      await expect(hostPage.locator(".status-chip.rec")).toBeVisible();

      // 5. P2-03 (v0.10.21): Toggle camera BACK ON -> render loop MUST resume on the SAME recording track
      //    with the NEW Blue Gradient background (dominant Blue channel over Red)!
      await hostPage.getByTestId("call-video-toggle-btn").click();
      await expect(hostPage.locator(".status-chip.rec")).toBeVisible();
      await expect(async () => {
        const s = await sampleRemoteVideoStats();
        expect(s.avgB).toBeGreaterThan(100);
        expect(s.avgB).toBeGreaterThan(s.avgR + 20);
      }).toPass({ timeout: 20_000 });

      await expect(hostPage.getByTestId("error-banner")).toHaveCount(0);

      // 6. Stop recording -> verify retained WebM downloads & decodes cleanly
      const [download] = await Promise.all([
        hostPage.waitForEvent("download", { timeout: 20_000 }),
        hostPage.getByTestId("record-btn").click(),
      ]);
      await expect(hostPage.getByTestId("retained-recordings-banner")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("recording-redownload-btn")).toBeVisible();

      const downloadPath = await download.path();
      expect(downloadPath).toBeTruthy();
      const webmBytes = await hostPage.evaluate(async (b64: string) => {
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
        const blob = new Blob([arr], { type: "video/webm" });
        const url = URL.createObjectURL(blob);
        try {
          const v = document.createElement("video");
          v.muted = true;
          v.playsInline = true;
          v.src = url;
          await new Promise<void>((resolve, reject) => {
            v.onloadeddata = () => resolve();
            v.onerror = () => reject(new Error("WebM decode failed"));
            setTimeout(() => resolve(), 5_000);
          });
          return { bytes: blob.size, videoWidth: v.videoWidth, videoHeight: v.videoHeight };
        } finally {
          URL.revokeObjectURL(url);
        }
      }, (await import("node:fs")).readFileSync(downloadPath!).toString("base64"));

      expect(webmBytes.bytes).toBeGreaterThan(1024);
      expect(webmBytes.videoWidth).toBeGreaterThan(0);
      expect(webmBytes.videoHeight).toBeGreaterThan(0);
    } finally {
      await ctx1.close();
      await ctx2.close();
    }
  });
  test("v0.10.21 Meeting Control E2E (1/2): 3-browser Waiting Room isolation, Co-host admission, Mute All, Ask Unmute, Chat restriction, Move to Waiting Room, Host Transfer & End Meeting for All", async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const ctxHost = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctxA = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctxB = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctxHost.newPage();
    const pageA = await ctxA.newPage();
    const pageB = await ctxB.newPage();

    hostPage.on("dialog", (d) => void d.accept());
    pageA.on("dialog", (d) => void d.accept());

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("display-name-input").fill("HostOwner");
      await hostPage.getByTestId("lobby-meeting-options-toggle").click();
      await hostPage.getByTestId("create-waiting-room-checkbox").check();
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await pageA.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await pageA.getByTestId("display-name-input").fill("GuestA");
      await pageA.getByTestId("join-room-btn").click();
      await expect(pageA.getByTestId("waiting-room-screen")).toBeVisible({ timeout: 15_000 });
      await expect(pageA.getByTestId("call-screen")).toHaveCount(0);
      await expect(pageA.getByTestId("remote-video-tile")).toHaveCount(0);

      await pageB.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await pageB.getByTestId("display-name-input").fill("GuestB");
      await pageB.getByTestId("join-room-btn").click();
      await expect(pageB.getByTestId("waiting-room-screen")).toBeVisible({ timeout: 15_000 });

      await hostPage.getByTestId("participants-btn").click();
      await expect(hostPage.getByTestId("waiting-row-GuestA")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("waiting-row-GuestB")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("admit-waiting-GuestA").click();

      await expect(pageA.getByTestId("call-screen")).toBeVisible({ timeout: 20_000 });
      await expect(hostPage.getByTestId("participant-row-GuestA")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("peer-menu-btn-GuestA").click();
      await hostPage.getByTestId("peer-make-cohost-GuestA").click();
      await expect(hostPage.getByTestId("participant-role-GuestA")).toContainText(/Co-host|共同ホスト/, { timeout: 15_000 });

      await pageA.getByTestId("participants-btn").click();
      await expect(pageA.getByTestId("waiting-row-GuestB")).toBeVisible({ timeout: 15_000 });
      await pageA.getByTestId("admit-waiting-GuestB").click();
      await expect(pageB.getByTestId("call-screen")).toBeVisible({ timeout: 20_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("3", { timeout: 20_000 });

      await hostPage.getByTestId("security-btn").click();
      await expect(hostPage.getByTestId("security-modal")).toBeVisible();
      await hostPage.getByTestId("security-chat-select").selectOption("host_only");
      await hostPage.getByTestId("security-modal").getByRole("button", { name: /閉じる|Close/ }).first().click();
      await expect(pageB.getByTestId("chat-input")).toBeDisabled({ timeout: 15_000 });

      await hostPage.getByTestId("mute-all-open-btn").click();
      await hostPage.getByTestId("mute-all-allow-self-checkbox").uncheck();
      await hostPage.getByTestId("mute-all-confirm-btn").click();
      await expect(pageB.getByTestId("request-unmute-btn")).toBeVisible({ timeout: 15_000 });

      await hostPage.getByTestId("peer-menu-btn-GuestB").click();
      await hostPage.getByTestId("peer-ask-unmute-GuestB").click();
      await expect(pageB.getByTestId("host-unmute-prompt-banner")).toBeVisible({ timeout: 15_000 });
      await pageB.getByTestId("accept-host-unmute-btn").click();
      await expect(pageB.getByTestId("host-unmute-prompt-banner")).toHaveCount(0);

      await hostPage.getByTestId("peer-menu-btn-GuestB").click();
      await hostPage.getByTestId("peer-move-waiting-GuestB").click();
      await expect(pageB.getByTestId("waiting-room-screen")).toBeVisible({ timeout: 20_000 });
      await expect(hostPage.getByTestId("waiting-row-GuestB")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("admit-waiting-GuestB").click();
      await expect(pageB.getByTestId("call-screen")).toBeVisible({ timeout: 20_000 });

      await hostPage.getByTestId("peer-menu-btn-GuestA").click();
      await hostPage.getByTestId("peer-make-host-GuestA").click();
      await expect(hostPage.getByTestId("participant-role-GuestA")).toContainText(/Host|ホスト/, { timeout: 15_000 });

      await pageA.getByTestId("leave-btn").click();
      await expect(pageA.getByTestId("host-leave-modal")).toBeVisible({ timeout: 10_000 });
      await pageA.getByTestId("end-meeting-for-all-btn").click();

      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 20_000 });
      await expect(pageB.getByTestId("lobby-screen")).toBeVisible({ timeout: 20_000 });
      await expect(pageB.getByTestId("termination-banner")).toBeVisible({ timeout: 10_000 });
    } finally {
      await ctxHost.close();
      await ctxA.close();
      await ctxB.close();
    }
  });

  test("v0.10.21 Meeting Control E2E (2/2): Host camera restriction halts Guest video (no raw leak) and lifting restriction never auto-enables camera", async ({
    browser,
  }) => {
    test.setTimeout(120_000);
    const ctxHost = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctxGuest = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctxHost.newPage();
    const guestPage = await ctxGuest.newPage();

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("display-name-input").fill("CamHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();
      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("CamGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 20_000 });

      await expect(guestPage.getByTestId("call-video-toggle-btn")).not.toHaveClass(/is-muted/, { timeout: 15_000 });

      // Verify Host ACTUALLY receives live, non-black video frames from Guest BEFORE restriction!
      const inspectRemoteVideo = async () =>
        hostPage.evaluate(() => {
          const tile = document.querySelector('[data-testid="remote-video-tile"]');
          const video = tile?.querySelector("video") as HTMLVideoElement | null;
          if (!video) return { hasVideoEl: false, trackEnabled: false, width: 0, nonDarkPixels: 0 };
          const stream = video.srcObject as MediaStream | null;
          const vt = stream?.getVideoTracks()[0];
          let nonDark = 0;
          if (video.videoWidth > 0 && video.videoHeight > 0 && !video.classList.contains("is-hidden")) {
            const c = document.createElement("canvas");
            c.width = 32;
            c.height = 18;
            const ctx = c.getContext("2d");
            if (ctx) {
              ctx.drawImage(video, 0, 0, 32, 18);
              const d = ctx.getImageData(0, 0, 32, 18).data;
              for (let i = 0; i < d.length; i += 4) {
                if (d[i] + d[i + 1] + d[i + 2] > 30) nonDark += 1;
              }
            }
          }
          return {
            hasVideoEl: true,
            trackEnabled: Boolean(vt?.enabled),
            width: video.videoWidth,
            nonDarkPixels: nonDark,
          };
        });

      await expect
        .poll(async () => (await inspectRemoteVideo()).nonDarkPixels, { timeout: 20_000 })
        .toBeGreaterThan(20);

      // Host restricts camera -> BOTH Guest button AND Host's actual received remote video track MUST halt!
      await hostPage.getByTestId("security-btn").click();
      await hostPage.getByTestId("security-camera-select").selectOption("host_only");
      await hostPage.getByTestId("security-modal").getByRole("button", { name: /閉じる|Close/ }).first().click();

      await expect(guestPage.getByTestId("call-video-toggle-btn")).toHaveClass(/is-muted/, { timeout: 15_000 });
      await expect
        .poll(async () => (await inspectRemoteVideo()).trackEnabled, { timeout: 15_000 })
        .toBe(false);

      await guestPage.getByTestId("call-video-toggle-btn").click();
      await expect(guestPage.getByTestId("call-video-toggle-btn")).toHaveClass(/is-muted/);

      // Host lifts camera restriction -> Guest camera stays OFF until explicit Guest click!
      await hostPage.getByTestId("security-btn").click();
      await hostPage.getByTestId("security-camera-select").selectOption("all");
      await hostPage.getByTestId("security-modal").getByRole("button", { name: /閉じる|Close/ }).first().click();
      await guestPage.waitForTimeout(1000);
      await expect(guestPage.getByTestId("call-video-toggle-btn")).toHaveClass(/is-muted/);

      // Guest explicitly enables camera -> real remote video frames resume on Host!
      await guestPage.getByTestId("call-video-toggle-btn").click();
      await expect(guestPage.getByTestId("call-video-toggle-btn")).not.toHaveClass(/is-muted/, { timeout: 10_000 });
      await expect
        .poll(async () => (await inspectRemoteVideo()).nonDarkPixels, { timeout: 20_000 })
        .toBeGreaterThan(20);
    } finally {
      await ctxHost.close();
      await ctxGuest.close();
    }
  });
  test("v0.10.21 Real coturn Forced-TURN + Meeting Control E2E: Waiting Room admission, P2-02 Mute All self-unmute persistence & Host Transfer over forced TURN relay", async ({
    browser,
    request,
  }) => {
    test.setTimeout(150_000);
    const coturnEnabled = process.env.MEETDX_E2E_COTURN_ENABLED === "1";
    const coturnSecret =
      process.env.MEETDX_E2E_COTURN_SECRET ?? "meetdx-ci-coturn-secret-key-2026-test";
    const setupToken =
      process.env.MEETDX_E2E_SETUP_TOKEN ?? "meetdx-ci-e2e-setup-token-2026";
    const adminPass = "E2eCoturnAdmin2026!";

    test.skip(!coturnEnabled, "Local coturn not enabled in this environment");

    const closedRelayBody = {
      mode: "closed",
      stun_urls: [],
      turn_enabled: true,
      turn_urls: [
        "turn:127.0.0.1:3478?transport=udp",
        "turn:127.0.0.1:3478?transport=tcp",
      ],
      turn_shared_secret: coturnSecret,
      turn_ttl_sec: 600,
      force_turn_relay: true,
    };
    let saveRes = await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
      headers: { "X-MeetDX-Admin-Secret": adminPass },
      data: closedRelayBody,
    });
    if (saveRes.status() === 401 || saveRes.status() === 403) {
      saveRes = await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
        headers: { "X-MeetDX-Setup-Token": setupToken },
        data: { ...closedRelayBody, new_admin_secret: adminPass },
      });
    }
    expect(saveRes.ok()).toBe(true);

    const ctxHost = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctxGuest = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctxHost.newPage();
    const guestPage = await ctxGuest.newPage();
    hostPage.on("dialog", (d) => void d.accept());

    try {
      // 1. Host creates Waiting-Room room under Closed Forced-TURN mode
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("network-route-card")).toHaveAttribute("data-network-mode", "closed", { timeout: 10_000 });
      await hostPage.getByTestId("display-name-input").fill("TurnHost");
      await hostPage.getByTestId("lobby-meeting-options-toggle").click();
      await hostPage.getByTestId("create-waiting-room-checkbox").check();
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("network-mode-chip")).toHaveAttribute("data-ice-policy", "relay");

      // 2. Guest waits in Waiting Room -> Host admits -> connects via forced TURN relay
      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("TurnGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("waiting-room-screen")).toBeVisible({ timeout: 15_000 });

      await hostPage.getByTestId("participants-btn").click();
      await expect(hostPage.getByTestId("waiting-row-TurnGuest")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("admit-waiting-TurnGuest").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 25_000 });
      await expect(guestPage.getByTestId("network-mode-chip")).toHaveAttribute("data-ice-policy", "relay");
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 25_000 });
      // Verify actual turn-relay telemetry route & DataChannel chat over Forced-TURN!
      await expect(hostPage.getByTestId("remote-video-tile").first()).toContainText("turn-relay", { timeout: 25_000 });
      await guestPage.getByTestId("chat-input").fill("Forced TURN hello");
      await guestPage.getByTestId("chat-send-btn").click();
      await hostPage.getByTestId("sidebar-tab-chat").click();
      await expect(hostPage.getByTestId("chat-messages")).toContainText("Forced TURN hello", { timeout: 15_000 });

      // 3. P2-02 verification: Host runs Mute All with allow_self_unmute=true -> Guest mutes, then self-unmutes & STAYS unmuted!
      await hostPage.getByTestId("sidebar-tab-participants").click();
      await hostPage.getByTestId("mute-all-open-btn").click();
      await hostPage.getByTestId("mute-all-allow-self-checkbox").check();
      await hostPage.getByTestId("mute-all-confirm-btn").click();

      const guestMicBtn = guestPage.locator("footer.control-bar button.ctrl-btn").first();
      await expect(guestMicBtn).toHaveClass(/is-muted/, { timeout: 15_000 });
      await guestMicBtn.click();
      await expect(guestMicBtn).not.toHaveClass(/is-muted/, { timeout: 10_000 });
      // Wait across multiple poll/heartbeat cycles to prove Guest is NEVER re-muted!
      await guestPage.waitForTimeout(2500);
      await expect(guestMicBtn).not.toHaveClass(/is-muted/);

      // 4. Host transfers Host role over Forced-TURN -> Guest becomes Host cleanly
      await hostPage.getByTestId("peer-menu-btn-TurnGuest").click();
      await hostPage.getByTestId("peer-make-host-TurnGuest").click();
      await expect(guestPage.getByTestId("security-btn")).toBeVisible({ timeout: 15_000 });
    } finally {
      await ctxHost.close();
      await ctxGuest.close();
      // Restore standard mode for any subsequent tests
      await request.post("http://127.0.0.1:4173/api/index.php?action=save_network_config", {
        headers: { "X-MeetDX-Admin-Secret": adminPass },
        data: { reset_to_config: true },
      }).catch(() => {});
    }
  });
  test("v0.10.21 P2-04 & P2-05 E2E: Waiting Room recovers automatically from dropped redeem_admission HTTP response (zero duplicate peers), New Host copies recovery code & reclaims Host after page reload, and demoted former Host rejoins as participant", async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const ctxHost = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctxGuest = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctxHost.newPage();
    const guestPage = await ctxGuest.newPage();
    hostPage.on("dialog", (d) => void d.accept());

    let droppedFirstRedeem = false;
    await guestPage.route("**/api/index.php?action=redeem_admission*", async (route) => {
      if (!droppedFirstRedeem) {
        droppedFirstRedeem = true;
        // Forward to REAL PHP server so server burns approval -> status='redeemed' & creates peer,
        // then simulate lost HTTP response by aborting back to browser!
        await route.fetch();
        await route.abort("failed");
        return;
      }
      await route.continue();
    });

    try {
      // 1. Host creates room with Waiting Room enabled & joins
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("display-name-input").fill("OrigHost");
      await hostPage.getByTestId("lobby-meeting-options-toggle").click();
      await hostPage.getByTestId("create-waiting-room-checkbox").check();
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      // 2. Guest enters Waiting Room; Host admits; 1st redeem_admission HTTP response is DROPPED ->
      //    Guest's Waiting Room UI MUST automatically recover via `redeemed` + same idempotencyKey!
      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("RecoverGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("waiting-room-screen")).toBeVisible({ timeout: 15_000 });

      await hostPage.getByTestId("participants-btn").click();
      await expect(hostPage.getByTestId("waiting-row-RecoverGuest")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("admit-waiting-RecoverGuest").click();

      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 25_000 });
      expect(droppedFirstRedeem).toBe(true);
      // Verify EXACTLY 2 participants (zero duplicate peer created on retry!)
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 15_000 });

      // 3. Host transfers Host role to RecoverGuest -> RecoverGuest opens Security Modal & reads private Host Recovery Code!
      await hostPage.getByTestId("peer-menu-btn-RecoverGuest").click();
      await hostPage.getByTestId("peer-make-host-RecoverGuest").click();
      await expect(guestPage.getByTestId("security-btn")).toBeVisible({ timeout: 15_000 });

      await guestPage.getByTestId("security-btn").click();
      await expect(guestPage.getByTestId("host-recovery-section")).toBeVisible({ timeout: 10_000 });
      const recoveryCode = await guestPage.getByTestId("host-recovery-value").inputValue();
      expect(recoveryCode.startsWith("hrt_")).toBe(true);
      await guestPage.getByTestId("security-modal").getByRole("button", { name: /閉じる|Close/ }).first().click();

      // 4. NewHost disables waiting room (async controlled checkbox: click + await state) so demoted OrigHost rejoins cleanly as participant
      await guestPage.getByTestId("security-btn").click();
      await guestPage.getByTestId("security-waiting-room-toggle").click();
      await expect(guestPage.getByTestId("security-waiting-room-toggle")).not.toBeChecked({ timeout: 10_000 });
      await guestPage.getByTestId("security-modal").getByRole("button", { name: /閉じる|Close/ }).first().click();

      await hostPage.getByTestId("leave-btn").click();
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      // OrigHost's revoked hostSecret was wiped on demotion -> rejoining succeeds as participant!
      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 15_000 });

      // 5. NewHost (RecoverGuest) simulates app restart (full page reload triggers leaveOnUnload) & reclaims Host via recoveryCode!
      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await expect(guestPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      // Ensure server has processed leaveOnUnload (OrigHost is now alone as regular participant, no active host)
      await expect(hostPage.getByTestId("participants-chip")).toContainText("1", { timeout: 15_000 });

      await guestPage.getByTestId("display-name-input").fill("RecoverGuestBack");
      await guestPage.getByTestId("lobby-meeting-options-toggle").click();
      await guestPage.getByTestId("host-secret-input").fill(recoveryCode);
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 20_000 });
      await expect(guestPage.getByTestId("security-btn")).toBeVisible({ timeout: 15_000 });
    } finally {
      await ctxHost.close();
      await ctxGuest.close();
    }
  });
  test("v0.10.21 Collaboration E2E (1/2): Whiteboard sync across 2 browsers, per-user Undo/Redo, Clear All, Pin & Presenter mode, and Full Meeting Composite Recording with active-recorders banner", async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const ctxHost = await browser.newContext({ permissions: ["camera", "microphone"], acceptDownloads: true });
    const ctxGuest = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctxHost.newPage();
    const guestPage = await ctxGuest.newPage();
    hostPage.on("dialog", (d) => void d.accept());

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("display-name-input").fill("CollabHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("CollabGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 20_000 });
      await expect(hostPage.getByTestId("cadence-chip")).toHaveAttribute("data-cadence", "idle_heartbeat", { timeout: 20_000 });

      // 1. Both open Whiteboard; Host draws a line with mouse drag -> synced to Guest!
      await hostPage.getByTestId("whiteboard-btn").click();
      await guestPage.getByTestId("whiteboard-btn").click();
      await expect(hostPage.getByTestId("whiteboard-panel")).toBeVisible();
      await expect(guestPage.getByTestId("whiteboard-panel")).toBeVisible();

      const canvas = hostPage.getByTestId("whiteboard-canvas");
      const box = await canvas.boundingBox();
      expect(box).not.toBeNull();
      await hostPage.mouse.move(box!.x + 40, box!.y + 40);
      await hostPage.mouse.down();
      await hostPage.mouse.move(box!.x + 140, box!.y + 110);
      await hostPage.mouse.up();

      await expect(hostPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "1", { timeout: 10_000 });
      await expect(guestPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "1", { timeout: 15_000 });

      // 2. Per-user Undo & Redo syncs to Guest
      await hostPage.getByTestId("collab-undo-btn").click();
      await expect(guestPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "0", { timeout: 10_000 });
      await hostPage.getByTestId("collab-redo-btn").click();
      await expect(guestPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "1", { timeout: 10_000 });

      // 3. Multi-page sync (P2-08) & Clear All
      await hostPage.getByTestId("whiteboard-add-page-btn").click();
      await expect(guestPage.getByTestId("whiteboard-pages-bar").locator("button")).toHaveCount(4, { timeout: 10_000 }); // 2 page btns + add + follow
      await hostPage.getByTestId("collab-clear-btn").click();
      await expect(guestPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "0", { timeout: 10_000 });

      // 4. Local Pin & Presenter Mode toggles
      await hostPage.getByTestId("presenter-mode-btn").click();
      await expect(hostPage.locator("main.stage-grid")).toHaveAttribute("data-layout-mode", "presenter");
      await hostPage.getByTestId("pin-btn-CollabGuest").click();
      await expect(hostPage.getByTestId("remote-video-tile").first()).toHaveAttribute("data-pinned", "true");

      // 5. Full Meeting Composite Recording via Recording Options modal -> Guest sees active-recorders-banner -> non-empty WebM download!
      await hostPage.getByTestId("record-options-btn").click();
      await expect(hostPage.getByTestId("recording-settings-modal")).toBeVisible();
      await hostPage.getByTestId("rec-mode-select").selectOption("composite");
      await hostPage.getByTestId("rec-quality-select").selectOption("low");
      await hostPage.getByTestId("rec-confirm-start-btn").click();

      await expect(hostPage.getByTestId("record-btn")).toHaveClass(/is-recording/, { timeout: 15_000 });
      await expect(guestPage.getByTestId("active-recorders-banner")).toContainText("CollabHost", { timeout: 15_000 });

      await hostPage.waitForTimeout(1500);
      const downloadPromise = hostPage.waitForEvent("download", { timeout: 20_000 });
      await hostPage.getByTestId("record-btn").click();
      const dl = await downloadPromise;
      expect(dl.suggestedFilename()).toMatch(/\.(webm|mp4)$/);
      const dlPath = await dl.path();
      expect(dlPath).toBeTruthy();
      const fsMod = await import("node:fs");
      const recBytes = fsMod.readFileSync(dlPath!);
      expect(recBytes.byteLength).toBeGreaterThan(2048);

      // Decode downloaded composite recording inside browser <video> to verify valid video dimensions!
      const recB64 = recBytes.toString("base64");
      const decoded = await hostPage.evaluate(async (b64: string) => {
        const bin = atob(b64);
        const arr = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i += 1) arr[i] = bin.charCodeAt(i);
        const blob = new Blob([arr], { type: "video/webm" });
        const url = URL.createObjectURL(blob);
        try {
          const v = document.createElement("video");
          v.muted = true;
          v.src = url;
          await new Promise<void>((resolve, reject) => {
            v.onloadeddata = () => resolve();
            v.onerror = () => reject(new Error("Composite WebM failed to decode"));
            setTimeout(() => reject(new Error("Composite WebM decode timeout")), 10_000);
          });
          return { width: v.videoWidth, height: v.videoHeight };
        } finally {
          URL.revokeObjectURL(url);
        }
      }, recB64);
      expect(decoded.width).toBeGreaterThan(0);
      expect(decoded.height).toBeGreaterThan(0);

      await expect(guestPage.getByTestId("active-recorders-banner")).toHaveCount(0, { timeout: 15_000 });
    } finally {
      await ctxHost.close();
      await ctxGuest.close();
    }
  });

  test("v0.10.21 P2-01 E2E (2/2): Host Recovery Code rejoin recovers automatically from dropped request_join HTTP response using stable idempotency key (zero duplicate hosts)", async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const ctxHost = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctxGuest = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctxHost.newPage();
    const guestPage = await ctxGuest.newPage();
    hostPage.on("dialog", (d) => void d.accept());

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("display-name-input").fill("RecOrigHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("RecNewHost");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 20_000 });

      // Transfer Host to RecNewHost -> RecNewHost copies recovery code
      await hostPage.getByTestId("participants-btn").click();
      await hostPage.getByTestId("peer-menu-btn-RecNewHost").click();
      await hostPage.getByTestId("peer-make-host-RecNewHost").click();
      await expect(guestPage.getByTestId("security-btn")).toBeVisible({ timeout: 15_000 });

      await guestPage.getByTestId("security-btn").click();
      await expect(guestPage.getByTestId("host-recovery-section")).toBeVisible({ timeout: 10_000 });
      const recoveryCode = await guestPage.getByTestId("host-recovery-value").inputValue();
      expect(recoveryCode.startsWith("hrt_")).toBe(true);
      await guestPage.getByTestId("security-modal").getByRole("button", { name: /閉じる|Close/ }).first().click();

      // OrigHost leaves & rejoins as regular participant (so no active cohost auto-promotes)
      await hostPage.getByTestId("leave-btn").click();
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 15_000 });

      // NewHost reloads page (app restart) & waits until OrigHost sees 1 participant
      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await expect(guestPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("1", { timeout: 15_000 });

      // Drop HTTP response of the FIRST recovery request_join AFTER PHP server executes & rotates token!
      let droppedRecovery = false;
      await guestPage.route("**/api/index.php?action=request_join*", async (route) => {
        if (!droppedRecovery) {
          droppedRecovery = true;
          await route.fetch();
          await route.abort("failed");
          return;
        }
        await route.continue();
      });

      await guestPage.getByTestId("display-name-input").fill("RecNewHost");
      await guestPage.getByTestId("lobby-meeting-options-toggle").click();
      await guestPage.getByTestId("host-secret-input").fill(recoveryCode);

      // 1st click fails due to dropped HTTP response (server already rotated token!)
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.locator(".banner.error")).toBeVisible({ timeout: 10_000 });
      expect(droppedRecovery).toBe(true);

      // 2nd click reuses the EXACT SAME stable recoveryIdempotencyKey -> reclaims Host seamlessly!
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 20_000 });
      await expect(guestPage.getByTestId("security-btn")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 15_000 });
    } finally {
      await ctxHost.close();
      await ctxGuest.close();
    }
  });
  test("v0.10.21 P1-02 E2E (3/3): Host recording revocation automatically stops Guest recording & saves file, and server 403 blocks restricted recording start", async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const ctxHost = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctxGuest = await browser.newContext({ permissions: ["camera", "microphone"], acceptDownloads: true });
    const hostPage = await ctxHost.newPage();
    const guestPage = await ctxGuest.newPage();

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("display-name-input").fill("RecPolicyHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();
      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("RecPolicyGuest");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 20_000 });

      // 1. Guest starts recording while allowed -> Host sees active-recorders-banner
      await guestPage.getByTestId("record-btn").click();
      await expect(guestPage.getByTestId("record-btn")).toHaveClass(/is-recording/, { timeout: 15_000 });
      await expect(hostPage.getByTestId("active-recorders-banner")).toContainText("RecPolicyGuest", { timeout: 15_000 });

      // 2. Host revokes recording permission mid-recording (`host_only`) ->
      //    Guest's recording MUST auto-stop safely, download saved file, & clear banner!
      await guestPage.waitForTimeout(1000);
      const autoStopDownload = guestPage.waitForEvent("download", { timeout: 20_000 });
      await hostPage.getByTestId("security-btn").click();
      await hostPage.getByTestId("security-recording-select").selectOption("host_only");
      await hostPage.getByTestId("security-modal").getByRole("button", { name: /閉じる|Close/ }).first().click();

      const dl = await autoStopDownload;
      expect(dl.suggestedFilename()).toMatch(/\.(webm|mp4)$/);
      await expect(guestPage.getByTestId("record-btn")).not.toHaveClass(/is-recording/, { timeout: 15_000 });
      await expect(hostPage.getByTestId("active-recorders-banner")).toHaveCount(0, { timeout: 15_000 });

      // 3. Guest attempts to start recording again while restricted -> BLOCKED (never enters is-recording!)
      await guestPage.getByTestId("record-btn").click();
      await expect(guestPage.getByTestId("error-banner")).toBeVisible({ timeout: 10_000 });
      await expect(guestPage.getByTestId("record-btn")).not.toHaveClass(/is-recording/);
    } finally {
      await ctxHost.close();
      await ctxGuest.close();
    }
  });
  test("v0.10.21 P1-01 & P1-02 Real PHP Server E2E: Co-host server-authorized Clear All succeeds, revoked Co-host receives 403 & cannot mutate board, and foreign screen-share authorization is rejected with 403", async ({
    browser,
  }) => {
    test.setTimeout(150_000);
    const ctxHost = await browser.newContext({ permissions: ["camera", "microphone"] });
    const ctxGuest = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await ctxHost.newPage();
    const guestPage = await ctxGuest.newPage();
    hostPage.on("dialog", (d) => void d.accept());
    guestPage.on("dialog", (d) => void d.accept());

    let hostCreds: { peer_id: string; token: string } | null = null;
    let guestCreds: { peer_id: string; token: string } | null = null;
    let guestAuthSuccessCount = 0;

    hostPage.on("response", (res) => {
      if (res.url().includes("action=request_join") && res.status() === 200) {
        void res.json().then((body: { peer_id?: string; token?: string }) => {
          if (body.peer_id && body.token) hostCreds = { peer_id: body.peer_id, token: body.token };
        }).catch(() => {});
      }
    });
    guestPage.on("response", (res) => {
      if (res.url().includes("action=request_join") && res.status() === 200) {
        void res.json().then((body: { peer_id?: string; token?: string }) => {
          if (body.peer_id && body.token) guestCreds = { peer_id: body.peer_id, token: body.token };
        }).catch(() => {});
      }
      if (res.url().includes("action=room_control")) {
        const post = res.request().postData() ?? "";
        if (post.includes('"authorize_collab_op"') && res.status() === 200) {
          guestAuthSuccessCount += 1;
        }
      }
    });

    try {
      await hostPage.goto("http://127.0.0.1:4173/");
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("display-name-input").fill("AuthzHost");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();
      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await guestPage.goto(`http://127.0.0.1:4173/?room=${encodeURIComponent(roomId)}`);
      await guestPage.getByTestId("display-name-input").fill("AuthzCoHost");
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });
      await expect(hostPage.getByTestId("participants-chip")).toContainText("2", { timeout: 20_000 });
      await expect(hostPage.getByTestId("cadence-chip")).toHaveAttribute("data-cadence", "idle_heartbeat", { timeout: 20_000 });

      // 1. Host promotes Guest to Co-host via Participants Panel (exact testid `sidebar-tab-participants`!)
      await hostPage.getByTestId("sidebar-tab-participants").click();
      await expect(hostPage.getByTestId("participant-row-AuthzCoHost")).toBeVisible({ timeout: 15_000 });
      await hostPage.getByTestId("peer-menu-btn-AuthzCoHost").click();
      await hostPage.getByTestId("peer-make-cohost-AuthzCoHost").click();

      // 2. Both open Whiteboard -> Guest sees Clear All button once promoted!
      await hostPage.getByTestId("whiteboard-btn").click();
      await guestPage.getByTestId("whiteboard-btn").click();
      await expect(guestPage.getByTestId("collab-clear-btn")).toBeVisible({ timeout: 15_000 });

      // Host draws 1 shape -> synced to Guest
      const hostCanvas = hostPage.getByTestId("whiteboard-canvas");
      const hBox = await hostCanvas.boundingBox();
      expect(hBox).not.toBeNull();
      await hostPage.mouse.move(hBox!.x + 40, hBox!.y + 40);
      await hostPage.mouse.down();
      await hostPage.mouse.move(hBox!.x + 150, hBox!.y + 120);
      await hostPage.mouse.up();
      await expect(guestPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "1", { timeout: 10_000 });

      // 3. Co-host Guest clicks Clear All -> real PHP server authorizes (200) -> BOTH Host & Guest clear to 0!
      await guestPage.getByTestId("collab-clear-btn").click();
      await expect(guestPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "0", { timeout: 10_000 });
      await expect(hostPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "0", { timeout: 15_000 });
      expect(guestAuthSuccessCount).toBeGreaterThanOrEqual(1);

      // 4. Host draws again (1 shape), then revokes Co-host -> Clear All disappears AND real PHP rejects revoked Co-host with 403!
      await hostPage.mouse.move(hBox!.x + 50, hBox!.y + 50);
      await hostPage.mouse.down();
      await hostPage.mouse.move(hBox!.x + 180, hBox!.y + 140);
      await hostPage.mouse.up();
      await expect(guestPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "1", { timeout: 10_000 });

      await hostPage.getByTestId("peer-menu-btn-AuthzCoHost").click();
      await hostPage.getByTestId("peer-remove-cohost-AuthzCoHost").click();
      await expect(guestPage.getByTestId("collab-clear-btn")).toHaveCount(0, { timeout: 15_000 });
      await expect(hostPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "1");
      await expect(guestPage.getByTestId("whiteboard-panel")).toHaveAttribute("data-shape-count", "1");

      // 5. Directly verify real PHP server rejects:
      //    (a) Revoked Co-host attempting `authorize_collab_op` on whiteboard -> 403 COLLAB_OP_FORBIDDEN
      //    (b) Guest attempting `authorize_collab_op` on Host's registered `screen:e2e-host-stream` (even with forged `is_screen_presenter: true`) -> 403 COLLAB_OP_FORBIDDEN
      expect(hostCreds).not.toBeNull();
      expect(guestCreds).not.toBeNull();

      const hostRegScreenStatus = await hostPage.evaluate(
        async ({ rId, creds }) => {
          const res = await fetch("/api/index.php?action=room_control", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.token}` },
            body: JSON.stringify({
              room_id: rId,
              peer_id: creds.peer_id,
              command: "register_screen_share",
              target_id: "screen:e2e-host-stream",
            }),
          });
          return res.status;
        },
        { rId: roomId, creds: hostCreds! }
      );
      expect(hostRegScreenStatus).toBe(200);

      const revokedWbStatus = await guestPage.evaluate(
        async ({ rId, creds }) => {
          const res = await fetch("/api/index.php?action=room_control", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.token}` },
            body: JSON.stringify({
              room_id: rId,
              peer_id: creds.peer_id,
              command: "authorize_collab_op",
              target_id: "whiteboard",
              action: "board_clear",
              board_epoch: 3,
              detail: "3:revoked:evil",
            }),
          });
          return { status: res.status, body: await res.json() };
        },
        { rId: roomId, creds: guestCreds! }
      );
      expect(revokedWbStatus.status).toBe(403);

      const foreignScreenStatus = await guestPage.evaluate(
        async ({ rId, creds }) => {
          const res = await fetch("/api/index.php?action=room_control", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${creds.token}` },
            body: JSON.stringify({
              room_id: rId,
              peer_id: creds.peer_id,
              command: "authorize_collab_op",
              target_id: "screen:e2e-host-stream",
              action: "board_clear",
              board_epoch: 2,
              detail: "2:foreign:evil",
              is_screen_presenter: true,
            }),
          });
          return { status: res.status, body: await res.json() };
        },
        { rId: roomId, creds: guestCreds! }
      );
      expect(foreignScreenStatus.status).toBe(403);
    } finally {
      await ctxHost.close();
      await ctxGuest.close();
    }
  });
  test("E80-01/05 (v0.10.21): zero-CDN cold start bundles verified face_landmarker.task, selfie_segmenter.tflite & live rnnoise.wasm (>=6 dB real browser WASM denoise) and renders Video/Audio settings", async ({
    browser,
  }) => {
    const ctx = await browser.newContext({ permissions: ["camera", "microphone"] });
    const page = await ctx.newPage();
    const blockedExternalUrls: string[] = [];

    // Strict zero-CDN / closed-network guard: abort ANY request leaving localhost/127.0.0.1!
    await page.route("**/*", (route) => {
      const url = route.request().url();
      if (
        url.startsWith("http://127.0.0.1") ||
        url.startsWith("http://localhost") ||
        url.startsWith("data:") ||
        url.startsWith("blob:")
      ) {
        return route.continue();
      }
      blockedExternalUrls.push(url);
      return route.abort("blockedbyclient");
    });

    try {
      await page.goto("/");
      await expect(page.getByTestId("lobby-screen")).toHaveAttribute("data-core-wasm", "true", { timeout: 15_000 });

      // 1. Verify ALL v0.10.21 local on-device assets are served with valid headers & live browser RNNoise WASM denoise >= 6 dB!
      const assetCheck = await page.evaluate(async () => {
        const fetchBytes = async (path: string) => {
          const res = await fetch(path, { cache: "no-store" });
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${path}`);
          return new Uint8Array(await res.arrayBuffer());
        };
        const selfie = await fetchBytes("./models/mediapipe/selfie_segmenter.tflite");
        const face = await fetchBytes("./models/mediapipe/face_landmarker.task");
        const rnnoiseWasm = await fetchBytes("./models/audio/rnnoise.wasm");
        const workletRes = await fetch("./worklets/mdxa-rnnoise-processor.js", { cache: "no-store" });
        const modelIntegrity = await (await fetch("./models/mediapipe/MODEL_INTEGRITY.json", { cache: "no-store" })).json();
        const audioIntegrity = await (await fetch("./models/audio/AUDIO_INTEGRITY.json", { cache: "no-store" })).json();
        const audioLicenseText = await (await fetch("./models/audio/LICENSE.txt", { cache: "no-store" })).text();

        const selfieTfl3 = selfie[4] === 0x54 && selfie[5] === 0x46 && selfie[6] === 0x4c && selfie[7] === 0x33;
        const faceHasZipStart = face[0] === 0x50 && face[1] === 0x4b && face[2] === 0x03 && face[3] === 0x04;
        const faceHasTfl3 = face[4] === 0x54 && face[5] === 0x46 && face[6] === 0x4c && face[7] === 0x33;
        let faceHasZipEocd = false;
        const faceTailStart = Math.max(0, face.byteLength - 65_557);
        for (let i = face.byteLength - 22; i >= faceTailStart; i -= 1) {
          if (face[i] === 0x50 && face[i + 1] === 0x4b && face[i + 2] === 0x05 && face[i + 3] === 0x06) {
            faceHasZipEocd = true;
            break;
          }
        }
        const faceValidTask = faceHasZipStart || faceHasTfl3 || faceHasZipEocd;
        const wasmMagic = rnnoiseWasm[0] === 0x00 && rnnoiseWasm[1] === 0x61 && rnnoiseWasm[2] === 0x73 && rnnoiseWasm[3] === 0x6d;

        // Live WebAssembly.instantiate + 40-frame real 480-sample denoising inside Chromium!
        const mod = await WebAssembly.compile(rnnoiseWasm);
        const importCount = WebAssembly.Module.imports(mod).length;
        const inst = await WebAssembly.instantiate(mod, {});
        const exp = inst.exports as unknown as {
          memory: WebAssembly.Memory;
          rnnoise_get_frame_size: () => number;
          rnnoise_create: (m: number) => number;
          rnnoise_reset: (st: number) => void;
          rnnoise_destroy: (st: number) => void;
          rnnoise_process_frame: (st: number, outP: number, inP: number) => number;
          rnnoise_alloc?: (n: number) => number;
          rnnoise_free?: (p: number) => void;
          malloc?: (n: number) => number;
          free?: (p: number) => void;
        };
        const allocFn = exp.rnnoise_alloc ?? exp.malloc;
        const freeFn = exp.rnnoise_free ?? exp.free;
        if (!allocFn || !freeFn) throw new Error("RNNoise WASM missing allocator exports");
        const frameSize = exp.rnnoise_get_frame_size();
        const st = exp.rnnoise_create(0);
        const inP = allocFn(frameSize * 4);
        const outP = allocFn(frameSize * 4);
        let seed = 0x12345678 >>> 0;
        let lp = 0;
        let inE = 0;
        let outE = 0;
        const frameIn = new Float32Array(frameSize);
        for (let f = 0; f < 120; f += 1) {
          for (let i = 0; i < frameSize; i += 1) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
            const unit = ((seed >>> 8) / 16777216) * 2 - 1;
            lp = lp * 0.85 + unit * 0.15;
            frameIn[i] = lp * 6000;
          }
          new Float32Array(exp.memory.buffer, inP, frameSize).set(frameIn);
          exp.rnnoise_process_frame(st, outP, inP);
          if (f >= 60) {
            const outV = new Float32Array(exp.memory.buffer, outP, frameSize);
            for (let i = 0; i < frameSize; i += 1) {
              inE += frameIn[i] * frameIn[i];
              outE += outV[i] * outV[i];
            }
          }
        }
        const attenuationDb = 10 * Math.log10(inE / Math.max(1e-9, outE));
        // A87-01 live Chromium check: voiced input -> rnnoise_reset -> 100 ms silence MUST output strictly 0.0!
        exp.rnnoise_reset(st);
        for (let f = 0; f < 40; f += 1) {
          for (let i = 0; i < frameSize; i += 1) {
            const t = (f * frameSize + i) / 48_000;
            frameIn[i] = Math.sin(2 * Math.PI * 180 * t) * 10_000;
          }
          new Float32Array(exp.memory.buffer, inP, frameSize).set(frameIn);
          exp.rnnoise_process_frame(st, outP, inP);
        }
        exp.rnnoise_reset(st);
        frameIn.fill(0);
        let postResetPeak = 0;
        for (let f = 0; f < 10; f += 1) {
          new Float32Array(exp.memory.buffer, inP, frameSize).set(frameIn);
          exp.rnnoise_process_frame(st, outP, inP);
          const outV = new Float32Array(exp.memory.buffer, outP, frameSize);
          for (let i = 0; i < frameSize; i += 1) {
            const a = Math.abs(outV[i]);
            if (a > postResetPeak) postResetPeak = a;
          }
        }
        freeFn(inP);
        freeFn(outP);
        exp.rnnoise_destroy(st);

        return {
          selfieBytes: selfie.byteLength,
          selfieTfl3,
          faceBytes: face.byteLength,
          faceValidTask,
          wasmBytes: rnnoiseWasm.byteLength,
          wasmMagic,
          workletOk: workletRes.ok,
          hasFaceIntegrity: Boolean(modelIntegrity?.faceModel?.sha256VerifiedAgainstPin),
          hasAudioIntegrity: Boolean(audioIntegrity?.sha256),
          hasFullBsd3License:
            audioLicenseText.includes("Copyright (c) 2020, Joe Neeman") &&
            audioLicenseText.includes("THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS"),
          postResetPeak,
          importCount,
          frameSize,
          attenuationDb,
        };
      });

      expect(assetCheck.selfieTfl3).toBe(true);
      expect(assetCheck.faceValidTask).toBe(true);
      expect(assetCheck.faceBytes).toBeGreaterThan(1_000_000);
      expect(assetCheck.wasmMagic).toBe(true);
      expect(assetCheck.workletOk).toBe(true);
      expect(assetCheck.hasFaceIntegrity).toBe(true);
      expect(assetCheck.hasAudioIntegrity).toBe(true);
      expect(assetCheck.importCount).toBe(0);
      expect(assetCheck.frameSize).toBe(480);
      expect(assetCheck.attenuationDb).toBeGreaterThanOrEqual(6.0);
      expect(assetCheck.hasFullBsd3License).toBe(true);
      expect(assetCheck.postResetPeak).toBe(0);

      // 2. Open unified Video/Audio modal in Lobby and verify Video enhancements + Audio 4-mode & pre-call mic test UI
      await page.getByTestId("lobby-effects-btn").click();
      await expect(page.getByTestId("video-effects-modal")).toBeVisible();
      await expect(page.getByTestId("effects-appearance-toggle")).toBeVisible();
      await expect(page.getByTestId("effects-lowlight-auto")).toBeVisible();
      await expect(page.getByTestId("effects-autoframing-toggle")).toBeVisible();

      await page.getByTestId("effects-tab-audio").click();
      await expect(page.getByTestId("audio-settings-panel")).toBeVisible();
      await expect(page.getByTestId("audio-ns-mode-auto")).toBeVisible();
      await expect(page.getByTestId("audio-ns-mode-standard")).toBeVisible();
      await expect(page.getByTestId("audio-ns-mode-strong")).toBeVisible();
      await expect(page.getByTestId("audio-ns-mode-off")).toBeVisible();
      await expect(page.getByTestId("precall-mic-test-card")).toBeVisible();

      await page.getByTestId("audio-ns-mode-standard").click();
      await page.getByTestId("effects-apply-btn").click();
      await expect(page.getByTestId("video-effects-modal")).toHaveCount(0);
      expect(blockedExternalUrls).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  test("E80-02/03/06 (v0.10.21): 2-browser WebRTC applies video low-light enhancement live to remote peer and locks audio mode toggle during active camera recording", async ({
    browser,
  }) => {
    test.setTimeout(90_000);
    const hostCtx = await browser.newContext({ permissions: ["camera", "microphone"] });
    const guestCtx = await browser.newContext({ permissions: ["camera", "microphone"] });
    const hostPage = await hostCtx.newPage();
    const guestPage = await guestCtx.newPage();
    hostPage.on("dialog", (d) => void d.accept());
    guestPage.on("dialog", (d) => void d.accept());

    try {
      await hostPage.goto("/");
      await guestPage.goto("/");
      await expect(hostPage.getByTestId("lobby-screen")).toHaveAttribute("data-core-wasm", "true", { timeout: 15_000 });
      await expect(guestPage.getByTestId("lobby-screen")).toHaveAttribute("data-core-wasm", "true", { timeout: 15_000 });

      await hostPage.getByTestId("display-name-input").fill("HostE80");
      await hostPage.getByTestId("create-room-btn").click();
      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("", { timeout: 10_000 });
      const roomId = await roomIdInput.inputValue();
      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      await guestPage.getByTestId("display-name-input").fill("GuestE80");
      await guestPage.getByTestId("room-id-input").fill(roomId);
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible({ timeout: 15_000 });

      // Wait for real WebRTC P2P remote video stream on Guest
      await expect(guestPage.locator('[data-testid="remote-video-tile"] video').first()).toBeVisible({ timeout: 20_000 });

      // Host enables Low-Light Manual enhancement mid-call and applies (background none + low-light active!)
      await hostPage.getByTestId("call-camera-menu-btn").click();
      await hostPage.getByTestId("call-menu-effects-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toBeVisible();
      await hostPage.getByTestId("effects-lowlight-manual").click();
      await hostPage.getByTestId("effects-apply-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toHaveCount(0);
      await expect(hostPage.getByTestId("effects-fail-closed-banner")).toHaveCount(0);

      // Verify Guest continues receiving live video frames after Host enabled video processing
      await expect
        .poll(
          () =>
            guestPage.evaluate(() => {
              const v = document.querySelector('[data-testid="remote-video-tile"] video') as HTMLVideoElement | null;
              return v ? v.readyState >= 2 && v.videoWidth > 0 : false;
            }),
          { timeout: 15_000 }
        )
        .toBe(true);

      // A83-C2: Start camera recording -> open Audio tab -> changing mode disables Apply & shows lock banner!
      await hostPage.getByTestId("record-btn").click();
      await expect(hostPage.getByTestId("record-btn")).toHaveClass(/is-recording/, { timeout: 15_000 });

      await hostPage.getByTestId("call-camera-menu-btn").click();
      await hostPage.getByTestId("call-menu-effects-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toBeVisible();
      await hostPage.getByTestId("effects-tab-audio").click();
      await expect(hostPage.getByTestId("effects-recording-lock-banner")).toBeVisible();
      await hostPage.getByTestId("audio-ns-mode-off").click();
      await expect(hostPage.getByTestId("effects-apply-btn")).toBeDisabled();
      await hostPage.getByTestId("effects-cancel-btn").click();
      await expect(hostPage.getByTestId("video-effects-modal")).toHaveCount(0);

      // Stop recording cleanly
      await hostPage.getByTestId("record-btn").click();
      await expect(hostPage.getByTestId("record-btn")).not.toHaveClass(/is-recording/, { timeout: 15_000 });
    } finally {
      await hostCtx.close();
      await guestCtx.close();
    }
  });
});
