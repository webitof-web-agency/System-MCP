import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { startStack, mcp, FIXTURES } from "./helpers.mjs";

const text = (r) => (r.content ?? []).filter((b) => b.type === "text").map((b) => b.text).join("\n");

test("mode 2: DevTools extension tools can install, list and trigger an extension", async () => {
  // DevTools accepts extension folders under the OS temp folder only (no MCP roots from the gateway).
  const ext = fs.mkdtempSync(path.join(os.tmpdir(), "system-mcp-ext-"));
  fs.cpSync(path.join(FIXTURES, "ext"), ext, { recursive: true });
  const stack = await startStack({ mode: "2" });
  try {
    const c = await mcp(stack.url);
    const names = await c.tools();
    for (const t of ["devtools__install_extension", "devtools__list_extensions", "devtools__trigger_extension_action"])
      assert.ok(names.includes(t), `${t} missing`);
    const inst = await c.call("devtools__install_extension", { path: ext });
    assert.ok(!inst.isError, text(inst));
    const id = text(inst).match(/[a-p]{32}/)?.[0];
    assert.ok(id, text(inst));
    const list = text(await c.call("devtools__list_extensions", {}));
    assert.match(list, new RegExp(`${id} "System MCP test extension" v1\\.0 Enabled`));
    const trig = await c.call("devtools__trigger_extension_action", { id });
    assert.ok(!trig.isError, text(trig));
    await c.close();
  } finally {
    assert.equal(await stack.stop(), 0);
    fs.rmSync(ext, { recursive: true, force: true });
  }
});

test("modes other than 2 don't get the extension tools", async () => {
  const stack = await startStack({ mode: "4" });
  try {
    const c = await mcp(stack.url);
    assert.ok(!(await c.tools()).some((n) => /extension/i.test(n)));
    await c.close();
  } finally { assert.equal(await stack.stop(), 0); }
});
