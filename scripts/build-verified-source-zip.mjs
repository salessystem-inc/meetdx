#!/usr/bin/env node
/**
 * P2-05 (v0.5.16): Builds & self-verifies the deliverable `MeetDX_v<version>_Source.zip`
 * directly from the verified Git HEAD tree (guaranteeing `package-lock.json` and 100%
 * file/hash parity with GitHub).
 */
import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const rootDir = process.cwd();
const args = process.argv.slice(2);
let outDir = rootDir;
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--out-dir" && i + 1 < args.length) {
    outDir = path.resolve(args[++i]);
  }
}

const pkg = JSON.parse(fs.readFileSync(path.join(rootDir, "package.json"), "utf8"));
const ver = String(pkg.version || "").trim();
if (!ver) {
  throw new Error("Could not determine version from package.json.");
}

const verifier = path.join(rootDir, "scripts", "verify-release-metadata.mjs");
execFileSync(process.execPath, [verifier, "--tag", `v${ver}`, "--check-tree", "--check-lockfile"], {
  cwd: rootDir,
  stdio: "inherit",
});

fs.mkdirSync(outDir, { recursive: true });
const zipName = `MeetDX_v${ver}_Source.zip`;
const zipPath = path.join(outDir, zipName);
const prefix = `MeetDX_v${ver}/`;

execFileSync("git", ["archive", "--format=zip", `--prefix=${prefix}`, "-o", zipPath, "HEAD"], {
  cwd: rootDir,
  stdio: "inherit",
});

execFileSync(process.execPath, [verifier, "--safety-only", "--check-zip", zipPath], {
  cwd: rootDir,
  stdio: "inherit",
});

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "meetdx-zip-verify-"));
try {
  const pkgTxt = execFileSync("git", ["show", "HEAD:package.json"], { cwd: rootDir, encoding: "utf8" });
  const lockTxt = execFileSync("git", ["show", "HEAD:package-lock.json"], { cwd: rootDir, encoding: "utf8" });
  fs.writeFileSync(path.join(tmpDir, "package.json"), pkgTxt, "utf8");
  fs.writeFileSync(path.join(tmpDir, "package-lock.json"), lockTxt, "utf8");
  execFileSync(process.execPath, [verifier, "--root", tmpDir, "--safety-only", "--check-lockfile"], {
    cwd: rootDir,
    stdio: "inherit",
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}

const zipBytes = fs.readFileSync(zipPath);
const sha256 = crypto.createHash("sha256").update(zipBytes).digest("hex");
console.log(`[OK] Verified deliverable source archive: ${zipPath}`);
console.log(`     Size   : ${zipBytes.length} bytes`);
console.log(`     SHA256 : ${sha256}`);
