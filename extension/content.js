// PAB - content script, shared by every provider.
// Types the prompt, attaches reference images, sends it, waits for the generated image(s) and
// captures them at full size. Everything site-specific comes from providers.js (defaults) and
// from the selector overrides the MCP server sends with each request.
(() => {
  if (window.__pabLoaded) return;
  window.__pabLoaded = true;

  const PROVIDER = self.pabProviderForUrl(location.href);
  if (!PROVIDER) return;

  let SEL = PROVIDER.selectors;
  const useSelectors = (overrides) => { SEL = { ...PROVIDER.selectors, ...(overrides || {}) }; };
  const list = (key) => SEL[key] || [];

  // ---------------- DOM helpers ----------------
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const safeAll = (sel, root) => { try { return root.querySelectorAll(sel); } catch { return []; } };
  const first = (sels, root = document) => { for (const s of sels) { const el = safeAll(s, root)[0]; if (el) return el; } return null; };
  const all = (sels, root = document) => { for (const s of sels) { const els = safeAll(s, root); if (els.length) return [...els]; } return []; };
  async function waitFor(fn, timeout, every = 400) {
    const end = Date.now() + timeout;
    while (Date.now() < end) { const v = fn(); if (v) return v; await sleep(every); }
    return null;
  }

  const responses = () => all(list("response"));
  const srcOf = (img) => img.currentSrc || img.src || "";
  /** Some sites render the image beside the text message, inside the same conversation turn. */
  const scopeOf = (resp) => (list("turn").length && resp.closest(list("turn").join(","))) || resp;

  function responseImages(resp) {
    const scope = scopeOf(resp);
    let imgs = all(list("responseImages"), scope);
    if (!imgs.length) imgs = [...scope.querySelectorAll("img")];
    const min = PROVIDER.minImageSize || 256;
    const seen = new Set();
    return imgs.filter((img) => {
      const src = srcOf(img);
      if (!src || seen.has(src)) return false;
      seen.add(src);
      return img.complete && img.naturalWidth >= min && img.naturalHeight >= min;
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
    const r = await fetch(url, { credentials: "include" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const blob = await r.blob();
    if (blob.type && !blob.type.startsWith("image/")) throw new Error(`not an image (${blob.type})`);
    return { base64: await blobToB64(blob), mimeType: blob.type || "image/png", method };
  }

  function b64ToFile({ base64, mimeType, name }) {
    const bin = atob(base64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new File([bytes], name || "reference.png", { type: mimeType });
  }

  // ---------------- composing the prompt ----------------
  /** Pastes the files into the prompt box; if the site ignores the paste, falls back to its file input. */
  async function attachImages(editor, images) {
    const before = all(list("uploadPreview")).length;
    const target = before + images.length;
    const files = () => { const dt = new DataTransfer(); images.forEach((img) => dt.items.add(b64ToFile(img))); return dt; };

    editor.focus();
    editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: files(), bubbles: true, cancelable: true }));
    let shown = await waitFor(() => all(list("uploadPreview")).length >= target, 8000);

    if (!shown) {
      const input = first(list("fileInput"));
      if (input) {
        input.files = files().files;
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        shown = await waitFor(() => all(list("uploadPreview")).length >= target, 15000);
      }
    }
    if (!shown) throw new Error(`${PROVIDER.name} didn't accept the reference image(s). Check the uploadPreview and fileInput selectors with diagnose_page.`);
    const area = editor.closest("form, .input-area, input-area-v2, .input-area-container") || document;
    await waitFor(() => !first(list("loading"), area), 45000);
    await sleep(800);
  }

  async function setPrompt(editor, text) {
    if (editor.tagName === "TEXTAREA") {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, text);
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      await sleep(300);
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
    if (!el) return;
    for (const type of ["pointerover", "pointerenter", "mouseover", "mouseenter", "mousemove"]) {
      const Ctor = type.startsWith("pointer") ? PointerEvent : MouseEvent;
      el.dispatchEvent(new Ctor(type, { bubbles: !type.endsWith("enter"), cancelable: true, view: window }));
    }
  }

  const containerOf = (img) => (list("imageContainer").length && img.closest(list("imageContainer").join(","))) || img.parentElement;

  function findDownloadButton(img) {
    let node = containerOf(img);
    for (let depth = 0; node && depth < 5; depth++, node = node.parentElement) {
      const btn = first(list("downloadButton"), node);
      if (btn) return btn;
    }
    return null;
  }

  /** Resolves with the next download the page hook (page-hook.js, MAIN world) takes over, or null. */
  function pageDownload(timeout) {
    return new Promise((resolve) => {
      const done = (v) => { clearTimeout(timer); window.removeEventListener("message", onMessage); resolve(v); };
      const onMessage = (e) => {
        if (e.source === window && e.data?.__pab === "download" && e.data.href) done({ url: e.data.href, via: "page" });
      };
      const timer = setTimeout(() => done(null), timeout);
      window.addEventListener("message", onMessage);
      window.postMessage({ __pab: "arm", ms: timeout }, location.origin);
    });
  }

  /**
   * Clicks the site's own download button and takes over the download it starts, so no file is
   * saved and no Save As dialog appears. Two layers, whichever sees it first:
   *  - the page hook cancels the site's <a download> click and hands over its URL (no download at all);
   *  - the service worker cancels a real browser download before its filename (and any Save As
   *    dialog) is decided, for sites that download another way.
   */
  async function captureViaDownload(img) {
    hover(containerOf(img));
    hover(img);
    const btn = await waitFor(() => findDownloadButton(img), 3000, 200);
    if (!btn) return null;
    const TIMEOUT = 30000;
    const fromPage = pageDownload(TIMEOUT);
    const fromBrowser = chrome.runtime.sendMessage({ type: "captureDownload", provider: PROVIDER.id, timeout: TIMEOUT })
      .then((r) => (r?.url ? { url: r.url, via: "browser" } : null), () => null);
    await sleep(150);
    btn.click();
    const r = await Promise.race([
      fromPage.then((v) => v || fromBrowser),
      fromBrowser.then((v) => v || fromPage),
    ]);
    chrome.runtime.sendMessage({ type: "stopCapture" }).catch(() => {});
    if (!r?.url) return null;
    if (r.url.startsWith("blob:") || r.url.startsWith("data:")) return inlineImage(r.url, "download");
    try { return await inlineImage(r.url, "download"); } catch { return { url: r.url, method: "download" }; }
  }

  /** The displayed image is the original file: read it from the page (same origin, with cookies). */
  async function captureFromSrc(img) {
    const src = srcOf(img);
    try { return await inlineImage(src, "original"); } catch { return { url: src, method: "original" }; }
  }

  async function captureDisplayed(img) {
    const src = srcOf(img);
    if (src.startsWith("blob:") || src.startsWith("data:")) return inlineImage(src, "displayed");
    return { url: src, method: "url" }; // the service worker may upgrade it to the original size
  }

  async function collect(resp, imgs, fullSize, progress) {
    const strategy = fullSize === "off" ? "off" : fullSize === "url" ? "url" : PROVIDER.fullSize;
    const images = [];
    for (const img of imgs) {
      let out = null;
      if (strategy === "download") {
        progress("Fetching full-size image");
        out = await captureViaDownload(img).catch(() => null);
      } else if (strategy === "src") {
        out = await captureFromSrc(img).catch(() => null);
      }
      if (!out) out = await captureDisplayed(img);
      images.push(out);
    }
    return { images, text: cleanText(resp) };
  }

  function cleanText(resp) {
    const clone = resp.cloneNode(true);
    clone.querySelectorAll("button, img, svg, .sr-only, .cdk-visually-hidden, [aria-hidden='true']").forEach((n) => n.remove());
    let text = clone.innerText || clone.textContent || "";
    if (PROVIDER.textPrefix) text = text.replace(PROVIDER.textPrefix, "");
    return text.replace(/\n{3,}/g, "\n\n").trim().slice(0, 1500);
  }

  const signedOutHint = () => (first(list("signedOut")) ? ` It looks like you're signed out: sign in at ${PROVIDER.home} in this browser.` : "");

  // ---------------- main flow ----------------
  let busy = false;

  async function generate({ jobId, text, images, selectors, fullSize = "download", timeout = 300000 }) {
    if (busy) throw new Error(`The ${PROVIDER.name} tab is busy with another request.`);
    busy = true;
    useSelectors(selectors);
    const progress = (stage) => chrome.runtime.sendMessage({ type: "progress", jobId, stage }).catch(() => {});
    try {
      const editor = await waitFor(() => first(list("input")), 30000);
      if (!editor) throw new Error(`Couldn't find ${PROVIDER.name}'s prompt box.${signedOutHint() || " Run diagnose_page to check the selectors."}`);

      const before = responses().length;
      if (images?.length) {
        progress(`Attaching ${images.length} reference image(s)`);
        await attachImages(editor, images);
      }
      await setPrompt(editor, text);

      progress("Sending prompt");
      const send = await waitFor(() => {
        const b = first(list("send"));
        return b && !b.disabled && b.getAttribute("aria-disabled") !== "true" ? b : null;
      }, 30000);
      if (send) send.click();
      else editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));

      const started = await waitFor(() => responses().length > before, 60000);
      if (!started) throw new Error(`${PROVIDER.name} didn't start answering (the prompt may not have been sent).${signedOutHint()}`);
      progress(`${PROVIDER.name} is generating`);

      // done = not generating, and images (or text, if the site refused) unchanged for a few seconds
      const end = Date.now() + Math.max(30000, timeout - 20000);
      let stable = 0, lastSig = "";
      while (Date.now() < end) {
        await sleep(1000);
        const resp = responses().at(-1);
        if (!resp) continue;
        const imgs = responseImages(resp);
        const sig = imgs.map(srcOf).join("|") + "#" + (scopeOf(resp).innerText || "").length;
        const working = !!first(list("stop")) || !!first(list("loading"), scopeOf(resp));
        stable = !working && sig === lastSig ? stable + 1 : 0;
        lastSig = sig;
        if (imgs.length && stable >= 3) return await collect(resp, imgs, fullSize, progress);
        if (!imgs.length && stable >= 10) return { images: [], text: cleanText(resp) };
      }
      throw new Error(`Timed out waiting for ${PROVIDER.name} to finish the image.`);
    } finally {
      busy = false;
    }
  }

  // ---------------- diagnostics ----------------
  function describe(el) {
    return {
      tag: el.tagName.toLowerCase(),
      class: String(el.className?.baseVal ?? el.className ?? "").slice(0, 100) || undefined,
      ariaLabel: el.getAttribute("aria-label") || undefined,
      testId: el.getAttribute("data-test-id") || el.getAttribute("data-testid") || undefined,
      title: el.getAttribute("title") || el.getAttribute("mattooltip") || undefined,
    };
  }
  function ancestors(el, n = 6) {
    const out = [];
    for (let p = el.parentElement; p && out.length < n; p = p.parentElement) {
      const cls = String(p.className?.baseVal ?? p.className ?? "").trim();
      out.push(p.tagName.toLowerCase() + (p.id ? `#${p.id}` : "") + (cls ? "." + cls.split(/\s+/).slice(0, 2).join(".") : ""));
    }
    return out;
  }

  function diagnose({ selectors }) {
    useSelectors(selectors);
    const matches = {};
    for (const [key, sels] of Object.entries(SEL)) {
      matches[key] = sels.map((s) => { try { return `${document.querySelectorAll(s).length}  ${s}`; } catch { return `invalid  ${s}`; } });
    }
    const resp = responses().at(-1);
    const scope = resp && scopeOf(resp);
    const imgs = scope ? [...scope.querySelectorAll("img")] : [];
    if (imgs[0]) { hover(containerOf(imgs[0])); hover(imgs[0]); }
    return {
      provider: PROVIDER.id,
      url: location.href,
      signedIn: !first(list("signedOut")),
      generating: !!first(list("stop")),
      responses: responses().length,
      matches,
      lastResponse: resp && {
        text: cleanText(resp).slice(0, 300),
        images: imgs.map((i) => ({ src: srcOf(i).slice(0, 160), alt: (i.alt || "").slice(0, 80), natural: `${i.naturalWidth}x${i.naturalHeight}`, shown: `${i.width}x${i.height}`, ancestors: ancestors(i) })).slice(0, 12),
        buttons: [...scope.querySelectorAll("button")].map(describe).slice(0, 40),
        downloadButtonFound: imgs[0] ? !!findDownloadButton(imgs[0]) : false,
      },
      inputCandidates: [...document.querySelectorAll('textarea, [contenteditable="true"]')].map((e) => ({ ...describe(e), id: e.id || undefined })).slice(0, 5),
      downloadLikeButtonsOnPage: [...document.querySelectorAll("button")]
        .filter((b) => /download/i.test(b.getAttribute("aria-label") || b.getAttribute("title") || b.getAttribute("mattooltip") || b.textContent || ""))
        .map(describe).slice(0, 10),
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg?.type === "ping") { reply({ ok: true, provider: PROVIDER.id }); return; }
    const handler = msg?.type === "generate" ? generate : msg?.type === "diagnose" ? diagnose : null;
    if (!handler) return;
    Promise.resolve()
      .then(() => handler(msg))
      .then((result) => reply({ ok: true, result }), (e) => reply({ ok: false, error: String(e?.message || e) }));
    return true;
  });
})();
