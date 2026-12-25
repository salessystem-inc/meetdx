#!/usr/bin/env node
/**
 * Build-time staging script for MeetDX v0.5.4+ local AI person segmentation.
 *
 * 1. Copies MediaPipe Tasks Vision WASM runtime files from local `node_modules/@mediapipe/tasks-vision/wasm/`
 *    into `public/models/mediapipe/wasm/`.
 * 2. Ensures the official Apache-2.0 MediaPipe Selfie Segmenter TFLite model is staged locally at
 *    `public/models/mediapipe/selfie_segmenter.tflite` (downloaded ONLY at build time if absent, verified
 *    by TFL3 FlatBuffer magic bytes and minimum file size; NEVER fetched at runtime from external CDNs).
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const outDir = path.join(repoRoot, "public", "models", "mediapipe");
const wasmOutDir = path.join(outDir, "wasm");
const modelDest = path.join(outDir, "selfie_segmenter.tflite");
const licenseDest = path.join(outDir, "LICENSE.txt");
const wasmSrcDir = path.join(repoRoot, "node_modules", "@mediapipe", "tasks-vision", "wasm");

const MODEL_CANDIDATE_URLS = [
  "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter_landscape/float16/latest/selfie_segmenter_landscape.tflite",
  "https://storage.googleapis.com/mediapipe-models/image_segmenter/selfie_segmenter/float16/latest/selfie_segmenter.tflite",
];

const MIN_MODEL_BYTES = 50_000;

function isValidTfliteBuffer(buf) {
  if (!buf || buf.byteLength < MIN_MODEL_BYTES) {
    return false;
  }
  // TFLite FlatBuffer file identifier "TFL3" at bytes 4..7
  return (
    buf[4] === 0x54 && // T
    buf[5] === 0x46 && // F
    buf[6] === 0x4c && // L
    buf[7] === 0x33    // 3
  );
}

function copyWasmAssets() {
  if (!fs.existsSync(wasmSrcDir)) {
    throw new Error(
      `Missing ${wasmSrcDir}. Run "npm install" before "npm run prepare:models".`
    );
  }
  fs.mkdirSync(wasmOutDir, { recursive: true });
  const entries = fs.readdirSync(wasmSrcDir);
  let copied = 0;
  for (const name of entries) {
    if (!/\.(?:wasm|js)$/i.test(name)) continue;
    const src = path.join(wasmSrcDir, name);
    const dst = path.join(wasmOutDir, name);
    if (fs.statSync(src).isFile()) {
      fs.copyFileSync(src, dst);
      copied += 1;
    }
  }
  if (copied < 2) {
    throw new Error(`Expected MediaPipe WASM/JS files in ${wasmSrcDir}, copied only ${copied}.`);
  }
  console.log(`[prepare:models] Staged ${copied} MediaPipe WASM runtime files -> ${wasmOutDir}`);
}

async function downloadModelOnce(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  const ab = await res.arrayBuffer();
  const buf = Buffer.from(ab);
  if (!isValidTfliteBuffer(buf)) {
    throw new Error(`Downloaded payload from ${url} failed TFL3 FlatBuffer verification (${buf.byteLength} bytes).`);
  }
  return buf;
}

async function ensureLocalModel() {
  fs.mkdirSync(outDir, { recursive: true });
  if (fs.existsSync(modelDest)) {
    const existing = fs.readFileSync(modelDest);
    if (isValidTfliteBuffer(existing)) {
      console.log(
        `[prepare:models] Verified existing local model (${existing.byteLength} bytes): ${modelDest}`
      );
      return;
    }
    console.warn(`[prepare:models] Existing ${modelDest} is invalid; re-downloading...`);
  }

  let lastErr = null;
  for (const url of MODEL_CANDIDATE_URLS) {
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      try {
        console.log(`[prepare:models] Downloading official Apache-2.0 model (attempt ${attempt}): ${url}`);
        const buf = await downloadModelOnce(url);
        const tmp = `${modelDest}.tmp`;
        fs.writeFileSync(tmp, buf);
        fs.renameSync(tmp, modelDest);
        console.log(
          `[prepare:models] Staged verified TFLite model (${buf.byteLength} bytes) -> ${modelDest}`
        );
        return;
      } catch (err) {
        lastErr = err;
        console.warn(`[prepare:models] Attempt ${attempt} failed: ${err instanceof Error ? err.message : String(err)}`);
        await new Promise((r) => setTimeout(r, 1500 * attempt));
      }
    }
  }
  throw new Error(
    `Failed to obtain official MediaPipe Selfie Segmenter model: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`
  );
}

function writeAttributionNotice() {
  const notice = [
    "MediaPipe Tasks Vision & Selfie Segmenter Model",
    "Copyright 2023 The MediaPipe Authors.",
    "Licensed under the Apache License, Version 2.0 (the 'License');",
    "you may not use these files except in compliance with the License.",
    "You may obtain a copy of the License at:",
    "    http://www.apache.org/licenses/LICENSE-2.0",
    "",
    "Bundled locally at build time by MeetDX so runtime inference executes",
    "100% on-device with zero external CDN or cloud API traffic.",
    "",
  ].join("\n");
  fs.writeFileSync(licenseDest, notice, "utf8");
}

async function main() {
  copyWasmAssets();
  await ensureLocalModel();
  writeAttributionNotice();
}

main().catch((err) => {
  console.error(`[prepare:models] ERROR: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
