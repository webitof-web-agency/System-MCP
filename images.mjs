// system__page_images (mode 2): find the images on the page the AI is using and hand them to the AI directly.
// Bytes come from the browser (what it already loaded, or a fetch with the page's cookies); nothing is saved to disk.

export const IMAGE_LIMITS = {
  limit: { default: 10, min: 1, max: 50 },
  offset: { default: 0, min: 0, max: 100_000 },
  minSize: { default: 32, min: 0, max: 4096 },
  maxEdge: { default: 1568, min: 256, max: 4096 },
};
const SVG_MAX_CHARS = 50_000;
const BUDGET = 8_000_000; // base64 characters across all image blocks in one answer
const PASS_THROUGH = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const WORLD = "system-mcp-images";

export const PAGE_IMAGES_TOOL = {
  name: "system__page_images",
  description: "Find the images on the page the AI is using (img/srcset, picture, CSS backgrounds, inline SVG, data: URIs, favicon, og:image) and return them as images, with source URL, alt text, size and location; SVGs come back as code. Use offset to page through.",
  inputSchema: {
    type: "object",
    properties: {
      url: { type: "string", description: "Part of the tab's URL, to pick a tab other than the most recently navigated one." },
      selector: { type: "string", description: "CSS selector: only images inside the matching elements (e.g. a product gallery)." },
      limit: { type: "integer", default: 10, minimum: 1, maximum: 50, description: "Images per answer." },
      offset: { type: "integer", default: 0, minimum: 0, description: "Skip this many images (paging)." },
      minSize: { type: "integer", default: 32, minimum: 0, description: "Skip images smaller than this many pixels on a side (tracking pixels). Favicon and og:image are always kept." },
      scroll: { type: "boolean", default: false, description: "Scroll through the page first so lazy-loaded images load." },
      maxEdge: { type: "integer", default: 1568, minimum: 256, maximum: 4096, description: "Shrink images so the long edge is at most this many pixels." },
    },
  },
};

// ---------- in-page scripts (run in an isolated world; must be self-contained) ----------

