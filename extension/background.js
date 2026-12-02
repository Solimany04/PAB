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
    if (msg.type === "cancel") return cancelJob(msg.id);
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
      if (e?.code === "CANCELLED") setState({ lastJob: `${time()} - cancelled` });
      else setState({ lastError: error, lastJob: `${time()} - failed` });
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
    case "progress": {
      const job = jobs.get(msg.jobId);
      if (job) { job.stage = msg.stage; if (msg.sent) job.sent = true; }
      send({ type: "progress", id: msg.jobId, stage: msg.stage });
      return;
    }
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
/** Running generate jobs by request id: { provider, tabId, stage, sent, cancelled, startedAt }. */
const jobs = new Map();

const cancelledError = () => Object.assign(new Error("Cancelled."), { code: "CANCELLED" });

/** The server's `cancel` frame: stop the job wherever it is (opening the tab, or inside the page). */
function cancelJob(id) {
  const job = jobs.get(id);
  if (!job) return;
  job.cancelled = true;
  job.stage = "Cancelling";
  if (job.tabId != null) chrome.tabs.sendMessage(job.tabId, { type: "cancel", jobId: id }).catch(() => {});
}

/** Errors that mean the page (and its content script) went away while it was handling a message. */
const PAGE_GONE = /message channel closed|Receiving end does not exist|Could not establish connection|back\/forward cache|message port closed/i;

async function handle(action, params, jobId, timeout) {
  if (action === "status") {
    const tabs = {};
    for (const p of Object.values(PROVIDERS)) tabs[p.id] = (await findTab(p))?.url || null;
    const running = [...jobs.entries()].map(([id, j]) => ({ id, provider: j.provider, stage: j.stage, sent: j.sent, cancelled: j.cancelled, seconds: Math.round((Date.now() - j.startedAt) / 1000) }));
    return { extensionVersion: VERSION, browser: browserName(), providers: Object.keys(PROVIDERS), tabs, jobs: running };
  }

  const provider = providerOf(params.provider);

  if (action === "diagnose") {
    const tab = await findTab(provider);
    if (!tab) throw new Error(`The bridge hasn't opened its ${provider.name} tab yet. Generate an image first, or open it from the extension popup.`);
    await ensureContentScript(tab.id);
    const res = await chrome.tabs.sendMessage(tab.id, { type: "diagnose", selectors: params.selectors });
    if (!res?.ok) throw new Error(res?.error || `No answer from the ${provider.name} tab.`);
    return { ...res.result, tab: { status: tab.status, discarded: tab.discarded, active: tab.active, frozen: tab.frozen } };
  }

  if (action === "generate") {
    const job = { provider: provider.id, tabId: null, stage: "Starting", sent: false, cancelled: false, startedAt: Date.now() };
    jobs.set(jobId, job);
    setState({ lastJob: `${time()} - ${provider.name} running` });
    try {
      return await runGenerate(provider, params, jobId, timeout, job);
    } finally {
      jobs.delete(jobId);
      restoreFocus(job);
    }
  }

  throw new Error(`Unknown action: ${action}`);
}

