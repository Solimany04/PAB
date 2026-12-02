import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expandHome } from "./config.js";

export const MIME_BY_EXT = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif", ".heic": "image/heic",
};
const EXT_BY_FORMAT = { png: "png", jpeg: "jpg", webp: "webp", gif: "gif" };
const FORMAT_BY_MIME = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp", "image/gif": "gif" };

/**
 * Reads format and pixel size from an image buffer's header (PNG, JPEG, WebP, GIF).
 * @param {Buffer} buf
 * @returns {{format: string, width: number, height: number} | null}
 */
export function imageInfo(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 12) return null;

  // PNG: signature + IHDR
  if (buf.length >= 24 && buf.readUInt32BE(0) === 0x89504e47) {
    return { format: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }

  // GIF
  if (buf.toString("ascii", 0, 4) === "GIF8") {
    return { format: "gif", width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }

  // WebP: RIFF....WEBP + VP8 / VP8L / VP8X chunk
  if (buf.toString("ascii", 0, 4) === "RIFF" && buf.toString("ascii", 8, 12) === "WEBP" && buf.length >= 30) {
    const chunk = buf.toString("ascii", 12, 16);
    if (chunk === "VP8 ") return { format: "webp", width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === "VP8L") {
      const b = buf.readUInt32LE(21);
      return { format: "webp", width: (b & 0x3fff) + 1, height: ((b >>> 14) & 0x3fff) + 1 };
    }
    if (chunk === "VP8X") return { format: "webp", width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    return null;
  }

  // JPEG: walk markers until a start-of-frame
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xff) { i++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const isSOF = marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker);
      if (isSOF) return { format: "jpeg", height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      i += 2 + buf.readUInt16BE(i + 2);
    }
    return null;
  }
  return null;
}

/** File extension for an image, preferring the sniffed format over the declared MIME type. */
export function extensionFor(info, mimeType) {
  const format = info?.format || FORMAT_BY_MIME[mimeType];
  return EXT_BY_FORMAT[format] || "png";
}

const MAX_REFERENCE_BYTES = 20 * 1024 * 1024;
const IMAGE_EXTS = new Set(Object.keys(MIME_BY_EXT));
const MIME_BY_FORMAT = { png: "image/png", jpeg: "image/jpeg", webp: "image/webp", gif: "image/gif" };

/** An error whose `code` the MCP tool shows, e.g. REFERENCE_NOT_FOUND. */
export class ReferenceImageError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

/**
 * Folders searched for a reference image whose path doesn't exist. People save images by hand to
 * Downloads, Pictures, or the OneDrive copy of Pictures (Windows often redirects Pictures there),
 * while Claude tends to guess C:\Users\<name>\Pictures\pab.
 * @param {{home?: string, outputDir?: string, env?: NodeJS.ProcessEnv, extra?: string[]}} [opts]
 */
export async function referenceSearchDirs({ home = os.homedir(), outputDir, env = process.env, extra = [] } = {}) {
  const roots = [home];
  // OneDrive folders: "OneDrive", "OneDrive - Company", and the env vars Windows sets
  for (const v of [env.OneDrive, env.OneDriveConsumer, env.OneDriveCommercial]) if (v) roots.push(v);
  try {
    for (const d of await fs.readdir(home, { withFileTypes: true })) {
      if (d.isDirectory() && /^OneDrive/i.test(d.name)) roots.push(path.join(home, d.name));
    }
  } catch {}
  const dirs = [...extra];
  if (outputDir) dirs.push(outputDir);
  for (const [i, root] of roots.entries()) {
    const subs = i === 0
      ? ["Downloads", "Pictures", path.join("Pictures", "pab"), "Desktop", "Documents"]
      : ["Pictures", path.join("Pictures", "pab"), "Desktop", "Downloads", "Documents"];
    dirs.push(...subs.map((s) => path.join(root, s)));
  }
  return [...new Set(dirs.map((d) => path.resolve(d)))];
}

