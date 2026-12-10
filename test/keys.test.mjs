import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { ROOT, guestDirs, strayProcs, TEST_GATEWAY_PORT, TEST_CHROME_PORT } from "./helpers.mjs";

// The launcher in a real terminal: "h" switches the browser, Ctrl+C stops cleanly and the .sh-style pause still runs.
test("mode 2 in a terminal: h switches the browser, Ctrl+C stops everything cleanly", { skip: process.platform === "win32" }, () => {
  const dirsBefore = new Set(guestDirs()), procsBefore = new Set(strayProcs());
  const script = `cd '${ROOT}'; GATEWAY_PORT=${TEST_GATEWAY_PORT} CHROME_PORT=${TEST_CHROME_PORT} npm start -- --tunnel none --mode 2 --profile guest --headless; ` +
    `read -n 1 -s -r -p "Press any key to continue . . . "; echo`;
  const r = spawnSync("python3", [path.join(ROOT, "test", "pty_keys.py"),
    "--expect", "Press h to show/hide the browser, Ctrl\\+C to stop\\.",
    "--send", "h",
    "--expect", "Browser is now visible\\.|Can't show the browser",
    "--send", "\\x03",
    "--expect", "Press any key to continue",
    "--send", "x",
    "--", "bash", "-c", script], { encoding: "utf8", timeout: 300_000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  const missed = out.steps.find((s) => s.expect && !s.seen);
  assert.ok(!missed, `never saw ${missed?.expect}\n--- output ---\n${out.output}`);
  assert.equal(out.exit, 0, out.output);
  assert.deepEqual(guestDirs().filter((d) => !dirsBefore.has(d)), [], "guest profile left behind");
  assert.deepEqual(strayProcs().filter((p) => !procsBefore.has(p)), [], "processes left behind");
});
