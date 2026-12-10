// npm run setup  -> downloads the official OpenAI tunnel-client release (bundles cloudflared) into ./bin
// Pinned version + SHA-256 per platform (from the release's SHA256SUMS.txt). Use --force to re-download.
// Supported: Windows, Linux and macOS on x64 / arm64.
import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ROOT, IS_WIN } from "./lib.mjs";

const VERSION = "v0.0.22";
const SHA256 = { // tunnel-client-runtime-cloudflared-<VERSION>-<platform>.zip
  "windows-amd64": "eec445594bc41ab4401022783f5b8a107d6120b9340cd2ca8947e0843f28ae3a",
  "windows-arm64": "f8e65bcc5d2a77ea2a5ce3ec6d341bdd642b4d0f4e73bc8766250846b8e2c397",
  "linux-amd64": "c8b49b338acf771cf54a31a94fec3e9538a9751f7ca2924800a6353dd68f13d6",
  "linux-arm64": "9f4a590202ab618b39e3123c3db7b374106e2a63a380f57d539be00e36b6fa47",
  "darwin-amd64": "62dcdeb137e1df23b105c04c9a058be41d984b55fd93bad16b2e9fc2fbf370a8",
  "darwin-arm64": "32812a2e444968553d118964861f76604c4f77839d440957044c952b4b6fafde",
};
const OS = { win32: "windows", linux: "linux", darwin: "darwin" }[process.platform];
const ARCH = { x64: "amd64", arm64: "arm64" }[process.arch];
const PLATFORM = `${OS}-${ARCH}`;
if (!SHA256[PLATFORM]) { console.error(`No tunnel-client build for ${process.platform}/${process.arch}. Use tunnel option 3 (no tunnel), or install cloudflared yourself for options 2/4.`); process.exit(1); }

const ASSET = `tunnel-client-runtime-cloudflared-${VERSION}-${PLATFORM}.zip`;
const URL = `https://github.com/openai/tunnel-client/releases/download/${VERSION}/${ASSET}`;
const BIN = path.join(ROOT, "bin");
const EXE = IS_WIN ? ".exe" : "";
const need = ["cloudflared", "tunnel-client-runtime-cloudflared"].map((f) => f + EXE);

if (!process.argv.includes("--force") && need.every((f) => fs.existsSync(path.join(BIN, f)))) {
  console.log("bin/ already set up (use --force to re-download)."); process.exit(0);
}

console.log(`Downloading ${ASSET} ...`);
const res = await fetch(URL);
if (!res.ok) { console.error(`Download failed: HTTP ${res.status}`); process.exit(1); }
const buf = Buffer.from(await res.arrayBuffer());
const got = crypto.createHash("sha256").update(buf).digest("hex");
if (got !== SHA256[PLATFORM]) { console.error(`SHA-256 mismatch!\n expected ${SHA256[PLATFORM]}\n got      ${got}\nNot extracting.`); process.exit(1); }
console.log("SHA-256 verified.");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "system-mcp-setup-"));
const zip = path.join(tmp, ASSET);
fs.writeFileSync(zip, buf);
fs.mkdirSync(BIN, { recursive: true });
// Extract only the two binaries. Windows: built-in bsdtar (a GNU tar earlier on PATH, e.g. Git Bash, cannot read
// zips or C: paths). Linux/macOS: unzip, or Python's zipfile module when unzip is not installed.
const extractors = IS_WIN
  ? [[path.join(process.env.SystemRoot ?? "C:/Windows", "System32", "tar.exe"), ["-xf", zip, "-C", BIN, ...need]]]
  : [["unzip", ["-o", "-q", zip, ...need, "-d", BIN]],
     ["python3", ["-I", "-c", "import sys,zipfile; zipfile.ZipFile(sys.argv[1]).extractall(sys.argv[2], sys.argv[3:])", zip, BIN, ...need]]];
let ok = false;
for (const [cmd, args] of extractors) {
  const r = spawnSync(cmd, args, { stdio: "inherit" });
  if (r.status === 0) { ok = true; break; }
  if (r.error?.code !== "ENOENT") break; // tool exists but failed: report, don't mask it
}
fs.rmSync(tmp, { recursive: true, force: true });
if (!ok || !need.every((f) => fs.existsSync(path.join(BIN, f)))) {
  console.error(IS_WIN ? "Extraction failed." : "Extraction failed. Install unzip (e.g. sudo dnf install unzip / sudo apt install unzip) and retry.");
  process.exit(1);
}
if (!IS_WIN) for (const f of need) fs.chmodSync(path.join(BIN, f), 0o755);
console.log(`Done: bin/ is ready (${PLATFORM}).`);
