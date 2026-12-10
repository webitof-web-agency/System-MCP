# Mode 2 Co-pilot Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** In mode 2, show what the AI is doing in the shared Chrome, let the user or the AI switch that Chrome between
headless and visible without restarting the launcher, and give the AI a tool that returns page images directly.

**Architecture:** The gateway takes over launching the shared Chrome (`chrome.mjs`), opens its own CDP connection
to it (`cdp.mjs` + `copilot.mjs`), injects an overlay into every page in an isolated world (`overlay.js`), and adds
two gateway-owned MCP tools: `system__browser_visibility` and `system__page_images` (`images.mjs`). `start.mjs` keeps
profile preparation and the menu, and forwards the `h` key to the gateway over Node IPC.

**Tech Stack:** Node ≥22 ESM (built-in `WebSocket`, `node:test`), `@modelcontextprotocol/sdk` v1, Chrome DevTools
Protocol, Python 3 `pty` (test-only, Linux/macOS).

**Spec:** `docs/superpowers/specs/2026-12-10-mode2-copilot-design.md`

## Global Constraints

- Mode 2 only. Modes 1, 3 and 4 behave exactly as before; the system tools are listed only when `GATEWAY_CHROME` is set.
- Node `>=22` (`package.json` `engines`, README requirement line).
- No new npm dependencies. `@playwright/mcp` and `chrome-devtools-mcp` stay `"latest"`.
- Gateway binds `127.0.0.1`, keeps the Origin guard, and adds no new HTTP routes.
- Windows + Linux must work (macOS best-effort). Use `lib.mjs` helpers (`killTree`, `groupSpawn`, `IS_WIN`, `noDisplay`) for OS differences.
- CDP auto-attach uses `waitForDebuggerOnStart: false`. The co-pilot must never pause targets.
- All co-pilot CDP failures are logged with `[copilot]` and never fail a proxied tool call.
- Exact user-facing copy:
  - terminal on unexpected Chrome exit: `Browser closed, it reopens on the next AI action`
  - pill: `AI controlled · System MCP`
  - key hint after startup: `Press h to show/hide the browser, Ctrl+C to stop.`
  - during a switch, the tool error: `The browser is restarting; retry in a few seconds.`
  - not owned: `Can't switch: Chrome was already running before System MCP started.`
  - no display: `Can't show the browser: no display (DISPLAY/WAYLAND_DISPLAY unset).`
  - busy: `A switch is already in progress.`
  - success: `Browser is now visible.` / `Browser is now headless.`
- Image defaults: `limit` 10 (max 50), `offset` 0, `minSize` 32, `scroll` false, `maxEdge` 1568 (256–4096). SVG text is
  truncated past 50,000 characters, and the response's image data is capped at 8,000,000 base64 characters in total.
- Overlay colour `rgb(47, 128, 255)`, frame 3 px. The host element is `<system-mcp-overlay>` with `aria-hidden="true"`,
  `pointer-events: none`, `z-index: 2147483647`, `position: fixed; inset: 0`.

## Review Focus

1. **Pages with a strict CSP (`img-src` without `blob:`):** in-page resizing fails. Expect the original bytes when the
   type is png/jpeg/gif/webp and under 5 MB, otherwise a text line `preview unavailable`, never a tool error. Test
   in Task 7.
2. **Pages that remove or replace the overlay host** (SPA re-render, `document.documentElement.innerHTML = …`): the overlay
   should come back. Test in Task 5.
3. **A tool call during a switch:** expect the restarting error immediately, never a hang. Test in Task 4.
4. **The user closing the visible window, or Chrome crashing:** expect the terminal message, then the next call
   transparently relaunches it. Test in Task 4.
5. **Terminal left in raw mode** after Ctrl+C or a gateway crash: expect the `.sh` "Press any key" `pause` to still
   work and the shell to be usable. Test in Task 6.

---

## File Structure

