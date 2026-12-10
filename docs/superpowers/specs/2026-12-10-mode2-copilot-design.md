# Mode 2 "co-pilot": see the AI, switch headless live, hand images to the AI

Date: 2026-12-10 · Status: ready for approval (builder check done) · Approach: **A** (the gateway connects to the shared Chrome itself)

## Why

The user runs System MCP almost always in **mode 2** (Playwright + DevTools sharing one Chrome) and connects it to
ChatGPT / Claude. Three problems with today's setup:

1. **You can't see what the AI is doing.** Clicks and typing arrive through Chrome's debugging protocol, so the real
   mouse cursor never moves and nothing marks which Chrome window the AI controls (the user often has their own
   Chrome open next to it). Tools like Antigravity and Codex show a blue outline and a cursor; the user wants that.
2. **Headless vs. visible is fixed at start.** Switching means Ctrl+C and starting again. The user wants to watch the
   AI at times and hide the window at others without restarting the launcher or losing the tunnel URL.
3. **Getting images out of a page is manual** (Inspect → find the URL → open in a tab → copy). The user wants the AI to
   find every image the browser can see and pass it **straight to the AI**: the AI looks at it, gives back SVG code,
   and lists the original links. **Nothing is saved to disk.**

## Goals

- G1 **Visual marker** on every tab of the shared Chrome: a blue frame around the page and an "AI controlled" label,
  a visible cursor dot that follows the AI's mouse, a ripple on each click, and an outline on the element being typed
  into. Optionally a short label showing the current action ("Clicking", "Typing", ...). The marker never shows in
  what the AI sees (screenshots) and never blocks clicks.
- G2 **Live headless ⇄ visible switch**, triggered by pressing `h` in the launcher's terminal **or** by an AI tool.
  It keeps the same profile (logins stay), the same gateway, the same tunnel and URL.
- G3 **Image tool** for the AI: it collects page images (`<img>` taking the largest `srcset` candidate, `<picture>`,
  CSS `background-image`, inline `<svg>`, `data:` URIs, favicon / `og:image`), reads their bytes from the browser and
  returns them as MCP image content plus text (source URL, alt, natural size, type, where on the page). SVG is
  returned as code.
- G4 **Extensions:** enable chrome-devtools-mcp's extension tools in mode 2 (list / install / trigger an extension's
  popup or side panel), **if** a quick test shows they work with Google Chrome 157. Otherwise ship without them and
  document why.

## Non-goals

