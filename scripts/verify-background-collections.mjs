#!/usr/bin/env node
/**
 * MeetDX Built-in Virtual Background Asset & Collection Integrity Verifier (v0.9.2)
 * Verifies:
 *  - Original 12 built-in WebP backgrounds + 4 refreshed v0.9.0 thumbnails (BUILTIN_BACKGROUND_ASSETS.json)
 *  - 30 additional Business/Home collection full WebPs + 30 thumbnails (collection.json)
 *  - Exact RIFF/WEBP magic bytes, non-zero size, and SHA-256 prefix matching every `?v=<12-hex>` URL
 *  - No PNG master images leaked into public/backgrounds/ or dist/backgrounds/
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, "..");

const args = process.argv.slice(2);
let baseDir = path.join(repoRoot, "public");
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--dir" && i + 1 < args.length) {
    baseDir = path.resolve(args[++i]);
  }
}

function sha256Hex(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function isWebpMagic(buf) {
  return (
    buf.byteLength >= 16 &&
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50
  );
}

const errors = [];
const bgRoot = path.join(baseDir, "backgrounds");

if (!fs.existsSync(bgRoot)) {
  console.error(`[ERROR] Backgrounds directory not found: ${bgRoot}`);
  process.exit(1);
}

// 1. Ensure NO PNG master files leaked into backgrounds/
function scanNoPng(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) scanNoPng(full);
    else if (ent.name.toLowerCase().endsWith(".png")) {
      errors.push(`Forbidden PNG master found inside runtime backgrounds dir: ${path.relative(baseDir, full)}`);
    }
  }
}
scanNoPng(bgRoot);

// 2. Verify v0.9.0 4 refreshed assets manifest (strict exact count & required 4 IDs!)
const REQUIRED_V090_IDS = new Set([
  "builtin_biz_bright_office",
  "builtin_biz_modern_meeting",
  "builtin_biz_executive_lounge",
  "builtin_biz_simple_study",
]);
const v090ManifestPath = path.join(bgRoot, "BUILTIN_BACKGROUND_ASSETS.json");
if (!fs.existsSync(v090ManifestPath)) {
  errors.push(`Missing manifest: ${v090ManifestPath}`);
} else {
  const m = JSON.parse(fs.readFileSync(v090ManifestPath, "utf8"));
  const v090Assets = Array.isArray(m.assets) ? m.assets : [];
  if (v090Assets.length !== REQUIRED_V090_IDS.size) {
    errors.push(`Expected ${REQUIRED_V090_IDS.size} assets in BUILTIN_BACKGROUND_ASSETS.json, got ${v090Assets.length}`);
  }
  const seenV090 = new Set();
  for (const asset of v090Assets) {
    if (!asset?.id || seenV090.has(asset.id)) {
      errors.push(`Duplicate/empty v0.9.0 built-in asset id: ${asset?.id}`);
    } else {
      seenV090.add(asset.id);
    }
    const fp = path.join(baseDir, asset.file);
    const tp = path.join(baseDir, asset.thumbnail.file);
    if (!fs.existsSync(fp)) errors.push(`Missing built-in background: ${asset.file}`);
    else {
      const buf = fs.readFileSync(fp);
      if (!isWebpMagic(buf)) errors.push(`Invalid WEBP magic: ${asset.file}`);
      if (buf.byteLength !== asset.bytes || sha256Hex(buf) !== asset.sha256) {
        errors.push(`Hash/size mismatch for ${asset.file}`);
      }
    }
    if (!fs.existsSync(tp)) errors.push(`Missing built-in thumbnail: ${asset.thumbnail.file}`);
    else {
      const buf = fs.readFileSync(tp);
      if (!isWebpMagic(buf)) errors.push(`Invalid WEBP magic: ${asset.thumbnail.file}`);
      if (buf.byteLength !== asset.thumbnail.bytes || sha256Hex(buf) !== asset.thumbnail.sha256) {
        errors.push(`Hash/size mismatch for ${asset.thumbnail.file}`);
      }
    }
  }
  for (const reqId of REQUIRED_V090_IDS) {
    if (!seenV090.has(reqId)) {
      errors.push(`Missing required v0.9.0 asset ID in BUILTIN_BACKGROUND_ASSETS.json: ${reqId}`);
    }
  }
}

// 3. Verify preserved 8 legacy built-in backgrounds
for (const legacy of [
  "biz_minimal_office.webp",
  "simple_white.webp",
  "simple_light_gray.webp",
  "simple_dark_gray.webp",
  "simple_navy_blue.webp",
  "grad_blue.webp",
  "grad_green.webp",
  "grad_meetdx.webp",
]) {
  const lp = path.join(bgRoot, legacy);
  if (!fs.existsSync(lp)) errors.push(`Missing preserved built-in background: backgrounds/${legacy}`);
  else if (!isWebpMagic(fs.readFileSync(lp))) errors.push(`Invalid WEBP magic: backgrounds/${legacy}`);
}

// 4. Verify v0.9.2 business-home-30 collection (30 full + 30 thumbnails)
const colPath = path.join(bgRoot, "collections", "business-home-30", "collection.json");
if (!fs.existsSync(colPath)) {
  errors.push(`Missing collection manifest: ${colPath}`);
} else {
  const col = JSON.parse(fs.readFileSync(colPath, "utf8"));
  const assets = Array.isArray(col.assets) ? col.assets : [];
  if (assets.length !== 30) {
    errors.push(`Expected 30 collection assets in collection.json, got ${assets.length}`);
  }
  const seenIds = new Set();
  for (const a of assets) {
    if (!a.id || seenIds.has(a.id)) errors.push(`Duplicate/empty asset id: ${a.id}`);
    seenIds.add(a.id);
    if (a.type !== "image") errors.push(`Asset ${a.id} has unexpected type=${a.type}`);
    for (const [kind, rawUrl] of [["full", a.url], ["thumbnail", a.thumbnailUrl]]) {
      const [relPart, queryPart] = String(rawUrl ?? "").split("?");
      const relNorm = relPart.replace(/^\.\//, "");
      const mRev = /^v=([0-9a-f]{12})$/.exec(queryPart ?? "");
      if (!mRev) {
        errors.push(`Asset ${a.id} (${kind}) missing 12-hex ?v= revision: ${rawUrl}`);
        continue;
      }
      const absPath = path.join(baseDir, relNorm);
      if (!fs.existsSync(absPath)) {
        errors.push(`Missing collection ${kind} asset: ${relNorm}`);
        continue;
      }
      const buf = fs.readFileSync(absPath);
      if (!isWebpMagic(buf)) errors.push(`Invalid WEBP magic (${kind}): ${relNorm}`);
      const hex = sha256Hex(buf);
      if (!hex.startsWith(mRev[1])) {
        errors.push(`SHA-256 prefix mismatch (${kind}) for ${relNorm}: url=${mRev[1]} actual=${hex.slice(0, 12)}`);
      }
    }
  }
}

if (errors.length > 0) {
  for (const e of errors) console.error(`[ERROR] ${e}`);
  process.exit(1);
}

console.log(`[OK] Verified all 42 built-in backgrounds (12 core + 30 business-home-30 full & thumbnails) in ${path.relative(repoRoot, baseDir) || "."}`);
