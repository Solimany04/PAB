import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { expandHome } from "./config.js";
import { buildPrompt, slug } from "./prompt.js";
import { imageInfo, extensionFor } from "./images.js";
import { resolveReferences } from "./references.js";
import { PROVIDERS, PROVIDER_IDS, providerById } from "./providers.js";

/** Loads selector overrides. Missing or invalid file => null (the extension uses its built-in defaults). */
export async function loadSelectors(file, log) {
  try {
    const raw = JSON.parse(await fs.readFile(file, "utf8"));
    const out = {};
    for (const [k, v] of Object.entries(raw)) {
      if (Array.isArray(v) && v.every((s) => typeof s === "string")) out[k] = v;
    }
    return out;
  } catch (e) {
    if (e.code !== "ENOENT") log.warn(`ignoring selectors file ${file}: ${e.message}`);
    return null;
  }
}

/** Sends MCP progress notifications when the client asked for them (keeps long calls alive). */
function progressReporter(extra, log) {
  const token = extra?._meta?.progressToken;
  let n = 0;
  return (message) => {
    log.debug("progress:", message);
    if (token === undefined) return;
    extra.sendNotification({ method: "notifications/progress", params: { progressToken: token, progress: ++n, message } }).catch(() => {});
  };
}

const ago = (ms) => (ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)} min`);

/** bridge_status lines for the hub's job list (running, queued, last finished). */
export function describeJobs(jobs, now = Date.now()) {
  if (!jobs) return [];
  const lines = [];
  for (const j of jobs.active || []) {
    lines.push(j.state === "running"
      ? `  - running: ${j.provider} for ${ago(now - j.startedAt)} - ${j.stage}`
      : `  - queued: ${j.provider} (waiting ${ago(now - j.queuedAt)})`);
  }
  for (const j of (jobs.recent || []).slice(0, 5)) {
    lines.push(`  - ${j.state}: ${j.provider}, ${ago(now - j.endedAt)} ago${j.error ? ` - ${j.error.split("\n")[0].slice(0, 120)}` : ""}`);
  }
  return lines.length ? ["Jobs:", ...lines] : ["Jobs: none yet"];
}

const errorResult = (text) => ({ isError: true, content: [{ type: "text", text }] });
const providerList = PROVIDERS.map((p) => `${p.id} (${p.name}${p.status === "stable" ? "" : `, ${p.status}`})`).join(", ");
const providerArg = (config) =>
  z.enum(/** @type {[string, ...string[]]} */ (PROVIDER_IDS)).optional()
    .describe(`Which signed-in site to use: ${providerList}. Default: ${config.defaultProvider}`);

/**
 * Registers the MCP tools.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{bridge: import("./bridge.js").Bridge, getConfig: () => ReturnType<import("./config.js").loadConfig>, log: any}} deps
 */
export function registerTools(server, { bridge, getConfig, log }) {
  // tool schemas are built once; request handlers re-read settings (the config file can change while running)
  const startup = getConfig();
  server.registerTool(
    "generate_image",
    {
      title: "Generate image",
      description:
        "Generate or edit images with the user's own signed-in image generation account (Gemini, ChatGPT, Microsoft Copilot or Grok) " +
        "through the PAB browser extension, with no API key. Write a complete, descriptive prompt. " +
        "To edit a photo or use images as references, pass them in reference_images. " +
        "Images the user attached or pasted into this chat are not files Claude can send, so use the cheap references: " +
        '"clipboard" (the image the user copied or pasted; ask them to copy it if needed) or "recent" (the newest image they saved or downloaded), ' +
        "or a file name or path (PAB searches Downloads, Pictures and OneDrive if the path is wrong). " +
        "Use new_chat=false to keep refining the previous result in the same chat. Returns saved file paths, pixel sizes and a preview.",
      inputSchema: {
        prompt: z.string().min(1).max(8000).describe("What to generate, or the edit to make to the reference image(s)"),
        provider: providerArg(startup),
        reference_images: z.array(z.string()).max(10).optional().describe(
          'Reference images, each one of: "clipboard" (image or image file on the clipboard), "recent" (newest image saved in ' +
          'Downloads/Desktop/Pictures/Screenshots/OneDrive Pictures in the last 24 h; "recent:2" = the two newest), ' +
          "a local path or just a file name (searched in those folders), or an http(s) URL"
        ),
        reference_image_urls: z.array(z.string()).max(10).optional().describe("http(s) URLs of reference images to download"),
        reference_images_base64: z.array(z.object({
          data: z.string().describe("base64 bytes or a data: URL"),
          mime_type: z.string().optional(),
          name: z.string().optional(),
        })).max(10).optional().describe(
          "Last resort, for images that exist only in Claude's own sandbox: inline image data. Every character costs output tokens, " +
          "so only use it for small images (downscale to about 512 px JPEG first); prefer clipboard/recent/path"
        ),
        aspect_ratio: z.string().max(20).optional().describe("e.g. 1:1, 4:5, 9:16, 16:9 (added to the prompt)"),
        new_chat: z.boolean().optional().default(true).describe("true = fresh chat; false = continue the last one on the same site"),
        raw_prompt: z.boolean().optional().default(false).describe("Send the prompt exactly as written"),
        output_dir: z.string().optional().describe(`Folder to save into (default ${startup.outputDir})`),
        filename_prefix: z.string().max(60).optional(),
      },
    },
    async (args, extra) => {
      const started = Date.now();
      const config = getConfig();
      const progress = progressReporter(extra, log);
      const provider = providerById(args.provider || config.defaultProvider);
      const settings = config.providers[provider.id];
      try {
        const { images: references, notes: referenceNotes } = await resolveReferences(args, { outputDir: expandHome(config.outputDir) });
        const text = buildPrompt({ ...args, hasReferences: references.length > 0 });
        const selectors = await loadSelectors(settings.selectorsFile, log);
        progress(`Sending prompt to ${provider.name}`);

        const result = await bridge.call(
          "generate",
          { provider: provider.id, text, images: references, newChat: args.new_chat ?? true, selectors, fullSize: settings.fullSize },
          { timeout: config.timeoutMs, onProgress: progress, signal: extra?.signal }
        );

        if (!result?.images?.length) {
          return errorResult(`${provider.name} returned no image.${result?.text ? `\n${provider.name} replied:\n${result.text}` : ""}`);
        }

        const dir = path.resolve(expandHome(args.output_dir || config.outputDir));
        await fs.mkdir(dir, { recursive: true });
        const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
        const prefix = slug(args.filename_prefix || args.prompt);

        const lines = [];
        const previews = [];
        let budget = config.maxInlineBytes;
        for (const [i, img] of result.images.entries()) {
          const buf = Buffer.from(img.base64, "base64");
          const info = imageInfo(buf);
          const suffix = result.images.length > 1 ? `-${i + 1}` : "";
          const file = path.join(dir, `${prefix}-${stamp}${suffix}.${extensionFor(info, img.mimeType)}`);
          await fs.writeFile(file, buf);
          const size = info ? `${info.width}x${info.height} ${info.format}` : img.mimeType;
          lines.push(`- ${file} (${size}, ${(buf.length / 1024).toFixed(0)} KB, via ${img.method || "unknown"})`);
          if (img.base64.length <= budget) {
            previews.push({ type: "image", data: img.base64, mimeType: img.mimeType || "image/png" });
            budget -= img.base64.length;
          }
        }
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        log.info(`${provider.id}: generated ${result.images.length} image(s) in ${seconds}s`);
        const refs = referenceNotes.length ? `\n\nReference images: ${referenceNotes.join(" ")}` : "";
        const note = (result.text ? `\n\n${provider.name}'s reply: ${result.text}` : "") + refs;
        return {
          content: [{ type: "text", text: `Saved ${result.images.length} image(s) from ${provider.name} in ${seconds}s:\n${lines.join("\n")}${note}` }, ...previews],
        };
      } catch (e) {
        log.warn(`generate_image (${provider.id}) failed:`, e.code || "", e.message);
        return errorResult(`PAB error${e.code ? ` [${e.code}]` : ""} (${provider.name}): ${e.message}`);
      }
    }
  );

  server.registerTool(
    "bridge_status",
    {
      title: "PAB status",
      description: "Check whether the PAB browser extension is connected, which image generation sites it supports, and which of their tabs are open.",
      inputSchema: {},
    },
    async () => {
      const config = getConfig();
      try {
        const s = await bridge.call("status", {}, { timeout: 12_000 });
        const tabs = s.browser?.tabs || {};
        const lines = [
          `Extension: ${s.extensionConnected ? `connected (v${s.extension?.version ?? "?"}, ${s.extension?.browser ?? "?"})` : "NOT connected"}`,
          "Providers:",
          ...PROVIDERS.map((p) => {
            const tab = tabs[p.id] ? `tab open at ${tabs[p.id]}` : "tab opens on first request";
            const def = p.id === config.defaultProvider ? ", default" : "";
            return `  - ${p.id}: ${p.name} (${p.status}${def}) - ${tab}`;
          }),
          `Instance role: ${bridge.role}${s.peers ? `, ${s.peers} peer(s)` : ""}`,
          `Jobs in queue: ${s.jobsInQueue}`,
          ...describeJobs(s.jobs),
          `Full-size mode: ${config.fullSize}`,
          `Output folder: ${config.outputDir}`,
          `Settings file: ${config.configFile}${config.configFileExists ? "" : " (not created; using defaults)"}`,
        ];
        for (const w of config.warnings) lines.push(`Settings warning: ${w}`);
        if (s.extension && s.extension.protocol !== s.protocol) lines.push(`Warning: extension protocol v${s.extension.protocol}, server v${s.protocol}. Reload the extension.`);
        return { isError: !s.extensionConnected, content: [{ type: "text", text: lines.join("\n") }] };
      } catch (e) {
        return errorResult(e.message);
      }
    }
  );

  server.registerTool(
    "diagnose_page",
    {
      title: "Diagnose provider page",
      description:
        "Debugging aid: reports which CSS selectors match on PAB's tab for a provider and describes the latest response (images, buttons). " +
        "Use it when generation fails or images come back at the wrong size, then adjust that provider's file in server/selectors/.",
      inputSchema: { provider: providerArg(startup) },
    },
    async (args) => {
      const config = getConfig();
      const provider = providerById(args.provider || config.defaultProvider);
      try {
        const selectors = await loadSelectors(config.providers[provider.id].selectorsFile, log);
        const report = await bridge.call("diagnose", { provider: provider.id, selectors }, { timeout: 15_000 });
        return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
      } catch (e) {
        return errorResult(`${provider.name}: ${e.message}`);
      }
    }
  );
}
