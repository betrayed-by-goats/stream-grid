// Provider registry: the only place the rest of the app learns which streaming sites exist.
// To add a site, write a module next to this one (see ./README.md) and add it to PROVIDERS.
const twitch = require("./twitch");

// Checked in order; the first provider whose resolve() accepts the input wins. Twitch claims
// bare words (e.g. "shroud") as channel names, so put providers that only match full URLs
// before it if they could ever overlap.
const PROVIDERS = [twitch];

const byId = new Map(PROVIDERS.map((provider) => [provider.id, provider]));

// User-typed text -> { url, providerId }, or null if no provider recognizes it.
function resolveInput(raw) {
  const text = (raw || "").trim();
  if (!text) return null;
  for (const provider of PROVIDERS) {
    const url = provider.resolve(text);
    if (url) return { url, providerId: provider.id };
  }
  return null;
}

// Which provider a canonical URL (one previously returned by resolveInput) belongs to.
// Relies on resolve() being idempotent for its own canonical URLs.
function providerIdForUrl(url) {
  const resolved = url ? resolveInput(url) : null;
  return resolved && resolved.url === url ? resolved.providerId : null;
}

// urls -> { [url]: { live, game?, startedAt? } } for every url some provider could check.
// URLs whose provider has no live-status support, or whose check failed, are left out;
// `previous` is used to keep the last known value for those failed checks instead of
// dropping them (so a flaky network doesn't flicker every icon to "unknown").
async function fetchLiveStatus(urls, previous = {}) {
  const urlsByProvider = new Map();
  for (const url of new Set(urls.filter(Boolean))) {
    const provider = byId.get(providerIdForUrl(url));
    if (!provider || !provider.fetchLiveStatus) continue;
    if (!urlsByProvider.has(provider)) urlsByProvider.set(provider, []);
    urlsByProvider.get(provider).push(url);
  }

  const results = await Promise.all(
    [...urlsByProvider].map(async ([provider, providerUrls]) => {
      const status = await provider.fetchLiveStatus(providerUrls).catch(() => null);
      if (status) return status;
      return Object.fromEntries(providerUrls.filter((url) => previous[url]).map((url) => [url, previous[url]]));
    })
  );
  return Object.assign({}, ...results);
}

// A provider's `webview` can be a plain object or a function of the app settings (for
// tweaks that depend on them, like Twitch's starting quality).
function webviewHintsFor(provider, settings) {
  const hints = typeof provider.webview === "function" ? provider.webview(settings) : provider.webview;
  return hints || {};
}

// The standalone chat page for a canonical URL, or null if its provider has no chat
// (or the URL is something chat doesn't apply to, like a VOD).
function chatUrlFor(url) {
  const provider = byId.get(providerIdForUrl(url));
  return provider && provider.chatUrl ? provider.chatUrl(url) || null : null;
}

// ---- API credentials (see `credentials` in each provider and src/credentials.js) ----

// Applies credentials to every provider that declares any. `saved` is what's stored in
// Settings ({ [providerId]: { field: value } }); `env` is the parsed .env file, used for a
// provider only when nothing for it is saved in Settings. Returns where each provider's
// credentials came from: "settings", "env" or "none".
function applyCredentials(saved, env) {
  const sources = {};
  for (const provider of PROVIDERS) {
    const spec = provider.credentials;
    if (!spec || !provider.setCredentials) continue;
    const fromSettings = saved[provider.id] || {};
    const fromEnv = Object.fromEntries(
      Object.entries(spec.envFallback || {}).map(([key, envName]) => [key, env[envName] || ""])
    );
    const complete = (values) => spec.fields.every((field) => values[field.key]);
    let values = {};
    let source = "none";
    if (Object.keys(fromSettings).length > 0) {
      values = fromSettings;
      source = "settings";
    } else if (complete(fromEnv)) {
      values = fromEnv;
      source = "env";
    }
    provider.setCredentials(values);
    sources[provider.id] = source;
  }
  return sources;
}

// What the Settings tab needs to render each provider's credential fields. Secret values are
// never sent to the window, only whether one is saved.
function describeCredentials(saved, sources) {
  return PROVIDERS.filter((provider) => provider.credentials).map((provider) => {
    const spec = provider.credentials;
    const values = saved[provider.id] || {};
    return {
      providerId: provider.id,
      label: spec.label,
      helpUrl: spec.helpUrl || null,
      helpSteps: spec.helpSteps || [],
      source: sources[provider.id] || "none",
      fields: spec.fields.map((field) => ({
        key: field.key,
        label: field.label,
        secret: Boolean(field.secret),
        hasValue: Boolean(values[field.key]),
        value: field.secret ? "" : values[field.key] || "",
      })),
    };
  });
}

function credentialSpec(providerId) {
  const provider = byId.get(providerId);
  return provider && provider.credentials ? provider.credentials : null;
}

// Whether a URL is on one of the providers' own sites (see `hosts` in each provider).
function isProviderHost(url) {
  let host;
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "https:") return false;
    host = parsed.hostname.toLowerCase();
  } catch {
    return false;
  }
  return PROVIDERS.some((provider) =>
    (provider.hosts || []).some((domain) => host === domain || host.endsWith(`.${domain}`))
  );
}

// Providers that support signing in with an account (see `account` in src/providers/README.md).
function accountProviders() {
  return PROVIDERS.filter((provider) => provider.account).map((provider) => ({ providerId: provider.id, account: provider.account }));
}

function accountFor(providerId) {
  const provider = byId.get(providerId);
  return provider && provider.account ? provider.account : null;
}

async function testCredentials(providerId) {
  const provider = byId.get(providerId);
  if (!provider || !provider.testCredentials) return { ok: false, message: "Not supported." };
  return provider.testCredentials();
}

// Plain-data webview tweaks per provider, sent to each grid window (see grid/renderer.js).
function webviewHints(settings) {
  return Object.fromEntries(PROVIDERS.map((provider) => [provider.id, webviewHintsFor(provider, settings)]));
}

// What grid/webview-preload.js should do before a page's own scripts run: currently just
// localStorage values to set (string) or remove (null). Looked up from the page's actual
// URL, since the preload runs inside the page and doesn't know which tile it belongs to.
function pageSetup(pageUrl, settings) {
  const resolved = resolveInput(pageUrl);
  const provider = resolved && byId.get(resolved.providerId);
  if (!provider) return {};
  return { localStorage: webviewHintsFor(provider, settings).localStorage || {} };
}

module.exports = {
  resolveInput,
  providerIdForUrl,
  fetchLiveStatus,
  webviewHints,
  pageSetup,
  chatUrlFor,
  applyCredentials,
  describeCredentials,
  credentialSpec,
  testCredentials,
  accountProviders,
  accountFor,
  isProviderHost,
};