| File | Responsibility |
|---|---|
| `cdp.mjs` (new) | Minimal CDP client over built-in `WebSocket`: request/response, events, flat sessions |
| `chrome.mjs` (new) | Owns the mode-2 Chrome process: start/reuse, stop, restart with a headless flag, unexpected-exit signal |
| `overlay.js` (new) | Browser-side overlay script (isolated world): frame, pill, cursor dot, ripple, focus outline, action label |
| `copilot.mjs` (new) | Attaches to every page over CDP, injects the overlay, hide/show, action label, page tracking |
| `images.mjs` (new) | `system__page_images`: collect, fetch bytes, resize, build MCP content |
| `gateway.mjs` (modify) | Restartable upstream clients, Chrome ownership in mode 2, system tools, call wrapping, IPC |
| `start.mjs` (modify) | Mode 2 passes `GATEWAY_CHROME` instead of spawning Chrome, IPC channel, raw `h` key |
| `test/helpers.mjs`, `test/fixtures/*`, `test/*.test.mjs`, `test/pty_keys.py` (new) | Real-browser tests via `node --test` |
| `package.json`, `README.md` (modify) | `engines`, `test` script, docs |

---

### Task 1: Test harness, Node 22, regression baseline

**Files:**
- Create: `test/helpers.mjs`, `test/modes.test.mjs`, `test/fixtures/` (directory)
- Modify: `package.json` (`"engines": {"node": ">=22"}`, `"scripts.test": "node --test --test-concurrency=1 test/"`), `README.md:15` (Node 20+ → Node 22+)

**Interfaces:**
- Produces (in `test/helpers.mjs`):
  - `TEST_GATEWAY_PORT = 3311`, `TEST_CHROME_PORT = 9311`
  - `startStack({ mode = "2", profile = "guest", headless = true, env = {} }): Promise<{ url: string, proc: ChildProcess, log(): string, stop(): Promise<number> }>`: runs `node start.mjs --tunnel none --mode … --profile … [--headless]` with the test ports in env, waits for `/healthz` (90 s); `stop()` sends SIGINT and resolves with the exit code; it deletes `.last.json` and `.playwright-mcp/` afterwards.
  - `mcp(url): Promise<{ tools(): Promise<string[]>, call(name: string, args?: object): Promise<CallToolResult>, close(): Promise<void> }>`
  - `fixtureServer(): Promise<{ url: string, close(): Promise<void> }>`: serves `test/fixtures/*.html`, plus generated PNGs at `/png/<w>x<h>/<rrggbb>.png` (solid colour) and `/noise/<w>x<h>/<seed>.png` (seeded random pixels, so incompressible). A `?csp=strict` query adds the header `Content-Security-Policy: img-src 'self'`.
  - `makePng(w: number, h: number, rgb: [number, number, number]): Buffer`
  - `guestDirs(): string[]` (`os.tmpdir()/system-mcp-guest-*`)
  - `strayProcs(): string[]` (processes whose command line contains `gateway.mjs`, `chrome-devtools-mcp/`, `@playwright/mcp/` or `system-mcp-guest`, excluding the test runner and its parents)

- [ ] **Step 1:** Write `test/modes.test.mjs`. For each mode `3, 4, 1, 2`: `startStack({mode})`, assert `tools()` is non-empty, call one navigation tool to `${fixture}/plain.html` (`browser_navigate` / `playwright__browser_navigate`; in mode 4 `new_page`) and assert `!isError`. Then `stop()` returns `0`, and after 3 s `guestDirs()` and `strayProcs()` are both `[]`. Also assert that a POST with `Origin: http://evil.example` gets `403`.
- [ ] **Step 2:** Run `npm test`. Expected: FAIL (`test/helpers.mjs` missing).
- [ ] **Step 3:** Implement `test/helpers.mjs` and `test/fixtures/plain.html`, then make the `package.json`/README edits. Reuse the logic of the earlier scratch scripts (all-modes runner, MCP test client).
- [ ] **Step 4:** Run `npm test`. Expected: PASS, all 4 modes.
- [ ] **Step 5:** Commit: `test: add real-browser regression harness; require Node 22`

### Task 2: CDP client

**Files:**
- Create: `cdp.mjs`, `test/cdp.test.mjs`

**Interfaces:**
- Produces:
  - `browserWsUrl(port: number): Promise<string>`: `webSocketDebuggerUrl` from `http://127.0.0.1:${port}/json/version`
  - `class Cdp`:
    - `static connect(wsUrl: string): Promise<Cdp>`
    - `send(method: string, params?: object, sessionId?: string): Promise<object>`: rejects with `Error("<method>: <cdp message>")`; all pending calls reject with `Error("CDP connection closed")` on close
    - `on(method: string, handler: (params: object, sessionId?: string) => void): () => void` (returns unsubscribe)
    - `onClose(handler: () => void): void`
    - `close(): void`
    - `get closed(): boolean`

