# System MCP — Playwright + Chrome DevTools MCP behind one endpoint

One command starts **Playwright MCP** and **Chrome DevTools MCP**, merges them into a single MCP endpoint
(`http://127.0.0.1:3000/mcp`), and optionally exposes it to ChatGPT / Claude / Codex through a tunnel.

```
ChatGPT / Claude / Codex ──► tunnel (optional) ──► gateway :3000 ──┬─► Playwright MCP ─┐
                                                                   └─► DevTools MCP  ──┴─► Chrome
```

**Teams:** every person runs their own copy on their own PC with **their own tunnel and URL** — see [section 4](#4-teams--multiple-people).

## 1. Setup (once per person / PC)

Requirements: **Windows 10/11, Linux (x64/arm64) or macOS**, Node 22+, Google Chrome (or Chromium), Git.

Windows (PowerShell):

```powershell
git clone <this repo>  "System MCP"
cd "System MCP"
npm install
npm run setup                # downloads cloudflared + OpenAI tunnel-client into bin/ (SHA-256 verified)
copy .env.example .env       # then fill in YOUR values (only needed for tunnel options 1 and 4)
```

Linux / macOS (bash/zsh):

```bash
git clone <this repo> system-mcp && cd system-mcp
npm install
npm run setup                # same binaries, Linux/macOS build (needs unzip or python3 to extract)
cp .env.example .env         # then fill in YOUR values (only needed for tunnel options 1 and 4)
```

### Linux notes
- **Chrome**: Google Chrome from google.com (`/opt/google/chrome/chrome`) works out of the box. Chromium, Flatpak or
  Snap browsers are found automatically (`chromium`, `chromium-browser`, `~/.var/app/...`, `~/snap/chromium/...`) and
  their path is passed to both tools. If yours isn't found, set `CHROME_PATH` (and for profile copies,
  `CHROME_USER_DATA_DIR`) in `.env`.
- **No display** (SSH, server, container): if neither `DISPLAY` nor `WAYLAND_DISPLAY` is set, the launcher switches
  to `--headless` by itself.
- **cloudflared**: `npm run setup` puts it in `bin/`. A `cloudflared` from your package manager on `PATH` also works.
- **Profile copies** keep logins best-effort: Chrome on Linux encrypts them with your desktop keyring (GNOME Keyring /
  KWallet), so they carry over for the same user on the same machine only.
- **Root / containers**: Chrome refuses to run as root without `--no-sandbox`; run as a normal user instead.
- Stable-URL launcher: `./start-cloudflare-stable.sh` (twin of the Windows `.bat`).

`bin/` (≈62 MB), `.env`, `chrome-data/` and `node_modules/` are git-ignored, so they are never committed.
`npm run setup --force` re-downloads the binaries.

## 2. Run

```powershell
npm start
```

You are asked three things (Enter = repeat your last answer):

| Question | Options |
|---|---|
| **Tunnel** – how ChatGPT/Claude reaches this PC | 1 OpenAI tunnel · 2 Cloudflare quick tunnel · 3 No tunnel · 4 Cloudflare named tunnel (your domain) |
| **Mode** – which tools / how many browsers | 1 both, separate browsers · 2 both, **one shared Chrome** · 3 Playwright only · 4 DevTools only |
| **Profile** – which Chrome profile | 0 dedicated automation profile · **g** guest (temporary) · 1..n copy of one of your Chrome profiles |

Skip the menu with flags:

```powershell
npm start -- --tunnel none --mode 2 --profile guest
npm start -- --tunnel cloudflare --mode 1 --profile auto --headless
npm start -- --mode 3 --profile "Profile 2" --refresh     # re-copy that Chrome profile
```

Shortcuts: `npm run start:separate | start:shared | start:playwright | start:devtools | start:cloudflare | start:domain`.
Stop everything with **Ctrl+C** (browsers, gateway and tunnel are shut down and guest profiles deleted; this can take a few seconds). Press Ctrl+C again to force it.

### Modes
- **1 – separate**: Playwright and DevTools each launch their own Chrome. Independent tabs.
- **2 – shared**: one Chrome is started with remote debugging on port 9222; both tools drive the *same* tabs
  (e.g. Playwright clicks, DevTools reads the console/network of that same page). Mode 2 also has the extras below.
