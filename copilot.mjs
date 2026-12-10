// Co-pilot: the gateway's own CDP link to the shared Chrome (mode 2). Injects the AI activity overlay into
// every tab, hides it around screenshots and recordings, and shows a short label for the current action.
import { browserWsUrl, Cdp } from "./cdp.mjs";

const WORLD = "system-mcp";
const LABELS = {
  Clicking: ["click"],
  Typing: ["type", "fill", "fill_form", "press_key", "type_text"],
  Navigating: ["navigate", "navigate_page", "navigate_back", "new_page"],
  Hovering: ["hover"],
  Dragging: ["drag"],
  Selecting: ["select_option"],
  Uploading: ["file_upload", "upload_file"],
  "Running script": ["evaluate", "evaluate_script", "run_code_unsafe"],
  "Reading page": ["snapshot", "take_snapshot"],
};
const LABEL_OF = new Map(Object.entries(LABELS).flatMap(([label, names]) => names.map((n) => [n, label])));

export function actionLabel(toolName) {
  const base = toolName.replace(/^playwright__browser_|^playwright__|^devtools__/, "");
  return LABEL_OF.get(base) ?? "";
}

// Main-world snippet: set or clear an attribute on the overlay host, if this page has one.
const onHost = (body) => `(() => { const h = document.querySelector("system-mcp-overlay"); if (h) { ${body} } })()`;

export function createCopilot({ port, overlaySource }) {
  let cdp = null;
  let hidden = false;
  const pages = new Map(); // sessionId -> { sessionId, targetId, frameId, url, lastNavigated }

  const send = (method, params = {}, sessionId) => {
    if (!cdp) return Promise.reject(new Error("co-pilot not attached"));
    return cdp.send(method, params, sessionId);
  };

  // Draw the overlay in the page's current document (new documents get it from addScriptToEvaluateOnNewDocument).
  async function injectNow(sessionId) {
    const p = pages.get(sessionId);
    if (!p?.frameId) return;
    const { executionContextId } = await send("Page.createIsolatedWorld", { frameId: p.frameId, worldName: WORLD }, sessionId);
    await send("Runtime.evaluate", { expression: overlaySource, contextId: executionContextId }, sessionId);
    if (hidden) await send("Runtime.evaluate", { expression: onHost(`h.setAttribute("hidden", "")`) }, sessionId);
  }

  async function onAttached({ sessionId, targetInfo }) {
    if (targetInfo.type !== "page") return;
    if ([...pages.values()].some((p) => p.targetId === targetInfo.targetId)) return; // already tracked
    const page = { sessionId, targetId: targetInfo.targetId, frameId: null, url: targetInfo.url, lastNavigated: Date.now() };
    pages.set(sessionId, page);
    try {
      await send("Page.enable", {}, sessionId);
      await send("Page.addScriptToEvaluateOnNewDocument", { source: overlaySource, worldName: WORLD }, sessionId);
      const { frameTree } = await send("Page.getFrameTree", {}, sessionId);
      page.frameId = frameTree.frame.id;
      page.url = frameTree.frame.url;
      await injectNow(sessionId);
    } catch { /* tab closed or not scriptable (e.g. chrome:// pages) */ }
  }

  return {
    async attach() {
      this.detach();
      const conn = await Cdp.connect(await browserWsUrl(port));
      cdp = conn;
      conn.on("Target.attachedToTarget", (params) => { onAttached(params); });
      conn.on("Target.detachedFromTarget", ({ sessionId }) => { pages.delete(sessionId); });
      conn.on("Page.frameNavigated", ({ frame }, sessionId) => {
        const p = pages.get(sessionId);
        if (!p || frame.parentId) return;
        p.frameId = frame.id; p.url = frame.url; p.lastNavigated = Date.now();
      });
      // Safety net for new tabs whose first document loaded before our script was registered.
      conn.on("Page.domContentEventFired", (_, sessionId) => { if (pages.has(sessionId)) injectNow(sessionId).catch(() => {}); });
      conn.onClose(() => { if (cdp === conn) { cdp = null; pages.clear(); } });
      await conn.send("Target.setDiscoverTargets", { discover: true });
      await conn.send("Target.setAutoAttach", { autoAttach: true, flatten: true, waitForDebuggerOnStart: false });
      // Existing tabs the auto-attach didn't report.
      const { targetInfos } = await conn.send("Target.getTargets");
      for (const t of targetInfos) {
        if (t.type !== "page" || [...pages.values()].some((p) => p.targetId === t.targetId)) continue;
        try {
          const { sessionId } = await conn.send("Target.attachToTarget", { targetId: t.targetId, flatten: true });
          await onAttached({ sessionId, targetInfo: t });
        } catch {}
      }
    },

    detach() {
      const c = cdp;
      cdp = null;
      pages.clear();
      c?.close();
    },

    async setHidden(h) {
      hidden = h;
      const expr = onHost(h ? `h.setAttribute("hidden", "")` : `h.removeAttribute("hidden")`);
      // Wait one frame (or 150 ms in background tabs) so the change is painted before a capture.
      const settle = `new Promise((r) => { requestAnimationFrame(() => r()); setTimeout(r, 150); })`;
      await Promise.allSettled([...pages.keys()].map((sid) =>
        send("Runtime.evaluate", { expression: `${expr}; ${settle}`, awaitPromise: true }, sid)));
    },

    async setAction(label) {
      if (!label) return;
      const expr = onHost(`h.setAttribute("data-action", ${JSON.stringify(label)})`);
      await Promise.allSettled([...pages.keys()].map((sid) => send("Runtime.evaluate", { expression: expr }, sid)));
    },

    pages: () => [...pages.values()].map((p) => ({ ...p })),

    pickPage(urlSubstring) {
      const list = [...pages.values()].filter((p) => !urlSubstring || p.url.includes(urlSubstring));
      list.sort((a, b) => b.lastNavigated - a.lastNavigated);
      const p = list[0];
      return p ? { sessionId: p.sessionId, targetId: p.targetId, frameId: p.frameId, url: p.url } : null;
    },

    send,
  };
}
