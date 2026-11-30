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
    html: `<rich-textarea><div class="ql-editor" contenteditable="true"></div></rich-textarea>
           <div class="previews"></div><button class="send-button">Send</button><div id="chat"></div>`,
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
  await page.goto(site.url);
  page.downloads = 0;
  page.on("download", () => page.downloads++);
  await page.evaluate(({ script, pageHookSrc, providersSrc, contentSrc }) => {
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
    window.addPreview = (tag, name, attr, value) => {
      const el = document.createElement(tag);
      if (attr) el.setAttribute(attr, value);
      el.textContent = name;
      document.body.prepend(el);
    };
    new Function(script)();

    window.__progress = [];
    let listener;
    window.chrome = {
      runtime: {
        sendMessage: async (m) => {
          if (m.type === "progress") window.__progress.push(m.stage);
          if (m.type === "captureDownload") return { error: "no download in the simulated site" };
          return {};
        },
        onMessage: { addListener: (fn) => { listener = fn; } },
      },
    };
    new Function(providersSrc)();
    new Function(contentSrc)();
    window.__send = (msg) => new Promise((resolve) => listener(msg, {}, resolve));
  }, { script: site.script, pageHookSrc, providersSrc, contentSrc });
  return page;
}

const browser = chromium ? await chromium.launch().catch(() => null) : null;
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
