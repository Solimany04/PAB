// Optional local settings page. Started on demand with `npm run settings`; the MCP server never
// needs it. Serves a small UI from settings-ui/ and a JSON API that reads and writes the config file.
//
// Security: binds to 127.0.0.1 only; every API call must carry a random per-launch token (sent in
// a custom header, so other websites can't make the browser send it); the Host header must name
// this loopback address (blocks DNS rebinding); responses carry a strict CSP.

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { applyUpdate, readConfigFile, resolveSettings, schema, writeConfigFile } from "./settings.js";
import { PROTOCOL_VERSION, SERVER_VERSION } from "./config.js";

const UI_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "settings-ui");
const STATIC = { "/": ["index.html", "text/html"], "/app.js": ["app.js", "text/javascript"], "/style.css": ["style.css", "text/css"] };
const MAX_BODY = 64 * 1024;

const SECURITY_HEADERS = {
  "Content-Security-Policy": "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

/**
 * Asks the running bridge hub for its status, as a peer would. Resolves null if no hub answers.
 * @param {number} port
 */
export function probeBridge(port, timeout = 2500) {
  return new Promise((resolve) => {
    let ws;
    const done = (v) => { clearTimeout(timer); try { ws?.terminate(); } catch {} resolve(v); };
    const timer = setTimeout(() => done(null), timeout);
    try {
      ws = new WebSocket(`ws://127.0.0.1:${port}`, { headers: { "x-pab-peer": "1" } });
    } catch { return done(null); }
    ws.on("open", () => ws.send(JSON.stringify({ type: "request", id: "settings-probe", action: "status", params: {}, timeout })));
    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString());
        if (msg.type === "response" && msg.id === "settings-probe") done(msg.ok ? msg.result : null);
      } catch {}
    });
    ws.on("error", () => done(null));
  });
}

export const newToken = () => crypto.randomBytes(24).toString("base64url");

/**
 * The settings page and its API as a plain request handler, so it can be mounted on the bridge
 * hub's own port (how the extension's Settings button reaches it) or on a standalone server.
 * @param {{file: string, env?: NodeJS.ProcessEnv, token: string, port: () => number,
 *   bridgeStatus?: () => Promise<{port: number, running: boolean, status: object|null}>, log?: any}} opts
 */
export function createSettingsHandler({ file, env = process.env, token, port, bridgeStatus, log }) {
  const state = () => {
    const read = readConfigFile(file);
    const resolved = resolveSettings({ env, fileData: read.data });
    return {
      version: SERVER_VERSION,
      protocol: PROTOCOL_VERSION,
      file,
      fileExists: read.exists,
      fileError: read.error || null,
      fileData: read.data,
      schema: schema(),
      values: resolved.values,
      sources: resolved.sources,
      warnings: resolved.warnings,
    };
  };

  const send = (res, status, body, type = "application/json") => {
    const data = type === "application/json" ? JSON.stringify(body) : body;
    res.writeHead(status, { ...SECURITY_HEADERS, "Content-Type": `${type}; charset=utf-8` });
    res.end(data);
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(Object.assign(new Error("body too large"), { status: 413 })); req.destroy(); return; }
      chunks.push(c);
    });
    req.on("end", () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}")); }
      catch { reject(Object.assign(new Error("invalid JSON"), { status: 400 })); }
    });
    req.on("error", reject);
  });

  const tokenOk = (req) => {
    const given = Buffer.from(String(req.headers["x-pab-token"] || ""));
    const want = Buffer.from(token);
    return given.length === want.length && crypto.timingSafeEqual(given, want);
  };

  const hostOk = (req) => {
    const h = String(req.headers.host || "").toLowerCase();
    return h === `127.0.0.1:${port()}` || h === `localhost:${port()}`;
  };

  const defaultBridgeStatus = async () => {
    const p = resolveSettings({ env, fileData: readConfigFile(file).data }).values.server.port;
    const status = await probeBridge(p);
    return { port: p, running: !!status, status };
  };

  return async (req, res) => {
    try {
      if (!hostOk(req)) return send(res, 421, { error: "wrong host" });
      const url = new URL(req.url, `http://${req.headers.host}`);

      if (req.method === "GET" && STATIC[url.pathname]) {
        const [name, type] = STATIC[url.pathname];
        return send(res, 200, fs.readFileSync(path.join(UI_DIR, name), "utf8"), type);
      }
      if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "not found" });
      if (!tokenOk(req)) return send(res, 403, { error: "This settings link has expired. Open Settings again from the PAB extension button." });

      if (req.method === "GET" && url.pathname === "/api/settings") return send(res, 200, state());

      if (req.method === "PUT" && url.pathname === "/api/settings") {
        if (!String(req.headers["content-type"] || "").startsWith("application/json")) return send(res, 415, { error: "JSON only" });
        const update = await readBody(req);
        const read = readConfigFile(file);
        if (read.error && read.exists) {
          return send(res, 409, { error: `${read.error}. Fix or delete the file before saving from this page.` });
        }
        const { data, errors } = applyUpdate(read.data, update);
        if (Object.keys(errors).length) return send(res, 400, { error: "Some values are invalid.", fields: errors });
        writeConfigFile(file, data);
        log?.info(`saved ${file}`);
        return send(res, 200, state());
      }

      if (req.method === "GET" && url.pathname === "/api/bridge") {
        return send(res, 200, await (bridgeStatus || defaultBridgeStatus)());
      }

      return send(res, 404, { error: "not found" });
    } catch (e) {
      log?.warn(`settings site: ${e.message}`);
      return send(res, e.status || 500, { error: e.status ? e.message : "internal error" });
    }
  };
}

/**
 * A standalone settings server on its own port (`npm run settings`, for when the bridge isn't running).
 * @param {{file: string, env?: NodeJS.ProcessEnv, host?: string, port?: number, token?: string, log?: any}} opts
 */
export function createSettingsSite({ file, env = process.env, host = "127.0.0.1", port = 0, token = newToken(), log }) {
  let boundPort = port;
  const server = http.createServer(createSettingsHandler({ file, env, token, port: () => boundPort, log }));
  return {
    token,
    server,
    /** @returns {Promise<string>} the URL to open, including the token */
    listen() {
      return new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, () => {
          boundPort = server.address().port;
          resolve(`http://127.0.0.1:${boundPort}/#token=${token}`);
        });
      });
    },
    close: () => new Promise((r) => {
      server.close(() => r());
      server.closeAllConnections();
    }),
  };
}
