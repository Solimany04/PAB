// A fake PAB Dashboard for the cloud-link tests: the device WebSocket and the device REST
// endpoints of docs/DASHBOARD.md, recording everything it receives.

import http from "node:http";
import { WebSocketServer } from "ws";

/**
 * @param {{token?: string, httpReject?: number}} [opts]
 *   token: the accepted device token. httpReject: answer the upgrade with this HTTP status instead.
 */
export async function fakeDashboard({ token = "pabd_test", httpReject = 0 } = {}) {
  const frames = [];
  const rest = [];
  const waiters = [];
  const connections = [];
  let nextGeneration = 100;
  let device = null;
  const state = { token, httpReject, uploadStatus: 201 };

  const notify = () => {
    for (const w of [...waiters]) {
      const hit = w.pick();
      if (hit !== undefined) { waiters.splice(waiters.indexOf(w), 1); clearTimeout(w.timer); w.resolve(hit); }
    }
  };
  /** Resolves with the first recorded item that `pick` returns something for. */
  const waitFor = (pick, what, ms = 5000) => {
    const hit = pick();
    if (hit !== undefined) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const w = { pick, resolve, timer: setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); reject(new Error(`timed out waiting for ${what}`)); }, ms) };
      waiters.push(w);
    });
  };

  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const body = Buffer.concat(chunks);
    const entry = { method: req.method, url: req.url, auth: req.headers.authorization, contentType: req.headers["content-type"] || "" };
    const reply = (status, obj) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(obj)); };
    if (req.headers.authorization !== `Device ${state.token}`) { rest.push(entry); notify(); return reply(401, { detail: "bad token" }); }
    if (req.method === "POST" && req.url === "/api/v1/device/generations/") {
      entry.json = JSON.parse(body.toString());
      entry.id = nextGeneration++;
      rest.push(entry);
      notify();
      return reply(201, { id: entry.id });
    }
    const m = req.url.match(/^\/api\/v1\/device\/generations\/(\d+)\/images\/$/);
    if (req.method === "POST" && m) {
      const form = await new Response(body, { headers: { "content-type": entry.contentType } }).formData();
      const file = form.get("file");
      entry.job = Number(m[1]);
      entry.method = form.get("method");
      entry.file = file && { name: file.name, type: file.type, size: file.size, bytes: Buffer.from(await file.arrayBuffer()) };
      rest.push(entry);
      notify();
      return reply(state.uploadStatus, { id: rest.length, url: "https://example.test/img" });
    }
    rest.push(entry);
    notify();
    reply(404, { detail: "not found" });
  });

  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    if (state.httpReject) {
      socket.end(`HTTP/1.1 ${state.httpReject} Rejected\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`);
      connections.push({ auth: req.headers.authorization, rejected: state.httpReject });
      return notify();
    }
    if (!req.url.startsWith("/ws/device/")) return socket.destroy();
    wss.handleUpgrade(req, socket, head, (ws) => {
      const conn = { ws, auth: req.headers.authorization };
      connections.push(conn);
      notify();
      if (req.headers.authorization !== `Device ${state.token}`) return ws.close(4401, "bad token");
      if (device && device.ws !== ws) device.ws.close(4409, "replaced");
      device = conn;
      ws.on("message", (raw) => {
        const msg = JSON.parse(raw.toString());
        frames.push(msg);
        if (msg.type === "hello") ws.send(JSON.stringify({ type: "welcome", device: 7, protocol: 1 }));
        notify();
      });
      ws.on("close", () => { if (device === conn) device = null; });
    });
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  return {
    url: `http://127.0.0.1:${port}`,
    state,
    frames,
    rest,
    connections,
    send: (frame) => device?.ws.send(JSON.stringify(frame)),
    /** closes the device connection from the server side */
    drop: (code = 1001) => device?.ws.close(code, "test"),
    frame: (type, match = () => true, ms) => waitFor(() => frames.find((f) => f.type === type && match(f)), `frame ${type}`, ms),
    request: (match, ms) => waitFor(() => rest.find(match), "REST request", ms),
    connection: (n, ms) => waitFor(() => (connections.length >= n ? connections[n - 1] : undefined), `connection ${n}`, ms),
    async close() {
      for (const c of wss.clients) c.terminate();
      await new Promise((r) => { server.close(() => r()); server.closeAllConnections(); });
    },
  };
}