const stemOf = (name) => path.basename(name, path.extname(name)).toLowerCase().replace(/[^a-z0-9]+/g, "");

/** Levenshtein distance, capped for speed. */
function distance(a, b) {
  if (Math.abs(a.length - b.length) > 8) return 99;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}

/** 0 = same file name, 1 = same name ignoring case/extension/punctuation, 2-3 = similar, null = unrelated. */
export function nameScore(wanted, candidate) {
  if (wanted === candidate) return 0;
  if (wanted.toLowerCase() === candidate.toLowerCase()) return 0;
  const a = stemOf(wanted), b = stemOf(candidate);
  if (!a || !b) return null;
  if (a === b) return 1;
  if (a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a))) return 2;
  return distance(a, b) <= Math.max(2, Math.floor(Math.min(a.length, b.length) / 4)) ? 3 : null;
}

/**
 * Looks for an image named like `wanted` in `dirs` (not recursive).
 * @returns {Promise<{exact: string[], close: string[]}>} exact = same file name; close = similar names, best first
 */
export async function findReferenceCandidates(wanted, dirs) {
  const hits = [];
  for (const dir of dirs) {
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile() || !IMAGE_EXTS.has(path.extname(e.name).toLowerCase())) continue;
      const score = nameScore(wanted, e.name);
      if (score === null) continue;
      const file = path.join(dir, e.name);
      const mtime = await fs.stat(file).then((s) => s.mtimeMs, () => 0);
      hits.push({ file, score, mtime });
    }
  }
  hits.sort((x, y) => x.score - y.score || y.mtime - x.mtime);
  return { exact: hits.filter((h) => h.score === 0).map((h) => h.file), close: hits.filter((h) => h.score > 0).map((h) => h.file) };
}

/**
 * Loads a local reference image for upload to the image generation site.
 * If the path doesn't exist, the same file name is looked up in the usual folders
 * (`searchDirs`): one exact match is used (and reported in `foundAt`); otherwise the error lists
 * the closest names.
 * @param {string} p
 * @param {{searchDirs?: string[]}} [opts]
 * @returns {Promise<{base64: string, mimeType: string, name: string, foundAt?: string}>}
 */
export async function readReference(p, { searchDirs = [] } = {}) {
  const abs = path.resolve(expandHome(p));
  const mimeType = MIME_BY_EXT[path.extname(abs).toLowerCase()];
  if (!mimeType) throw new ReferenceImageError("BAD_REFERENCE", `Unsupported reference image type: ${abs} (use PNG, JPEG, WebP, GIF or HEIC)`);
  let file = abs;
  let buf;
  try {
    buf = await fs.readFile(abs);
  } catch (e) {
    if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw new ReferenceImageError("BAD_REFERENCE", `Can't read reference image ${abs}: ${e.code || e.message}`);
    const dirs = searchDirs.filter((d) => path.resolve(d) !== path.dirname(abs));
    const { exact, close } = await findReferenceCandidates(path.basename(abs), dirs);
    if (exact.length === 1) {
      file = exact[0];
      buf = await fs.readFile(file);
    } else {
      throw new ReferenceImageError("REFERENCE_NOT_FOUND", notFoundMessage(abs, dirs, exact, close));
    }
  }
  if (buf.length > MAX_REFERENCE_BYTES) throw new ReferenceImageError("BAD_REFERENCE", `Reference image is larger than 20 MB: ${file}`);
  const out = { base64: buf.toString("base64"), mimeType, name: path.basename(file) };
  if (file !== abs) out.foundAt = file;
  return out;
}