- Modes 1, 3 and 4 get none of this; they keep working exactly as today.
- No saving images to disk, no download folder, no zip.
- Nothing that uses Chrome's own interface (address bar, menus, settings), and no CAPTCHA solving.
- No migration to MCP SDK v2 (the project stays on `@modelcontextprotocol/sdk` v1).
- No new npm dependencies. The two MCP servers stay on `"latest"` (the user's rule; the lockfile pins the real versions).

## Anti-goals (it fails if any of these happen, even when the features "work")

- The overlay changes what the AI sees or does: it shows in screenshots, appears in accessibility snapshots, shifts
  page layout, intercepts clicks, or breaks Playwright's "is this element covered?" check.
- A switch leaves Chrome or MCP-server processes behind, deletes the guest profile mid-session, or drops the tunnel.
- An update to `@playwright/mcp` / `chrome-devtools-mcp` (they're on `latest`) breaks the new features in a way that
  is hard to notice. Coupling to their tool names must stay minimal and fail soft.
- Windows (teammates) or the existing modes regress.

## Constraints

- Node **22+** (built-in `WebSocket`). README and `package.json` `engines` change from 20 to 22; Node 20 has been out
  of support since April 2026.
- Works on Windows and Linux (macOS best-effort), the same as the rest of the project.
- The gateway binds 127.0.0.1 only, and the Origin guard stays. New tools need no extra authentication beyond the
  existing secret URL path / tunnel.
- The Chrome debug port (`CHROME_PORT`, default 9222) is already open locally in mode 2. That's not new exposure.

## Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| **A** | The gateway opens its **own CDP connection** to the shared Chrome (alongside Playwright and DevTools) and owns Chrome's lifecycle in mode 2 | Mode 2 only; needs Node 22; most reliable: covers every tab, logged-in images, independent of the upstream tools' internals | **Chosen by the user** |
| B | Build on each tool's hooks (Playwright `--init-script`, DevTools `evaluate_script` after navigation, images via `browser_run_code_unsafe`) | Partly works in modes 1/3; misses DevTools-opened tabs; no images in mode 4; breaks when upstream tools change (they're on `latest`) | Rejected |
| C | A Chrome extension draws the overlay | Google Chrome ≥137 removed `--load-extension`; Chromium-only | Ruled out |

## Design

### 1. Who owns Chrome in mode 2

Today `start.mjs` launches the shared Chrome and the gateway only proxies. To restart Chrome from inside the gateway
(when the AI asks), **Chrome launch moves into the gateway for mode 2**:

- `start.mjs` still prepares the profile directory (auto / guest / copied profile; the guest temp dir stays owned by
  `start.mjs` and is deleted only on exit) and finds the Chrome executable. It passes a launch spec to the gateway in
  a new env var, e.g. `GATEWAY_CHROME={"path", "userDataDir", "port", "headless"}`, instead of spawning Chrome itself.
- The gateway launches Chrome (`--remote-debugging-port`, `--user-data-dir`, `--no-first-run`,
  `--no-default-browser-check`, plus `--headless=new` when headless). It waits for `/json/version`, then connects the
  upstream MCP servers.
- **Reused Chrome:** if something already answers on the port (today: "Reusing Chrome already listening"), the
  gateway attaches for overlay and images but **cannot switch** it. The switch tool and the `h` key say so plainly.
- Shutdown order is unchanged from the user's point of view: Ctrl+C stops everything, and guest folders are removed
  (the graceful `shutdown()` in `start.mjs` already waits for children; the gateway must close Chrome on SIGTERM).

### 2. The gateway's own CDP link (`cdp.mjs`, new)

A small CDP client on Node's built-in `WebSocket`, connected to the browser endpoint from `/json/version`:

- `Target.setDiscoverTargets` + `Target.setAutoAttach {autoAttach: true, flatten: true, waitForDebuggerOnStart: false}`
  so it attaches to every page, including tabs opened later by either tool or by a click. It **does not pause** new
  targets, so it can never stall Playwright / DevTools.
- For each attached page: `Page.addScriptToEvaluateOnNewDocument(overlay)` (future navigations) and
  `Runtime.evaluate(overlay)` (the document already loaded). Subframes are not needed, only top-level pages.
- Reconnects after a Chrome restart. All CDP failures are logged and never break the proxied tool calls.

### 3. Overlay (G1): `overlay.js`, injected into each page

- Everything lives in **one closed shadow root** on a host element with `position: fixed; inset: 0;
  pointer-events: none; z-index: 2147483647; aria-hidden="true"`. That means no layout shift, no effect on hit-testing
  (`elementFromPoint` ignores `pointer-events: none`), and it's excluded from accessibility snapshots.
- Elements: a blue frame (a few px, soft glow) around the viewport; a small "AI controlled · System MCP" pill in a
  corner; a cursor dot that moves on `pointermove` / `mousemove` (capture phase, on window); a click ripple on
  `pointerdown`; an outline that follows the element receiving `focusin` / `keydown`, using its bounding box.
- Idempotent (a global guard), so the overlay is never injected twice. It survives SPA route changes because it
  listens on window.
- **Action label:** before proxying each tool call, the gateway sets a short label on every page via
  `Runtime.evaluate` (e.g. `click`, `type`, `navigate`), derived from the tool name. Best effort; unknown names
  show nothing.
- **Hidden from the AI:** before proxying any tool whose name matches `/screenshot|screencast/i`, the gateway hides
  the overlay on all pages (sets a CSS class through `Runtime.evaluate`), and restores it after the call returns,
  including on error. Accessibility snapshots need no hiding (it's `aria-hidden` and in a closed shadow root). If an
  upstream rename makes the regex miss, the overlay shows up in a screenshot. That's cosmetic, which keeps the
  coupling fail-soft.
- In headless mode the overlay is still injected (harmless and invisible to the user), which keeps the code path
  single.

### 4. Live headless switch (G2)

- **AI tool** `system__browser_visibility`, input `{ mode: "visible" | "headless" | "toggle" }`, returns the new
  state. Its description warns that open tabs close and any running action is interrupted.
- **Terminal key:** after startup in mode 2, `start.mjs` puts stdin in raw mode and listens for `h` (switch) and
  `Ctrl+C` (raw mode stops the terminal sending SIGINT, so `\x03` must call the existing `shutdown()`). It sends
  `{cmd: "toggle-headless"}` to the gateway over Node's IPC channel (gateway spawned with an `"ipc"` stdio slot). It
  prints the result ("Now visible", "Now headless", "Can't switch: Chrome was already running").
- **Restart sequence** (one at a time; a second request while one runs gets "switch in progress"):
  1. Close the two upstream MCP clients (their processes exit).
  2. Close Chrome gracefully (`Browser.close` over CDP), wait for the process to exit (force-kill after ~5 s).
  3. Relaunch Chrome with the **same `userDataDir` and port**, toggling `--headless=new`, and wait for `/json/version`.
  4. Respawn the upstream MCP servers with the same args and reconnect the clients, then reconnect the CDP link (which
     re-injects the overlay).
  5. Calls that arrive during the switch get a clear error ("browser is restarting, retry in a few seconds"), not a hang.
- With no display (Linux without `DISPLAY` / `WAYLAND_DISPLAY`), "visible" is refused with a clear message.
- **Chrome closed by the user, or crashed (decided with the user):** the gateway watches the Chrome process it
  owns. On an unexpected exit it stays closed and the terminal prints "Browser closed, it reopens on the next AI
  action". The **next tool call** (any upstream or system tool) relaunches Chrome in the **same mode and profile**
  (the same restart sequence, steps 3–4), then runs the call. Pressing `h` relaunches it straight away, in the
  opposite mode, the same as a normal switch. The guest folder stays (deleted only when the launcher exits). If
  Chrome fails to relaunch, the call returns a clear error, not a hang. A reused Chrome (not ours) is never relaunched.
- The tool list the client sees stays the same across switches (same names, from the same servers).

### 5. Image tool (G3): `system__page_images`

- **Input:** `url` (optional, a substring of the tab's URL; default = the page that navigated most recently, tracked
  from CDP navigation events), `selector` (optional CSS scope), `limit` (default 10), `offset` (default 0),
  `minSize` (default 32 px; smaller ones are skipped, e.g. tracking pixels), `scroll` (default false: scroll top to
  bottom first so lazy images load), `maxEdge` (default 1568 px, the long edge for the AI's copy).
- **Collect** with one `Runtime.evaluate` in the page: `img.currentSrc` (else the largest `srcset` candidate),
  `<picture><source>`, computed `background-image` URLs (bounded walk of elements in scope), inline `<svg>`
  `outerHTML`, `data:` URIs, `link[rel~=icon]`, `meta[property="og:image"]`. Deduplicate by URL. Record alt, natural
  size, element description (tag plus id or class) and whether it's in the viewport.
- **Bytes**, in order: `Page.getResourceContent(frameId, url)` (what the browser already loaded, so no second request
  and logged-in images work); then `Network.loadNetworkResource` (the browser's own network stack, with cookies, no
  CORS) for images not loaded yet (e.g. `og:image`); `data:` URIs are decoded locally.
- **Resize / convert in the browser:** send the bytes back into the page, run `createImageBitmap` → `OffscreenCanvas`
  → `convertToBlob` (JPEG, or PNG when it has transparency), capped at `maxEdge`. This needs no Node image library,
  and canvas tainting can't happen because the bitmap comes from our own bytes. Formats the AI can't take (AVIF, ICO,
  BMP, ...) are converted the same way.
- **Same output for every client:** the gateway is stateless and doesn't know whether ChatGPT or Claude is calling,
  so the tool always returns image blocks plus text (URL, alt, size, SVG code). **Verified 2026-12-10 with a throwaway
  test tool:** ChatGPT (developer-mode connector, through the user's tunnel) received a 240×140 PNG from an MCP `image`
  block and described it correctly. Claude handles image blocks too. **No fallback (no temporary links) is needed.**
- **Output:** for each image, a text block (index, source URL, alt, natural size, type, where found) followed by an
  MCP `image` content block. SVGs return their code as text (truncated past ~50 KB with a note), plus a rasterized
  preview image. A final text line gives the totals and how to get the next page of results (`offset`). Total
  response capped at ~8 MB; past that, remaining images are listed as text only.

### 6. Extensions (G4)

- In mode 2 add `--categoryExtensions` to chrome-devtools-mcp and `--enable-unsafe-extension-debugging` to the Chrome
  command line (CDP `Extensions.*` needs it).
- **Gate:** first test `list_extensions` / `install_extension` (with a tiny unpacked test extension) against Chrome 157
  on this machine. If it doesn't work, leave both flags out and add a README note. Extensions already installed in the
  profile work on pages either way.
- **Gate result (2026-12-10, Google Chrome 157.0.8103.50, Fedora, chrome-devtools-mcp 1.15.0): passed.**
  `install_extension` loaded the unpacked test extension, `list_extensions` showed it enabled, and
  `trigger_extension_action` ran its toolbar button. DevTools only accepts extension folders under the OS temp folder,
  because the gateway doesn't declare MCP roots; that limit stays (a remote AI shouldn't read arbitrary local folders).

### 7. Docs

README: a "Mode 2 extras" section (marker, `h` key, the two AI tools, extensions), Node 22 requirement, and
troubleshooting ("can't switch: Chrome was already running", overlay showing in a screenshot after an upgrade).
Update `.env.example` only if a new setting appears (none is planned).

## Testing (on the user's Fedora machine; Windows smoke test by the user)

An automated script under `test/` (moved and cleaned up from the throwaway scripts used during the Linux work: an
all-modes runner, an MCP test client, and a Python pty driver for the `h` key / Ctrl+C / `.sh` `pause` path) running mode 2, headless and guest, against a
local test page served by the script itself. The page has `img` with `srcset`, a lazy image, a CSS background, inline
SVG, a `data:` URI, a favicon and a 1 px tracker:

- The overlay host exists on the page and in a second tab opened afterwards. It's absent from `take_snapshot` /
  `browser_snapshot` text. Clicking through it still works (Playwright click on an element under the frame).
- The screenshot tool output doesn't contain the frame (check the border pixels' colour) and the overlay is restored
  afterwards.
- `system__page_images` returns the expected set (tracker skipped, lazy image only with `scroll`), with valid image
  blocks, SVG code and `maxEdge` respected.
- `system__browser_visibility` toggles: the Chrome process command line gains or loses `--headless`, tools still work
  afterwards, profile cookies survive (set a cookie, switch, read it), and the guest folder still exists until Ctrl+C.
- The `h` key through a pty (same Python pty approach used before) and Ctrl+C in raw mode still shut down cleanly:
  no leftover processes or guest folders.
- Regression: modes 1, 3 and 4 run as before (the existing all-modes script).
- Manual (user): a real `system__page_images` call from ChatGPT (image blocks are already proven to work) and a quick
  Windows run of mode 2.

## Left to the builder

File layout (e.g. `cdp.mjs`, `overlay.js`, `images.mjs`), exact overlay styling (blue, subtle glow, readable pill),
action-label wording, test harness location and form, log wording, and the exact ~8 MB cap tuning.
