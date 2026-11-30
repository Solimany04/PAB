// PAB - service worker
// Holds the WebSocket link to the local MCP server and drives one dedicated, pinned tab per provider.
importScripts("providers.js");

const PROTOCOL_VERSION = 3;
const DEFAULT_PROVIDER = "gemini";
const VERSION = chrome.runtime.getManifest().version;
const PROVIDERS = self.PAB_PROVIDERS;

let ws = null;
let state = { connected: false, port: 8765, lastError: "", lastJob: "", version: VERSION, settingsUrl: "" };

function setState(patch) {
  state = { ...state, ...patch };
  chrome.storage.session.set({ bridgeState: state }).catch(() => {});
  chrome.action.setBadgeText({ text: state.connected ? "" : "off" }).catch(() => {});
  chrome.action.setBadgeBackgroundColor({ color: "#b3261e" }).catch(() => {});
}

function browserName() {
  const brands = navigator.userAgentData?.brands?.map((b) => b.brand) || [];
  if (brands.some((b) => /Edge/i.test(b))) return "Edge";
  if (brands.some((b) => /Chrome/i.test(b))) return "Chrome";
  return brands.find((b) => !/Not.?A.?Brand|Chromium/i.test(b)) || "Chromium";
}

function providerOf(id) {
  const p = PROVIDERS[id || DEFAULT_PROVIDER];
  if (!p) {
    const err = new Error(`Unknown provider "${id}". Available: ${Object.keys(PROVIDERS).join(", ")}.`);
    err.code = "BAD_PROVIDER";
    throw err;
  }
  return p;
}

const send = (obj) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };

// ---------------- WebSocket ----------------
let connecting = false;
async function connect() {
  if (connecting || (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN))) return;
  // startup fires connect() several times at once; without this guard two sockets open, the server
  // keeps the newer one, and the older one's close event marked the bridge as disconnected
  connecting = true;
  let sock;
  try {
    const { port } = await chrome.storage.local.get({ port: 8765 });
    setState({ port });
    sock = ws = new WebSocket(`ws://127.0.0.1:${port}`);
  } catch (e) {
    setState({ connected: false, lastError: String(e) });
    return;
  } finally {
    connecting = false;
  }
  ws.onopen = () => {
    if (ws !== sock) return;
    setState({ connected: true, lastError: "" });
    send({ type: "hello", version: VERSION, protocol: PROTOCOL_VERSION, browser: browserName(), providers: Object.keys(PROVIDERS) });
  };
  ws.onclose = () => {
    if (ws !== sock) return; // a replaced socket
    setState({ connected: false, settingsUrl: "" });
    setTimeout(connect, 3000);
  };
  ws.onerror = () => {}; // onclose schedules the reconnect
  ws.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === "ping") return send({ type: "pong" });
    // the server's settings page link (with its private token); only accepted for our own loopback port
    if (msg.type === "welcome") {
      const url = String(msg.settingsUrl || "");
      if (url.startsWith(`http://127.0.0.1:${state.port}/`)) setState({ settingsUrl: url });
      return;
    }
    if (msg.type !== "request") return;
    try {
      const result = await handle(msg.action, msg.params || {}, msg.id, msg.timeout);
      send({ type: "response", id: msg.id, ok: true, result });
    } catch (e) {
      const error = String(e?.message || e);
      setState({ lastError: error, lastJob: `${time()} - failed` });
      send({ type: "response", id: msg.id, ok: false, error, code: e?.code || "EXT_ERROR" });
    }
  };
}

chrome.alarms.create("keepalive", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(connect);
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);
connect();

// ---------------- messages from content scripts and the popup ----------------
chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  switch (msg?.type) {
    case "progress":
      send({ type: "progress", id: msg.jobId, stage: msg.stage });
      return;
    case "captureDownload":
      captureNextDownload(providerOf(msg.provider), msg.timeout || 20000).then(reply);
      return true;
    case "stopCapture":
      stopCapture();
      reply({ ok: true });
      return;
    case "openSettings":
      if (!state.settingsUrl) {
        reply({ ok: false, error: state.connected ? "This PAB server is too old to show settings. Update PAB." : "Settings need the PAB server. Open Claude Desktop, wait for the green dot, then try again." });
        return;
      }
      chrome.tabs.create({ url: state.settingsUrl }).then(() => reply({ ok: true }), (e) => reply({ ok: false, error: e.message }));
      return true;
    case "reconnect":
      try { ws?.close(); } catch {}
      ws = null;
      connect().then(() => reply({ ok: true }));
      return true;
    case "openProvider":
      Promise.resolve()
        .then(() => getProviderTab(providerOf(msg.provider), { newChat: false, focus: true }))
        .then(() => reply({ ok: true }), (e) => reply({ ok: false, error: e.message }));
      return true;
    case "providers":
      reply(Object.values(PROVIDERS).map(({ id, name, home }) => ({ id, name, home })));
      return;
  }
});

