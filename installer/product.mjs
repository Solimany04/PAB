// Names the installer depends on, kept in one place so a rename only touches this file.
export const PRODUCT = {
  /** Display name used in installer output. */
  displayName: "PAB",
  /** Key under "mcpServers" in Claude Desktop's config, and the Claude Code server name. */
  serverKey: "pab",
  /** Older keys this installer replaces, if a user registered the server by hand. */
  legacyServerKeys: ["gemini-images", "gemini-bridge"],
  /** Extension name as the browser shows it (used in messages only). */
  extensionName: "PAB - Personal Account GenAI Bridge",
  /** Manifest names of this extension, current and older, to spot copies loaded from another folder. */
  extensionNamePatterns: [/^PAB\b/, /^Gemini Bridge\b/],
  /** Folder name of the per-user install location. */
  installDirName: "PAB",
  /** Folders (relative to the repository root) that make up the installed app. */
  appFolders: ["server", "extension"],
  /** Single files copied next to them. */
  appFiles: ["LICENSE", "README.md"],
  /** Paths skipped when copying (matched against the path relative to the repository root, with "/"). */
  skip: [/^server\/test(\/|$)/, /(^|\/)\.DS_Store$/, /(^|\/)Thumbs\.db$/],
};
