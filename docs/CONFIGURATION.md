# Configuration

PAB works without any configuration. Every setting has a built-in default, and the settings page and config file are optional tools for developers who want to change something.

## Where settings come from

Each setting is resolved in this order, first match wins:

1. **Environment variable** set in the MCP client config's `"env"` block (for example `PAB_PORT`).
2. **Config file**, `~/.pab/config.json` by default. Set `PAB_CONFIG` to use another path.
3. **Built-in default.**

An invalid value is skipped with a warning (shown by `bridge_status` and on the settings page) and the next layer is used, so a typo can't stop the server from starting.

## Settings page

```bash
cd server
npm run settings            # opens the page in your browser
npm run settings -- --no-open   # only prints the link
```

The page lists every setting with its default, shows where the current value comes from (`default`, `custom`, or `env NAME`), and shows whether the bridge is running and the extension connected. Saving writes only the values you changed away from their defaults; resetting a field removes it from the file.

Security: the page listens on 127.0.0.1 on a random port (set `PAB_SETTINGS_PORT` to fix it), and the printed link carries a token that is new on every launch that every API call must send in a header. Requests with a foreign `Host` header are refused, and the page stops by itself after 30 idle minutes.

## Applying changes

Settings marked `restart` on the page (port, allowed extension ID, log level) apply after the MCP client restarts the server. Everything else applies to the next request: the server re-reads the file when it changes.

## File format

The file holds only overrides. A minimal example:

```json
{
  "version": 1,
  "server": {
    "outputDir": "~/Pictures/pab",
    "timeoutMs": 180000
  },
  "providers": {
    "gemini": { "fullSize": "url" }
  }
}
```

| Key | Env vars | Default | Restart |
|---|---|---|---|
| `server.defaultProvider` | `PAB_DEFAULT_PROVIDER` | `gemini` | no |
| `server.outputDir` | `PAB_OUTPUT_DIR`, `GEMINI_OUTPUT_DIR` | `~/Pictures/pab` | no |
| `server.timeoutMs` | `PAB_TIMEOUT_MS`, `GEMINI_TIMEOUT_MS` | `300000` | no |
| `server.port` | `PAB_PORT`, `GEMINI_BRIDGE_PORT` | `8765` | yes |
| `server.maxInlineBytes` | `PAB_MAX_INLINE_BYTES`, `GEMINI_MAX_INLINE_BYTES` | `3500000` | no |
| `server.extensionId` | `PAB_EXTENSION_ID`, `GEMINI_EXTENSION_ID` | unset | yes |
| `server.logLevel` | `LOG_LEVEL` | `info` | yes |
| `providers.<id>.fullSize` | `PAB_<ID>_FULL_SIZE`, `PAB_FULL_SIZE` (Gemini also `GEMINI_FULL_SIZE`) | `download` | no |
| `providers.<id>.selectorsFile` | `PAB_<ID>_SELECTORS_FILE` (Gemini also `GEMINI_SELECTORS_FILE`) | `server/selectors/<id>.json` | no |

`<id>` is one of `gemini`, `chatgpt`, `copilot`, `grok` (upper case in env var names, for example `PAB_GROK_FULL_SIZE`). The settings page shows one section per provider.

Sections the current version doesn't know about (for example a provider added in a later version) are kept untouched when the page saves.

## Adding settings

Settings are declared once, in the schema in `server/src/settings.js` (key, type, label, help, default, env vars, restart flag). Validation, the config file, `loadConfig()` and the settings page all read that schema, so a new field needs no UI code. Each provider in `server/src/providers.js` gets a `providers.<id>` section automatically; extra fields can be added with `registerProvider({ id, label, description, fields })`.