// ---------------- actions from the MCP server ----------------
async function handle(action, params, jobId, timeout) {
  if (action === "status") {
    const tabs = {};
    for (const p of Object.values(PROVIDERS)) tabs[p.id] = (await findTab(p))?.url || null;
    return { extensionVersion: VERSION, browser: browserName(), providers: Object.keys(PROVIDERS), tabs };
  }

  const provider = providerOf(params.provider);

  if (action === "diagnose") {
    const tab = await findTab(provider);
    if (!tab) throw new Error(`The bridge hasn't opened its ${provider.name} tab yet. Generate an image first, or open it from the extension popup.`);
    await ensureContentScript(tab.id);
    const res = await chrome.tabs.sendMessage(tab.id, { type: "diagnose", selectors: params.selectors });
    if (!res?.ok) throw new Error(res?.error || `No answer from the ${provider.name} tab.`);
    return res.result;
  }

  if (action === "generate") {
    setState({ lastJob: `${time()} - ${provider.name} running` });
    const progress = (stage) => send({ type: "progress", id: jobId, stage });
    progress(`Opening ${provider.name}`);
    const tab = await getProviderTab(provider, { newChat: params.newChat !== false });
    await ensureContentScript(tab.id);

    const res = await chrome.tabs.sendMessage(tab.id, {
      type: "generate",
      jobId,
      text: params.text,
      images: params.images || [],
      selectors: params.selectors,
      fullSize: params.fullSize || "download",
      timeout: timeout || 300000,
    });
    if (!res) throw new Error(`No answer from the ${provider.name} tab (it may have been closed or reloaded during the job).`);
    if (!res.ok) throw new Error(res.error);

    const images = [];
    for (const img of res.result.images) {
      images.push(img.base64 ? img : await fetchImage(provider, img.url, img.method, params.fullSize));
    }
    setState({ lastJob: `${time()} - ${provider.name} done (${images.length} image${images.length === 1 ? "" : "s"})`, lastError: "" });
    return { images, text: res.result.text || "", provider: provider.id };
  }

  throw new Error(`Unknown action: ${action}`);
}

// ---------------- tab management ----------------
async function tabIds() {
  const { tabs = {} } = await chrome.storage.session.get("tabs");
  return tabs;
}

async function findTab(provider) {
  const tabId = (await tabIds())[provider.id];
  if (tabId == null) return null;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return tab && provider.match.test(tab.url || "") ? tab : null;
}

async function waitComplete(provider, tabId, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error(`The ${provider.name} tab was closed.`);
    if (t.status === "complete" && !t.discarded) {
      await sleep(1200);
      return t;
    }
    await sleep(300);
  }
  throw new Error(`The ${provider.name} tab took too long to load.`);
}

async function getProviderTab(provider, { newChat, focus = false }) {
  let tab = await findTab(provider);
  if (!tab) {
    tab = await chrome.tabs.create({ url: provider.home, pinned: true, active: focus });
    await chrome.storage.session.set({ tabs: { ...(await tabIds()), [provider.id]: tab.id } });
  } else if (newChat || tab.discarded) {
    await chrome.tabs.update(tab.id, { url: provider.home });
  }
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  if (focus) await chrome.tabs.update(tab.id, { active: true });
  const ready = await waitComplete(provider, tab.id);
  if (provider.signedOutUrl?.test(ready.url || "")) {
    const err = new Error(`${provider.name} asked you to sign in. Sign in at ${provider.home} in this browser, then retry.`);
    err.code = "SIGNED_OUT";
    throw err;
  }
  return ready;
}

