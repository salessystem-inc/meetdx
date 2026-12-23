#!/usr/bin/env node
/**
 * Uploads binary assets directly to a specific Draft GitHub Release by RELEASE_ID.
 * - Verifies the target release is still a draft (never modifies a published release).
 * - Deletes any pre-existing asset with the same filename on that draft before re-uploading.
 * - Verifies the uploaded asset size reported by GitHub matches the local file size.
 */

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
  console.error("Usage: upload-release-assets.mjs --repo owner/name --release-id <id> <file1> [file2 ...]");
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

async function main() {
  const relRes = await fetch(
    `https://api.github.com/repos/${repo}/releases/${releaseId}`,
    { headers: apiHeaders }
  );
  if (!relRes.ok) {
    throw new Error(`Failed to fetch release ${releaseId} (HTTP ${relRes.status}): ${await relRes.text()}`);
  }
  const rel = await relRes.json();
  if (rel.draft !== true) {
    throw new Error(`Release ID=${releaseId} (${rel.tag_name}) is not a draft. Refusing to modify published release.`);
  }

  const uploadBase = String(rel.upload_url || "").replace(/\{[^}]*\}$/, "");
  if (!uploadBase) {
    throw new Error(`Release ID=${releaseId} did not return a valid upload_url.`);
  }

  const existingAssets = Array.isArray(rel.assets) ? rel.assets : [];

  for (const filePath of files) {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error(`Release asset is missing or empty: ${filePath}`);
    }
    const name = path.basename(filePath);

    // Clean any pre-existing draft asset with the same filename (safe idempotent re-run)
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

    const buf = fs.readFileSync(filePath);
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
      throw new Error(`Uploaded size mismatch for ${name}: local=${buf.byteLength}, remote=${uploaded.size}`);
    }
    console.log(`[OK] Uploaded ${name} (${buf.byteLength.toLocaleString()} bytes) -> asset #${uploaded.id}`);
  }
}

main().catch((err) => {
  console.error(`[ERROR] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
