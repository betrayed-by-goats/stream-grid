// App settings, stored in <userData>/settings.json (separate from library.json, which holds
// user content like profiles and pins). Every value is validated on load and on save, so a
// hand-edited or outdated file can never put the app into an invalid state.
const fs = require("fs");
const path = require("path");

// Provider-neutral quality names. Each provider maps these to whatever its own player uses
// (see videoQuality handling in src/providers/twitch.js). "auto" lets the site choose.
const VIDEO_QUALITIES = ["auto", "1080p", "720p", "480p", "360p", "160p"];

// 0 = no app-imposed limit (Chromium manages the cache size itself).
const CACHE_LIMITS_MB = [0, 256, 512, 1024, 2048];

const DEFAULTS = {
  videoQuality: "auto",
  cacheLimitMB: 0,
  autoReloadEnabled: false,
  autoReloadHours: 6,
  chatWindowOnTop: false,
  hotkeysEnabled: true,
  notificationsEnabled: true,
  panelDetails: false,
  hotkeyModifier: "ctrl-shift",
};

// Settings that are partly applied through Chromium command-line switches, which are only
// read at startup. The controls window shows a "restart to fully apply" prompt when one of
// these differs from the value the app was started with.
const RESTART_REQUIRED = ["cacheLimitMB"];

function sanitize(input) {
  const raw = input && typeof input === "object" ? input : {};
  const hours = Number(raw.autoReloadHours);
  return {
    videoQuality: VIDEO_QUALITIES.includes(raw.videoQuality) ? raw.videoQuality : DEFAULTS.videoQuality,
    cacheLimitMB: CACHE_LIMITS_MB.includes(Number(raw.cacheLimitMB)) ? Number(raw.cacheLimitMB) : DEFAULTS.cacheLimitMB,
    autoReloadEnabled: typeof raw.autoReloadEnabled === "boolean" ? raw.autoReloadEnabled : DEFAULTS.autoReloadEnabled,
    autoReloadHours: Number.isInteger(hours) && hours >= 1 && hours <= 48 ? hours : DEFAULTS.autoReloadHours,
    chatWindowOnTop: typeof raw.chatWindowOnTop === "boolean" ? raw.chatWindowOnTop : DEFAULTS.chatWindowOnTop,
    hotkeysEnabled: typeof raw.hotkeysEnabled === "boolean" ? raw.hotkeysEnabled : DEFAULTS.hotkeysEnabled,
    notificationsEnabled:
      typeof raw.notificationsEnabled === "boolean" ? raw.notificationsEnabled : DEFAULTS.notificationsEnabled,
    panelDetails: typeof raw.panelDetails === "boolean" ? raw.panelDetails : DEFAULTS.panelDetails,
    hotkeyModifier: ["ctrl-shift", "ctrl-alt"].includes(raw.hotkeyModifier) ? raw.hotkeyModifier : DEFAULTS.hotkeyModifier,
  };
}

function createSettingsStore(userDataDir) {
  const file = path.join(userDataDir, "settings.json");

  function load() {
    try {
      return sanitize(JSON.parse(fs.readFileSync(file, "utf-8")));
    } catch {
      return sanitize({});
    }
  }

  // Same write-then-rename approach as the library, so a crash mid-save can't corrupt it.
  function save(settings) {
    fs.mkdirSync(userDataDir, { recursive: true });
    const temp = `${file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(settings, null, 2));
    fs.renameSync(temp, file);
  }

  return { load, save };
}

module.exports = { createSettingsStore, sanitize, VIDEO_QUALITIES, CACHE_LIMITS_MB, RESTART_REQUIRED };
