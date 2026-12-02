import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveReferences, readClipboardImages } from "../src/references.js";
import { TINY_PNG } from "./helpers.js";

const png = Buffer.from(TINY_PNG, "base64");

async function fakeHome() {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "pab-refs-"));
  for (const d of ["Downloads", "Desktop", path.join("Pictures", "Screenshots"), path.join("Pictures", "pab")]) {
    await fs.mkdir(path.join(home, d), { recursive: true });
  }
  return home;
}
async function saveAt(file, minutesAgo) {
  await fs.writeFile(file, png);
  const t = new Date(Date.now() - minutesAgo * 60_000);
  await fs.utimes(file, t, t);
}

test('"recent" picks the newest saved images and skips PAB\'s own output folder', async () => {
  const home = await fakeHome();
  await saveAt(path.join(home, "Downloads", "older.png"), 30);
  await saveAt(path.join(home, "Pictures", "Screenshots", "Screenshot 1.png"), 2);
  await saveAt(path.join(home, "Pictures", "pab", "generated.png"), 0);
  await saveAt(path.join(home, "Desktop", "ancient.png"), 3 * 24 * 60);

  const one = await resolveReferences({ reference_images: ["recent"] }, { home, env: {}, outputDir: path.join(home, "Pictures", "pab") });
  assert.equal(one.images.length, 1);
  assert.match(one.notes[0], /Screenshot 1\.png \(saved 2 min ago\)/);

  const two = await resolveReferences({ reference_images: ["recent:2"] }, { home, env: {}, outputDir: path.join(home, "Pictures", "pab") });
  assert.deepEqual(two.notes.map((n) => path.basename(n.split(" (")[0])), ["Screenshot 1.png", "older.png"]);

  await assert.rejects(
    resolveReferences({ reference_images: ["recent:3"] }, { home, env: {}, outputDir: path.join(home, "Pictures", "pab") }),
    (e) => e.code === "REFERENCE_NOT_FOUND" && /last 24 hours/.test(e.message)
  );
});

test('"clipboard" uses the clipboard reader and cleans up its temporary file', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pab-clip-"));
  const file = path.join(tmp, "clip.png");
  await fs.writeFile(file, png);
  const res = await resolveReferences({ reference_images: ["clipboard"] }, { home: tmp, env: {}, clipboard: async () => [{ file, temporary: true }] });
  assert.equal(res.images[0].name, "clipboard.png");
  assert.equal(res.images[0].base64, TINY_PNG);
  await assert.rejects(fs.stat(file), "temporary file removed");
});

test("Windows clipboard: image, copied image files, or a clear error", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "pab-clip-"));
  const image = await readClipboardImages({
    platform: "win32", tmpDir,
    exec: async (cmd, args, opts) => {
      assert.equal(cmd, "powershell.exe");
      assert.ok(args.includes("-STA"));
      await fs.writeFile(opts.env.PAB_CLIPBOARD_OUT, png);
      return "image\r\n";
    },
  });
  assert.equal(image[0].temporary, true);

  const files = await readClipboardImages({ platform: "win32", tmpDir, exec: async () => "file:C:\\Users\\me\\a.png\r\nfile:C:\\Users\\me\\notes.txt\r\n" });
  assert.deepEqual(files, [{ file: "C:\\Users\\me\\a.png", temporary: false }]);

  await assert.rejects(readClipboardImages({ platform: "win32", tmpDir, exec: async () => "empty\r\n" }), (e) => e.code === "CLIPBOARD_EMPTY");
});

test("URLs, base64 and paths combine; the total is capped", async () => {
  const home = await fakeHome();
  await saveAt(path.join(home, "Downloads", "cat.png"), 1);
  const fetchImpl = async () => new Response(png, { headers: { "content-type": "image/png" } });
  const res = await resolveReferences({
    reference_images: ["cat.png", "https://example.com/x/dog.png"],
    reference_image_urls: ["https://example.com/bird.png"],
    reference_images_base64: [{ data: TINY_PNG }],
  }, { home, env: {}, fetchImpl });
  assert.deepEqual(res.images.map((i) => i.name), ["cat.png", "dog.png", "bird.png", "reference-1.png"]);
  assert.match(res.notes[0], /used .*Downloads.*cat\.png/);

  await assert.rejects(resolveReferences({ reference_images: Array(6).fill("a.png"), reference_image_urls: Array(5).fill("https://e.com/a.png") }, { home }), /Too many/);
});