- **3 / 4**: only one of the two tools.
- When both tools run, tool names are prefixed: `playwright__browser_navigate`, `devtools__list_pages`.
  With a single tool the original names are kept.

### Mode 2 extras
In mode 2 the gateway starts and owns the shared Chrome, which gives it these extra features:

- **AI marker.** Every tab the AI controls gets a blue frame, an "AI controlled · System MCP" label, a dot that
  follows the AI's cursor, a ripple where it clicks, an outline on the field it types into, and a short label for the
  current action ("Clicking", "Typing", …). The marker never blocks clicks, isn't in the page text the AI reads, and is
  hidden while the AI takes a screenshot or records the screen.
- **Show / hide the browser live.** Press **h** in the launcher's terminal, or ask the AI to use
  `system__browser_visibility` (`visible`, `headless` or `toggle`). Chrome restarts in the other mode on the **same
  profile**; the gateway, tunnel and URL keep running. Open tabs close and an action running at that moment fails;
  logins stay (a guest profile is kept until you stop). With no display, showing the browser is refused.
- **Closed window or crash.** If you close the Chrome window (or it crashes), the terminal prints
  `Browser closed, it reopens on the next AI action` and the next AI call reopens it in the same mode and profile.
  Press **h** to reopen it straight away.
- **Images to the AI.** `system__page_images` finds the images on the page the AI is using (img/srcset, picture, CSS
  backgrounds, inline SVG, `data:` images, favicon, og:image) and returns them **as images** to ChatGPT / Claude,
  with each one's source URL, alt text, size and location; SVGs also come back as code. Nothing is saved to disk.
  Defaults: 10 images per call (`limit`, up to 50; `offset` pages through), images under 32 px skipped (`minSize`),
  shrunk to 1568 px on the long side (`maxEdge`, 256–4096), `scroll: true` scrolls first for lazy images,
  `selector` limits it to part of the page, `url` picks another tab. Very large answers (over ~8 MB) list the rest as
  text only.
