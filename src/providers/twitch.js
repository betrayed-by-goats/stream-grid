// Twitch provider. See ./README.md for the provider interface this implements.

// Set by main.js from Settings (or .env when running from source); see setCredentials below.
let CLIENT_ID = "";
let CLIENT_SECRET = "";
// Bumped whenever the credentials change, so a token request that was already in flight
// with the old ones can't store its result.
let credentialsGeneration = 0;

// Path segments under twitch.tv that are site pages, not channel names.
const RESERVED_PATHS = new Set(["directory", "videos", "settings", "subscriptions", "inventory", "wallet", "search", "popout"]);

// Twitch logins are 4-25 chars of letters, digits and underscores (a few legacy ones are shorter).
const LOGIN_PATTERN = /^[a-z0-9_]{1,25}$/i;

const CHANNEL_URL = /^https:\/\/www\.twitch\.tv\/([a-z0-9_]+)$/;
const POPOUT_CHAT_URL = /^https:\/\/www\.twitch\.tv\/popout\/([a-z0-9_]+)\/chat\?popout=$/;

// "chat:<channel>" in a load box loads that channel's chat on its own.
const CHAT_PREFIX = /^chat:\s*(.+)$/i;

function channelUrl(login) {
  return `https://www.twitch.tv/${login.toLowerCase()}`;
}

// Twitch's standalone chat page (what the "Popout Chat" menu item opens).
function popoutChatUrl(login) {
  return `https://www.twitch.tv/popout/${login.toLowerCase()}/chat?popout=`;
}

function resolve(input) {
  const chatMatch = CHAT_PREFIX.exec(input);
  if (chatMatch) {
    const login = chatMatch[1].trim();
    return LOGIN_PATTERN.test(login) ? popoutChatUrl(login) : null;
  }

  // A bare word is treated as a channel name (unless it's one of Twitch's own site pages).
  if (LOGIN_PATTERN.test(input)) return RESERVED_PATHS.has(input.toLowerCase()) ? null : channelUrl(input);

  let parsed;
  try {
    parsed = new URL(input.includes("://") ? input : `https://${input}`);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/^(www|m)\./, "");
  const parts = parsed.pathname.split("/").filter(Boolean);

  if (host === "twitch.tv") {
    if (parts[0] === "popout" && parts[2] === "chat" && LOGIN_PATTERN.test(parts[1] || "")) {
      return popoutChatUrl(parts[1]);
    }
    if (parts[0] === "videos" && /^\d+$/.test(parts[1] || "")) {
      return `https://www.twitch.tv/videos/${parts[1]}`;
    }
    if (parts[0] && !RESERVED_PATHS.has(parts[0].toLowerCase()) && LOGIN_PATTERN.test(parts[0])) {
      return channelUrl(parts[0]);
    }
    return null;
  }

  if (host === "player.twitch.tv") {
    const channel = parsed.searchParams.get("channel");
    const video = parsed.searchParams.get("video");
    if (channel && LOGIN_PATTERN.test(channel)) return channelUrl(channel);
    if (video && /^v?\d+$/.test(video)) return `https://www.twitch.tv/videos/${video.replace(/^v/, "")}`;
  }

  return null;
}

// Only plain channel pages can be live - VODs (/videos/<id>) are skipped.
function loginFromUrl(url) {
  const match = CHANNEL_URL.exec(url || "");
  return match ? match[1] : null;
}

// The popout chat for a channel page (or a chat page itself); null for VODs.
function chatUrl(url) {
  if (POPOUT_CHAT_URL.test(url || "")) return url;
  const login = loginFromUrl(url);
  return login ? popoutChatUrl(login) : null;
}

// Without a timeout, a request that never completes (flaky network, sleep/resume) would
// leave the live-status refresh stuck forever.
const REQUEST_TIMEOUT_MS = 10000;

// ---- Authentication ----
//
// Live status needs an access token. Two ways to get one, in order of preference:
//   1. "Connect with Twitch": the user signs in through Twitch's device code flow
//      (https://dev.twitch.tv/docs/authentication/getting-tokens-oauth/#device-code-grant-flow)
//      using this project's *public* Client ID below. No secrets involved, no setup for the user.
//   2. The user's own API keys (Client ID + Secret, entered in Settings or .env), used for an
//      app access token. For people who'd rather not sign in, or forks without a public app.

