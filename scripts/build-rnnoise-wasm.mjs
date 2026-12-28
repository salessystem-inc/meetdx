#!/usr/bin/env node
/**
 * MeetDX v0.8.4 — Reproducible Pure-Rust RNNoise WASM Builder & Live Smoke Verifier
 *
 * Compiles `crates/meetdx-rnnoise-wasm` (using `nnnoiseless`, BSD-3-Clause port of Xiph RNNoise)
 * to standalone `wasm32-unknown-unknown`, stages `public/models/audio/rnnoise.wasm` + attribution
 * files, and verifies via LIVE Node WebAssembly.instantiate():
 *   1. Valid `\0asm` header & size bounds
 *   2. ZERO external WASM imports (no WASI, no Emscripten glue, no `_initialize` required)
 *   3. Exact exported ABI (`memory`, `malloc`, `free`, `rnnoise_get_frame_size`, `rnnoise_create`, `rnnoise_process_frame`, `rnnoise_destroy`)
 *   4. Real 480-sample denoising achieves >= 6 dB stationary noise attenuation
 */
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const outDir = path.join(repoRoot, "public", "models", "audio");
const wasmDest = path.join(outDir, "rnnoise.wasm");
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

export async function verifyCompiledRnnoiseWasm(wasmBytes) {
  if (!Buffer.isBuffer(wasmBytes) || wasmBytes.byteLength < 10_000) {
    throw new Error(`Invalid RNNoise WASM size: ${wasmBytes?.byteLength ?? 0} bytes`);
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

  let seed = 0x12345678 >>> 0;
  let lp = 0;
  let inEnergy = 0;
  let outEnergy = 0;
  const frameIn = new Float32Array(frameSize);
  // 120 frames (1.2s): 60 frames GRU warmup + 60 frames steady-state stationary fan-noise measurement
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

  exp.rnnoise_free(inPtr);
  exp.rnnoise_free(outPtr);
  exp.rnnoise_destroy(state);

  const attenuationDb = 10 * Math.log10(inEnergy / Math.max(1e-9, outEnergy));
  if (!Number.isFinite(attenuationDb) || attenuationDb < 6.0) {
    throw new Error(
      `RNNoise WASM live denoising smoke test failed: attenuation=${attenuationDb.toFixed(2)} dB (< 6.0 dB target).`
    );
  }

  return {
    bytes: wasmBytes.byteLength,
    sha256: computeSha256(wasmBytes),
    frameSize,
    importCount: imports.length,
    smokeNoiseAttenuationDb: Math.round(attenuationDb * 100) / 100,
  };
}

async function main() {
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
  const verified = await verifyCompiledRnnoiseWasm(wasmBytes);

  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(wasmDest, wasmBytes);

  const noticeText = [
    "MeetDX On-Device Audio Noise Suppression Notice",
    "===============================================",
    "",
    "Component: meetdx-rnnoise-wasm (compiled to models/audio/rnnoise.wasm)",
    "Upstream Engine: nnnoiseless (pure-Rust port of Xiph.Org RNNoise)",
    "SPDX-License-Identifier: BSD-3-Clause",
    "Upstream References:",
    "  - https://github.com/jneem/nnnoiseless",
    "  - https://github.com/xiph/rnnoise",
    "",
    `Artifact Size  : ${verified.bytes} bytes`,
    `Artifact SHA256: ${verified.sha256}`,
    `Frame Size     : ${verified.frameSize} samples @ 48000 Hz`,
    `WASM Imports   : ${verified.importCount} (standalone zero-import AudioWorklet module)`,
    `Smoke Denoise  : ${verified.smokeNoiseAttenuationDb} dB stationary broadband attenuation`,
    "",
    "Compiled locally at build time so MeetDX runs strong noise suppression 100% on-device",
    "with zero external network fetches.",
    "",
  ].join("\n");
  fs.writeFileSync(noticeDest, noticeText, "utf8");

  const integrityRecord = {
    schemaVersion: 1,
    component: "meetdx-rnnoise-wasm",
    upstreamCrate: "nnnoiseless",
    upstreamAlgorithm: "Xiph RNNoise",
    license: "BSD-3-Clause",
    wasmFile: "models/audio/rnnoise.wasm",
    workletFile: "worklets/mdxa-rnnoise-processor.js",
    bytes: verified.bytes,
    sha256: verified.sha256,
    frameSize: verified.frameSize,
    importCount: verified.importCount,
    smokeNoiseAttenuationDb: verified.smokeNoiseAttenuationDb,
  };
  fs.writeFileSync(integrityDest, JSON.stringify(integrityRecord, null, 2) + "\n", "utf8");

  console.log(
    `[build:rnnoise:wasm] Staged & verified ${wasmDest} (${verified.bytes} bytes, sha256=${verified.sha256}, smoke=${verified.smokeNoiseAttenuationDb} dB)`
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
