import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createConfigStore, loadConfig, SERVER_VERSION } from "./config.js";
import { createLogger } from "./logger.js";
import { Bridge } from "./bridge.js";
import { registerTools } from "./tools.js";

const log = createLogger(loadConfig().logLevel);
// settings that need no restart are re-read from the optional config file on each request
const store = createConfigStore(process.env, { log });
const config = store.get();

const bridge = new Bridge({ port: config.port, extensionId: config.extensionId, log });
const server = new McpServer({ name: "gemini-bridge", version: SERVER_VERSION });
registerTools(server, { bridge, getConfig: store.get, log });

let shuttingDown = false;
async function shutdown(reason) {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info(`shutting down (${reason})`);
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
await server.connect(new StdioServerTransport());
log.info(`MCP server v${SERVER_VERSION} ready (role: ${bridge.role})`);
