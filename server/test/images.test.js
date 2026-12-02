import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { imageInfo, extensionFor, readReference, referenceSearchDirs, nameScore, decodeReference } from "../src/images.js";
import { TINY_PNG } from "./helpers.js";

function png(w, h) {
  const b = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(b, 0);
  b.write("IHDR", 12, "ascii");
  b.writeUInt32BE(w, 16);
  b.writeUInt32BE(h, 20);
  return b;
}

function jpeg(w, h) {
  // SOI, APP0 (16 bytes), SOF0
  const app0 = Buffer.from([0xff, 0xe0, 0x00, 0x10, ...Buffer.from("JFIF\0"), 1, 1, 0, 0, 1, 0, 1, 0, 0]);
  const sof = Buffer.alloc(19);
  sof.writeUInt16BE(0xffc0, 0);
  sof.writeUInt16BE(17, 2);
  sof[4] = 8;
  sof.writeUInt16BE(h, 5);
  sof.writeUInt16BE(w, 7);
  return Buffer.concat([Buffer.from([0xff, 0xd8]), app0, sof]);
}

function webpVP8X(w, h) {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "ascii");
  b.write("WEBP", 8, "ascii");
  b.write("VP8X", 12, "ascii");
  b.writeUIntLE(w - 1, 24, 3);
  b.writeUIntLE(h - 1, 27, 3);
  return b;
}

function webpVP8L(w, h) {
  const b = Buffer.alloc(30);
  b.write("RIFF", 0, "ascii");
  b.write("WEBP", 8, "ascii");
  b.write("VP8L", 12, "ascii");
  b[20] = 0x2f;
  b.writeUInt32LE(((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14), 21);
  return b;
}

test("reads PNG size", () => {
  assert.deepEqual(imageInfo(png(2048, 1536)), { format: "png", width: 2048, height: 1536 });
  assert.deepEqual(imageInfo(Buffer.from(TINY_PNG, "base64")), { format: "png", width: 1, height: 1 });
});

test("reads JPEG size past APP segments", () => {
  assert.deepEqual(imageInfo(jpeg(1920, 1080)), { format: "jpeg", width: 1920, height: 1080 });
});

test("reads WebP (VP8X and VP8L) size", () => {
  assert.deepEqual(imageInfo(webpVP8X(4096, 4096)), { format: "webp", width: 4096, height: 4096 });
  assert.deepEqual(imageInfo(webpVP8L(1024, 768)), { format: "webp", width: 1024, height: 768 });
});

test("returns null for unknown or truncated data", () => {
  assert.equal(imageInfo(Buffer.from("not an image at all")), null);
  assert.equal(imageInfo(Buffer.alloc(4)), null);
  assert.equal(imageInfo("string"), null);
});

test("extension prefers sniffed format over MIME", () => {
  assert.equal(extensionFor({ format: "webp" }, "image/png"), "webp");
  assert.equal(extensionFor(null, "image/jpeg"), "jpg");
  assert.equal(extensionFor(null, "application/octet-stream"), "png");
});

test("readReference loads supported files and rejects others", async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "gb-"));
  const good = path.join(dir, "ref.png");
  await fs.writeFile(good, Buffer.from(TINY_PNG, "base64"));
  const ref = await readReference(good);
  assert.equal(ref.mimeType, "image/png");
  assert.equal(ref.name, "ref.png");
  assert.equal(ref.base64, TINY_PNG);

  await assert.rejects(readReference(path.join(dir, "notes.txt")), /Unsupported/);
  await assert.rejects(readReference(path.join(dir, "missing.png")), (e) => e.code === "REFERENCE_NOT_FOUND");
});

test("a missing reference is found by name in the usual folders, or close matches are listed", async () => {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), "pab-home-"));
  const oneDrivePab = path.join(home, "OneDrive", "Pictures", "pab");
  await fs.mkdir(oneDrivePab, { recursive: true });
  await fs.mkdir(path.join(home, "Downloads"));
  await fs.writeFile(path.join(oneDrivePab, "portrait.png"), Buffer.from(TINY_PNG, "base64"));
  await fs.writeFile(path.join(home, "Downloads", "My Portrait (1).jpg"), Buffer.from(TINY_PNG, "base64"));
  const dirs = await referenceSearchDirs({ home, env: {} });
  assert.ok(dirs.includes(oneDrivePab), "OneDrive\\Pictures\\pab is searched");

  // the case from 2026-12-01: Claude guessed Pictures\pab, the file was in OneDrive\Pictures\pab
  const ref = await readReference(path.join(home, "Pictures", "pab", "portrait.png"), { searchDirs: dirs });
  assert.equal(ref.foundAt, path.join(oneDrivePab, "portrait.png"));
  assert.equal(ref.base64, TINY_PNG);

  await assert.rejects(readReference(path.join(home, "Pictures", "my_portrait.png"), { searchDirs: dirs }), (e) => {
    assert.equal(e.code, "REFERENCE_NOT_FOUND");
    assert.match(e.message, /Similar files found/);
    assert.ok(e.message.includes(path.join(home, "Downloads", "My Portrait (1).jpg")));
    assert.match(e.message, /attached to the Claude chat/);
    return true;
  });
});

test("nameScore ranks exact, normalised and similar names", () => {
  assert.equal(nameScore("a.png", "A.PNG"), 0);
  assert.equal(nameScore("my-photo.png", "My Photo.jpg"), 1);
  assert.equal(nameScore("photo.png", "photo (2).png"), 2);
  assert.equal(nameScore("sunset.png", "sunsat.png"), 3);
  assert.equal(nameScore("cat.png", "invoice.png"), null);
});

test("decodeReference accepts base64 and data URLs and sniffs the real format", () => {
  const a = decodeReference({ data: TINY_PNG }, 0);
  assert.deepEqual([a.mimeType, a.name, a.width], ["image/png", "reference-1.png", 1]);
  const b = decodeReference({ data: `data:image/jpeg;base64,${TINY_PNG}`, name: "../../x.png" }, 1);
  assert.equal(b.mimeType, "image/png", "bytes win over the declared type");
  assert.equal(b.name, "x.png", "no path components");
  assert.throws(() => decodeReference({ data: "not base64!" }), /not valid base64/);
  assert.throws(() => decodeReference({ data: Buffer.from("hello world, not an image").toString("base64") }), /not a PNG/);
});
