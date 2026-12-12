const gridEl = document.getElementById("grid");

let slots = [];
let currentState = null;

function gcd(a, b) {
  return b === 0 ? a : gcd(b, a % b);
}

// main.js normalizes every layout onto a shared 6x6-unit coordinate system (see BASE_GRID
// there), so e.g. a 2x2 layout's panels arrive here as 3x3-unit spans. #grid's `gap` is a
// fixed pixel value applied once per track boundary, so naively using state.cols/rows (always
// 6) directly would add extra gap-space at every one of those 6 subdivisions instead of only
// at real panel boundaries. Collapsing back to the layout's simplest whole-number scale before
// computing gridTemplateColumns/Rows keeps the actual pixel gaps identical to what a native
// (non-normalized) 2x2 or 3x3 grid would render.
//
// Columns and rows are scaled independently (not by one shared factor) - a layout like 2x1
// (2 rows, 1 col) needs its column axis collapsed by 6 (6 -> 1) but its row axis collapsed by
// only 3 (6 -> 2). A single combined scale only happens to give the right answer for square
// layouts (2x2, 3x3, ...) where both axes need the same factor.
function collapseLayout(state) {
  const colValues = [state.cols, ...state.cells.flatMap((c) => [c.col, c.colSpan])].filter((v) => v > 0);
  const rowValues = [state.rows, ...state.cells.flatMap((c) => [c.row, c.rowSpan])].filter((v) => v > 0);
  const colScale = colValues.reduce(gcd);
  const rowScale = rowValues.reduce(gcd);
  return {
    cols: state.cols / colScale,
    rows: state.rows / rowScale,
    cells: state.cells.map((c) => ({
      col: c.col / colScale,
      row: c.row / rowScale,
      colSpan: c.colSpan / colScale,
      rowSpan: c.rowSpan / rowScale,
    })),
  };
}

// Per-provider webview tweaks ({ css?, keyOnFirstPlay? }), keyed by provider id. Fetched once
// from main.js - see webviewHints in src/providers/index.js.
let providerHints = {};

// App settings (see src/settings.js); only the auto-reload values are used here.
let settings = { autoReloadEnabled: false, autoReloadHours: 6 };

