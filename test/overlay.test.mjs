import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { actionLabel } from "../copilot.mjs";
import { startStack, mcp, fixtureServer, pixelAt, imageSize, pageSession, sleep, TEST_CHROME_PORT } from "./helpers.mjs";

const BLUE = [47, 128, 255];
const near = (px, rgb, tol = 40) => px.every((v, i) => Math.abs(v - rgb[i]) <= tol);
const text = (r) => (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
const image = (r) => (r.content ?? []).find((b) => b.type === "image");
const HOST = `document.querySelector("system-mcp-overlay")`;
async function waitFor(fn, ms, what) {
  const t0 = Date.now();
  for (;;) { if (await fn()) return; if (Date.now() - t0 > ms) assert.fail(`timed out waiting for ${what}`); await sleep(100); }
}

test("actionLabel maps tool names to short labels", () => {
  assert.equal(actionLabel("playwright__browser_click"), "Clicking");
  assert.equal(actionLabel("devtools__fill_form"), "Typing");
  assert.equal(actionLabel("playwright__browser_navigate"), "Navigating");
  assert.equal(actionLabel("devtools__take_snapshot"), "Reading page");
  assert.equal(actionLabel("devtools__lighthouse_audit"), "");
});

let fx;
before(async () => { fx = await fixtureServer(); });
after(async () => { await fx?.close(); });

test("mode 2: overlay on every tab, hidden from screenshots and snapshots, never blocks clicks, survives a wipe", async () => {
  const stack = await startStack({ mode: "2" });
  let page;
  try {
    const c = await mcp(stack.url);
    await c.call("playwright__browser_navigate", { url: `${fx.url}/overlay.html` });
    page = await pageSession(TEST_CHROME_PORT, "overlay.html");
    await waitFor(() => page.evaluate(`!!${HOST}`), 3000, "overlay host on the page");

    // The accessibility snapshot the AI reads never mentions the overlay.
    const snap = text(await c.call("playwright__browser_snapshot"));
    assert.ok(!/AI controlled|system-mcp/i.test(snap), "overlay leaked into the snapshot");

    // Clicks pass straight through the overlay (button sits under the frame's corner).
    const click = await c.call("playwright__browser_click", { element: "corner button", target: "#corner" });
    assert.ok(!click.isError, text(click));
    assert.equal(await page.evaluate(`document.getElementById("count").textContent`), "1");

    // Red-green: a raw CDP capture shows the blue frame, the AI's screenshot does not.
    const raw = await page.cdp.send("Page.captureScreenshot", { format: "png" }, page.sessionId);
    const { height } = await imageSize(page.cdp, page.sessionId, raw.data, "image/png");
    assert.ok(near(await pixelAt(page.cdp, page.sessionId, raw.data, "image/png", 1, height / 2), BLUE), "frame not visible to a raw capture");
    const shot = image(await c.call("playwright__browser_take_screenshot", {}));
    assert.ok(shot, "screenshot returned no image");
    const px = await pixelAt(page.cdp, page.sessionId, shot.data, shot.mimeType, 1, height / 2);
    assert.ok(!near(px, BLUE), `frame visible in the AI's screenshot: ${px}`);
    assert.equal(await page.evaluate(`${HOST}.hasAttribute("hidden")`), false, "overlay left hidden after the screenshot");

    // Screen recording hides the overlay until it stops.
    const listing = text(await c.call("devtools__list_pages", {}));
    const pageId = Number(listing.match(/(\d+):\s*\S*overlay\.html/)?.[1]);
    assert.ok(pageId, `overlay page not in DevTools list:\n${listing}`);
    const start = await c.call("devtools__screencast_start", { pageId });
    assert.ok(!start.isError, text(start));
    assert.equal(await page.evaluate(`${HOST}.hasAttribute("hidden")`), true, "overlay visible while recording");
    await c.call("devtools__screencast_stop", { pageId });
    assert.equal(await page.evaluate(`${HOST}.hasAttribute("hidden")`), false, "overlay still hidden after recording");

    // A page that wipes its own DOM gets the marker back.
    await c.call("playwright__browser_click", { element: "nuke button", target: "#nuke" });
    await waitFor(() => page.evaluate(`document.body?.textContent.includes("wiped")`), 3000, "page wipe");
    await waitFor(() => page.evaluate(`!!${HOST}`), 1000, "overlay back after a wipe");

    // A tab the AI opens by clicking a link gets the marker too.
    await c.call("playwright__browser_navigate", { url: `${fx.url}/overlay.html` });
    await c.call("playwright__browser_click", { element: "open plain link", target: "#pop" });
    const popup = await (async () => { for (let i = 0; i < 30; i++) { try { return await pageSession(TEST_CHROME_PORT, "plain.html"); } catch { await sleep(100); } } assert.fail("popup never opened"); })();
    try { await waitFor(() => popup.evaluate(`!!${HOST}`), 3000, "overlay on the new tab"); } finally { popup.close(); }
    await c.close();
  } finally {
    page?.close();
    assert.equal(await stack.stop(), 0);
  }
});
