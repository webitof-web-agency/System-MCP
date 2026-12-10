// Aggregates MCP servers into ONE streamable-HTTP endpoint (http://127.0.0.1:PORT/mcp).
// Normally launched by start.mjs, which passes GATEWAY_SERVERS (JSON). Standalone default: both servers, separate browsers.
import http from "node:http";
import { binOf, noDisplay } from "./lib.mjs";
import fs from "node:fs";
import { createChrome } from "./chrome.mjs";
import { createCopilot, actionLabel } from "./copilot.mjs";
import { pageImages, PAGE_IMAGES_TOOL } from "./images.mjs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ListToolsRequestSchema, CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const PORT = Number(process.env.GATEWAY_PORT || 3000);
const HOST = "127.0.0.1";
const MCP_PATH = process.env.GATEWAY_PATH || "/mcp";

// Telemetry OFF by default for everything we launch.
const NO_TELEMETRY = { CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS: "1", DO_NOT_TRACK: "1" };
const DEVTOOLS_PRIVACY = ["--no-usage-statistics", "--no-performance-crux"];

const servers = process.env.GATEWAY_SERVERS
  ? JSON.parse(process.env.GATEWAY_SERVERS)
  : {
      playwright: { args: [binOf("@playwright/mcp"), "--browser", "chrome"] },
      devtools: { args: [binOf("chrome-devtools-mcp"), ...DEVTOOLS_PRIVACY] },
    };

// Upstream MCP servers. Restartable (mode 2 restarts them when Chrome restarts); `clients` is mutated in place.
const clients = {};
async function connectUpstreams() {
  for (const [name, spec] of Object.entries(servers)) {
    const c = new Client({ name: `gateway-${name}`, version: "1.0.0" });
    await c.connect(new StdioClientTransport({
      command: process.execPath, args: spec.args, stderr: "inherit",
      env: { ...process.env, ...NO_TELEMETRY },
    }));
    clients[name] = c;
    console.error(`[gateway] connected to ${name}`);
  }
}
async function closeUpstreams() {
  const cs = Object.entries(clients);
  for (const [name] of cs) delete clients[name];
  await Promise.allSettled(cs.map(([, c]) => c.close()));
}

// Mode 2: the gateway owns the shared Chrome (start.mjs passes GATEWAY_CHROME).
const chromeSpec = process.env.GATEWAY_CHROME ? JSON.parse(process.env.GATEWAY_CHROME) : null;
const chrome = chromeSpec ? createChrome(chromeSpec) : null;
if (chrome) await chrome.start();
await connectUpstreams();
const prefixed = Object.keys(servers).length > 1; // single server -> original tool names

// ---------- mode 2: browser state, live switch, relaunch after close ----------
const MSG = {
  restarting: "The browser is restarting; retry in a few seconds.",
  notOwned: "Can't switch: Chrome was already running before System MCP started.",
  noDisplay: "Can't show the browser: no display (DISPLAY/WAYLAND_DISPLAY unset).",
  busy: "A switch is already in progress.",
  visible: "Browser is now visible.",
  headless: "Browser is now headless.",
  closed: "Browser closed, it reopens on the next AI action",
};
let browserState = "ready"; // "ready" | "switching" | "closed"
// Co-pilot: the gateway's own CDP link for the AI marker (and, later, images). Re-attached after every (re)start.
const copilot = chrome ? createCopilot({ port: chromeSpec.port, overlaySource: fs.readFileSync(new URL("./overlay.js", import.meta.url), "utf8") }) : null;
const afterBrowserStart = async () => { if (copilot) await copilot.attach(); };
await afterBrowserStart().catch((e) => console.error("[copilot] attach failed", e.message));

if (chrome) chrome.onUnexpectedExit(() => {
  if (browserState === "switching") return;
  browserState = "closed";
  copilot?.detach();
  closeUpstreams();
  console.error(MSG.closed);
});

async function switchVisibility(mode = "toggle") {
  if (!chrome.owned) return { ok: false, headless: chrome.headless, message: MSG.notOwned };
  if (browserState === "switching" || ensuring) return { ok: false, headless: chrome.headless, message: MSG.busy };
  const target = mode === "toggle" ? !chrome.headless : mode === "headless";
  if (!target && noDisplay()) return { ok: false, headless: chrome.headless, message: MSG.noDisplay };
  if (browserState === "ready" && target === chrome.headless) return { ok: true, headless: target, message: target ? MSG.headless : MSG.visible };
  const wasClosed = browserState === "closed";
  browserState = "switching";
  try {
    copilot?.detach();
    await closeUpstreams();
    if (wasClosed) { chrome.headless = target; await chrome.start(); } else await chrome.restart({ headless: target });
    await connectUpstreams();
    await afterBrowserStart().catch((e) => console.error("[copilot] attach failed", e.message));
    browserState = "ready";
    return { ok: true, headless: target, message: target ? MSG.headless : MSG.visible };
  } catch (e) {
    browserState = chrome.running ? "ready" : "closed";
    if (browserState === "ready" && !Object.keys(clients).length) await connectUpstreams().catch(() => {});
    return { ok: false, headless: chrome.headless, message: `Switch failed: ${e.message}` };
  }
}

// Relaunch Chrome (same mode and profile) on the next call after it was closed. Concurrent callers share one relaunch.
let ensuring = null;
function ensureBrowser() {
  if (!chrome || browserState !== "closed" || !chrome.owned) return Promise.resolve();
  return ensuring ??= (async () => {
    try {
      await chrome.start();
      await connectUpstreams();
      await afterBrowserStart().catch((e) => console.error("[copilot] attach failed", e.message));
      browserState = "ready";
      console.error(`[gateway] Browser reopened (${chrome.headless ? "headless" : "visible"})`);
    } finally { ensuring = null; }
  })();
}