async function collectInPage({ selector, minSize, scroll }) {
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  if (scroll) {
    const start = scrollY;
    for (let y = 0, i = 0; y < document.documentElement.scrollHeight && i < 60; y += innerHeight, i++) { scrollTo(0, y); await sleep(150); }
    scrollTo(0, document.documentElement.scrollHeight);
    await sleep(300);
    const pending = [...document.images].filter((i) => !i.complete).map((i) => i.decode().catch(() => {}));
    await Promise.race([Promise.all(pending), sleep(3000)]);
    scrollTo(0, start);
  }
  const abs = (u) => { try { return new URL(u, document.baseURI).href; } catch { return null; } };
  const inView = (r) => r.bottom > 0 && r.right > 0 && r.top < innerHeight && r.left < innerWidth && r.width > 0 && r.height > 0;
  const describe = (el) => {
    const parts = [];
    for (let e = el, n = 0; e && e !== document.documentElement && n < 4; e = e.parentElement, n++) {
      let s = e.tagName.toLowerCase();
      if (e.id) { s += `#${e.id}`; parts.unshift(s); break; }
      const cls = typeof e.className === "string" && e.className.trim().split(/\s+/)[0];
      if (cls) s += `.${cls}`;
      parts.unshift(s);
    }
    return parts.join(" > ");
  };
  // Largest candidate from srcset attributes (w or x descriptors).
  const largest = (sets, fallback) => {
    let best = fallback, bestScore = -1;
    for (const set of sets) {
      for (const cand of (set || "").split(/,\s+/)) {
        const [u, d = "1x"] = cand.trim().split(/\s+/);
        if (!u) continue;
        const score = parseFloat(d) * (d.endsWith("w") ? 1 : 10_000);
        if (score > bestScore) { bestScore = score; best = u; }
      }
    }
    return best;
  };

  const roots = selector ? [...document.querySelectorAll(selector)] : [document.documentElement];
  const within = (sel) => roots.flatMap((r) => [...(r.matches?.(sel) ? [r] : []), ...r.querySelectorAll(sel)]);
  const items = [];
  const small = (w, h) => Math.min(w, h) < minSize;

  for (const img of new Set(within("img"))) {
    if (!img.complete || !img.naturalWidth) continue; // not loaded (lazy, broken or blocked)
    const w = img.naturalWidth, h = img.naturalHeight;
    if (small(w, h)) continue;
    const pic = img.parentElement?.tagName === "PICTURE" ? img.parentElement : null;
    const sets = [img.getAttribute("srcset"), ...(pic ? [...pic.querySelectorAll("source")].map((s) => s.getAttribute("srcset")) : [])];
    const src = img.currentSrc || img.src;
    const url = src.startsWith("data:") ? src : abs(largest(sets, src));
    items.push({ kind: src.startsWith("data:") ? "data" : pic ? "picture" : "img", url, alt: img.alt || "", width: w, height: h,
      where: describe(img), inViewport: inView(img.getBoundingClientRect()) });
  }
  for (const el of new Set(within("*"))) {
    if (el instanceof SVGElement && el.tagName.toLowerCase() !== "svg") continue;
    for (const pseudo of [null, "::before", "::after"]) {
      const bg = getComputedStyle(el, pseudo).backgroundImage;
      if (!bg || bg === "none") continue;
      for (const m of bg.matchAll(/url\((['"]?)(.*?)\1\)/g)) {
        const r = el.getBoundingClientRect();
        if (small(r.width, r.height)) continue;
        const url = m[2].startsWith("data:") ? m[2] : abs(m[2]);
        if (!url) continue;
        items.push({ kind: url.startsWith("data:") ? "data" : "background", url, alt: el.getAttribute("aria-label") || "",
          width: Math.round(r.width), height: Math.round(r.height), where: describe(el) + (pseudo || ""), inViewport: inView(r) });
      }
    }
  }
  for (const svg of new Set(within("svg"))) {
    if (svg.parentElement?.closest("svg")) continue; // nested
    const r = svg.getBoundingClientRect();
    if (small(r.width, r.height)) continue;
    items.push({ kind: "svg", svg: svg.outerHTML, alt: svg.getAttribute("aria-label") || svg.querySelector("title")?.textContent || "",
      width: Math.round(r.width), height: Math.round(r.height), where: describe(svg), inViewport: inView(r) });
  }
  if (!selector) {
    for (const link of document.querySelectorAll('link[rel~="icon"], link[rel="apple-touch-icon"]')) {
      const [w = 0, h = w] = (link.getAttribute("sizes") || "").split(/x/i).map(Number).filter(Number.isFinite);
      if (link.href) items.push({ kind: "icon", url: link.href, alt: "", width: w || 0, height: h || 0, where: "<head> icon", inViewport: false });
    }
    for (const meta of document.querySelectorAll('meta[property="og:image"], meta[name="twitter:image"]')) {
      const url = abs(meta.content);
      const alt = document.querySelector('meta[property="og:image:alt"]')?.content || "";
      if (url) items.push({ kind: "og", url, alt, width: 0, height: 0, where: `<head> ${meta.getAttribute("property") || meta.getAttribute("name")}`, inViewport: false });
    }
  }
  const seen = new Set();
  return items.filter((i) => !i.url || (seen.has(i.url) ? false : (seen.add(i.url), true)));
}

// Decode the bytes in the page and shrink them. createImageBitmap needs no URL, so page CSP can't block it;
// SVG needs an <img> (blob: URL), which a strict CSP may refuse.
async function resizeInPage(b64, mime, maxEdge, canPass) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const blob = new Blob([bytes], { type: mime });
  let src, revoke = () => {};
  if (mime === "image/svg+xml") {
    const url = URL.createObjectURL(blob);
    revoke = () => URL.revokeObjectURL(url);
    const img = new Image();
    img.src = url;
    await img.decode();
    src = img;
  } else src = await createImageBitmap(blob);
  try {
    const w = src.naturalWidth || src.width || 300, h = src.naturalHeight || src.height || 150;
    if (canPass && Math.max(w, h) <= maxEdge) return { width: w, height: h, pass: true };
    const scale = Math.min(1, maxEdge / Math.max(w, h));
    const cw = Math.max(1, Math.round(w * scale)), ch = Math.max(1, Math.round(h * scale));
    const canvas = new OffscreenCanvas(cw, ch);
    canvas.getContext("2d").drawImage(src, 0, 0, cw, ch);
    const out = await canvas.convertToBlob(mime === "image/jpeg" ? { type: "image/jpeg", quality: 0.85 } : { type: "image/png" });
    const data = await new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(",")[1]);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(out);
    });
    return { width: w, height: h, data, mimeType: out.type };
  } finally { revoke(); }
}