// The Client ID of this project's Twitch application, registered as a "Public" client type.
// A public client's ID is meant to be shipped in apps (it can't be used to act as the app the
// way a secret can). Forks should register their own application and put its ID here.
// Empty = "Connect with Twitch" is unavailable and only API keys work.
const PUBLIC_CLIENT_ID = "2vi15gc89ru3oyv7yba2cdyyc2r4ah";

// No scopes: reading who's live needs none, so the authorize page asks for nothing beyond
// basic sign-in.
const SCOPES = "";

const ID_BASE = "https://id.twitch.tv/oauth2";

// Signed-in session: { accessToken, refreshToken, expiresAt (ms, as string), login }, or null.
// Stored encrypted by main.js; changes (refreshes, invalidation) are reported through
// sessionListener so the stored copy stays current.
let session = null;
let sessionListener = () => {};
let sessionRefresh = null;

let appToken = null;
let appTokenExpiry = 0;
// Shared by concurrent callers so a burst of refreshes makes one token request, not several.
let appTokenRequest = null;

async function postForm(url, params) {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params).toString(),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    // some error responses have no JSON body
  }
  return { res, data };
}

// Asks Twitch for an app access token. Returns { token, expiresIn } or { error } with a
// message suitable for showing in Settings.
async function fetchAppToken(clientId, clientSecret) {
  try {
    const { res, data } = await postForm(`${ID_BASE}/token`, {
      client_id: clientId,
      client_secret: clientSecret,
      grant_type: "client_credentials",
    });
    if (res.status === 400 || res.status === 401 || res.status === 403) {
      return { error: "Twitch rejected these credentials. Check the Client ID and Secret." };
    }
    if (!res.ok) return { error: `Twitch returned an error (${res.status}). Try again later.` };
    return { token: data.access_token, expiresIn: data.expires_in };
  } catch {
    return { error: "Couldn't reach Twitch. Check your internet connection." };
  }
}

async function requestAppToken() {
  const generation = credentialsGeneration;
  const result = await fetchAppToken(CLIENT_ID, CLIENT_SECRET);
  if (!result.token || generation !== credentialsGeneration) return null;
  appToken = result.token;
  appTokenExpiry = Date.now() + (result.expiresIn - 60) * 1000;
  return appToken;
}

function setSession(next) {
  session = next && next.accessToken && next.refreshToken ? { ...next } : null;
}

// Replaces the session and tells main.js, which persists it (or deletes it when null).
// `reason` explains a forced sign-out in Settings.
function updateSession(next, reason) {
  setSession(next);
  sessionListener(session, reason || null);
}

// Swaps the refresh token for a new access token. Public clients get a new single-use refresh
// token each time. A rejected refresh token means the user has to connect again (e.g. they
// disconnected the app on Twitch, or it went unused for about 30 days); network errors just
// keep the session for the next attempt.
async function refreshSession() {
  const current = session;
  try {
    const { res, data } = await postForm(`${ID_BASE}/token`, {
      client_id: PUBLIC_CLIENT_ID,
      grant_type: "refresh_token",
      refresh_token: current.refreshToken,
    });
    if (session !== current) return; // disconnected or replaced meanwhile
    if (res.status === 400 || res.status === 401) {
      updateSession(null, "Your Twitch connection expired. Connect again to keep live status working.");
      return;
    }
    if (!res.ok) return;
    updateSession({
      ...current,
      accessToken: data.access_token,
      refreshToken: data.refresh_token || current.refreshToken,
      expiresAt: String(Date.now() + data.expires_in * 1000),
    });
  } catch {
    // offline; try again on the next check
  }
}

// -> { clientId, token } for Helix requests, or null if no way to authenticate right now.
async function getAuth() {
  if (session && PUBLIC_CLIENT_ID) {
    if (Date.now() > Number(session.expiresAt) - 60 * 1000) {
      if (!sessionRefresh) sessionRefresh = refreshSession().finally(() => (sessionRefresh = null));
      await sessionRefresh;
    }
    return session ? { clientId: PUBLIC_CLIENT_ID, token: session.accessToken, viaSession: true } : null;
  }
  if (!CLIENT_ID || !CLIENT_SECRET) return null;
  if (!(appToken && Date.now() < appTokenExpiry)) {
    if (!appTokenRequest) appTokenRequest = requestAppToken().finally(() => (appTokenRequest = null));
    await appTokenRequest;
  }
  return appToken ? { clientId: CLIENT_ID, token: appToken, viaSession: false } : null;
}

