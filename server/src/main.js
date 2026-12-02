import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { loadConfig, createConfigStore, SERVER_VERSION } from "./config.js";
import { createLogger } from "./logger.js";
import { Bridge } from "./bridge.js";
import { registerTools } from "./tools.js";
import { createSettingsHandler, newToken } from "./settings-site.js";
import { CloudLink } from "./cloud-link.js";

const log = createLogger(loadConfig().logLevel);
// settings that need no restart are re-read from the optional config file on each request
const store = createConfigStore(process.env, { log });
const config = store.get();

// The settings page is served on the bridge port while this instance is the hub. The extension
// receives the link (with a per-process token) and opens it from its Settings button.
const settingsToken = newToken();
let bridge;
const settingsHandler = createSettingsHandler({
  file: store.file,
  token: settingsToken,
  port: () => config.port,
  log,
  bridgeStatus: async () => {
    const status = await bridge.call("status", {}, { timeout: 10_000 }).catch(() => null);
    return { port: config.port, running: true, status };
  },
});
bridge = new Bridge({
  port: config.port,
  extensionId: config.extensionId,
  log,
  web: { handler: settingsHandler, url: () => `http://127.0.0.1:${config.port}/#token=${settingsToken}` },
});
// optional PAB Dashboard link: off unless enabled in settings; only the hub instance connects
const cloud = new CloudLink({ bridge, getConfig: store.get, log, version: SERVER_VERSION });
bridge.statusExtras = () => cloud.state();
const server = new McpServer({ name: "pab", version: SERVER_VERSION });
registerTools(server, { bridge, getConfig: store.get, log });

let shuttingDown = false;
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`shutting down (${reason})`);
  cloud.stop();
  // release the port quickly so another instance can take over
  await Promise.race([bridge.close(), new Promise((r) => setTimeout(r, 1500))]);
  process.exit(0);
}
process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));
// the MCP client closed our stdin: we are no longer needed (prevents orphaned processes holding the port)
process.stdin.on("end", () => shutdown("client disconnected"));
process.stdin.on("close", () => shutdown("client disconnected"));
process.on("uncaughtException", (e) => log.error("uncaught:", e.stack || e.message));
process.on("unhandledRejection", (e) => log.error("unhandled rejection:", e?.stack || e));

await bridge.start();
cloud.start();
await server.connect(new StdioServerTransport());
log.info(`MCP server v${SERVER_VERSION} ready (role: ${bridge.role})`);
