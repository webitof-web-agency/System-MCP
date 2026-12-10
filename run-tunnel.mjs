// Loads .env then runs tunnel-client against the local gateway.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { tunnelBin } from "./lib.mjs";
if (fs.existsSync(".env")) for (const l of fs.readFileSync(".env", "utf8").split(/\r?\n/)) {
  const m = l.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/); if (m && !l.trim().startsWith("#")) process.env[m[1]] ??= m[2].replace(/^["']|["']$/g, "");
}
for (const k of ["CONTROL_PLANE_API_KEY", "CONTROL_PLANE_TUNNEL_ID"])
  if (!process.env[k] || process.env[k].includes("PASTE")) { console.error(`Missing ${k} in .env`); process.exit(1); }
process.env.MCP_SERVER_URL ??= `http://127.0.0.1:${process.env.GATEWAY_PORT || 3000}/mcp`;
const bin = tunnelBin("tunnel-client-runtime-cloudflared");
if (!bin) { console.error("tunnel-client-runtime-cloudflared not found in bin/. Run: npm run setup"); process.exit(1); }
const p = spawn(bin, ["run", "--log.level=info", "--log.format=struct-text"], { stdio: "inherit" });
p.on("exit", (c) => process.exit(c ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => p.kill(sig));