async function runGenerate(provider, params, jobId, timeout, job) {
  const progress = (stage) => { job.stage = stage; send({ type: "progress", id: jobId, stage }); };
  const check = () => { if (job.cancelled) throw cancelledError(); };
  progress(`Opening ${provider.name}`);
  const tab = await getProviderTab(provider, { newChat: params.newChat !== false, focus: true, job });
  job.tabId = tab.id;
  check();
  await ensureContentScript(tab.id);
  check();

  const message = {
    type: "generate",
    jobId,
    text: params.text,
    images: params.images || [],
    selectors: params.selectors,
    fullSize: params.fullSize || "download",
    timeout: timeout || 300000,
  };
  let res;
  try {
    res = await chrome.tabs.sendMessage(tab.id, message);
  } catch (e) {
    // The page was reloaded or navigated during the job, which tears down its content script
    // ("message channel closed before a response was received"). Re-inject and retry once:
    // from the start if the prompt wasn't sent yet, else wait for the reply in the reloaded chat.
    if (!PAGE_GONE.test(String(e?.message || e))) throw e;
    check();
    const resume = job.sent;
    progress(resume ? `The ${provider.name} tab reloaded; waiting for the reply there` : `The ${provider.name} tab reloaded; starting again`);
    await waitComplete(provider, tab.id, { timeout: 60000 });
    await ensureContentScript(tab.id);
    check();
    res = await chrome.tabs.sendMessage(tab.id, { ...message, resume }).catch((e2) => {
      throw new Error(`The ${provider.name} tab was reloaded twice during the job (${e2.message}). Run the request again.`);
    });
  }
  if (!res) throw new Error(`No answer from the ${provider.name} tab (it may have been closed during the job).`);
  if (!res.ok) throw Object.assign(new Error(res.error), { code: res.code || (job.cancelled ? "CANCELLED" : undefined) });

  const images = [];
  for (const img of res.result.images) {
    images.push(img.base64 ? img : await fetchImage(provider, img.url, img.method, params.fullSize));
  }
  setState({ lastJob: `${time()} - ${provider.name} done (${images.length} image${images.length === 1 ? "" : "s"})`, lastError: "" });
  return { images, text: res.result.text || "", provider: provider.id };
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

/** Asks the content script whether the page is usable (loaded far enough to have a prompt box). */
const pagePing = (tabId) => chrome.tabs.sendMessage(tabId, { type: "ping" }).catch(() => null);

/**
 * Waits until the tab is usable. A tab counts as ready when the browser reports it loaded, or,
 * after a few seconds, when the content script already sees the prompt box: single-page apps
 * can keep the tab "loading" for a long time (long-lived requests), and a background tab may be
 * throttled. A discarded or sleeping tab is reloaded.
 */
async function waitComplete(provider, tabId, { timeout = 45000, job = null } = {}) {
  const started = Date.now();
  const end = started + timeout;
  let reloaded = false;
  let last = null;
  while (Date.now() < end) {
    if (job?.cancelled) throw cancelledError();
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error(`The ${provider.name} tab was closed.`);
    last = t;
    if ((t.discarded || t.status === "unloaded") && !reloaded) {
      reloaded = true;
      await chrome.tabs.reload(tabId).catch(() => {});
    } else if (t.status === "complete" && !t.discarded) {
      await sleep(1200);
      return chrome.tabs.get(tabId);
    } else if (Date.now() - started > 4000 && provider.match.test(t.url || "")) {
      const ping = await pagePing(tabId);
      if (ping?.ready) return t;
    }
    await sleep(400);
  }
  const why = last ? `status "${last.status}"${last.discarded ? ", discarded" : ""}${last.active ? "" : ", in the background"}, at ${last.url || last.pendingUrl || "?"}` : "unknown state";
  throw new Error(`The ${provider.name} tab took too long to load (${Math.round(timeout / 1000)}s; ${why}). If the page shows a dialog or a sign-in, deal with it there and retry.`);
}

/** Tabs PAB brought to the front, to give the front back to the tab the user had there. */
const focusBefore = new Map();

/**
 * Brings the provider tab to the front of its window: browsers (Edge in particular, with
 * "sleeping tabs" and efficiency mode) throttle background tabs, which slows generation and
 * can stall page loads. The tab the user was on gets the front back when the job ends.
 */
async function bringToFront(tab, job) {
  if (tab.active) return;
  const [previous] = await chrome.tabs.query({ active: true, windowId: tab.windowId }).catch(() => []);
  await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
  if (job && previous && previous.id !== tab.id) focusBefore.set(job, { tabId: tab.id, previousId: previous.id });
}

async function restoreFocus(job) {
  const f = focusBefore.get(job);
  if (!f) return;
  focusBefore.delete(job);
  // only if the user hasn't moved on to another tab meanwhile
  const tab = await chrome.tabs.get(f.tabId).catch(() => null);
  if (tab?.active) await chrome.tabs.update(f.previousId, { active: true }).catch(() => {});
}

async function getProviderTab(provider, { newChat, focus = false, job = null }) {
  let tab = await findTab(provider);
  const firstLoad = !tab;
  if (!tab) {
    const [previous] = focus && job ? await chrome.tabs.query({ active: true, lastFocusedWindow: true }).catch(() => []) : [];
    tab = await chrome.tabs.create({ url: provider.home, pinned: true, active: focus });
    if (previous && previous.windowId === tab.windowId) focusBefore.set(job, { tabId: tab.id, previousId: previous.id });
    await chrome.storage.session.set({ tabs: { ...(await tabIds()), [provider.id]: tab.id } });
  } else {
    if (focus) await bringToFront(tab, job);
    if (newChat || tab.discarded) {
      // empty the composer and skip the site's "Leave site?" prompt, which would block the navigation
      if (!tab.discarded) await chrome.tabs.sendMessage(tab.id, { type: "prepareNavigation" }).catch(() => {});
      await chrome.tabs.update(tab.id, { url: provider.home });
    }
  }
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  // the first load of a site (cold cache, sign-in redirects) takes longer
  const ready = await waitComplete(provider, tab.id, { timeout: firstLoad ? 90000 : 60000, job });
  if (provider.signedOutUrl?.test(ready.url || "")) {
    const err = new Error(`${provider.name} asked you to sign in. Sign in at ${provider.home} in this browser, then retry.`);
    err.code = "SIGNED_OUT";
    throw err;
  }
  return ready;
}

async function ensureContentScript(tabId) {
  const alive = await pagePing(tabId);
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

/**
 * Whether a download item belongs to the provider's tab: by URL, by the page that started it, or
 * a blob: URL from an opaque origin (a sandboxed iframe, like Google's SafeDownloader on Gemini)
 * with no other page named as its source. Only checked while PAB is capturing that provider's download.
 */
const isProviderDownload = (provider, item) => {
  const url = item.finalUrl || item.url || "";
  if (provider.downloadUrl.test(url) || provider.match.test(item.referrer || "")) return true;
  return url.startsWith("blob:null/") && !item.referrer;
};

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
