#!/usr/bin/env node
/**
 * Build-time staging & mandatory cryptographic integrity verification script
 * for MeetDX v0.8.4 local AI person segmentation AND face landmark detection.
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
const faceModelDest = path.join(outDir, "face_landmarker.task");
const integrityDest = path.join(outDir, "MODEL_INTEGRITY.json");
const licenseDest = path.join(outDir, "LICENSE.txt");
const noticeDest = path.join(outDir, "NOTICE.txt");
const pkgDir = path.join(repoRoot, "node_modules", "@mediapipe", "tasks-vision");
const wasmSrcDir = path.join(pkgDir, "wasm");

function validateManifestEntryPin(entry, label) {
  if (!entry?.url || entry.url.includes("/latest/")) {
    throw new Error(`${label} URL must be version-pinned (must NOT contain '/latest/').`);
  }
  const pin = typeof entry.expectedSha256 === "string" ? entry.expectedSha256.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(pin)) {
    throw new Error(
      `${label} MUST specify a valid 64-character hex expectedSha256 pin (null or empty is forbidden).`
    );
  }
  entry.expectedSha256 = pin;
}

export function loadModelManifest(customPath = manifestPath) {
  const raw = fs.readFileSync(customPath, "utf8");
  const manifest = JSON.parse(raw);
  validateManifestEntryPin(manifest?.model, "Model manifest");
  if (manifest?.faceModel) {
    validateManifestEntryPin(manifest.faceModel, "Face model manifest");
  }
  return manifest;
}

export function computeSha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

export function isValidTfliteBuffer(buf, minBytes = 50_000) {
  if (!buf || buf.byteLength < minBytes) return false;
  return buf[4] === 0x54 && buf[5] === 0x46 && buf[6] === 0x4c && buf[7] === 0x33;
}

export function detectTaskBundleFormat(buf, minBytes = 100_000) {
  if (!buf || buf.byteLength < minBytes) return null;
  // Reject obvious HTML/XML/JSON error pages
  if (buf[0] === 0x3c || buf[0] === 0x7b) return null;
  if (buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04) {
    return "task_zip";
  }
  if (buf[4] === 0x54 && buf[5] === 0x46 && buf[6] === 0x4c && buf[7] === 0x33) {
    return "task_tflite_tfl3";
  }
  // Check for ZIP archive appended after a FlatBuffer/metadata prefix (PK\x03\x04 + tail EOCD PK\x05\x06)
  const tailStart = Math.max(0, buf.byteLength - 65_557);
  let hasEocd = false;
  for (let i = buf.byteLength - 22; i >= tailStart; i -= 1) {
    if (buf[i] === 0x50 && buf[i + 1] === 0x4b && buf[i + 2] === 0x05 && buf[i + 3] === 0x06) {
      hasEocd = true;
      break;
    }
  }
  if (hasEocd) {
    const pkLocal = Buffer.from([0x50, 0x4b, 0x03, 0x04]);
    if (Buffer.isBuffer(buf) ? buf.includes(pkLocal) : Buffer.from(buf).includes(pkLocal)) {
      return "task_embedded_zip";
    }
  }
  return null;
}

export function isValidTaskBundleBuffer(buf, minBytes = 100_000) {
  return detectTaskBundleFormat(buf, minBytes) !== null;
}

export function isValidWasmBinaryBuffer(buf, minBytes = 16) {
  if (!buf || buf.byteLength < minBytes) return false;
  return buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d;
}

export function verifyModelBufferIntegrity(buf, spec) {
  if (!Buffer.isBuffer(buf)) throw new Error("Model buffer is invalid.");
  const expectedSha256 =
    typeof spec?.expectedSha256 === "string" ? spec.expectedSha256.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
    throw new Error("Mandatory expectedSha256 pin is missing or invalid; refusing unverified model.");
  }
  if (!isValidTfliteBuffer(buf)) {
    throw new Error(`Model failed TFL3 FlatBuffer header verification (${buf.byteLength} bytes).`);
  }
  if (typeof spec.expectedBytes === "number" && spec.expectedBytes > 0 && buf.byteLength !== spec.expectedBytes) {
    throw new Error(`Model byte-size mismatch: expected ${spec.expectedBytes} bytes, got ${buf.byteLength} bytes.`);
  }
  const actualSha256 = computeSha256Hex(buf);
  if (actualSha256 !== expectedSha256) {
    throw new Error(`Model SHA-256 integrity mismatch! Expected ${expectedSha256}, got ${actualSha256}. Aborting build.`);
  }
  return { bytes: buf.byteLength, sha256: actualSha256, sha256VerifiedAgainstPin: true };
}

export function verifyTaskModelBufferIntegrity(buf, spec) {
  if (!Buffer.isBuffer(buf)) throw new Error("Task model buffer is invalid.");
  const expectedSha256 =
    typeof spec?.expectedSha256 === "string" ? spec.expectedSha256.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
    throw new Error("Mandatory expectedSha256 pin is missing or invalid for .task model.");
  }
  const detectedFormat = detectTaskBundleFormat(buf, spec?.minBytes ?? 100_000);
  if (!detectedFormat) {
    const headerHex = buf.subarray(0, 16).toString("hex");
    throw new Error(
      `Model failed MediaPipe .task header verification (${buf.byteLength} bytes, header=${headerHex}).`
    );
  }
  if (typeof spec?.expectedBytes === "number" && spec.expectedBytes > 0 && buf.byteLength !== spec.expectedBytes) {
    throw new Error(`Task model byte-size mismatch: expected ${spec.expectedBytes}, got ${buf.byteLength}.`);
  }
  const actualSha256 = computeSha256Hex(buf);
  if (actualSha256 !== expectedSha256) {
    throw new Error(`Task model SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}.`);
  }
  return { bytes: buf.byteLength, sha256: actualSha256, format: detectedFormat, sha256VerifiedAgainstPin: true };
}

export function verifyWasmBufferIntegrity(buf, spec) {
  if (!Buffer.isBuffer(buf)) throw new Error("WASM buffer is invalid.");
  const expectedSha256 =
    typeof spec?.expectedSha256 === "string" ? spec.expectedSha256.trim().toLowerCase() : "";
  if (!/^[0-9a-f]{64}$/.test(expectedSha256)) {
    throw new Error("Mandatory expectedSha256 pin is missing or invalid for .wasm binary.");
  }
  if (!isValidWasmBinaryBuffer(buf)) {
    throw new Error(`Binary failed WebAssembly \\0asm header verification (${buf.byteLength} bytes).`);
  }
  if (typeof spec?.expectedBytes === "number" && spec.expectedBytes > 0 && buf.byteLength !== spec.expectedBytes) {
    throw new Error(`WASM byte-size mismatch: expected ${spec.expectedBytes}, got ${buf.byteLength}.`);
  }
  const actualSha256 = computeSha256Hex(buf);
  if (actualSha256 !== expectedSha256) {
    throw new Error(`WASM SHA-256 mismatch: expected ${expectedSha256}, got ${actualSha256}.`);
  }
  return { bytes: buf.byteLength, sha256: actualSha256, format: "wasm", sha256VerifiedAgainstPin: true };
}

function verifyInstalledRuntimeVersion(manifest) {
  const pkgJsonPath = path.join(pkgDir, "package.json");
  if (!fs.existsSync(pkgJsonPath)) {
    throw new Error(`Missing ${pkgJsonPath}. Run "npm install" before "npm run prepare:models".`);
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
    throw new Error(`Missing ${wasmSrcDir}. Run "npm install" before "npm run prepare:models".`);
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
      staged.push({ file: `wasm/${name}`, bytes: data.byteLength, sha256: computeSha256Hex(data) });
    }
  }
  if (staged.length < 2) {
    throw new Error(`Expected MediaPipe WASM/JS files in ${wasmSrcDir}, copied only ${staged.length}.`);
  }
  console.log(`[prepare:models] Staged ${staged.length} MediaPipe WASM runtime files -> ${wasmOutDir}`);
  return staged;
}

async function downloadOnce(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw new Error(`HTTP ${res.status} fetching ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

async function ensureVerifiedFile(entry, destPath, verifyFn, label) {
  fs.mkdirSync(outDir, { recursive: true });
  const spec = { expectedBytes: entry.expectedBytes, expectedSha256: entry.expectedSha256 };

  if (fs.existsSync(destPath)) {
    const existing = fs.readFileSync(destPath);
    const verified = verifyFn(existing, spec);
    console.log(`[prepare:models] Verified existing ${label} (${verified.bytes} bytes, sha256=${verified.sha256}): ${destPath}`);
    return verified;
  }

  let lastErr = null;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      console.log(`[prepare:models] Downloading pinned ${label} v${entry.version} (attempt ${attempt}): ${entry.url}`);
      const buf = await downloadOnce(entry.url);
      const verified = verifyFn(buf, spec);
      const tmp = `${destPath}.tmp`;
      fs.writeFileSync(tmp, buf);
      fs.renameSync(tmp, destPath);
      console.log(`[prepare:models] Staged verified ${label} (${verified.bytes} bytes, sha256=${verified.sha256}) -> ${destPath}`);
      return verified;
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("SHA-256") || msg.includes("byte-size mismatch") || msg.includes("expectedSha256")) {
        throw err;
      }
      console.warn(`[prepare:models] ${label} attempt ${attempt} failed: ${msg}`);
      await new Promise((r) => setTimeout(r, 1500 * attempt));
    }
  }
  throw new Error(`Failed to obtain verified ${label}: ${lastErr instanceof Error ? lastErr.message : String(lastErr)}`);
}

export function verifyFullApache2LicenseFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing Apache-2.0 full license file: ${filePath}`);
  }
  const text = fs.readFileSync(filePath, "utf8");
  if (
    text.length < 10_000 ||
    !text.includes("Version 2.0, January 2004") ||
    !text.includes("TERMS AND CONDITIONS FOR USE, REPRODUCTION, AND DISTRIBUTION") ||
    !text.includes("END OF TERMS AND CONDITIONS")
  ) {
    throw new Error(`License file ${filePath} is truncated or not the complete Apache-2.0 full text (${text.length} chars).`);
  }
  return text.length;
}

function writeLicenseAndIntegrityFiles(manifest, installedVersion, modelInfo, faceModelInfo, wasmFiles) {
  const bundledFullApachePath = path.join(__dirname, "licenses", "APACHE-2.0.txt");
  const pkgLicensePath = path.join(pkgDir, "LICENSE");
  let copiedFull = false;
  if (fs.existsSync(pkgLicensePath)) {
    try {
      verifyFullApache2LicenseFile(pkgLicensePath);
      fs.copyFileSync(pkgLicensePath, licenseDest);
      copiedFull = true;
    } catch {
      copiedFull = false;
    }
  }
  if (!copiedFull) {
    verifyFullApache2LicenseFile(bundledFullApachePath);
    fs.copyFileSync(bundledFullApachePath, licenseDest);
  }
  verifyFullApache2LicenseFile(licenseDest);

  const noticeLines = [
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
  ];
  if (manifest.faceModel && faceModelInfo) {
    noticeLines.push(
      `3. MediaPipe ${manifest.faceModel.id} (version ${manifest.faceModel.version}, ${manifest.faceModel.precision})`,
      `   Source: ${manifest.faceModel.url}`,
      `   Size:   ${faceModelInfo.bytes} bytes`,
      `   SHA256: ${faceModelInfo.sha256}`,
      "   License: Apache-2.0 (see LICENSE.txt)",
      ""
    );
  }
  noticeLines.push(
    "All files in this directory are bundled locally at build time so MeetDX",
    "executes AI segmentation and face landmarking 100% on-device with zero runtime CDN calls.",
    ""
  );
  fs.writeFileSync(noticeDest, noticeLines.join("\n"), "utf8");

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
    ...(manifest.faceModel && faceModelInfo
      ? {
          faceModel: {
            id: manifest.faceModel.id,
            version: manifest.faceModel.version,
            precision: manifest.faceModel.precision,
            url: manifest.faceModel.url,
            bytes: faceModelInfo.bytes,
            sha256: faceModelInfo.sha256,
            sha256VerifiedAgainstPin: faceModelInfo.sha256VerifiedAgainstPin,
            license: manifest.faceModel.license,
          },
        }
      : {}),
    wasmFiles,
  };
  fs.writeFileSync(integrityDest, JSON.stringify(integrityRecord, null, 2) + "\n", "utf8");
}

async function main() {
  const manifest = loadModelManifest();
  if (!manifest.faceModel) {
    throw new Error("Model manifest is missing required faceModel entry for v0.8.4+.");
  }
  const installedVersion = verifyInstalledRuntimeVersion(manifest);
  const wasmFiles = copyWasmAssets();
  const modelInfo = await ensureVerifiedFile(
    manifest.model,
    modelDest,
    verifyModelBufferIntegrity,
    "Selfie Segmenter (.tflite)"
  );
  const faceModelInfo = await ensureVerifiedFile(
    manifest.faceModel,
    faceModelDest,
    verifyTaskModelBufferIntegrity,
    "Face Landmarker (.task)"
  );
  writeLicenseAndIntegrityFiles(manifest, installedVersion, modelInfo, faceModelInfo, wasmFiles);
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error(`[prepare:models] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