- [ ] **Step 1:** Write `test/cdp.test.mjs`. It launches Chrome directly (`findChrome()`, `--headless=new --remote-debugging-port=9312 --user-data-dir=<tmp>`), then asserts:
  - `send("Browser.getVersion")` has `product` matching `/Chrome/`
  - `send("No.such")` rejects with a message starting `No.such:`
  - after `Target.setDiscoverTargets {discover:true}` and `Target.createTarget {url:"about:blank"}`, a `Target.targetCreated` handler fires
  - after the Chrome process is killed, `onClose` fires, a pending `send` rejects with `CDP connection closed`, and `closed === true`
- [ ] **Step 2:** Run `node --test test/cdp.test.mjs`. Expected: FAIL (module missing).
- [ ] **Step 3:** Implement `cdp.mjs`: an incrementing `id` → `{resolve, reject, method}` map, and `sessionId` passed through on messages and events.
- [ ] **Step 4:** Run it again. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: minimal CDP client on built-in WebSocket`

### Task 3: Gateway owns the mode-2 Chrome

**Files:**
- Create: `chrome.mjs`, `test/chrome.test.mjs`
- Modify: `start.mjs:183-203` (mode 2 branch), `start.mjs:209-210` (env + spawn), `gateway.mjs:19-36` (restartable upstreams), `gateway.mjs:86-87` (shutdown)

**Interfaces:**
- Consumes: `browserWsUrl`, `Cdp` (Task 2); `killTree`, `groupSpawn` (lib.mjs)
- Produces:
  - `createChrome({ path: string, userDataDir: string, port: number, headless: boolean, extraArgs?: string[] }): ChromeHandle`
  - `ChromeHandle`:
    - `owned: boolean`, `headless: boolean`, `running: boolean`
    - `start(): Promise<void>`: if the port already answers `/json/version`, sets `owned=false` and logs `[gateway] Reusing Chrome already listening on :<port>`; otherwise spawns with `--remote-debugging-port`, `--user-data-dir`, `--no-first-run`, `--no-default-browser-check`, `--headless=new` if headless, plus `extraArgs`, and waits up to 30 s
    - `stop(): Promise<void>`: owned only; `Browser.close` over CDP, waits up to 5 s for the process to exit, then `killTree(proc, "SIGKILL")`
    - `restart({ headless: boolean }): Promise<void>`: owned only; `stop()` then `start()` with the new flag
    - `onUnexpectedExit(cb: () => void): void`: the owned process exited outside `stop()`/`restart()`
  - Env contract `start.mjs` → `gateway.mjs`: `GATEWAY_CHROME = JSON.stringify({ path, userDataDir, port, headless, extraArgs: [] })`, set only in mode 2. `GATEWAY_SERVERS` for mode 2 is unchanged (Playwright `--cdp-endpoint`, DevTools `--browserUrl`).
  - In `gateway.mjs`: `connectUpstreams(): Promise<void>` and `closeUpstreams(): Promise<void>` replace the top-level connect loop. The `clients` object is mutated in place.

- [ ] **Step 1:** Write `test/chrome.test.mjs`:
  - (a) Unit: `createChrome` on port 9313 with headless → `start()`, then `running && owned`. `/json/version` answers. `restart({headless:false})` runs only when `!noDisplay()` (otherwise `t.skip`); afterwards the process command line has no `--headless`. `stop()` → the port is closed within 6 s.
  - (b) Reuse: start a second `createChrome` on the same port while the first runs; it gets `owned === false`.
  - (c) Integration: `startStack({mode:"2"})` → navigation works; the gateway's log contains no `start.mjs` "Shared Chrome up"; `stop()` leaves `guestDirs()` and `strayProcs()` empty.
- [ ] **Step 2:** Run `node --test test/chrome.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement `chrome.mjs`. In `start.mjs`, mode 2 keeps `prepareDir` and the "port busy by another program" check, but builds `GATEWAY_CHROME` instead of spawning. In `gateway.mjs`, when `GATEWAY_CHROME` is set: `chrome.start()` before `connectUpstreams()`, and the gateway's `shutdown` calls `chrome.stop()` after `closeUpstreams()`.
- [ ] **Step 4:** Run `node --test test/chrome.test.mjs` then `npm test`. Expected: PASS, including the Task 1 regression.
- [ ] **Step 5:** Commit: `feat: gateway owns the shared Chrome in mode 2`

