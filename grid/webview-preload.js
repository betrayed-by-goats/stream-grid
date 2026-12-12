// Runs inside every panel's page, before the page's own scripts (attached to each <webview>
// by main.js's will-attach-webview handler). It asks main.js what the page's provider wants
// set up (see pageSetup in src/providers/index.js) and applies it. Currently that's only
// localStorage, e.g. Twitch's starting video quality, which the site's player reads once
// as it loads, so setting it any later would have no effect until the next reload.
const { ipcRenderer } = require("electron");

try {
  const setup = ipcRenderer.sendSync("webview:page-setup", location.href) || {};
  for (const [key, value] of Object.entries(setup.localStorage || {})) {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  }
} catch {
  // about:blank, or a page that doesn't allow storage access: nothing to set up.
}
