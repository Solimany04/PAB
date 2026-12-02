// PAB - provider registry.
// One entry per image generation site. Loaded by the service worker (importScripts) and by every
// content script, so a site is added by adding an entry here plus a manifest match.
//
// Every DOM selector below is a default. The MCP server sends overrides from
// server/selectors/<provider>.json with each request, so a UI change on a site is fixed
// there without reloading the extension.
//
// Fields:
//   id, name         identifiers shown to the user
//   home             URL opened for a new chat
//   match            RegExp for URLs that belong to the provider's tab
//   signedOutUrl     RegExp: if the tab lands on such a URL the user must sign in
//   downloadUrl      RegExp for downloads the site starts from its own "download" button
//   fullSize         default capture strategy: "download" (click the site's download button and
//                    intercept it), "src" (the displayed <img> already is the original file)
//   urlUpgrade       optional rule name used by the service worker to request the original size
//   textPrefix       RegExp stripped from the start of the reply text (screen reader labels)
//   imagePrompt      whether the server should prepend "Generate an image:" to short prompts
//   minImageSize     smallest natural width/height accepted as a generated image
//   selectors        CSS selector lists, tried in order. Optional keys:
//                      inputArea       the composer around the prompt box; attachment previews are only
//                                      counted inside it (sent messages can show the same previews)
//                      uploadMenu      button that opens the site's upload menu (Gemini adds its file
//                                      inputs to the page only once that menu is open)
//                      uploadMenuItem  the menu entry that would open the file picker
//                      removeAttachment  button that removes a pending attachment from the composer
(function (root) {
  const PROVIDERS = {
    gemini: {
      id: "gemini",
      name: "Google Gemini",
      home: "https://gemini.google.com/app",
      match: /^https:\/\/gemini\.google\.com\//,
      signedOutUrl: /^https:\/\/accounts\.google\.com\//,
      downloadUrl: /^(blob:https:\/\/gemini\.google\.com|data:image\/|https:\/\/[^/]*(googleusercontent\.com|google\.com)\/)/,
      fullSize: "download",
      urlUpgrade: "googleusercontent",
      textPrefix: /^\s*Gemini said\s*/i,
      minImageSize: 256,
      selectors: {
        input: ['rich-textarea .ql-editor[contenteditable="true"]', 'div.ql-editor[contenteditable="true"]', '[contenteditable="true"][role="textbox"]', "textarea"],
        send: ["button.send-button:not([disabled])", 'button[aria-label*="Send" i]:not([disabled])', 'button[data-test-id="send-button"]:not([disabled])'],
        stop: ['button[aria-label*="Stop" i]', "button.stop"],
        response: ["model-response", '[data-test-id="model-response"]', ".model-response"],
        responseImages: ["generated-image img", "single-image img", ".generated-image img", "img.image"],
        imageContainer: ["generated-image", "single-image", ".generated-image", ".image-container"],
        downloadButton: ['button[data-test-id="download-generated-image-button"]', 'button[aria-label*="full size" i]', 'button[aria-label*="Download" i]', '[mattooltip*="Download" i]'],
        // Gemini keeps a [role=progressbar] in the page while idle; only visible ones count (see content.js)
        loading: ['[role="progressbar"]', "mat-spinner", ".loading", ".image-loading", "processing-state"],
        inputArea: ["input-area-v2", ".input-area-container", "input-container", "fieldset.input-area-container"],
        // seen live 2026-12-01: an upload adds children to .attachment-preview-wrapper inside input-area-v2
        uploadPreview: ["uploader-file-preview", '[data-test-id="file-preview"]', ".file-preview-container", ".attachment-preview-wrapper img", ".attachment-preview-wrapper > *", ".attachment-preview img"],
        // seen live 2026-12-01: no file input until the "Upload & tools" menu opens; it then adds
        // hidden inputs (input.hidden-file-input), one of them accept="image/*"
        fileInput: ['input[type="file"][accept*="image"]', 'input.hidden-file-input', 'input[type="file"]'],
        uploadMenu: ['button[aria-label="Upload & tools"]', 'button[aria-label*="upload" i]', 'button[aria-label*="Add files" i]', ".leading-actions-wrapper button.menu-button, .leading-actions-wrapper gem-icon-button button"],
        uploadMenuItem: ['[data-test-id="local-images-files-uploader-button"]', '[aria-label*="Upload files" i]', 'gem-menu-item[aria-label^="Files" i]', '[role="menuitem"][aria-label*="Upload" i]'],
        removeAttachment: ['button[aria-label*="Remove" i]', 'button[aria-label*="Delete" i]', "button.cancel-button"],
        signedOut: ['a[href*="accounts.google.com/ServiceLogin"]'],
      },
    },

    chatgpt: {
      id: "chatgpt",
      name: "ChatGPT",
      home: "https://chatgpt.com/",
      match: /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//,
      signedOutUrl: /^https:\/\/(auth\.openai\.com|chatgpt\.com\/auth\/)/,
      downloadUrl: /^(blob:https:\/\/chatgpt\.com|data:image\/|https:\/\/([^/]*\.)?(chatgpt\.com|oaiusercontent\.com)\/)/,
      // ChatGPT shows the original file (backend-api/estuary/content) scaled down with CSS.
      fullSize: "src",
      textPrefix: /^\s*ChatGPT said:?\s*/i,
      minImageSize: 256,
      selectors: {
        input: ['#prompt-textarea[contenteditable="true"]', 'div.ProseMirror[contenteditable="true"]', "textarea#prompt-textarea", "textarea[placeholder]"],
        send: ['button[data-testid="send-button"]:not([disabled])', "#composer-submit-button:not([disabled])", 'button[aria-label*="Send" i]:not([disabled])'],
        stop: ['button[data-testid="stop-button"]', 'button[aria-label*="Stop" i]'],
        response: ['article[data-turn="assistant"]', '[data-message-author-role="assistant"]'],
        turn: ['article[data-turn="assistant"]', 'article[data-testid^="conversation-turn"]'],
        responseImages: ['img[alt*="Generated image" i]', 'img[src*="/backend-api/estuary/content"]', 'img[src*="oaiusercontent.com"]'],
        imageContainer: ['[class*="group/imagegen-image"]', "figure", "div.relative"],
        downloadButton: ['button[aria-label*="Download" i]'],
        loading: ['[class*="loading-shimmer"]', '[role="progressbar"]'],
        inputArea: ["form", '[data-testid="composer"]'],
        uploadPreview: ['[data-testid*="attachment" i]', 'button[aria-label*="Remove file" i]', 'div[class*="file-tile"]'],
        removeAttachment: ['button[aria-label*="Remove file" i]', 'button[aria-label*="Remove" i]'],
        fileInput: ['input[type="file"]'],
        signedOut: ['button[data-testid="login-button"]', 'a[href*="/auth/login"]'],
      },
    },

    copilot: {
      id: "copilot",
      name: "Microsoft Copilot",
      home: "https://copilot.microsoft.com/",
      match: /^https:\/\/copilot\.microsoft\.com\//,
      signedOutUrl: /^https:\/\/login\.(live|microsoftonline)\.com\//,
      downloadUrl: /^(blob:https:\/\/copilot\.microsoft\.com|data:image\/|https:\/\/([^/]*\.)?(bing\.com|bing\.net|microsoft\.com)\/)/,
      fullSize: "download",
      urlUpgrade: "bing",
      textPrefix: /^\s*Copilot said:?\s*/i,
      minImageSize: 256,
      selectors: {
        input: ["textarea#userInput", 'textarea[data-testid="composer-input"]', 'textarea[placeholder*="Message" i]', "textarea"],
        send: ['button[data-testid="submit-button"]:not([disabled])', 'button[aria-label*="Submit" i]:not([disabled])', 'button[title*="Submit" i]:not([disabled])', 'button[aria-label*="Send" i]:not([disabled])'],
        stop: ['button[data-testid="stop-button"]', 'button[aria-label*="Stop" i]', 'button[aria-label*="Interrupt" i]'],
        response: ['[data-content="ai-message"]', '[data-testid*="ai-message" i]', 'div[class*="ai-message"]'],
        responseImages: ['img[src*="bing.com/images/blob"]', 'img[src*="/th/id/"]', 'img[src*="bing.net/th"]', 'img[alt*="image" i]'],
        imageContainer: ["figure", 'div[class*="image" i]'],
        downloadButton: ['button[aria-label*="Download" i]', 'button[title*="Download" i]'],
        loading: ['[role="progressbar"]', '[class*="loading" i]', '[class*="shimmer" i]'],
        inputArea: ["form", '[data-testid="composer"]', "#userInput-container"],
        uploadPreview: ['[data-testid*="attachment" i]', 'button[aria-label*="Remove" i]', 'img[alt*="Uploaded" i]'],
        fileInput: ['input[type="file"]'],
        removeAttachment: ['button[aria-label*="Remove" i]'],
        signedOut: ['button[aria-label*="Sign in" i]', 'button[title*="Sign in" i]'],
      },
    },

    grok: {
      id: "grok",
      name: "Grok",
      home: "https://grok.com/",
      match: /^https:\/\/grok\.com\//,
      signedOutUrl: /^https:\/\/(accounts\.x\.ai\/|grok\.com\/(sign-in|login))/,
      downloadUrl: /^(blob:https:\/\/grok\.com|data:image\/|https:\/\/([^/]*\.)?(grok\.com|x\.ai)\/)/,
      fullSize: "src",
      textPrefix: /^\s*Grok said:?\s*/i,
      minImageSize: 256,
      selectors: {
        input: ['textarea[aria-label*="Grok" i]', 'div.ProseMirror[contenteditable="true"]', 'div[contenteditable="true"]', "textarea"],
        send: ['button[type="submit"][aria-label*="Submit" i]:not([disabled])', 'button[aria-label="Submit"]:not([disabled])', 'button[type="submit"]:not([disabled])'],
        stop: ['button[aria-label*="Stop" i]', 'div[data-testid="grokTypingIndicator"]'],
        response: ['div[id^="response-"].items-start', 'div[id^="response-"]:has(.message-bubble):not(.items-end)', '[data-testid="assistant-message"]'],
        responseImages: ['img[src*="assets.grok.com"]', 'img[src*="imagine-public.x.ai"]', 'img[src*="x.ai/"]', 'img[alt*="image" i]'],
        imageContainer: ['div[class*="image" i]', "figure"],
        downloadButton: ['button[aria-label*="Download" i]'],
        loading: ['[role="progressbar"]', '[class*="animate-pulse"]'],
        inputArea: ["form"],
        uploadPreview: ['[data-testid*="attachment" i]', 'button[aria-label*="Remove" i]', 'img[alt*="Uploaded" i]'],
        fileInput: ['input[type="file"]'],
        removeAttachment: ['button[aria-label*="Remove" i]'],
        signedOut: ['a[href*="sign-in"]', 'a[href*="accounts.x.ai"]'],
      },
    },
  };

  /** The provider whose site `url` belongs to, or null. */
  function providerForUrl(url) {
    return Object.values(PROVIDERS).find((p) => p.match.test(url || "")) || null;
  }

  root.PAB_PROVIDERS = PROVIDERS;
  root.pabProviderForUrl = providerForUrl;
})(typeof self !== "undefined" ? self : globalThis);
