#!/usr/bin/env node
/**
 * P2-03 (v0.5.19): Builds & exhaustively self-verifies the official `MeetDX_v<version>_Source.zip`
 * directly from the verified Git `HEAD` commit tree (including `package-lock.json`).
 *
 * Verification gates enforced BEFORE succeeding:
 *  1. Verifies repository metadata, tracked tree, and `package-lock.json` (`--check-tree --check-lockfile`).
 *  2. Generates `MeetDX_v<version>_Source.zip` via `git archive --format=zip --prefix=MeetDX_v<ver>/ HEAD`.
 *  3. Runs `verify-release-metadata.mjs --safety-only --check-zip <zip>` on the ACTUAL generated ZIP.
 *  4. Extracts the ACTUAL generated ZIP into a fresh empty temp directory (pure Node, cross-platform).
 *  5. Verifies 100% file-set and byte-for-byte Git blob SHA-1 equality between every extracted file
 *     and `git ls-tree -r HEAD`.
 *  6. Runs `verify-release-metadata.mjs --root <extractedDir> --safety-only --check-lockfile`.
 *  7. When `--verify-npm-ci` is specified, runs `npm ci --ignore-scripts` inside the freshly extracted
 *     directory to prove reproducible dependency installation directly from the deliverable ZIP.
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";

const args = process.argv.slice(2);
let rootDir = process.cwd();
let outDir = "";
let verifyNpmCi = false;
let safetyOnly = false;

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--root" && i + 1 < args.length) rootDir = path.resolve(args[++i]);
  else if (a === "--out-dir" && i + 1 < args.length) outDir = path.resolve(args[++i]);
  else if (a === "--verify-npm-ci") verifyNpmCi = true;
  else if (a === "--safety-only") safetyOnly = true;
}
if (!outDir) outDir = rootDir;

function gitBlobSha1(buf) {
  const header = Buffer.from(`blob ${buf.length}\0`, "utf8");
  return crypto.createHash("sha1").update(header).update(buf).digest("hex");
}

function extractZipPureNode(zipBuf, destDir) {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i -= 1) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive: EOCD header not found.");
  }
  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  const extractedFiles = [];

  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (zipBuf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error("Invalid ZIP central directory signature.");
    }
    const compressionMethod = zipBuf.readUInt16LE(cdOffset + 10);
    const compressedSize = zipBuf.readUInt32LE(cdOffset + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cdOffset + 24);
    const nameLen = zipBuf.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuf.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cdOffset + 42);
    const name = zipBuf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString("utf8");
    cdOffset += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (name.includes("..") || name.startsWith("/") || name.startsWith("\\")) {
      throw new Error(`Unsafe ZIP entry path: ${name}`);
    }

    const lh = localHeaderOffset;
    if (zipBuf.readUInt32LE(lh) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for ${name}.`);
    }
    const lhNameLen = zipBuf.readUInt16LE(lh + 26);
    const lhExtraLen = zipBuf.readUInt16LE(lh + 28);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const raw = zipBuf.subarray(dataStart, dataStart + compressedSize);
    let data;
    if (compressionMethod === 0) {
      data = raw;
    } else if (compressionMethod === 8) {
      data = zlib.inflateRawSync(raw);
    } else {
      throw new Error(`Unsupported ZIP compression method ${compressionMethod} for ${name}.`);
    }
    if (data.length !== uncompressedSize) {
      throw new Error(`Uncompressed size mismatch for ${name}: expected ${uncompressedSize}, got ${data.length}.`);
    }

    const outPath = path.join(destDir, name);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, data);
    extractedFiles.push({ name, data });
  }
  return extractedFiles;
}

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const ver = String(pkg.version || "").trim();
if (!ver) {
  throw new Error("Could not determine version from package.json.");
}

const verifier = path.resolve(
  path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")),
  "verify-release-metadata.mjs"
);

// Gate 1: Verify repo metadata / tracked tree / lockfile before archiving
const preArgs = safetyOnly
  ? [verifier, "--root", rootDir, "--safety-only", "--check-tree", "--check-lockfile"]
  : [verifier, "--root", rootDir, "--tag", `v${ver}`, "--check-tree", "--check-lockfile"];
execFileSync(process.execPath, preArgs, { cwd: rootDir, stdio: "inherit" });

fs.mkdirSync(outDir, { recursive: true });
const zipName = `MeetDX_v${ver}_Source.zip`;
const zipPath = path.join(outDir, zipName);
const prefix = `MeetDX_v${ver}/`;

// Gate 2: Build archive strictly from Git HEAD tree (zero untracked/stray local files, lockfile included)
execFileSync("git", ["archive", "--format=zip", `--prefix=${prefix}`, "-o", zipPath, "HEAD"], {
  cwd: rootDir,
  stdio: "inherit",
});

// Gate 3: Run --check-zip on the ACTUAL generated ZIP
execFileSync(process.execPath, [verifier, "--safety-only", "--check-zip", zipPath], {
  cwd: rootDir,
  stdio: "inherit",
});

// Gate 4 & 5: Extract ACTUAL ZIP into clean temp dir and verify 100% file-set & Git blob SHA-1 parity with HEAD
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meetdx-source-zip-audit-"));
try {
  const zipBuf = fs.readFileSync(zipPath);
  const extracted = extractZipPureNode(zipBuf, tmpDir);

  const headTreeRaw = execFileSync("git", ["-c", "core.quotepath=false", "ls-tree", "-r", "HEAD"], {
    cwd: rootDir,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const headBlobs = new Map();
  for (const line of headTreeRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = line.match(/^\d+\s+blob\s+([0-9a-f]{40})\t(.+)$/);
    if (!m) continue;
    headBlobs.set(m[2].replace(/\\/g, "/"), m[1]);
  }

  const seenPaths = new Set();
  for (const item of extracted) {
    if (!item.name.startsWith(prefix)) {
      throw new Error(`Unexpected ZIP entry prefix (expected ${prefix}): ${item.name}`);
    }
    const rel = item.name.slice(prefix.length);
    seenPaths.add(rel);
    const expectedBlob = headBlobs.get(rel);
    if (!expectedBlob) {
      throw new Error(`Unexpected file in source ZIP not present in Git HEAD: ${rel}`);
    }
    const actualBlob = gitBlobSha1(item.data);
    if (actualBlob !== expectedBlob) {
      throw new Error(`Git HEAD blob mismatch for ${rel}: expected ${expectedBlob}, got ${actualBlob}`);
    }
  }
  for (const expectedRel of headBlobs.keys()) {
    if (!seenPaths.has(expectedRel)) {
      throw new Error(`Missing Git HEAD file in source ZIP: ${expectedRel}`);
    }
  }
  if (!seenPaths.has("package-lock.json")) {
    throw new Error("Required package-lock.json missing from extracted source ZIP!");
  }
  console.log(`[OK] Verified 100% Git HEAD parity across all ${headBlobs.size} files in ${zipName}.`);

  // Gate 6: Verify --check-lockfile on freshly extracted directory
  const extractedRoot = path.join(tmpDir, `MeetDX_v${ver}`);
  execFileSync(process.execPath, [verifier, "--root", extractedRoot, "--safety-only", "--check-lockfile"], {
    cwd: rootDir,
    stdio: "inherit",
  });

  // Gate 7: Optionally prove reproducible `npm ci` directly inside the freshly extracted ZIP!
  if (verifyNpmCi) {
    console.log(`[VERIFY] Running "npm ci --ignore-scripts" inside freshly extracted ${zipName}...`);
    const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
    execFileSync(npmBin, ["ci", "--ignore-scripts"], {
      cwd: extractedRoot,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    console.log(`[OK] Reproducible "npm ci --ignore-scripts" succeeded directly from extracted ${zipName}!`);
  }

  const sha256 = crypto.createHash("sha256").update(zipBuf).digest("hex");
  console.log(`[OK] Verified deliverable source archive: ${zipPath}`);
  console.log(`     Files  : ${headBlobs.size}`);
  console.log(`     Size   : ${zipBuf.length} bytes`);
  console.log(`     SHA256 : ${sha256}`);
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