### Task 4: Switch, relaunch after close, and `system__browser_visibility`

**Files:**
- Modify: `gateway.mjs` (list/call handlers, state)
- Test: `test/visibility.test.mjs`

**Interfaces:**
- Consumes: `ChromeHandle`, `connectUpstreams`, `closeUpstreams` (Task 3); `noDisplay` (lib.mjs)
- Produces (in `gateway.mjs`):
  - `browserState: "ready" | "switching" | "closed"`
  - `switchVisibility(mode: "visible" | "headless" | "toggle"): Promise<{ ok: boolean, headless: boolean, message: string }>`: uses the exact copy from Global Constraints. Sequence: `closeUpstreams()` → `chrome.restart()` → `connectUpstreams()` → `afterBrowserStart()` (a hook Task 5 fills in).
  - `ensureBrowser(): Promise<void>`: when `browserState === "closed"` and `owned`, `chrome.start()` with the same headless flag, then `connectUpstreams()` and `afterBrowserStart()`
  - Tool `system__browser_visibility`, input `{ mode: { type: "string", enum: ["visible", "headless", "toggle"], default: "toggle" } }`, description: `Show or hide the shared Chrome window by restarting it visible or headless. Open tabs close and any running action is interrupted; logins in the profile are kept.`
  - Every proxied call: when `switching`, return `{ isError: true, content: [{ type: "text", text: "The browser is restarting; retry in a few seconds." }] }` immediately; when `closed`, `await ensureBrowser()` first.
  - `chrome.onUnexpectedExit` → `browserState = "closed"`, `closeUpstreams()`, `console.error("Browser closed, it reopens on the next AI action")`

- [ ] **Step 1:** Write `test/visibility.test.mjs` (mode 2, guest, headless):
  - `tools()` includes `system__browser_visibility` only in mode 2 (check mode 3 too)
  - set cookie `k=v` with `playwright__browser_evaluate` → call visibility `toggle` → the text is `Browser is now visible.` (skip on `noDisplay()`; use `headless` → `visible` → `headless` otherwise) → the cookie is still readable, and the guest dir still exists
  - a visibility call and `playwright__browser_navigate` fired concurrently: the navigate resolves within 2 s with the restarting error text
  - two concurrent visibility calls: one gets `A switch is already in progress.`
  - kill the Chrome process (pid from `/proc` via `--remote-debugging-port=9311`): within 5 s `log()` contains `Browser closed, it reopens on the next AI action`; the next `playwright__browser_navigate` succeeds
  - `stop()` leaves no stray procs or guest dirs
