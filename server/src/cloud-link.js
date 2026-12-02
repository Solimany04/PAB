// Optional link from this PC to a PAB Dashboard (contract: docs/DASHBOARD.md, "Device link").
//
// Off by default. When `cloud.enabled` is on and a dashboard URL and device token are set, the
// hub instance (never a peer, so one PC is one connection) dials out to wss://<host>/ws/device/.
// The dashboard can then send jobs, which run through the same per-provider queue as MCP jobs;
// their images are uploaded over REST. Local jobs (from Claude on this PC) can be added to the
// dashboard history too. With the link off, nothing here runs and PAB behaves exactly as 2.2.0 did.

import { WebSocket } from "ws";
import { PROVIDERS, PROVIDER_IDS, providerById } from "./providers.js";
import { runGeneration, saveImages } from "./generation.js";
import { silentLogger } from "./logger.js";

/** Version of the device link protocol (docs/DASHBOARD.md). */
export const CLOUD_PROTOCOL_VERSION = 1;

/** Close codes the dashboard uses (docs/DASHBOARD.md). */
export const CLOSE = { BAD_TOKEN: 4401, REVOKED: 4403, REPLACED: 4409 };

const MAX_PROMPT = 8000;
const FINISHED_JOBS_KEPT = 50;
const UPLOAD_ATTEMPTS = 3;

const DEFAULTS = {
  backoffBaseMs: 1_000,
  backoffMaxMs: 60_000,
  /** the dashboard pings every 25 s; no traffic for this long means the link is dead */
  deadMs: 70_000,
  /** how often the link re-checks settings (they can change in the config file while running) */
  settingsPollMs: 15_000,
  /** provider status is pushed on changes; this is the periodic refresh (tabs can open or close) */
  statusRefreshMs: 30_000,
  statusDebounceMs: 300,
  restTimeoutMs: 60_000,
};

const isLocalHost = (host) => host === "localhost" || host === "127.0.0.1" || host === "[::1]";

/**
 * Turns the configured dashboard URL into its REST and WebSocket base URLs.
 * @returns {{api: string, ws: string, host: string} | {error: string}}
 */
export function dashboardUrls(raw) {
  let u;
  try {
    u = new URL(String(raw).trim());
  } catch {
    return { error: "The dashboard URL is not a valid URL." };
  }
  if (u.protocol !== "https:" && !(u.protocol === "http:" && isLocalHost(u.hostname))) {
    return { error: "The dashboard URL must start with https:// (http:// is allowed only for localhost)." };
  }
  const base = `${u.origin}${u.pathname.replace(/\/+$/, "")}`;
  const wsBase = base.replace(/^http/, "ws");
  return { api: `${base}/api/v1`, ws: `${wsBase}/ws/device/`, host: u.host };
}

/** Reconnect delay for the n-th failed attempt (0-based): 1 s, 2 s, 4 s ... capped, with +-20% jitter. */
export function backoffDelay(attempt, { baseMs = DEFAULTS.backoffBaseMs, maxMs = DEFAULTS.backoffMaxMs, random = Math.random } = {}) {
  const raw = Math.min(maxMs, baseMs * 2 ** Math.min(attempt, 30));
  return Math.min(maxMs, Math.round(raw * (0.8 + 0.4 * random())));
}

/**
 * Provider states for the dashboard, from the hub's status answer.
 * @param {any} status  the hub's `status` answer (bridge.js)
 * @param {Map<string, {code: string, message: string}>} lastErrors  last failure per provider, cleared on success
 * @returns {Array<{provider: string, state: string, detail: string}>}
 */
export function providerStates(status, lastErrors = new Map()) {
  return PROVIDERS.map(({ id, name }) => {
    if (!status?.extensionConnected) return { provider: id, state: "unknown", detail: "The browser extension is not connected." };
    if (status.browserError) return { provider: id, state: "unknown", detail: status.browserError };
    const running = (status.jobs?.active || []).find((j) => j.provider === id && j.state === "running");
    if (running) return { provider: id, state: "busy", detail: running.stage || "Generating" };
    const err = lastErrors.get(id);
    if (err?.code === "SIGNED_OUT") return { provider: id, state: "signed_out", detail: `Sign in to ${name} in the browser.` };
    if (err) return { provider: id, state: "error", detail: firstLine(err.message) };
    if (!status.browser?.tabs?.[id]) return { provider: id, state: "no_tab", detail: "The tab opens on the first job." };
    return { provider: id, state: "ready", detail: "" };
  });
}

