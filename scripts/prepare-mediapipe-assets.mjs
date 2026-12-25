#!/usr/bin/env node
/**
 * Build-time staging & integrity verification script for MeetDX v0.5.5+ local AI segmentation.
 *
 * P2-02 (v0.5.5):
 *  - Reads version-pinned model metadata from `scripts/mediapipe-model-manifest.json` (NO `/latest/` URL).
 *  - Verifies installed `@mediapipe/tasks-vision` version matches manifest exact version.
 *  - Verifies BOTH newly downloaded and pre-existing local model files against:
 *      1. TFLite FlatBuffer `TFL3` magic bytes
 *      2. Exact `expectedBytes` (250,177 bytes)
 *      3. Exact SHA-256 digest (whenever `expectedSha256` is configured in manifest or env `MEETDX_MODEL_SHA256`)
 *  - Aborts build immediately on any integrity mismatch (never uses unverified or tampered weights).
 *  - Bundles Apache-2.0 `LICENSE.txt`, `NOTICE.txt`, and `MODEL_INTEGRITY.json` alongside the model.
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const manifestPath = path.join(__dirname, "mediapipe-model-manifest.json");
const outDir = path.join(repoRoot, "public", "models", "mediapipe");
const wasmOutDir = path.join(outDir, "wasm");
const modelDest = path.join(outDir, "selfie_segmenter.tflite");
const integrityDest = path.join(outDir, "MODEL_INTEGRITY.json");
const licenseDest = path.join(outDir, "LICENSE.txt");
const noticeDest = path.join(outDir, "NOTICE.txt");
const pkgDir = path.join(repoRoot, "node_modules", "@mediapipe", "tasks-vision");
const wasmSrcDir = path.join(pkgDir, "wasm");

export function loadModelManifest(customPath = manifestPath) {
  const raw = fs.readFileSync(customPath, "utf8");
  const manifest = JSON.parse(raw);
  if (!manifest?.model?.url || manifest.model.url.includes("/latest/")) {
    throw new Error("Model manifest URL must be version-pinned (must NOT contain '/latest/').");
  }
  return manifest;
}

export function computeSha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function isValidTfliteBuffer(buf, minBytes = 50_000) {
  if (!buf || buf.byteLength < minBytes) {
    return false;
  }
  return (
    buf[4] === 0x54 && // T
    buf[5] === 0x46 && // F
    buf[6] === 0x4c && // L
    buf[7] === 0x33    // 3
  );
}

export function verifyModelBufferIntegrity(buf, spec) {
  if (!Buffer.isBuffer(buf)) {
    throw new Error("Model buffer is invalid.");
  }
  if (!isValidTfliteBuffer(buf)) {
    throw new Error(
      `Model failed TFL3 FlatBuffer header verification (${buf.byteLength} bytes).`
    );
  }
  if (typeof spec.expectedBytes === "number" && spec.expectedBytes > 0) {
    if (buf.byteLength !== spec.expectedBytes) {
      throw new Error(
        `Model byte-size mismatch: expected ${spec.expectedBytes} bytes, got ${buf.byteLength} bytes.`
      );
    }
  }
  const actualSha256 = computeSha256Hex(buf);
  const expectedSha256 =
    typeof spec.expectedSha256 === "string" && spec.expectedSha256.trim() !== ""
      ? spec.expectedSha256.trim().toLowerCase()
      : null;

  if (expectedSha256 !== null) {
    if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
      throw new Error(`Invalid expectedSha256 format in model manifest: "${expectedSha256}".`);
    }
    if (actualSha256 !== expectedSha256) {
      throw new Error(
        `Model SHA-256 integrity mismatch! Expected ${expectedSha256}, got ${actualSha256}. Aborting build.`
      );
    }
  }

  return {
    bytes: buf.byteLength,
    sha256: actualSha256,
    sha256VerifiedAgainstPin: expectedSha256 !== null,
  };
}

function verifyInstalledRuntimeVersion(manifest) {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    throw new Error(
      `Missing ${pkgJsonPath}. Run "npm install" before "npm run prepare:models".`
    );
  }
  const installed = JSON.parse(fs.readFileSync(pkgJsonPath, "utf8"));
  const expectedVer = manifest.runtimePackage?.version;
  if (expectedVer && installed.version !== expectedVer) {
    throw new Error(
      `Installed @mediapipe/tasks-vision version (${installed.version}) does not match pinned manifest version (${expectedVer}).`
    );
  }
  return installed.version;
}

function copyWasmAssets() {
  if (!fs.existsSync(wasmSrcDir)) {
    throw new Error(
      `Missing ${wasmSrcDir}. Run "npm install" before "npm run prepare:models".`
    );
  }
  fs.mkdirSync(wasmOutDir, { recursive: true });
  const entries = fs.readdirSync(wasmSrcDir).sort();
  const staged = [];
  for (const name of entries) {
    if (!/\.(?:wasm|js)$/i.test(name)) continue;
    const src = path.join(wasmSrcDir, name);
    const dst = path.join(wasmOutDir, name);
    if (fs.statSync(src).isFile()) {
      const data = fs.readFileSync(src);
      fs.writeFileSync(dst, data);
      staged.push({
        file: `wasm/${name}`,
        bytes: data.byteLength,
        sha256: computeSha256Hex(data),
      });
    }
  }
  if (staged.length < 2) {
    throw new Error(`Expected MediaPipe WASM/JS files in ${wasmSrcDir}, copied only ${staged.length}.`);
  }
  console.log(`[prepare:models] Staged ${staged.length} MediaPipe WASM runtime files -> ${wasmOutDir}`);
  return staged;
}

async function downloadModelOnce(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) {
    throw new Error(`HTTP ${res.status} fetching ${url}`);
  }
  return Buffer.from(await res.arrayBuffer());
}

async function ensureVerifiedLocalModel(manifest) {
  fs.mkdirSync(outDir, { recursive: true });
  const envSha = process.env.MEETDX_MODEL_SHA256?.trim() || null;
  const spec = {
    expectedBytes: manifest.model.expectedBytes,
    expectedSha256: envSha ?? manifest.model.expectedSha256 ?? null,
  };

  if (fs.existsSync(modelDest)) {
    const existing = fs.readFileSync(modelDest);
    const verified = verifyModelBufferIntegrity(existing, spec);
    console.log(
      `[prepare:models] Verified existing local model (${verified.bytes} bytes, sha256=${verified.sha256}): ${modelDest}`
    );
    return verified;
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      console.log(
        `[prepare:models] Downloading pinned Apache-2.0 model v${manifest.model.version} (attempt ${attempt}): ${manifest.model.url}`
      );
      const buf = await downloadModelOnce(manifest.model.url);
      const verified = verifyModelBufferIntegrity(buf, spec);
      const tmp = `${modelDest}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, modelDest);
      console.log(
        `[prepare:models] Staged verified TFLite model (${verified.bytes} bytes, sha256=${verified.sha256}) -> ${modelDest}`
      );
      return verified;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("SHA-256") || msg.includes("byte-size mismatch")) {
        throw err;
      }
      console.warn(`[prepare:models] Attempt ${attempt} failed: ${msg}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw new Error(
    `Failed to obtain verified MediaPipe Selfie Segmenter model: ${
      lastErr instanceof Error ? lastErr.message : String(lastErr)
    }`
  );
}

function writeLicenseAndIntegrityFiles(manifest, installedVersion, modelInfo, wasmFiles) {
  const pkgLicensePath = path.join(pkgDir, "LICENSE");
  if (fs.existsSync(pkgLicensePath)) {
    fs.copyFileSync(pkgLicensePath, licenseDest);
  } else {
    fs.writeFileSync(
      licenseDest,
      [
        "Apache License, Version 2.0",
        "Copyright 2023 The MediaPipe Authors.",
        "",
        "Licensed under the Apache License, Version 2.0 (the 'License');",
        "you may not use these files except in compliance with the License.",
        "You may obtain a copy of the License at:",
        "    http://www.apache.org/licenses/LICENSE-2.0",
        "",
        "Unless required by applicable law or agreed to in writing, software",
        "distributed under the License is distributed on an 'AS IS' BASIS,",
        "WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.",
        "",
      ].join("\n"),
      "utf8"
    );
  }

  fs.writeFileSync(
    noticeDest,
    [
      "MeetDX Third-Party AI Runtime & Model Notice",
      "============================================",
      "",
      `1. @mediapipe/tasks-vision (version ${installedVersion})`,
      "   Copyright 2023 The MediaPipe Authors.",
      "   License: Apache-2.0 (see LICENSE.txt)",
      "",
      `2. MediaPipe ${manifest.model.id} (version ${manifest.model.version}, ${manifest.model.precision})`,
      `   Source: ${manifest.model.url}`,
      `   Size:   ${modelInfo.bytes} bytes`,
      `   SHA256: ${modelInfo.sha256}`,
      "   License: Apache-2.0 (see LICENSE.txt)",
      "",
      "All files in this directory are bundled locally at build time so MeetDX",
      "executes AI person segmentation 100% on-device with zero runtime CDN calls.",
      "",
    ].join("\n"),
    "utf8"
  );

  const integrityRecord = {
    runtimePackage: {
      name: manifest.runtimePackage.name,
      version: installedVersion,
      license: manifest.runtimePackage.license,
    },
    model: {
      id: manifest.model.id,
      version: manifest.model.version,
      precision: manifest.model.precision,
      url: manifest.model.url,
      bytes: modelInfo.bytes,
      sha256: modelInfo.sha256,
      sha256VerifiedAgainstPin: modelInfo.sha256VerifiedAgainstPin,
      license: manifest.model.license,
    },
    wasmFiles,
  };
  fs.writeFileSync(integrityDest, JSON.stringify(integrityRecord, null, 2) + "\n", "utf8");
}

async function main() {
  const manifest = loadModelManifest();
  const installedVersion = verifyInstalledRuntimeVersion(manifest);
  const wasmFiles = copyWasmAssets();
  const modelInfo = await ensureVerifiedLocalModel(manifest);
  writeLicenseAndIntegrityFiles(manifest, installedVersion, modelInfo, wasmFiles);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error(`[prepare:models] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
