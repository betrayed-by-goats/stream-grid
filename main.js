const { app, BrowserWindow, ipcMain, session, shell, dialog, safeStorage, Notification, clipboard } = require("electron");
const path = require("path");
const fs = require("fs");
const { pathToFileURL } = require("url");
const crypto = require("crypto");
const providers = require("./src/providers");
const { createSettingsStore, sanitize: sanitizeSettings, RESTART_REQUIRED } = require("./src/settings");
const { createExtensionManager } = require("./src/extensions");
const { createHotkeyHandler } = require("./src/hotkeys");
const { createCredentialStore } = require("./src/credentials");
const { ENV } = require("./src/env");

// Pin the data folder name, so it stays the same whether running from source or as the
// packaged "Stream Grid" app (whose display name would otherwise change the folder, making
// existing users start with an empty library).
app.setPath("userData", path.join(app.getPath("appData"), "stream-grid-electron"));

// Window/taskbar icon (also used by the packaged app; see "build" in package.json).
const APP_ICON = path.join(__dirname, "build", "icon.png");

// `--profile=<name>` runs the app with its own separate data folder: its own library,
// settings, extensions and Twitch login, with nothing shared with the normal one. Handy for a
// clean demo/screenshot setup, or for keeping different setups apart. Must run before anything
// reads the userData path.
const PROFILE_ARG = process.argv.find((arg) => arg.startsWith("--profile="));
const PROFILE_NAME = PROFILE_ARG
  ? PROFILE_ARG.slice("--profile=".length).toLowerCase().replace(/[^a-z0-9-]/g, "") || null
  : null;
if (PROFILE_NAME) {
  app.setPath("userData", `${app.getPath("userData")}-${PROFILE_NAME}`);
}

// One running copy per data folder: launching the app again just brings the existing Controls
// window forward (two copies would fight over the same library and browser profile). Separate
// --profile copies have their own data folder, so they can still run side by side.
const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) {
  app.quit();
} else {
  app.on("second-instance", () => raiseControls());
}

// Windows only shows an app's notifications (go-live alerts) if it has an app ID; this matches
// "appId" in package.json's build config.
if (process.platform === "win32") app.setAppUserModelId("io.github.betrayed-by-goats.stream-grid");

const RECENT_LIMIT = 15;
const libraryFile = () => path.join(app.getPath("userData"), "library.json");

// startupProfileId: the profile the primary grid opens with at launch (null = empty 2x2).
// speedDial: nine slots ({ raw, url } or null) loaded with the speed-dial shortcut (src/hotkeys.js).
// Pinned entries may carry notify: true to get a desktop notification when they go live.
const SPEED_DIAL_SLOTS = 9;
const emptyLibrary = () => ({
  profiles: [],
  recent: [],
  pinned: [],
  schedules: [],
  startupProfileId: null,
  speedDial: Array(SPEED_DIAL_SLOTS).fill(null),
});
let library = emptyLibrary();

function loadLibrary() {
  try {
    const parsed = JSON.parse(fs.readFileSync(libraryFile(), "utf-8"));
    // Entries are checked one by one, so a hand-edited or partly damaged file loses only the
    // broken entries instead of crashing schedule checks or profile loading later.
    const list = (value, isValid) => (Array.isArray(value) ? value.filter(isValid) : []);
    const isObject = (v) => v && typeof v === "object";
    library = {
      profiles: list(parsed.profiles, (p) => isObject(p) && typeof p.id === "string" && Array.isArray(p.tiles)),
      recent: list(parsed.recent, (e) => isObject(e) && typeof e.raw === "string" && e.raw),
      pinned: list(parsed.pinned, (e) => isObject(e) && typeof e.raw === "string" && e.raw),
      schedules: list(
        parsed.schedules,
        (s) =>
          isObject(s) &&
          typeof s.id === "string" &&
          typeof s.raw === "string" &&
          Array.isArray(s.days) &&
          /^([01]\d|2[0-3]):[0-5]\d$/.test(s.time || "")
      ),
      startupProfileId: typeof parsed.startupProfileId === "string" ? parsed.startupProfileId : null,
      speedDial: Array.from({ length: SPEED_DIAL_SLOTS }, (_, i) => {
        const entry = Array.isArray(parsed.speedDial) ? parsed.speedDial[i] : null;
        return entry && typeof entry.raw === "string" && entry.raw ? { raw: entry.raw, url: "" } : null;
      }),
    };
  } catch {
    library = emptyLibrary();
  }
  if (!library.profiles.some((p) => p.id === library.startupProfileId)) library.startupProfileId = null;
  // Re-resolve every saved entry so its url matches the current providers' canonical form.
  // Entries no provider recognizes keep their raw text (so nothing is lost from the file) but
  // get an empty url, so they simply have no live icon.
  for (const entry of [...library.recent, ...library.pinned, ...library.speedDial.filter(Boolean)]) {
    entry.url = resolveUrl(entry.raw);
  }
  // Older versions could store the same channel twice under different spellings ("Alveus" and
  // "alveus"); keep the first of each, carrying over a go-live bell from any duplicate.
  library.recent = dedupeByChannel(library.recent);
  library.pinned = dedupeByChannel(library.pinned, (kept, dupe) => {
    if (dupe.notify) kept.notify = true;
  });
}

// Two entries are the same channel if they resolve to the same page (or, when nothing
// recognizes them, have the same text).
function sameChannel(a, b) {
  return a.url && b.url ? a.url === b.url : a.raw === b.raw;
}

function dedupeByChannel(entries, merge = () => {}) {
  const kept = [];
  for (const entry of entries) {
    const existing = kept.find((k) => sameChannel(k, entry));
    if (existing) merge(existing, entry);
    else kept.push(entry);
  }
  return kept;
}

