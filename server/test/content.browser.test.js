// Runs extension/content.js in real Chromium against small simulated versions of each provider's page,
// with chrome.runtime mocked. Proves the shared automation flow (type, attach, send, wait, capture)
// works with every provider's selectors. Skipped when Playwright's Chromium isn't installed
// (install it with: npx playwright install chromium).
import { test, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EXTENSION_DIR } from "../scripts/extension-providers.js";
import { TINY_PNG } from "./helpers.js";
import { imageInfo } from "../src/images.js";

let chromium = null;
try {
  ({ chromium } = await import("playwright"));
} catch {}

const providersSrc = fs.readFileSync(path.join(EXTENSION_DIR, "providers.js"), "utf8");
const contentSrc = fs.readFileSync(path.join(EXTENSION_DIR, "content.js"), "utf8");
const pageHookSrc = fs.readFileSync(path.join(EXTENSION_DIR, "page-hook.js"), "utf8");

// A fake site: initial HTML, plus a script that answers a sent prompt with generated image(s).
// `IMG`/`IMG2` are 512x384 / 400x384 PNG data URLs (what the page displays), `FULL` is 2048x1536
// (what a "download full size" button saves); `addPreview()` shows an attachment chip.
// `saveViaLink(url, how)` is how sites save a file: a temporary <a download> clicked with
// a.click() ("click") or a synthetic MouseEvent on an attached link ("dispatch").
const SITES = {
  gemini: {
    url: "https://gemini.google.com/app",
    html: `<input-area-v2><rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
           <div class="previews"></div><button class="send-button">Send</button></input-area-v2><div id="chat"></div>`,
    script: `
      const editor = document.querySelector(".ql-editor");
      editor.addEventListener("paste", (e) => { for (const f of e.clipboardData.files) addPreview("uploader-file-preview", f.name); });
      document.querySelector(".send-button").onclick = () => {
        const r = document.createElement("model-response"); r.innerHTML = "Gemini said <p>Here you go</p>"; chat.append(r);
        const stop = document.createElement("button"); stop.setAttribute("aria-label", "Stop response"); document.body.append(stop);
        setTimeout(() => {
          r.insertAdjacentHTML("beforeend", '<generated-image><img src="' + IMG + '"><button data-test-id="download-generated-image-button">Download full size image</button></generated-image>');
          r.querySelector("generated-image button").onclick = async () => saveViaLink(URL.createObjectURL(await (await fetch(FULL)).blob()), "click");
          stop.remove();
        }, 800);
      };`,
    expect: { count: 1, method: "download", width: 2048, text: "Here you go" },
  },
  chatgpt: {
    url: "https://chatgpt.com/",
    html: `<form><div id="prompt-textarea" class="ProseMirror" contenteditable="true"></div>
           <button data-testid="send-button">Send</button></form><main id="chat"></main>`,
    script: `
      document.querySelector("#prompt-textarea").addEventListener("paste", (e) => { for (const f of e.clipboardData.files) addPreview("div", f.name, "data-testid", "attachment-tile"); });
      document.querySelector("[data-testid=send-button]").onclick = (e) => {
        e.preventDefault();
        const prompt = document.querySelector("#prompt-textarea").innerText;
        chat.insertAdjacentHTML("beforeend", '<article data-turn="user">' + prompt + "</article>");
        const a = document.createElement("article"); a.setAttribute("data-turn", "assistant");
        a.innerHTML = "<div data-message-author-role='assistant'>ChatGPT said: Image created</div>"; chat.append(a);
        const stop = document.createElement("button"); stop.setAttribute("data-testid", "stop-button"); document.body.append(stop);
        setTimeout(() => { a.insertAdjacentHTML("beforeend", '<img alt="Generated image: lighthouse" src="' + IMG + '">'); stop.remove(); }, 800);
      };`,
    expect: { count: 1, method: "original", text: "Image created" },
  },
  copilot: {
    url: "https://copilot.microsoft.com/",
    // ignores pasted files: PAB must fall back to the file input
    html: `<textarea id="userInput"></textarea><input type="file" multiple hidden>
           <button data-testid="submit-button">Submit</button><div id="chat"></div>`,
    script: `
      document.querySelector("input[type=file]").addEventListener("change", (e) => { for (const f of e.target.files) addPreview("div", f.name, "data-testid", "attachment-preview"); });
      document.querySelector("[data-testid=submit-button]").onclick = () => {
        if (!document.querySelector("#userInput").value) return;
        const a = document.createElement("div"); a.setAttribute("data-content", "ai-message"); a.textContent = "Copilot said: Here is your image"; chat.append(a);
        setTimeout(() => {
          a.insertAdjacentHTML("beforeend", '<figure><img alt="generated image" src="' + IMG + '"><button aria-label="Download">Download</button></figure>');
          a.querySelector("figure button").onclick = () => saveViaLink(FULL, "dispatch");
        }, 600);
      };`,
    expect: { count: 1, method: "download", width: 2048, text: "Here is your image" },
  },
  grok: {
    url: "https://grok.com/",
    html: `<form><textarea aria-label="Ask Grok anything"></textarea><input type="file" hidden>
           <button type="submit" aria-label="Submit">Go</button></form><div id="chat"></div>`,
    script: `
      document.querySelector("textarea").addEventListener("paste", (e) => { for (const f of e.clipboardData.files) addPreview("div", f.name, "data-testid", "attachment"); });
      document.querySelector("form").onsubmit = (e) => {
        e.preventDefault();
        chat.insertAdjacentHTML("beforeend", '<div id="response-u1" class="items-end"><div class="message-bubble">prompt</div></div>');
        const a = document.createElement("div"); a.id = "response-a1"; a.className = "items-start"; a.innerHTML = '<div class="message-bubble">Here are two</div>'; chat.append(a);
        setTimeout(() => a.insertAdjacentHTML("beforeend", '<img alt="image 1" src="' + IMG + '"><img alt="image 2" src="' + IMG2 + '">'), 600);
      };`,
    expect: { count: 2, method: "original", text: "Here are two" },
  },
};

