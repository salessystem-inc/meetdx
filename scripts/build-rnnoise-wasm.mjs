#!/usr/bin/env node
/**
 * MeetDX v0.8.8 — Reproducible Pure-Rust RNNoise WASM Builder, License & Live Smoke Verifier
 *
 * Compiles `crates/meetdx-rnnoise-wasm` (`nnnoiseless` v0.5.2, BSD-3-Clause port of Xiph RNNoise)
 * to standalone `wasm32-unknown-unknown`, stages:
 *   - `public/models/audio/rnnoise.wasm`
 *   - `public/models/audio/LICENSE.txt` (full verbatim upstream COPYING with copyright holders, conditions & disclaimer)
 *   - `public/models/audio/NOTICE.txt`
 *   - `public/models/audio/AUDIO_INTEGRITY.json`
 * Verifies:
 *   1. Valid `\0asm` header & `maxExpectedBytes` size budget from `scripts/audio-assets-manifest.json`
 *   2. ZERO external WASM imports
 *   3. Exact exported ABI including `rnnoise_reset` (A87-01)
 *   4. Dual noise benchmark (stationary fan noise >= 6.0 dB + legacy 40-frame white-noise logged separately)
 *   5. `rnnoise_reset` zero-residual check (0.0 peak on 100 ms silence after 1.0 s voiced signal)
 *   6. Full BSD-3-Clause upstream COPYING text verification (R87-01)
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const manifestPath = path.join(__dirname, "audio-assets-manifest.json");
const bundledBsd3Path = path.join(__dirname, "licenses", "NNNOISELESS-BSD-3-CLAUSE.txt");
const outDir = path.join(repoRoot, "public", "models", "audio");
const wasmDest = path.join(outDir, "rnnoise.wasm");
const licenseDest = path.join(outDir, "LICENSE.txt");
const noticeDest = path.join(outDir, "NOTICE.txt");
const integrityDest = path.join(outDir, "AUDIO_INTEGRITY.json");

function computeSha256(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function resolveCargoTargetDir() {
  const out = execFileSync("cargo", ["metadata", "--format-version", "1", "--no-deps"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  const meta = JSON.parse(out);
  return meta.target_directory;
}

/**
 * R87-01 (v0.8.8): Verifies complete upstream nnnoiseless v0.5.2 BSD-3-Clause COPYING text
 * (copyright holders, redistribution conditions, and full warranty disclaimer).
 */
