// Resolves the reference images of a generate_image call into { base64, mimeType, name } items.
//
// The cheap ways cost Claude a few tokens each, because Claude passes a short word or path,
// not the image bytes:
//   "clipboard"  the image on the system clipboard (a pasted screenshot, "Copy image", or a copied file)
//   "recent"     the newest image saved in Downloads, Desktop, Pictures, Screenshots or OneDrive Pictures
//   a path       read directly; if it doesn't exist, the file name is looked up in those folders
//   a URL        downloaded (reference_image_urls)
// Inline base64 (reference_images_base64) also works, but Claude has to write out every
// character, so it is only sensible for small images.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MIME_BY_EXT, ReferenceImageError, decodeReference, fetchReference, readReference, referenceSearchDirs } from "./images.js";

export const MAX_REFERENCES = 10;
/** "recent" only considers images changed within this window. */
export const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

const IMAGE_EXTS = new Set(Object.keys(MIME_BY_EXT));

/** Folders "recent" looks in (not recursive): where people save, download and screenshot images. */
export async function recentDirs({ home = os.homedir(), env = process.env } = {}) {
  const all = await referenceSearchDirs({ home, env });
  const extra = [];
  for (const d of all) if (path.basename(d) === "Pictures") extra.push(path.join(d, "Screenshots"));
  // %USERPROFILE%\Videos\Captures is where Game Bar screenshots go
  extra.push(path.join(home, "Videos", "Captures"));
  return [...new Set([...all, ...extra])];
}

/**
 * The newest images in `dirs`, newest first.
 * @param {string[]} dirs
 * @param {{now?: number, windowMs?: number, exclude?: string[]}} [opts]
 */
export async function newestImages(dirs, { now = Date.now(), windowMs = RECENT_WINDOW_MS, exclude = [] } = {}) {
  const skip = new Set(exclude.map((d) => path.resolve(d).toLowerCase()));
  const found = [];
  for (const dir of dirs) {
    if (skip.has(path.resolve(dir).toLowerCase())) continue;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      if (!e.isFile() || !IMAGE_EXTS.has(path.extname(e.name).toLowerCase())) continue;
      const file = path.join(dir, e.name);
      const st = await fs.stat(file).catch(() => null);
      if (st && now - st.mtimeMs <= windowMs) found.push({ file, mtime: st.mtimeMs });
    }
  }
  return found.sort((a, b) => b.mtime - a.mtime);
}

const run = (cmd, args, opts = {}) =>
  new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15_000, windowsHide: true, maxBuffer: 1024 * 1024, ...opts }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(err, { stderr: String(stderr || "") }));
      else resolve(String(stdout));
    });
  });

