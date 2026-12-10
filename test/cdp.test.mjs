import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { findChrome } from "../lib.mjs";
import { browserWsUrl, Cdp } from "../cdp.mjs";
import { sleep } from "./helpers.mjs";

const PORT = 9312;
let chrome, dir, cdp;

before(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "system-mcp-cdptest-"));
  chrome = spawn(findChrome(), ["--headless=new", `--remote-debugging-port=${PORT}`, `--user-data-dir=${dir}`, "--no-first-run"], { stdio: "ignore" });
  for (let i = 0; i < 60; i++) { try { await browserWsUrl(PORT); break; } catch { await sleep(250); } }
  cdp = await Cdp.connect(await browserWsUrl(PORT));
});
after(() => { try { chrome.kill("SIGKILL"); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });

test("browserWsUrl returns the browser websocket url", async () => {
  assert.match(await browserWsUrl(PORT), /^ws:\/\/127\.0\.0\.1:\d+\/devtools\/browser\//);
});

test("send resolves results", async () => {
  const v = await cdp.send("Browser.getVersion");
  assert.match(v.product, /Chrome/);
});

test("send rejects CDP errors with the method name", async () => {
  await assert.rejects(cdp.send("No.such"), (e) => e.message.startsWith("No.such:"));
});

test("events reach handlers, and unsubscribe works", async () => {
  let seen = 0;
  const off = cdp.on("Target.targetCreated", () => { seen++; });
  await cdp.send("Target.setDiscoverTargets", { discover: true });
  await cdp.send("Target.createTarget", { url: "about:blank" });
  for (let i = 0; i < 20 && !seen; i++) await sleep(100);
  assert.ok(seen > 0, "Target.targetCreated not received");
  off();
  const after = seen;
  await cdp.send("Target.createTarget", { url: "about:blank" });
  await sleep(300);
  assert.equal(seen, after, "handler still called after unsubscribe");
});

test("closing Chrome fires onClose and rejects pending sends", async () => {
  const { targetInfos } = await cdp.send("Target.getTargets");
  const page = targetInfos.find((t) => t.type === "page");
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: page.targetId, flatten: true });
  assert.equal((await cdp.send("Runtime.evaluate", { expression: "6*7", returnByValue: true }, sessionId)).result.value, 42);
  let closedFired = false;
  cdp.onClose(() => { closedFired = true; });
  const pending = cdp.send("Runtime.evaluate", { expression: "new Promise(() => {})", awaitPromise: true }, sessionId);
  chrome.kill("SIGKILL");
  await assert.rejects(pending, /CDP connection closed/);
  for (let i = 0; i < 20 && !closedFired; i++) await sleep(100);
  assert.ok(closedFired, "onClose not fired");
  assert.equal(cdp.closed, true);
  await assert.rejects(cdp.send("Browser.getVersion"), /CDP connection closed/);
});
