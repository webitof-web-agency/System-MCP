// Owns the shared Chrome of mode 2: start (or detect one already running), stop, restart headless <-> visible,
// and report when Chrome exits on its own (window closed, crash).
import { spawn } from "node:child_process";
import { browserWsUrl, Cdp } from "./cdp.mjs";
import { killTree } from "./lib.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const answers = async (port) => { try { return (await fetch(`http://127.0.0.1:${port}/json/version`)).ok; } catch { return false; } };

export function createChrome({ path, userDataDir, port, headless, extraArgs = [] }) {
  let proc = null, expectingExit = false;
  const unexpected = [];
  const h = {
    owned: true,
    headless: !!headless,
    running: false,

    async start() {
      if (await answers(port)) {
        h.owned = false; h.running = true;
        console.error(`[gateway] Reusing Chrome already listening on :${port}`);
        return;
      }
      h.owned = true;
      const args = [`--remote-debugging-port=${port}`, `--user-data-dir=${userDataDir}`, "--no-first-run",
        "--no-default-browser-check", ...(h.headless ? ["--headless=new"] : []), ...extraArgs];
      // Not detached: Chrome stays in the gateway's process group, so stopping the launcher also stops Chrome.
      const p = spawn(path, args, { stdio: "ignore" });
      proc = p;
      p.on("exit", () => {
        if (proc === p) { proc = null; h.running = false; }
        if (!expectingExit && proc === null) for (const cb of unexpected) { try { cb(); } catch (e) { console.error(e); } }
      });
      for (let i = 0; i < 120; i++) {
        if (await answers(port)) { h.running = true; return; }
        if (p.exitCode !== null) break;
        await sleep(250);
      }
      expectingExit = true; killTree(p, "SIGKILL"); expectingExit = false;
      throw new Error(`Chrome did not start on :${port} within 30 s`);
    },

    async stop() {
      if (!h.owned || !proc) { h.running = h.owned ? false : h.running; return; }
      const p = proc;
      expectingExit = true;
      try {
        const exited = new Promise((r) => p.exitCode !== null ? r() : p.once("exit", r));
        try {
          const cdp = await Cdp.connect(await browserWsUrl(port));
          cdp.send("Browser.close").catch(() => {});
          setTimeout(() => cdp.close(), 1000).unref();
        } catch { killTree(p, "SIGTERM"); }
        const done = await Promise.race([exited.then(() => true), sleep(5000).then(() => false)]);
        if (!done) { killTree(p, "SIGKILL"); await Promise.race([exited, sleep(2000)]); }
        // Wait for the debug port to be released so a restart can bind it again.
        for (let i = 0; i < 40 && await answers(port); i++) await sleep(100);
      } finally {
        if (proc === p) proc = null;
        h.running = false;
        expectingExit = false;
      }
    },

    async restart({ headless: next }) {
      if (!h.owned) throw new Error("Chrome is not owned by System MCP");
      await h.stop();
      h.headless = !!next;
      await h.start();
    },

    onUnexpectedExit(cb) { unexpected.push(cb); },
  };
  return h;
}