const SYSTEM_TOOLS = chrome ? [{
  name: "system__browser_visibility",
  description: "Show or hide the shared Chrome window by restarting it visible or headless. Open tabs close and any running action is interrupted; logins in the profile are kept.",
  inputSchema: { type: "object", properties: { mode: { type: "string", enum: ["visible", "headless", "toggle"], default: "toggle" } } },
}, PAGE_IMAGES_TOOL] : [];
const textResult = (text, isError = false) => ({ content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) });

// The last complete upstream list is kept, so the tool list stays the same while Chrome restarts.
let cachedTools = [];
async function listAll() {
  if (browserState === "ready" && Object.keys(clients).length === Object.keys(servers).length) {
    const tools = [];
    for (const [name, c] of Object.entries(clients))
      for (const t of (await c.listTools()).tools) tools.push({ ...t, name: prefixed ? `${name}__${t.name}` : t.name });
    cachedTools = tools;
  }
  return [...cachedTools, ...SYSTEM_TOOLS];
}

function route(full) {
  if (!prefixed) { const [n] = Object.keys(clients); return [clients[n], full]; }
  const i = full.indexOf("__");
  return [clients[full.slice(0, i)], full.slice(i + 2)];
}

// Around every proxied call in mode 2: show the action label; keep the marker out of screenshots and recordings.
let recording = false;
async function withMarker(fullName, call) {
  copilot.setAction(actionLabel(fullName)).catch(() => {});
  const shot = /screenshot/i.test(fullName);
  const recStart = /screencast_start$/.test(fullName), recStop = /screencast_stop$/.test(fullName);
  if (shot || recStart) await copilot.setHidden(true).catch(() => {});
  let result, ok = false;
  try { result = await call(); ok = !result?.isError; return result; }
  finally {
    if (recStart && ok) recording = true;
    if (recStop) recording = false;
    if (!recording && (shot || recStart || recStop)) copilot.setHidden(false).catch(() => {});
  }
}

function makeServer() {
  const s = new Server({ name: "system-mcp-gateway", version: "1.0.0" }, { capabilities: { tools: {} } });
  s.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: await listAll() }));
  s.setRequestHandler(CallToolRequestSchema, async (req) => {
    if (req.params.name === "system__browser_visibility" && chrome) {
      const r = await switchVisibility(req.params.arguments?.mode ?? "toggle");
      return textResult(r.message, !r.ok);
    }
    if (chrome) {
      if (browserState === "switching") return textResult(MSG.restarting, true);
      if (browserState === "closed") {
        try { await ensureBrowser(); } catch (e) { return textResult(`Couldn't reopen the browser: ${e.message}`, true); }
      }
    }
    if (req.params.name === PAGE_IMAGES_TOOL.name && copilot) {
      try { return await pageImages(copilot, req.params.arguments ?? {}); }
      catch (e) { return textResult(`Couldn't read the page's images: ${e.message}`, true); }
    }
    const [client, name] = route(req.params.name);
    if (!client) throw new Error(`Unknown tool: ${req.params.name}`);
    const call = () => client.callTool({ name, arguments: req.params.arguments ?? {} });
    return copilot ? withMarker(req.params.name, call) : call();
  });
  return s;
}

// DNS-rebinding guard (MCP spec: servers MUST validate Origin). A web page in the user's own browser can reach
// 127.0.0.1 through a rebound hostname; browsers then send its Origin. MCP clients (ChatGPT/Claude backends,
// Claude Code, Codex, tunnels) send no Origin, and local tools like MCP Inspector send a loopback one.
const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);
const originAllowed = (origin) => {
  if (!origin) return true;
  try { return LOOPBACK.has(new URL(origin).hostname); } catch { return false; }
};

const httpServer = http.createServer(async (req, res) => {
  if (req.url === "/healthz") return void res.writeHead(200).end("ok");
  if (new URL(req.url, "http://x").pathname !== MCP_PATH) return void res.writeHead(404).end();
  if (!originAllowed(req.headers.origin)) {
    console.error(`[gateway] refused request with Origin ${req.headers.origin}`);
    return void res.writeHead(403).end();
  }
  const server = makeServer(); // stateless: fresh server+transport per request, shared upstream clients
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); server.close(); });
  try { await server.connect(transport); await transport.handleRequest(req, res); }
  catch (e) { console.error("[gateway] error", e); if (!res.headersSent) res.writeHead(500).end(); }
});
httpServer.listen(PORT, HOST, () => console.error(`[gateway] MCP endpoint: http://${HOST}:${PORT}${MCP_PATH}  (tools: ${Object.keys(clients).join(" + ")})`));

// "h" in the launcher's terminal (mode 2): start.mjs asks over IPC, the answer is printed there.
process.on("message", async (m) => {
  if (m?.cmd !== "toggle-headless") return;
  const r = chrome ? await switchVisibility("toggle") : { ok: false, message: "Show/hide works in mode 2 only." };
  process.send?.({ ok: r.ok, message: r.message });
});

let exiting = false;
const shutdown = async () => {
  if (exiting) return; exiting = true;
  httpServer.close();
  copilot?.detach();
  await closeUpstreams();
  if (chrome) await chrome.stop().catch((e) => console.error("[gateway] chrome stop", e));
  process.exit(0);
};
process.on("SIGINT", shutdown); process.on("SIGTERM", shutdown);