async function ensureContentScript(tabId) {
  const alive = await chrome.tabs.sendMessage(tabId, { type: "ping" }).catch(() => null);
  if (alive?.ok) return;
  await chrome.scripting.executeScript({ target: { tabId }, files: ["page-hook.js"], world: "MAIN" }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId }, files: ["providers.js", "content.js"] });
  await sleep(300);
}

// ---------------- full-size capture via the site's own download button ----------------
// Fallback for downloads the page hook can't take over (see page-hook.js). The download is
// cancelled in onDeterminingFilename, which runs before the browser picks a file name, so the
// "Ask where to save each file" Save As dialog never opens. onCreated is a second chance for
// browsers that skip filename determination.
let activeCapture = null;

function stopCapture(result = { error: "capture stopped" }) {
  activeCapture?.finish(result);
}

/** Whether a download item belongs to the provider's tab (by URL, or by the page that started it). */
const isProviderDownload = (provider, item) =>
  provider.downloadUrl.test(item.finalUrl || item.url || "") || provider.match.test(item.referrer || "");

async function discardDownload(id) {
  await chrome.downloads.cancel(id).catch(() => {});
  const [after] = await chrome.downloads.search({ id }).catch(() => []);
  if (after?.state === "complete") await chrome.downloads.removeFile(id).catch(() => {});
  await chrome.downloads.erase({ id }).catch(() => {});
}

function captureNextDownload(provider, timeout) {
  stopCapture({ error: "replaced by a newer capture" });
  return new Promise((resolve) => {
    const take = (item) => {
      if (!isProviderDownload(provider, item)) return false; // not ours: leave the user's downloads alone
      discardDownload(item.id);
      finish({ url: item.finalUrl || item.url, mime: item.mime });
      return true;
    };
    const onDeterminingFilename = (item, suggest) => {
      take(item);
      suggest();
    };
    const onCreated = (item) => { take(item); };
    const finish = (result) => {
      if (activeCapture?.finish !== finish) return;
      activeCapture = null;
      clearTimeout(timer);
      chrome.downloads.onDeterminingFilename.removeListener(onDeterminingFilename);
      chrome.downloads.onCreated.removeListener(onCreated);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ error: `${provider.name} didn't start a download` }), timeout);
    activeCapture = { finish };
    chrome.downloads.onDeterminingFilename.addListener(onDeterminingFilename);
    chrome.downloads.onCreated.addListener(onCreated);
  });
}

// ---------------- image fetching ----------------
/** URL rewrites that ask an image CDN for the original resolution, most likely first. */
const URL_UPGRADES = {
  // googleusercontent: "=s0" means "original size"
  googleusercontent(url) {
    if (!/googleusercontent\.com$/.test(new URL(url).hostname)) return [];
    const eq = url.lastIndexOf("=");
    const base = eq > url.lastIndexOf("/") ? url.slice(0, eq) : url;
    return [`${base}=s0`, `${base}=s0-d`];
  },
  // Bing thumbnails: drop the resize parameters
  bing(url) {
    const u = new URL(url);
    if (!/(^|\.)bing\.(com|net)$|microsoft\.com$/.test(u.hostname)) return [];
    for (const k of ["w", "h", "c", "rs", "qlt", "pid", "dpr"]) u.searchParams.delete(k);
    return [u.toString()];
  },
};

function sizeVariants(provider, url) {
  const rule = URL_UPGRADES[provider.urlUpgrade];
  let upgraded = [];
  try { upgraded = rule ? rule(url) : []; } catch {}
  return [...new Set([...upgraded, url])];
}

async function fetchImage(provider, url, method, fullSizeMode) {
  const keep = method === "download" || method === "original" || fullSizeMode === "off";
  const candidates = keep ? [url] : sizeVariants(provider, url);
  let lastErr = "";
  for (const u of candidates) {
    try {
      const r = await fetch(u, { credentials: "include" });
      const type = (r.headers.get("content-type") || "").split(";")[0];
      if (!r.ok || !type.startsWith("image/")) { lastErr = `HTTP ${r.status} ${type}`; continue; }
      const buf = await r.arrayBuffer();
      const resolvedMethod = keep ? method : u === url ? "displayed" : "url-upgrade";
      return { base64: bufToB64(buf), mimeType: type, method: resolvedMethod };
    } catch (e) {
      lastErr = String(e);
    }
  }
  throw new Error(`Couldn't download the generated image from ${provider.name} (${lastErr}).`);
}

function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const time = () => new Date().toLocaleTimeString();
