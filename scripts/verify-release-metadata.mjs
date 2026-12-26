#!/usr/bin/env node
/**
 * MeetDX Release Metadata & Public-Repository Safety Verifier (P1-01 v0.3.0)
 *
 * Checks:
 *  - Version consistency across all 4 manifests (package.json, tauri.conf.json, src-tauri/Cargo.toml, crates/meetdx-core/Cargo.toml)
 *  - Version & artifact filename consistency across README (JA/EN), README.txt (JA/EN), CHANGELOG (JA/EN), platformMedia.ts
 *  - Strict repository allowlist + forbidden-file policy (blocking portable data/settings.json, data/downloads/*,
 *    SQLite DBs, recordings, keys, secrets) while explicitly preserving server-php/data/.htaccess
 *  - Modes:
 *      --print-version : print package.json version and exit
 *      --tag vX.Y.Z    : require tag to match manifest version
 *      --check-secrets : scan untracked/modified working-tree files
 *      --check-staged  : scan staged files AND staged text diff (fail-closed on any scan error)
 *      --check-tree    : scan ENTIRE tracked repository tree (git ls-files & git ls-tree HEAD)
 *      --check-history : scan commit history for forbidden leaked runtime/secret paths (fail-closed)
 *      --root <dir>    : optional repository root override (used by regression tests)
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

const args = process.argv.slice(2);
let expectedTag = "";
let checkSecrets = false;
let checkStaged = false;
let checkTree = false;
let checkHistory = false;
let checkLockfile = false;
let checkZipPath = "";
let printVersionOnly = false;
let skipDocChecks = false;
let rootDir = process.cwd();

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--tag" && i + 1 < args.length) expectedTag = args[++i].trim();
  else if (a === "--check-secrets") checkSecrets = true;
  else if (a === "--check-staged") checkStaged = true;
  else if (a === "--check-tree") checkTree = true;
  else if (a === "--check-history") checkHistory = true;
  else if (a === "--check-lockfile") checkLockfile = true;
  else if (a === "--check-zip" && i + 1 < args.length) checkZipPath = path.resolve(args[++i].trim());
  else if (a === "--print-version") printVersionOnly = true;
  else if (a === "--safety-only") skipDocChecks = true;
  else if (a === "--root" && i + 1 < args.length) rootDir = path.resolve(args[++i].trim());
}

function readText(relPath) {
  const full = path.join(rootDir, relPath);
  if (!fs.existsSync(full)) {
    throw new Error(`Required file not found: ${relPath}`);
  }
  return fs.readFileSync(full, "utf8");
}

function parseCargoVersion(relPath) {
  const raw = readText(relPath);
  const m = raw.match(/^\s*version\s*=\s*"([^"]+)"/m);
  if (!m) {
    throw new Error(`Could not find version field in ${relPath}`);
  }
  return m[1].trim();
}

const errors = [];

let pkgVer = "";
if (!skipDocChecks || printVersionOnly) {
  pkgVer = String(JSON.parse(readText("package.json")).version ?? "").trim();
  if (!/^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/.test(pkgVer)) {
    console.error(`[ERROR] Invalid package.json version: "${pkgVer}"`);
    process.exit(1);
  }
  if (printVersionOnly) {
    process.stdout.write(pkgVer);
    process.exit(0);
  }

  const tauriVer = String(
    JSON.parse(readText("src-tauri/tauri.conf.json")).version ?? ""
  ).trim();
  const desktopCargoVer = parseCargoVersion("src-tauri/Cargo.toml");
  const coreCargoVer = parseCargoVersion("crates/meetdx-core/Cargo.toml");

  if (tauriVer !== pkgVer) {
    errors.push(`Version mismatch: src-tauri/tauri.conf.json (${tauriVer}) != package.json (${pkgVer})`);
  }
  if (desktopCargoVer !== pkgVer) {
    errors.push(`Version mismatch: src-tauri/Cargo.toml (${desktopCargoVer}) != package.json (${pkgVer})`);
  }
  if (coreCargoVer !== pkgVer) {
    errors.push(`Version mismatch: crates/meetdx-core/Cargo.toml (${coreCargoVer}) != package.json (${pkgVer})`);
  }

  const tagName = `v${pkgVer}`;
  if (expectedTag && expectedTag !== tagName) {
    errors.push(`Tag mismatch: expected ${expectedTag} to equal ${tagName} (from package.json)`);
  }

  const platformMedia = readText("src/media/platformMedia.ts");
  if (!platformMedia.includes(`version: "${pkgVer}"`)) {
    errors.push(`src/media/platformMedia.ts does not contain version: "${pkgVer}"`);
  }

  const expectedArtifacts = [
    `MeetDX_${pkgVer}_x64-setup.exe`,
    `MeetDX_${pkgVer}_x64_en-US.msi`,
    `MeetDX-Windows-Portable-v${pkgVer}.zip`,
    `MeetDX_${pkgVer}_universal.dmg`,
    `MeetDX_${pkgVer}_amd64.deb`,
    `MeetDX_${pkgVer}_amd64.AppImage`,
    `MeetDX-Web-FTP-v${pkgVer}.zip`,
    `MeetDX_v${pkgVer}_Source.zip`,
  ];

  for (const readmeRel of ["README.md", "README.en.md"]) {
    const txt = readText(readmeRel);
    if (!txt.includes(`\`v${pkgVer}\``)) {
      errors.push(`${readmeRel} is missing version badge/metadata \`v${pkgVer}\``);
    }
    for (const artifact of expectedArtifacts) {
      if (!txt.includes(artifact)) {
        errors.push(`${readmeRel} is missing expected artifact filename: ${artifact}`);
      }
    }
  }

  for (const txtRel of ["README.txt", "README.en.txt"]) {
    const txt = readText(txtRel);
    if (!txt.includes(`v${pkgVer}`)) {
      errors.push(`${txtRel} does not reference v${pkgVer}`);
    }
  }

  for (const chgRel of ["CHANGELOG.md", "CHANGELOG.en.md"]) {
    const txt = readText(chgRel);
    const re = new RegExp(`^##\\s+v${pkgVer.replace(/\./g, "\\.")}\\b`, "m");
    if (!re.test(txt)) {
      errors.push(`${chgRel} is missing heading "## v${pkgVer}"`);
    }
  }

  // Verify unified multi-OS application & installer icons (Windows EXE/NSIS/MSI/Portable, macOS ICNS, Linux PNG, Web ICO)
  const tauriCfg = JSON.parse(readText("src-tauri/tauri.conf.json"));
  const bundleIcons = Array.isArray(tauriCfg?.bundle?.icon) ? tauriCfg.bundle.icon : [];
  for (const reqIcon of [
    "icons/32x32.png",
    "icons/128x128.png",
    "icons/128x128@2x.png",
    "icons/icon.png",
    "icons/icon.icns",
    "icons/icon.ico",
  ]) {
    if (!bundleIcons.includes(reqIcon)) {
      errors.push(`src-tauri/tauri.conf.json bundle.icon is missing required entry: ${reqIcon}`);
    }
  }
  if (tauriCfg?.bundle?.windows?.nsis?.installerIcon !== "icons/icon.ico") {
    errors.push(
      `src-tauri/tauri.conf.json bundle.windows.nsis.installerIcon must be "icons/icon.ico" (got ${JSON.stringify(tauriCfg?.bundle?.windows?.nsis?.installerIcon)})`
    );
  }

  const verifyMultiSizeWindowsIco = (relIco) => {
    const full = path.join(rootDir, relIco);
    if (!fs.existsSync(full)) {
      errors.push(`Missing required ICO file: ${relIco}`);
      return;
    }
    const buf = fs.readFileSync(full);
    if (buf.length < 22 || buf.readUInt16LE(0) !== 0 || buf.readUInt16LE(2) !== 1) {
      errors.push(`Invalid ICO header in ${relIco}`);
      return;
    }
    const count = buf.readUInt16LE(4);
    const dibSizes = new Set();
    let has256 = false;
    for (let i = 0; i < count; i += 1) {
      const offEntry = 6 + i * 16;
      const bw = buf.readUInt8(offEntry);
      const bh = buf.readUInt8(offEntry + 1);
      const w = bw === 0 ? 256 : bw;
      const h = bh === 0 ? 256 : bh;
      const dataSize = buf.readUInt32LE(offEntry + 8);
      const dataOff = buf.readUInt32LE(offEntry + 12);
      if (w !== h || dataOff + dataSize > buf.length) {
        errors.push(`Corrupted ICO entry #${i} in ${relIco}`);
        continue;
      }
      if (w === 256) {
        has256 = true;
      } else {
        const biSize = buf.readUInt32LE(dataOff);
        if (biSize !== 40) {
          errors.push(
            `${relIco} entry ${w}x${h} must be uncompressed 32-bit BMP/DIB (biSize=40) for Windows/NSIS compatibility`
          );
        } else {
          dibSizes.add(w);
        }
      }
    }
    for (const reqS of [16, 24, 32, 48, 64, 128]) {
      if (!dibSizes.has(reqS)) {
        errors.push(`${relIco} is missing uncompressed DIB icon size ${reqS}x${reqS}`);
      }
    }
    if (!has256) {
      errors.push(`${relIco} is missing 256x256 hi-DPI icon entry`);
    }
  };

  verifyMultiSizeWindowsIco("src-tauri/icons/icon.ico");
  verifyMultiSizeWindowsIco("public/favicon.ico");

  const icnsFull = path.join(rootDir, "src-tauri/icons/icon.icns");
  if (!fs.existsSync(icnsFull)) {
    errors.push("Missing required macOS icon: src-tauri/icons/icon.icns");
  } else {
    const icnsBuf = fs.readFileSync(icnsFull);
    if (icnsBuf.length < 16 || icnsBuf.subarray(0, 4).toString("ascii") !== "icns") {
      errors.push("Invalid ICNS header in src-tauri/icons/icon.icns");
    } else {
      const foundTags = new Set();
      let off = 8;
      while (off + 8 <= icnsBuf.length) {
        const tag = icnsBuf.subarray(off, off + 4).toString("ascii");
        const len = icnsBuf.readUInt32BE(off + 4);
        if (len < 8 || off + len > icnsBuf.length) break;
        foundTags.add(tag);
        off += len;
      }
      for (const reqTag of ["icp4", "icp5", "ic07", "ic08", "ic09", "ic10"]) {
        if (!foundTags.has(reqTag)) {
          errors.push(`src-tauri/icons/icon.icns is missing required chunk "${reqTag}"`);
        }
      }
    }
  }
}

// ============================================================================
// P1-01: Allowlist + Forbidden Path & Secret Policy
// ============================================================================
const ALLOWED_TOP_LEVEL_DIRS = new Set([
  ".github",
  "crates",
  "docs",
  "e2e",
  "public",
  "scripts",
  "server-php",
  "src",
  "src-tauri",
]);

const ALLOWED_EXACT_PATHS = new Set([
  ".gitignore",
  "BUILD_MEETDX_RELEASE.bat",
  "CHANGELOG.en.md",
  "CHANGELOG.md",
  "CONTRIBUTING.en.md",
  "CONTRIBUTING.md",
  "Cargo.lock",
  "Cargo.toml",
  "IMPLEMENTATION_REPORT.md",
  "LICENSE",
  "README.en.md",
  "README.en.txt",
  "README.md",
  "README.txt",
  "TEST_REPORT.md",
  "build_local.bat",
  "dist/.gitkeep",
  "index.html",
  "package-lock.json",
  "package.json",
  "playwright.config.ts",
  "pull_from_github.bat",
  "push_to_github.bat",
  "test_all.bat",
  "tsconfig.json",
  "vite.config.ts",
  "vitest.config.ts",
]);

const FORBIDDEN_PATH_PATTERNS = [
  { re: /(^|\/)server-php\/config\.php$/i, label: "server-php/config.php" },
  { re: /^server-php\/data\/(?!\.htaccess$).+/i, label: "runtime file inside server-php/data/" },
  { re: /^data(\/|$)/i, label: "portable/local data/ directory" },
  { re: /(^|\/)downloads(\/|$)/i, label: "downloaded/received user files directory" },
  { re: /(^|\/)recordings(\/|$)/i, label: "local recordings directory" },
  { re: /^backgrounds(\/|$)/i, label: "local user backgrounds directory" },
  { re: /(^|\/)settings\.json$/i, label: "local runtime settings.json" },
  { re: /(^|\/)portable\.flag$/i, label: "portable runtime flag" },
  { re: /\.sqlite(?:-wal|-shm)?$/i, label: "SQLite database file" },
  { re: /(^|\/)meetdx-data(\/|$)/i, label: "meetdx-data runtime directory" },
  { re: /(^|\/)\.migration\.(?:state\.json|lock)$/i, label: "SQLite migration state/lock" },
  { re: /\.initialized\.json$/i, label: "SQLite initialized marker" },
  { re: /\.(?:webm|mp4|part)$/i, label: "recording or partial transfer file" },
  { re: /\.meta\.json$/i, label: "recording metadata file" },
  { re: /(^|\/)\.recording_outcomes\.(?:json|lock)$/i, label: "recording outcomes state" },
  { re: /(^|\/)\.recovery_locks(\/|$)/i, label: "recording recovery lock" },
  { re: /\.(?:pfx|p12|key|pem)$/i, label: "certificate or private key" },
  { re: /(^|\/)\.env(?:\..+)?$/i, label: ".env secret file" },
  { re: /\.(?:exe|msi|dmg|deb|AppImage|zip)$/i, label: "compiled binary or archive artifact" },
];

function validateRepoPath(relPath, contextLabel, enforceAllowlist = true) {
  const norm = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm) return;

  // Always allow server-php/data/.htaccess & dist/.gitkeep explicitly
  if (norm === "server-php/data/.htaccess" || norm === "dist/.gitkeep") {
    return;
  }

  for (const rule of FORBIDDEN_PATH_PATTERNS) {
    if (rule.re.test(norm)) {
      errors.push(`[${contextLabel}] Forbidden file detected (${rule.label}): ${norm}`);
      return;
    }
  }

  if (enforceAllowlist) {
    if (ALLOWED_EXACT_PATHS.has(norm)) {
      return;
    }
    const topDir = norm.split("/")[0];
    if (!ALLOWED_TOP_LEVEL_DIRS.has(topDir)) {
      errors.push(
        `[${contextLabel}] Unexpected path outside repository allowlist: ${norm}`
      );
    }
  }
}

function runGit(gitArgs, maxBuffer = 64 * 1024 * 1024) {
  return execFileSync("git", ["-c", "core.quotepath=false", ...gitArgs], {
    encoding: "utf8",
    cwd: rootDir,
    maxBuffer,
  });
}

function parsePorcelainPaths(raw) {
  const paths = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.length < 4) continue;
    const statusCode = line.slice(0, 2);
    if (statusCode.includes("D")) continue;
    let p = line.slice(3).trim();
    if (p.includes(" -> ")) {
      p = p.split(" -> ").pop().trim();
    }
    if (p.startsWith('"') && p.endsWith('"')) {
      p = p.slice(1, -1);
    }
    if (p) paths.push(p.replace(/\\/g, "/"));
  }
  return paths;
}

if (checkSecrets) {
  try {
    const out = runGit(["status", "--porcelain", "-uall"]);
    for (const p of parsePorcelainPaths(out)) {
      validateRepoPath(p, "working-tree", true);
    }
  } catch (err) {
    errors.push(
      `[working-tree] Safety scan failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

if (checkStaged) {
  try {
    const stagedRaw = runGit(["diff", "--cached", "--name-only", "--diff-filter=ACMR"]);
    const stagedFiles = stagedRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const p of stagedFiles) {
      validateRepoPath(p, "staged", true);
    }

    // Fail-closed secret content scan over staged diff (NEVER swallow diff errors!)
    if (stagedFiles.length > 0) {
      const diff = runGit(["diff", "--cached", "--unified=0"], 64 * 1024 * 1024);
      const addedLines = diff
        .split(/\r?\n/)
        .filter((l) => l.startsWith("+") && !l.startsWith("+++"));
      const secretPatterns = [
        { re: /\bghp_[A-Za-z0-9]{30,}\b/, label: "GitHub personal access token (ghp_)" },
        { re: /\bgithub_pat_[A-Za-z0-9_]{30,}\b/, label: "GitHub fine-grained token (github_pat_)" },
        { re: /-----BEGIN (?:RSA |EC |OPENSSH |ENCRYPTED )?PRIVATE KEY-----/, label: "Private key block" },
      ];
      for (const line of addedLines) {
        for (const sp of secretPatterns) {
          if (sp.re.test(line)) {
            errors.push(`[staged-diff] Possible secret detected (${sp.label})`);
            break;
          }
        }
      }
    }
  } catch (err) {
    errors.push(
      `[staged] Safety scan failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

if (checkTree) {
  try {
    const trackedRaw = runGit(["ls-files"]);
    const trackedFiles = trackedRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);

    for (const p of trackedFiles) {
      validateRepoPath(p, "tracked-tree", true);
    }

    // Verify required server-php/data/.htaccess is NOT accidentally removed!
    if (!skipDocChecks && !trackedFiles.includes("server-php/data/.htaccess")) {
      errors.push("[tracked-tree] Required distribution file missing from git index: server-php/data/.htaccess");
    }

    // Also inspect HEAD commit tree if HEAD exists
    let hasHead = false;
    try {
      runGit(["rev-parse", "--verify", "HEAD"]);
      hasHead = true;
    } catch {
      hasHead = false;
    }
    if (hasHead) {
      const headRaw = runGit(["ls-tree", "-r", "--name-only", "HEAD"]);
      for (const p of headRaw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)) {
        validateRepoPath(p, "head-tree", true);
      }
    }
  } catch (err) {
    errors.push(
      `[tree] Commit tree safety scan failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

if (checkHistory) {
  try {
    let hasHead = false;
    try {
      runGit(["rev-parse", "--verify", "HEAD"]);
      hasHead = true;
    } catch {
      hasHead = false;
    }
    if (hasHead) {
      const histRaw = runGit(["log", "--all", "--name-only", "--pretty=format:"], 64 * 1024 * 1024);
      const uniqueHistPaths = new Set(
        histRaw
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean)
      );
      // Scan commit history for forbidden runtime/secret paths (do not apply strict current allowlist to historical renames)
      for (const p of uniqueHistPaths) {
        validateRepoPath(p, "git-history", false);
      }
    }
  } catch (err) {
    errors.push(
      `[git-history] History safety scan failed (fail-closed): ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

function validatePackageLockPair(pkgObj, lockObj, label) {
  if (typeof lockObj.lockfileVersion !== "number" || lockObj.lockfileVersion < 2) {
    errors.push(`[${label}] package-lock.json must use lockfileVersion >= 2 (got ${lockObj.lockfileVersion}).`);
    return;
  }
  const rootPkgEntry = lockObj.packages && lockObj.packages[""];
  if (!rootPkgEntry || typeof rootPkgEntry !== "object") {
    errors.push(`[${label}] package-lock.json is missing root packages[""] entry.`);
    return;
  }
  if (lockObj.version !== pkgObj.version || rootPkgEntry.version !== pkgObj.version) {
    errors.push(
      `[${label}] Version mismatch between package.json (${pkgObj.version}) and package-lock.json (${lockObj.version} / ${rootPkgEntry.version}).`
    );
  }
  for (const section of ["dependencies", "devDependencies"]) {
    const expectedDeps = pkgObj[section] || {};
    const lockedDeps = rootPkgEntry[section] || {};
    for (const [depName, depRange] of Object.entries(expectedDeps)) {
      if (lockedDeps[depName] !== depRange) {
        errors.push(
          `[${label}] ${section}.${depName} mismatch: package.json="${depRange}" vs package-lock.json="${lockedDeps[depName] ?? "<missing>"}".`
        );
      }
    }
    for (const depName of Object.keys(lockedDeps)) {
      if (!(depName in expectedDeps)) {
        errors.push(`[${label}] Extra ${section}.${depName} in package-lock.json not present in package.json.`);
      }
    }
  }
  const mpEntry = lockObj.packages["node_modules/@mediapipe/tasks-vision"];
  const pinnedMp = pkgObj.dependencies?.["@mediapipe/tasks-vision"];
  if (pinnedMp && (!mpEntry || mpEntry.version !== pinnedMp)) {
    errors.push(
      `[${label}] Locked @mediapipe/tasks-vision version (${mpEntry?.version ?? "<missing>"}) does not match pinned package.json version (${pinnedMp}).`
    );
  }
}

function readZipEntriesPureNode(zipBuf) {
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
  const entries = new Map();
  for (let idx = 0; idx < totalEntries; idx += 1) {
    if (zipBuf.readUInt32LE(cdOffset) !== 0x02014b50) {
      throw new Error("Invalid ZIP central directory signature.");
    }
    const compressionMethod = zipBuf.readUInt16LE(cdOffset + 10);
    const compressedSize = zipBuf.readUInt32LE(cdOffset + 20);
    const nameLen = zipBuf.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuf.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuf.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cdOffset + 42);
    const name = zipBuf.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString("utf8");
    cdOffset += 46 + nameLen + extraLen + commentLen;
    entries.set(name, { compressionMethod, compressedSize, localHeaderOffset });
  }
  const extractText = (entryName) => {
    const meta = entries.get(entryName);
    if (!meta) return null;
    const lh = meta.localHeaderOffset;
    if (zipBuf.readUInt32LE(lh) !== 0x04034b50) {
      throw new Error(`Invalid ZIP local file header for ${entryName}.`);
    }
    const lhNameLen = zipBuf.readUInt16LE(lh + 26);
    const lhExtraLen = zipBuf.readUInt16LE(lh + 28);
    const dataStart = lh + 30 + lhNameLen + lhExtraLen;
    const raw = zipBuf.subarray(dataStart, dataStart + meta.compressedSize);
    if (meta.compressionMethod === 0) return raw.toString("utf8");
    if (meta.compressionMethod === 8) return zlib.inflateRawSync(raw).toString("utf8");
    throw new Error(`Unsupported ZIP compression method ${meta.compressionMethod} for ${entryName}.`);
  };
  return { entries, extractText };
}

if (checkZipPath) {
  try {
    if (!fs.existsSync(checkZipPath)) {
      errors.push(`[source-zip] Archive not found: ${checkZipPath}`);
    } else {
      const { entries, extractText } = readZipEntriesPureNode(fs.readFileSync(checkZipPath));
      const names = Array.from(entries.keys());
      const pkgEntry = names.find((n) => /(^|\/)package\.json$/.test(n) && n.split("/").length <= 2);
      const lockEntry = names.find((n) => /(^|\/)package-lock\.json$/.test(n) && n.split("/").length <= 2);
      if (!pkgEntry) {
        errors.push("[source-zip] Required package.json is missing inside source ZIP!");
      }
      if (!lockEntry) {
        errors.push("[source-zip] Required package-lock.json is missing inside source ZIP!");
      }
      if (pkgEntry && lockEntry) {
        const pkgObj = JSON.parse(extractText(pkgEntry));
        const lockObj = JSON.parse(extractText(lockEntry));
        validatePackageLockPair(pkgObj, lockObj, "source-zip");
      }
    }
  } catch (err) {
    errors.push(
      `[source-zip] Failed to validate source ZIP: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

if (checkLockfile) {
  try {
    const pkgFullPath = path.join(rootDir, "package.json");
    const lockFullPath = path.join(rootDir, "package-lock.json");
    if (!fs.existsSync(pkgFullPath)) {
      errors.push("[lockfile] package.json not found.");
    } else if (!fs.existsSync(lockFullPath)) {
      errors.push(
        "[lockfile] Required package-lock.json is missing! Run \"npm install --package-lock-only --ignore-scripts\" and commit package-lock.json."
      );
    } else {
      const pkgObj = JSON.parse(fs.readFileSync(pkgFullPath, "utf8"));
      const lockObj = JSON.parse(fs.readFileSync(lockFullPath, "utf8"));
      if (typeof lockObj.lockfileVersion !== "number" || lockObj.lockfileVersion < 2) {
        errors.push(`[lockfile] package-lock.json must use lockfileVersion >= 2 (got ${lockObj.lockfileVersion}).`);
      }
      const rootPkgEntry = lockObj.packages && lockObj.packages[""];
      if (!rootPkgEntry || typeof rootPkgEntry !== "object") {
        errors.push("[lockfile] package-lock.json is missing root packages[\"\"] entry.");
      } else {
        if (lockObj.version !== pkgObj.version || rootPkgEntry.version !== pkgObj.version) {
          errors.push(
            `[lockfile] Version mismatch between package.json (${pkgObj.version}) and package-lock.json (${lockObj.version} / ${rootPkgEntry.version}).`
          );
        }
        for (const section of ["dependencies", "devDependencies"]) {
          const expectedDeps = pkgObj[section] || {};
          const lockedDeps = rootPkgEntry[section] || {};
          for (const [depName, depRange] of Object.entries(expectedDeps)) {
            if (lockedDeps[depName] !== depRange) {
              errors.push(
                `[lockfile] ${section}.${depName} mismatch: package.json="${depRange}" vs package-lock.json="${lockedDeps[depName] ?? "<missing>"}".`
              );
            }
          }
          for (const depName of Object.keys(lockedDeps)) {
            if (!(depName in expectedDeps)) {
              errors.push(`[lockfile] Extra ${section}.${depName} in package-lock.json not present in package.json.`);
            }
          }
        }
        const mpEntry = lockObj.packages["node_modules/@mediapipe/tasks-vision"];
        const pinnedMp = pkgObj.dependencies?.["@mediapipe/tasks-vision"];
        if (pinnedMp && (!mpEntry || mpEntry.version !== pinnedMp)) {
          errors.push(
            `[lockfile] Locked @mediapipe/tasks-vision version (${mpEntry?.version ?? "<missing>"}) does not match pinned package.json version (${pinnedMp}).`
          );
        }
      }
    }
  } catch (err) {
    errors.push(
      `[lockfile] Failed to parse or validate package-lock.json: ${err instanceof Error ? err.message : String(err)}`
    );
  }
}

if (errors.length > 0) {
  console.error("[FAIL] Release metadata / safety verification failed:");
  for (const e of errors) {
    console.error(`  - ${e}`);
  }
  process.exit(1);
}

console.log(
  skipDocChecks
    ? "[OK] Repository safety verification passed."
    : `[OK] Verified MeetDX v${pkgVer} across 4 manifests, README (JA/EN), CHANGELOG (JA/EN), artifact names, and repository safety policy.`
);
