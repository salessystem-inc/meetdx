#!/usr/bin/env node
/**
 * MeetDX Draft Release Asset Uploader & Strict Pre-Publish Integrity Verifier (P2-02 v0.3.0)
 *
 * 1. Verifies target RELEASE_ID is still a draft (never touches published releases).
 * 2. Deletes any stale same-name draft asset, uploads each expected file, and checks uploaded size.
 * 3. Re-fetches the COMPLETE remote asset list on RELEASE_ID and enforces:
 *    - Exact filename set match: ZERO missing files AND ZERO unexpected/stray draft files!
 *    - Exact byte size match for every single asset.
 *    - Local SHA-256 cross-check against `SHA256SUMS.txt` AND GitHub API `asset.digest` (when present).
 *    If ANY unexpected file or mismatch exists, exits non-zero BEFORE publishing so draft stays unpublished!
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
let repo = process.env.GITHUB_REPOSITORY || "";
let releaseId = "";
const files = [];

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--repo" && i + 1 < args.length) repo = args[++i].trim();
  else if (a === "--release-id" && i + 1 < args.length) releaseId = args[++i].trim();
  else files.push(a);
}

const token = (process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "").trim();
if (!token) {
  console.error("[ERROR] GITHUB_TOKEN is required to upload release assets.");
  process.exit(1);
}
if (!repo || !releaseId || files.length === 0) {
  console.error(
    "Usage: upload-release-assets.mjs --repo owner/name --release-id <id> <file1> [file2 ...]"
  );
  process.exit(1);
}

const apiHeaders = {
  Authorization: `Bearer ${token}`,
  Accept: "application/vnd.github+json",
  "X-GitHub-Api-Version": "2022-11-28",
  "User-Agent": "MeetDX-Release-Uploader",
};

function contentTypeFor(filename) {
  const lower = filename.toLowerCase();
  if (lower.endsWith(".zip")) return "application/zip";
  if (lower.endsWith(".txt")) return "text/plain; charset=utf-8";
  if (lower.endsWith(".deb")) return "application/vnd.debian.binary-package";
  if (lower.endsWith(".dmg")) return "application/x-apple-diskimage";
  if (lower.endsWith(".msi")) return "application/x-msi";
  return "application/octet-stream";
}

function sha256Hex(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex").toLowerCase();
}

async function listAllReleaseAssets() {
  const all = [];
  let page = 1;
  while (page <= 10) {
    const res = await fetch(
      `https://api.github.com/repos/${repo}/releases/${releaseId}/assets?per_page=100&page=${page}`,
      { headers: apiHeaders }
    );
    if (!res.ok) {
      throw new Error(
        `Failed to list assets for release ${releaseId} (HTTP ${res.status}): ${await res.text()}`
      );
    }
    const batch = await res.json();
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < 100) break;
    page += 1;
  }
  return all;
}

async function main() {
  const relRes = await fetch(
    `https://api.github.com/repos/${repo}/releases/${releaseId}`,
    { headers: apiHeaders }
  );
  if (!relRes.ok) {
    throw new Error(
      `Failed to fetch release ${releaseId} (HTTP ${relRes.status}): ${await relRes.text()}`
    );
  }
  const rel = await relRes.json();
  if (rel.draft !== true) {
    throw new Error(
      `Release ID=${releaseId} (${rel.tag_name}) is not a draft. Refusing to modify published release.`
    );
  }

  const uploadBase = String(rel.upload_url || "").replace(/\{[^}]*\}$/, "");
  if (!uploadBase) {
    throw new Error(`Release ID=${releaseId} did not return a valid upload_url.`);
  }

  const existingAssets = await listAllReleaseAssets();
  const localManifest = new Map();
  let shaSumsContent = "";

  for (const filePath of files) {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error(`Release asset is missing or empty: ${filePath}`);
    }
    const name = path.basename(filePath);
    const buf = fs.readFileSync(filePath);
    const hash = sha256Hex(buf);
    localManifest.set(name, { size: buf.byteLength, sha256: hash });
    if (name === "SHA256SUMS.txt") {
      shaSumsContent = buf.toString("utf8");
    }

    // Replace same-name asset on draft release cleanly
    const prev = existingAssets.find((a) => a && a.name === name);
    if (prev && prev.id) {
      const delRes = await fetch(
        `https://api.github.com/repos/${repo}/releases/assets/${prev.id}`,
        { method: "DELETE", headers: apiHeaders }
      );
      if (!delRes.ok && delRes.status !== 404) {
        throw new Error(`Failed to delete stale draft asset ${name} (HTTP ${delRes.status})`);
      }
    }

    const upUrl = `${uploadBase}?name=${encodeURIComponent(name)}`;
    const upRes = await fetch(upUrl, {
      method: "POST",
      headers: {
        ...apiHeaders,
        "Content-Type": contentTypeFor(name),
        "Content-Length": String(buf.byteLength),
      },
      body: buf,
    });
    if (!upRes.ok) {
      throw new Error(`Failed to upload ${name} (HTTP ${upRes.status}): ${await upRes.text()}`);
    }
    const uploaded = await upRes.json();
    if (Number(uploaded.size) !== buf.byteLength) {
      throw new Error(
        `Uploaded size mismatch for ${name}: local=${buf.byteLength}, remote=${uploaded.size}`
      );
    }
    console.log(
      `[OK] Uploaded ${name} (${buf.byteLength.toLocaleString()} bytes, sha256=${hash.slice(0, 12)}...) -> asset #${uploaded.id}`
    );
  }

  // Verify SHA256SUMS.txt matches every binary file's local SHA-256
  if (shaSumsContent) {
    const sumsMap = new Map();
    for (const line of shaSumsContent.split(/\r?\n/)) {
      const m = line.trim().match(/^([0-9a-fA-F]{64})\s+\*?(.+)$/);
      if (m) {
        sumsMap.set(m[2].trim(), m[1].toLowerCase());
      }
    }
    for (const [name, info] of localManifest.entries()) {
      if (name.startsWith("SHA256SUMS")) continue;
      const listed = sumsMap.get(name);
      if (!listed) {
        throw new Error(`SHA256SUMS.txt is missing entry for binary asset: ${name}`);
      }
      if (listed !== info.sha256) {
        throw new Error(
          `SHA256SUMS.txt digest mismatch for ${name}: listed=${listed}, actual=${info.sha256}`
        );
      }
    }
  }

  // P2-02 (v0.3.0): STRICT PRE-PUBLISH AUDIT OF LIVE REMOTE DRAFT ASSETS!
  const finalAssets = await listAllReleaseAssets();
  const remoteByName = new Map();
  for (const a of finalAssets) {
    if (a && a.name) {
      remoteByName.set(a.name, a);
    }
  }

  // 1) Reject ANY unexpected / stray assets present in the draft release!
  const unexpected = [];
  for (const remoteName of remoteByName.keys()) {
    if (!localManifest.has(remoteName)) {
      unexpected.push(remoteName);
    }
  }
  if (unexpected.length > 0) {
    throw new Error(
      `Refusing to publish: unexpected/stray asset(s) detected in draft release ID=${releaseId}: ${unexpected.join(", ")}. Remove stray assets before publishing.`
    );
  }

  // 2) Verify EVERY expected asset exists, matches byte size, and matches remote SHA-256 digest when available!
  for (const [expectedName, localInfo] of localManifest.entries()) {
    const remote = remoteByName.get(expectedName);
    if (!remote) {
      throw new Error(`Refusing to publish: expected asset missing from GitHub draft: ${expectedName}`);
    }
    if (Number(remote.size) !== localInfo.size) {
      throw new Error(
        `Refusing to publish: size mismatch on GitHub for ${expectedName} (expected=${localInfo.size}, remote=${remote.size})`
      );
    }
    if (typeof remote.digest === "string" && remote.digest.trim() !== "") {
      const normalizedRemote = remote.digest.trim().toLowerCase().replace(/^sha256:/, "");
      if (normalizedRemote !== localInfo.sha256) {
        throw new Error(
          `Refusing to publish: GitHub digest mismatch for ${expectedName} (expected=${localInfo.sha256}, remote=${remote.digest})`
        );
      }
    }
  }

  console.log(
    `[OK] Pre-publish strict audit passed: exact ${finalAssets.length}/${localManifest.size} assets verified (names, sizes, SHA-256 digests, zero stray files).`
  );
}

main().catch((err) => {
  console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
