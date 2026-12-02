import { EventEmitter } from "node:events";
import crypto from "node:crypto";
import http from "node:http";
import { WebSocketServer, WebSocket } from "ws";
import { PROTOCOL_VERSION } from "./config.js";
import { silentLogger } from "./logger.js";

const PEER_HEADER = "x-pab-peer";
const HEARTBEAT_MS = 20_000;
const STALE_MS = 65_000;
/** How long a cancelled request waits for the extension to confirm it stopped. */
const CANCEL_GRACE_MS = 10_000;
const RECENT_JOBS = 8;

export class BridgeError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

const cancelledError = () => new BridgeError("CANCELLED", "Cancelled.");
const parse = (raw) => { try { return JSON.parse(raw.toString()); } catch { return null; } };
const isOpen = (ws) => ws?.readyState === WebSocket.OPEN;

/**
 * Local WebSocket link between MCP server instances and the browser extension.
 *
 * MCP clients may start this server more than once. The first instance to bind the port
 * becomes the "hub" (the extension connects to it); later instances become "peers" that
 * relay their requests through the hub. If the hub exits, a peer takes the port over.
 *
 * Events (hub only): "role" (hub|peer), "extension" (hello info, or null on disconnect),
 * "job-state" (a generate job was queued, started or ended), "generated" ({job, meta, result, error}).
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
    /** generate jobs seen by this hub: queued and running ones, then the most recent finished ones */
    this.jobs = new Map();
    this.recentJobs = [];
    this.jobSeq = 0;
    this.closed = false;
    this.heartbeat = null;
    this.warnedPortBusy = false;
    /** optional hook that adds fields to the hub's status answer (the dashboard link state) */
    this.statusExtras = null;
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
   * @param {{timeout?: number, onProgress?: (stage: string) => void, signal?: AbortSignal}} opts
   *   signal: aborting it cancels the request: a queued job is dropped, a running one is stopped in the browser.
   */
  call(action, params = {}, { timeout = 300_000, onProgress, signal } = {}) {
    if (this.closed) return Promise.reject(new BridgeError("CLOSED", "PAB is shutting down."));
    if (signal?.aborted) return Promise.reject(cancelledError());
    if (this.role === "hub") return this.#dispatch(action, params, { timeout, onProgress, signal });
    if (this.role === "peer" && isOpen(this.hubLink)) {
      // allow the hub to report its own timeout first
      return this.#request(this.hubLink, { action, params, timeout }, timeout + 15_000, onProgress, signal);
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
      this.emit("extension", null);
      this.#rejectAll(new BridgeError("EXT_DISCONNECTED", "The browser extension disconnected during the request."));
      this.log.info("extension disconnected");
    });
  }

  #acceptPeer(ws) {
    this.peers.add(ws);
    this.log.debug("peer instance connected");
    /** peer request id -> AbortController, so the peer can cancel what it asked for */
    const inflight = new Map();
    ws.on("message", (raw) => {
      const msg = parse(raw);
      if (msg?.type === "cancel") return inflight.get(msg.id)?.abort();
      if (msg?.type !== "request") return;
      const send = (o) => isOpen(ws) && ws.send(JSON.stringify({ id: msg.id, ...o }));
      const ctrl = new AbortController();
      inflight.set(msg.id, ctrl);
      this.#dispatch(msg.action, msg.params, {
        timeout: msg.timeout,
        onProgress: (stage) => send({ type: "progress", stage }),
        signal: ctrl.signal,
      }).then(
        (result) => send({ type: "response", ok: true, result }),
        (e) => send({ type: "response", ok: false, error: e.message, code: e.code })
      ).finally(() => inflight.delete(msg.id));
    });
    ws.on("close", () => {
      this.peers.delete(ws);
      // a peer that goes away (its Claude window closed) no longer wants its jobs
      for (const ctrl of inflight.values()) ctrl.abort();
    });
  }

  // ---------------- hub-side dispatch ----------------

  #dispatch(action, params, { timeout = 300_000, onProgress, signal } = {}) {
    if (action === "status") return this.#status();
    if (action !== "generate") return this.#toExtension(action, params, timeout, onProgress, signal);

    // one tab per provider: jobs for the same provider run one at a time
    const key = params?.provider || "default";
    // `meta` (original prompt, source) is for the hub's own listeners, not for the extension
    const { meta = {}, ...forExtension } = params || {};
    const job = this.#newJob(key);
    this.emit("job-state", job);
    const progress = (stage) => { job.stage = stage; onProgress?.(stage); };
    const q = this.queues.get(key) || { tail: Promise.resolve(), size: 0 };
    if (q.size > 0) progress(`Queued behind ${q.size} job(s)`);
    q.size++;
    this.queued++;

    let dropQueued = null;
    const cancelledWhileQueued = new Promise((_, reject) => {
      dropQueued = () => reject(cancelledError());
    });
    const onAbort = () => { if (job.state === "queued") dropQueued(); };
    signal?.addEventListener("abort", onAbort, { once: true });

    const run = () => {
      if (signal?.aborted) throw cancelledError();
      job.state = "running";
      job.startedAt = Date.now();
      this.emit("job-state", job);
      return this.#toExtension(action, forExtension, timeout, progress, signal);
    };
    const ran = q.tail.then(run, run);
    q.tail = ran.catch(() => {}).finally(() => {
      q.size--;
      this.queued--;
      if (q.size === 0 && this.queues.get(key) === q) this.queues.delete(key);
    });
    this.queues.set(key, q);

    return Promise.race([ran, cancelledWhileQueued]).then(
      (result) => { this.#endJob(job, "done"); this.emit("generated", { job, meta, result, error: null }); return result; },
      (e) => {
        this.#endJob(job, e?.code === "CANCELLED" ? "cancelled" : "failed", e?.message);
        this.emit("generated", { job, meta, result: null, error: e });
        throw e;
      }
    ).finally(() => signal?.removeEventListener("abort", onAbort));
  }

  #newJob(provider) {
    const job = { id: ++this.jobSeq, provider, state: "queued", stage: "Queued", queuedAt: Date.now(), startedAt: null, endedAt: null, error: null };
    this.jobs.set(job.id, job);
    return job;
  }

  #endJob(job, state, error = null) {
    if (job.endedAt) return;
    Object.assign(job, { state, endedAt: Date.now(), error });
    this.jobs.delete(job.id);
    this.recentJobs.unshift(job);
    this.recentJobs.length = Math.min(this.recentJobs.length, RECENT_JOBS);
    this.emit("job-state", job);
  }

  /** Snapshot of the job list for bridge_status (copies, oldest active job first). */
  jobSnapshot() {
    const copy = (j) => ({ ...j });
    return { active: [...this.jobs.values()].map(copy), recent: this.recentJobs.map(copy) };
  }

  async #status() {
    const base = {
      role: "hub",
      extensionConnected: isOpen(this.ext),
      extension: this.extInfo,
      protocol: PROTOCOL_VERSION,
      peers: this.peers.size,
      jobsInQueue: this.queued,
      jobs: this.jobSnapshot(),
      ...(this.statusExtras ? this.statusExtras() : {}),
    };
    if (!base.extensionConnected) return base;
    try {
      return { ...base, browser: await this.#toExtension("status", {}, 10_000) };
    } catch (e) {
      return { ...base, browserError: e.message };
    }
  }

  #toExtension(action, params, timeout, onProgress, signal) {
    if (!isOpen(this.ext)) {
      return Promise.reject(new BridgeError(
        "EXT_NOT_CONNECTED",
        "The PAB browser extension is not connected. Open Chrome or Edge and check that the extension is enabled."
      ));
    }
    return this.#request(this.ext, { action, params }, timeout, onProgress, signal);
  }

  /**
   * Sends a request frame and waits for its response. When `signal` aborts, a `cancel` frame
   * tells the other side to stop; its answer (normally a CANCELLED error) settles the request,
   * or CANCELLED is reported after a short grace period if it doesn't answer.
   */
  #request(ws, body, timeout, onProgress, signal) {
    const id = crypto.randomUUID();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new BridgeError("TIMEOUT", `Timed out after ${Math.round(timeout / 1000)}s waiting for the browser.`));
      }, timeout);
      const onAbort = () => {
        const p = this.pending.get(id);
        if (!p) return;
        if (isOpen(ws)) ws.send(JSON.stringify({ type: "cancel", id }));
        clearTimeout(p.timer);
        p.timer = setTimeout(() => this.#settle({ id, ok: false, code: "CANCELLED", error: "Cancelled." }), CANCEL_GRACE_MS);
      };
      const cleanup = () => signal?.removeEventListener("abort", onAbort);
      this.pending.set(id, {
        resolve: (v) => { cleanup(); resolve(v); },
        reject: (e) => { cleanup(); reject(e); },
        timer,
        onProgress,
      });
      ws.send(JSON.stringify({ type: "request", id, ...body, timeout: body.timeout ?? timeout }));
      signal?.addEventListener("abort", onAbort, { once: true });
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