// ---------- gateway side ----------

const clamp = (v, { default: d, min, max }) => Math.min(max, Math.max(min, Number.isFinite(Number(v)) ? Math.round(Number(v)) : d));

function sniff(buf) {
  const hex = buf.subarray(0, 12).toString("hex");
  if (hex.startsWith("89504e47")) return "image/png";
  if (hex.startsWith("ffd8ff")) return "image/jpeg";
  if (hex.startsWith("47494638")) return "image/gif";
  if (hex.startsWith("52494646") && hex.slice(16, 24) === "57454250") return "image/webp";
  if (buf.subarray(4, 12).toString("latin1").startsWith("ftypavi")) return "image/avif";
  if (hex.startsWith("00000100")) return "image/x-icon";
  if (hex.startsWith("424d")) return "image/bmp";
  if (/<svg[\s>]/i.test(buf.subarray(0, 4096).toString("utf8"))) return "image/svg+xml";
  return null;
}

function decodeDataUrl(url) {
  const comma = url.indexOf(",");
  const meta = url.slice(5, comma);
  const body = url.slice(comma + 1);
  return meta.endsWith(";base64") ? Buffer.from(body, "base64") : Buffer.from(decodeURIComponent(body), "utf8");
}

// Bytes for a URL: what the page already has, else a browser fetch with the page's cookies.
async function fetchBytes(copilot, page, url) {
  if (url.startsWith("data:")) return decodeDataUrl(url);
  try {
    const r = await copilot.send("Page.getResourceContent", { frameId: page.frameId, url }, page.sessionId);
    return Buffer.from(r.content, r.base64Encoded ? "base64" : "utf8");
  } catch { /* not in the page's resources: fetch it */ }
  const { resource } = await copilot.send("Network.loadNetworkResource",
    { frameId: page.frameId, url, options: { disableCache: false, includeCredentials: true } }, page.sessionId);
  if (!resource.success) throw new Error(resource.netErrorName || `HTTP ${resource.httpStatusCode}`);
  if (resource.httpStatusCode && resource.httpStatusCode >= 400) throw new Error(`HTTP ${resource.httpStatusCode}`);
  const chunks = [];
  try {
    for (;;) {
      const r = await copilot.send("IO.read", { handle: resource.stream, size: 1 << 20 }, page.sessionId);
      if (r.data) chunks.push(Buffer.from(r.data, r.base64Encoded ? "base64" : "utf8"));
      if (r.eof) break;
    }
  } finally { await copilot.send("IO.close", { handle: resource.stream }, page.sessionId).catch(() => {}); }
  return Buffer.concat(chunks);
}

const withXmlns = (svg) => (/^<svg[^>]*\sxmlns=/i.test(svg) ? svg : svg.replace(/^<svg/i, '<svg xmlns="http://www.w3.org/2000/svg"'));
const shortUrl = (u) => (u.startsWith("data:") ? `${u.slice(0, u.indexOf(",") + 1)}… (${u.length} chars)` : u);