const firstLine = (s) => String(s || "").split("\n")[0].slice(0, 300);
const parse = (raw) => { try { const m = JSON.parse(raw.toString()); return m && typeof m === "object" ? m : null; } catch { return null; } };
const isOpen = (ws) => ws?.readyState === WebSocket.OPEN;

class RestError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * The dashboard link. Create one per process; it only connects while this instance is the hub.
 */
export class CloudLink {
  /**
   * @param {{bridge: import("./bridge.js").Bridge, getConfig: () => any, log?: any, version: string,
   *   fetch?: typeof fetch, options?: Partial<typeof DEFAULTS>}} deps
   */
  constructor({ bridge, getConfig, log = silentLogger, version, fetch: fetchImpl = globalThis.fetch, options = {} }) {
    this.bridge = bridge;
    this.getConfig = getConfig;
    this.log = log;
    this.version = version;
    this.fetch = fetchImpl;
    this.opts = { ...DEFAULTS, ...options };

    this.ws = null;
    /** the URL and token the current connection (or stop) belongs to */
    this.target = null;
    this.phase = "off"; // off | connecting | connected | waiting | stopped
    this.detail = "";
    this.device = null;
    this.attempt = 0;
    this.lastSeen = 0;
    this.connError = null;
    this.started = false;

    /** dashboard job id -> {ctrl, final} for web jobs running on this PC */
    this.jobs = new Map();
    /** dashboard job id -> its final frame, so a re-sent job.submit after a reconnect gets the same answer */
    this.finished = new Map();
    /** final job frames waiting for the link to come back */
    this.outbox = [];
    this.lastErrors = new Map();
    this.lastStatusJson = "";

    this.timers = { reconnect: null, poll: null, watchdog: null, refresh: null, debounce: null };
    this.listeners = {
      role: () => this.sync(),
      extension: () => this.#statusSoon(),
      "job-state": () => this.#statusSoon(),
      generated: (e) => this.#onGenerated(e),
    };
  }

  /** Starts watching the settings and the bridge role. Does nothing on the network while the link is off. */
  start() {
    if (this.started) return;
    this.started = true;
    for (const [ev, fn] of Object.entries(this.listeners)) this.bridge.on(ev, fn);
    this.timers.poll = setInterval(() => this.sync(), this.opts.settingsPollMs);
    this.timers.poll.unref?.();
    this.sync();
  }

  /** Disconnects and stops; web jobs still running are cancelled. */
  stop() {
    if (!this.started) return;
    this.started = false;
    for (const [ev, fn] of Object.entries(this.listeners)) this.bridge.off(ev, fn);
    clearInterval(this.timers.poll);
    for (const { ctrl } of this.jobs.values()) ctrl.abort();
    this.#disconnect("off", "");
  }

  /** Summary for bridge_status. */
  state() {
    const s = this.#settings();
    return {
      cloud: {
        enabled: s.enabled,
        state: this.phase,
        detail: this.detail,
        host: s.urls?.host || null,
        device: this.device,
        webJobs: this.jobs.size,
      },
    };
  }

  // ---------------- settings ----------------