- **Extensions.** DevTools' extension tools are on: `devtools__list_extensions`, `install_extension`,
  `trigger_extension_action` (opens an extension's toolbar popup), `reload_extension`, `uninstall_extension`.
  Extensions already in your profile also work on pages as usual. `install_extension` only accepts folders inside the
  system temp folder (`%TEMP%` / `/tmp`): DevTools' own safety limit, kept on purpose. Checked with Chrome 157.
- If Chrome was **already running** on the debugging port before you started, it is reused: the marker, images and
  extensions work, but show/hide and reopening are off (System MCP didn't start that Chrome, so it won't restart it).

### Profiles
- **0 – automation profile**: fresh, persistent profile in `chrome-data/`. Log in once, it remembers.
- **g – guest**: empty temporary profile, deleted when you stop. Nothing is saved.
- **1..n – copy of your real profile**: Chrome (136+) blocks remote debugging on its default data folder, so the
  profile is *copied* (caches skipped) into `chrome-data/` once. Logins usually carry over, but that is best-effort.
  Close Chrome first for a clean copy. It is a snapshot; use `--refresh` to re-copy.
  In mode 1 two copies are made (one per tool), because two Chromes cannot share one data folder.

### Telemetry
Off by default: DevTools runs with `--no-usage-statistics --no-performance-crux` (and
`CHROME_DEVTOOLS_MCP_NO_USAGE_STATISTICS=1`).

## 3. Tunnels

> **Security first.** This server controls a real browser. Anyone who can reach the URL can click, type, read
> cookies and page content. Never post the URL publicly. Prefer **guest** or the automation profile for anything
> exposed through a tunnel; avoid copies of profiles with sensitive logins.

Configuration lives in `.env` (copy of [.env.example](.env.example), which documents every key).

### 1) OpenAI tunnel (ChatGPT, Codex, Responses API)
Stable address, authenticated by OpenAI. Does **not** work for Claude.

1. Create **your own** tunnel: <https://platform.openai.com/settings/organization/tunnels> → copy the `tunnel_…` ID.
2. Create a runtime API key with *Tunnels: Read + Use*: <https://platform.openai.com/settings/organization/api-keys>
   (not an admin key).
3. Put both in `.env`:
   ```env
   CONTROL_PLANE_API_KEY=sk-...
   CONTROL_PLANE_TUNNEL_ID=tunnel_0123456789abcdef0123456789abcdef
   ```
4. `npm start` → tunnel **1**. Check health: `curl http://127.0.0.1:8080/readyz` (UI: `http://127.0.0.1:8080/ui`).
5. ChatGPT → Settings → Connectors → add a custom MCP server → **Connection: Tunnel** → pick your tunnel.
   Keep `npm start` running; the connector only works while the daemon is up.

The binary is the official `openai/tunnel-client` release (v0.0.22, downloaded by `npm run setup`).

### 2) Cloudflare quick tunnel (temporary URL, no account)
1. `npm start` → tunnel **2** (or `npm run start:cloudflare`).
2. Copy the printed URL: `https://<random>.trycloudflare.com/mcp/<secret>`.
3. Paste it into your client as the MCP server URL (no authentication).

The hostname **and** the secret change every run, so update the connector each time. Quick tunnels are for
testing; Cloudflare gives no uptime guarantee.

### 3) No tunnel
Local only: `http://127.0.0.1:3000/mcp`. Use this for Claude Code / Codex on the same PC (section 5).

### 4) Cloudflare named tunnel — your own domain (stable URL)
Requires a Cloudflare account with your domain's DNS on Cloudflare. You can create **many tunnels in one account**
(check your plan's limits). Create a *new* tunnel for each PC: a tunnel's public hostnames route to services reachable
from the machine where *its connector runs*, so an existing tunnel whose connector lives elsewhere can't reach this
PC's `127.0.0.1:3000`.

1. Cloudflare dashboard → **Zero Trust → Networks → Tunnels** (menu names move around; look for *Cloudflare
   Tunnels*) → **Create a tunnel** → *Cloudflared* → give it a name (e.g. `system-mcp-yourname`).
2. On the install screen pick your OS (any is fine) and copy the **token** — the long `eyJ…` string after
   `cloudflared.exe service install` (use the copy button next to the command).
   **Do not** run the `.msi` or `service install` command, and don't use the Docker tab: this launcher runs
   `bin/cloudflared` itself and stops it on Ctrl+C. A system service would keep the tunnel up forever, and inside
   Docker `127.0.0.1` would not reach the gateway.
3. Add the route (**Public Hostname / "Add published application"**):
   - Subdomain: e.g. `devmcp`, Domain: your domain → hostname `devmcp.example.com`
   - **Path: leave empty**
   - **Service URL: `http://127.0.0.1:3000`** (`http://`, not `https://`; match `GATEWAY_PORT` if you changed it)
   - Click **Add route**. DNS is created automatically (can take a minute).
4. In `.env`:
   ```env
   CLOUDFLARE_TUNNEL_TOKEN=eyJhIjoi...        # token only
   PUBLIC_URL=https://devmcp.example.com      # no trailing slash, no path
   ```
5. `npm start` → tunnel **4** (or `npm run start:domain`). On first run a random `MCP_SECRET` is generated and saved
   to `.env`, so the URL stays the same on every run:
   ```
   https://devmcp.example.com/mcp/<MCP_SECRET>
   ```
6. In ChatGPT / Claude, paste that **full URL including `/mcp/<secret>`** as the MCP server URL (authentication:
   *None* — the secret in the path is the protection). Plain `…/mcp` returns 404 by design.

The URL is stable but only answers while `npm run start:domain` is running.
**Rotate the secret** (e.g. if the URL leaked): delete the `MCP_SECRET` line from `.env`, restart, update the connector.

(CLI alternative to the dashboard: `bin\cloudflared.exe tunnel login`, `tunnel create`, `tunnel route dns …`; the token
method above is simpler.)

## 4. Teams / multiple people

**Rule: one tunnel + one URL per person.** A URL leads to exactly one place, so it cannot send each caller to their own PC.

> **Never share one tunnel token (Cloudflare) or tunnel ID (OpenAI) between machines.** Several connectors on one tunnel
> are treated as *replicas* and requests are spread across them — a colleague's ChatGPT could end up driving **your**
> browser (or get random 404s if secrets differ).

Same account and domain are fine; just give everyone their own tunnel and subdomain:

| Person | Tunnel (Cloudflare) | Hostname | Token + secret |
|---|---|---|---|
| Harsh | `system-mcp-harsh` | `devmcp.example.com` | own token, own `MCP_SECRET` |
| Anna | `system-mcp-anna` | `anna-mcp.example.com` | own token, own `MCP_SECRET` |
| Ben | `system-mcp-ben` | `ben-mcp.example.com` | own token, own `MCP_SECRET` |

**Admin (owner of the Cloudflare account):** for each person create a tunnel and a public hostname →
`http://127.0.0.1:3000` (steps in [3.4](#4-cloudflare-named-tunnel--your-own-domain-stable-url)); send them *only*
their own token and hostname via a private channel.
**Each person:** clone the repo → `npm install` → `npm run setup` → `copy .env.example .env` → fill in their token and
`PUBLIC_URL` → `npm run start:domain` → paste *their* URL into *their* ChatGPT/Claude. Their `MCP_SECRET` is generated
on their own PC. (If two people share one PC, give each a different `GATEWAY_PORT` and matching Service URL.)

Alternatives: everyone uses tunnel **2** (free, URL changes each run), or each person creates their own **OpenAI
tunnel** (own tunnel ID + key). If people have their own Cloudflare accounts, no tokens need to be handed out.

**ChatGPT workspaces:** a connector added by a workspace admin is typically shared with the whole workspace — everyone
then hits that single URL (= one machine, one shared browser, collisions). Whether members can add personal connectors
depends on your workspace's admin settings, so check with your admin.

**One shared URL on purpose?** Possible only as one machine serving everybody, which today means one shared browser
(people step on each other). Per-caller browser sessions would be a gateway change; routing callers to *their own*
PCs behind one URL would need a cloud relay with per-user login (OAuth). Neither is built.

## 5. Connect your AI client

The tunnel is only needed when the client is *not* on this PC. For Claude Code / Codex on the same machine use the
local URL (start with tunnel **3**).

### ChatGPT
Use tunnel 1 (OpenAI) as above, or paste a Cloudflare URL (tunnel 2 or 4) as a custom MCP server (Developer mode may
need enabling under Settings → Connectors → Advanced; authentication: *None*).

### Claude Code
```powershell
claude mcp add --transport http browser http://127.0.0.1:3000/mcp
# add --scope user to make it available in every project;  verify with: claude mcp list
```

### Codex
`~/.codex/config.toml` (Windows: `C:\Users\<you>\.codex\config.toml`):
```toml
[mcp_servers.browser]
url = "http://127.0.0.1:3000/mcp"
```
Older Codex versions only support stdio servers: update Codex, or use the direct stdio commands below.

### Claude Desktop / claude.ai
Remote connectors need a public HTTPS URL: use tunnel 2 or 4, then Settings → Connectors → Add custom connector.
To use it only in Claude Desktop on this PC, bridge the local URL in `claude_desktop_config.json`:
```json
{ "mcpServers": { "browser": { "command": "npx", "args": ["-y", "mcp-remote", "http://127.0.0.1:3000/mcp"] } } }
```

### Without the gateway (Claude Code / Codex only)
```powershell
claude mcp add playwright -- npx -y @playwright/mcp@latest
claude mcp add chrome-devtools -- npx -y chrome-devtools-mcp@latest --no-usage-statistics --no-performance-crux
codex mcp add playwright -- npx -y @playwright/mcp@latest
codex mcp add chrome-devtools -- npx -y chrome-devtools-mcp@latest --no-usage-statistics --no-performance-crux
```
Simpler, but you lose shared-browser mode, the profile menu, guest mode and the single endpoint.

> CLI syntax above is from the tools' documentation and was not executed here; if a command errors, run
> `claude mcp add --help` / `codex mcp add --help`.

## 6. Troubleshooting
- **"cloudflared / tunnel-client-runtime-cloudflared not found in bin/ or on PATH"** – the binaries are not committed; run `npm run setup`.
- **"OpenAI tunnel needs … in .env"** / **"Cloudflare named tunnel needs … in .env"** – fill `.env` (see
  `.env.example`), or pick another tunnel.
- **Random 404s or someone else's browser responds** – two PCs are using the same tunnel token / tunnel ID. Give
  each person their own tunnel (section 4).
- **Port 3000 busy** – set `GATEWAY_PORT=3001` in `.env` (and the Cloudflare Service URL to the same port).
- **Port 9222 busy / "Reusing Chrome already listening"** – another Chrome with remote debugging is open; close it, or
  that Chrome is reused (and then your chosen profile is ignored).
- **"Can't switch: Chrome was already running before System MCP started."** – a Chrome with remote debugging was
  already open on the port, so it was reused (mode 2). Close it and start again to get show/hide back.
- **"Can't show the browser: no display (DISPLAY/WAYLAND_DISPLAY unset)."** – you're on SSH or a server; the
  browser can only run headless there.
- **"The browser is restarting; retry in a few seconds."** – a show/hide switch was in progress; the AI just retries.
- **The blue AI marker shows up in a screenshot** – after updating `@playwright/mcp` / `chrome-devtools-mcp`, a
  screenshot or recording tool may have been renamed. The gateway hides the marker for tools whose name contains
  `screenshot` and between `…screencast_start` and `…screencast_stop`; report the new name so the rule can be extended.
- **Profile copy errors / missing logins** – close Chrome and run with `--refresh`; or use profile 0 and log in once.
- **Leftover `system-mcp-guest-*` folders in `%TEMP%` / `/tmp`** – only after a force-kill; safe to delete.
- **Linux: "Google Chrome / Chromium not found"** – install Chrome or Chromium, or set `CHROME_PATH` in `.env`.
- **Linux: profile menu shows no profiles** – set `CHROME_USER_DATA_DIR` (e.g. `~/.config/google-chrome`) in `.env`.
- **Linux: `npm run setup` "Extraction failed"** – install `unzip` (`sudo dnf install unzip` / `sudo apt install unzip`).
- **"refused request with Origin …" in the log** – a web page tried to call the gateway (DNS-rebinding guard). MCP
  clients don't send an Origin, so this is expected to block only browsers.
- **Tools not showing in the client** – the client must reach the exact URL printed/documented above; with tunnel 2/4
  the path includes the secret (`/mcp/<secret>`), plain `/mcp` returns 404 by design.
- **Cloudflare named tunnel exits immediately** – the token is wrong/expired; copy it again from the dashboard.
- **Cloudflare hostname doesn't resolve yet** – DNS can take a minute after "Add route".

## 7. Files
| File | Purpose |
|---|---|
| `start.mjs` | Interactive launcher (menu, profiles, Chrome, gateway, tunnel). |
| `gateway.mjs` | Merges the MCP servers into one streamable-HTTP endpoint; in mode 2 owns Chrome and adds the `system__*` tools. |
| `chrome.mjs` / `cdp.mjs` | Mode 2: start/stop/restart the shared Chrome; minimal DevTools-protocol client (Node's built-in WebSocket). |
| `copilot.mjs` / `overlay.js` | Mode 2: the AI marker drawn in every tab, hidden around screenshots. |
| `images.mjs` | Mode 2: `system__page_images`. |
| `test/` | Real-browser tests: `npm test` (Linux/macOS; uses ports 3311/9311). |
| `run-tunnel.mjs` | Starts OpenAI `tunnel-client` using `.env`. |
| `setup.mjs` | `npm run setup`: downloads + verifies the official `bin/` binaries. |
| `lib.mjs` | Cross-platform helpers: MCP server binaries, Chrome + profile folders, profile copy, process cleanup, tunnel binaries. |
| `start-cloudflare-stable.bat` / `.sh` | Double-click / one-command launcher for the named Cloudflare tunnel (Windows / Linux, macOS). |
| `.env.example` | Documented template of every setting. Copy to `.env`. |
| `.env` | **Your** secrets (tokens, keys, `MCP_SECRET`). Git-ignored. |
| `bin/` | `tunnel-client` and `cloudflared` (official releases). Git-ignored; created by `npm run setup`. |
| `chrome-data/` | Automation profile + copied profiles. Git-ignored. |
| `.last.json` | Your last menu answers. Git-ignored. |
