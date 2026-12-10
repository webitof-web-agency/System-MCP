// Regression baseline: every mode starts, serves tools, drives a page, and stops cleanly.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { startStack, mcp, fixtureServer, guestDirs, strayProcs, sleep } from "./helpers.mjs";

let fx;
before(async () => { fx = await fixtureServer(); });
after(async () => { await fx?.close(); });

const NAV = { 1: ["playwright__browser_navigate", "url"], 2: ["playwright__browser_navigate", "url"],
  3: ["browser_navigate", "url"], 4: ["new_page", "url"] };

for (const mode of ["3", "4", "1", "2"]) {
  test(`mode ${mode}: tools, navigation and clean stop`, async () => {
    const dirsBefore = new Set(guestDirs()), procsBefore = new Set(strayProcs());
    const stack = await startStack({ mode });
    try {
      const c = await mcp(stack.url);
      assert.ok((await c.tools()).length > 0, "tool list is empty");
      const [tool, key] = NAV[mode];
      const r = await c.call(tool, { [key]: `${fx.url}/plain.html` });
      assert.ok(!r.isError, `${tool} failed: ${JSON.stringify(r.content).slice(0, 300)}`);
      await c.close();

      const evil = await fetch(stack.url, { method: "POST", headers: { origin: "http://evil.example", "content-type": "application/json", accept: "application/json, text/event-stream" }, body: "{}" });
      assert.equal(evil.status, 403);
    } finally {
      assert.equal(await stack.stop(), 0, `launcher exit code; log tail:\n${stack.log().slice(-1500)}`);
    }
    await sleep(3000);
    assert.deepEqual(guestDirs().filter((d) => !dirsBefore.has(d)), [], "guest profile folders left behind");
    assert.deepEqual(strayProcs().filter((p) => !procsBefore.has(p)), [], "processes left behind");
  });
}
