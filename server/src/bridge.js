import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { PROTOCOL_VERSION } from "./config.js";
import { silentLogger } from "./logger.js";

const PEER_HEADER = "x-pab-peer";
const HEARTBEAT_MS = 20_000;
const STALE_MS = 65_000;

export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const parse = (raw) => { try { return JSON.parse(raw.toString()); } catch { return null; } };
const isOpen = (ws) => ws?.readyState === WebSocket.OPEN;

/**
 * Local WebSocket link between MCP server instances and the browser extension.
 *
 * MCP clients may start this server more than once. The first instance to bind the port
 * becomes the "hub" (the extension connects to it); later instances become "peers" that
 * relay their requests through the hub. If the hub exits, a peer takes the port over.
 */
export class Bridge extends EventEmitter {
  /**
   * @param {{port: number, host?: string, extensionId?: string|null, log?: ReturnType<import("./logger.js").createLogger>,
   *   web?: {handler: (req: http.IncomingMessage, res: http.ServerResponse) => void, url: () => string}}} opts
   *   web: optional HTTP pages served on the same port while this instance is the hub (the settings page);
   *   `url()` is sent to the extension in a `welcome` frame so its popup can open them.
   */
  constructor({ port, host = "127.0.0.1", extensionId = null, log = silentLogger, web = null }) {
    super();
    this.web = web;
    this.http = null;
    this.port = port;
    this.host = host;
    this.extensionId = extensionId;
    this.log = log;
    this.role = "starting";
    this.ext = null;
    this.extInfo = null;
    this.extLastSeen = 0;
    this.hubLink = null;
    this.wss = null;
    this.peers = new Set();
    this.pending = new Map();
    /** One FIFO queue per provider: each provider has a single browser tab, but different providers can run in parallel. */
    this.queues = new Map();
    this.queued = 0;
    this.closed = false;
    this.heartbeat = null;
    this.warnedPortBusy = false;
  }

  /** Resolves once this instance is either the hub or a connected peer. */
  start() {
    return new Promise((resolve) => {
      let done = false;
      this._ready = () => { if (!done) { done = true; resolve(this.role); } };
      this.#startHub();
    });
  }

  /**
   * Sends an action to the extension (directly as hub, or through the hub as a peer).
   * @param {string} action
   * @param {object} params
   * @param {{timeout?: number, onProgress?: (stage: string) => void}} opts
   */
  call(action, params = {}, { timeout = 300_000, onProgress } = {}) {
    if (this.closed) return Promise.reject(new BridgeError("CLOSED", "PAB is shutting down."));
    if (this.role === "hub") return this.#dispatch(action, params, { timeout, onProgress });
    if (this.role === "peer" && isOpen(this.hubLink)) {
      // allow the hub to report its own timeout first
      return this.#request(this.hubLink, { action, params, timeout }, timeout + 15_000, onProgress);
    }
    return Promise.reject(new BridgeError("NOT_READY", "PAB is (re)starting. Try again in a few seconds."));
  }

  async close() {
    this.closed = true;
    clearInterval(this.heartbeat);
    this.#rejectAll(new BridgeError("CLOSED", "PAB shut down."));
    this.hubLink?.close();
    for (const p of this.peers) p.close();
    this.ext?.close();
    if (this.wss) await new Promise((r) => this.wss.close(() => r()));
    if (this.http) {
      const server = this.http;
      await new Promise((r) => { server.close(() => r()); server.closeAllConnections(); });
    }
  }

  // ---------------- roles ----------------

