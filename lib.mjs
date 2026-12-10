import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);

export const ROOT = path.dirname(fileURLToPath(import.meta.url));
export const IS_WIN = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";
const EXE = IS_WIN ? ".exe" : "";

export const binOf = (pkg) => {
  const dir = path.dirname(require.resolve(`${pkg}/package.json`));
  const b = require(`${pkg}/package.json`).bin;
  return path.join(dir, typeof b === "string" ? b : Object.values(b)[0]);
};

// Minimal .env reader (KEY=value lines; ignores comments, empty values and PASTE_/... placeholders).
export function readDotEnv() {
  const f = path.join(ROOT, ".env");
  const out = {};
  if (!fs.existsSync(f)) return out;
  for (const line of fs.readFileSync(f, "utf8").split(/\r?\n/)) {
    if (line.trim().startsWith("#")) continue;
    const i = line.indexOf("=");
    if (i < 1) continue;
    const v = line.slice(i + 1).trim().replace(/^["']|["']$/g, "");
    if (v && !v.startsWith("PASTE") && v !== "...") out[line.slice(0, i).trim()] = v;
  }
  return out;
}
const setting = (k) => process.env[k] || readDotEnv()[k];

const onPath = (name) => {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    const p = path.join(dir, name + EXE);
    try { if (dir && fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
};

// Tunnel binaries: bin/ (from `npm run setup`) first, then the system PATH (e.g. `dnf/apt install cloudflared`).
export const tunnelBin = (name) => {
  const local = path.join(ROOT, "bin", name + EXE);
  return fs.existsSync(local) ? local : onPath(name);
};

// Chrome's own "User Data" folder (where your normal profiles live). Override with CHROME_USER_DATA_DIR.
export function chromeUserDataDir() {
  const override = setting("CHROME_USER_DATA_DIR");
  if (override) return override;
  const home = os.homedir();
  const candidates = IS_WIN
    ? [path.join(process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Google", "Chrome", "User Data")]
    : IS_MAC
      ? [path.join(home, "Library", "Application Support", "Google", "Chrome"),
         path.join(home, "Library", "Application Support", "Chromium")]
      : [path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "google-chrome"),
         path.join(process.env.XDG_CONFIG_HOME ?? path.join(home, ".config"), "chromium"),
         path.join(home, ".var", "app", "com.google.Chrome", "config", "google-chrome"),   // Flatpak Chrome
         path.join(home, ".var", "app", "org.chromium.Chromium", "config", "chromium"),    // Flatpak Chromium
         path.join(home, "snap", "chromium", "common", "chromium")];                       // Snap Chromium
  return candidates.find((d) => fs.existsSync(path.join(d, "Local State"))) ?? candidates[0];
}

// Chrome executable. Override with CHROME_PATH. Returns null if none is found.
export function findChrome() {
  const override = setting("CHROME_PATH");
  if (override) return fs.existsSync(override) ? override : null;
  if (IS_WIN) return [
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    path.join(process.env.LOCALAPPDATA ?? "", "Google/Chrome/Application/chrome.exe"),
  ].find((p) => fs.existsSync(p)) ?? null;
  if (IS_MAC) return [
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/Applications/Chromium.app/Contents/MacOS/Chromium",
  ].find((p) => fs.existsSync(p)) ?? null;
  return ["/opt/google/chrome/chrome"].find((p) => fs.existsSync(p))
    ?? ["google-chrome-stable", "google-chrome", "chromium", "chromium-browser"].map(onPath).find(Boolean) ?? null;
}

// Both MCP servers find a standard Google Chrome install by themselves. Anything else (Chromium, Flatpak/Snap,
// a custom CHROME_PATH) must be passed explicitly: true means "pass the executable path".
const STANDARD_CHROME = IS_MAC ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "/opt/google/chrome/chrome";
export const needsExplicitChrome = (chrome) => !!chrome && (IS_WIN ? !!setting("CHROME_PATH") : chrome !== STANDARD_CHROME);

// True when a Linux/BSD session has no display server, so a headed browser cannot open a window.
export const noDisplay = () => !IS_WIN && !IS_MAC && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;

// Copy one Chrome profile folder, skipping caches. Files that are locked or unreadable are skipped, not fatal.
export const PROFILE_SKIP = ["Cache", "Code Cache", "GPUCache", "GrShaderCache", "Service Worker", "DawnCache",
  "DawnGraphiteCache", "DawnWebGPUCache", "GraphiteDawnCache", "ShaderCache", "optimization_guide_model_store"];
export function copyProfile(src, dest) {
  if (IS_WIN) { // robocopy copies files Chrome holds open, which plain fs copies cannot
    const r = spawnSync("robocopy", [src, dest, "/E", "/R:0", "/W:0", "/NFL", "/NDL", "/NJH", "/NJS", "/NP", "/XD", ...PROFILE_SKIP], { stdio: "inherit" });
    return r.status < 8;
  }
  let skipped = 0;
  const walk = (from, to) => {
    fs.mkdirSync(to, { recursive: true });
    for (const e of fs.readdirSync(from, { withFileTypes: true })) {
      if (PROFILE_SKIP.includes(e.name) || e.name.startsWith("Singleton")) continue;
      const a = path.join(from, e.name), b = path.join(to, e.name);
      try {
        if (e.isDirectory()) walk(a, b);
        else if (e.isFile()) fs.copyFileSync(a, b);
      } catch { skipped++; }
    }
  };
  if (!fs.existsSync(src)) return false;
  walk(src, dest);
  if (skipped) console.log(`  (${skipped} locked/unreadable file(s) skipped)`);
  return true;
}

// Spawn options so a child (and everything it starts) can be stopped as one group.
export const groupSpawn = IS_WIN ? {} : { detached: true };

// Stop a child and its whole process tree. Synchronous, so it also works inside process.on("exit").
export function killTree(child, signal = "SIGTERM") {
  if (!child?.pid) return;
  if (IS_WIN) {
    if (child.exitCode !== null) return; spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore" }); return; }
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch {} }
}
