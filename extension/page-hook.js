// Runs in the page's own JS world (not the isolated content-script world), on every provider site.
//
// 1. Download interception. Sites save images by clicking a temporary <a download href="blob:...">.
//    While PAB is capturing a full-size image (armed by the content script for a few seconds),
//    that click is cancelled before the browser starts a download, and its URL is handed to the
//    content script instead. No download starts, so the browser never shows a Save As dialog,
//    whatever the user's download settings are.
// 2. Some download buttons revoke their blob: URL right away. Revocation is delayed briefly so
//    PAB can still read it. No other page behaviour changes.
(() => {
  if (window.__pabHook) return;
  window.__pabHook = true;

  const revoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = (url) => { setTimeout(() => revoke(url), 60_000); };

  const TAG = "__pab";
  let armedUntil = 0;

  window.addEventListener("message", (e) => {
    if (e.source !== window || e.data?.[TAG] !== "arm") return;
    armedUntil = Date.now() + (Number(e.data.ms) || 15_000);
  });

  const isDownloadLink = (el) => el instanceof HTMLAnchorElement && el.hasAttribute("download") && !!el.href;

  /** Returns true when the click was taken over (and must not reach the browser). */
  function intercept(a) {
    if (Date.now() > armedUntil || !isDownloadLink(a)) return false;
    armedUntil = 0; // one capture per arm
    window.postMessage({ [TAG]: "download", href: a.href, name: a.getAttribute("download") || "" }, location.origin);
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
    if (event?.type === "click" && intercept(this)) return false;
    return dispatch.call(this, event);
  };

  // an anchor in the document that receives a real or synthetic click
  document.addEventListener("click", (e) => {
    const a = e.target instanceof Element ? e.target.closest("a[download]") : null;
    if (a && intercept(a)) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);
})();
