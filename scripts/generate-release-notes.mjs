#!/usr/bin/env node
/**
 * Generates bilingual (JA + EN) GitHub Release Notes for MeetDX vX.Y.Z
 * by extracting the exact version section from CHANGELOG.md and CHANGELOG.en.md.
 */

import fs from "node:fs";
import path from "node:path";

const args = process.argv.slice(2);
let version = "";
let isPrerelease = true;
let outPath = "release_notes.md";
let windowsSigned = false;
let macosSigned = false;

for (let i = 0; i < args.length; i += 1) {
  const a = args[i];
  if (a === "--version" && i + 1 < args.length) {
    version = args[++i].replace(/^v/, "").trim();
  } else if (a === "--prerelease" && i + 1 < args.length) {
    isPrerelease = args[++i].trim().toLowerCase() === "true";
  } else if (a === "--out" && i + 1 < args.length) {
    outPath = args[++i].trim();
  } else if (a === "--windows-signed" && i + 1 < args.length) {
    windowsSigned = args[++i].trim().toLowerCase() === "true";
  } else if (a === "--macos-signed" && i + 1 < args.length) {
    macosSigned = args[++i].trim().toLowerCase() === "true";
  }
}

if (!version) {
  version = String(
    JSON.parse(fs.readFileSync(path.join(process.cwd(), "package.json"), "utf8")).version
  ).trim();
}

function extractChangelogSection(filePath, ver) {
  const raw = fs.readFileSync(filePath, "utf8").replace(/\r\n/g, "\n");
  const escaped = ver.replace(/\./g, "\\.");
  const startRe = new RegExp(`^##\\s+v${escaped}\\b.*$`, "m");
  const startMatch = raw.match(startRe);
  if (!startMatch || startMatch.index === undefined) {
    return "";
  }
  const afterHeading = raw.slice(startMatch.index + startMatch[0].length);
  const nextMatch = afterHeading.match(/^##\s+v\d+\.\d+\.\d+\b/m);
  const body = nextMatch && nextMatch.index !== undefined
    ? afterHeading.slice(0, nextMatch.index)
    : afterHeading;
  return body.trim();
}

const jaSection = extractChangelogSection(
  path.join(process.cwd(), "CHANGELOG.md"),
  version
);
const enSection = extractChangelogSection(
  path.join(process.cwd(), "CHANGELOG.en.md"),
  version
);

const tag = `v${version}`;
const channelBadgeJa = isPrerelease
  ? "プレリリース（検証・テスト向け `v0.x` 系）"
  : "正式リリース（安定版）";
const channelBadgeEn = isPrerelease
  ? "Pre-release (`v0.x` verification release)"
  : "Stable Release";

const signingNoteJa =
  windowsSigned && macosSigned
    ? "Windows および macOS 向けバイナリはコード署名済みです。"
    : windowsSigned
      ? "Windows 向けバイナリはコード署名済みです。macOS 向けバイナリは現在**未署名（Unsigned）**です。"
      : macosSigned
        ? "macOS 向けバイナリはコード署名済みです。Windows 向けバイナリは現在**未署名（Unsigned）**です。"
        : "現時点のデスクトップ向けバイナリ（Windows / macOS / Linux）は**未署名（Unsigned）**です。Windows SmartScreen や macOS Gatekeeper の警告が表示される場合があります。";

const signingNoteEn =
  windowsSigned && macosSigned
    ? "Windows and macOS desktop binaries in this release are code-signed."
    : windowsSigned
      ? "Windows binaries are code-signed. macOS binaries are currently **unsigned**."
      : macosSigned
        ? "macOS binaries are code-signed. Windows binaries are currently **unsigned**."
        : "Current desktop binaries (Windows / macOS / Linux) are **unsigned**. Windows SmartScreen or macOS Gatekeeper may show a warning on first launch.";

const notes = `# MeetDX ${tag}

- **Release Channel:** ${channelBadgeJa} / ${channelBadgeEn}
- **Repository:** https://github.com/salessystem-inc/meetdx
- **License:** MIT License

> [!NOTE]
> **コード署名について / Code Signing Status**
> ${signingNoteJa}
> ${signingNoteEn}

---

## 配布ファイル一覧 / Downloads

| OS / Edition | File | Description |
| :--- | :--- | :--- |
| **Windows (NSIS Installer)** | \`MeetDX_${version}_x64-setup.exe\` | Windows 10 / 11 (x64) インストーラー（日本語 / English） |
| **Windows (MSI Installer)** | \`MeetDX_${version}_x64_en-US.msi\` | Windows 10 / 11 (x64) 標準 MSI パッケージ |
| **Windows (Portable ZIP)** | \`MeetDX-Windows-Portable-${tag}.zip\` | 解凍して起動（\`portable.flag\`・マニュアル・ライセンス同梱） |
| **macOS (Universal DMG)** | \`MeetDX_${version}_universal.dmg\` | Apple Silicon (arm64) + Intel (x86_64) 両対応 Universal Binary |
| **Linux (DEB)** | \`MeetDX_${version}_amd64.deb\` | Ubuntu 22.04+ (x64, WebKitGTK 4.1) |
| **Linux (AppImage)** | \`MeetDX_${version}_amd64.AppImage\` | Linux (x64) 単一実行ファイル形式 |
| **Web (FTP Self-Host ZIP)** | \`MeetDX-Web-FTP-${tag}.zip\` | PHP 8.2+ / SQLite WAL + 本番 Rust WASM（FTP 設置用） |
| **Full Source (Verified ZIP)** | \`MeetDX_${tag}_Source.zip\` | Git 対象コミット完全ソース（\`package-lock.json\` 同梱・\`npm ci\` 検証済み） |
| **Checksums** | \`SHA256SUMS.txt\` | 全 8 配布ファイルの SHA-256 ハッシュ一覧 |

### SHA-256 チェックサム検証 / Verify Checksums

\`\`\`powershell
# Windows (PowerShell)
Get-FileHash .\\MeetDX_${version}_x64-setup.exe -Algorithm SHA256
\`\`\`

\`\`\`bash
# macOS / Linux
shasum -a 256 -c SHA256SUMS.txt --ignore-missing   # macOS
sha256sum -c SHA256SUMS.txt --ignore-missing       # Linux
\`\`\`

---

## 変更内容（日本語）

${jaSection || `MeetDX ${tag} リリースです。詳細は CHANGELOG.md を参照してください。`}

---

## What's Changed (English)

${enSection || `MeetDX ${tag} release. See CHANGELOG.en.md for full details.`}
`;

fs.writeFileSync(outPath, notes, "utf8");
console.log(`[OK] Generated release notes at ${outPath} (${notes.length} chars)`);
