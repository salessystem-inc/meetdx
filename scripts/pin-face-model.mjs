#!/usr/bin/env node
/**
 * MeetDX v0.8.4 — One-Time Maintainer Pinning Script for MediaPipe `face_landmarker.task`
 *
 * Called locally by `push_to_github.bat` BEFORE `git commit` when `faceModel.expectedSha256`
 * is still null in an offline-generated staging archive. NEVER called in CI/Release!
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { detectTaskBundleFormat } from "./prepare-mediapipe-assets.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");
const manifestPath = path.join(__dirname, "mediapipe-model-manifest.json");
const faceDest = path.join(repoRoot, "public", "models", "mediapipe", "face_landmarker.task");

async function main() {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const fm = manifest.faceModel;
  if (!fm || !fm.url || fm.url.includes("/latest/")) {
    throw new Error("faceModel.url must be version-pinned in scripts/mediapipe-model-manifest.json.");
  }
  const existingPin = typeof fm.expectedSha256 === "string" ? fm.expectedSha256.trim().toLowerCase() : "";
  if (/^[0-9a-f]{64}$/.test(existingPin) && typeof fm.expectedBytes === "number" && fm.expectedBytes > 0) {
    console.log(`[pin-face-model] Already pinned (${fm.expectedBytes} bytes, sha256=${existingPin}).`);
    return;
  }

  console.log(`[pin-face-model] Fetching version-pinned face_landmarker.task from ${fm.url}...`);
  const res = await fetch(fm.url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} downloading ${fm.url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.byteLength < 1_000_000 || buf.byteLength > (fm.maxBytesBudget ?? 6_291_456)) {
    throw new Error(`Unexpected face_landmarker.task byte size: ${buf.byteLength}`);
  }
  const detectedFormat = detectTaskBundleFormat(buf, 1_000_000);
  if (!detectedFormat) {
    const headerHex = buf.subarray(0, 16).toString("hex");
    throw new Error(
      `Downloaded face_landmarker.task failed MediaPipe .task header verification (${buf.byteLength} bytes, header=${headerHex}).`
    );
  }

  const sha256 = crypto.createHash("sha256").update(buf).digest("hex");
  fm.format = detectedFormat;
  fm.expectedBytes = buf.byteLength;
  fm.expectedSha256 = sha256;
  fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");

  fs.mkdirSync(path.dirname(faceDest), { recursive: true });
  fs.writeFileSync(faceDest, buf);
  console.log(
    `[pin-face-model] Pinned face_landmarker.task (${detectedFormat}, ${buf.byteLength} bytes, sha256=${sha256})`
  );
}

main().catch((err) => {
  console.error(`[pin-face-model] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
