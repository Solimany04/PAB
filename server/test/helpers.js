import net from "node:net";
import { WebSocket } from "ws";

/** Finds a free TCP port on localhost. */
export function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const { port } = srv.address();
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 1x1 PNG */
export const TINY_PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

/**
 * Fake browser extension. `handlers[action](params, ctx)` returns the result or throws.
 * ctx.progress(stage) sends a progress message; ctx.signal aborts when the hub sends `cancel`.
 */
export async function fakeExtension(port, handlers = {}, { origin = "chrome-extension://testextension", protocol = 3 } = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}`, { origin });
  const received = [];
  const controllers = new Map();
  ws.on("message", async (raw) => {
    const msg = JSON.parse(raw.toString());
    received.push(msg);
    if (msg.type === "ping") return ws.send(JSON.stringify({ type: "pong" }));
    if (msg.type === "cancel") return controllers.get(msg.id)?.abort();
    if (msg.type !== "request") return;
    const progress = (stage) => ws.send(JSON.stringify({ type: "progress", id: msg.id, stage }));
    const ctrl = new AbortController();
    controllers.set(msg.id, ctrl);
    try {
      const handler = handlers[msg.action];
      if (!handler) throw new Error(`no handler for ${msg.action}`);
      const result = await handler(msg.params, { progress, signal: ctrl.signal });
      ws.send(JSON.stringify({ type: "response", id: msg.id, ok: true, result }));
    } catch (e) {
      ws.send(JSON.stringify({ type: "response", id: msg.id, ok: false, error: e.message, code: e.code }));
    } finally {
      controllers.delete(msg.id);
    }
  });
  await new Promise((resolve, reject) => { ws.once("open", resolve); ws.once("error", reject); });
  ws.send(JSON.stringify({ type: "hello", version: "test", protocol, browser: "TestBrowser", providers: ["gemini", "chatgpt", "copilot", "grok"] }));
  await sleep(50);
  return { ws, received, close: () => ws.close() };
}
