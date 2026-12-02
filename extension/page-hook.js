// Runs in the page's own JS world (not the isolated content-script world), on every provider site.
//
// 1. Download interception. While PAB is capturing a full-size image (armed by the content script
//    for a few seconds), the site's save is taken over before the browser starts a download, and
//    the image is handed to the content script instead. No download starts, so the browser never
//    shows a Save As dialog or its downloads panel, whatever the user's download settings are.
//    Sites save in one of three ways, all covered:
//    a. a temporary <a download href> clicked in the page (a.click(), dispatchEvent, document click);
//    b. a Blob posted to a hidden sandboxed iframe that clicks the <a download> itself (Google's
//       SafeDownloader, used by Gemini's "Download full size image"). The iframe is another
//       origin, so (a) can't see that click: the Blob is taken from the MessagePort message instead,
//       and the site gets a normal "done" answer;
//    c. the File System Access API (showSaveFilePicker), which opens the system Save As dialog.
//    As a safety net, image responses the page fetches while armed are kept, so the content script
//    can still get the full-size file if a site saves it some other way.
// 2. Some download buttons revoke their blob: URL right away. Revocation is delayed briefly so
//    PAB can still read it.
// 3. File picker takeover. While PAB attaches reference images (armed for a few seconds), a
//    script click on an <input type=file> doesn't open the system file picker; the input is
//    marked with data-pab-picker so the content script can put the files on it directly.
// 4. Leaving the page. Before PAB navigates its own tab to a new chat it asks the hook to skip
//    the site's "Leave site?" (beforeunload) prompt once, which would otherwise block the tab.
// Outside these armed moments no page behaviour changes.
(() => {
  if (window.__pabHook) return;
  window.__pabHook = true;

  const revoke = URL.revokeObjectURL.bind(URL);
  const createObjectURL = URL.createObjectURL.bind(URL);
  URL.revokeObjectURL = (url) => { setTimeout(() => revoke(url), 60_000); };

  const TAG = "__pab";
  let armedUntil = 0;
  let pickerUntil = 0;
  let unloadUntil = 0;
  let fetched = null; // largest image the page fetched while armed (safety net, see 1.)

  window.addEventListener("message", (e) => {
    if (e.source !== window) return;
    const ms = Number(e.data?.ms) || 15_000;
    if (e.data?.[TAG] === "arm") { armedUntil = Date.now() + ms; fetched = null; }
    else if (e.data?.[TAG] === "disarm") armedUntil = 0;
    else if (e.data?.[TAG] === "takeFetched") {
      const href = fetched ? createObjectURL(fetched) : "";
      fetched = null;
      window.postMessage({ [TAG]: "fetched", href }, location.origin);
    }
    else if (e.data?.[TAG] === "armPicker") pickerUntil = Date.now() + ms;
    else if (e.data?.[TAG] === "disarmPicker") pickerUntil = 0;
    else if (e.data?.[TAG] === "allowUnload") unloadUntil = Date.now() + ms;
  });

  // registered at document_start, so it runs before the site's own beforeunload handlers
  window.addEventListener("beforeunload", (e) => {
    if (Date.now() < unloadUntil) e.stopImmediatePropagation();
  });

  const isFileInput = (el) => el instanceof HTMLInputElement && el.type === "file";
  function takePicker(input) {
    if (Date.now() > pickerUntil || !isFileInput(input)) return false;
    input.setAttribute("data-pab-picker", String(Date.now()));
    if (!input.isConnected) {
      // some sites click a detached input; keep it reachable for the content script
      input.hidden = true;
      document.body.append(input);
    }
    return true;
  }
  const inputClick = HTMLInputElement.prototype.click;
  HTMLInputElement.prototype.click = function () {
    if (takePicker(this)) return;
    return inputClick.call(this);
  };
  if (HTMLInputElement.prototype.showPicker) {
    const showPicker = HTMLInputElement.prototype.showPicker;
    HTMLInputElement.prototype.showPicker = function () {
      if (takePicker(this)) return;
      return showPicker.call(this);
    };
  }

  const armed = () => Date.now() <= armedUntil;
  const isDownloadLink = (el) => el instanceof HTMLAnchorElement && el.hasAttribute("download") && !!el.href;

  function handOver(href, name = "") {
    armedUntil = 0; // one capture per arm
    window.postMessage({ [TAG]: "download", href, name }, location.origin);
  }

  /** (a) Returns true when the link click was taken over (and must not reach the browser). */
  function intercept(a) {
    if (!armed() || !isDownloadLink(a)) return false;
    handOver(a.href, a.getAttribute("download") || "");
    return true;
  }

  // a.click() on a detached anchor (the common pattern)
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (intercept(this)) return;
    return click.call(this);
  };

  // a.dispatchEvent(new MouseEvent("click"))
  const dispatch = EventTarget.prototype.dispatchEvent;
  EventTarget.prototype.dispatchEvent = function (event) {
    if (event?.type === "click" && (intercept(this) || takePicker(this))) return false;
    return dispatch.call(this, event);
  };

  // an anchor in the document that receives a real or synthetic click
  document.addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[download]") : null;
    if (a && intercept(a)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);

  // (b) A Blob sent to a sandboxed download frame: {code, paramNames, values} with a reply port in
  // the transfer list. Take the Blob and answer {result: null} on the reply port, as the frame would.
  const portPost = MessagePort.prototype.postMessage;
  MessagePort.prototype.postMessage = function (data, transfer) {
    if (armed() && data && typeof data.code === "string" && /download/i.test(data.code) && Array.isArray(data.values)) {
      const blob = data.values.find((v) => v instanceof Blob);
      if (blob) {
        handOver(createObjectURL(blob), String(data.values.find((v) => typeof v === "string") || ""));
        const list = Array.isArray(transfer) ? transfer : transfer?.transfer || [];
        const reply = list.find((p) => p instanceof MessagePort);
        if (reply) portPost.call(reply, { result: null });
        return;
      }
    }
    return portPost.call(this, data, transfer);
  };

  // (c) showSaveFilePicker: hand the site a file handle whose writes come to PAB.
  if (typeof window.showSaveFilePicker === "function") {
    const showSaveFilePicker = window.showSaveFilePicker;
    window.showSaveFilePicker = function (options) {
      if (!armed()) return showSaveFilePicker.apply(this, arguments);
      armedUntil = Date.now() + 15_000; // keep armed until the site closes the file
      const name = options?.suggestedName || "image";
      const parts = [];
      const writable = {
        write: async (d) => { parts.push(d && d.type === "write" ? d.data : d); },
        seek: async () => {},
        truncate: async () => {},
        abort: async () => { parts.length = 0; },
        close: async () => {
          if (!armed() || !parts.length) return;
          const blob = new Blob(parts, { type: parts.find((p) => p instanceof Blob)?.type || "" });
          handOver(createObjectURL(blob), name);
        },
      };
      return Promise.resolve({ kind: "file", name, createWritable: async () => writable, getFile: async () => new File(parts, name) });
    };
  }

  // Safety net: keep the largest image response fetched while armed.
  const pageFetch = window.fetch;
  window.fetch = function () {
    const p = pageFetch.apply(this, arguments);
    if (armed()) {
      p.then((res) => {
        if (!res.ok || !/^image\//i.test(res.headers.get("content-type") || "")) return;
        res.clone().blob().then((b) => { if (!fetched || b.size > fetched.size) fetched = b; }, () => {});
      }, () => {});
    }
    return p;
  };
})();