  #settings() {
    const c = this.getConfig().cloud || {};
    const urls = c.url ? dashboardUrls(c.url) : null;
    return { enabled: !!c.enabled, url: c.url || null, token: c.deviceToken || null, uploadLocalJobs: c.uploadLocalJobs !== false, urls };
  }

  /** Brings the connection in line with the settings and the bridge role. Safe to call any time. */
  sync() {
    if (!this.started) return;
    const s = this.#settings();
    if (!s.enabled) return this.#disconnect("off", "");
    if (!s.url || !s.token) return this.#disconnect("off", "Set the dashboard URL and device token to connect.");
    if (s.urls.error) return this.#disconnect("stopped", s.urls.error, `${s.url}|${s.token}`);
    if (this.bridge.role !== "hub") return this.#disconnect("off", "Another PAB instance on this PC holds the dashboard link.");
    const key = `${s.url}|${s.token}`;
    if (this.target === key) return; // connected, connecting, waiting to retry, or stopped until the token changes
    this.#disconnect("off", "");
    this.target = key;
    this.attempt = 0;
    this.#connect();
  }

  // ---------------- connection ----------------

  #connect() {
    clearTimeout(this.timers.reconnect);
    const s = this.#settings();
    if (!this.started || !s.urls || s.urls.error || !s.token) return;
    this.phase = "connecting";
    this.detail = `Connecting to ${s.urls.host}`;
    const ws = new WebSocket(s.urls.ws, {
      headers: { Authorization: `Device ${s.token}`, "User-Agent": `pab-mcp/${this.version}` },
      handshakeTimeout: 15_000,
      maxPayload: 1024 * 1024,
    });
    this.ws = ws;
    // an HTTP answer instead of an upgrade: treat 401/403 like the matching close codes
    ws.on("unexpected-response", (_req, res) => {
      const code = res.statusCode === 401 ? CLOSE.BAD_TOKEN : res.statusCode === 403 ? CLOSE.REVOKED : 1006;
      res.resume();
      ws.terminate();
      this.#onClose(ws, code, `HTTP ${res.statusCode}`);
    });
    ws.on("open", () => {
      if (this.ws !== ws) return;
      this.lastSeen = Date.now();
      this.#startWatchdog();
      this.#sendHello();
    });
    ws.on("message", (raw) => {
      if (this.ws !== ws) return;
      this.lastSeen = Date.now();
      const msg = parse(raw);
      if (msg) this.#onMessage(msg);
    });
    ws.on("error", (e) => {
      if (this.ws === ws) this.connError = `Can't reach ${s.urls.host}: ${e.message}`;
    });
    ws.on("close", (code, reason) => this.#onClose(ws, code, reason?.toString()));
  }

  #onClose(ws, code, reason) {
    if (this.ws !== ws) return;
    this.ws = null;
    this.device = null;
    this.#stopTimers();
    if (!this.started || this.phase === "off") return;
    if (code === CLOSE.BAD_TOKEN || code === CLOSE.REVOKED || code === CLOSE.REPLACED) {
      this.phase = "stopped";
      this.detail = {
        [CLOSE.BAD_TOKEN]: "The dashboard rejected the device token. Paste a new token in PAB's settings.",
        [CLOSE.REVOKED]: "This device was removed or revoked in the dashboard. Add it again and paste the new token.",
        // reconnecting would kick the other connection off in turn, so both would loop
        [CLOSE.REPLACED]: "Another PAB connected with the same device token and now holds the link. Give each PC its own device token.",
      }[code];
      this.log.warn(`dashboard link stopped: ${this.detail}`);
      return; // `target` stays set, so sync() waits for a different URL or token
    }
    const delay = backoffDelay(this.attempt++, { baseMs: this.opts.backoffBaseMs, maxMs: this.opts.backoffMaxMs });
    this.phase = "waiting";
    this.detail = `${this.connError || `Disconnected (${code}${reason ? ` ${reason}` : ""})`}; retrying in ${Math.round(delay / 1000)}s`;
    this.connError = null;
    this.log.info(`dashboard link closed (${code}); retrying in ${Math.round(delay / 1000)}s`);
    this.timers.reconnect = setTimeout(() => this.#connect(), delay);
    this.timers.reconnect.unref?.();
  }

  #disconnect(phase, detail, target = null) {
    clearTimeout(this.timers.reconnect);
    this.#stopTimers();
    const ws = this.ws;
    this.ws = null;
    this.device = null;
    if (ws?.readyState === WebSocket.CONNECTING) ws.terminate();
    else if (ws) ws.close(1000, "link turned off");
    this.target = target;
    this.phase = phase;
    this.detail = detail;
  }

  #stopTimers() {
    clearInterval(this.timers.watchdog);
    clearInterval(this.timers.refresh);
    clearTimeout(this.timers.debounce);
  }

  #startWatchdog() {
    clearInterval(this.timers.watchdog);
    this.timers.watchdog = setInterval(() => {
      if (this.ws && Date.now() - this.lastSeen > this.opts.deadMs) {
        this.log.warn("dashboard link went quiet; reconnecting");
        this.connError = "No answer from the dashboard";
        this.ws.terminate();
      }
    }, Math.max(250, Math.min(10_000, this.opts.deadMs / 4)));
    this.timers.watchdog.unref?.();
  }

  #send(frame) {
    if (!isOpen(this.ws)) return false;
    this.ws.send(JSON.stringify(frame));
    return true;
  }

  /** Final job frames must arrive; they wait in the outbox while the link is down. */
  #sendFinal(frame) {
    if (this.phase === "connected" && this.#send(frame)) return;
    this.outbox.push(frame);
    if (this.outbox.length > FINISHED_JOBS_KEPT) this.outbox.shift();
  }

  async #sendHello() {
    const providers = await this.#providerStates();
    this.lastStatusJson = JSON.stringify(providers);
    this.#send({ type: "hello", version: this.version, protocol: CLOUD_PROTOCOL_VERSION, providers });
  }

  // ---------------- frames from the dashboard ----------------

  #onMessage(msg) {
    switch (msg.type) {
      case "welcome":
        this.phase = "connected";
        this.device = msg.device ?? null;
        this.detail = `Connected to ${this.#settings().urls?.host}`;
        this.attempt = 0;
        this.log.info(`dashboard link up (device ${this.device})`);
        if (msg.protocol != null && msg.protocol !== CLOUD_PROTOCOL_VERSION) {
          this.log.warn(`dashboard speaks device protocol v${msg.protocol}, PAB v${CLOUD_PROTOCOL_VERSION}`);
        }
        for (const frame of this.outbox.splice(0)) this.#send(frame);
        clearInterval(this.timers.refresh);
        this.timers.refresh = setInterval(() => this.#pushStatus(), this.opts.statusRefreshMs);
        this.timers.refresh.unref?.();
        this.#pushStatus();
        return;
      case "ping":
        return void this.#send({ type: "pong" });
      case "job.submit":
        return this.#onSubmit(msg);
      case "job.cancel":
        return void this.jobs.get(msg.job)?.ctrl.abort();
      case "error":
        return this.log.warn(`dashboard error${msg.code ? ` [${msg.code}]` : ""}: ${msg.message || ""}`);
      default:
        this.log.debug(`ignoring dashboard frame ${msg.type}`);
    }
  }

  #onSubmit(msg) {
    const job = msg.job;
    if (!Number.isInteger(job) || job <= 0) return void this.log.warn("dashboard sent job.submit without a job id");
    if (this.jobs.has(job)) return void this.#send({ type: "job.accepted", job });
    if (this.finished.has(job)) return void this.#send(this.finished.get(job));

    const provider = providerById(msg.provider);
    const fail = (code, message) => this.#finish(job, { type: "job.failed", job, code, message });
    if (!provider) return fail("BAD_PROVIDER", `Unknown provider "${msg.provider}". This PAB knows: ${PROVIDER_IDS.join(", ")}.`);
    if (typeof msg.prompt !== "string" || !msg.prompt.trim() || msg.prompt.length > MAX_PROMPT) {
      return fail("BAD_REQUEST", `The prompt must be 1 to ${MAX_PROMPT} characters.`);
    }
    const aspectRatio = typeof msg.aspect_ratio === "string" ? msg.aspect_ratio.slice(0, 20) : "";

    const ctrl = new AbortController();
    this.jobs.set(job, { ctrl });
    this.#send({ type: "job.accepted", job });
    this.log.info(`dashboard job ${job}: ${provider.id}`);
    this.#runJob(job, provider, msg.prompt, aspectRatio, ctrl.signal)
      .then((frame) => this.#finish(job, frame))
      .finally(() => this.jobs.delete(job));
  }

  async #runJob(job, provider, prompt, aspectRatio, signal) {
    const config = this.getConfig();
    let result;
    try {
      result = await runGeneration({ bridge: this.bridge, config, log: this.log }, {
        provider, prompt, aspectRatio, newChat: true, source: "web",
      }, { signal, onProgress: (stage) => this.#send({ type: "job.progress", job, stage }) });
    } catch (e) {
      return { type: "job.failed", job, code: e.code || "EXT_ERROR", message: e.message };
    }
    if (!result?.images?.length) {
      return { type: "job.failed", job, code: "NO_IMAGE", message: `${provider.name} returned no image.${result?.text ? ` It replied: ${firstLine(result.text)}` : ""}` };
    }
    // keep a local copy too, like a job started from Claude (the output folder is the user's archive)
    let saved;
    try {
      saved = await saveImages(result.images, { dir: config.outputDir, name: prompt });
    } catch (e) {
      this.log.warn(`dashboard job ${job}: could not save locally: ${e.message}`);
      saved = result.images.map((img) => ({ buf: Buffer.from(img.base64, "base64"), mimeType: img.mimeType || "image/png", method: img.method || "unknown", file: null }));
    }
    try {
      await this.#uploadImages(job, saved);
    } catch (e) {
      return { type: "job.failed", job, code: "UPLOAD_FAILED", message: `The images were made and saved on this PC, but uploading them failed: ${e.message}` };
    }
    return { type: "job.done", job, reply_text: result.text || "" };
  }

  #finish(job, frame) {
    this.finished.set(job, frame);
    if (this.finished.size > FINISHED_JOBS_KEPT) this.finished.delete(this.finished.keys().next().value);
    if (frame.type === "job.failed") this.log.warn(`dashboard job ${job} failed: ${frame.code} ${frame.message}`);
    this.#sendFinal(frame);
  }

  // ---------------- REST ----------------

  async #rest(method, path, body) {
    const s = this.#settings();
    if (!s.urls || s.urls.error || !s.token) throw new RestError(0, "the dashboard link is not configured");
    const headers = { Authorization: `Device ${s.token}`, Accept: "application/json" };
    let payload = body;
    if (body && !(body instanceof FormData)) {
      headers["Content-Type"] = "application/json";
      payload = JSON.stringify(body);
    }
    const res = await this.fetch(`${s.urls.api}${path}`, { method, headers, body: payload, signal: AbortSignal.timeout(this.opts.restTimeoutMs) });
    const text = await res.text();
    if (!res.ok) throw new RestError(res.status, `HTTP ${res.status} from ${path}${text ? `: ${text.slice(0, 200)}` : ""}`);
    try { return text ? JSON.parse(text) : {}; } catch { return {}; }
  }

  /** Uploads images one by one (multipart, never base64 in frames), retrying network and 5xx errors. */
  async #uploadImages(job, saved) {
    for (const [i, img] of saved.entries()) {
      const ext = (img.mimeType.split("/")[1] || "png").replace("jpeg", "jpg");
      for (let attempt = 1; ; attempt++) {
        const form = new FormData();
        form.append("file", new Blob([img.buf], { type: img.mimeType }), `pab-${job}-${i + 1}.${ext}`);
        form.append("method", img.method);
        try {
          await this.#rest("POST", `/device/generations/${job}/images/`, form);
          break;
        } catch (e) {
          const retryable = !(e instanceof RestError) || e.status === 0 || e.status >= 500 || e.status === 429;
          if (!retryable || attempt >= UPLOAD_ATTEMPTS) throw e;
          await new Promise((r) => setTimeout(r, this.opts.backoffBaseMs * attempt));
        }
      }
    }
  }

  /** A job ran on the hub: remember provider failures, and add local jobs to the dashboard history. */
  #onGenerated({ job, meta = {}, text, result, error }) {
    const provider = job?.provider;
    if (providerById(provider)) {
      if (error && error.code !== "CANCELLED") this.lastErrors.set(provider, { code: error.code, message: error.message });
      else if (!error) this.lastErrors.delete(provider);
    }
    this.#statusSoon();
    if (meta.source === "web") return;
    const s = this.#settings();
    if (!this.started || !s.enabled || !s.token || !s.urls || s.urls.error || !s.uploadLocalJobs) return;
    if (this.phase === "stopped" || this.bridge.role !== "hub") return;
    this.#reportLocal(provider, meta, text, result, error).catch((e) => this.log.warn(`could not add a local job to the dashboard: ${e.message}`));
  }

  async #reportLocal(provider, meta, text, result, error) {
    const images = result?.images || [];
    const status = error ? (error.code === "CANCELLED" ? "cancelled" : "failed") : images.length ? "succeeded" : "failed";
    const body = {
      provider,
      prompt: meta.prompt || text || "",
      aspect_ratio: meta.aspectRatio || "",
      status,
      reply_text: result?.text || "",
    };
    if (error) Object.assign(body, { error_code: error.code || "EXT_ERROR", error_message: error.message || "" });
    else if (!images.length) Object.assign(body, { error_code: "NO_IMAGE", error_message: "The site returned no image." });
    const { id } = await this.#rest("POST", "/device/generations/", body);
    if (!Number.isInteger(id) || !images.length) return;
    await this.#uploadImages(id, images.map((img) => ({
      buf: Buffer.from(img.base64, "base64"), mimeType: img.mimeType || "image/png", method: img.method || "unknown",
    })));
    this.log.info(`added local ${provider} job to the dashboard (generation ${id})`);
  }

  // ---------------- provider status ----------------

  async #providerStates() {
    let status = null;
    try {
      status = await this.bridge.call("status", {}, { timeout: 10_000 });
    } catch { /* reported as unknown */ }
    return providerStates(status, this.lastErrors);
  }

  #statusSoon() {
    if (this.phase !== "connected") return;
    clearTimeout(this.timers.debounce);
    this.timers.debounce = setTimeout(() => this.#pushStatus(), this.opts.statusDebounceMs);
    this.timers.debounce.unref?.();
  }

  /** Sends a `status` frame when a provider's state changed since the last one. */
  async #pushStatus() {
    if (this.phase !== "connected") return;
    const providers = await this.#providerStates();
    const json = JSON.stringify(providers);
    if (json === this.lastStatusJson) return;
    if (this.#send({ type: "status", providers })) this.lastStatusJson = json;
  }
}