export async function pageImages(copilot, opts = {}) {
  const limit = clamp(opts.limit, IMAGE_LIMITS.limit);
  const offset = clamp(opts.offset, IMAGE_LIMITS.offset);
  const minSize = clamp(opts.minSize, IMAGE_LIMITS.minSize);
  const maxEdge = clamp(opts.maxEdge, IMAGE_LIMITS.maxEdge);
  const page = copilot.pickPage(opts.url || undefined);
  if (!page?.frameId) return { isError: true, content: [{ type: "text", text: opts.url ? `No open tab matches "${opts.url}".` : "No open tab to read images from." }] };

  const { executionContextId: contextId } = await copilot.send("Page.createIsolatedWorld", { frameId: page.frameId, worldName: WORLD }, page.sessionId);
  const collected = await copilot.send("Runtime.evaluate", {
    expression: `(${collectInPage.toString()})(${JSON.stringify({ selector: opts.selector || null, minSize, scroll: !!opts.scroll })})`,
    contextId, awaitPromise: true, returnByValue: true,
  }, page.sessionId);
  if (collected.exceptionDetails) {
    const why = collected.exceptionDetails.exception?.description?.split("\n")[0] ?? collected.exceptionDetails.text;
    return { isError: true, content: [{ type: "text", text: `Couldn't read the page's images: ${why}` }] };
  }
  const items = collected.result.value ?? [];
  if (!items.length) return { content: [{ type: "text", text: `No images found on ${page.url}${opts.selector ? ` inside ${opts.selector}` : ""}.` }] };

  const resize = (b64, mime, canPass) => copilot.send("Runtime.callFunctionOn", {
    functionDeclaration: resizeInPage.toString(), executionContextId: contextId, awaitPromise: true, returnByValue: true,
    arguments: [{ value: b64 }, { value: mime }, { value: maxEdge }, { value: canPass }],
  }, page.sessionId).then((r) => {
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description?.split("\n")[0] ?? r.exceptionDetails.text);
    return r.result.value;
  });

  const content = [{ type: "text", text: `Images on ${page.url}` }];
  const shown = items.slice(offset, offset + limit);
  let used = 0, overBudget = false;
  for (const [i, item] of shown.entries()) {
    let w = item.width, h = item.height, note = "", svgText = null, image = null;
    try {
      let bytes, mime;
      if (item.kind === "svg") { svgText = item.svg; bytes = Buffer.from(withXmlns(item.svg), "utf8"); mime = "image/svg+xml"; }
      else { bytes = await fetchBytes(copilot, page, item.url); mime = sniff(bytes); }
      if (!mime) throw new Error("not an image");
      if (mime === "image/svg+xml" && svgText === null) svgText = bytes.toString("utf8");
      const b64 = bytes.toString("base64");
      try {
        const out = await resize(b64, mime, PASS_THROUGH.has(mime));
        w = out.width; h = out.height;
        image = out.pass ? { type: "image", data: b64, mimeType: mime } : { type: "image", data: out.data, mimeType: out.mimeType };
      } catch (e) {
        if (PASS_THROUGH.has(mime)) image = { type: "image", data: b64, mimeType: mime }; // original, unresized
        else note = ` (preview unavailable: ${e.message})`;
      }
    } catch (e) { note = ` (couldn't load: ${e.message})`; }
    if (image && (overBudget || used + image.data.length > BUDGET)) { overBudget = true; image = null; note = ` ${"(image omitted: response size limit)"}`; }
    if (image) used += image.data.length;
    let text = `#${offset + i + 1} ${item.kind} ${item.url ? shortUrl(item.url) : "(inline svg)"} — alt: "${item.alt}" — ${w}×${h} — ${item.where}${item.inViewport ? " (in view)" : ""}${note}`;
    if (svgText !== null) {
      const full = svgText.length;
      text += `\n${full > SVG_MAX_CHARS ? `${svgText.slice(0, SVG_MAX_CHARS)} … (truncated, ${full} chars total)` : svgText}`;
    }
    content.push({ type: "text", text });
    if (image) content.push(image);
  }
  const a = offset + 1, b = offset + shown.length;
  content.push({ type: "text", text: shown.length
    ? `Showing ${a}–${b} of ${items.length}.${b < items.length ? ` Next: offset=${b}` : ""}`
    : `Nothing at offset ${offset}; there are ${items.length} images.` });
  return { content };
}
