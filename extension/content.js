// Gemini Bridge - content script for gemini.google.com
// Types the prompt, attaches reference images, sends it, waits for the image and captures it at full size.
(() => {
  if (window.__geminiBridgeLoaded) return;
  window.__geminiBridgeLoaded = true;

  // Built-in defaults. The server sends overrides from server/selectors.json with every request.
  const DEFAULTS = {
    input: ['rich-textarea .ql-editor[contenteditable="true"]', 'div.ql-editor[contenteditable="true"]', '[contenteditable="true"][role="textbox"]', "textarea"],
    send: ["button.send-button:not([disabled])", 'button[aria-label*="Send" i]:not([disabled])', 'button[data-test-id="send-button"]:not([disabled])'],
    stop: ['button[aria-label*="Stop" i]', "button.stop"],
    response: ["model-response", '[data-test-id="model-response"]', ".model-response"],
    responseImages: ["generated-image img", "single-image img", ".generated-image img", "img.image"],
    imageContainer: ["generated-image", "single-image", ".generated-image", ".image-container"],
    downloadButton: ['button[data-test-id="download-generated-image-button"]', 'button[aria-label*="full size" i]', 'button[aria-label*="Download" i]', '[mattooltip*="Download" i]'],
    loading: ['[role="progressbar"]', "mat-spinner", ".loading", ".image-loading", "processing-state"],
    uploadPreview: ["uploader-file-preview", '[data-test-id="file-preview"]', ".file-preview-container", ".attachment-preview img"],
  };
  let SEL = DEFAULTS;
  const useSelectors = (overrides) => { SEL = { ...DEFAULTS, ...(overrides || {}) }; };

  // ---------------- DOM helpers ----------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const safeAll = (sel, root) => { try { return root.querySelectorAll(sel); } catch { return []; } };
  const first = (list, root = document) => { for (const s of list) { const el = safeAll(s, root)[0]; if (el) return el; } return null; };
  const all = (list, root = document) => { for (const s of list) { const els = safeAll(s, root); if (els.length) return [...els]; } return []; };
  async function waitFor(fn, timeout, every = 400) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(every); }
    return null;
  }

  const responses = () => all(SEL.response);
  const srcOf = (img) => img.currentSrc || img.src || "";

  function responseImages(resp) {
    let imgs = all(SEL.responseImages, resp);
    if (!imgs.length) imgs = [...resp.querySelectorAll("img")];
    const seen = new Set();
    return imgs.filter((img) => {
      const src = srcOf(img);
      if (!src || seen.has(src)) return false;
      seen.add(src);
      return img.complete && img.naturalWidth >= 256 && img.naturalHeight >= 256;
    });
  }

  function blobToB64(blob) {
    return new Promise((res, rej) => {
      const r = new FileReader();
      r.onload = () => res(String(r.result).split(",")[1]);
      r.onerror = rej;
      r.readAsDataURL(blob);
    });
  }

  async function inlineImage(url, method) {
    const blob = await (await fetch(url)).blob();
    return { base64: await blobToB64(blob), mimeType: blob.type || "image/png", method };
  }

  function b64ToFile({ base64, mimeType, name }) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name || "reference.png", { type: mimeType });
  }

  // ---------------- composing the prompt ----------------
  async function attachImages(editor, images) {
    const before = all(SEL.uploadPreview).length;
    const dt = new DataTransfer();
    images.forEach((img) => dt.items.add(b64ToFile(img)));
    editor.focus();
    editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }));
    const shown = await waitFor(() => all(SEL.uploadPreview).length >= before + images.length, 20000);
    if (!shown) throw new Error("Gemini didn't accept the reference image(s). Check uploadPreview selectors with diagnose_gemini_page.");
    const area = editor.closest("form, .input-area, input-area-v2, .input-area-container") || document;
    await waitFor(() => !first(SEL.loading, area), 45000);
    await sleep(800);
  }

  async function setPrompt(editor, text) {
    if (editor.tagName === "TEXTAREA") {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, text);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    let ok = false;
    try { ok = document.execCommand("insertText", false, text); } catch {}
    await sleep(250);
    if (!ok || !editor.innerText.includes(text.slice(0, 20))) {
      // fallback that also works while the tab is in the background
      const p = document.createElement("p");
      p.textContent = text;
      editor.replaceChildren(p);
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: text }));
    }
    await sleep(400);
  }

  // ---------------- full-size capture ----------------
  function hover(el) {
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "mousemove"]) {
      const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, { bubbles: !type.endsWith("enter"), cancelable: true, view: window }));
    }
  }

  function findDownloadButton(img) {
    let node = img.closest(SEL.imageContainer.join(",")) || img.parentElement;
    for (let depth = 0; node && depth < 5; depth++, node = node.parentElement) {
      const btn = first(SEL.downloadButton, node);
      if (btn) return btn;
    }
    return null;
  }

  /** Clicks Gemini's own "download full size" button and intercepts the download it starts. */
  async function captureFullSize(img) {
    const container = img.closest(SEL.imageContainer.join(",")) || img.parentElement;
    hover(container);
    hover(img);
    const btn = await waitFor(() => findDownloadButton(img), 3000, 200);
    if (!btn) return null;
    const captured = chrome.runtime.sendMessage({ type: "captureDownload", timeout: 30000 });
    await sleep(150);
    btn.click();
    const r = await captured;
    if (!r?.url) return null;
    if (r.url.startsWith("blob:") || r.url.startsWith("data:")) return inlineImage(r.url, "download");
    return { url: r.url, method: "download" };
  }

  async function collect(resp, imgs, fullSize, progress) {
    const images = [];
    for (const img of imgs) {
      let out = null;
      if (fullSize === "download") {
        progress("Fetching full-size image");
        out = await captureFullSize(img).catch(() => null);
      }
      if (!out) {
        const src = srcOf(img);
        out = src.startsWith("blob:") || src.startsWith("data:") ? await inlineImage(src, "displayed") : { url: src, method: "url" };
      }
      images.push(out);
    }
    return { images, text: cleanText(resp) };
  }

  function cleanText(resp) {
    const clone = resp.cloneNode(true);
    clone.querySelectorAll("button, img, .sr-only, .cdk-visually-hidden, [aria-hidden='true']").forEach((n) => n.remove());
    return (clone.innerText || "").replace(/^\s*Gemini said\s*/i, "").replace(/\n{3,}/g, "\n\n").trim().slice(0, 1500);
  }

  // ---------------- main flow ----------------
  let busy = false;

  async function generate({ jobId, text, images, selectors, fullSize = "download" }) {
    if (busy) throw new Error("The Gemini tab is busy with another request.");
    busy = true;
    useSelectors(selectors);
    const progress = (stage) => chrome.runtime.sendMessage({ type: "progress", jobId, stage }).catch(() => {});
    try {
      const editor = await waitFor(() => first(SEL.input), 30000);
      if (!editor) throw new Error("Couldn't find Gemini's prompt box. Are you signed in at gemini.google.com? (diagnose_gemini_page can help)");

      const before = responses().length;
      if (images?.length) {
        progress(`Attaching ${images.length} reference image(s)`);
        await attachImages(editor, images);
      }
      await setPrompt(editor, text);

      progress("Sending prompt");
      const send = await waitFor(() => {
        const b = first(SEL.send);
        return b && !b.disabled && b.getAttribute("aria-disabled") !== "true" ? b : null;
      }, 30000);
      if (send) send.click();
      else editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));

      const started = await waitFor(() => responses().length > before, 60000);
      if (!started) throw new Error("Gemini didn't start answering (the prompt may not have been sent).");
      progress("Gemini is generating");

      // done = not generating, and images (or text, if Gemini refused) unchanged for a few seconds
      const end = Date.now() + 280000;
      let stable = 0, lastSig = "";
      while (Date.now() < end) {
        await sleep(1000);
        const resp = responses().at(-1);
        const imgs = responseImages(resp);
        const sig = imgs.map(srcOf).join("|") + "#" + (resp.innerText || "").length;
        const working = !!first(SEL.stop) || !!first(SEL.loading, resp);
        stable = !working && sig === lastSig ? stable + 1 : 0;
        lastSig = sig;
        if (imgs.length && stable >= 3) return await collect(resp, imgs, fullSize, progress);
        if (!imgs.length && stable >= 10) return { images: [], text: cleanText(resp) };
      }
      throw new Error("Timed out waiting for Gemini to finish the image.");
    } finally {
      busy = false;
    }
  }

  // ---------------- diagnostics ----------------
  function describe(el) {
    return {
      tag: el.tagName.toLowerCase(),
      class: String(el.className || "").slice(0, 100) || undefined,
      ariaLabel: el.getAttribute("aria-label") || undefined,
      testId: el.getAttribute("data-test-id") || undefined,
      tooltip: el.getAttribute("mattooltip") || undefined,
    };
  }
  function ancestors(el, n = 6) {
    const out = [];
    for (let p = el.parentElement; p && out.length < n; p = p.parentElement) out.push(p.tagName.toLowerCase() + (p.className ? "." + String(p.className).trim().split(/\s+/).slice(0, 2).join(".") : ""));
    return out;
  }

  function diagnose({ selectors }) {
    useSelectors(selectors);
    const matches = {};
    for (const [key, list] of Object.entries(SEL)) {
      matches[key] = list.map((s) => { try { return `${document.querySelectorAll(s).length}  ${s}`; } catch { return `invalid  ${s}`; } });
    }
    const resp = responses().at(-1);
    const imgs = resp ? [...resp.querySelectorAll("img")] : [];
    if (imgs[0]) { hover(imgs[0].parentElement); hover(imgs[0]); }
    return {
      url: location.href,
      signedIn: !document.querySelector('a[href*="accounts.google.com/ServiceLogin"]'),
      generating: !!first(SEL.stop),
      responses: responses().length,
      matches,
      lastResponse: resp && {
        text: cleanText(resp).slice(0, 300),
        images: imgs.map((i) => ({ src: srcOf(i).slice(0, 160), natural: `${i.naturalWidth}x${i.naturalHeight}`, shown: `${i.width}x${i.height}`, ancestors: ancestors(i) })),
        buttons: [...resp.querySelectorAll("button")].map(describe).slice(0, 40),
        downloadButtonFound: imgs[0] ? !!findDownloadButton(imgs[0]) : false,
      },
      downloadLikeButtonsOnPage: [...document.querySelectorAll("button")].filter((b) => /download/i.test(b.getAttribute("aria-label") || b.getAttribute("mattooltip") || b.textContent || "")).map(describe).slice(0, 10),
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg?.type === "ping") { reply({ ok: true }); return; }
    const handler = msg?.type === "generate" ? generate : msg?.type === "diagnose" ? diagnose : null;
    if (!handler) return;
    Promise.resolve()
      .then(() => handler(msg))
      .then((result) => reply({ ok: true, result }), (e) => reply({ ok: false, error: String(e?.message || e) }));
    return true;
  });
})();
