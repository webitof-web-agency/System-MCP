// AI activity overlay, injected by the gateway into every tab of the shared Chrome (mode 2).
// Runs in an isolated world ("system-mcp"), so page scripts can't see or change it. Never blocks input
// (pointer-events: none), hidden from the accessibility tree (aria-hidden) and, by the gateway, from screenshots.
(() => {
  if (globalThis.__systemMcpOverlay || window !== window.top) return;
  globalThis.__systemMcpOverlay = true;

  const BLUE = "rgb(47, 128, 255)";
  const PILL = "AI controlled · System MCP";
  const CSS = `
    :host { all: initial !important; position: fixed !important; inset: 0 !important; z-index: 2147483647 !important;
      pointer-events: none !important; display: block !important; }
    :host([hidden]) { display: none !important; }
    * { pointer-events: none !important; box-sizing: border-box; }
    .frame { position: fixed; inset: 0; border: 3px solid ${BLUE}; }
    .pill { position: fixed; top: 6px; left: 50%; transform: translateX(-50%); padding: 3px 10px; border-radius: 999px;
      background: ${BLUE}; color: #fff; font: 600 12px/1.4 system-ui, sans-serif; white-space: nowrap;
      box-shadow: 0 1px 4px rgba(0,0,0,.3); }
    .dot { position: fixed; width: 14px; height: 14px; margin: -7px 0 0 -7px; border-radius: 50%; background: ${BLUE};
      border: 2px solid #fff; box-shadow: 0 0 0 1px ${BLUE}; opacity: 0; transition: opacity .2s; }
    .ripple { position: fixed; width: 36px; height: 36px; margin: -18px 0 0 -18px; border-radius: 50%;
      border: 3px solid ${BLUE}; animation: ripple .5s ease-out forwards; }
    @keyframes ripple { from { transform: scale(.3); opacity: 1; } to { transform: scale(1.4); opacity: 0; } }
    .focus { position: fixed; border: 2px solid ${BLUE}; border-radius: 4px; box-shadow: 0 0 0 3px rgba(47,128,255,.3);
      opacity: 0; transition: opacity .3s; }`;

  const host = document.createElement("system-mcp-overlay");
  host.setAttribute("aria-hidden", "true");
  const root = host.attachShadow({ mode: "closed" });
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(CSS);
  root.adoptedStyleSheets = [sheet];
  const el = (cls) => { const d = document.createElement("div"); d.className = cls; root.appendChild(d); return d; };
  el("frame");
  const pill = el("pill");
  pill.textContent = PILL;
  const dot = el("dot");
  const focus = el("focus");

  // Keep the host attached: pages that rewrite <html> get it back at once.
  let observedRoot = null;
  const rootObserver = new MutationObserver(() => mount());
  const mount = () => {
    const html = document.documentElement;
    if (!html) return;
    if (html !== observedRoot) { observedRoot = html; rootObserver.observe(html, { childList: true }); }
    if (!host.isConnected) html.appendChild(host);
  };
  const watchRoot = () => {
    mount();
    new MutationObserver(mount).observe(document, { childList: true });
  };
  // If another world already drew the overlay in this document (gateway reconnected), leave that one in place.
  const start = () => { if (!document.querySelector("system-mcp-overlay")) watchRoot(); };
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", start, { once: true });
  else start();

  // Action label from the gateway: data-action="Clicking" → pill shows it for 2 s.
  let labelTimer;
  new MutationObserver(() => {
    const a = host.getAttribute("data-action");
    if (!a) return;
    pill.textContent = `${PILL} — ${a}`;
    clearTimeout(labelTimer);
    labelTimer = setTimeout(() => { pill.textContent = PILL; }, 2000);
  }).observe(host, { attributes: true, attributeFilter: ["data-action"] });

  // Cursor dot, click ripple, focus outline (capture phase, so page handlers can't swallow them).
  let dotTimer;
  const moveDot = (e) => {
    dot.style.left = `${e.clientX}px`;
    dot.style.top = `${e.clientY}px`;
    dot.style.opacity = "1";
    clearTimeout(dotTimer);
    dotTimer = setTimeout(() => { dot.style.opacity = "0"; }, 3000);
  };
  window.addEventListener("pointermove", moveDot, true);
  window.addEventListener("mousemove", moveDot, true);
  window.addEventListener("pointerdown", (e) => {
    moveDot(e);
    const r = el("ripple");
    r.style.left = `${e.clientX}px`;
    r.style.top = `${e.clientY}px`;
    setTimeout(() => r.remove(), 600);
  }, true);
  let focusTimer;
  const outline = (e) => {
    const t = e.target;
    if (!(t instanceof Element) || t === host) return;
    const b = t.getBoundingClientRect();
    Object.assign(focus.style, { left: `${b.left - 3}px`, top: `${b.top - 3}px`, width: `${b.width + 6}px`, height: `${b.height + 6}px`, opacity: "1" });
    clearTimeout(focusTimer);
    focusTimer = setTimeout(() => { focus.style.opacity = "0"; }, 2000);
  };
  window.addEventListener("focusin", outline, true);
  window.addEventListener("keydown", outline, true);
})();
