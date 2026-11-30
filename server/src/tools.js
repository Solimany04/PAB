import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { expandHome } from "./config.js";
import { buildPrompt, slug } from "./prompt.js";
import { imageInfo, extensionFor, readReference } from "./images.js";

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

const errorResult = (text) => ({ isError: true, content: [{ type: "text", text }] });

/**
 * Registers the MCP tools.
 * @param {import("@modelcontextprotocol/sdk/server/mcp.js").McpServer} server
 * @param {{bridge: import("./bridge.js").Bridge, getConfig: () => ReturnType<import("./config.js").loadConfig>, log: any}} deps
 */
export function registerTools(server, { bridge, getConfig, log }) {
  const startup = getConfig();
  server.registerTool(
    "generate_image",
    {
      title: "Generate image with Gemini",
      description:
        "Generate or edit images with the user's Gemini web subscription (gemini.google.com) through the Gemini Bridge browser extension. " +
        "Write a complete, descriptive prompt. Pass local image paths in reference_images to edit a photo or use it as a reference. " +
        "Use new_chat=false to keep refining the previous result in the same Gemini chat. Returns saved file paths, pixel sizes and a preview.",
      inputSchema: {
        prompt: z.string().min(1).max(8000).describe("What to generate, or the edit to make to the reference image(s)"),
        reference_images: z.array(z.string()).max(10).optional().describe("Absolute paths of local images to attach"),
        aspect_ratio: z.string().max(20).optional().describe("e.g. 1:1, 4:5, 9:16, 16:9 (added to the prompt)"),
        new_chat: z.boolean().optional().default(true).describe("true = fresh Gemini chat; false = continue the last one"),
        raw_prompt: z.boolean().optional().default(false).describe("Send the prompt exactly as written"),
        output_dir: z.string().optional().describe(`Folder to save into (default ${startup.outputDir})`),
        filename_prefix: z.string().max(60).optional(),
      },
    },
    async (args, extra) => {
      const started = Date.now();
      const config = getConfig();
      const progress = progressReporter(extra, log);
      try {
        const references = await Promise.all((args.reference_images || []).map(readReference));
        const text = buildPrompt({ ...args, hasReferences: references.length > 0 });
        const selectors = await loadSelectors(config.selectorsFile, log);
        progress("Sending prompt to Gemini");

        const result = await bridge.call(
          "generate",
          { text, images: references, newChat: args.new_chat ?? true, selectors, fullSize: config.fullSize },
          { timeout: config.timeoutMs, onProgress: progress }
        );

        if (!result?.images?.length) {
          return errorResult(`Gemini returned no image.${result?.text ? `\nGemini replied:\n${result.text}` : ""}`);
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
        log.info(`generated ${result.images.length} image(s) in ${seconds}s`);
        const note = result.text ? `\n\nGemini's reply: ${result.text}` : "";
        return {
          content: [{ type: "text", text: `Saved ${result.images.length} image(s) in ${seconds}s:\n${lines.join("\n")}${note}` }, ...previews],
        };
      } catch (e) {
        log.warn("generate_image failed:", e.code || "", e.message);
        return errorResult(`Gemini Bridge error${e.code ? ` [${e.code}]` : ""}: ${e.message}`);
      }
    }
  );

  server.registerTool(
    "gemini_bridge_status",
    {
      title: "Gemini Bridge status",
      description: "Check whether the Gemini Bridge browser extension is connected and its Gemini tab is ready.",
      inputSchema: {},
    },
    async () => {
      const config = getConfig();
      try {
        const s = await bridge.call("status", {}, { timeout: 12_000 });
        const lines = [
          `Extension: ${s.extensionConnected ? `connected (v${s.extension?.version ?? "?"}, ${s.extension?.browser ?? "?"})` : "NOT connected"}`,
          `Gemini tab: ${s.browser?.geminiTab ?? "not open yet (opens on first request)"}`,
          `Instance role: ${bridge.role}${s.peers ? `, ${s.peers} peer(s)` : ""}`,
          `Jobs in queue: ${s.jobsInQueue}`,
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
    "diagnose_gemini_page",
    {
      title: "Diagnose Gemini page",
      description:
        "Debugging aid: reports which CSS selectors match on the bridge's Gemini tab and describes the latest response (images, buttons). " +
        "Use it when generation fails or images come back at the wrong size, then adjust selectors.json.",
      inputSchema: {},
    },
    async () => {
      const config = getConfig();
      try {
        const selectors = await loadSelectors(config.selectorsFile, log);
        const report = await bridge.call("diagnose", { selectors }, { timeout: 15_000 });
        return { content: [{ type: "text", text: JSON.stringify(report, null, 2) }] };
      } catch (e) {
        return errorResult(e.message);
      }
    }
  );
}
