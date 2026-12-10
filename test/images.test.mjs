import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startStack, mcp, fixtureServer, imageSize, pageSession, sleep, TEST_CHROME_PORT } from "./helpers.mjs";

const OMITTED = "(image omitted: response size limit)";
// Group the tool's content blocks into entries: a "#n ..." text block plus the image blocks after it.
function entries(result) {
  const out = [];
  for (const b of result.content ?? []) {
    if (b.type === "text" && /^#\d+ /.test(b.text)) out.push({ text: b.text, images: [] });
    else if (b.type === "image" && out.length) out.at(-1).images.push(b);
  }
  return out;
}
const allText = (r) => (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
const find = (es, part) => es.find((e) => e.text.includes(part));

let fx;
before(async () => { fx = await fixtureServer(); });
after(async () => { await fx?.close(); });

test("mode 2: system__page_images returns the page's images to the AI", async () => {
  const stack = await startStack({ mode: "2" });
  let page;
  try {
    const c = await mcp(stack.url);
    assert.ok((await c.tools()).includes("system__page_images"));
    await c.call("playwright__browser_navigate", { url: `${fx.url}/images.html` });
    await sleep(500);
    page = await pageSession(TEST_CHROME_PORT, "images.html");

    // Defaults: no tracker pixel, no lazy image that never loaded; the inline SVG comes back as code plus a preview.
    const r = await c.call("system__page_images", {});
    assert.ok(!r.isError, allText(r));
    const es = entries(r);
    assert.ok(!find(es, "/png/1x1/"), "tracker pixel included");
    assert.ok(!find(es, "0000ff.png"), "unloaded lazy image included");
    const svg = find(es, "(inline svg)");
    assert.ok(svg && svg.text.includes("<circle"), "inline svg code missing");
    assert.equal(svg.images.length, 1, "svg preview missing");
    // The largest srcset candidate, shrunk to the AI's limit.
    const big = find(es, "1600x1200/00ff00.png");
    assert.ok(big?.images.length === 1, "largest srcset image missing");
    const { width, height } = await imageSize(page.cdp, page.sessionId, big.images[0].data, big.images[0].mimeType);
    assert.ok(Math.max(width, height) <= 1568, `not resized: ${width}×${height}`);
    // Page-level images (fetched by the browser on request).
    assert.ok(find(es, "1200x630/ff00ff.png")?.images.length === 1, "og:image missing");
    assert.ok(find(es, "16x16/000000.png"), "favicon missing");
    assert.ok(find(es, "200x200/ffff00.png")?.images.length === 1, "CSS background missing");
    assert.ok(es.some((e) => e.text.includes(" data ") && e.images.length === 1), "data: image missing");

    // Paging.
    const two = await c.call("system__page_images", { limit: 2 });
    assert.equal(entries(two).reduce((n, e) => n + e.images.length, 0), 2);
    assert.match(allText(two), /Next: offset=2/);
    // One part of the page.
    const only = entries(await c.call("system__page_images", { selector: "#logo" }));
    assert.equal(only.length, 1);
    assert.match(only[0].text, /^#1 svg /);
    // Scrolling first picks up lazy images.
    assert.ok(find(entries(await c.call("system__page_images", { scroll: true })), "0000ff.png"), "lazy image missing after scroll");

    // Response size cap.
    await c.call("playwright__browser_navigate", { url: `${fx.url}/heavy.html` });
    await sleep(500);
    const heavy = await c.call("system__page_images", { maxEdge: 4096 });
    const total = (heavy.content ?? []).filter((b) => b.type === "image").reduce((n, b) => n + b.data.length, 0);
    assert.ok(total <= 8_000_000, `response too big: ${total}`);
    assert.ok(entries(heavy).some((e) => e.text.endsWith(OMITTED)), "no image was omitted");

    // A strict CSP page still works: every image is the original or says the preview is unavailable.
    await c.call("playwright__browser_navigate", { url: `${fx.url}/images.html?csp=strict` });
    await sleep(500);
    const csp = await c.call("system__page_images", {});
    assert.ok(!csp.isError, allText(csp));
    const ce = entries(csp);
    assert.ok(ce.length >= 3, allText(csp));
    for (const e of ce) assert.ok(e.images.length === 1 || /preview unavailable/.test(e.text), `no image and no reason: ${e.text}`);
    await c.close();
  } finally {
    page?.close();
    assert.equal(await stack.stop(), 0);
  }
});