// Twitch can revoke a token before its stated expiry; forget it so the next call gets a
// fresh one instead of failing until the old expiry time.
function invalidateToken(auth) {
  if (auth && auth.viaSession) {
    if (session) session = { ...session, expiresAt: "0" };
  } else {
    appToken = null;
    appTokenExpiry = 0;
  }
}

// ---- "Connect with Twitch" (device code flow) ----

// Step 1: ask Twitch for a code. The user approves it on Twitch's site (the verification URL
// already includes the code). Returns what main.js needs to show and poll, or { error }.
async function startLogin() {
  if (!PUBLIC_CLIENT_ID) return { error: "Connect with Twitch isn't available in this build." };
  try {
    const { res, data } = await postForm(`${ID_BASE}/device`, { client_id: PUBLIC_CLIENT_ID, scopes: SCOPES });
    if (!res.ok || !data.device_code) return { error: `Twitch returned an error (${res.status}). Try again later.` };
    return {
      handle: data.device_code,
      userCode: data.user_code,
      verificationUrl: data.verification_uri,
      expiresIn: data.expires_in,
      interval: data.interval || 5,
    };
  } catch {
    return { error: "Couldn't reach Twitch. Check your internet connection." };
  }
}

// Step 2, repeated every `interval` seconds until it's not "pending".
// -> { status: "pending" | "slow_down" | "done" | "denied" | "expired" | "error", message? }
// On "done" the session is active (and reported to main.js through the listener).
async function pollLogin(handle) {
  try {
    const { res, data } = await postForm(`${ID_BASE}/token`, {
      client_id: PUBLIC_CLIENT_ID,
      scopes: SCOPES,
      device_code: handle,
      grant_type: "urn:ietf:params:oauth:grant-type:device_code",
    });
    if (res.ok && data.access_token) {
      const login = await fetchLogin(data.access_token);
      updateSession({
        accessToken: data.access_token,
        refreshToken: data.refresh_token,
        expiresAt: String(Date.now() + data.expires_in * 1000),
        login: login || "",
      });
      return { status: "done" };
    }
    const message = String(data.message || "").toLowerCase();
    if (message.includes("pending")) return { status: "pending" };
    if (message.includes("slow_down")) return { status: "slow_down" };
    if (message.includes("denied")) return { status: "denied", message: "The request was declined on Twitch." };
    if (message.includes("invalid device code") || message.includes("expired")) {
      return { status: "expired", message: "The code expired. Click Connect to try again." };
    }
    return { status: "error", message: `Twitch returned an error (${res.status}).` };
  } catch {
    return { status: "pending" }; // transient network problem; keep polling until the code expires
  }
}

