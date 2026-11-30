import fs from "node:fs/promises";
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

/** Loads a local reference image for upload to the image generation site. */
export async function readReference(p) {
  const abs = path.resolve(expandHome(p));
  const mimeType = MIME_BY_EXT[path.extname(abs).toLowerCase()];
  if (!mimeType) throw new Error(`Unsupported reference image type: ${abs} (use PNG, JPEG, WebP, GIF or HEIC)`);
  let buf;
  try { buf = await fs.readFile(abs); } catch (e) { throw new Error(`Can't read reference image ${abs}: ${e.code || e.message}`); }
  if (buf.length > 20 * 1024 * 1024) throw new Error(`Reference image is larger than 20 MB: ${abs}`);
  return { base64: buf.toString("base64"), mimeType, name: path.basename(abs) };
}