export function verifyFullBsd3LicenseFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Missing BSD-3-Clause full license file: ${filePath}`);
  }
  const text = fs.readFileSync(filePath, "utf8");
  const requiredPhrases = [
    "Copyright (c) 2020, Joe Neeman",
    "Copyright (c) 2017, Mozilla",
    "Copyright (c) 2007-2017, Jean-Marc Valin",
    "Copyright (c) 2005-2017, Xiph.Org Foundation",
    "Copyright (c) 2003-2004, Mark Borgerding",
    "Redistribution and use in source and binary forms, with or without",
    "Redistributions in binary form must reproduce the above copyright",
    "THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS",
    "THEORY OF LIABILITY",
  ];
  for (const phrase of requiredPhrases) {
    if (!text.includes(phrase)) {
      throw new Error(`BSD-3-Clause license file ${filePath} is missing required text: "${phrase}"`);
    }
  }
  return text.length;
}

export async function verifyCompiledRnnoiseWasm(wasmBytes, options = {}) {
  const maxExpectedBytes = options.maxExpectedBytes ?? 4_194_304;
  if (!Buffer.isBuffer(wasmBytes) || wasmBytes.byteLength < 10_000) {
    throw new Error(`Invalid RNNoise WASM size: ${wasmBytes?.byteLength ?? 0} bytes`);
  }
  if (wasmBytes.byteLength > maxExpectedBytes) {
    throw new Error(
      `RNNoise WASM exceeds maxExpectedBytes size budget: ${wasmBytes.byteLength} > ${maxExpectedBytes} bytes.`
    );
  }
  if (wasmBytes[0] !== 0x00 || wasmBytes[1] !== 0x61 || wasmBytes[2] !== 0x73 || wasmBytes[3] !== 0x6d) {
    throw new Error("RNNoise binary failed \\0asm WebAssembly header check.");
  }

  const mod = await WebAssembly.compile(wasmBytes);
  const imports = WebAssembly.Module.imports(mod);
  if (imports.length !== 0) {
    throw new Error(
      `RNNoise WASM must have ZERO external imports for AudioWorklet portability, found ${imports.length}: ${imports.map((i) => `${i.module}.${i.name}`).join(", ")}`
    );
  }

  const instance = await WebAssembly.instantiate(mod, {});
  const exp = instance.exports;
  for (const fn of [
    "rnnoise_get_frame_size",
    "rnnoise_create",
    "rnnoise_reset",
    "rnnoise_destroy",
    "rnnoise_process_frame",
    "rnnoise_alloc",
    "rnnoise_free",
  ]) {
    if (typeof exp[fn] !== "function") {
      throw new Error(`RNNoise WASM missing required exported function: ${fn}`);
    }
  }
  if (!(exp.memory instanceof WebAssembly.Memory)) {
    throw new Error("RNNoise WASM missing exported WebAssembly.Memory.");
  }

  const frameSize = Number(exp.rnnoise_get_frame_size());
  if (frameSize !== 480) {
    throw new Error(`Unexpected RNNoise frame size: expected 480, got ${frameSize}`);
  }

  const state = exp.rnnoise_create(0);
  const inPtr = exp.rnnoise_alloc(frameSize * 4);
  const outPtr = exp.rnnoise_alloc(frameSize * 4);
  if (!state || !inPtr || !outPtr) {
    throw new Error("RNNoise WASM allocation or state creation returned null pointer.");
  }

  // 1. Primary stationary fan-noise fixture (120 frames: 60 warmup + 60 measured, >= 6.0 dB target)
  let seed = 0x12345678 >>> 0;
  let lp = 0;
  let inEnergy = 0;
  let outEnergy = 0;
  const frameIn = new Float32Array(frameSize);
  for (let f = 0; f < 120; f += 1) {
    for (let i = 0; i < frameSize; i += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const unit = ((seed >>> 8) / 16777216) * 2 - 1;
      lp = lp * 0.85 + unit * 0.15;
      frameIn[i] = lp * 6000;
    }
    new Float32Array(exp.memory.buffer, inPtr, frameSize).set(frameIn);
    exp.rnnoise_process_frame(state, outPtr, inPtr);
    if (f >= 60) {
      const outView = new Float32Array(exp.memory.buffer, outPtr, frameSize);
      for (let i = 0; i < frameSize; i += 1) {
        inEnergy += frameIn[i] * frameIn[i];
        outEnergy += outView[i] * outView[i];
      }
    }
  }
  const fanAttenuationDb = 10 * Math.log10(inEnergy / Math.max(1e-9, outEnergy));
  if (!Number.isFinite(fanAttenuationDb) || fanAttenuationDb < 6.0) {
    throw new Error(
      `RNNoise WASM live denoising smoke test failed: fanAttenuation=${fanAttenuationDb.toFixed(2)} dB (< 6.0 dB target).`
    );
  }

  // 2. Legacy 40-frame uniform white-noise reference benchmark (recorded separately, NOT conflated with fan fixture!)
  exp.rnnoise_reset(state);
  let wSeed = 0x12345678 >>> 0;
  let wInE = 0;
  let wOutE = 0;
  for (let f = 0; f < 40; f += 1) {
    for (let i = 0; i < frameSize; i += 1) {
      wSeed = (Math.imul(wSeed, 1664525) + 1013904223) >>> 0;
      frameIn[i] = (((wSeed >>> 8) / 16777216) * 2 - 1) * 1600;
    }
    new Float32Array(exp.memory.buffer, inPtr, frameSize).set(frameIn);
    exp.rnnoise_process_frame(state, outPtr, inPtr);
    if (f >= 15) {
      const outView = new Float32Array(exp.memory.buffer, outPtr, frameSize);
      for (let i = 0; i < frameSize; i += 1) {
        wInE += frameIn[i] * frameIn[i];
        wOutE += outView[i] * outView[i];
      }
    }
  }
  const legacyWhiteAttenuationDb = 10 * Math.log10(wInE / Math.max(1e-9, wOutE));

  // 3. A87-01 live check: 1.0 s voiced signal -> rnnoise_reset -> 100 ms silence MUST output strictly 0.0!
  exp.rnnoise_reset(state);
  for (let f = 0; f < 100; f += 1) {
    for (let i = 0; i < frameSize; i += 1) {
      const t = (f * frameSize + i) / 48_000;
      frameIn[i] =
        (Math.sin(2 * Math.PI * 180 * t) * 0.5 +
          Math.sin(2 * Math.PI * 360 * t) * 0.3 +
          Math.sin(2 * Math.PI * 720 * t) * 0.15) *
        12_000;
    }
    new Float32Array(exp.memory.buffer, inPtr, frameSize).set(frameIn);
    exp.rnnoise_process_frame(state, outPtr, inPtr);
  }
  exp.rnnoise_reset(state);
  frameIn.fill(0);
  let postResetPeak = 0;
  for (let f = 0; f < 10; f += 1) {
    new Float32Array(exp.memory.buffer, inPtr, frameSize).set(frameIn);
    exp.rnnoise_process_frame(state, outPtr, inPtr);
    const outView = new Float32Array(exp.memory.buffer, outPtr, frameSize);
    for (let i = 0; i < frameSize; i += 1) {
      const a = Math.abs(outView[i]);
      if (a > postResetPeak) postResetPeak = a;
    }
  }
  if (postResetPeak !== 0) {
    throw new Error(`RNNoise WASM rnnoise_reset failed zero-residual check: peak=${postResetPeak}`);
  }

  exp.rnnoise_free(inPtr);
  exp.rnnoise_free(outPtr);
  exp.rnnoise_destroy(state);

  return {
    bytes: wasmBytes.byteLength,
    sha256: computeSha256(wasmBytes),
    frameSize,
    importCount: imports.length,
    smokeNoiseAttenuationDb: Math.round(fanAttenuationDb * 100) / 100,
    legacyWhiteNoiseAttenuationDb: Math.round(legacyWhiteAttenuationDb * 100) / 100,
    postResetSilencePeak: postResetPeak,
  };
}

async function main() {
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const maxExpectedBytes = manifest?.rnnoise?.maxExpectedBytes ?? 4_194_304;

  verifyFullBsd3LicenseFile(bundledBsd3Path);

  console.log("[build:rnnoise:wasm] Compiling crates/meetdx-rnnoise-wasm (wasm32-unknown-unknown --release)...");
  execFileSync(
    "cargo",
    ["build", "-p", "meetdx-rnnoise-wasm", "--target", "wasm32-unknown-unknown", "--release"],
    { cwd: repoRoot, stdio: "inherit" }
  );

  const targetDir = resolveCargoTargetDir();
  const builtWasmPath = path.join(targetDir, "wasm32-unknown-unknown", "release", "meetdx_rnnoise_wasm.wasm");
  if (!fs.existsSync(builtWasmPath)) {
    throw new Error(`Expected compiled RNNoise WASM not found at ${builtWasmPath}`);
  }

  const wasmBytes = fs.readFileSync(builtWasmPath);
  const verified = await verifyCompiledRnnoiseWasm(wasmBytes, { maxExpectedBytes });

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(wasmDest, wasmBytes);
  fs.copyFileSync(bundledBsd3Path, licenseDest);
  verifyFullBsd3LicenseFile(licenseDest);

  const noticeText = [
    "MeetDX On-Device Audio Noise Suppression Notice",
    "===============================================",
    "",
    "Component      : meetdx-rnnoise-wasm (compiled to models/audio/rnnoise.wasm)",
    "Upstream Crate : nnnoiseless 0.5.2 (pure-Rust port of Xiph.Org RNNoise)",
    "Upstream Commit: 924a2dd143ccad7bce9e5bda061b60ca32911a67",
    "License        : BSD-3-Clause (see full verbatim COPYING text in LICENSE.txt)",
    "Upstream URLs  :",
    "  - https://github.com/jneem/nnnoiseless",
    "  - https://github.com/xiph/rnnoise",
    "",
    `Artifact Size  : ${verified.bytes} bytes (budget <= ${maxExpectedBytes} bytes)`,
    `Artifact SHA256: ${verified.sha256}`,
    `Frame Size     : ${verified.frameSize} samples @ 48000 Hz`,
    `WASM Imports   : ${verified.importCount} (standalone zero-import AudioWorklet module)`,
    `Smoke (Fan LP) : ${verified.smokeNoiseAttenuationDb} dB (120 frames, 60 warmup + 60 measured)`,
    `Ref (White 40f): ${verified.legacyWhiteNoiseAttenuationDb} dB (40 frames, 15 warmup + 25 measured, distinct input condition)`,
    `Reset Residual : ${verified.postResetSilencePeak} (100 ms silence after 1.0 s voiced signal + rnnoise_reset)`,
    "",
    "Compiled locally at build time so MeetDX runs strong noise suppression 100% on-device",
    "with zero external network fetches.",
    "",
  ].join("\n");
  fs.writeFileSync(noticeDest, noticeText, "utf8");

  const integrityRecord = {
    schemaVersion: 2,
    component: "meetdx-rnnoise-wasm",
    upstreamCrate: "nnnoiseless",
    upstreamVersion: "0.5.2",
    upstreamCommit: "924a2dd143ccad7bce9e5bda061b60ca32911a67",
    upstreamAlgorithm: "Xiph RNNoise",
    license: "BSD-3-Clause",
    licenseFile: "models/audio/LICENSE.txt",
    wasmFile: "models/audio/rnnoise.wasm",
    workletFile: "worklets/mdxa-rnnoise-processor.js",
    bytes: verified.bytes,
    maxExpectedBytes,
    sha256: verified.sha256,
    frameSize: verified.frameSize,
    importCount: verified.importCount,
    smokeNoiseAttenuationDb: verified.smokeNoiseAttenuationDb,
    legacyWhiteNoiseAttenuationDb: verified.legacyWhiteNoiseAttenuationDb,
    postResetSilencePeak: verified.postResetSilencePeak,
  };
  fs.writeFileSync(integrityDest, JSON.stringify(integrityRecord, null, 2) + "\n", "utf8");

  console.log(
    `[build:rnnoise:wasm] Staged & verified ${wasmDest} + ${licenseDest} (${verified.bytes} bytes, sha256=${verified.sha256}, fan=${verified.smokeNoiseAttenuationDb} dB, white40=${verified.legacyWhiteNoiseAttenuationDb} dB, postResetPeak=${verified.postResetSilencePeak})`
  );
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  main().catch((err) => {
    console.error(`[build:rnnoise:wasm] ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