// Writes to a temp file and renames it over the real one, so a crash or power loss mid-write
// can't leave a truncated library.json. That matters because loadLibrary treats an unreadable
// file as empty, and the next save would then overwrite all saved profiles/pins/schedules.
function saveLibrary() {
  const target = libraryFile();
  const temp = `${target}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(library, null, 2));
  fs.renameSync(temp, target);
}

function recordRecent(raw, url) {
  library.recent = library.recent.filter((entry) => !sameChannel(entry, { raw, url }));
  library.recent.unshift({ raw, url });
  library.recent = library.recent.slice(0, RECENT_LIMIT);
}

function togglePin(raw, url) {
  const target = { raw, url };
  const exists = library.pinned.some((entry) => sameChannel(entry, target));
  if (exists) {
    library.pinned = library.pinned.filter((entry) => !sameChannel(entry, target));
  } else {
    library.pinned.push({ raw, url });
  }
}

function resolveUrl(raw) {
  const resolved = providers.resolveInput(raw);
  return resolved ? resolved.url : "";
}

// url -> { live, game?, startedAt? } for every channel some provider can check.
// See fetchLiveStatus in src/providers/index.js.
let liveStatus = {};

function broadcastLiveStatus() {
  if (controlsWindow && !controlsWindow.isDestroyed()) {
    controlsWindow.webContents.send("live:changed", liveStatus);
  }
}

// Called after every load/unload/pin/layout change as well as on a timer, so calls can
// overlap. Only one fetch runs at a time; any calls made meanwhile collapse into a single
// follow-up run. That keeps a burst of changes from firing a burst of API requests, and
// stops a slow older response from overwriting a newer one.
let liveRefreshRunning = false;
let liveRefreshQueued = false;

async function refreshLiveStatus() {
  if (liveRefreshRunning) {
    liveRefreshQueued = true;
    return;
  }
  liveRefreshRunning = true;
  try {
    do {
      liveRefreshQueued = false;
      const urls = [
        ...[...grids.values()].flatMap((gridState) => gridState.tiles.map((tile) => tile.url)),
        ...library.pinned.map((entry) => entry.url),
        ...library.recent.map((entry) => entry.url),
        ...library.speedDial.filter(Boolean).map((entry) => entry.url),
      ];
      const previous = liveStatus;
      liveStatus = await providers.fetchLiveStatus(urls, liveStatus);
      notifyGoLives(previous, liveStatus);
      broadcastLiveStatus();
    } while (liveRefreshQueued);
  } finally {
    liveRefreshRunning = false;
  }
}

// ---- Go-live notifications ----

// Kept referenced until clicked/closed; otherwise a notification object can be garbage
// collected and its click handler silently lost.
const activeNotifications = new Set();

// Notifies for belled Pinned channels that were confirmed offline last check and are live
// now. Only offline -> live counts, so channels already live at startup (or right after the
// API keys change, which resets live status) don't produce a burst of notifications.
function notifyGoLives(previous, next) {
  if (!settings.notificationsEnabled || !Notification.isSupported()) return;
  for (const entry of library.pinned) {
    if (!entry.notify || !entry.url) continue;
    const before = previous[entry.url];
    const now = next[entry.url];
    if (before && before.live === false && now && now.live) showGoLiveNotification(entry, now);
  }
}

function showGoLiveNotification(entry, info) {
  const body = [info.game, info.title].filter(Boolean).join(" · ");
  const notification = new Notification({
    title: `${info.name || entry.raw} is live`,
    body: body || "Click to pick a panel for it.",
    silent: false,
  });
  activeNotifications.add(notification);
  const release = () => activeNotifications.delete(notification);
  notification.on("close", release);
  notification.on("click", () => {
    release();
    // Bring up Controls and ask which panel to load it into (see controls/renderer.js).
    if (controlsWindow && !controlsWindow.isDestroyed()) {
      if (controlsWindow.isMinimized()) controlsWindow.restore();
      controlsWindow.show();
      controlsWindow.focus();
      if (entry.raw) {
        controlsWindow.webContents.send("notification:pick-panel", { raw: entry.raw, name: info.name || entry.raw });
      }
    }
  });
  notification.show();
}

// Schedule times are wall-clock times in the computer's own time zone, so "20:00" means 8pm
// wherever the user is, and daylight-saving changes are handled by the system clock.
function getLocalParts(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  return {
    day: date.getDay(),
    time: `${pad(date.getHours())}:${pad(date.getMinutes())}`,
    dateKey: `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`,
  };
}

// How late a schedule can be and still auto-load with no questions asked. Change this
// number if 60 minutes isn't the right cutoff for you.
const CATCHUP_GRACE_MINUTES = 60;

function minutesSinceMidnight(hhmm) {
  const [h, m] = hhmm.split(":").map(Number);
  return h * 60 + m;
}

// Resolved once per (schedule, local calendar day): either fired or explicitly skipped.
// In-memory only (not persisted) - a fresh app launch re-evaluates today's schedules.
const resolvedDateByScheduleId = new Map();

// A schedule "fires" the moment its time arrives (or, if the app wasn't running then,
// the first check afterward). Inside the grace window it just loads. Past the grace
// window it only catches up if its provider confirms the channel is still live right
// now - otherwise it's treated as missed for today and left alone.
async function checkSchedules() {
  const { day, time, dateKey } = getLocalParts();
  const nowMinutes = minutesSinceMidnight(time);

  for (const schedule of library.schedules) {
    if (!schedule.enabled) continue;
    if (!schedule.days.includes(day)) continue;
    if (resolvedDateByScheduleId.get(schedule.id) === dateKey) continue;

    const scheduledMinutes = minutesSinceMidnight(schedule.time);
    if (nowMinutes < scheduledMinutes) continue;

    const lateBy = nowMinutes - scheduledMinutes;
    if (lateBy <= CATCHUP_GRACE_MINUTES) {
      resolvedDateByScheduleId.set(schedule.id, dateKey);
      triggerSchedule(schedule);
      continue;
    }

    // Past the grace window: decide once, right now, and don't revisit today.
    resolvedDateByScheduleId.set(schedule.id, dateKey);
    const url = resolveUrl(schedule.raw);
    const status = url ? await providers.fetchLiveStatus([url]) : {};
    if (status[url] && status[url].live) {
      triggerSchedule(schedule);
    }
  }
}

// Placement order: the schedule's preferred panel (if the current layout has that many
// tiles) always wins; otherwise the first empty tile; otherwise the first tile holding a
// manually-loaded (non-scheduled) stream; otherwise the currently-scheduled tile whose
// own schedule time is earliest in the day (so a later-firing schedule can bump an
// earlier one out, per the FOO/BAR example).
// Schedules always target the primary grid (the one open at startup) - a schedule has no
// concept of "which window" yet, so there's one designated place for them to land.
function triggerSchedule(schedule) {
  if (!primaryGridId) return;
  const gridState = grids.get(primaryGridId);
  if (!gridState) return;

  const resolved = providers.resolveInput(schedule.raw);
  if (!resolved) return;

  const count = gridState.tiles.length;
  let target = -1;

  if (schedule.preferredPanel >= 1 && schedule.preferredPanel <= count) {
    target = schedule.preferredPanel - 1;
  }
  if (target === -1) {
    target = gridState.tiles.findIndex((tile) => !tile.raw);
  }
  if (target === -1) {
    target = gridState.tiles.findIndex((tile) => !tile.scheduleOrigin);
  }
  if (target === -1) {
    target = 0;
    let earliestTime = gridState.tiles[0].scheduleOrigin?.time ?? "99:99";
    gridState.tiles.forEach((tile, i) => {
      const t = tile.scheduleOrigin?.time ?? "99:99";
      if (t < earliestTime) {
        earliestTime = t;
        target = i;
      }
    });
  }

  gridState.tiles[target] = buildTile({
    raw: schedule.raw,
    resolved,
    volume: gridState.tiles[target].volume,
    scheduleOrigin: { id: schedule.id, time: schedule.time },
  });
  recordRecent(schedule.raw.trim(), resolved.url);
  saveLibrary();
  broadcastLibrary();
  broadcastGridState(primaryGridId);
  refreshLiveStatus();
}

// Recommended for smoother behavior under Wayland compositors.
app.commandLine.appendSwitch("ozone-platform-hint", "auto");

// Every panel's <webview> uses this one persistent partition, so logins and site settings
// (like Twitch's quality choice) are shared between panels and survive restarts.
const WEBVIEW_PARTITION = "persist:stream-grid";

const settingsStore = createSettingsStore(app.getPath("userData"));
let settings = settingsStore.load();
// What the app was launched with, for settings that can only fully apply at startup.
const startupSettings = { ...settings };

// Caps Chromium's on-disk HTTP cache. A command-line switch, so it's only read at startup;
// enforceCacheLimit below covers the running session (and lowering the limit) until then.
if (settings.cacheLimitMB > 0) {
  app.commandLine.appendSwitch("disk-cache-size", String(settings.cacheLimitMB * 1024 * 1024));
}

function webviewSession() {
  return session.fromPartition(WEBVIEW_PARTITION);
}

// Provider API credentials (Settings -> API keys), with .env as a fallback for running from
// source. Loaded once the app is ready, since decrypting needs safeStorage.
const credentialStore = createCredentialStore(app.getPath("userData"), safeStorage);
let savedCredentials = {};
let credentialSources = {};

function applyCredentials() {
  credentialSources = providers.applyCredentials(savedCredentials, ENV);
}

// Signed-in sessions are stored alongside API keys, under this key per provider.
const accountKey = (providerId) => `account:${providerId}`;

// providerId -> an in-progress "Connect with ..." sign-in: { handle, userCode,
// verificationUrl, expiresAt, interval, timer }.
const pendingLogins = new Map();

function credentialsPayload(notice = null) {
  return {
    providers: providers.describeCredentials(savedCredentials, credentialSources).map((entry) => {
      const account = providers.accountFor(entry.providerId);
      if (!account) return entry;
      const pending = pendingLogins.get(entry.providerId);
      return {
        ...entry,
        account: {
          label: account.label,
          available: account.available(),
          ...account.describe(),
          pending: pending ? { userCode: pending.userCode, verificationUrl: pending.verificationUrl } : null,
        },
      };
    }),
    encrypted: credentialStore.canEncrypt(),
    notice,
  };
}

function broadcastCredentials(notice = null) {
  if (controlsWindow && !controlsWindow.isDestroyed()) {
    controlsWindow.webContents.send("credentials:changed", credentialsPayload(notice));
  }
}

// Restores saved sign-ins and keeps the stored copy in sync with token refreshes and forced
// sign-outs reported by the provider.
function initAccounts() {
  for (const { providerId, account } of providers.accountProviders()) {
    account.setSession(savedCredentials[accountKey(providerId)] || null);
    account.onSessionChanged((session, reason) => {
      const wasConnected = Boolean(savedCredentials[accountKey(providerId)]);
      const next = { ...savedCredentials };
      if (session) next[accountKey(providerId)] = session;
      else delete next[accountKey(providerId)];
      savedCredentials = next;
      credentialStore.save(savedCredentials);
      // A plain token refresh changes nothing visible; connecting/disconnecting does.
      if (wasConnected !== Boolean(session)) restartLiveStatus();
      broadcastCredentials(reason ? { providerId, text: reason, kind: "error" } : null);
    });
  }
}

function cancelLogin(providerId) {
  const pending = pendingLogins.get(providerId);
  if (pending) clearTimeout(pending.timer);
  pendingLogins.delete(providerId);
}

// Polls the provider until the user approves (or declines) on the site, or the code expires.
function schedulePoll(providerId, state) {
  const account = providers.accountFor(providerId);
  state.timer = setTimeout(async () => {
    if (pendingLogins.get(providerId) !== state) return; // cancelled or restarted
    if (Date.now() > state.expiresAt) {
      cancelLogin(providerId);
      broadcastCredentials({ providerId, text: "The code expired. Click Connect to try again.", kind: "error" });
      return;
    }
    const result = await account.pollLogin(state.handle);
    if (pendingLogins.get(providerId) !== state) return;
    if (result.status === "pending" || result.status === "slow_down") {
      if (result.status === "slow_down") state.interval += 5;
      schedulePoll(providerId, state);
      return;
    }
    cancelLogin(providerId);
    if (result.status === "done") {
      broadcastCredentials({ providerId, text: "Connected. Live status is enabled.", kind: "ok" });
    } else {
      broadcastCredentials({ providerId, text: result.message || "Couldn't connect.", kind: "error" });
    }
  }, state.interval * 1000);
}

// Live status checked with old credentials (or none) is no longer meaningful once they change.
function restartLiveStatus() {
  liveStatus = {};
  broadcastLiveStatus();
  refreshLiveStatus();
}

const extensions = createExtensionManager({
  dir: path.join(app.getPath("userData"), "extensions"),
  getSession: webviewSession,
});

function broadcastExtensions() {
  if (controlsWindow && !controlsWindow.isDestroyed()) {
    controlsWindow.webContents.send("extensions:changed", extensionsPayload());
  }
}

function extensionsPayload() {
  return { installed: extensions.list(), catalog: extensions.knownCatalog() };
}

// Standalone chat windows, one per chat URL (opening the same chat again focuses it).
// They use the panels' session, so the Twitch login and extensions like 7TV apply here too.
const chatWindows = new Map();

function openChatWindow(url) {
  const existing = chatWindows.get(url);
  if (existing && !existing.isDestroyed()) {
    existing.focus();
    return;
  }
  const win = new BrowserWindow({
    width: 420,
    height: 800,
    icon: APP_ICON,
    alwaysOnTop: settings.chatWindowOnTop,
    autoHideMenuBar: true,
    backgroundColor: "#18181b",
    webPreferences: {
      partition: WEBVIEW_PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  chatWindows.set(url, win);
  win.on("closed", () => chatWindows.delete(url));
  win.loadURL(url);
}

async function enforceCacheLimit() {
  if (settings.cacheLimitMB <= 0) return;
  const ses = webviewSession();
  const size = await ses.getCacheSize();
  if (size > settings.cacheLimitMB * 1024 * 1024) await ses.clearCache();
}

function settingsPayload() {
  return {
    settings,
    restartPending: RESTART_REQUIRED.some((key) => settings[key] !== startupSettings[key]),
  };
}

function broadcastSettings() {
  const payload = settingsPayload();
  for (const win of gridWindows.values()) {
    if (!win.isDestroyed()) win.webContents.send("settings:changed", payload);
  }
  if (controlsWindow && !controlsWindow.isDestroyed()) {
    controlsWindow.webContents.send("settings:changed", payload);
  }
}

// ---- Keyboard shortcuts (see src/hotkeys.js) ----

// Which grid the Controls window is currently editing, so shortcuts pressed there act on it.
let controlsActiveGridId = null;

function toggleTileMute(gridId, index) {
  const gridState = grids.get(gridId);
  const tile = gridState && gridState.tiles[index];
  if (!tile) return false;
  tile.muted = !tile.muted;
  broadcastGridState(gridId);
  return true;
}

function swapTiles(gridId, a, b) {
  const gridState = grids.get(gridId);
  if (!gridState || !gridState.tiles[a] || !gridState.tiles[b] || a === b) return false;
  [gridState.tiles[a], gridState.tiles[b]] = [gridState.tiles[b], gridState.tiles[a]];
  broadcastGridState(gridId);
  return true;
}

function sendToGrid(gridId, channel, payload) {
  const win = gridWindows.get(gridId);
  if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
}

const hotkeys = createHotkeyHandler({
  muteAll: (gridId) => {
    const gridState = grids.get(gridId);
    if (!gridState) return;
    const loaded = gridState.tiles.filter((tile) => tile.url);
    const muted = loaded.some((tile) => !tile.muted); // anything audible -> mute all
    gridState.tiles.forEach((tile) => {
      tile.muted = muted;
    });
    broadcastGridState(gridId);
    sendToGrid(gridId, "hotkeys:feedback", { index: 0, text: muted ? "Muted all" : "Unmuted all" });
  },
  fullscreen: (gridId) => {
    const win = gridWindows.get(gridId);
    if (win && !win.isDestroyed()) win.setFullScreen(!win.isFullScreen());
  },
  mute: (gridId, index) => {
    if (!toggleTileMute(gridId, index)) return;
    const muted = grids.get(gridId).tiles[index].muted;
    sendToGrid(gridId, "hotkeys:feedback", { index, text: muted ? "Muted" : "Unmuted" });
  },
  swap: (gridId, a, b) => {
    if (!swapTiles(gridId, a, b)) return;
    sendToGrid(gridId, "hotkeys:feedback", { index: b, text: `Swapped ${a + 1} and ${b + 1}` });
  },
  // Speed dial: only continue to the panel step if the chosen slot has a channel.
  firstPick: (gridId, mode, index) => {
    if (mode !== "dial") return true;
    if (library.speedDial[index]) return true;
    sendToGrid(gridId, "hotkeys:feedback", { index: 0, text: `Speed dial ${index + 1} is empty` });
    return false;
  },
  dial: (gridId, slot, panel) => {
    const entry = library.speedDial[slot];
    if (entry && loadIntoTile(gridId, panel, entry.raw)) {
      sendToGrid(gridId, "hotkeys:feedback", { index: panel, text: `Loaded ${entry.raw}` });
    }
  },
  profile: (gridId, index) => {
    const profile = library.profiles[index];
    if (profile && applyProfile(gridId, profile)) {
      sendToGrid(gridId, "hotkeys:feedback", { index: 0, text: `Loaded profile: ${profile.name}` });
    }
  },
  // Profile picking also needs the profile names, so the grid can list what each digit loads.
  state: (gridId, state) =>
    sendToGrid(
      gridId,
      "hotkeys:state",
      state && state.mode === "profile"
        ? { ...state, profiles: library.profiles.slice(0, 9).map((p) => p.name) }
        : state && state.mode === "dial"
          ? { ...state, dial: library.speedDial.map((entry) => (entry ? entry.raw : "")) }
          : state
    ),
}, { getModifier: () => settings.hotkeyModifier });

// The grid a key press should act on: the grid window it was typed in (including inside one
// of that window's panels), or the grid selected in Controls. Null for chat windows etc.
function gridIdForContents(contents) {
  const host = contents.hostWebContents || contents;
  for (const [gridId, win] of gridWindows) {
    if (!win.isDestroyed() && win.webContents === host) return gridId;
  }
  if (controlsWindow && !controlsWindow.isDestroyed() && host === controlsWindow.webContents) {
    return grids.has(controlsActiveGridId) ? controlsActiveGridId : primaryGridId;
  }
  return null;
}

app.on("web-contents-created", (_event, contents) => {
  contents.on("before-input-event", (event, input) => {
    if (!settings.hotkeysEnabled) return;
    const gridId = gridIdForContents(contents);
    if (gridId && hotkeys.handle(input, gridId)) event.preventDefault();
  });
});

// ---- Navigation and popups ----

// The app's own pages (Controls, grid windows), wherever the app is installed.
const APP_PAGE_PREFIX = pathToFileURL(__dirname).href;

function openInBrowser(url) {
  if (/^https?:\/\//i.test(url)) shell.openExternal(url);
}

// Pages on a streaming site the app knows (e.g. any twitch.tv page), which may stay in-app.
function isProviderSite(url) {
  return providers.isProviderHost(url);
}

app.on("web-contents-created", (_event, contents) => {
  // New windows (links with target=_blank, window.open): pages on the streaming site itself
  // (e.g. Twitch login steps) open in an app window sharing the panels' login; everything else
  // opens in the default browser, so outside pages never appear in an unlabeled app window.
  contents.setWindowOpenHandler(({ url }) => {
    if (contents.getType() === "webview" && isProviderSite(url)) {
      return { action: "allow", overrideBrowserWindowOptions: { icon: APP_ICON, autoHideMenuBar: true } };
    }
    openInBrowser(url);
    return { action: "deny" };
  });

  // Top-level windows: Controls and grid windows must only ever show the app's own pages (a
  // dropped link would otherwise replace them, and that page would get the app's internal
  // access). Chat and popup windows may move around the streaming site; anything else goes
  // to the browser.
  if (contents.getType() === "window") {
    contents.on("will-navigate", (event, url) => {
      // App windows load their pages with loadFile, which doesn't pass through here, so an
      // empty current URL means a just-opened popup making its first navigation.
      const isAppWindow = contents.getURL().startsWith(APP_PAGE_PREFIX);
      if (isAppWindow ? url.startsWith(APP_PAGE_PREFIX) : isProviderSite(url)) return;
      event.preventDefault();
      openInBrowser(url);
    });
  }
});

// Locks down every <webview> the grid creates: always our preload (which applies provider
// page setup, see grid/webview-preload.js), never Node access, always the shared partition.
// Done here rather than via webview attributes so a page can't influence any of it.
app.on("web-contents-created", (_event, contents) => {
  contents.on("will-attach-webview", (_attachEvent, webPreferences, params) => {
    webPreferences.preload = path.join(__dirname, "grid", "webview-preload.js");
    webPreferences.nodeIntegration = false;
    webPreferences.contextIsolation = true;
    params.partition = WEBVIEW_PARTITION;
  });
});

// Every panel gets an explicit {col, row, colSpan, rowSpan} - plain grid layouts are just
// the trivial case where every cell is 1x1. This is what lets a layout have a panel that
// spans multiple cells (see the two "big panel" presets below) instead of every layout
// necessarily having exactly rows*cols equally-sized tiles.
function uniformCells(rows, cols) {
  const cells = [];
  for (let row = 0; row < rows; row++) {
    for (let col = 0; col < cols; col++) {
      cells.push({ col, row, colSpan: 1, rowSpan: 1 });
    }
  }
  return cells;
}

// Every layout below is defined in its own natural rows x cols units (readable: "3x3-big-tl"
// says its big panel is 2x2 in "3x3 space", not "4x4 in 6x6 space"). BASE_GRID is the shared
// coordinate system every layout gets scaled onto before use - 6 is the LCM of every native
// resolution here (1, 2, 3), so every layout scales up with whole-unit spans, no fractional
// cells. This is what makes "2x2" and "3x3" both expressible in the same grid: a 2x2 layout's
// panels become 3x3-unit spans, a 3x3 layout's panels become 2x2-unit spans, etc. - and it's
// the natural next step if this ever grows into free-form/drag-resize layouts, since
// everything already shares one coordinate system.
const BASE_GRID = 6;

function normalizeLayout({ rows, cols, cells }) {
  const colUnit = BASE_GRID / cols;
  const rowUnit = BASE_GRID / rows;
  return {
    rows: BASE_GRID,
    cols: BASE_GRID,
    cells: cells.map((cell) => ({
      col: cell.col * colUnit,
      row: cell.row * rowUnit,
      colSpan: cell.colSpan * colUnit,
      rowSpan: cell.rowSpan * rowUnit,
    })),
  };
}

const RAW_LAYOUTS = {
  "1x1": { rows: 1, cols: 1, cells: uniformCells(1, 1) },
  "1x2": { rows: 1, cols: 2, cells: uniformCells(1, 2) },
  "2x1": { rows: 2, cols: 1, cells: uniformCells(2, 1) },
  "3x1": { rows: 3, cols: 1, cells: uniformCells(3, 1) },
  // Variants of 3x1 where one of its three stacked rows is itself split - either into a 2x2
  // (4 small panels sharing that third) or a 2x1 (2 half-height panels stacked within that
  // third). Defined directly in a 6-row grid (rather than a smaller "native" one, like most
  // other layouts here) since that's the natural resolution for describing a third split in
  // half again. As elsewhere, panel 1 is whichever cell reads first in `cells`.
  "3x1-top-2x2": {
    rows: 6,
    cols: 2,
    cells: [
      { col: 0, row: 0, colSpan: 1, rowSpan: 1 },
      { col: 1, row: 0, colSpan: 1, rowSpan: 1 },
      { col: 0, row: 1, colSpan: 1, rowSpan: 1 },
      { col: 1, row: 1, colSpan: 1, rowSpan: 1 },
      { col: 0, row: 2, colSpan: 2, rowSpan: 2 },
      { col: 0, row: 4, colSpan: 2, rowSpan: 2 },
    ],
  },
  "3x1-bottom-2x2": {
    rows: 6,
    cols: 2,
    cells: [
      { col: 0, row: 0, colSpan: 2, rowSpan: 2 },
      { col: 0, row: 2, colSpan: 2, rowSpan: 2 },
      { col: 0, row: 4, colSpan: 1, rowSpan: 1 },
      { col: 1, row: 4, colSpan: 1, rowSpan: 1 },
      { col: 0, row: 5, colSpan: 1, rowSpan: 1 },
      { col: 1, row: 5, colSpan: 1, rowSpan: 1 },
    ],
  },
  "3x1-top-2x1": {
    rows: 6,
    cols: 1,
    cells: [
      { col: 0, row: 0, colSpan: 1, rowSpan: 1 },
      { col: 0, row: 1, colSpan: 1, rowSpan: 1 },
      { col: 0, row: 2, colSpan: 1, rowSpan: 2 },
      { col: 0, row: 4, colSpan: 1, rowSpan: 2 },
    ],
  },
  "3x1-bottom-2x1": {
    rows: 6,
    cols: 1,
    cells: [
      { col: 0, row: 0, colSpan: 1, rowSpan: 2 },
      { col: 0, row: 2, colSpan: 1, rowSpan: 2 },
      { col: 0, row: 4, colSpan: 1, rowSpan: 1 },
      { col: 0, row: 5, colSpan: 1, rowSpan: 1 },
    ],
  },
  "2x2": { rows: 2, cols: 2, cells: uniformCells(2, 2) },
  "2x3": { rows: 2, cols: 3, cells: uniformCells(2, 3) },
  "3x3": { rows: 3, cols: 3, cells: uniformCells(3, 3) },
  // The big panel is listed first in `cells`, so it's tile index 0 - and so schedules using
  // preferredPanel: 1 land on it, which is the panel you'd actually want to feature.
  "3x3-big-tl": {
    rows: 3,
    cols: 3,
    cells: [
      { col: 0, row: 0, colSpan: 2, rowSpan: 2 },
      { col: 2, row: 0, colSpan: 1, rowSpan: 1 },
      { col: 2, row: 1, colSpan: 1, rowSpan: 1 },
      { col: 0, row: 2, colSpan: 1, rowSpan: 1 },
      { col: 1, row: 2, colSpan: 1, rowSpan: 1 },
      { col: 2, row: 2, colSpan: 1, rowSpan: 1 },
    ],
  },
  "3x3-big-tr": {
    rows: 3,
    cols: 3,
    cells: [
      { col: 1, row: 0, colSpan: 2, rowSpan: 2 },
      { col: 0, row: 0, colSpan: 1, rowSpan: 1 },
      { col: 0, row: 1, colSpan: 1, rowSpan: 1 },
      { col: 0, row: 2, colSpan: 1, rowSpan: 1 },
      { col: 1, row: 2, colSpan: 1, rowSpan: 1 },
      { col: 2, row: 2, colSpan: 1, rowSpan: 1 },
    ],
  },
};

const LAYOUTS = Object.fromEntries(
  Object.entries(RAW_LAYOUTS).map(([key, layout]) => [key, normalizeLayout(layout)])
);

// grids: gridId -> { layoutKey, rows, cols, cells, tiles } - each open grid window owns one
// entry. gridWindows: gridId -> BrowserWindow, kept in lockstep with `grids` (see
// createGridWindow's "closed" handler, which is the only place entries are removed).
const grids = new Map();
const gridWindows = new Map();

// The grid that existed at startup. Schedules have no per-window targeting yet (see
// triggerSchedule), so they always land here. Reassigned if the primary window is closed
// while other grids remain open; null if no grids are open at all (schedules just no-op then).
let primaryGridId = null;

function makeTile() {
  return buildTile({ raw: "", resolved: null });
}

// Pure: given a layout and a grid's existing tiles (reused by index, padded/truncated to
// the new cell count), returns the resulting grid-state shape. Doesn't touch `grids` itself.
function layoutState(layoutKey, existingTiles = []) {
  const layout = LAYOUTS[layoutKey];
  if (!layout) return null;
  const count = layout.cells.length;
  const tiles = [];
  for (let i = 0; i < count; i++) {
    tiles.push(existingTiles[i] ? existingTiles[i] : makeTile());
  }
  return { layoutKey, rows: layout.rows, cols: layout.cols, cells: layout.cells, tiles };
}

function applyLayout(gridId, layoutKey) {
  const current = grids.get(gridId);
  if (!current) return null;
  const next = layoutState(layoutKey, current.tiles);
  if (!next) return current;
  grids.set(gridId, next);
  return next;
}

// Builds a freshly-loaded tile. `providerId` tells the grid window which provider's webview
// tweaks to apply (see webviewHints in src/providers/index.js); `chatUrl` is the stream's
// standalone chat page, if its provider has one (the Controls window's chat actions use it).
function buildTile({ raw, resolved, volume, scheduleOrigin = null }) {
  return {
    raw,
    url: resolved ? resolved.url : "",
    providerId: resolved ? resolved.providerId : null,
    chatUrl: resolved ? providers.chatUrlFor(resolved.url) : null,
    muted: true,
    volume: volume ?? 100,
    scheduleOrigin,
  };
}

// Replaces a grid's layout and panels with a saved profile's. Returns false if the grid is
// gone or the profile's layout no longer exists.
function applyProfile(gridId, profile) {
  if (!grids.has(gridId)) return false;
  // Older saved profiles stored rows/cols instead of a layoutKey; every uniform layout's
  // key is literally "<rows>x<cols>", so that reconstructs the original layout exactly.
  const layoutKey = profile.layoutKey || `${profile.rows}x${profile.cols}`;
  const layout = LAYOUTS[layoutKey];
  if (!layout) return false;

  const tiles = profile.tiles.map((entry) => {
    // Older saved profiles stored tiles as plain raw strings, and only newer ones store mute
    // state (default muted, matching a freshly loaded panel); support all of them.
    const raw = typeof entry === "string" ? entry : entry.raw;
    const volume = typeof entry === "string" ? 100 : (entry.volume ?? 100);
    const tile = buildTile({ raw, resolved: providers.resolveInput(raw), volume });
    if (typeof entry === "object" && typeof entry.muted === "boolean") tile.muted = entry.muted;
    return tile;
  });
  while (tiles.length < layout.cells.length) tiles.push(makeTile());
  tiles.length = layout.cells.length;

  grids.set(gridId, { layoutKey, rows: layout.rows, cols: layout.cols, cells: layout.cells, tiles });
  broadcastGridState(gridId);
  broadcastGridList();
  refreshLiveStatus();
  return true;
}

let controlsWindow;

// Sends a single grid's state to its own window (bare state, same shape grid/renderer.js has
// always expected) and to the controls window (wrapped with gridId, since controls tracks
// several grids at once and needs to know which one just changed).
function broadcastGridState(gridId) {
  const gridState = grids.get(gridId);
  if (!gridState) return;
  const win = gridWindows.get(gridId);
  if (win && !win.isDestroyed()) {
    win.webContents.send("state:changed", gridState);
  }
  if (controlsWindow && !controlsWindow.isDestroyed()) {
    controlsWindow.webContents.send("state:changed", { gridId, state: gridState });
  }
}

function gridSummary(gridId) {
  const gridState = grids.get(gridId);
  if (!gridState) return null;
  return {
    id: gridId,
    layoutKey: gridState.layoutKey,
    tileCount: gridState.tiles.length,
    isPrimary: gridId === primaryGridId,
  };
}

function broadcastGridList() {
  if (controlsWindow && !controlsWindow.isDestroyed()) {
    controlsWindow.webContents.send("grids:changed", [...grids.keys()].map(gridSummary));
  }
}

function broadcastLibrary() {
  if (controlsWindow && !controlsWindow.isDestroyed()) {
    controlsWindow.webContents.send("library:changed", library);
  }
}

// Resolves once `win` is on screen (or after `timeoutMs`, so a window that never finishes
// loading can't hold anything up forever).
function whenShown(win, timeoutMs = 4000) {
  return new Promise((resolve) => {
    if (!win || win.isDestroyed() || win.isVisible()) return resolve();
    const timer = setTimeout(resolve, timeoutMs);
    win.once("show", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

// Puts the Controls window in front. Desktops stack the most recently shown/raised window on
// top, so this runs after a grid window has appeared, keeping Controls from being buried
// behind the (much bigger) grid.
function raiseControls() {
  if (!controlsWindow || controlsWindow.isDestroyed()) return;
  if (controlsWindow.isMinimized()) controlsWindow.restore();
  controlsWindow.show();
  controlsWindow.moveTop();
  controlsWindow.focus();
}

function createGridWindow(gridId) {
  const win = new BrowserWindow({
    width: 1600,
    height: 900,
    icon: APP_ICON,
    frame: false,
    backgroundColor: "#000000",
    // Shown once its page is ready (see below) rather than as an empty black window.
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "grid", "preload.js"),
      webviewTag: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  gridWindows.set(gridId, win);
  win.on("closed", () => {
    gridWindows.delete(gridId);
    grids.delete(gridId);
    if (gridId === primaryGridId) {
      // Promote whatever's left so schedules keep having somewhere to land; null (schedules
      // just no-op) only once every grid window is gone.
      primaryGridId = grids.keys().next().value ?? null;
    }
    broadcastGridList();
  });
  win.once("ready-to-show", () => win.show());
  win.loadFile(path.join(__dirname, "grid", "index.html"), { query: { gridId } });
  return win;
}

function createControlsWindow() {
  controlsWindow = new BrowserWindow({
    width: 760,
    height: 760,
    icon: APP_ICON,
    // Electron's default File/Edit/View menu has nothing useful here; Alt still reveals it.
    autoHideMenuBar: true,
    // Shown after the primary grid window, so it opens in front of it (see below).
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "controls", "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  controlsWindow.once("ready-to-show", async () => {
    await whenShown(gridWindows.get(primaryGridId));
    raiseControls();
  });
  controlsWindow.loadFile(path.join(__dirname, "controls", "index.html"));
  // Make it obvious when a separate --profile is running, so an empty library isn't alarming.
  if (PROFILE_NAME) {
    controlsWindow.on("page-title-updated", (event) => {
      event.preventDefault();
      controlsWindow.setTitle(`Stream Grid Controls (profile: ${PROFILE_NAME})`);
    });
  }
  // The grid windows have no title bar and are managed entirely from here, so without the
  // Controls window there'd be no way to close them. Closing Controls ends the app.
  controlsWindow.on("closed", () => app.quit());
}

// Creates a new grid window + its backing state together, so the two collections
// (grids/gridWindows) never go out of sync with each other.
function openGridWindow(layoutKey = "2x2") {
  const gridId = crypto.randomUUID();
  grids.set(gridId, layoutState(LAYOUTS[layoutKey] ? layoutKey : "2x2"));
  createGridWindow(gridId);
  if (!primaryGridId) primaryGridId = gridId;
  broadcastGridList();
  return gridId;
}

app.whenReady().then(async () => {
  if (!isPrimaryInstance) return; // quitting; the running copy has been brought forward
  loadLibrary();
  // Before any window opens, so extensions are active on the very first page load.
  await extensions.loadAll();
  savedCredentials = credentialStore.load();
  applyCredentials();
  initAccounts();
  const primary = openGridWindow("2x2");
  const startupProfile = library.profiles.find((p) => p.id === library.startupProfileId);
  if (startupProfile) applyProfile(primary, startupProfile);
  createControlsWindow();
  refreshLiveStatus();
  setInterval(refreshLiveStatus, 60000);
  setInterval(() => checkSchedules().catch(() => {}), 20000);
  enforceCacheLimit().catch(() => {});
  setInterval(() => enforceCacheLimit().catch(() => {}), 60 * 60 * 1000);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      openGridWindow("2x2");
      createControlsWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});

ipcMain.handle("state:get", (_event, gridId) => grids.get(gridId) ?? null);

ipcMain.handle("grid:list", () => [...grids.keys()].map(gridSummary));

// Every layout's panel shapes, so the Controls window can draw layout thumbnails.
ipcMain.handle("layouts:list", () => Object.entries(LAYOUTS).map(([key, layout]) => ({ key, ...layout })));

// A new grid window opens on top of everything; bring Controls back in front once it appears.
ipcMain.handle("grid:create", (_event, layoutKey) => {
  const gridId = openGridWindow(layoutKey);
  // The desktop focuses a newly shown window a moment after it appears; raise Controls after
  // that, or the grid would take focus right back.
  const win = gridWindows.get(gridId);
  whenShown(win).then(() => {
    let raised = false;
    const raise = () => {
      if (raised) return;
      raised = true;
      raiseControls();
    };
    if (win && !win.isDestroyed()) win.once("focus", () => setTimeout(raise, 50));
    setTimeout(raise, 400); // in case the desktop never focuses the new window
  });
  return gridId;
});

ipcMain.handle("grid:close", (_event, gridId) => {
  const win = gridWindows.get(gridId);
  if (win && !win.isDestroyed()) win.close(); // triggers createGridWindow's "closed" cleanup
});

ipcMain.handle("state:set-layout", (_event, { gridId, layoutKey }) => {
  if (!LAYOUTS[layoutKey]) return grids.get(gridId) ?? null;
  const next = applyLayout(gridId, layoutKey);
  broadcastGridState(gridId);
  refreshLiveStatus();
  return next;
});

// Loads user input (channel name, URL, chat:...) into one panel. Shared by the load boxes,
// pickers and speed dial. Returns false if the grid/panel doesn't exist or nothing matched.
function loadIntoTile(gridId, index, raw) {
  const gridState = grids.get(gridId);
  if (!gridState || !gridState.tiles[index]) return false;
  const resolved = providers.resolveInput(raw);
  if (!resolved) return false;
  gridState.tiles[index] = buildTile({ raw, resolved, volume: gridState.tiles[index].volume });
  recordRecent(raw.trim(), resolved.url);
  saveLibrary();
  broadcastLibrary();
  broadcastGridState(gridId);
  refreshLiveStatus();
  return true;
}

// Returns whether the input was recognized, so the load box can say when it wasn't.
ipcMain.handle("state:load-tile", (_event, { gridId, index, raw }) =>
  typeof raw === "string" ? loadIntoTile(gridId, index, raw) : false
);

ipcMain.handle("controls:active-grid", (_event, gridId) => {
  controlsActiveGridId = gridId;
});

ipcMain.handle("state:mute-tile", (_event, { gridId, index, muted }) => {
  const gridState = grids.get(gridId);
  if (!gridState || !gridState.tiles[index]) return gridState ?? null;
  gridState.tiles[index].muted = muted;
  broadcastGridState(gridId);
  return gridState;
});

ipcMain.handle("state:mute-all", (_event, { gridId, muted }) => {
  const gridState = grids.get(gridId);
  if (!gridState) return null;
  gridState.tiles.forEach((tile) => {
    tile.muted = muted;
  });
  broadcastGridState(gridId);
  return gridState;
});

ipcMain.handle("state:unload-tile", (_event, { gridId, index }) => {
  const gridState = grids.get(gridId);
  if (!gridState || !gridState.tiles[index]) return gridState ?? null;
  gridState.tiles[index] = makeTile();
  broadcastGridState(gridId);
  refreshLiveStatus();
  return gridState;
});

ipcMain.handle("state:set-tile-volume", (_event, { gridId, index, volume }) => {
  const gridState = grids.get(gridId);
  if (!gridState || !gridState.tiles[index]) return gridState ?? null;
  gridState.tiles[index].volume = Math.max(0, Math.min(100, Number(volume) || 0));
  broadcastGridState(gridId);
  return gridState;
});

ipcMain.handle("state:swap-tiles", (_event, { gridId, a, b }) => {
  swapTiles(gridId, a, b);
  return grids.get(gridId) ?? null;
});

ipcMain.handle("live:get", () => liveStatus);

ipcMain.handle("tile:reload", (_event, { gridId, index }) => {
  const win = gridWindows.get(gridId);
  if (win && !win.isDestroyed()) {
    win.webContents.send("tile:reload", index);
  }
});

// Static for the life of the app, so each grid window fetches it once at startup.
ipcMain.handle("providers:webview-hints", () => providers.webviewHints(settings));

// Synchronous because the webview preload has to finish before the page's scripts run.
ipcMain.on("webview:page-setup", (event, pageUrl) => {
  event.returnValue = providers.pageSetup(pageUrl, settings);
});

ipcMain.handle("settings:get", () => settingsPayload());

ipcMain.handle("settings:set", (_event, partial) => {
  settings = sanitizeSettings({ ...settings, ...partial });
  settingsStore.save(settings);
  broadcastSettings();
  for (const win of chatWindows.values()) {
    if (!win.isDestroyed()) win.setAlwaysOnTop(settings.chatWindowOnTop);
  }
  enforceCacheLimit().catch(() => {});
  return settingsPayload();
});

ipcMain.handle("cache:get-size", () => webviewSession().getCacheSize());

ipcMain.handle("cache:clear", async () => {
  await webviewSession().clearCache();
  return webviewSession().getCacheSize();
});

// Basic app info for Help → About and bug reports. Deliberately nothing personal. Read from
// this app's own package.json (app.getVersion() reports Electron's version in some launch modes).
const APP_PACKAGE = (() => {
  try {
    return require("./package.json");
  } catch {
    return {};
  }
})();

ipcMain.handle("app:info", () => {
  const homepage = APP_PACKAGE.homepage || "";
  return {
    version: APP_PACKAGE.version || app.getVersion(),
    electron: process.versions.electron,
    chrome: process.versions.chrome,
    platform: `${process.platform} ${process.arch}`,
    osRelease: require("os").release(),
    homepage: /^https:\/\/github\.com\//.test(homepage) ? homepage : "",
  };
});

ipcMain.handle("app:copy-text", (_event, text) => {
  if (typeof text === "string" && text.length < 2000) clipboard.writeText(text);
});

// Opens the project page (or its issues page) from package.json's homepage, nothing else.
ipcMain.handle("app:open-project-page", (_event, page) => {
  const homepage = APP_PACKAGE.homepage || "";
  if (!/^https:\/\/github\.com\//.test(homepage)) return;
  shell.openExternal(page === "issues" ? `${homepage.replace(/\/$/, "")}/issues` : homepage);
});

ipcMain.handle("app:restart", () => {
  app.relaunch();
  app.exit(0);
});

ipcMain.handle("credentials:get", () => credentialsPayload());

// Saves a provider's credentials and tests them. A blank secret field means "keep the saved
// one", since secrets are never sent back to the window to be pre-filled.
ipcMain.handle("credentials:save", async (_event, { providerId, values }) => {
  const spec = providers.credentialSpec(providerId);
  if (!spec) return { ok: false, message: "Unknown provider.", ...credentialsPayload() };
  const existing = savedCredentials[providerId] || {};
  const next = {};
  for (const field of spec.fields) {
    const entered = typeof values?.[field.key] === "string" ? values[field.key].trim() : "";
    next[field.key] = entered || (field.secret ? existing[field.key] || "" : "");
  }
  const missing = spec.fields.filter((field) => !next[field.key]).map((field) => field.label);
  if (missing.length > 0) {
    return { ok: false, message: `Fill in: ${missing.join(", ")}.`, ...credentialsPayload() };
  }
  savedCredentials = { ...savedCredentials, [providerId]: next };
  credentialStore.save(savedCredentials);
  applyCredentials();
  restartLiveStatus();
  const test = await providers.testCredentials(providerId);
  return { ...test, ...credentialsPayload() };
});

ipcMain.handle("credentials:clear", (_event, providerId) => {
  const { [providerId]: _removed, ...rest } = savedCredentials;
  savedCredentials = rest;
  credentialStore.save(savedCredentials);
  applyCredentials();
  restartLiveStatus();
  return credentialsPayload();
});

ipcMain.handle("credentials:test", (_event, providerId) => providers.testCredentials(providerId));

// "Connect with Twitch": gets a code, opens the provider's approval page in the browser, and
// polls in the background. Progress and the outcome arrive via credentials:changed.
ipcMain.handle("account:connect", async (_event, providerId) => {
  const account = providers.accountFor(providerId);
  if (!account || !account.available()) {
    return credentialsPayload({ providerId, text: "Not available in this build.", kind: "error" });
  }
  cancelLogin(providerId);
  const login = await account.startLogin();
  if (login.error) return credentialsPayload({ providerId, text: login.error, kind: "error" });
  const state = {
    handle: login.handle,
    userCode: login.userCode,
    verificationUrl: login.verificationUrl,
    expiresAt: Date.now() + login.expiresIn * 1000,
    interval: login.interval,
    timer: null,
  };
  pendingLogins.set(providerId, state);
  if (/^https:\/\//.test(state.verificationUrl)) shell.openExternal(state.verificationUrl);
  schedulePoll(providerId, state);
  broadcastCredentials();
  return credentialsPayload();
});

ipcMain.handle("account:reopen", (_event, providerId) => {
  const pending = pendingLogins.get(providerId);
  if (pending && /^https:\/\//.test(pending.verificationUrl)) shell.openExternal(pending.verificationUrl);
});

ipcMain.handle("account:cancel", (_event, providerId) => {
  cancelLogin(providerId);
  broadcastCredentials();
  return credentialsPayload();
});

ipcMain.handle("account:disconnect", async (_event, providerId) => {
  const account = providers.accountFor(providerId);
  if (account) await account.logout();
  return credentialsPayload();
});

// Opens the provider's own "create API credentials" page in the default browser. Only the
// URL the provider declares, so this can't be used to open arbitrary links.
ipcMain.handle("credentials:open-help", (_event, providerId) => {
  const spec = providers.credentialSpec(providerId);
  if (spec && typeof spec.helpUrl === "string" && spec.helpUrl.startsWith("https://")) {
    shell.openExternal(spec.helpUrl);
  }
});

ipcMain.handle("extensions:list", () => extensionsPayload());

// Errors are returned rather than thrown so the Controls window can show the message.
async function extensionAction(action) {
  try {
    await action();
    return { ok: true, ...extensionsPayload() };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error), ...extensionsPayload() };
  } finally {
    broadcastExtensions();
  }
}

ipcMain.handle("extensions:install-known", (_event, key) => extensionAction(() => extensions.installKnown(key)));

ipcMain.handle("extensions:add-folder", async () => {
  const result = await dialog.showOpenDialog(controlsWindow, {
    title: "Choose an unpacked extension folder (the one containing manifest.json)",
    properties: ["openDirectory"],
  });
  if (result.canceled || result.filePaths.length === 0) return { ok: true, ...extensionsPayload() };
  return extensionAction(() => extensions.addFromFolder(result.filePaths[0]));
});

ipcMain.handle("extensions:remove", (_event, folder) => extensionAction(() => extensions.remove(folder)));

ipcMain.handle("extensions:open-folder", () => shell.openPath(extensions.dir));

// Chat actions only accept URLs a provider produced as a chat page, so the Controls window
// can't be used to open arbitrary pages in a window or the system browser.
function isChatUrl(url) {
  return typeof url === "string" && providers.chatUrlFor(url) === url;
}

ipcMain.handle("tile:toggle-chat", (_event, { gridId, index }) => {
  const win = gridWindows.get(gridId);
  if (win && !win.isDestroyed()) win.webContents.send("tile:toggle-chat", index);
});

ipcMain.handle("chat:open-window", (_event, url) => {
  if (isChatUrl(url)) openChatWindow(url);
});

ipcMain.handle("chat:open-browser", (_event, url) => {
  if (isChatUrl(url)) shell.openExternal(url);
});

// Reloads every panel in every grid window, e.g. so a new quality setting takes effect.
ipcMain.handle("tiles:reload-all", () => {
  for (const [gridId, gridState] of grids) {
    const win = gridWindows.get(gridId);
    if (!win || win.isDestroyed()) continue;
    gridState.tiles.forEach((tile, index) => {
      if (tile.url) win.webContents.send("tile:reload", index);
    });
  }
});

ipcMain.handle("window:toggle-fullscreen", (_event, gridId) => {
  const win = gridWindows.get(gridId);
  if (win && !win.isDestroyed()) {
    win.setFullScreen(!win.isFullScreen());
  }
});

ipcMain.handle("library:get", () => library);

// What a profile stores about a grid: its layout and, per panel, what's loaded plus its
// audio settings.
function snapshotGrid(gridState) {
  return {
    layoutKey: gridState.layoutKey,
    tiles: gridState.tiles.map((tile) => ({ raw: tile.raw, volume: tile.volume, muted: tile.muted })),
  };
}

ipcMain.handle("library:save-profile", (_event, { gridId, name }) => {
  const gridState = grids.get(gridId);
  const trimmed = (name || "").trim();
  if (!trimmed || !gridState) return library;
  library.profiles.push({ id: crypto.randomUUID(), name: trimmed, ...snapshotGrid(gridState) });
  saveLibrary();
  broadcastLibrary();
  return library;
});

// Overwrites a profile's layout and channels with what the grid shows now (name/id kept).
ipcMain.handle("library:update-profile", (_event, { gridId, id }) => {
  const gridState = grids.get(gridId);
  const profile = library.profiles.find((p) => p.id === id);
  if (!gridState || !profile) return library;
  delete profile.rows; // pre-layoutKey profile fields, superseded by the snapshot
  delete profile.cols;
  Object.assign(profile, snapshotGrid(gridState));
  saveLibrary();
  broadcastLibrary();
  return library;
});

// Marks a profile as the one to open at startup; passing the current one again clears it.
ipcMain.handle("library:toggle-startup-profile", (_event, id) => {
  const exists = library.profiles.some((p) => p.id === id);
  library.startupProfileId = exists && library.startupProfileId !== id ? id : null;
  saveLibrary();
  broadcastLibrary();
  return library;
});

ipcMain.handle("library:toggle-pin-notify", (_event, raw) => {
  const entry = library.pinned.find((e) => e.raw === raw);
  if (entry) entry.notify = !entry.notify;
  saveLibrary();
  broadcastLibrary();
  return library;
});

// Puts a channel in the first free speed-dial slot (or reports the slot it's already in).
ipcMain.handle("library:add-to-speed-dial", (_event, raw) => {
  const trimmed = (raw || "").trim();
  const url = resolveUrl(trimmed);
  if (!url) return { ok: false, message: "Not a recognized channel." };
  const existing = library.speedDial.findIndex((entry) => entry && entry.url === url);
  if (existing !== -1) return { ok: true, slot: existing };
  const free = library.speedDial.findIndex((entry) => !entry);
  if (free === -1) return { ok: false, message: "All 9 speed-dial slots are in use. Free one up in the Speed dial tab." };
  library.speedDial[free] = { raw: trimmed, url };
  saveLibrary();
  broadcastLibrary();
  return { ok: true, slot: free };
});

// Sets (or clears, with empty input) one speed-dial slot. Unrecognized input is rejected.
ipcMain.handle("library:set-speed-dial", (_event, { slot, raw }) => {
  const trimmed = (raw || "").trim();
  if (!Number.isInteger(slot) || slot < 0 || slot >= SPEED_DIAL_SLOTS) return { ok: false, library };
  if (trimmed) {
    const url = resolveUrl(trimmed);
    if (!url) return { ok: false, library };
    library.speedDial[slot] = { raw: trimmed, url };
  } else {
    library.speedDial[slot] = null;
  }
  saveLibrary();
  broadcastLibrary();
  refreshLiveStatus();
  return { ok: true, library };
});

ipcMain.handle("notifications:test", () => {
  if (!Notification.isSupported()) return false;
  // No channel attached, so clicking it just brings up Controls.
  showGoLiveNotification({ raw: "" }, { name: "Stream Grid", game: "Test notification", title: "This is what a go-live alert looks like" });
  return true;
});

ipcMain.handle("library:toggle-pin", (_event, raw) => {
  const trimmed = (raw || "").trim();
  if (!trimmed) return library;
  togglePin(trimmed, resolveUrl(trimmed));
  saveLibrary();
  broadcastLibrary();
  refreshLiveStatus();
  return library;
});

ipcMain.handle("library:delete-profile", (_event, id) => {
  library.profiles = library.profiles.filter((profile) => profile.id !== id);
  if (library.startupProfileId === id) library.startupProfileId = null;
  saveLibrary();
  broadcastLibrary();
  return library;
});

ipcMain.handle("library:load-profile", (_event, { gridId, id }) => {
  const profile = library.profiles.find((p) => p.id === id);
  if (profile) applyProfile(gridId, profile);
  return grids.get(gridId) ?? null;
});

// Returns { ok, message? } so the form can explain what's wrong.
ipcMain.handle("library:add-schedule", (_event, input) => {
  const raw = typeof input?.raw === "string" ? input.raw.trim() : "";
  if (!raw || !resolveUrl(raw)) return { ok: false, message: "Not a recognized Twitch channel or link." };
  const days = Array.isArray(input.days)
    ? [...new Set(input.days.filter((d) => Number.isInteger(d) && d >= 0 && d <= 6))]
    : [];
  if (days.length === 0) return { ok: false, message: "Pick at least one day." };
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(input.time || "")) return { ok: false, message: "Pick a time." };
  const preferredPanel = Number.isInteger(input.preferredPanel) && input.preferredPanel > 0 ? input.preferredPanel : null;

  library.schedules.push({
    id: crypto.randomUUID(),
    raw,
    days,
    time: input.time,
    preferredPanel,
    enabled: true,
  });
  saveLibrary();
  broadcastLibrary();
  return { ok: true };
});

ipcMain.handle("library:toggle-schedule", (_event, id) => {
  const schedule = library.schedules.find((s) => s.id === id);
  if (schedule) schedule.enabled = !schedule.enabled;
  saveLibrary();
  broadcastLibrary();
  return library;
});

ipcMain.handle("library:delete-schedule", (_event, id) => {
  library.schedules = library.schedules.filter((s) => s.id !== id);
  saveLibrary();
  broadcastLibrary();
  return library;
});