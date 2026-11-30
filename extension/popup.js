const $ = (id) => document.getElementById(id);
$("version").textContent = `v${chrome.runtime.getManifest().version}`;

async function render() {
  const { bridgeState: s = {} } = await chrome.storage.session.get("bridgeState");
  $("dot").className = "dot" + (s.connected ? " on" : "");
  $("status").textContent = s.connected ? "Connected to MCP server" : "MCP server not reachable";
  $("hint").textContent = s.connected ? `ws://127.0.0.1:${s.port}` : "Open Claude Desktop (it starts the server).";
  $("job").textContent = s.lastJob ? `Last job: ${s.lastJob}` : "";
  $("err").textContent = s.lastError || "";
}

chrome.runtime.sendMessage({ type: "providers" }).then((providers = []) => {
  for (const p of providers) $("provider").append(new Option(p.name, p.id));
});
chrome.storage.local.get({ port: 8765 }).then(({ port }) => ($("port").value = port));
$("save").onclick = async () => {
  const port = Number($("port").value);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return ($("err").textContent = "Port must be 1-65535.");
  await chrome.storage.local.set({ port });
  chrome.runtime.sendMessage({ type: "reconnect" });
};
$("reconnect").onclick = () => chrome.runtime.sendMessage({ type: "reconnect" });
$("settings").onclick = async () => {
  const r = await chrome.runtime.sendMessage({ type: "openSettings" });
  if (r && !r.ok) $("err").textContent = r.error;
  else window.close();
};
$("open").onclick = async () => {
  const r = await chrome.runtime.sendMessage({ type: "openProvider", provider: $("provider").value });
  if (r && !r.ok) $("err").textContent = r.error;
};

render();
setInterval(render, 1000);