- [ ] **Step 2:** Run `node --test test/visibility.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement as specified. The "not owned" path is tested by hand in Task 8 (it needs a foreign Chrome).
- [ ] **Step 4:** Run `node --test test/visibility.test.mjs && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: live headless switch and relaunch after close (mode 2)`

### Task 5: Overlay and co-pilot attach

**Files:**
- Create: `overlay.js`, `copilot.mjs`, `test/fixtures/overlay.html`
- Modify: `gateway.mjs` (`afterBrowserStart`, call wrapping), `test/helpers.mjs` (add `pixelAt`)
- Test: `test/overlay.test.mjs`

**Interfaces:**
- Consumes: `browserWsUrl`, `Cdp` (Task 2); `afterBrowserStart` hook (Task 4)
- Produces:
  - `createCopilot({ port: number, overlaySource: string }): Copilot`
  - `Copilot`:
    - `attach(): Promise<void>`: `Target.setDiscoverTargets`, `Target.setAutoAttach {autoAttach:true, flatten:true, waitForDebuggerOnStart:false}` on the browser session; for each `type === "page"`: `Page.enable`, `Page.addScriptToEvaluateOnNewDocument {source, worldName:"system-mcp"}`, `Page.createIsolatedWorld {frameId: main, worldName:"system-mcp"}` + `Runtime.evaluate` of the source in that context
    - `detach(): void`
    - `setHidden(hidden: boolean): Promise<void>`: main-world `Runtime.evaluate` on every page toggling the `hidden` attribute on `system-mcp-overlay`
    - `setAction(label: string): Promise<void>`: same, setting `data-action`
    - `pages(): Array<{ sessionId: string, targetId: string, frameId: string, url: string, lastNavigated: number }>`
    - `pickPage(urlSubstring?: string): { sessionId, targetId, frameId, url } | null`: the most recently navigated page, filtered by substring when given
    - `send(method: string, params?: object, sessionId?: string): Promise<object>`
  - `pixelAt(cdp: Cdp, sessionId: string, imageBase64: string, mimeType: string, x: number, y: number): Promise<[number, number, number]>` and `imageSize(cdp, sessionId, imageBase64, mimeType): Promise<{ width: number, height: number }>` in `test/helpers.mjs`: decode in that page via `<img src="data:…">` + canvas (used again in Task 7)
  - `actionLabel(toolName: string): string` (exported from `copilot.mjs`): strip `playwright__browser_` / `playwright__` / `devtools__`, then map: click→`Clicking`; type, fill, fill_form, press_key, type_text→`Typing`; navigate, navigate_page, navigate_back, new_page→`Navigating`; hover→`Hovering`; drag→`Dragging`; select_option→`Selecting`; file_upload, upload_file→`Uploading`; evaluate, evaluate_script, run_code_unsafe→`Running script`; snapshot, take_snapshot→`Reading page`; anything else→`""`
  - Overlay DOM contract: host `<system-mcp-overlay aria-hidden="true">` appended to `document.documentElement`, with a closed shadow root. Host attribute `hidden` hides everything; `data-action` shows `AI controlled · System MCP — <label>` in the pill for 2 s. A `MutationObserver` on `documentElement` re-appends the host if it's removed. Listeners (capture, on `window`): `pointermove`/`mousemove` → dot, `pointerdown` → ripple, `focusin`/`keydown` → outline the target's rect. Guard `globalThis.__systemMcpOverlay` prevents double injection per world.
  - Gateway wrapping for every proxied call: `setAction(actionLabel(name))` (no await on failure). Names matching `/screenshot/i` → `setHidden(true)` before and `setHidden(false)` in `finally`. A name ending `screencast_start` → `setHidden(true)` until a call ending `screencast_stop` returns.

- [ ] **Step 1:** Write `test/overlay.test.mjs` (mode 2, headless), using `test/fixtures/overlay.html` (a button at `left:0; top:0`, an `<input>`, a `target=_blank` link to `plain.html`, and a "nuke" button that sets `document.documentElement.innerHTML`):
  - after navigating, CDP `Runtime.evaluate` → `!!document.querySelector("system-mcp-overlay")` is true; the new tab opened by clicking the link also has it within 3 s
  - `playwright__browser_snapshot` text contains neither `AI controlled` nor `system-mcp`
  - `playwright__browser_click` on the corner button succeeds, and the page's click counter reads `1`
  - **red-green pixel check** (`helpers.pixelAt(cdpSessionToAnyPage, pngBase64, x, y)` decodes in Chrome via `<img>` + canvas): a direct CDP `Page.captureScreenshot` has a pixel ≈ `rgb(47,128,255)` (±40 per channel) at `(1, height/2)`; the image from `playwright__browser_take_screenshot` at the same point is not; afterwards the host has no `hidden` attribute
  - `devtools__screencast_start` → `hidden` is set → `devtools__screencast_stop` → `hidden` is cleared
  - after clicking "nuke", the host is back within 1 s
  - `actionLabel` unit cases: `playwright__browser_click`→`Clicking`, `devtools__fill_form`→`Typing`, `devtools__lighthouse_audit`→`""`
- [ ] **Step 2:** Run `node --test test/overlay.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement `overlay.js` and `copilot.mjs`, then wire them into the gateway: `afterBrowserStart = () => copilot.attach()`, and `copilot.detach()` before `closeUpstreams()` on switch and shutdown.
- [ ] **Step 4:** Run `node --test test/overlay.test.mjs && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: AI activity overlay on the shared Chrome (mode 2)`

### Task 6: `h` key and Ctrl+C in raw mode