async function openSite(browser, site) {
  const page = await browser.newPage();
  await page.route("**/*", (route) => route.fulfill({ status: 200, contentType: "text/html", body: `<!doctype html><html><body>${site.html}</body></html>` }));
  // extra responses, e.g. a full-size image on the provider's CDN: { "https://cdn/**": { contentType, body } }
  for (const [pattern, res] of Object.entries(site.routes || {})) {
    await page.route(pattern, (route) => route.fulfill({ status: 200, headers: { "access-control-allow-origin": new URL(site.url).origin, "access-control-allow-credentials": "true" }, ...res }));
  }
  await page.goto(site.url);
  page.downloads = 0;
  page.on("download", () => page.downloads++);
  await page.evaluate(({ before, script, pageHookSrc, providersSrc, contentSrc }) => {
    if (before) new Function(before)(); // browser features the site uses, set up before the hook loads
    new Function(pageHookSrc)(); // MAIN-world hook, loaded by the manifest at document_start
    const canvas = document.createElement("canvas");
    canvas.height = 384;
    canvas.width = 512; window.IMG = canvas.toDataURL("image/png");
    canvas.width = 400; window.IMG2 = canvas.toDataURL("image/png");
    canvas.width = 2048; canvas.height = 1536; window.FULL = canvas.toDataURL("image/png");
    window.saveViaLink = (href, how) => {
      const a = document.createElement("a");
      a.href = href;
      a.download = "Generated_Image.png";
      if (how === "click") return a.click();
      document.body.append(a);
      a.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
      a.remove();
    };
    // attachments show in the composer, as on the real sites
    window.addPreview = (tag, name, attr, value) => {
      const el = document.createElement(tag);
      if (attr) el.setAttribute(attr, value);
      el.textContent = name;
      (document.querySelector("input-area-v2, form") || document.body).prepend(el);
    };
    new Function(script)();

    window.__progress = [];
    let listener;
    window.chrome = {
      runtime: {
        sendMessage: async (m) => {
          if (m.type === "progress") window.__progress.push(m.stage);
          // what the service worker's download fallback answers (window.__captureDownload lets a site change it)
          if (m.type === "captureDownload") {
            if (!window.__captureDownload) return { error: "no download in the simulated site" };
            await new Promise((r) => setTimeout(r, 1500)); // after the site has fetched and saved the file
            return window.__captureDownload;
          }
          return {};
        },
        onMessage: { addListener: (fn) => { listener = fn; } },
      },
    };
    new Function(providersSrc)();
    new Function(contentSrc)();
    window.__send = (msg) => new Promise((resolve) => listener(msg, {}, resolve));
  }, { before: site.before || "", script: site.script, pageHookSrc, providersSrc, contentSrc });
  return page;
}

// PAB_CHROMIUM: use an installed Chromium when Playwright's own build is missing
const browser = chromium ? await chromium.launch({ executablePath: process.env.PAB_CHROMIUM || undefined }).catch(() => null) : null;
const skip = browser ? false : "Playwright Chromium is not installed";
after(() => browser?.close());

