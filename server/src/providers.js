/**
 * Image generation sites PAB can drive. The browser extension holds the site automation
 * (extension/providers.js); this list is what the server exposes to MCP clients.
 * A test keeps the two lists in sync.
 */
export const PROVIDERS = [
  { id: "gemini", name: "Google Gemini", home: "https://gemini.google.com/app", status: "stable" },
  { id: "chatgpt", name: "ChatGPT", home: "https://chatgpt.com/", status: "beta" },
  { id: "copilot", name: "Microsoft Copilot", home: "https://copilot.microsoft.com/", status: "beta" },
  { id: "grok", name: "Grok", home: "https://grok.com/", status: "beta" },
];

export const PROVIDER_IDS = PROVIDERS.map((p) => p.id);
export const DEFAULT_PROVIDER = "gemini";

/** @param {string} id */
export const providerById = (id) => PROVIDERS.find((p) => p.id === id) || null;