// Windows: prefer the lossless "PNG" clipboard format (browsers and Snipping Tool put it there),
// then the bitmap, then a file copied in Explorer. -STA is required for the clipboard API.
const WINDOWS_CLIPBOARD_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
$out = $env:PAB_CLIPBOARD_OUT
$data = [Windows.Forms.Clipboard]::GetDataObject()
if ($data -and $data.GetDataPresent('PNG')) {
  $stream = $data.GetData('PNG')
  $file = [IO.File]::Create($out); $stream.CopyTo($file); $file.Close()
  'image'
} elseif ([Windows.Forms.Clipboard]::ContainsImage()) {
  [Windows.Forms.Clipboard]::GetImage().Save($out, [Drawing.Imaging.ImageFormat]::Png)
  'image'
} elseif ([Windows.Forms.Clipboard]::ContainsFileDropList()) {
  foreach ($f in [Windows.Forms.Clipboard]::GetFileDropList()) { 'file:' + $f }
} else { 'empty' }
`;

/**
 * Reads an image from the system clipboard.
 * @param {{platform?: string, exec?: typeof run, tmpDir?: string}} [opts]  exec is injectable for tests
 * @returns {Promise<{file: string, temporary: boolean}[]>} image files (a temporary PNG, or files copied in a file manager)
 */
export async function readClipboardImages({ platform = process.platform, exec = run, tmpDir = os.tmpdir() } = {}) {
  const out = path.join(tmpDir, `pab-clipboard-${process.pid}-${Date.now()}.png`);
  const fail = (why) => new ReferenceImageError("CLIPBOARD_EMPTY", `No image on the clipboard${why ? ` (${why})` : ""}. Copy the image (or the image file) first, then try again.`);
  const exists = () => fs.stat(out).then((s) => s.size > 0, () => false);
  try {
    if (platform === "win32") {
      const stdout = await exec("powershell.exe", ["-NoProfile", "-NonInteractive", "-STA", "-Command", WINDOWS_CLIPBOARD_SCRIPT], { env: { ...process.env, PAB_CLIPBOARD_OUT: out } });
      const lines = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.includes("image") && (await exists())) return [{ file: out, temporary: true }];
      const files = lines.filter((l) => l.startsWith("file:")).map((l) => l.slice(5)).filter((f) => IMAGE_EXTS.has(path.extname(f).toLowerCase()));
      if (files.length) return files.map((file) => ({ file, temporary: false }));
      throw fail(lines.some((l) => l.startsWith("file:")) ? "the copied files are not images" : "");
    }
    if (platform === "darwin") {
      await exec("osascript", ["-e", `set f to open for access POSIX file ${JSON.stringify(out)} with write permission`, "-e", "write (the clipboard as «class PNGf») to f", "-e", "close access f"]);
      if (await exists()) return [{ file: out, temporary: true }];
      throw fail("");
    }
    // Linux: Wayland first, then X11
    for (const [cmd, args] of [["wl-paste", ["--no-newline", "--type", "image/png"]], ["xclip", ["-selection", "clipboard", "-t", "image/png", "-o"]]]) {
      try {
        const buf = await new Promise((resolve, reject) => {
          execFile(cmd, args, { encoding: "buffer", timeout: 15_000, maxBuffer: 50 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(stdout)));
        });
        if (buf.length) { await fs.writeFile(out, buf); return [{ file: out, temporary: true }]; }
      } catch {}
    }
    throw fail("install wl-clipboard or xclip");
  } catch (e) {
    if (e instanceof ReferenceImageError) throw e;
    throw fail(e.stderr?.trim().split("\n").pop() || e.message);
  }
}

/**
 * @param {{reference_images?: string[], reference_images_base64?: {data: string, mime_type?: string, name?: string}[], reference_image_urls?: string[]}} args
 * @param {{outputDir?: string, home?: string, env?: NodeJS.ProcessEnv, now?: number,
 *   clipboard?: typeof readClipboardImages, fetchImpl?: typeof fetch}} [ctx]
 * @returns {Promise<{images: {base64: string, mimeType: string, name: string}[], notes: string[]}>}
 *   notes: what PAB picked on the caller's behalf (shown to Claude so it can tell the user)
 */
export async function resolveReferences(args, ctx = {}) {
  const paths = args.reference_images || [];
  const inline = args.reference_images_base64 || [];
  const urls = args.reference_image_urls || [];
  const total = paths.length + inline.length + urls.length;
  if (total > MAX_REFERENCES) throw new ReferenceImageError("BAD_REFERENCE", `Too many reference images (${total}); the limit is ${MAX_REFERENCES}.`);
  if (!total) return { images: [], notes: [] };

  const env = ctx.env || process.env;
  const home = ctx.home || os.homedir();
  const searchDirs = await referenceSearchDirs({ home, outputDir: ctx.outputDir, env });
  const images = [];
  const notes = [];
  let recentList = null;
  let recentUsed = 0;

  for (const raw of paths) {
    const ref = String(raw).trim();
    const keyword = ref.toLowerCase();
    if (keyword === "clipboard") {
      const files = await (ctx.clipboard || readClipboardImages)();
      for (const f of files) {
        try {
          const img = await readReference(f.file);
          images.push({ ...img, name: f.temporary ? "clipboard.png" : img.name });
        } finally {
          if (f.temporary) await fs.rm(f.file, { force: true });
        }
      }
      notes.push(files[0]?.temporary ? "Used the image on the clipboard." : `Used the file(s) copied to the clipboard: ${files.map((f) => f.file).join(", ")}.`);
      continue;
    }
    const m = /^(recent|latest|newest)(?::(\d+))?$/.exec(keyword);
    if (m) {
      recentList ??= await newestImages(await recentDirs({ home, env }), { now: ctx.now, exclude: ctx.outputDir ? [ctx.outputDir] : [] });
      const count = Math.max(1, Math.min(Number(m[2] || 1), MAX_REFERENCES));
      const picked = recentList.slice(recentUsed, recentUsed + count);
      recentUsed += picked.length;
      if (picked.length < count) {
        throw new ReferenceImageError("REFERENCE_NOT_FOUND",
          `No ${recentUsed ? "more " : ""}images saved in the last 24 hours in Downloads, Desktop, Pictures, Screenshots or OneDrive Pictures. ` +
          `Save the image there, copy it and use "clipboard", or pass its path.`);
      }
      for (const p of picked) {
        images.push(await readReference(p.file));
        const mins = Math.max(0, Math.round(((ctx.now ?? Date.now()) - p.mtime) / 60000));
        notes.push(`Used the newest image: ${p.file} (saved ${mins < 1 ? "just now" : `${mins} min ago`}).`);
      }
      continue;
    }
    if (/^https?:\/\//i.test(ref)) {
      images.push(await fetchReference(ref, images.length, { fetchImpl: ctx.fetchImpl }));
      continue;
    }
    const img = await readReference(ref, { searchDirs });
    if (img.foundAt) notes.push(`${ref} doesn't exist; used ${img.foundAt} (same file name).`);
    images.push(img);
  }
  for (const [i, url] of urls.entries()) images.push(await fetchReference(url, i, { fetchImpl: ctx.fetchImpl }));
  for (const [i, item] of inline.entries()) images.push(decodeReference(item, i));
  return { images: images.map(({ base64, mimeType, name }) => ({ base64, mimeType, name })), notes };
}
