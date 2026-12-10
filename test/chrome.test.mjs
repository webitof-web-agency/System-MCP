import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findChrome, noDisplay } from "../lib.mjs";
import { startStack, mcp, fixtureServer, guestDirs, strayProcs, sleep } from "./helpers.mjs";

const PORT = 9313;
const answers = async (port) => { try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { return false; } };
// Command lines of Chrome browser processes listening on a port (Linux only; [] elsewhere).
const chromeCmdlines = (port) => process.platform !== "linux" ? [] : fs.readdirSync("/proc").filter((d) => /^\d+$/.test(d))
  .map((d) => { try { return fs.readFileSync(`/proc/${d}/cmdline`, "utf8").split("\0"); } catch { return []; } })
  .filter((a) => a.includes(`--remote-debugging-port=${port}`) && !a.some((x) => x.startsWith("--type=")));

test("createChrome: start, reuse detection, restart, stop", async (t) => {
  const { createChrome } = await import("../chrome.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "system-mcp-chrometest-"));
  const c = createChrome({ path: findChrome(), userDataDir: dir, port: PORT, headless: true });
  try {
    await c.start();
    assert.ok(c.running && c.owned && c.headless);
    assert.ok(await answers(PORT));
    if (process.platform === "linux") assert.ok(chromeCmdlines(PORT)[0]?.includes("--headless=new"));

    const reuse = createChrome({ path: findChrome(), userDataDir: dir, port: PORT, headless: true });
    await reuse.start();
    assert.equal(reuse.owned, false);
    assert.equal(reuse.running, true);

    let unexpected = 0;
    c.onUnexpectedExit(() => { unexpected++; });
    if (noDisplay()) t.diagnostic("no display: skipping restart to visible");
    else {
      await c.restart({ headless: false });
      assert.equal(c.headless, false);
      assert.ok(await answers(PORT));
      if (process.platform === "linux") assert.ok(!chromeCmdlines(PORT)[0]?.some((a) => a.startsWith("--headless")), "still headless after restart");
      await c.restart({ headless: true });
    }
    await c.stop();
    assert.equal(c.running, false);
    let closed = false;
    for (let i = 0; i < 24 && !closed; i++) { closed = !(await answers(PORT)); if (!closed) await sleep(250); }
    assert.ok(closed, "port still answering 6 s after stop()");
    assert.equal(unexpected, 0, "stop/restart must not count as unexpected exits");
  } finally {
    await c.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("createChrome: onUnexpectedExit fires when Chrome dies on its own", async () => {
  const { createChrome } = await import("../chrome.mjs");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "system-mcp-chrometest-"));
  const c = createChrome({ path: findChrome(), userDataDir: dir, port: PORT, headless: true });
  try {
    await c.start();
    let fired = false;
    c.onUnexpectedExit(() => { fired = true; });
    const ws = (await (await fetch(`http://127.0.0.1:${PORT}/json/version`)).json()).webSocketDebuggerUrl;
    const { Cdp } = await import("../cdp.mjs");
    const cdp = await Cdp.connect(ws);
    cdp.send("Browser.close").catch(() => {});
    for (let i = 0; i < 40 && !fired; i++) await sleep(125);
    assert.ok(fired, "onUnexpectedExit not fired");
    assert.equal(c.running, false);
  } finally {
    await c.stop().catch(() => {});
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("mode 2: the gateway launches the shared Chrome", async () => {
  const fx = await fixtureServer();
  const dirsBefore = new Set(guestDirs()), procsBefore = new Set(strayProcs());
  const stack = await startStack({ mode: "2" });
  try {
    const c = await mcp(stack.url);
    const r = await c.call("playwright__browser_navigate", { url: `${fx.url}/plain.html` });
    assert.ok(!r.isError, JSON.stringify(r.content).slice(0, 300));
    await c.close();
    assert.doesNotMatch(stack.log(), /Shared Chrome up/, "start.mjs still launches Chrome itself");
  } finally {
    assert.equal(await stack.stop(), 0, stack.log().slice(-1500));
    await fx.close();
  }
  await sleep(3000);
  assert.deepEqual(guestDirs().filter((d) => !dirsBefore.has(d)), []);
  assert.deepEqual(strayProcs().filter((p) => !procsBefore.has(p)), []);
});