**Files:**
- Modify: `start.mjs` (gateway spawn stdio `["ignore","inherit","inherit","ipc"]`, keys after "Gateway ready"), `gateway.mjs` (`process.on("message")`)
- Create: `test/pty_keys.py`, `test/keys.test.mjs`

**Interfaces:**
- Consumes: `switchVisibility` (Task 4); `shutdown` (start.mjs)
- Produces:
  - IPC: start → gateway `{ cmd: "toggle-headless" }`; gateway → start `{ ok: boolean, message: string }`, printed as-is
  - Raw mode only when `mode === "2" && process.stdin.isTTY`. Prints `Press h to show/hide the browser, Ctrl+C to stop.`; `h`/`H` → send; `\x03` → `shutdown(0)`. `setRawMode(false)` is called in `shutdown` and in the `exit` handler.
  - `test/pty_keys.py <command...>`: drives the command in a pty and prints JSON `{"steps": [...], "exit": <code>, "output": "<ansi-stripped>"}`. Steps come from argv flags `--expect <regex>` / `--send <text>`, in order.

- [ ] **Step 1:** Write `test/keys.test.mjs` (skipped on `win32`):
  - run `bash -c 'cd <root>; GATEWAY_PORT=3311 CHROME_PORT=9311 npm start -- --tunnel none --mode 2 --profile guest --headless; read -n 1 -s -r -p "Press any key to continue . . . "; echo'` via `pty_keys.py`
  - expect `Press h to show/hide`; send `h`; expect `Browser is now visible.|Can't show the browser`; send `\x03`; expect `Press any key to continue`; send `x`
  - assert `exit === 0`, then `guestDirs()` and `strayProcs()` are `[]`
- [ ] **Step 2:** Run `node --test test/keys.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement as specified.
- [ ] **Step 4:** Run `node --test test/keys.test.mjs && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: press h to show/hide the browser (mode 2)`

### Task 7: `system__page_images`

**Files:**
- Create: `images.mjs`, `test/fixtures/images.html`, `test/images.test.mjs`
- Modify: `gateway.mjs` (list/call for the tool)

**Interfaces:**
- Consumes: `Copilot.pickPage`, `Copilot.send` (Task 5)
- Produces:
  - `pageImages(copilot: Copilot, opts: { url?: string, selector?: string, limit?: number, offset?: number, minSize?: number, scroll?: boolean, maxEdge?: number }): Promise<{ content: Array<{type:"text",text:string} | {type:"image",data:string,mimeType:string}>, isError?: boolean }>`
  - Tool `system__page_images`. The input schema mirrors `opts` with the Global Constraints defaults and ranges. Description: `Find the images on the page the AI is using (img/srcset, picture, CSS backgrounds, inline SVG, data: URIs, favicon, og:image) and return them as images, with source URL, alt text, size and location; SVGs come back as code. Use offset to page through.`
  - Collected item shape (in-page script result): `{ kind: "img"|"picture"|"background"|"svg"|"data"|"icon"|"og", url?: string, svg?: string, alt: string, width: number, height: number, where: string, inViewport: boolean }`. `minSize` doesn't apply to `icon`/`og`. Deduplicated by `url`.
  - Byte sources in order: `data:` decode; `Page.getResourceContent {frameId, url}`; `Network.loadNetworkResource {frameId, url, options:{disableCache:false, includeCredentials:true}}` + `IO.read` until `eof` + `IO.close`.
  - Resize in page: decode through `HTMLImageElement` from a `blob:` URL (works for svg/avif/ico) → `OffscreenCanvas` scaled so the long edge ≤ `maxEdge` → `convertToBlob` (`image/jpeg` q0.85 for JPEG sources, else `image/png`). Pass-through without re-encoding when the source is png/jpeg/gif/webp and already ≤ `maxEdge`.
  - SVG items: text = the markup (inline `outerHTML`, or the fetched bytes as UTF-8), truncated past 50,000 characters with ` … (truncated, <n> chars total)`; plus a PNG preview made by the same in-page resize from a `image/svg+xml` blob.
  - Budget: keep a running total of base64 characters across image blocks; once adding the next image would exceed 8,000,000, emit only its text line plus ` (image omitted: response size limit)` for it and every later item.
  - Per-image text: `#<n> <kind> <url | "(inline svg)"> — alt: "<alt>" — <w>×<h> — <where>`. Final text: `Showing <a>–<b> of <total>.` plus ` Next: offset=<b>` when more remain.

