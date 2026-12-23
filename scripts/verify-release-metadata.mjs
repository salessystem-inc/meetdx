#!/usr/bin/env node
/**
 * MeetDX Release Metadata & Pre-Commit Safety Verifier
 * - Validates version consistency across all 4 manifests:
 *     1) package.json
 *     2) src-tauri/tauri.conf.json
 *     3) src-tauri/Cargo.toml
 *     4) crates/meetdx-core/Cargo.toml
 * - Validates version & distribution filename consistency across README, CHANGELOG, and platformMedia.ts
 * - Optionally validates `--tag vX.Y.Z` matches the manifest version
 * - Optionally validates `--check-secrets` (working tree / staged files contain no secrets, SQLite DBs, or recordings)
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
let expectedTag = "";
let checkSecrets = false;
let checkStagedOnly = false;
let printVersionOnly = false;

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--tag" && i + 1 < args.length) {
    expectedTag = args[++i].trim();
  } else if (a === "--check-secrets") {
    checkSecrets = true;
  } else if (a === "--check-staged") {
    checkSecrets = true;
    checkStagedOnly = true;
  } else if (a === "--print-version") {
    printVersionOnly = true;
  }
}

const rootDir = process.cwd();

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

const pkgVer = String(JSON.parse(readText("package.json")).version ?? "").trim();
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

const errors = [];

if (tauriVer !== pkgVer) {
  errors.push(
    `Version mismatch: src-tauri/tauri.conf.json (${tauriVer}) != package.json (${pkgVer})`
  );
}
if (desktopCargoVer !== pkgVer) {
  errors.push(
    `Version mismatch: src-tauri/Cargo.toml (${desktopCargoVer}) != package.json (${pkgVer})`
  );
}
if (coreCargoVer !== pkgVer) {
  errors.push(
    `Version mismatch: crates/meetdx-core/Cargo.toml (${coreCargoVer}) != package.json (${pkgVer})`
  );
}

const tagName = `v${pkgVer}`;
if (expectedTag && expectedTag !== tagName) {
  errors.push(
    `Tag mismatch: expected ${expectedTag} to equal ${tagName} (from package.json)`
  );
}

// Verify platformMedia.ts Web fallback runtime version
const platformMedia = readText("src/media/platformMedia.ts");
if (!platformMedia.includes(`version: "${pkgVer}"`)) {
  errors.push(
    `src/media/platformMedia.ts does not contain version: "${pkgVer}"`
  );
}

// Verify README.md & README.en.md version + exact distribution filenames
const expectedArtifacts = [
  `MeetDX_${pkgVer}_x64-setup.exe`,
  `MeetDX_${pkgVer}_x64_en-US.msi`,
  `MeetDX-Windows-Portable-v${pkgVer}.zip`,
  `MeetDX_${pkgVer}_universal.dmg`,
  `MeetDX_${pkgVer}_amd64.deb`,
  `MeetDX_${pkgVer}_amd64.AppImage`,
  `MeetDX-Web-FTP-v${pkgVer}.zip`,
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

// Verify CHANGELOG.md & CHANGELOG.en.md both have an explicit section for this exact version
for (const chgRel of ["CHANGELOG.md", "CHANGELOG.en.md"]) {
  const txt = readText(chgRel);
  const re = new RegExp(`^##\\s+v${pkgVer.replace(/\./g, "\\.")}\\b`, "m");
  if (!re.test(txt)) {
    errors.push(`${chgRel} is missing heading "## v${pkgVer}"`);
  }
}

// Optional secret / runtime artifact check before committing
if (checkSecrets) {
  const forbiddenPathPatterns = [
    { re: /(^|\/)server-php\/config\.php$/i, label: "server-php/config.php" },
    { re: /\.sqlite(?:-wal|-shm)?$/i, label: "SQLite database file" },
    { re: /(^|\/)meetdx-data(\/|$)/i, label: "meetdx-data runtime directory" },
    { re: /(^|\/)\.migration\.(?:state\.json|lock)$/i, label: "SQLite migration state/lock" },
    { re: /\.initialized\.json$/i, label: "SQLite initialized marker" },
    { re: /\.(?:webm|mp4|part)$/i, label: "Recording or partial transfer file" },
    { re: /\.meta\.json$/i, label: "Recording metadata file" },
    { re: /(^|\/)\.recording_outcomes\.(?:json|lock)$/i, label: "Recording outcomes state" },
    { re: /(^|\/)\.recovery_locks(\/|$)/i, label: "Recording recovery lock" },
    { re: /\.(?:pfx|p12|key|pem)$/i, label: "Certificate or private key" },
    { re: /(^|\/)\.env(?:\..+)?$/i, label: ".env secret file" },
  ];

  let candidateFiles = [];
  try {
    if (checkStagedOnly) {
      const out = execFileSync(
        "git",
        ["-c", "core.quotepath=false", "diff", "--cached", "--name-only", "--diff-filter=ACMR"],
        { encoding: "utf8", cwd: rootDir }
      );
      candidateFiles = out
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
    } else {
      const out = execFileSync("git", ["-c", "core.quotepath=false", "status", "--porcelain", "-uall"], {
        encoding: "utf8",
        cwd: rootDir,
      });
      for (const line of out.split(/\r?\n/)) {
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
        candidateFiles.push(p.replace(/\\/g, "/"));
      }
    }
  } catch (err) {
    errors.push(
      `Failed to inspect git files for secret check: ${err instanceof Error ? err.message : String(err)}`
    );
  }

  for (const rel of candidateFiles) {
    const norm = rel.replace(/\\/g, "/");
    for (const rule of forbiddenPathPatterns) {
      if (rule.re.test(norm)) {
        errors.push(`Forbidden file detected (${rule.label}): ${norm}`);
      }
    }
  }

  // Scan staged text diff for accidental tokens / private key headers
  if (checkStagedOnly && candidateFiles.length > 0) {
    try {
      const diff = execFileSync("git", ["diff", "--cached", "--unified=0"], {
        encoding: "utf8",
        cwd: rootDir,
        maxBuffer: 20 * 1024 * 1024,
      });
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
            errors.push(`Possible secret detected in staged diff (${sp.label})`);
            break;
          }
        }
      }
    } catch {
      // Ignore binary/large diff scan issues
    }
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
  `[OK] Verified MeetDX v${pkgVer} across 4 manifests, README (JA/EN), CHANGELOG (JA/EN), and artifact names.`
);
