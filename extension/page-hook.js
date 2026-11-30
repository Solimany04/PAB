// Runs in the page's own JS world (not the isolated content-script world).
// Some sites' download buttons (Gemini's "Download full size", for example) hand the browser a
// short-lived blob: URL and revoke it right away. PAB cancels that download and reads the blob
// itself, so revocation is delayed briefly to give it time. No other page behaviour changes.
(() => {
  if (window.__pabHook) return;
  window.__pabHook = true;
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.revokeObjectURL = (url) => { setTimeout(() => revoke(url), 60_000); };
})();
