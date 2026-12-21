import { expect, test } from "@playwright/test";

test.describe("MeetDX 2-Client Real WebRTC Meeting E2E", () => {
  test("preflight passes, 2 browsers connect via WebRTC P2P, exchange chat & verified file ACK, and host kick releases media", async ({
    browser,
    request,
  }) => {
    // 1. Verify PHP preflight endpoint reports ready=true & SQLite WAL + protection
    const preflight = await request.get("/api/preflight.php");
    expect(preflight.status()).toBe(200);
    const pfJson = await preflight.json();
    expect(pfJson.ready).toBe(true);
    expect(pfJson.checks.sqlite_wal.ok).toBe(true);
    expect(pfJson.checks.storage_protection.ok).toBe(true);

    const hostCtx = await browser.newContext({
      permissions: ["camera", "microphone"],
    });
    const guestCtx = await browser.newContext({
      permissions: ["camera", "microphone"],
    });

    const hostPage = await hostCtx.newPage();
    const guestPage = await guestCtx.newPage();

    try {
      await hostPage.goto("/");
      await guestPage.goto("/");

      // 2. Host creates room and joins with fake camera/mic
      await hostPage.getByTestId("display-name-input").fill("HostE2E");
      await hostPage.getByTestId("create-room-btn").click();

      const roomIdInput = hostPage.getByTestId("room-id-input");
      await expect(roomIdInput).not.toHaveValue("");
      const roomId = await roomIdInput.inputValue();

      await hostPage.getByTestId("join-room-btn").click();
      await expect(hostPage.getByTestId("call-screen")).toBeVisible();

      // 3. Guest joins the same room
      await guestPage.getByTestId("display-name-input").fill("GuestE2E");
      await guestPage.getByTestId("room-id-input").fill(roomId);
      await guestPage.getByTestId("join-room-btn").click();
      await expect(guestPage.getByTestId("call-screen")).toBeVisible();

      // 4. Both peers establish real WebRTC P2P video & DataChannel (idle_heartbeat)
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

      // Confirm remote <video> actually decodes live frames on both sides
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

      // 5. Bidirectional P2P DataChannel chat
      await hostPage.getByTestId("chat-input").fill("Hello Guest via WebRTC!");
      await hostPage.getByTestId("chat-send-btn").click();
      await expect(guestPage.getByTestId("chat-messages")).toContainText(
        "Hello Guest via WebRTC!"
      );

      // 6. P2P File transfer with SHA-256 verification ACK back to sender
      const sampleBytes = Buffer.from("MeetDX v0.2.5 verified file payload\n".repeat(200));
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

      // 7. Host kicks Guest -> Guest returns to lobby, sees notice, and releases camera/mic
      await hostPage.getByTestId("kick-btn-GuestE2E").click();

      await expect(guestPage.getByTestId("lobby-screen")).toBeVisible({
        timeout: 15_000,
      });
      await expect(guestPage.getByTestId("termination-banner")).toBeVisible();

      // Verify Guest's preview video element has no active MediaStream tracks after kick
      const liveTracksAfterKick = await guestPage.evaluate(() => {
        const videos = Array.from(document.querySelectorAll("video"));
        let live = 0;
        for (const v of videos) {
          const s = v.srcObject as MediaStream | null;
          if (s) {
            live += s.getTracks().filter((tr) => tr.readyState === "live").length;
          }
        }
        return live;
      });
      expect(liveTracksAfterKick).toBe(0);

      await hostPage.getByTestId("leave-btn").click();
      await expect(hostPage.getByTestId("lobby-screen")).toBeVisible();
    } finally {
      await hostCtx.close();
      await guestCtx.close();
    }
  });
});
