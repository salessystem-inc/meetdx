import { expect, test } from "@playwright/test";

test.describe("MeetDX 2-Client Real WebRTC Meeting E2E (v0.2.8)", () => {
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
      const sampleBytes = Buffer.from("MeetDX v0.2.8 verified file payload\n".repeat(200));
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
});
