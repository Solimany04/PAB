// Gemini Bridge - service worker
// Holds the WebSocket link to the local MCP server and drives a dedicated, pinned Gemini tab.

const PROTOCOL_VERSION = 2;
const GEMINI_URL = "https://gemini.google.com/app";
const VERSION = chrome.runtime.getManifest().version;

let ws = null;
let state = { connected: false, port: 8765, lastError: "", lastJob: "", version: VERSION };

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

const send = (obj) => { if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj)); };

// ---------------- WebSocket ----------------
async function connect() {
  if (ws && (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN)) return;
  const { port } = await chrome.storage.local.get({ port: 8765 });
  setState({ port });
  try {
    ws = new WebSocket(`ws://127.0.0.1:${port}`);
  } catch (e) {
    setState({ connected: false, lastError: String(e) });
    return;
  }
  ws.onopen = () => {
    setState({ connected: true, lastError: "" });
    send({ type: "hello", version: VERSION, protocol: PROTOCOL_VERSION, browser: browserName() });
  };
  ws.onclose = () => {
    setState({ connected: false });
    setTimeout(connect, 3000);
  };
  ws.onerror = () => {}; // onclose schedules the reconnect
  ws.onmessage = async (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    if (msg.type === "ping") return send({ type: "pong" });
    if (msg.type !== "request") return;
    try {
      const result = await handle(msg.action, msg.params || {}, msg.id);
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

// ---------------- messages from content script and popup ----------------
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  switch (msg?.type) {
    case "progress":
      send({ type: "progress", id: msg.jobId, stage: msg.stage });
      return;
    case "captureDownload":
      captureNextDownload(msg.timeout || 20000).then(reply);
      return true;
    case "reconnect":
      try { ws?.close(); } catch {}
      ws = null;
      connect().then(() => reply({ ok: true }));
      return true;
    case "openGemini":
      getGeminiTab({ newChat: false, focus: true }).then(() => reply({ ok: true }), (e) => reply({ ok: false, error: e.message }));
      return true;
  }
});

// ---------------- actions from the MCP server ----------------
async function handle(action, params, jobId) {
  if (action === "status") {
    const tab = await findTab();
    return { extensionVersion: VERSION, browser: browserName(), geminiTab: tab ? tab.url : null };
  }

  if (action === "diagnose") {
    const tab = await findTab();
    if (!tab) throw new Error("The bridge hasn't opened its Gemini tab yet. Generate an image first, or use 'Open Gemini tab' in the extension popup.");
    await ensureContentScript(tab.id);
    const res = await chrome.tabs.sendMessage(tab.id, { type: "diagnose", selectors: params.selectors });
    if (!res?.ok) throw new Error(res?.error || "No answer from the Gemini tab.");
    return res.result;
  }

  if (action === "generate") {
    setState({ lastJob: `${time()} - running` });
    const progress = (stage) => send({ type: "progress", id: jobId, stage });
    progress("Opening Gemini");
    const tab = await getGeminiTab({ newChat: params.newChat !== false });
    await ensureContentScript(tab.id);

    const res = await chrome.tabs.sendMessage(tab.id, {
      type: "generate",
      jobId,
      text: params.text,
      images: params.images || [],
      selectors: params.selectors,
      fullSize: params.fullSize || "download",
    });
    if (!res) throw new Error("No answer from the Gemini tab (it may have been closed or reloaded during the job).");
    if (!res.ok) throw new Error(res.error);

    const images = [];
    for (const img of res.result.images) {
      images.push(img.base64 ? img : await fetchImage(img.url, img.method, params.fullSize));
    }
    setState({ lastJob: `${time()} - done (${images.length} image${images.length === 1 ? "" : "s"})`, lastError: "" });
    return { images, text: res.result.text || "" };
  }

  throw new Error(`Unknown action: ${action}`);
}

// ---------------- tab management ----------------
async function findTab() {
  const { tabId } = await chrome.storage.session.get("tabId");
  if (tabId == null) return null;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  return tab && tab.url?.startsWith("https://gemini.google.com") ? tab : null;
}

async function waitComplete(tabId, timeout = 45000) {
  const end = Date.now() + timeout;
  while (Date.now() < end) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t) throw new Error("The Gemini tab was closed.");
    if (t.status === "complete" && !t.discarded) {
      await sleep(1200);
      return t;
    }
    await sleep(300);
  }
  throw new Error("The Gemini tab took too long to load.");
}