// Present as the same version of desktop Chrome this app runs on, for the real OS, since some
// sites serve a degraded page or an "unsupported browser" notice to Electron's default user
// agent (which adds "Electron/..." and the app's name). Built from the real one, so it stays
// current as Electron updates.
const CHROME_USER_AGENT = (() => {
  const ua = navigator.userAgent;
  const platform = (/\(([^)]+)\)/.exec(ua) || [])[1] || "X11; Linux x86_64";
  const chrome = (/Chrome\/([\d.]+)/.exec(ua) || [])[1] || "150.0.0.0";
  // Chrome itself reports only the major version (e.g. 150.0.0.0).
  const major = chrome.split(".")[0];
  return `Mozilla/5.0 (${platform}) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
})();

function hintsFor(providerId) {
  return (providerId && providerHints[providerId]) || {};
}

// Applies a 0-1 volume to every <video> in the guest page and keeps it applied. Media events
// don't bubble, but a capture-phase listener on the document still sees them for every
// <video>, including ones the site creates later during SPA navigation. That covers new
// players ("loadedmetadata"/"play") and the site's own player resetting the volume
// ("volumechange"), without watching the whole DOM for changes. Re-running this just updates
// window.__streamGridVolume, which the already-installed listener reads.
function volumeScript(volume) {
  return `(() => {
    window.__streamGridVolume = ${volume};
    const enforce = (v) => {
      if (Math.abs(v.volume - window.__streamGridVolume) > 0.001) v.volume = window.__streamGridVolume;
    };
    document.querySelectorAll("video").forEach(enforce);
    if (!window.__streamGridVolumeInstalled) {
      window.__streamGridVolumeInstalled = true;
      const onMedia = (e) => { if (e.target instanceof HTMLVideoElement) enforce(e.target); };
      for (const type of ["loadedmetadata", "play", "volumechange"]) {
        document.addEventListener(type, onMedia, true);
      }
    }
  })();`;
}

// Sends a genuine (OS-trusted) keypress through Chromium's input pipeline, the same way a real
// keypress would arrive, rather than a page-script-dispatched KeyboardEvent (isTrusted: false)
// which site hotkey handlers may ignore. Triggered by "media-started-playing" rather than a
// selector/timing guess, since that fires once the page's <video> actually starts playing -
// a strong signal the player (and its global hotkey listener) has fully mounted.
function sendKey(wv, { keyCode, modifiers = [] }) {
  wv.focus();
  wv.sendInputEvent({ type: "keyDown", keyCode, modifiers });
  wv.sendInputEvent({ type: "keyUp", keyCode, modifiers });
}

function applyAudio(wv, tile) {
  wv.setAudioMuted(tile.muted);
  wv.executeJavaScript(volumeScript((tile.volume ?? 100) / 100)).catch(() => {});
}

// Every state broadcast carries every tile, so skip the IPC round-trips into the guest page
// unless this tile's audio settings actually changed (e.g. dragging one panel's volume slider
// shouldn't re-run scripts in all nine panels).
function applyAudioIfChanged(slot, tile) {
  const volume = tile.volume ?? 100;
  if (slot.appliedMuted === tile.muted && slot.appliedVolume === volume) return;
  try {
    applyAudio(slot.wv, tile);
    slot.appliedMuted = tile.muted;
    slot.appliedVolume = volume;
  } catch {
    // webview not attached yet; the dom-ready handler applies it
  }
}

// Each grid cell is a stable wrapper div holding one <webview> for the life of the window;
// loading a different stream just changes its src.
function createSlot(i) {
  const container = document.createElement("div");
  container.className = "tile-slot";

  const wv = document.createElement("webview");
  wv.setAttribute("partition", "persist:stream-grid");
  wv.setAttribute("allowpopups", "");
  wv.setAttribute("useragent", CHROME_USER_AGENT);
  container.appendChild(wv);

  const slot = {
    container,
    wv,
    loadedUrl: "",
    loadedAt: 0,
    providerId: null,
    firstPlayHandled: false,
    appliedMuted: null,
    appliedVolume: null,
  };

  // Every page load starts with a fresh document, so re-apply audio unconditionally here.
  wv.addEventListener("dom-ready", () => {
    const tile = currentState && currentState.tiles[i];
    if (!tile) return;
    applyAudio(wv, tile);
    slot.appliedMuted = tile.muted;
    slot.appliedVolume = tile.volume ?? 100;
    const { css } = hintsFor(slot.providerId);
    if (css) wv.insertCSS(css);
  });

  wv.addEventListener("media-started-playing", () => {
    const { keyOnFirstPlay } = hintsFor(slot.providerId);
    if (!keyOnFirstPlay || slot.firstPlayHandled) return;
    slot.firstPlayHandled = true;
    sendKey(wv, keyOnFirstPlay);
  });

  return slot;
}

// Adds or removes slots at the end only, so switching layouts (e.g. 2x2 -> 3x3) keeps the
// already-playing panels running instead of tearing down and reloading every stream.
function ensureSlotCount(count) {
  while (slots.length > count) {
    slots.pop().container.remove();
  }
  while (slots.length < count) {
    const slot = createSlot(slots.length);
    gridEl.appendChild(slot.container);
    slots.push(slot);
  }
}

function updateSlot(slot, tile) {
  const { wv } = slot;
  if (tile.url !== slot.loadedUrl) {
    slot.loadedUrl = tile.url;
    slot.loadedAt = Date.now();
    slot.providerId = tile.providerId;
    slot.firstPlayHandled = false;
    wv.src = tile.url || "about:blank";
  }
  applyAudioIfChanged(slot, tile);
}

function render(state) {
  currentState = state;
  const collapsed = collapseLayout(state);
  gridEl.style.gridTemplateColumns = `repeat(${collapsed.cols}, 1fr)`;
  gridEl.style.gridTemplateRows = `repeat(${collapsed.rows}, 1fr)`;

  ensureSlotCount(state.tiles.length);

  state.tiles.forEach((tile, i) => {
    const slot = slots[i];
    const cell = collapsed.cells[i];
    slot.container.style.gridColumn = `${cell.col + 1} / span ${cell.colSpan}`;
    slot.container.style.gridRow = `${cell.row + 1} / span ${cell.rowSpan}`;
    updateSlot(slot, tile);
  });
}

// A reload starts a fresh page, so the provider's first-play key (e.g. Twitch theater mode)
// needs sending again, and the auto-reload timer restarts.
function reloadSlot(slot) {
  if (!slot.loadedUrl) return;
  slot.firstPlayHandled = false;
  slot.loadedAt = Date.now();
  slot.wv.reload();
}

// Long-running stream pages slowly build up memory (buffered video, chat history, player
// and analytics state that's never fully released). Reloading discards all of it. Each panel
// is reloaded once it's been loaded for the configured number of hours, with a per-panel
// offset so panels that were loaded together (e.g. from a profile) don't all go blank at once.
const AUTO_RELOAD_CHECK_MS = 60 * 1000;
const AUTO_RELOAD_STAGGER_MS = 60 * 1000;

setInterval(() => {
  if (!settings.autoReloadEnabled) return;
  const maxAgeMs = settings.autoReloadHours * 60 * 60 * 1000;
  const now = Date.now();
  slots.forEach((slot, i) => {
    if (slot.loadedUrl && now - slot.loadedAt > maxAgeMs + i * AUTO_RELOAD_STAGGER_MS) reloadSlot(slot);
  });
}, AUTO_RELOAD_CHECK_MS);

Promise.all([window.gridAPI.getProviderHints(), window.gridAPI.getSettings()]).then(([hints, payload]) => {
  providerHints = hints;
  settings = payload.settings;
  return window.gridAPI.getState().then(render);
});
window.gridAPI.onStateChanged(render);
window.gridAPI.onSettingsChanged((payload) => {
  settings = payload.settings;
});
// A short message shown over a panel, e.g. when an action can't be done there.
function showPanelNotice(slot, text, durationMs = 6000) {
  slot.container.querySelector(".panel-notice")?.remove();
  const notice = document.createElement("div");
  notice.className = "panel-notice";
  notice.textContent = text;
  slot.container.appendChild(notice);
  setTimeout(() => notice.remove(), durationMs);
}

// While a keyboard shortcut is waiting for panel numbers (see src/hotkeys.js), every panel
// shows its number, and a swap's first pick stays highlighted.
function showHotkeyState(state) {
  document.getElementById("list-overlay")?.remove();
  if (state && state.mode === "profile") {
    const names = state.profiles || [];
    showListOverlay(names.length ? "Load profile: press its number" : "No saved profiles yet", names);
    state = null; // profile picking lists profiles instead of numbering panels
  } else if (state && state.mode === "mute") {
    showListOverlay("Mute/unmute: press a panel number, or A for all", [], true);
  } else if (state && state.mode === "swap") {
    showListOverlay(
      state.first === null ? "Swap: press the first panel's number" : `Swap panel ${state.first + 1} with: press a number`,
      [],
      true
    );
  } else if (state && state.mode === "dial") {
    const dial = state.dial || [];
    if (state.first === null) {
      showListOverlay(dial.some(Boolean) ? "Speed dial: press a channel's number" : "Speed dial is empty (set it up in Controls)", dial);
      state = null;
    } else {
      // Second step: show which channel was picked, and number the panels to load it into.
      showListOverlay(`Load ${dial[state.first]} into which panel?`, [], true);
      state = { ...state, first: null };
    }
  }
  slots.forEach((slot, i) => {
    slot.container.querySelector(".panel-number")?.remove();
    if (!state) return;
    const badge = document.createElement("div");
    badge.className = "panel-number";
    if (state.first === i) badge.classList.add("selected");
    badge.textContent = String(i + 1);
    slot.container.appendChild(badge);
  });
}

// A numbered list over the whole grid (profile and speed-dial shortcuts). Empty
// entries are shown dimmed so slot numbers stay aligned. `compact` puts it at the top
// instead of the center, so it doesn't cover the panel number badges.
function showListOverlay(titleText, names, compact = false) {
  const overlay = document.createElement("div");
  overlay.id = "list-overlay";
  if (compact) overlay.classList.add("compact");
  const title = document.createElement("div");
  title.className = "list-overlay-title";
  title.textContent = titleText;
  overlay.appendChild(title);
  names.forEach((name, i) => {
    const item = document.createElement("div");
    item.className = "list-overlay-item";
    if (!name) item.classList.add("empty");
    const num = document.createElement("span");
    num.className = "list-overlay-num";
    num.textContent = String(i + 1);
    item.append(num, document.createTextNode(name || "(empty)"));
    overlay.appendChild(item);
  });
  document.body.appendChild(overlay);
}

window.gridAPI.onHotkeyState(showHotkeyState);
window.gridAPI.onHotkeyFeedback(({ index, text }) => {
  const slot = slots[index];
  if (slot) showPanelNotice(slot, text, 1500);
});

// Clicks the provider's own chat expand/collapse button inside the panel's page, the same
// as doing it by hand, then checks it took effect. The button's aria-label flips (Twitch:
// "Expand Chat" <-> "Collapse Chat") when it works. Twitch refuses to open chat when the page
// is narrower than roughly 920px (tested: even a real mouse click does nothing), which is
// the usual reason it doesn't, so the notice points at the popout options instead.
const TOGGLE_CHECK_SCRIPT = (selector) => `(async () => {
  const find = () => document.querySelector(${JSON.stringify(selector)});
  const button = find();
  if (!button) return "missing";
  const before = button.getAttribute("aria-label");
  button.click();
  await new Promise((resolve) => setTimeout(resolve, 500));
  const after = find() && find().getAttribute("aria-label");
  return before !== null && before === after ? "unchanged" : "ok";
})()`;

async function toggleChat(slot) {
  const { chatToggleSelector } = hintsFor(slot.providerId);
  if (!chatToggleSelector || !slot.loadedUrl) return;
  const result = await slot.wv.executeJavaScript(TOGGLE_CHECK_SCRIPT(chatToggleSelector)).catch(() => "missing");
  if (result === "unchanged") {
    showPanelNotice(
      slot,
      "This panel is too narrow for Twitch to show chat. Try a bigger panel, or use the chat button's other options (another panel, a window, or your browser)."
    );
  } else if (result === "missing") {
    showPanelNotice(slot, "Couldn't find the chat button on this page.");
  }
}

window.gridAPI.onToggleChat((index) => {
  const slot = slots[index];
  if (slot) toggleChat(slot);
});
window.gridAPI.onTileReload((index) => {
  const slot = slots[index];
  if (slot) reloadSlot(slot);
});