- [ ] **Step 1:** Write `test/images.test.mjs` with `test/fixtures/images.html`, containing:
  - `<img srcset="/png/400x300/ff0000.png 400w, /png/1600x1200/00ff00.png 1600w" sizes="100vw">`
  - a lazy `<img loading="lazy" src="/png/300x300/0000ff.png">` 4000 px down
  - a `div` with `background-image:url(/png/200x200/ffff00.png)`
  - an inline `<svg id="logo">` with a circle
  - a `data:` 48×48 PNG
  - `<link rel=icon href="/png/16x16/000000.png">`
  - a 1×1 tracker `/png/1x1/ffffff.png`
  - `<meta property="og:image" content="/png/1200x630/ff00ff.png">`

  Assert:
  - the default call returns no tracker and no lazy image, and includes the svg text containing `<circle`
  - the 1600 px image comes back with its long edge ≤ 1568 (`helpers.imageSize`)
  - the svg entry also has an image block (its preview)
  - on `test/fixtures/heavy.html` (3 × `<img src="/noise/1500x1000/<seed>.png">`, each ~4.5 MB, ~6 M base64) with `maxEdge:4096`: the base64 total stays ≤ 8,000,000, and at least one item appears as text ending `(image omitted: response size limit)`
  - `og:image` is present (fetched via `loadNetworkResource`)
  - `scroll:true` includes the lazy image
  - `limit:2` → exactly 2 image entries, and the text has `Next: offset=2`
  - `selector:"#logo"` → only the svg
  - `?csp=strict` page → no `isError`; each image is present as an original pass-through or a `preview unavailable` line
- [ ] **Step 2:** Run `node --test test/images.test.mjs`. Expected: FAIL.
- [ ] **Step 3:** Implement `images.mjs` and register the tool (mode 2 only). Use `ensureBrowser()` and the switching guard like any call.
- [ ] **Step 4:** Run `node --test test/images.test.mjs && npm test`. Expected: PASS.
- [ ] **Step 5:** Commit: `feat: system__page_images returns page images to the AI (mode 2)`

### Task 8: Extensions gate, docs, final verification

**Files:**
- Modify: `start.mjs` (mode 2 `extraArgs` and DevTools args, only if the gate passes), `README.md`
- Test: `test/extensions.test.mjs` (only if the gate passes), `test/fixtures/ext/manifest.json` + `test/fixtures/ext/popup.html`

**Interfaces:**
- Consumes: everything above
- Produces: if the gate passes, `GATEWAY_CHROME.extraArgs = ["--enable-unsafe-extension-debugging"]` and DevTools gets `--categoryExtensions`

- [ ] **Step 1:** Gate. Run mode 2 by hand with both flags, then `devtools__install_extension {path: test/fixtures/ext}` and `devtools__list_extensions`. **Pass** = the test extension is listed. Record the result in the spec's G4 section.
- [ ] **Step 2:** If it passes, write `test/extensions.test.mjs` asserting the same. If it fails, add the README note: `Extension tools are off: Chrome <version> refused them (<error>). Extensions already in your profile still work on pages.`
- [ ] **Step 3:** README: a "Mode 2 extras" section (marker, `h`, `system__browser_visibility`, `system__page_images`, extensions status) and troubleshooting entries: `Can't switch: Chrome was already running…`, and the overlay showing in a screenshot after an upgrade (a renamed screenshot tool).
- [ ] **Step 4:** Manually check the not-owned path: start Chrome yourself on 9311, then `startStack({mode:"2"})`. The visibility tool returns `Can't switch: Chrome was already running before System MCP started.`, and the overlay still appears.
- [ ] **Step 5:** Run the full `npm test`. Expected: all PASS. Then a `git status` check that no `.last.json`, `.playwright-mcp/` or temp folders are left.
- [ ] **Step 6:** Update the memory palace (`mode2-copilot`, `decisions`, `project-overview`, index).
- [ ] **Step 7:** Commit: `feat: mode 2 extensions gate and docs`
- [ ] **Step 8:** Hand the user these manual checks: a ChatGPT `system__page_images` call through their tunnel, and a Windows mode-2 smoke test.