async function getGeminiTab({ newChat, focus = false }) {
  let tab = await findTab();
  if (!tab) {
    tab = await chrome.tabs.create({ url: GEMINI_URL, pinned: true, active: focus });
    await chrome.storage.session.set({ tabId: tab.id });
  } else if (newChat || tab.discarded) {
    await chrome.tabs.update(tab.id, { url: GEMINI_URL, autoDiscardable: false });
  }
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {});
  if (focus) await chrome.tabs.update(tab.id, { active: true });
  const ready = await waitComplete(tab.id);
  if (/accounts\.google\.com/.test(ready.url || "")) throw new Error("Gemini asked you to sign in. Sign in at gemini.google.com in this browser, then retry.");
  return ready;
}

async function ensureContentScript(tabId) {
  const alive = await chrome.tabs.sendMessage(tabId, { type: "ping" }).catch(() => null);
  if (alive?.ok) return;
  await chrome.scripting.executeScript({ target: { tabId }, files: ["page-hook.js"], world: "MAIN" }).catch(() => {});
  await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  await sleep(300);
}

// ---------------- full-size capture via Gemini's own download button ----------------
const GEMINI_DOWNLOAD = /^(blob:https:\/\/gemini\.google\.com|data:image\/|https:\/\/[^/]*(googleusercontent\.com|google\.com)\/)/;

function captureNextDownload(timeout) {
  return new Promise((resolve) => {
    const onCreated = async (item) => {
      const url = item.finalUrl || item.url;
      if (!GEMINI_DOWNLOAD.test(url)) return; // not ours: leave the user's downloads alone
      clearTimeout(timer);
      chrome.downloads.onCreated.removeListener(onCreated);
      await chrome.downloads.cancel(item.id).catch(() => {});
      const [after] = await chrome.downloads.search({ id: item.id }).catch(() => []);
      if (after?.state === "complete") await chrome.downloads.removeFile(item.id).catch(() => {});
      await chrome.downloads.erase({ id: item.id }).catch(() => {});
      resolve({ url, mime: item.mime });
    };
    const timer = setTimeout(() => {
      chrome.downloads.onCreated.removeListener(onCreated);
      resolve({ error: "Gemini didn't start a download" });
    }, timeout);
    chrome.downloads.onCreated.addListener(onCreated);
  });
}

// ---------------- image fetching ----------------
/** Size variants for googleusercontent image URLs: "=s0" asks for the original resolution. */
function sizeVariants(url) {
  let host;
  try { host = new URL(url).hostname; } catch { return [url]; }
  if (!/googleusercontent\.com$/.test(host)) return [url];
  const eq = url.lastIndexOf("=");
  const base = eq > url.lastIndexOf("/") ? url.slice(0, eq) : url;
  return [...new Set([`${base}=s0`, `${base}=s0-d`, url])];
}

async function fetchImage(url, method, fullSizeMode) {
  const candidates = method === "download" || fullSizeMode === "off" ? [url] : sizeVariants(url);
  let lastErr = "";
  for (const u of candidates) {
    try {
      const r = await fetch(u, { credentials: "include" });
      const type = (r.headers.get("content-type") || "").split(";")[0];
      if (!r.ok || !type.startsWith("image/")) { lastErr = `HTTP ${r.status} ${type}`; continue; }
      const buf = await r.arrayBuffer();
      const resolvedMethod = method === "download" ? "download" : u === url ? "displayed" : "url-upgrade";
      return { base64: bufToB64(buf), mimeType: type, method: resolvedMethod };
    } catch (e) {
      lastErr = String(e);
    }
  }
  throw new Error(`Couldn't download the generated image (${lastErr}).`);
}

function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
  return btoa(s);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const time = () => new Date().toLocaleTimeString();
