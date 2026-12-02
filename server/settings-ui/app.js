// PAB settings page. Plain JS, no build step. Talks to the local settings API with the
// per-launch token from the link it was opened with (the extension's Settings button, or `npm run settings`).
"use strict";

const $ = (sel, root = document) => root.querySelector(sel);
const el = (tag, attrs = {}, ...children) => {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k === "class") node.className = v;
    else if (k === "text") node.textContent = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null) node.append(c);
  return node;
};

// ---------------- token ----------------
const TOKEN_KEY = "pab-settings-token";
const fromHash = new URLSearchParams(location.hash.slice(1)).get("token");
if (fromHash) {
  try { sessionStorage.setItem(TOKEN_KEY, fromHash); } catch {}
  history.replaceState(null, "", location.pathname);
}
let token = fromHash;
if (!token) { try { token = sessionStorage.getItem(TOKEN_KEY); } catch {} }

async function api(method, url, body) {
  const res = await fetch(url, {
    method,
    headers: { "X-PAB-Token": token || "", ...(body ? { "Content-Type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data.error || `HTTP ${res.status}`), { data, status: res.status });
  return data;
}

// ---------------- state ----------------
let state = null;
/** @type {Map<string, {field: any, section: string[], input: HTMLElement, initial: any, row: HTMLElement}>} */
const controls = new Map();

const dig = (obj, keys) => keys.reduce((o, k) => (o && typeof o === "object" ? o[k] : undefined), obj);
const sameValue = (a, b) => (a ?? null) === (b ?? null);

function inputValue(field, input) {
  if (field.type === "boolean") return input.checked;
  const v = input.value;
  if (field.type === "integer") return v.trim() === "" ? null : Number(v);
  if (v.trim() === "") return field.nullable ? null : "";
  return v.trim();
}

function setInputValue(field, input, value) {
  if (field.type === "boolean") input.checked = !!value;
  else input.value = value == null ? "" : String(value);
}

function buildInput(field, id) {
  if (field.type === "enum") {
    return el("select", { id }, field.options.map((o) => el("option", { value: o, text: o })));
  }
  if (field.type === "boolean") return el("input", { id, type: "checkbox" });
  if (field.type === "integer") {
    return el("input", { id, type: "number", step: "1", min: field.min, max: field.max, inputmode: "numeric" });
  }
  return el("input", { id, type: field.secret ? "password" : "text", spellcheck: "false", autocomplete: "off", placeholder: field.nullable ? "not set" : null });
}

function sourceBadge(source) {
  if (!source || source === "default") return el("span", { class: "badge", text: "default" });
  if (source === "file") return el("span", { class: "badge file", text: "custom" });
  return el("span", { class: "badge env", title: "Set by an environment variable in your MCP client config", text: source.replace(/^env:/, "env ") });
}

function renderField(field, sectionPath) {
  const id = `${sectionPath.join(".")}.${field.key}`;
  const input = buildInput(field, `f-${id}`);
  const fileValue = dig(state.fileData, [...sectionPath, field.key]);
  const initial = fileValue !== undefined ? fileValue : field.default;
  setInputValue(field, input, initial);

  const source = state.sources[id];
  const effective = dig(state.values, [...sectionPath, field.key]);
  const envNote = source?.startsWith("env:")
    ? el("div", { class: "note env" }, `Currently overridden by ${source.slice(4)} = `, el("code", { text: field.secret ? "(hidden)" : String(effective) }), ". Saving here has no effect until that variable is removed.")
    : null;

  const reset = el("button", {
    type: "button", class: "link", text: "Reset",
    title: `Default: ${field.default ?? "not set"}`,
    onclick: () => { setInputValue(field, input, field.default); updateDirty(); },
  });

  const row = el("div", { class: `field${field.advanced ? " advanced" : ""}`, "data-id": id },
    el("div", { class: "field-head" },
      el("label", { for: `f-${id}`, text: field.label }),
      sourceBadge(source),
      field.restart ? el("span", { class: "badge restart", title: "Applies after Claude Desktop restarts the server", text: "restart" }) : null,
      el("span", { class: "spacer" }),
      reset
    ),
    input,
    el("div", { class: "help" }, field.help, field.default != null ? el("span", { class: "muted" }, " Default: ", el("code", { text: String(field.default) })) : null),
    envNote,
    el("div", { class: "error", "aria-live": "polite" })
  );
  input.addEventListener("input", updateDirty);
  input.addEventListener("change", updateDirty);
  controls.set(id, { field, section: sectionPath, input, initial, row });
  return row;
}

function renderSection(section, sectionPath, extraClass = "") {
  return el("section", { class: `card ${extraClass}` },
    el("h2", { text: section.label }),
    section.description ? el("p", { class: "muted", text: section.description }) : null,
    section.fields.map((f) => renderField(f, sectionPath))
  );
}

function render() {
  controls.clear();
  $("#version").textContent = `v${state.version}`;
  $("#file-path").textContent = state.file;
  $("#file-state").textContent = state.fileError
    ? ""
    : state.fileExists ? "Holds your overrides." : "Not created yet. Everything uses the defaults; saving creates it.";

  const warnings = [state.fileError, ...state.warnings].filter(Boolean);
  $("#warnings").replaceChildren(...warnings.map((w) => el("div", { class: "note warn", text: w })));

  const { server, cloud, providers } = state.schema;
  $("#sections").replaceChildren(
    renderSection(server, ["server"]),
    cloud ? renderSection(cloud, ["cloud"]) : null,
    el("h2", { class: "group", text: "Providers" }),
    ...providers.map((p) => renderSection(p, ["providers", p.id], "provider"))
  );
  $("#file-preview").textContent = JSON.stringify(state.fileData, null, 2) || "{}";
  applyAdvanced();
  updateDirty();
}

function collectUpdate() {
  const update = {};
  for (const { field, section, input, initial } of controls.values()) {
    const value = inputValue(field, input);
    if (sameValue(value, initial)) continue;
    let target = update;
    for (const k of section) target = target[k] ??= {};
    // a value equal to the default is sent as null, which removes it from the file
    target[field.key] = sameValue(value, field.default) ? null : value;
  }
  return update;
}

function updateDirty() {
  let dirty = 0;
  for (const { field, input, initial, row } of controls.values()) {
    const changed = !sameValue(inputValue(field, input), initial);
    row.classList.toggle("dirty", changed);
    if (changed) dirty++;
  }
  $("#save").disabled = dirty === 0;
  $("#save").textContent = dirty ? `Save ${dirty} change${dirty === 1 ? "" : "s"}` : "Save";
}

function applyAdvanced() {
  document.body.classList.toggle("show-advanced", $("#show-advanced").checked);
}

function message(text, kind = "") {
  const m = $("#message");
  m.textContent = text;
  m.className = kind;
}

async function save(update) {
  for (const { row } of controls.values()) $(".error", row).textContent = "";
  try {
    $("#save").disabled = true;
    state = await api("PUT", "/api/settings", update);
    render();
    const restart = needsRestart(update);
    message(restart ? "Saved. Restart Claude Desktop for settings marked \"restart\"." : "Saved. New requests use these settings.", "ok");
  } catch (e) {
    for (const [id, err] of Object.entries(e.data?.fields || {})) {
      const c = controls.get(id);
      if (c) $(".error", c.row).textContent = err;
    }
    message(e.message, "bad");
    updateDirty();
  }
}

function needsRestart(update) {
  for (const { field, section } of controls.values()) {
    if (field.restart && dig(update, [...section, field.key]) !== undefined) return true;
  }
  return false;
}

// ---------------- bridge status ----------------
async function loadBridge() {
  const body = $("#bridge-body");
  body.textContent = "Checking...";
  try {
    const b = await api("GET", "/api/bridge");
    if (!b.running) {
      body.replaceChildren(el("span", { class: "dot" }), ` Not running on port ${b.port}. Claude Desktop starts it; settings can still be edited.`);
      return;
    }
    const s = b.status;
    const ext = s.extensionConnected
      ? `extension connected (v${s.extension?.version ?? "?"}, ${s.extension?.browser ?? "?"})`
      : "extension not connected";
    body.replaceChildren(el("span", { class: `dot ${s.extensionConnected ? "on" : "half"}` }), ` Running on port ${b.port}, ${ext}, ${s.jobsInQueue} job(s) queued.`);
  } catch (e) {
    body.textContent = e.message;
  }
}

// ---------------- boot ----------------
$("#show-advanced").addEventListener("change", applyAdvanced);
$("#refresh-bridge").addEventListener("click", loadBridge);
$("#form").addEventListener("submit", (ev) => { ev.preventDefault(); save(collectUpdate()); });
$("#reset-all").addEventListener("click", () => {
  for (const { field, input } of controls.values()) setInputValue(field, input, field.default);
  updateDirty();
  message("All fields set to defaults. Save to apply.");
});
window.addEventListener("beforeunload", (ev) => { if (!$("#save").disabled) ev.preventDefault(); });

(async () => {
  if (!token) {
    $("main").replaceChildren(el("section", { class: "card" },
      el("h2", { text: "Open settings from the PAB extension" }),
      el("p", {}, "Click the PAB icon in your browser toolbar, then Settings. The link it opens carries a private key that protects your settings.")));
    return;
  }
  try {
    state = await api("GET", "/api/settings");
    render();
    loadBridge();
  } catch (e) {
    message(e.status === 403 ? "This link has expired. Open Settings again from the PAB extension button." : e.message, "bad");
  }
})();