function notFoundMessage(abs, dirs, exact, close) {
  const lines = [`Reference image not found: ${abs}`];
  if (exact.length > 1) {
    lines.push("Files with that exact name are in several folders; pass the full path of the one you mean:", ...exact.slice(0, 8).map((f) => `  - ${f}`));
  } else if (close.length) {
    lines.push("Similar files found:", ...close.slice(0, 8).map((f) => `  - ${f}`));
  } else {
    lines.push(`No file with a similar name in: ${dirs.join(", ") || "(no folders searched)"}.`);
  }
  lines.push(
    "If the image was attached to the Claude chat, it is not on this computer: pass it in reference_images_base64 " +
    "(or reference_image_urls if it is online) instead of a path."
  );
  return lines.join("\n");
}

/**
 * Decodes an inline reference image (for images that exist only in Claude's workspace, e.g. a
 * file attached to the chat). Accepts raw base64 or a data: URL. The format is sniffed from
 * the bytes, so a wrong or missing mime_type doesn't matter.
 * @param {{data: string, mime_type?: string, name?: string}} item
 * @param {number} index  position, used for the default file name
 */
export function decodeReference(item, index = 0) {
  let data = String(item?.data ?? "").trim();
  let declared = item?.mime_type;
  const m = /^data:([^;,]+)?(;base64)?,/i.exec(data);
  if (m) {
    if (!m[2]) throw new ReferenceImageError("BAD_REFERENCE", `reference_images_base64[${index}] is a data: URL without ;base64.`);
    declared = declared || m[1];
    data = data.slice(m[0].length);
  }
  data = data.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!data || !/^[A-Za-z0-9+/]+=*$/.test(data)) throw new ReferenceImageError("BAD_REFERENCE", `reference_images_base64[${index}] is not valid base64.`);
  const buf = Buffer.from(data, "base64");
  if (buf.length > MAX_REFERENCE_BYTES) throw new ReferenceImageError("BAD_REFERENCE", `reference_images_base64[${index}] is larger than 20 MB.`);
  const info = imageInfo(buf);
  const mimeType = (info && MIME_BY_FORMAT[info.format]) || (declared && /^image\//.test(declared) ? declared : null);
  if (!mimeType) throw new ReferenceImageError("BAD_REFERENCE", `reference_images_base64[${index}] is not a PNG, JPEG, WebP or GIF image.`);
  const ext = EXT_BY_FORMAT[info?.format] || mimeType.split("/")[1] || "png";
  const name = item?.name ? path.basename(String(item.name)) : `reference-${index + 1}.${ext}`;
  return { base64: buf.toString("base64"), mimeType, name, width: info?.width, height: info?.height };
}

/**
 * Downloads a reference image from an http(s) URL.
 * @param {string} url
 * @param {number} index
 * @param {{fetchImpl?: typeof fetch, timeoutMs?: number}} [opts]
 */
export async function fetchReference(url, index = 0, { fetchImpl = fetch, timeoutMs = 30_000 } = {}) {
  let u;
  try { u = new URL(url); } catch { throw new ReferenceImageError("BAD_REFERENCE", `reference_image_urls[${index}] is not a URL.`); }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new ReferenceImageError("BAD_REFERENCE", `reference_image_urls[${index}] must be http(s).`);
  let res;
  try {
    res = await fetchImpl(u, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  } catch (e) {
    throw new ReferenceImageError("BAD_REFERENCE", `Couldn't download reference image ${u.href}: ${e.message}`);
  }
  if (!res.ok) throw new ReferenceImageError("BAD_REFERENCE", `Couldn't download reference image ${u.href}: HTTP ${res.status}`);
  const len = Number(res.headers.get("content-length") || 0);
  if (len > MAX_REFERENCE_BYTES) throw new ReferenceImageError("BAD_REFERENCE", `Reference image ${u.href} is larger than 20 MB.`);
  const buf = Buffer.from(await res.arrayBuffer());
  const name = path.basename(decodeURIComponent(u.pathname)) || `reference-url-${index + 1}`;
  try {
    return decodeReference({ data: buf.toString("base64"), mime_type: res.headers.get("content-type") || undefined, name }, index);
  } catch {
    throw new ReferenceImageError("BAD_REFERENCE", `${u.href} is not a PNG, JPEG, WebP or GIF image.`);
  }
}
