// Runs in the page's own JS world (not the isolated content-script world).
// Gemini's "download full size" button hands the browser a short-lived blob: URL and may revoke
// it right away. The bridge cancels that download and reads the blob itself, so revocation is
// delayed briefly to give it time. No other page behaviour changes.
(() => {
  if (window.__geminiBridgeHook) return;
  window.__geminiBridgeHook = true;
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = (url) => { setTimeout(() => revoke(url), 60_000); };
})();
