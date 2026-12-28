#!/usr/bin/env node
/**
 * P1-01 (v0.3.0) Regression Test Suite for verify-release-metadata.mjs
 * Uses only synthetic dummy fixtures in an isolated temp git repository (zero real secrets).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const verifierScript = path.resolve(process.cwd(), "scripts/verify-release-metadata.mjs");
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meetdx-safety-test-"));

function runGit(args) {
  return execFileSync("git", args, { cwd: tmpDir, encoding: "utf8" });
}

function runVerifier(extraArgs) {
  try {
    const out = execFileSync(
      process.execPath,
      [verifierScript, "--root", tmpDir, "--safety-only", ...extraArgs],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    return { ok: true, output: out };
  } catch (err) {
    return {
      ok: false,
      output: `${err.stdout ?? ""}\n${err.stderr ?? ""}`,
    };
  }
}

try {
  runGit(["init"]);
  runGit(["config", "user.email", "test@meetdx.local"]);
  runGit(["config", "user.name", "MeetDX CI Test"]);

  // 1. Legitimate repository files (including server-php/data/.htaccess) MUST PASS!
  fs.mkdirSync(path.join(tmpDir, "server-php/data"), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, "src"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, "server-php/data/.htaccess"), "Require all denied\n");
  fs.writeFileSync(path.join(tmpDir, "src/index.ts"), "export const ok = true;\n");
  fs.copyFileSync(path.join(process.cwd(), ".gitignore"), path.join(tmpDir, ".gitignore"));

  runGit(["add", ".gitignore", "server-php/data/.htaccess", "src/index.ts"]);
  const okStaged = runVerifier(["--check-staged", "--check-tree"]);
  assert.equal(okStaged.ok, true, `Expected clean repo + server-php/data/.htaccess to pass: ${okStaged.output}`);
  runGit(["commit", "-m", "clean baseline"]);

  // 2. Portable runtime dummy files (`data/settings.json` & `data/downloads/fixture.txt`):
  //    (a) Ignored by .gitignore so `git status` does not expose them
  fs.mkdirSync(path.join(tmpDir, "data/downloads"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, "data/settings.json"), '{"display_name":"DummyUser"}\n');
  fs.writeFileSync(path.join(tmpDir, "data/downloads/fixture.txt"), "dummy received file\n");
  const cleanWithIgnored = runVerifier(["--check-secrets", "--check-tree"]);
  assert.equal(cleanWithIgnored.ok, true, "Ignored portable data/ files must stay out of git status");

  //    (b) Force-staged (`git add -f`) MUST BE REJECTED by BOTH --check-staged AND --check-tree!
  runGit(["add", "-f", "data/settings.json", "data/downloads/fixture.txt"]);
  const failStaged = runVerifier(["--check-staged"]);
  assert.equal(failStaged.ok, false, "Force-staged data/settings.json & data/downloads/fixture.txt MUST fail --check-staged");
  assert.match(failStaged.output, /data\/settings\.json/);
  assert.match(failStaged.output, /data\/downloads\/fixture\.txt/);

  const failTree = runVerifier(["--check-tree"]);
  assert.equal(failTree.ok, false, "Force-staged data/ files MUST fail --check-tree");

  //    (c) If committed in history and later deleted, --check-history MUST STILL DETECT the historical leak!
  runGit(["commit", "-m", "accidental leak commit"]);
  runGit(["rm", "data/settings.json", "data/downloads/fixture.txt"]);
  runGit(["commit", "-m", "delete leaked files"]);

  const treeCleanAgain = runVerifier(["--check-tree"]);
  assert.equal(treeCleanAgain.ok, true, "HEAD tree is clean after removal");

  const failHist = runVerifier(["--check-history"]);
  assert.equal(failHist.ok, false, "Historical leak in git log MUST be detected by --check-history");
  assert.match(failHist.output, /data\/settings\.json/);

  // 3. Unexpected directory outside repository allowlist MUST BE REJECTED!
  fs.mkdirSync(path.join(tmpDir, "unexpected_dir"), { recursive: true });
  fs.writeFileSync(path.join(tmpDir, "unexpected_dir/notes.txt"), "stray file\n");
  const failAllowlist = runVerifier(["--check-secrets"]);
  assert.equal(failAllowlist.ok, false, "Unexpected top-level directory MUST fail allowlist check");
  assert.match(failAllowlist.output, /outside repository allowlist/);

  // 4. P2-01 (v0.5.8): Verify pinned MediaPipe model manifest, mandatory SHA-256 pin & same-size TFL3 tamper rejection!
  const {
    computeSha256Hex,
    detectTaskBundleFormat,
    loadModelManifest,
    verifyModelBufferIntegrity,
  } = await import("./prepare-mediapipe-assets.mjs");
  const modelManifest = loadModelManifest();
  assert.equal(modelManifest.model.url.includes("/latest/"), false, "Model URL must NOT use /latest/");
  assert.equal(modelManifest.runtimePackage.version, "0.10.18", "MediaPipe runtime version must be pinned");
  assert.match(modelManifest.model.expectedSha256, /^[0-9a-f]{64}$/, "Model manifest MUST have a pinned 64-hex expectedSha256");
  assert.ok(modelManifest.faceModel, "Model manifest MUST define faceModel for v0.8.4+");
  assert.equal(modelManifest.faceModel.url.includes("/latest/"), false, "Face model URL must NOT use /latest/");
  assert.match(modelManifest.faceModel.expectedSha256, /^[0-9a-f]{64}$/, "Face model manifest MUST have a pinned 64-hex expectedSha256");

  // Manifest with expectedSha256: null MUST be rejected by loadModelManifest()
  const nullPinManifestPath = path.join(tmpDir, "null-pin-manifest.json");
  fs.writeFileSync(
    nullPinManifestPath,
    JSON.stringify({
      runtimePackage: { name: "@mediapipe/tasks-vision", version: "0.10.18" },
      model: { url: modelManifest.model.url, expectedBytes: 60_000, expectedSha256: null },
    })
  );
  assert.throws(
    () => loadModelManifest(nullPinManifestPath),
    /expectedSha256/,
    "Manifest with expectedSha256=null MUST be rejected"
  );

  const validDummyTflite = Buffer.alloc(60_000, 0x11);
  validDummyTflite[4] = 0x54;
  validDummyTflite[5] = 0x46;
  validDummyTflite[6] = 0x4c;
  validDummyTflite[7] = 0x33;
  const goodHash = computeSha256Hex(validDummyTflite);

  // Modified dummy with EXACT SAME size (60,000) and EXACT SAME TFL3 header!
  const tamperedSameSizeTflite = Buffer.from(validDummyTflite);
  tamperedSameSizeTflite[128] = 0x99;

  const verifiedOk = verifyModelBufferIntegrity(validDummyTflite, {
    expectedBytes: 60_000,
    expectedSha256: goodHash,
  });
  assert.equal(verifiedOk.sha256, goodHash);
  assert.equal(verifiedOk.sha256VerifiedAgainstPin, true);

  assert.throws(
    () => verifyModelBufferIntegrity(validDummyTflite, { expectedBytes: 60_000, expectedSha256: null }),
    /expectedSha256/,
    "verifyModelBufferIntegrity MUST reject expectedSha256=null"
  );
  assert.throws(
    () => verifyModelBufferIntegrity(tamperedSameSizeTflite, { expectedBytes: 60_000, expectedSha256: goodHash }),
    /SHA-256 integrity mismatch/,
    "Tampered same-size TFL3 model MUST abort build"
  );
  assert.throws(
    () => verifyModelBufferIntegrity(validDummyTflite, { expectedBytes: 60_001, expectedSha256: goodHash }),
    /byte-size mismatch/,
    "Model byte-size mismatch MUST abort build"
  );
  assert.throws(
    () => verifyModelBufferIntegrity(Buffer.from("not a tflite file"), { expectedBytes: 17, expectedSha256: goodHash }),
    /TFL3/,
    "Non-TFLite payload MUST abort build"
  );

  // Verify .task format detection supports ZIP, TFL3 FlatBuffer, and prepended-header embedded ZIP, while rejecting HTML
  const taskZipBuf = Buffer.alloc(120_000, 0x00);
  taskZipBuf.set([0x50, 0x4b, 0x03, 0x04], 0);
  assert.equal(detectTaskBundleFormat(taskZipBuf), "task_zip");
  const taskTfl3Buf = Buffer.alloc(120_000, 0x00);
  taskTfl3Buf.set([0x54, 0x46, 0x4c, 0x33], 4);
  assert.equal(detectTaskBundleFormat(taskTfl3Buf), "task_tflite_tfl3");
  const taskEmbeddedZipBuf = Buffer.alloc(120_000, 0x00);
  taskEmbeddedZipBuf.set([0x50, 0x4b, 0x03, 0x04], 1024);
  taskEmbeddedZipBuf.set([0x50, 0x4b, 0x05, 0x06], 119_978);
  assert.equal(detectTaskBundleFormat(taskEmbeddedZipBuf), "task_embedded_zip");
  assert.equal(detectTaskBundleFormat(Buffer.from("<html>404</html>".repeat(10_000))), null);

  // 5. P2-03 (v0.5.11): Verify full official Apache-2.0 license text & strict lockfile checks!
  const { verifyFullApache2LicenseFile } = await import("./prepare-mediapipe-assets.mjs");
  const apacheLen = verifyFullApache2LicenseFile(
    path.resolve(process.cwd(), "scripts/licenses/APACHE-2.0.txt")
  );
  assert.ok(apacheLen >= 10_000, `Expected full Apache-2.0 license (>= 10,000 chars), got ${apacheLen}`);
  const { verifyFullBsd3LicenseFile } = await import("./build-rnnoise-wasm.mjs");
  const bsd3Len = verifyFullBsd3LicenseFile(path.resolve(process.cwd(), "scripts/licenses/NNNOISELESS-BSD-3-CLAUSE.txt"));
  assert.ok(bsd3Len >= 1_500, `Expected full BSD-3-Clause COPYING (>= 1,500 chars), got ${bsd3Len}`);

  const realPkg = JSON.parse(fs.readFileSync(path.resolve(process.cwd(), "package.json"), "utf8"));
  fs.writeFileSync(path.join(tmpDir, "package.json"), JSON.stringify(realPkg, null, 2));

  const failMissingLock = runVerifier(["--check-lockfile"]);
  assert.equal(failMissingLock.ok, false, "Missing package-lock.json MUST fail --check-lockfile");
  assert.match(failMissingLock.output, /package-lock\.json is missing/);

  fs.writeFileSync(
    path.join(tmpDir, "package-lock.json"),
    JSON.stringify({
      name: realPkg.name,
      version: "0.0.1-stale",
      lockfileVersion: 3,
      packages: {
        "": {
          name: realPkg.name,
          version: "0.0.1-stale",
          dependencies: { ...realPkg.dependencies, "@mediapipe/tasks-vision": "0.10.0" },
          devDependencies: realPkg.devDependencies,
        },
        "node_modules/@mediapipe/tasks-vision": { version: "0.10.0" },
      },
    })
  );
  const failMismatchLock = runVerifier(["--check-lockfile"]);
  assert.equal(failMismatchLock.ok, false, "Mismatched package-lock.json MUST fail --check-lockfile");
  assert.match(failMismatchLock.output, /Version mismatch/);
  assert.match(failMismatchLock.output, /@mediapipe\/tasks-vision/);

  fs.writeFileSync(
    path.join(tmpDir, "package-lock.json"),
    JSON.stringify({
      name: realPkg.name,
      version: realPkg.version,
      lockfileVersion: 3,
      packages: {
        "": {
          name: realPkg.name,
          version: realPkg.version,
          dependencies: realPkg.dependencies,
          devDependencies: realPkg.devDependencies,
        },
        "node_modules/@mediapipe/tasks-vision": {
          version: realPkg.dependencies["@mediapipe/tasks-vision"],
        },
      },
    })
  );
  const passLock = runVerifier(["--check-lockfile"]);
  assert.equal(passLock.ok, true, `Expected valid package-lock.json to pass: ${passLock.output}`);

  // 6. P2-04 (v0.5.14): Verify --check-zip rejects missing or mismatched package-lock.json inside a source ZIP!
  const buildStoredZip = (fileMap) => {
    const localParts = [];
    const centralParts = [];
    let offset = 0;
    for (const [name, contentStr] of Object.entries(fileMap)) {
      const nameBuf = Buffer.from(name, "utf8");
      const dataBuf = Buffer.from(contentStr, "utf8");
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0);
      lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(0, 8);
      lh.writeUInt32LE(dataBuf.length, 18);
      lh.writeUInt32LE(dataBuf.length, 22);
      lh.writeUInt16LE(nameBuf.length, 26);
      localParts.push(lh, nameBuf, dataBuf);

      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt16LE(20, 4);
      cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0, 10);
      cd.writeUInt32LE(dataBuf.length, 20);
      cd.writeUInt32LE(dataBuf.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28);
      cd.writeUInt32LE(offset, 42);
      centralParts.push(cd, nameBuf);
      offset += lh.length + nameBuf.length + dataBuf.length;
    }
    const cdBuf = Buffer.concat(centralParts);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    const cnt = Object.keys(fileMap).length;
    eocd.writeUInt16LE(cnt, 8);
    eocd.writeUInt16LE(cnt, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...localParts, cdBuf, eocd]);
  };

  const zipMissingLock = path.join(tmpDir, "missing-lock.zip");
  fs.writeFileSync(zipMissingLock, buildStoredZip({ "MeetDX/package.json": JSON.stringify(realPkg) }));
  const resZipMissing = runVerifier(["--check-zip", zipMissingLock]);
  assert.equal(resZipMissing.ok, false, "Source ZIP missing package-lock.json MUST fail --check-zip");
  assert.match(resZipMissing.output, /package-lock\.json is missing inside source ZIP/);

  const zipMismatchLock = path.join(tmpDir, "mismatch-lock.zip");
  fs.writeFileSync(
    zipMismatchLock,
    buildStoredZip({
      "MeetDX/package.json": JSON.stringify(realPkg),
      "MeetDX/package-lock.json": JSON.stringify({
        name: realPkg.name,
        version: "0.0.1-wrong",
        lockfileVersion: 3,
        packages: { "": { name: realPkg.name, version: "0.0.1-wrong", dependencies: realPkg.dependencies, devDependencies: realPkg.devDependencies } },
      }),
    })
  );
  const resZipMismatch = runVerifier(["--check-zip", zipMismatchLock]);
  assert.equal(resZipMismatch.ok, false, "Source ZIP with mismatched package-lock.json MUST fail --check-zip");
  assert.match(resZipMismatch.output, /Version mismatch/);

  const zipValidLock = path.join(tmpDir, "valid-lock.zip");
  fs.writeFileSync(
    zipValidLock,
    buildStoredZip({
      "MeetDX/package.json": JSON.stringify(realPkg),
      "MeetDX/package-lock.json": JSON.stringify({
        name: realPkg.name,
        version: realPkg.version,
        lockfileVersion: 3,
        packages: {
          "": { name: realPkg.name, version: realPkg.version, dependencies: realPkg.dependencies, devDependencies: realPkg.devDependencies },
          "node_modules/@mediapipe/tasks-vision": { version: realPkg.dependencies["@mediapipe/tasks-vision"] },
        },
      }),
    })
  );
  const resZipValid = runVerifier(["--check-zip", zipValidLock]);
  assert.equal(resZipValid.ok, true, `Expected valid source ZIP with lockfile to pass: ${resZipValid.output}`);

  // 7. P2-03 (v0.5.19): End-to-end test of build-verified-source-zip.mjs on isolated Git repo!
  const builderScript = path.resolve(process.cwd(), "scripts/build-verified-source-zip.mjs");
  const cleanGitRepo = fs.mkdtempSync(path.join(os.tmpdir(), "meetdx-builder-e2e-"));
  const zipOutDir = path.join(tmpDir, "builder-out");
  try {
    execFileSync("git", ["init"], { cwd: cleanGitRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.email", "test@meetdx.local"], { cwd: cleanGitRepo, stdio: "ignore" });
    execFileSync("git", ["config", "user.name", "MeetDX Builder Test"], { cwd: cleanGitRepo, stdio: "ignore" });
    fs.mkdirSync(path.join(cleanGitRepo, "src"), { recursive: true });
    fs.writeFileSync(path.join(cleanGitRepo, "src/app.ts"), "export const v = 1;\n");
    fs.writeFileSync(path.join(cleanGitRepo, "package.json"), JSON.stringify(realPkg, null, 2));
    fs.writeFileSync(
      path.join(cleanGitRepo, "package-lock.json"),
      JSON.stringify({
        name: realPkg.name,
        version: realPkg.version,
        lockfileVersion: 3,
        packages: {
          "": {
            name: realPkg.name,
            version: realPkg.version,
            dependencies: realPkg.dependencies,
            devDependencies: realPkg.devDependencies,
          },
          "node_modules/@mediapipe/tasks-vision": {
            version: realPkg.dependencies["@mediapipe/tasks-vision"],
          },
        },
      })
    );
    execFileSync("git", ["add", "src/app.ts", "package.json", "package-lock.json"], { cwd: cleanGitRepo, stdio: "ignore" });
    execFileSync("git", ["commit", "-m", "clean lockfile snapshot"], { cwd: cleanGitRepo, stdio: "ignore" });

    const builderOut = execFileSync(
      process.execPath,
      [builderScript, "--root", cleanGitRepo, "--out-dir", zipOutDir, "--safety-only"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }
    );
    assert.match(builderOut, /Verified 100% Git HEAD parity/);
    const builtZip = path.join(zipOutDir, `MeetDX_v${realPkg.version}_Source.zip`);
    assert.equal(fs.existsSync(builtZip), true, "build-verified-source-zip.mjs must output versioned Source ZIP");
  } finally {
    fs.rmSync(cleanGitRepo, { recursive: true, force: true });
  }

  console.log("[PASS] All P1-01 safety, P2-01 model SHA-256, P2-03 lockfile/Apache-2.0/Source-ZIP-builder regression checks passed!");
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