for (const [id, site] of Object.entries(SITES)) {
  test(`${id}: generates from a prompt with a reference image`, { skip, timeout: 60_000 }, async () => {
    const page = await openSite(browser, site);
    try {
      const res = await page.evaluate((png) => window.__send({
        type: "generate", jobId: "j1", text: "Generate an image: a lighthouse",
        images: [{ base64: png, mimeType: "image/png", name: "ref.png" }], fullSize: "download", timeout: 60_000,
      }), TINY_PNG);
      assert.equal(res.ok, true, res.error);
      assert.equal(res.result.images.length, site.expect.count);
      for (const img of res.result.images) {
        assert.equal(img.method, site.expect.method);
        assert.equal(img.mimeType, "image/png");
        assert.ok(img.base64.length > 1000);
        if (site.expect.width) assert.equal(imageInfo(Buffer.from(img.base64, "base64")).width, site.expect.width, "full-size image");
      }
      assert.equal(page.downloads, 0, "no browser download (and so no Save As dialog) was started");
      assert.equal(res.result.text, site.expect.text);
      const progress = await page.evaluate(() => window.__progress);
      assert.ok(progress.includes("Attaching 1 reference image(s)"));
      assert.ok(progress.some((s) => s.endsWith("is generating")));

      const diag = await page.evaluate(() => window.__send({ type: "diagnose" }));
      assert.equal(diag.ok, true);
      assert.equal(diag.result.provider, id);
      assert.equal(diag.result.signedIn, true);
      assert.equal(diag.result.lastResponse.images.length, site.expect.count);
    } finally {
      await page.close();
    }
  });
}

test("reports a missing prompt box with a sign-in hint", { skip, timeout: 60_000 }, async () => {
  const page = await openSite(browser, { url: "https://chatgpt.com/", html: `<button data-testid="login-button">Log in</button>`, script: "" });
  try {
    const res = await page.evaluate(() => {
      // shorten the 30 s wait for the prompt box
      const realNow = Date.now;
      let offset = 0;
      Date.now = () => realNow() + (offset += 5000);
      return window.__send({ type: "generate", jobId: "j2", text: "x", images: [] });
    });
    assert.equal(res.ok, false);
    assert.match(res.error, /Couldn't find ChatGPT's prompt box/);
    assert.match(res.error, /signed out/);
  } finally {
    await page.close();
  }
});

// Gemini's UI as seen live on 2026-12-01: pasted files are ignored, there is no file input until the
// "Upload & tools" menu opens, previews go in .attachment-preview-wrapper, and an idle (hidden)
// [role=progressbar] is always in the page. A sent message in the history also shows a preview.
const GEMINI_NEW_UI = {
  url: "https://gemini.google.com/app",
  html: `<div id="chat"><div class="user-query"><div class="file-preview-container">old.png</div></div></div>
         <input-area-v2><div class="attachment-preview-wrapper"></div>
           <div class="leading-actions-wrapper"><button aria-label="Upload & tools">+</button></div>
           <rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
           <div role="progressbar" style="display:none"></div>
           <button class="send-button" aria-label="Send message">Send</button></input-area-v2>`,
  script: `
    const area = document.querySelector("input-area-v2");
    window.__menuOpened = 0;
    document.querySelector('[aria-label="Upload & tools"]').onclick = () => {
      window.__menuOpened++;
      if (document.querySelector("input.hidden-file-input")) return;
      for (const accept of [".pdf,.txt", "image/*"]) {
        const input = document.createElement("input");
        input.type = "file"; input.className = "hidden-file-input"; input.accept = accept;
        input.onchange = () => {
          if (window.REJECT_UPLOADS) return;
          for (const f of input.files) {
            const chip = document.createElement("uploader-file-preview");
            chip.innerHTML = f.name + '<button aria-label="Remove file ' + f.name + '">x</button>';
            chip.querySelector("button").onclick = () => chip.remove();
            area.querySelector(".attachment-preview-wrapper").append(chip);
          }
        };
        document.body.append(input);
      }
    };
    document.querySelector(".send-button").onclick = () => {
      window.__sentText = document.querySelector(".ql-editor").innerText;
      window.__sentFiles = area.querySelectorAll("uploader-file-preview").length;
      const r = document.createElement("model-response"); r.innerHTML = "Gemini said <p>Edited</p>"; chat.append(r);
      const stop = document.createElement("button"); stop.setAttribute("aria-label", "Stop response"); stop.onclick = () => { window.__stopped = true; stop.remove(); };
      document.body.append(stop);
      window.__finish = () => {
        r.insertAdjacentHTML("beforeend", '<generated-image><img src="' + IMG + '"><button data-test-id="download-generated-image-button">Download</button></generated-image>');
        r.querySelector("generated-image button").onclick = async () => saveViaLink(URL.createObjectURL(await (await fetch(FULL)).blob()), "click");
        stop.remove();
      };
      if (!window.HOLD) setTimeout(window.__finish, 800);
    };`,
};

