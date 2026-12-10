// Shared helpers for the real-browser tests (node --test). Test ports are separate from a normal run.
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURES = path.join(ROOT, "test", "fixtures");
export const TEST_GATEWAY_PORT = 3311;
export const TEST_CHROME_PORT = 9311;
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Start the real launcher (no tunnel) and wait until the gateway answers.
export async function startStack({ mode = "2", profile = "guest", headless = true, env = {} } = {}) {
  const args = ["start.mjs", "--tunnel", "none", "--mode", mode, "--profile", profile, ...(headless ? ["--headless"] : [])];
  const proc = spawn(process.execPath, args, {
    cwd: ROOT, stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, GATEWAY_PORT: String(TEST_GATEWAY_PORT), CHROME_PORT: String(TEST_CHROME_PORT), ...env },
  });
  let out = "";
  proc.stdout.on("data", (d) => { out += d; });
  proc.stderr.on("data", (d) => { out += d; });
  const exited = new Promise((r) => proc.on("exit", (code, sig) => r(code ?? (sig ? 128 : 1))));
  const health = `http://127.0.0.1:${TEST_GATEWAY_PORT}/healthz`;
  for (let i = 0; ; i++) {
    if (proc.exitCode !== null) throw new Error(`launcher exited early (${proc.exitCode}):\n${out}`);
    try { if ((await fetch(health)).ok) break; } catch {}
    if (i > 180) { proc.kill("SIGINT"); throw new Error(`gateway not ready after 90 s:\n${out}`); }
    await sleep(500);
  }
  const cleanState = () => {
    fs.rmSync(path.join(ROOT, ".last.json"), { force: true });
    fs.rmSync(path.join(ROOT, ".playwright-mcp"), { recursive: true, force: true });
  };
  return {
    url: `http://127.0.0.1:${TEST_GATEWAY_PORT}/mcp`,
    proc,
    log: () => out,
    async stop() {
      if (proc.exitCode === null) proc.kill("SIGINT");
      const code = await exited;
      cleanState();
      return code;
    },
  };
}

// Minimal MCP client against the gateway.
export async function mcp(url) {
  const client = new Client({ name: "system-mcp-test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(url)));
  return {
    client,
    tools: async () => (await client.listTools()).tools.map((t) => t.name),
    call: (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: 120_000 }),
    close: () => client.close(),
  };
}

// ---------- PNG generation (no dependencies) ----------
const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (buf) => { let c = 0xffffffff; for (const v of buf) c = CRC[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, c]);
}
function encodePng(w, h, pixel) {
  const row = w * 3 + 1, raw = Buffer.alloc(row * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(pixel(x, y), y * row + 1 + x * 3);
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr),
    chunk("IDAT", zlib.deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]);
}
export const makePng = (w, h, rgb) => encodePng(w, h, () => rgb);
export function makeNoisePng(w, h, seed) {
  let s = (seed * 2654435761) >>> 0 || 1;
  const rnd = () => { s ^= s << 13; s >>>= 0; s ^= s >>> 17; s ^= s << 5; s >>>= 0; return s & 255; };
  return encodePng(w, h, () => [rnd(), rnd(), rnd()]);
}

// Local fixture server: test/fixtures/*.html, /png/<w>x<h>/<rrggbb>.png, /noise/<w>x<h>/<seed>.png, ?csp=strict.
export async function fixtureServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://x");
    const headers = u.searchParams.get("csp") === "strict" ? { "content-security-policy": "img-src 'self'" } : {};
    let m;
    if ((m = u.pathname.match(/^\/png\/(\d+)x(\d+)\/([0-9a-f]{6})\.png$/i))) {
      const hex = m[3]; const rgb = [0, 2, 4].map((i) => parseInt(hex.slice(i, i + 2), 16));
      return void res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=3600", ...headers }).end(makePng(+m[1], +m[2], rgb));
    }
    if ((m = u.pathname.match(/^\/noise\/(\d+)x(\d+)\/(\d+)\.png$/))) {
      return void res.writeHead(200, { "content-type": "image/png", "cache-control": "max-age=3600", ...headers }).end(makeNoisePng(+m[1], +m[2], +m[3]));
    }
    const file = path.join(FIXTURES, path.normalize(u.pathname).replace(/^([/\\])+/, ""));
    if (!file.startsWith(FIXTURES) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return void res.writeHead(404).end();
    const type = { ".html": "text/html; charset=utf-8", ".json": "application/json", ".js": "text/javascript" }[path.extname(file)] ?? "application/octet-stream";
    res.writeHead(200, { "content-type": type, ...headers }).end(fs.readFileSync(file));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }),
  };
}

// Temporary guest profile folders currently on disk.
export const guestDirs = () =>
  fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith("system-mcp-guest-")).map((n) => path.join(os.tmpdir(), n));

// Our processes still alive (Linux /proc; elsewhere returns []), excluding this test process and its ancestors.
export function strayProcs() {
  if (process.platform !== "linux") return [];
  const ancestors = new Set();
  for (let pid = process.pid; pid > 1;) {
    ancestors.add(pid);
    try { pid = Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[1]); } catch { break; }
  }
  const out = [];
  for (const d of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(d) || ancestors.has(Number(d))) continue;
    let cmd; try { cmd = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").replace(/\0/g, " ").trim(); } catch { continue; }
    if (/gateway\.mjs|chrome-devtools-mcp\/|@playwright\/mcp\/|system-mcp-guest/.test(cmd)) out.push(`${d} ${cmd.slice(0, 160)}`);
  }
  return out;
}

// Decode an image inside a page (via <img> + canvas) and read one pixel / its size. The page must allow data: images.
const decodeExpr = (b64, mime, body) => `(async () => { const img = new Image(); img.src = "data:${mime};base64,${b64}"; await img.decode();
  const c = document.createElement("canvas"); c.width = img.naturalWidth; c.height = img.naturalHeight;
  const g = c.getContext("2d"); g.drawImage(img, 0, 0); ${body} })()`;
async function evalIn(cdp, sessionId, expression) {
  const r = await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId);
  if (r.exceptionDetails) throw new Error(`decode failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
  return r.result.value;
}
export const pixelAt = (cdp, sessionId, b64, mime, x, y) =>
  evalIn(cdp, sessionId, decodeExpr(b64, mime, `return Array.from(g.getImageData(${Math.floor(x)}, ${Math.floor(y)}, 1, 1).data.slice(0, 3));`));
export const imageSize = (cdp, sessionId, b64, mime) =>
  evalIn(cdp, sessionId, decodeExpr(b64, mime, "return { width: c.width, height: c.height };"));

// Our own CDP session to the first page whose URL contains `urlPart` (test-side inspection).
export async function pageSession(port, urlPart) {
  const { Cdp, browserWsUrl } = await import("../cdp.mjs");
  const cdp = await Cdp.connect(await browserWsUrl(port));
  const { targetInfos } = await cdp.send("Target.getTargets");
  const t = targetInfos.find((i) => i.type === "page" && i.url.includes(urlPart));
  if (!t) { cdp.close(); throw new Error(`no page with ${urlPart}: ${targetInfos.map((i) => i.url).join(", ")}`); }
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
  const evaluate = async (expression) => (await cdp.send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, sessionId)).result.value;
  return { cdp, sessionId, evaluate, close: () => cdp.close() };
}
