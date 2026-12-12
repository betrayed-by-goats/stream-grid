# Stream providers

A **provider** teaches Stream Grid about one streaming site. Everything site-specific lives
in a provider module in this folder. The rest of the app (grid windows, controls, library,
schedules) only talks to providers through `index.js`, so adding a site doesn't mean
touching any other files.

Twitch (`twitch.js`) is the only provider today and is the reference implementation.

## Adding a provider

1. Create `src/providers/<site>.js` that exports the object described below.
2. Register it in the `PROVIDERS` array in `src/providers/index.js`.
3. If it needs API keys, declare them in `credentials` (see below). They get their own
   section in Settings automatically, stored encrypted, with an optional `.env` fallback.

That's it. Load boxes, Pinned/Recent, profiles, schedules and live icons pick it up
automatically.

## Interface

```js
module.exports = {
  // Required. Stable, lowercase identifier. Stored on tiles, so don't rename it later.
  id: "example",

  // Required. Human-readable name.
  name: "Example",

  // Optional. The site's domains (subdomains included). Popups and links to these stay in
  // the app (e.g. login steps); links anywhere else open in the user's browser.
  hosts: ["example.com"],

  // Required. User input -> canonical page URL to load in the panel, or null if this
  // provider doesn't recognize the input. `input` is already trimmed and non-empty.
  //
  // Must be idempotent: resolve(resolve(x)) === resolve(x). The app relies on this to
  // work out which provider a saved URL belongs to.
  resolve(input) {
    return null;
  },

  // Optional. Live status for a batch of canonical URLs this provider returned from resolve().
  // Return { [url]: { live: true, name?, title?, game?, viewers?, startedAt? } | { live: false } }
  // (name/title are used in go-live notifications), leaving out any
  // URL that can't be live (VODs, clips, ...). Return null if the check couldn't be made at
  // all (no credentials, network error); the app then keeps the last known status.
  // Omit the function entirely if the site has no usable API; live icons just won't show.
  async fetchLiveStatus(urls) {
    return null;
  },

  // Optional. The site's standalone chat page for a canonical URL this provider returned,
  // or null when chat doesn't apply (e.g. a VOD). Enables the chat button's "open in
  // panel / window / browser" actions. resolve() must also accept the returned URL (and be
  // idempotent for it), since chat can be loaded into a panel like any other stream.
  chatUrl(url) {
    return null;
  },

  // Optional. API keys this provider needs, entered by the user in Settings. Each field
  // becomes an input; `secret` fields are masked and never sent back to the window.
  credentials: {
    label: "Example API",
    fields: [
      { key: "apiKey", label: "API key", secret: true },
    ],
    // Optional .env variable per field, used only when nothing is saved in Settings.
    envFallback: { apiKey: "EXAMPLE_API_KEY" },
    // Optional: where to create keys (opened in the browser) and numbered setup steps.
    helpUrl: "https://example.com/developers",
    helpSteps: ["Create an app at example.com/developers.", "Paste its API key here."],
  },

  // Required if `credentials` is declared. Called at startup and whenever the user saves or
  // clears keys, with { [field.key]: value } (empty object when not configured).
  setCredentials(values) {},

  // Optional. Checks the current keys; return { ok, message } for the Settings tab.
  async testCredentials() {
    return { ok: false, message: "Not set up." };
  },

  // Optional. Signing in with an account instead of API keys, using a device-code style
  // flow (show a code, user approves on the site, app polls). See twitch.js for a full
  // implementation. When present, Settings shows a "Connect" button with API keys as an
  // advanced alternative. Sessions are plain objects of strings, stored encrypted by main.js.
  account: {
    label: "Connect with Example",
    available: () => true,                 // false hides the button (e.g. no public client ID)
    async startLogin() {                   // -> { handle, userCode, verificationUrl, expiresIn, interval } or { error }
      return { error: "Not implemented" };
    },
    async pollLogin(handle) {              // -> { status: "pending"|"slow_down"|"done"|"denied"|"expired"|"error", message? }
      return { status: "error" };
    },
    async logout() {},                     // forget (and ideally revoke) the session
    setSession(session) {},                // restore a saved session at startup (or null)
    onSessionChanged(listener) {},         // call listener(session | null, reason?) on login/refresh/sign-out
    describe: () => ({ connected: false }), // -> { connected, name? } for "Connected as ..."
  },

  // Optional. Tweaks applied to the panel's <webview> when it shows this provider's page.
  // Either an object, or a function (settings) => object when a tweak depends on the app
  // settings (see src/settings.js). The returned object must be plain data (it's sent
  // between processes over IPC), so no functions inside it.
  webview: (settings) => ({
    // CSS injected on every page load, e.g. to hide site chrome around the player.
    css: "",
    // A trusted keypress sent once, the first time video starts playing, e.g. a site's
    // theater/fullscreen-player hotkey. Uses Electron's sendInputEvent key format.
    keyOnFirstPlay: { keyCode: "T", modifiers: ["alt"] },
    // CSS selector for the site's own chat expand/collapse button, clicked by the chat
    // button's "Show/hide in panel" action. If the button has an aria-label that changes
    // when toggled, the app also detects when the click had no effect.
    chatToggleSelector: "",
    // localStorage values set before the page's own scripts run (null = remove the key).
    // This is how a site's player can be told its starting quality, for example; map
    // settings.videoQuality ("auto", "1080p", "720p", ...) to the site's own format.
    localStorage: { "player-quality": settings.videoQuality === "auto" ? null : settings.videoQuality },
  }),
};
```

## Ordering

`resolveInput` tries providers in `PROVIDERS` order and uses the first one that accepts the
input. Twitch treats a **bare word** (e.g. `shroud`) as a channel name, so a new provider
that only matches full URLs can go anywhere in the list. If you want a prefix syntax
(`yt:somechannel`), handle that prefix in your provider's `resolve()` and put it **before**
Twitch.

## Example: a minimal page-only provider

This sketch shows how YouTube could be added back as plain webview playback (no download or
caching):

```js
// src/providers/youtube.js
function resolve(input) {
  let url;
  try {
    url = new URL(input.includes("://") ? input : `https://${input}`);
  } catch {
    return null;
  }
  const host = url.hostname.replace(/^(www|m)\./, "");
  let id = null;
  if (host === "youtube.com" && url.pathname === "/watch") id = url.searchParams.get("v");
  if (host === "youtu.be") id = url.pathname.slice(1);
  return id ? `https://www.youtube.com/watch?v=${id}` : null;
}

module.exports = {
  id: "youtube",
  name: "YouTube",
  resolve,
  webview: {
    css: `
      ytd-masthead, #secondary, #below, ytd-comments { display: none !important; }
      html, body { overflow: hidden !important; background: #000 !important; }
    `,
  },
};
```

## Out of scope for this interface

Every panel is a `<webview>` showing the provider's page. A provider that needs to do
something other than "load this URL", such as downloading video for native playback or
spawning a local process, would need a new panel type in `grid/renderer.js` and an async
resolve step in `main.js`. Talk it through in an issue before building that.