// The signed-in account's login name, shown as "Connected as ...".
async function fetchLogin(accessToken) {
  try {
    const res = await fetch(`${ID_BASE}/validate`, {
      headers: { Authorization: `OAuth ${accessToken}` },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return (await res.json()).login || null;
  } catch {
    return null;
  }
}

// Disconnects: forgets the session and asks Twitch to revoke the token (best effort).
async function logout() {
  const current = session;
  updateSession(null);
  if (!current) return;
  try {
    await postForm(`${ID_BASE}/revoke`, { client_id: PUBLIC_CLIENT_ID, token: current.accessToken });
  } catch {
    // offline; the token expires on its own within hours
  }
}

// Helix "Get Streams" accepts at most 100 logins per request.
const HELIX_BATCH_SIZE = 100;

async function fetchLiveStatus(urls) {
  const loginToUrl = new Map();
  for (const url of urls) {
    const login = loginFromUrl(url);
    if (login) loginToUrl.set(login, url);
  }
  if (loginToUrl.size === 0) return {};

  const auth = await getAuth();
  if (!auth) return null;

  const logins = [...loginToUrl.keys()];
  const liveInfo = new Map();
  try {
    for (let i = 0; i < logins.length; i += HELIX_BATCH_SIZE) {
      const params = new URLSearchParams();
      logins.slice(i, i + HELIX_BATCH_SIZE).forEach((login) => params.append("user_login", login));
      const res = await fetch(`https://api.twitch.tv/helix/streams?${params}`, {
        headers: { "Client-Id": auth.clientId, Authorization: `Bearer ${auth.token}` },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      if (res.status === 401) invalidateToken(auth);
      if (!res.ok) return null;
      const data = await res.json();
      // Get Streams only returns channels that are live; anything missing is offline.
      for (const stream of data.data || []) {
        liveInfo.set(stream.user_login.toLowerCase(), {
          name: stream.user_name || stream.user_login,
          title: stream.title || "",
          game: stream.game_name || "",
          viewers: Number.isFinite(stream.viewer_count) ? stream.viewer_count : null,
          startedAt: stream.started_at || null,
        });
      }
    }
  } catch {
    return null;
  }

  const result = {};
  for (const [login, url] of loginToUrl) {
    const info = liveInfo.get(login);
    result[url] = info ? { live: true, ...info } : { live: false };
  }
  return result;
}

// App quality setting -> Twitch's quality group name. The player only honors an exact match
// against what the channel offers (checked against live streams: an unavailable name like
// "720p30" on a 720p60-only channel falls back to Twitch's automatic choice). These are the
// names Twitch's standard transcode ladder uses.
const QUALITY_GROUPS = {
  "1080p": "1080p60",
  "720p": "720p60",
  "480p": "480p30",
  "360p": "360p30",
  "160p": "160p30",
};

function webview(settings) {
  const group = QUALITY_GROUPS[settings.videoQuality];
  return {
    // Twitch's own Alt+T hotkey toggles theater mode (player fills the page).
    keyOnFirstPlay: { keyCode: "T", modifiers: ["alt"] },
    // The expand/collapse button on the chat column, which also works in theater mode.
    chatToggleSelector: '[data-a-target="right-column__toggle-collapse-btn"]',
    // The player reads its starting quality from this key when it loads. null removes it,
    // which puts the player back on Auto.
    localStorage: {
      "video-quality": group ? JSON.stringify({ default: group }) : null,
    },
  };
}

function setCredentials({ clientId = "", clientSecret = "" } = {}) {
  if (clientId === CLIENT_ID && clientSecret === CLIENT_SECRET) return;
  CLIENT_ID = clientId;
  CLIENT_SECRET = clientSecret;
  credentialsGeneration++;
  invalidateToken({ viaSession: false });
}

async function testCredentials() {
  if (!CLIENT_ID || !CLIENT_SECRET) return { ok: false, message: "Not set up." };
  const result = await fetchAppToken(CLIENT_ID, CLIENT_SECRET);
  return result.token ? { ok: true, message: "Working. Live status is enabled." } : { ok: false, message: result.error };
}

module.exports = {
  id: "twitch",
  name: "Twitch",
  // The site's domain (subdomains included): pages here may open in app windows (e.g. login
  // popups) instead of the browser.
  hosts: ["twitch.tv"],
  resolve,
  fetchLiveStatus,
  chatUrl,
  webview,
  // API credentials, entered in Settings. Only used for live/offline status (app access
  // token, no user login), so the app never sees or needs your Twitch account.
  credentials: {
    label: "Twitch: live status & notifications",
    fields: [
      { key: "clientId", label: "Client ID" },
      { key: "clientSecret", label: "Client Secret", secret: true },
    ],
    // Read from .env when nothing is saved in Settings (handy when running from source).
    envFallback: { clientId: "TWITCH_API_CLIENT_ID", clientSecret: "TWITCH_API_CLIENT_SECRET" },
    helpUrl: "https://dev.twitch.tv/console/apps/create",
    helpSteps: [
      "Open the Twitch developer console (button below) and log in. Two-factor authentication must be enabled on the account.",
      'Register an application: any name, OAuth Redirect URL "http://localhost", Category "Application Integration", Client Type "Confidential".',
      'Open the new application, copy its Client ID, then click "New Secret" and copy the Client Secret.',
      "Paste both here and click Save.",
    ],
  },
  setCredentials,
  testCredentials,
  // Signing in with a Twitch account instead of API keys (takes priority when connected).
  account: {
    label: "Connect with Twitch",
    available: () => Boolean(PUBLIC_CLIENT_ID),
    startLogin,
    pollLogin,
    logout,
    setSession,
    onSessionChanged: (listener) => {
      sessionListener = listener;
    },
    describe: () => (session ? { connected: true, name: session.login || "your Twitch account" } : { connected: false }),
  },
};
