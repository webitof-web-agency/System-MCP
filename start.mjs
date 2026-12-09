// npm start                      -> interactive menu
// npm start -- --mode 2 --profile guest|auto|"Profile 2" [--headless] [--tunnel openai|cloudflare|none|cloudflare-named] [--refresh]
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import readline from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { binOf } from "./lib.mjs";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = path.join(ROOT, "chrome-data");
const LAST = path.join(ROOT, ".last.json");
const USER_DATA = path.join(process.env.LOCALAPPDATA, "Google", "Chrome", "User Data");

const MODES = {
  1: "Playwright + DevTools, each with its OWN browser",
  2: "Playwright + DevTools sharing ONE Chrome (same tabs/page)",
  3: "Playwright only",
  4: "DevTools only",
};

const TUNNELS = {
  openai: "OpenAI tunnel (stable; ChatGPT connector uses 'Connection: Tunnel')",
  cloudflare: "Cloudflare quick tunnel (temporary public URL, changes every run)",
  none: "No tunnel (local gateway only)",
  "cloudflare-named": "Cloudflare named tunnel on YOUR domain (stable URL; needs .env)",
};

// Minimal .env reader (KEY=value lines; ignores comments and PASTE_ placeholders).
function readDotEnv() {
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

// Ports: real env vars win, then .env, then defaults.
const DOTENV = readDotEnv();
const GATEWAY_PORT = Number(process.env.GATEWAY_PORT || DOTENV.GATEWAY_PORT || 3000);
const CHROME_PORT = Number(process.env.CHROME_PORT || DOTENV.CHROME_PORT || 9222);

// true if something is already accepting connections on 127.0.0.1:port
const portBusy = (port) => new Promise((res) => {
  const s = net.connect({ port, host: "127.0.0.1" });
  s.once("connect", () => { s.destroy(); res(true); });
  s.once("error", () => res(false));
});

// ---------- args ----------
const argv = process.argv.slice(2);
const flag = (n) => argv.includes(`--${n}`);
const opt = (n) => { const i = argv.indexOf(`--${n}`); return i >= 0 ? argv[i + 1] : undefined; };
const last = fs.existsSync(LAST) ? JSON.parse(fs.readFileSync(LAST, "utf8")) : {};

// ---------- Chrome profiles ----------
function listProfiles() {
  try {
    const st = JSON.parse(fs.readFileSync(path.join(USER_DATA, "Local State"), "utf8")).profile;
    return (st.profiles_order ?? Object.keys(st.info_cache)).filter((d) => st.info_cache[d])
      .map((d) => ({ dir: d, name: st.info_cache[d].name }));
  } catch { return []; }
}
const findChrome = () => [
  "C:/Program Files/Google/Chrome/Application/chrome.exe",
  "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
  path.join(process.env.LOCALAPPDATA, "Google/Chrome/Application/chrome.exe"),
].find(fs.existsSync);

// Chrome (>=136) refuses remote debugging on its default data dir, so "use my profile" = COPY it
// into chrome-data/<profile>-<role>/Default (done once; --refresh to redo). Logins usually carry over.
// "guest" = throwaway profile: fresh temp folder (no logins/history), deleted when you stop.
const tempDirs = [];
function prepareDir(profileDir, role) {
  if (profileDir === "guest") {
    const d = fs.mkdtempSync(path.join(os.tmpdir(), `system-mcp-guest-${role}-`));
    tempDirs.push(d);
    return d;
  }
  if (!profileDir || profileDir === "auto") return path.join(DATA, `automation-${role}`);
  const dest = path.join(DATA, `${profileDir.replace(/\s+/g, "_")}-${role}`);
  if (fs.existsSync(path.join(dest, "Default")) && !flag("refresh")) return dest;
  console.log(`\nCopying Chrome profile "${profileDir}" -> ${dest}  (one time, caches skipped; close Chrome first for best results)`);
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(path.join(USER_DATA, "Local State"), path.join(dest, "Local State"));
  const r = spawnSync("robocopy", [path.join(USER_DATA, profileDir), path.join(dest, "Default"), "/E", "/R:0", "/W:0", "/NFL", "/NDL", "/NJH", "/NJS", "/NP",
    "/XD", "Cache", "Code Cache", "GPUCache", "GrShaderCache", "Service Worker", "DawnCache", "optimization_guide_model_store"], { stdio: "inherit" });
  if (r.status >= 8) { console.error("Profile copy failed."); process.exit(1); }
  return dest;
}

// ---------- menu ----------
async function choose() {
  let mode = opt("mode"), profile = opt("profile"), tunnel = opt("tunnel") ?? (flag("no-tunnel") ? "none" : undefined);
  if (mode && profile !== undefined || !process.stdin.isTTY) {
    return { mode: mode ?? last.mode ?? "1", profile: profile ?? last.profile ?? "auto", tunnel: tunnel ?? last.tunnel ?? "openai" };
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  if (!tunnel) {
    console.log("\nHow should ChatGPT reach this server?");
    Object.entries(TUNNELS).forEach(([k, v], i) => console.log(`  ${i + 1}) ${v}${(last.tunnel ?? "openai") === k ? "   <- last" : ""}`));
    const a = (await rl.question(`Tunnel [${Object.keys(TUNNELS).indexOf(last.tunnel ?? "openai") + 1}]: `)).trim();
    tunnel = a === "" ? last.tunnel ?? "openai" : Object.keys(TUNNELS)[Number(a) - 1] ?? a;
  }
  if (!mode) {
    console.log("\nChoose mode:");
    for (const [k, v] of Object.entries(MODES)) console.log(`  ${k}) ${v}${last.mode === k ? "   <- last" : ""}`);
    mode = (await rl.question(`Mode [${last.mode ?? 1}]: `)).trim() || last.mode || "1";
  }
  if (profile === undefined) {
    const ps = listProfiles();
    console.log("\nChrome profile:");
    console.log("  0) Dedicated automation profile (fresh, remembers logins between runs)");
    console.log(`  g) Guest - temporary, nothing saved, wiped on exit${last.profile === "guest" ? "   <- last" : ""}`);
    ps.forEach((p, i) => console.log(`  ${i + 1}) Copy of your Chrome profile: ${p.name}  [${p.dir}]`));
    const lastIdx = last.profile && last.profile !== "auto" && last.profile !== "guest" ? ps.findIndex((p) => p.dir === last.profile) + 1 : 0;
    const a = (await rl.question(`Profile [${last.profile === "guest" ? "g" : lastIdx}]: `)).trim().toLowerCase();
    const n = a === "" ? lastIdx : Number(a);
    profile = a === "g" || a === "guest" || (a === "" && last.profile === "guest") ? "guest" : n > 0 && ps[n - 1] ? ps[n - 1].dir : "auto";
  }
  rl.close();
  return { mode, profile, tunnel };
}

// ---------- helpers ----------
const children = [];
const kill = (c) => c.pid && spawnSync("taskkill", ["/PID", String(c.pid), "/T", "/F"], { stdio: "ignore" });
const cleanup = () => {
  children.forEach(kill);
  while (tempDirs.length) { try { fs.rmSync(tempDirs.pop(), { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); } catch {} }
};
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP", "SIGBREAK"]) process.on(sig, () => { cleanup(); process.exit(0); });
process.on("exit", cleanup);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(url, secs, what) {
  for (let i = 0; i < secs * 2; i++) { try { if ((await fetch(url)).ok) return; } catch {} await sleep(500); }
  console.error(`Timed out waiting for ${what}`); cleanup(); process.exit(1);
}

// ---------- main ----------
const { mode, profile, tunnel } = await choose();
if (!TUNNELS[tunnel]) { console.error(`Unknown tunnel "${tunnel}" (openai|cloudflare|none|cloudflare-named)`); process.exit(1); }
if (!MODES[mode]) { console.error(`Unknown mode "${mode}" (use 1-4)`); process.exit(1); }
if (tunnel === "openai") { // fail fast, before any browser/gateway is started
  const env = fs.existsSync(path.join(ROOT, ".env")) ? fs.readFileSync(path.join(ROOT, ".env"), "utf8") : "";
  const need = (k) => new RegExp(`^\\s*${k}\\s*=\\s*(?!PASTE|\\s*$)\\S+`, "m").test(env) || process.env[k];
  const missing = ["CONTROL_PLANE_API_KEY", "CONTROL_PLANE_TUNNEL_ID"].filter((k) => !need(k));
  if (missing.length) { console.error(`\nOpenAI tunnel needs ${missing.join(" and ")} in .env (copy .env.example to .env and fill it in).\nOr choose the Cloudflare quick tunnel: npm run start:cloudflare`); process.exit(1); }
}
{ // required tunnel binaries (downloaded by `npm run setup`)
  const bin = tunnel === "openai" ? "tunnel-client-runtime-cloudflared.exe" : tunnel.startsWith("cloudflare") ? "cloudflared.exe" : null;
  if (bin && !fs.existsSync(path.join(ROOT, "bin", bin))) { console.error(`
bin/${bin} not found. Run: npm run setup`); process.exit(1); }
}
let named = null;
if (tunnel === "cloudflare-named") { // fail fast too; keeps a STABLE secret in .env so the URL never changes
  const e = readDotEnv();
  const missing = ["CLOUDFLARE_TUNNEL_TOKEN", "PUBLIC_URL"].filter((k) => !e[k]);
  if (missing.length) { console.error(`\nCloudflare named tunnel needs ${missing.join(" and ")} in .env (see .env.example and README, section "Your own domain").`); process.exit(1); }
  if (!e.MCP_SECRET) {
    e.MCP_SECRET = crypto.randomBytes(16).toString("hex");
    fs.appendFileSync(path.join(ROOT, ".env"), `\n# Auto-generated secret path segment. Part of your connector URL; keep private.\nMCP_SECRET=${e.MCP_SECRET}\n`);
    console.log("Generated MCP_SECRET and saved it to .env");
  }
  named = { token: e.CLOUDFLARE_TUNNEL_TOKEN, url: e.PUBLIC_URL.replace(/\/+$/, ""), secret: e.MCP_SECRET };
}
fs.writeFileSync(LAST, JSON.stringify({ mode, profile, tunnel }));
const headless = flag("headless");
console.log(`
>> Tunnel: ${tunnel}`);
console.log(`\n>> Mode ${mode}: ${MODES[mode]}\n>> Profile: ${profile === "auto" ? "dedicated automation profile" : profile === "guest" ? "guest (temporary, wiped on exit)" : `copy of "${profile}"`}${headless ? "\n>> Headless" : ""}\n`);

const PW = binOf("@playwright/mcp"), DT = binOf("chrome-devtools-mcp");
const dtBase = ["--no-usage-statistics", "--no-performance-crux", ...(headless ? ["--headless"] : [])];
const pwBase = ["--browser", "chrome", ...(headless ? ["--headless"] : [])];
const servers = {};

if (mode === "2") {
  const chrome = findChrome();
  if (!chrome) { console.error("chrome.exe not found"); process.exit(1); }
  const dir = prepareDir(profile, "shared");
  let up = false; try { up = (await fetch(`http://127.0.0.1:${CHROME_PORT}/json/version`)).ok; } catch {}
  if (up) console.log(`Reusing Chrome already listening on :${CHROME_PORT}`);
  else if (await portBusy(CHROME_PORT)) {
    console.error(`\nPort ${CHROME_PORT} is already used by another program (often your normal Chrome with remote debugging on).\nClose it, or set a free port in .env, e.g.  CHROME_PORT=9333`);
    process.exit(1);
  } else {
    const c = spawn(chrome, [`--remote-debugging-port=${CHROME_PORT}`, `--user-data-dir=${dir}`, "--no-first-run", "--no-default-browser-check", ...(headless ? ["--headless=new"] : [])], { stdio: "ignore" });
    children.push(c);
    await waitFor(`http://127.0.0.1:${CHROME_PORT}/json/version`, 30, "Chrome debug port");
    console.log(`Shared Chrome up on :${CHROME_PORT}`);
  }
  servers.playwright = { args: [PW, "--cdp-endpoint", `http://127.0.0.1:${CHROME_PORT}`] };
  servers.devtools = { args: [DT, "--browserUrl", `http://127.0.0.1:${CHROME_PORT}`, "--no-usage-statistics", "--no-performance-crux"] };
} else {
  if (mode !== "4") servers.playwright = { args: [PW, ...pwBase, "--user-data-dir", prepareDir(profile, "playwright")] };
  if (mode !== "3") servers.devtools = { args: [DT, ...dtBase, "--userDataDir", prepareDir(profile, "devtools")] };
}

// Cloudflare quick tunnels are public and unauthenticated, so the MCP path gets a random secret per run.
if (await portBusy(GATEWAY_PORT)) {
  console.error(`\nPort ${GATEWAY_PORT} is already used by another program. Stop it, or set GATEWAY_PORT in .env to a free port\n(and point your Cloudflare public hostname's Service URL at that same port).`);
  cleanup(); process.exit(1);
}
const mcpPath = tunnel === "cloudflare" ? `/mcp/${crypto.randomBytes(16).toString("hex")}` : named ? `/mcp/${named.secret}` : "/mcp";
const env = { ...process.env, GATEWAY_PORT: String(GATEWAY_PORT), GATEWAY_SERVERS: JSON.stringify(servers), GATEWAY_PATH: mcpPath };
const gw = spawn(process.execPath, ["gateway.mjs"], { cwd: ROOT, stdio: "inherit", env });
children.push(gw);
gw.on("exit", (c) => { console.error(`gateway exited (${c})`); cleanup(); process.exit(c ?? 1); });
await waitFor(`http://127.0.0.1:${GATEWAY_PORT}/healthz`, 90, "gateway");

if (tunnel === "none") console.log(`Gateway ready at http://127.0.0.1:${GATEWAY_PORT}${mcpPath} (no tunnel)`);
else if (tunnel === "cloudflare") {
  const cf = spawn(path.join(ROOT, "bin", "cloudflared.exe"), ["tunnel", "--no-autoupdate", "--url", `http://127.0.0.1:${GATEWAY_PORT}`], { stdio: ["ignore", "pipe", "pipe"] });
  children.push(cf);
  let shown = false;
  const onData = (d) => {
    const m = !shown && d.toString().match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
    if (m) {
      shown = true;
      console.log(`
==============================================================
  Paste into ChatGPT as the MCP server URL (valid until you stop):

  ${m[0]}${mcpPath}

  Anyone with this full URL can control the browser. Don't share it.
==============================================================
`);
    }
  };
  cf.stdout.on("data", onData); cf.stderr.on("data", onData);
  cf.on("exit", (c) => { console.error(`cloudflared exited (${c})`); cleanup(); process.exit(c ?? 1); });
} else if (named) {
  // Token goes via env (TUNNEL_TOKEN) so it doesn't appear in the process list.
  const cf = spawn(path.join(ROOT, "bin", "cloudflared.exe"), ["tunnel", "--no-autoupdate", "run"], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TUNNEL_TOKEN: named.token } });
  children.push(cf);
  let shown = false;
  const onData = (d) => {
    if (shown || !/Registered tunnel connection/i.test(d.toString())) return;
    shown = true;
    console.log(`\n==============================================================\n  Paste into ChatGPT / Claude as the MCP server URL:\n\n  ${named.url}${mcpPath}\n\n  Stable: same URL every run. Anyone with it can control the browser.\n==============================================================\n`);
  };
  cf.stdout.on("data", onData); cf.stderr.on("data", onData);
  cf.on("exit", (c) => { console.error(`cloudflared exited (${c})`); cleanup(); process.exit(c ?? 1); });
} else {
  const t = spawn(process.execPath, ["run-tunnel.mjs"], { cwd: ROOT, stdio: "inherit", env });
  children.push(t);
  t.on("exit", (c) => { cleanup(); process.exit(c ?? 0); });
}
