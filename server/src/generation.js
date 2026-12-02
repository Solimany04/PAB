// One image generation, shared by the MCP tool (tools.js) and dashboard jobs (cloud-link.js):
// build the prompt, load the provider's selectors, run the job through the bridge's
// per-provider queue, and save the images to the output folder.

import fs from "node:fs/promises";
import path from "node:path";
import { expandHome } from "./config.js";
import { buildPrompt, slug } from "./prompt.js";
import { imageInfo, extensionFor } from "./images.js";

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

/**
 * Runs one generate job through the bridge (same queue as every other job for that provider).
 * `meta` travels with the job to the hub, which uses it to report local jobs to the dashboard;
 * it is not sent to the extension.
 * @param {{bridge: any, config: any, log: any}} deps
 * @param {{provider: {id: string}, prompt: string, aspectRatio?: string, rawPrompt?: boolean, references?: any[],
 *   newChat?: boolean, source?: "local"|"web"}} job
 * @param {{onProgress?: (stage: string) => void, signal?: AbortSignal}} [opts]
 */
export async function runGeneration({ bridge, config, log }, job, { onProgress, signal } = {}) {
  const references = job.references || [];
  const settings = config.providers[job.provider.id];
  const text = buildPrompt({ prompt: job.prompt, aspect_ratio: job.aspectRatio, raw_prompt: job.rawPrompt, hasReferences: references.length > 0 });
  const selectors = await loadSelectors(settings.selectorsFile, log);
  return bridge.call(
    "generate",
    {
      provider: job.provider.id, text, images: references, newChat: job.newChat ?? true, selectors, fullSize: settings.fullSize,
      meta: { prompt: job.prompt, aspectRatio: job.aspectRatio || "", source: job.source || "local" },
    },
    { timeout: config.timeoutMs, onProgress, signal }
  );
}

/**
 * Saves result images as files.
 * @returns {Promise<Array<{file: string, buf: Buffer, info: ReturnType<typeof imageInfo>, mimeType: string, method: string, base64: string}>>}
 */
export async function saveImages(images, { dir, name }) {
  const out = path.resolve(expandHome(dir));
  await fs.mkdir(out, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
  const prefix = slug(name);
  const saved = [];
  for (const [i, img] of images.entries()) {
    const buf = Buffer.from(img.base64, "base64");
    const info = imageInfo(buf);
    const suffix = images.length > 1 ? `-${i + 1}` : "";
    const file = path.join(out, `${prefix}-${stamp}${suffix}.${extensionFor(info, img.mimeType)}`);
    await fs.writeFile(file, buf);
    saved.push({ file, buf, info, mimeType: info ? mimeOf(info) : img.mimeType || "image/png", method: img.method || "unknown", base64: img.base64 });
  }
  return saved;
}

const MIME = { png: "image/png", jpeg: "image/jpeg", jpg: "image/jpeg", webp: "image/webp", gif: "image/gif" };
/** MIME type from sniffed image info (falls back to PNG). */
export const mimeOf = (info) => MIME[info?.format] || "image/png";
