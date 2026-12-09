// npm run setup  -> downloads the official tunnel-client release (bundles cloudflared) into ./bin
// Pinned version + SHA-256 (verified against the release's SHA256SUMS.txt). Use --force to re-download.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = "v0.0.22";
const ASSET = `tunnel-client-runtime-cloudflared-${VERSION}-windows-amd64.zip`;
const SHA256 = "eec445594bc41ab4401022783f5b8a107d6120b9340cd2ca8947e0843f28ae3a";
const URL = `https://github.com/openai/tunnel-client/releases/download/${VERSION}/${ASSET}`;

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const BIN = path.join(ROOT, "bin");
const need = ["cloudflared.exe", "tunnel-client-runtime-cloudflared.exe"];

if (process.platform !== "win32") { console.error("setup.mjs downloads the Windows build only; this project targets Windows."); process.exit(1); }
if (!process.argv.includes("--force") && need.every((f) => fs.existsSync(path.join(BIN, f)))) {
  console.log("bin/ already set up (use --force to re-download)."); process.exit(0);
}

console.log(`Downloading ${ASSET} ...`);
const res = await fetch(URL);
if (!res.ok) { console.error(`Download failed: HTTP ${res.status}`); process.exit(1); }
const buf = Buffer.from(await res.arrayBuffer());
const got = crypto.createHash("sha256").update(buf).digest("hex");
if (got !== SHA256) { console.error(`SHA-256 mismatch!\n expected ${SHA256}\n got      ${got}\nNot extracting.`); process.exit(1); }
console.log("SHA-256 verified.");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "system-mcp-setup-"));
const zip = path.join(tmp, ASSET);
fs.writeFileSync(zip, buf);
fs.mkdirSync(BIN, { recursive: true });
// Windows' built-in bsdtar (a GNU tar earlier on PATH, e.g. from Git Bash, cannot read C: paths)
const tar = path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe");
const r = spawnSync(tar, ["-xf", zip, "-C", BIN], { stdio: "inherit" });
fs.rmSync(tmp, { recursive: true, force: true });
if (r.status !== 0 || !need.every((f) => fs.existsSync(path.join(BIN, f)))) { console.error("Extraction failed."); process.exit(1); }
console.log("Done: bin/ is ready.");