const refImage = (png) => [{ base64: png, mimeType: "image/png", name: "ref.png" }];

test("gemini (new UI): attaches through the upload menu, ignores the idle progressbar and history previews", { skip, timeout: 60_000 }, async () => {
  const page = await openSite(browser, GEMINI_NEW_UI);
  try {
    await page.evaluate(() => { document.querySelector(".ql-editor").innerHTML = "<p>left over from a failed job</p>"; });
    const t0 = Date.now();
    const res = await page.evaluate((images) => window.__send({ type: "generate", jobId: "g1", text: "Make the sky purple", images, fullSize: "download", timeout: 60_000 }), refImage(TINY_PNG));
    assert.equal(res.ok, true, res.error);
    assert.ok(Date.now() - t0 < 30_000, "no 45 s wait on the hidden progressbar");
    assert.equal(res.result.images[0].method, "download");
    const sent = await page.evaluate(() => ({ text: window.__sentText, files: window.__sentFiles, menu: window.__menuOpened }));
    assert.equal(sent.text.trim(), "Make the sky purple", "old prompt text was cleared first");
    assert.equal(sent.files, 1);
    assert.equal(sent.menu, 1);
  } finally {
    await page.close();
  }
});

test("a failed upload leaves the prompt box empty", { skip, timeout: 60_000 }, async () => {
  const page = await openSite(browser, GEMINI_NEW_UI);
  try {
    await page.evaluate(() => { window.REJECT_UPLOADS = true; });
    const res = await page.evaluate((images) => window.__send({ type: "generate", jobId: "g2", text: "x", images, timeout: 60_000 }), refImage(TINY_PNG));
    assert.equal(res.ok, false);
    assert.match(res.error, /didn't accept the reference image\(s\) \(tried paste, file input, drop\)/);
    const left = await page.evaluate(() => document.querySelector(".ql-editor").innerText.trim());
    assert.equal(left, "");
  } finally {
    await page.close();
  }
});

test("cancel stops a running job and the site's generation", { skip, timeout: 60_000 }, async () => {
  const page = await openSite(browser, GEMINI_NEW_UI);
  try {
    await page.evaluate(() => { window.HOLD = true; });
    const pending = page.evaluate(() => window.__send({ type: "generate", jobId: "g3", text: "a cat", images: [], timeout: 60_000 }));
    await page.waitForFunction(() => window.__progress.some((s) => s.endsWith("is generating")));
    const cancel = await page.evaluate(() => window.__send({ type: "cancel", jobId: "g3" }));
    assert.deepEqual(cancel, { ok: true, result: { running: true } });
    const res = await pending;
    assert.equal(res.ok, false);
    assert.equal(res.code, "CANCELLED");
    assert.equal(await page.evaluate(() => window.__stopped), true, "clicked the site's stop button");
    // the tab is free again
    await page.evaluate(() => { window.HOLD = false; });
    const again = await page.evaluate(() => window.__send({ type: "generate", jobId: "g4", text: "a dog", images: [], timeout: 60_000 }));
    assert.equal(again.ok, true, again.error);
  } finally {
    await page.close();
  }
});

test("resume waits for the reply in the reloaded chat without sending again", { skip, timeout: 60_000 }, async () => {
  const page = await openSite(browser, GEMINI_NEW_UI);
  try {
    await page.evaluate(() => {
      chat.insertAdjacentHTML("beforeend", '<model-response>Gemini said <p>Done</p><generated-image><img src="' + IMG + '"></generated-image></model-response>');
    });
    const res = await page.evaluate(() => window.__send({ type: "generate", jobId: "g5", text: "ignored", images: [], fullSize: "off", resume: true, timeout: 60_000 }));
    assert.equal(res.ok, true, res.error);
    assert.equal(res.result.images.length, 1);
    assert.equal(await page.evaluate(() => window.__sentText), undefined, "nothing was sent");
  } finally {
    await page.close();
  }
});

// How the real Gemini saves "Download full size image" (seen in its code on 2026-12-02): fetch the
// full-size file into a Blob, then hand it to Google's SafeDownloader, which either opens
// showSaveFilePicker or posts the Blob to a hidden sandboxed iframe that clicks an <a download>.
// Neither goes through an <a download> in the page, so PAB 2.3.0 missed both: the browser showed
// its Save As dialog (or downloads panel) and the job fell back to the displayed copy.

/** A PNG header for a 2048x1536 image (PAB sizes images from their header). */
function pngHeader(width, height) {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write("IHDR", 4, "latin1");
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr.set([8, 6, 0, 0, 0], 16);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, Buffer.alloc(64)]);
}

