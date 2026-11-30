const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 99 };

/**
 * Minimal leveled logger. Writes to stderr because stdout carries the MCP protocol.
 * @param {keyof typeof LEVELS | string} level
 */
export function createLogger(level = "info", scope = "gemini-bridge") {
  const min = LEVELS[level] ?? LEVELS.info;
  const write = (lvl, args) => {
    if (LEVELS[lvl] < min) return;
    console.error(`${new Date().toISOString()} ${lvl.toUpperCase().padEnd(5)} [${scope}]`, ...args);
  };
  return {
    debug: (...a) => write("debug", a),
    info: (...a) => write("info", a),
    warn: (...a) => write("warn", a),
    error: (...a) => write("error", a),
  };
}

export const silentLogger = createLogger("silent");
