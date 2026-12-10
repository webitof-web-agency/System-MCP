// Minimal Chrome DevTools Protocol client on Node's built-in WebSocket (Node 22+).
// Flat sessions: page-level commands and events carry a sessionId on the same connection.

export async function browserWsUrl(port) {
  const res = await fetch(`http://127.0.0.1:${port}/json/version`);
  if (!res.ok) throw new Error(`Chrome on :${port} answered HTTP ${res.status}`);
  return (await res.json()).webSocketDebuggerUrl;
}

export class Cdp {
  #ws; #nextId = 1; #pending = new Map(); #handlers = new Map(); #closeHandlers = []; #closed = false;

  static async connect(wsUrl) {
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error(`CDP connect failed: ${wsUrl}`)), { once: true });
    });
    return new Cdp(ws);
  }

  constructor(ws) {
    this.#ws = ws;
    ws.addEventListener("message", (ev) => this.#onMessage(ev.data));
    ws.addEventListener("close", () => this.#onClose());
    ws.addEventListener("error", () => this.#onClose());
  }

  get closed() { return this.#closed; }

  send(method, params = {}, sessionId) {
    if (this.#closed) return Promise.reject(new Error("CDP connection closed"));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, method });
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  on(method, handler) {
    if (!this.#handlers.has(method)) this.#handlers.set(method, new Set());
    this.#handlers.get(method).add(handler);
    return () => this.#handlers.get(method)?.delete(handler);
  }

  onClose(handler) { this.#closed ? handler() : this.#closeHandlers.push(handler); }

  close() { try { this.#ws.close(); } catch {} this.#onClose(); }

  #onMessage(data) {
    let msg;
    try { msg = JSON.parse(typeof data === "string" ? data : Buffer.from(data).toString("utf8")); } catch { return; }
    if (msg.id !== undefined) {
      const p = this.#pending.get(msg.id);
      if (!p) return;
      this.#pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message}${msg.error.data ? ` (${msg.error.data})` : ""}`));
      else p.resolve(msg.result ?? {});
      return;
    }
    for (const h of this.#handlers.get(msg.method) ?? []) {
      try { h(msg.params ?? {}, msg.sessionId); } catch (e) { console.error(`[cdp] handler for ${msg.method} threw`, e); }
    }
  }

  #onClose() {
    if (this.#closed) return;
    this.#closed = true;
    for (const p of this.#pending.values()) p.reject(new Error("CDP connection closed"));
    this.#pending.clear();
    for (const h of this.#closeHandlers.splice(0)) { try { h(); } catch {} }
  }
}