  #isAllowedOrigin(origin) {
    if (typeof origin !== "string" || !origin.startsWith("chrome-extension://")) return false;
    return !this.extensionId || origin === `chrome-extension://${this.extensionId}`;
  }

  #startHub() {
    if (this.closed) return;
    // One HTTP server carries both the WebSocket link and the optional web pages (settings).
    const server = http.createServer((req, res) => {
      if (this.web) return this.web.handler(req, res);
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("not found");
    });
    const wss = new WebSocketServer({
      server,
      maxPayload: 100 * 1024 * 1024,
      // Browsers always send an Origin header, so web pages can't pose as the extension or as a peer.
      verifyClient: ({ origin, req }) => this.#isAllowedOrigin(origin) || (!origin && req.headers[PEER_HEADER] === "1"),
    });
    wss.on("error", () => {}); // server errors are handled below
    server.on("listening", () => {
      this.wss = wss;
      this.http = server;
      this.role = "hub";
      this.warnedPortBusy = false;
      this.log.info(`hub listening on ws://${this.host}:${this.port}`);
      this.#startHeartbeat();
      this.emit("role", "hub");
      this._ready?.();
    });
    server.on("error", (e) => {
      if (e.code === "EADDRINUSE") {
        wss.close();
        server.close();
        this.#connectToHub();
      } else {
        this.log.error("WebSocket server error:", e.message);
        this._ready?.();
      }
    });
    wss.on("connection", (ws, req) => (req.headers[PEER_HEADER] === "1" ? this.#acceptPeer(ws) : this.#acceptExtension(ws)));
    server.listen(this.port, this.host);
  }

  #connectToHub() {
    if (this.closed) return;
    this.role = "peer";
    const ws = new WebSocket(`ws://${this.host}:${this.port}`, { headers: { [PEER_HEADER]: "1" }, maxPayload: 100 * 1024 * 1024 });
    ws.on("open", () => {
      this.hubLink = ws;
      this.log.info("another instance owns the port; running as peer");
      this.emit("role", "peer");
      this._ready?.();
    });
    ws.on("message", (raw) => {
      const msg = parse(raw);
      if (msg?.type === "response") this.#settle(msg);
      else if (msg?.type === "progress") this.pending.get(msg.id)?.onProgress?.(msg.stage);
    });
    ws.on("error", (e) => {
      if (!this.warnedPortBusy) {
        this.warnedPortBusy = true;
        this.log.warn(`port ${this.port} is busy but not answering as PAB (${e.message}); retrying`);
      }
    });
    ws.on("close", () => {
      if (this.hubLink === ws) {
        this.hubLink = null;
        this.#rejectAll(new BridgeError("HUB_LOST", "Lost the connection to the main PAB instance."));
        this.log.info("hub went away; trying to take over");
      }
      this._ready?.();
      if (!this.closed) setTimeout(() => this.#startHub(), 800 + Math.random() * 800);
    });
  }

  #acceptExtension(ws) {
    if (this.ext && this.ext !== ws) this.ext.close(4000, "replaced by a newer connection");
    this.ext = ws;
    this.extInfo = null;
    this.extLastSeen = Date.now();
    ws.on("message", (raw) => {
      const msg = parse(raw);
      if (!msg) return;
      this.extLastSeen = Date.now();
      if (msg.type === "hello") {
        this.extInfo = { version: msg.version, protocol: msg.protocol ?? 1, browser: msg.browser || "unknown", providers: Array.isArray(msg.providers) ? msg.providers : [] };
        this.log.info(`extension connected (v${this.extInfo.version}, ${this.extInfo.browser})`);
        if (this.extInfo.protocol !== PROTOCOL_VERSION) {
          this.log.warn(`extension speaks protocol v${this.extInfo.protocol}, server expects v${PROTOCOL_VERSION}; reload the extension`);
        }
        this.emit("extension", this.extInfo);
        // tell the extension where the settings page is (only the extension gets this link and its token)
        if (this.web) ws.send(JSON.stringify({ type: "welcome", settingsUrl: this.web.url() }));
      } else if (msg.type === "response") {
        this.#settle(msg);
      } else if (msg.type === "progress") {
        this.pending.get(msg.id)?.onProgress?.(msg.stage);
      }
    });
    ws.on("close", () => {
      if (this.ext !== ws) return;
      this.ext = null;
      this.extInfo = null;
      this.#rejectAll(new BridgeError("EXT_DISCONNECTED", "The browser extension disconnected during the request."));
      this.log.info("extension disconnected");
    });
  }

  #acceptPeer(ws) {
    this.peers.add(ws);
    this.log.debug("peer instance connected");
    ws.on("message", (raw) => {
      const msg = parse(raw);
      if (msg?.type !== "request") return;
      const send = (o) => isOpen(ws) && ws.send(JSON.stringify({ id: msg.id, ...o }));
      this.#dispatch(msg.action, msg.params, {
        timeout: msg.timeout,
        onProgress: (stage) => send({ type: "progress", stage }),
      }).then(
        (result) => send({ type: "response", ok: true, result }),
        (e) => send({ type: "response", ok: false, error: e.message, code: e.code })
      );
    });
    ws.on("close", () => this.peers.delete(ws));
  }

  // ---------------- hub-side dispatch ----------------

  #dispatch(action, params, { timeout = 300_000, onProgress } = {}) {
    if (action === "status") return this.#status();
    const run = () => this.#toExtension(action, params, timeout, onProgress);
    if (action !== "generate") return run();
    // one tab per provider: jobs for the same provider run one at a time
    const key = params?.provider || "default";
    const q = this.queues.get(key) || { tail: Promise.resolve(), size: 0 };
    if (q.size > 0) onProgress?.(`Queued behind ${q.size} job(s)`);
    q.size++;
    this.queued++;
    const job = q.tail.then(run, run).finally(() => {
      q.size--;
      this.queued--;
      if (q.size === 0 && this.queues.get(key) === q) this.queues.delete(key);
    });
    q.tail = job.catch(() => {});
    this.queues.set(key, q);
    return job;
  }

  async #status() {
    const base = {
      role: "hub",
      extensionConnected: isOpen(this.ext),
      extension: this.extInfo,
      protocol: PROTOCOL_VERSION,
      peers: this.peers.size,
      jobsInQueue: this.queued,
    };
    if (!base.extensionConnected) return base;
    try {
      return { ...base, browser: await this.#toExtension("status", {}, 10_000) };
    } catch (e) {
      return { ...base, browserError: e.message };
    }
  }

  #toExtension(action, params, timeout, onProgress) {
    if (!isOpen(this.ext)) {
      return Promise.reject(new BridgeError(
        "EXT_NOT_CONNECTED",
        "The PAB browser extension is not connected. Open Chrome or Edge and check that the extension is enabled."
      ));
    }
    return this.#request(this.ext, { action, params }, timeout, onProgress);
  }

  #request(ws, body, timeout, onProgress) {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError("TIMEOUT", `Timed out after ${Math.round(timeout / 1000)}s waiting for the browser.`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer, onProgress });
      ws.send(JSON.stringify({ type: "request", id, ...body, timeout: body.timeout ?? timeout }));
    });
  }

  #settle(msg) {
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new BridgeError(msg.code || "EXT_ERROR", msg.error || "Unknown extension error"));
  }

  #rejectAll(err) {
    for (const [id, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  #startHeartbeat() {
    clearInterval(this.heartbeat);
    this.heartbeat = setInterval(() => {
      if (!this.ext) return;
      if (Date.now() - this.extLastSeen > STALE_MS) {
        this.log.warn("extension stopped answering; dropping the connection");
        this.ext.terminate();
        return;
      }
      // also keeps the MV3 service worker alive
      if (isOpen(this.ext)) this.ext.send(JSON.stringify({ type: "ping" }));
    }, HEARTBEAT_MS);
    this.heartbeat.unref?.();
  }
}