const FULL_URL = "https://lh3.googleusercontent.com/gg-dl/full-size-image=d";

/** Gemini page whose download button saves with `save(blob, name)`, defined by each test. */
const geminiSaving = (save, before = "") => ({
  url: "https://gemini.google.com/app",
  before,
  routes: { "https://lh3.googleusercontent.com/**": { contentType: "image/png", body: pngHeader(2048, 1536) } },
  html: SITES.gemini.html,
  script: `
    const save = ${save};
    document.querySelector(".send-button").onclick = () => {
      const r = document.createElement("model-response"); r.innerHTML = "Gemini said <p>Here you go</p>"; chat.append(r);
      setTimeout(() => {
        r.insertAdjacentHTML("beforeend", '<generated-image><img src="' + IMG + '"><button data-test-id="download-generated-image-button">Download full size image</button></generated-image>');
        r.querySelector("generated-image button").onclick = async () => {
          const res = await fetch("${FULL_URL}", { credentials: "include" });
          window.__saved = await save(await res.blob(), "Gemini_Generated_Image.png");
        };
      }, 300);
    };`,
});

async function generateFullSize(site) {
  const page = await openSite(browser, site);
  try {
    const res = await page.evaluate(() => window.__send({ type: "generate", jobId: "d1", text: "a lighthouse", images: [], fullSize: "download", timeout: 60_000 }));
    assert.equal(res.ok, true, res.error);
    const [img] = res.result.images;
    assert.equal(img.method, "download");
    assert.equal(imageInfo(Buffer.from(img.base64, "base64")).width, 2048, "full-size image, not the displayed copy");
    assert.equal(page.downloads, 0, "no browser download (and so no Save As dialog or downloads panel)");
    return { page, saved: await page.evaluate(() => window.__saved) };
  } catch (e) {
    await page.close();
    throw e;
  }
}

test("gemini: takes the Blob that SafeDownloader posts to its sandboxed iframe", { skip, timeout: 60_000 }, async () => {
  // the iframe would click an <a download> in its own (opaque) origin, out of the page hook's reach
  const { page, saved } = await generateFullSize(geminiSaving(`async (blob, filename) => {
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts allow-downloads");
    frame.srcdoc = "<script>window.onmessage = (e) => { const port = e.ports[0]; port.onmessage = (m) => { const f = new Function(...m.data.paramNames, m.data.code); f(...m.data.values); m.ports[0].postMessage({ result: 'frame' }); }; }<\/script>";
    document.body.append(frame);
    await new Promise((r) => frame.onload = r);
    const channel = new MessageChannel();
    frame.contentWindow.postMessage("init", "*", [channel.port2]);
    const reply = new MessageChannel();
    const answered = new Promise((r) => reply.port1.onmessage = (m) => r(m.data.result));
    channel.port1.postMessage({
      code: 'var url=URL.createObjectURL(blob);var a=document.createElement("a");a.href=url;a.download=filename;document.body.appendChild(a);a.click();',
      paramNames: ["blob", "filename"], values: [blob, filename],
    }, [reply.port2]);
    return answered;
  }`));
  try {
    assert.equal(saved, null, "the site got the normal 'done' answer from PAB, not from the frame");
  } finally {
    await page.close();
  }
});

test("gemini: takes the file written through showSaveFilePicker without opening the dialog", { skip, timeout: 60_000 }, async () => {
  const { page, saved } = await generateFullSize(geminiSaving(`async (blob, suggestedName) => {
    const handle = await window.showSaveFilePicker({ suggestedName });
    const w = await handle.createWritable();
    await w.write(blob);
    await w.close();
    return "written";
  }`, `window.showSaveFilePicker = async () => { window.__dialogOpened = true; throw new DOMException("user aborted", "AbortError"); };`));
  try {
    assert.equal(saved, "written");
    assert.equal(await page.evaluate(() => window.__dialogOpened), undefined, "the system Save As dialog was not opened");
  } finally {
    await page.close();
  }
});

test("gemini: falls back to the full-size image the page fetched when the save can't be taken over", { skip, timeout: 60_000 }, async () => {
  // a save path neither layer knows: the service worker reports an unreadable blob from another origin
  const site = geminiSaving(`async () => "nothing"`);
  site.script += `
    window.__captureDownload = { url: "blob:null/1234", mime: "image/png" };`;
  const { page } = await generateFullSize(site);
  await page.close();
});
