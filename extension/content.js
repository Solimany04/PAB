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
  /**
   * The site keeps some elements in the page while hidden (Gemini has an idle [role=progressbar]),
   * so "loading" and "stop" only count when they are actually rendered.
   */
  function visible(el) {
    if (!el?.isConnected) return false;
    if (typeof el.checkVisibility === "function") {
      if (!el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) return false;
    } else if (!el.getClientRects().length) {
      return false;
    }
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  }
  const firstVisible = (sels, root = document) => {
    for (const s of sels) for (const el of safeAll(s, root)) if (visible(el)) return el;
    return null;
  };

  // ---------------- the current job (for cancelling) ----------------
  let job = null; // { id, cancelled }
  const cancelled = () => Object.assign(new Error("Cancelled."), { code: "CANCELLED" });
  const checkCancelled = () => { if (job?.cancelled) throw cancelled(); };

  /** Polls fn until it returns something truthy or the timeout passes. Stops early when the job is cancelled. */
  async function waitFor(fn, timeout, every = 400) {
    const end = Date.now() + timeout;
    while (Date.now() < end) {
      checkCancelled();
      const v = fn();
      if (v) return v;
      await sleep(every);
    }
    checkCancelled();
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
  /** The composer around the prompt box. Attachment previews are only counted here, not in sent messages. */
  const inputArea = (editor) => (list("inputArea").length && editor.closest(list("inputArea").join(","))) || editor.closest("form") || editor.parentElement?.parentElement || document;

  /** How many attachments the composer shows: matching preview elements, or attached images. */
  function attachmentCount(area) {
    const previews = all(list("uploadPreview"), area).length;
    const imgs = [...area.querySelectorAll("img")].filter((i) => /^(blob|data):/.test(srcOf(i))).length;
    return Math.max(previews, imgs);
  }

  const isImageInput = (i) => i instanceof HTMLInputElement && i.type === "file" && !i.disabled && (!i.accept || /image/i.test(i.accept));

  /** The best file input for images: marked by the picker hook, else one that accepts images (multiple if needed). */
  function findImageInput(count) {
    const marked = [...document.querySelectorAll('input[type="file"][data-pab-picker]')]
      .sort((a, b) => Number(b.dataset.pabPicker) - Number(a.dataset.pabPicker))[0];
    if (marked) return marked;
    const inputs = list("fileInput").flatMap((s) => [...safeAll(s, document)]).filter(isImageInput);
    return inputs.find((i) => /image/i.test(i.accept) && (count < 2 || i.multiple)) || inputs.find((i) => count < 2 || i.multiple) || inputs[0] || null;
  }

  function setInputFiles(input, dt) {
    input.files = dt.files;
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }

  const closeMenus = () => document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));

  /**
   * Opens the site's upload menu (Gemini's "+"/"Upload & tools") so it adds its file inputs to the
   * page, then, if no image input appeared, clicks the menu's upload entry while the page hook
   * keeps the system file picker closed and marks the input the site wanted to open.
   */
  async function revealFileInput(count) {
    const menu = first(list("uploadMenu"));
    if (!menu) return null;
    window.postMessage({ __pab: "armPicker", ms: 8000 }, location.origin);
    try {
      menu.click();
      let input = await waitFor(() => findImageInput(count), 2500, 150);
      if (!input) {
        const item = await waitFor(() => first(list("uploadMenuItem")), 2500, 150);
        if (item) {
          item.click();
          input = await waitFor(() => findImageInput(count), 3000, 150);
        }
      }
      return input;
    } finally {
      window.postMessage({ __pab: "disarmPicker" }, location.origin);
      closeMenus();
    }
  }

  function dropFiles(target, dt) {
    for (const type of ["dragenter", "dragover", "drop"]) {
      target.dispatchEvent(new DragEvent(type, { dataTransfer: dt, bubbles: true, cancelable: true }));
    }
  }

  /**
   * Attaches the reference images, trying in turn: paste into the prompt box, the site's file input
   * (revealing it through the upload menu if needed), and dropping the files on the composer.
   * Each step only runs if the previous one didn't show the attachments.
   */
  async function attachImages(editor, images) {
    const area = inputArea(editor);
    const before = attachmentCount(area);
    const target = before + images.length;
    const files = () => { const dt = new DataTransfer(); images.forEach((img) => dt.items.add(b64ToFile(img))); return dt; };
    const shown = (ms) => waitFor(() => attachmentCount(area) >= target, ms);
    const tried = [];

    editor.focus();
    editor.dispatchEvent(new ClipboardEvent("paste", { clipboardData: files(), bubbles: true, cancelable: true }));
    tried.push("paste");
    let ok = await shown(6000);

    if (!ok) {
      let input = findImageInput(images.length);
      if (!input) input = await revealFileInput(images.length);
      if (input) {
        setInputFiles(input, files());
        tried.push("file input");
        ok = await shown(15000);
      }
    }
    if (!ok) {
      dropFiles(editor, files());
      if (area !== document && area !== editor) dropFiles(area, files());
      tried.push("drop");
      ok = await shown(8000);
    }
    if (!ok) {
      throw new Error(`${PROVIDER.name} didn't accept the reference image(s) (tried ${tried.join(", ")}). ` +
        "Run diagnose_page and check the uploadPreview, fileInput and uploadMenu selectors.");
    }
    // wait for the upload itself (a visible spinner on the attachment)
    await waitFor(() => !firstVisible(list("loading"), area), 45000);
    await sleep(800);
  }

  /** Empties the prompt box and removes pending attachments, so a failed job leaves nothing behind. */
  async function clearComposer(editor = first(list("input"))) {
    if (!editor) return;
    const area = inputArea(editor);
    for (let i = 0; i < 10; i++) {
      const previews = all(list("uploadPreview"), area);
      const btn = previews.map((p) => first(list("removeAttachment"), p) || first(list("removeAttachment"), p.parentElement || p)).find(Boolean)
        || (previews.length ? first(list("removeAttachment"), area) : null);
      if (!btn) break;
      btn.click();
      await sleep(250);
    }
    if (editor.tagName === "TEXTAREA") {
      if (!editor.value) return;
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(editor, "");
      editor.dispatchEvent(new Event("input", { bubbles: true }));
      return;
    }
    if (!(editor.innerText || "").trim()) return;
    editor.focus();
    const range = document.createRange();
    range.selectNodeContents(editor);
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    try { document.execCommand("delete", false); } catch {}
    if ((editor.innerText || "").trim()) {
      const p = document.createElement("p");
      p.append(document.createElement("br"));
      editor.replaceChildren(p);
      editor.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "deleteContentBackward" }));
    }
    await sleep(200);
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
    window.postMessage({ __pab: "disarm" }, location.origin);
    if (r?.url) {
      try { return await inlineImage(r.url, "download"); } catch {}
      // an https URL the service worker can still fetch; blob:/data: from another frame can't be read
      if (/^https?:/.test(r.url)) return { url: r.url, method: "download" };
    }
    // the site saved the file in a way neither layer could read: use the full-size image the page
    // fetched for that save, if any (page-hook.js keeps it)
    const fetched = await pageFetched();
    return fetched ? inlineImage(fetched, "download").catch(() => null) : null;
  }

  /** Asks the page hook for the image it saw the page fetch while armed (a blob: URL), or "". */
  function pageFetched() {
    return new Promise((resolve) => {
      const done = (v) => { clearTimeout(timer); window.removeEventListener("message", onMessage); resolve(v); };
      const onMessage = (e) => { if (e.source === window && e.data?.__pab === "fetched") done(e.data.href || ""); };
      const timer = setTimeout(() => done(""), 2000);
      window.addEventListener("message", onMessage);
      window.postMessage({ __pab: "takeFetched" }, location.origin);
    });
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
  /**
   * resume: the tab was reloaded while a job ran (after the prompt was sent), so don't compose
   * anything; wait for the reply in the conversation the tab shows now.
   */
  async function generate({ jobId, text, images, selectors, fullSize = "download", timeout = 300000, resume = false }) {
    if (job) throw new Error(`The ${PROVIDER.name} tab is busy with another request.`);
    job = { id: jobId, cancelled: false };
    useSelectors(selectors);
    const progress = (stage, extra) => chrome.runtime.sendMessage({ type: "progress", jobId, stage, ...extra }).catch(() => {});
    let editor = null;
    let sent = resume;
    try {
      editor = await waitFor(() => first(list("input")), 30000);
      if (!editor) throw new Error(`Couldn't find ${PROVIDER.name}'s prompt box.${signedOutHint() || " Run diagnose_page to check the selectors."}`);

      let before = 0;
      if (!resume) {
        // leftovers from an earlier job (newChat=false keeps the page) must not be sent along
        await clearComposer(editor);
        before = responses().length;
        if (images?.length) {
          progress(`Attaching ${images.length} reference image(s)`);
          await attachImages(editor, images);
        }
        checkCancelled();
        await setPrompt(editor, text);

        progress("Sending prompt");
        const send = await waitFor(() => {
          const b = first(list("send"));
          return b && !b.disabled && b.getAttribute("aria-disabled") !== "true" ? b : null;
        }, 30000);
        checkCancelled();
        if (send) send.click();
        else editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true }));
        sent = true;
        progress("Prompt sent", { sent: true });

        const started = await waitFor(() => responses().length > before, 60000);
        if (!started) throw new Error(`${PROVIDER.name} didn't start answering (the prompt may not have been sent).${signedOutHint()}`);
      } else {
        const found = await waitFor(() => responses().length > 0, 30000);
        if (!found) throw new Error(`The ${PROVIDER.name} tab was reloaded during the job and the conversation is gone; run the request again.`);
      }
      progress(`${PROVIDER.name} is generating`);

      // done = not generating, and images (or text, if the site refused) unchanged for a few seconds
      const end = Date.now() + Math.max(30000, timeout - 20000);
      let stable = 0, lastSig = "";
      while (Date.now() < end) {
        await sleep(1000);
        checkCancelled();
        const resp = responses().at(-1);
        if (!resp) continue;
        const imgs = responseImages(resp);
        const sig = imgs.map(srcOf).join("|") + "#" + (scopeOf(resp).innerText || "").length;
        const working = !!firstVisible(list("stop")) || !!firstVisible(list("loading"), scopeOf(resp));
        stable = !working && sig === lastSig ? stable + 1 : 0;
        lastSig = sig;
        if (imgs.length && stable >= 3) return await collect(resp, imgs, fullSize, progress);
        if (!imgs.length && stable >= 10) return { images: [], text: cleanText(resp) };
      }
      throw new Error(`Timed out waiting for ${PROVIDER.name} to finish the image.`);
    } catch (e) {
      if (job?.cancelled && sent) firstVisible(list("stop"))?.click(); // stop the site generating
      // a failed or cancelled job must not leave its prompt or attachments in the composer
      if (!sent) await clearComposer(editor).catch(() => {});
      throw job?.cancelled ? cancelled() : e;
    } finally {
      job = null;
    }
  }

  function cancel({ jobId }) {
    if (!job || (jobId && job.id !== jobId)) return { running: false };
    job.cancelled = true;
    return { running: true };
  }

  /** Before the worker navigates this tab: empty the composer and let the page go without a "Leave site?" prompt. */
  async function prepareNavigation() {
    window.postMessage({ __pab: "allowUnload", ms: 10000 }, location.origin);
    if (!job) await clearComposer().catch(() => {});
    return { ok: true };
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
      matches[key] = sels.map((s) => {
        try {
          const els = [...document.querySelectorAll(s)];
          const shown = els.filter(visible).length;
          return `${els.length}${shown !== els.length ? ` (${shown} visible)` : ""}  ${s}`;
        } catch { return `invalid  ${s}`; }
      });
    }
    const resp = responses().at(-1);
    const scope = resp && scopeOf(resp);
    const imgs = scope ? [...scope.querySelectorAll("img")] : [];
    if (imgs[0]) { hover(containerOf(imgs[0])); hover(imgs[0]); }
    return {
      provider: PROVIDER.id,
      url: location.href,
      signedIn: !first(list("signedOut")),
      generating: !!firstVisible(list("stop")),
      busy: job ? { jobId: job.id, cancelled: job.cancelled } : null,
      readyState: document.readyState,
      visibility: document.visibilityState,
      responses: responses().length,
      matches,
      lastResponse: resp && {
        text: cleanText(resp).slice(0, 300),
        images: imgs.map((i) => ({ src: srcOf(i).slice(0, 160), alt: (i.alt || "").slice(0, 80), natural: `${i.naturalWidth}x${i.naturalHeight}`, shown: `${i.width}x${i.height}`, ancestors: ancestors(i) })).slice(0, 12),
        buttons: [...scope.querySelectorAll("button")].map(describe).slice(0, 40),
        downloadButtonFound: imgs[0] ? !!findDownloadButton(imgs[0]) : false,
      },
      composer: (() => {
        const editor = first(list("input"));
        if (!editor) return null;
        const area = inputArea(editor);
        return {
          area: area === document ? "document" : area.tagName.toLowerCase() + (area.className ? "." + String(area.className).trim().split(/\s+/).slice(0, 2).join(".") : ""),
          text: (editor.innerText || editor.value || "").trim().slice(0, 80),
          attachments: attachmentCount(area),
          uploadMenuFound: !!first(list("uploadMenu")),
          fileInputs: [...document.querySelectorAll('input[type="file"]')].map((i) => ({ accept: (i.accept || "").slice(0, 40), multiple: i.multiple, class: i.className || undefined })),
          previewTree: [...area.querySelectorAll('[class*="preview" i], [class*="attachment" i], [class*="uploader" i]')].slice(0, 12).map((e) => e.tagName.toLowerCase() + "." + String(e.className).trim().split(/\s+/).slice(0, 2).join(".")),
        };
      })(),
      inputCandidates: [...document.querySelectorAll('textarea, [contenteditable="true"]')].map((e) => ({ ...describe(e), id: e.id || undefined })).slice(0, 5),
      downloadLikeButtonsOnPage: [...document.querySelectorAll("button")]
        .filter((b) => /download/i.test(b.getAttribute("aria-label") || b.getAttribute("title") || b.getAttribute("mattooltip") || b.textContent || ""))
        .map(describe).slice(0, 10),
    };
  }

  const HANDLERS = { generate, diagnose, cancel, prepareNavigation };

  chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
    if (msg?.type === "ping") {
      reply({ ok: true, provider: PROVIDER.id, ready: document.readyState !== "loading" && !!first(list("input")), busy: !!job });
      return;
    }
    const handler = HANDLERS[msg?.type];
    if (!handler) return;
    Promise.resolve()
      .then(() => handler(msg))
      .then((result) => reply({ ok: true, result }), (e) => reply({ ok: false, error: String(e?.message || e), code: e?.code }));
    return true;
  });
})();
