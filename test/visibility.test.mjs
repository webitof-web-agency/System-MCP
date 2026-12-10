import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { noDisplay } from "../lib.mjs";
import { startStack, mcp, fixtureServer, guestDirs, strayProcs, sleep, TEST_CHROME_PORT } from "./helpers.mjs";

const RESTARTING = "The browser is restarting; retry in a few seconds.";
const text = (r) => (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");
// pid of the Chrome browser process on the test port (Linux /proc).
const chromePid = () => fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d)).find((d) => {
  try { const a = fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0"); return a.includes(`--remote-debugging-port=${TEST_CHROME_PORT}`) && !a.some((x) => x.startsWith("--type=")); } catch { return false; }
});

let fx;
before(async () => { fx = await fixtureServer(); });
after(async () => { await fx?.close(); });

test("system__browser_visibility is listed only in mode 2", async () => {
  const s3 = await startStack({ mode: "3" });
  try { const c = await mcp(s3.url); assert.ok(!(await c.tools()).includes("system__browser_visibility")); await c.close(); }
  finally { await s3.stop(); }
});

test("mode 2: switch keeps logins and guest profile; calls during a switch fail fast; closed Chrome reopens", async () => {
  const dirsBefore = new Set(guestDirs()), procsBefore = new Set(strayProcs());
  const stack = await startStack({ mode: "2" });
  try {
    const c = await mcp(stack.url);
    assert.ok((await c.tools()).includes("system__browser_visibility"));
    const myGuest = guestDirs().filter((d) => !dirsBefore.has(d));
    assert.equal(myGuest.length, 1, "expected one guest profile folder");

    // A persistent cookie survives a restart (logins are kept).
    await c.call("playwright__browser_navigate", { url: `${fx.url}/plain.html` });
    await c.call("playwright__browser_evaluate", { function: "() => { document.cookie = 'k=v; max-age=3600; path=/'; }" });
    const order = noDisplay() ? ["headless"] : ["visible", "headless"];
    for (const mode of order) {
      const r = await c.call("system__browser_visibility", { mode });
      assert.equal(text(r), mode === "visible" ? "Browser is now visible." : "Browser is now headless.", text(r));
    }
    await c.call("playwright__browser_navigate", { url: `${fx.url}/plain.html` });
    const ck = await c.call("playwright__browser_evaluate", { function: "() => document.cookie" });
    assert.match(text(ck), /k=v/, "cookie lost across the switch");
    assert.ok(fs.existsSync(myGuest[0]), "guest profile deleted by the switch");

    // A call during a switch gets the restarting error quickly, not a hang.
    const sw = c.call("system__browser_visibility", { mode: "toggle" });
    await sleep(300);
    const t0 = Date.now();
    const during = await c.call("playwright__browser_navigate", { url: `${fx.url}/plain.html` });
    assert.ok(Date.now() - t0 < 2000, "call during switch took too long");
    assert.equal(text(during), RESTARTING);
    assert.equal(during.isError, true);
    // Two switches at once: the second is refused.
    const second = await c.call("system__browser_visibility", { mode: "toggle" });
    assert.equal(text(second), "A switch is already in progress.");
    await sw;
    if (!noDisplay()) await c.call("system__browser_visibility", { mode: "headless" });

    // Chrome closed from outside: message, then the next call relaunches it.
    if (process.platform === "linux") {
      process.kill(Number(chromePid()), "SIGKILL");
      for (let i = 0; i < 50 && !/Browser closed, it reopens on the next AI action/.test(stack.log()); i++) await sleep(100);
      assert.match(stack.log(), /Browser closed, it reopens on the next AI action/);
      const again = await c.call("playwright__browser_navigate", { url: `${fx.url}/plain.html` });
      assert.ok(!again.isError, text(again));
      assert.ok(chromePid(), "Chrome was not relaunched");
    }
    await c.close();
  } finally {
    assert.equal(await stack.stop(), 0, stack.log().slice(-1500));
  }
  await sleep(3000);
  assert.deepEqual(guestDirs().filter((d) => !dirsBefore.has(d)), []);
  assert.deepEqual(strayProcs().filter((p) => !procsBefore.has(p)), []);
});
