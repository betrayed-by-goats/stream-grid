const tilesEl = document.getElementById("tiles");
// Filled in from main.js's layout definitions (see setupLayoutPicker).
let layoutButtons = [];
const layoutRow = document.getElementById("layout-row");
const layoutToggle = document.getElementById("layout-toggle");
const layoutToggleLabel = document.getElementById("layout-toggle-label");
const layoutToggleIcon = document.getElementById("layout-toggle-icon");
const gridSelect = document.getElementById("grid-select");
const newWindowBtn = document.getElementById("new-window-btn");
const closeWindowBtn = document.getElementById("close-window-btn");

// Generic tab-switcher: given a NodeList of buttons (each with a `data-*` key naming its pane)
// and a { key: paneElement } map, wires up click-to-switch and shows the first one. Used for
// both the main Grid/Schedules tabs and the Pinned/Recent tabs one level in - same
// "only the active pane is in flow" pattern at two different points in the layout.
function wireTabs(buttons, panes, datasetKey) {
  buttons.forEach((btn) => {
    btn.addEventListener("click", () => {
      buttons.forEach((b) => b.classList.toggle("active", b === btn));
      Object.entries(panes).forEach(([key, pane]) => pane.classList.toggle("active", key === btn.dataset[datasetKey]));
    });
  });
}

wireTabs(document.querySelectorAll(".main-tab-btn"), {
  grid: document.getElementById("tab-grid"),
  schedules: document.getElementById("tab-schedules"),
  settings: document.getElementById("tab-settings"),
  help: document.getElementById("tab-help"),
}, "mainTab");

let rows = [];
// "ctrl-shift" or "ctrl-alt" (Settings -> Keyboard shortcuts); used for shortcut labels.
let hotkeyModifier = "ctrl-shift";
const modKeys = () => (hotkeyModifier === "ctrl-alt" ? ["Ctrl", "Alt"] : ["Ctrl", "Shift"]);
const modText = (key) => [...modKeys(), key].join("+");
let currentLayoutKey = null;
let currentState = null;
let currentLiveStatus = {};
// The grid window this whole control surface is currently pointed at. Every action below
// (load tile, set layout, mute, save/load profile...) targets whichever grid this is - there's
// no per-tab UI yet (just this one dropdown), but the IPC contract is already multi-grid.
let activeGridId = null;
let grids = [];

function layoutKeyFor(state) {
  return state.layoutKey;
}

function gcd(a, b) {
  return b === 0 ? a : gcd(b, a % b);
}

// main.js normalizes every layout onto a shared 6x6-unit coordinate system, so e.g. a 2x2
// layout's panels arrive here as 3x3-unit spans. Both the position icons (SVG rect math) and
// the position-picker (CSS grid-gap) apply a fixed gap per track boundary, so drawing straight
// from the 6x6 coordinates would add extra gap at every one of those subdivisions instead of
// only at real panel boundaries. Collapsing back to the layout's simplest whole-number scale
// keeps them visually identical to what a native (non-normalized) 2x2 or 3x3 grid would render.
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

function formatUptime(startedAt) {
  if (!startedAt) return null;
  const ms = Date.now() - new Date(startedAt).getTime();
  if (!(ms >= 0)) return null;
  const totalMinutes = Math.floor(ms / 60000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

function liveTooltip(info) {
  const parts = ["Live"];
  if (info.game) parts.push(info.game);
  const uptime = formatUptime(info.startedAt);
  if (uptime) parts.push(`up ${uptime}`);
  return parts.join(" — ");
}

// Shared by tile rows and the Pinned/Recent list rows, so a channel's live/offline
// icon looks and behaves the same everywhere it's shown. main.js keys live status by url
// and only includes urls a provider could actually check (so VODs, or everything when no
// API credentials are configured, just show no icon).
function applyLiveIcon(el, url) {
  const info = url ? currentLiveStatus[url] : null;
  if (!info) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }
  const live = Boolean(info.live);
  el.classList.remove("hidden");
  el.classList.toggle("live", live);
  el.innerHTML = live ? ICONS.videoOn : ICONS.videoOff;
  el.title = live ? liveTooltip(info) : "Offline";
}

let recentLiveRows = [];
let pinnedLiveRows = [];
let speedDialLiveRows = [];

function formatViewers(count) {
  if (count >= 10000) return `${(count / 1000).toFixed(count >= 100000 ? 0 : 1)}k`;
  return count.toLocaleString();
}

// Whether each panel's details line is open: the Settings default ("Expand stream details
// by default"), unless that row's arrow was clicked. Arrow choices last until the default
// is changed in Settings.
let detailsDefaultExpanded = false;
const detailsOverrides = new Map();

function isDetailsExpanded(index) {
  return detailsOverrides.has(index) ? detailsOverrides.get(index) : detailsDefaultExpanded;
}

// The second line under each panel row. Rebuilt on state, live-status and library changes,
// plus every 30s so uptime keeps counting between live checks.
function updateTileDetails() {
  if (!currentState) return;
  const speedDial = (currentLibrary && currentLibrary.speedDial) || [];
  const hasFreeSlot = speedDial.some((entry) => !entry);
  currentState.tiles.forEach((tile, i) => {
    const row = rows[i];
    if (!row || !row.details) return;
    const expanded = Boolean(tile.url) && isDetailsExpanded(i);
    row.details.classList.toggle("collapsed", !expanded);
    row.expandBtn.classList.toggle("expanded", expanded);
    row.expandBtn.classList.toggle("unavailable", !tile.url);
    row.expandBtn.title = expanded ? "Hide stream details" : "Show stream details";
    if (!tile.url) return;

    // Live info: only shown when live status is known (needs a Twitch connection or API keys).
    row.detailsInfo.innerHTML = "";
    const status = currentLiveStatus[tile.url];
    if (status && status.live) {
      const badge = document.createElement("span");
      badge.className = "live-badge";
      badge.textContent = "LIVE";
      const parts = [];
      const uptime = formatUptime(status.startedAt);
      if (uptime) parts.push(`up ${uptime}`);
      if (Number.isFinite(status.viewers)) parts.push(`${formatViewers(status.viewers)} viewers`);
      if (status.game) parts.push(status.game);
      const text = document.createElement("span");
      text.textContent = parts.join(" · ");
      row.detailsInfo.append(badge, text);
      // Hover for the full (possibly truncated) game name and the stream title.
      row.detailsInfo.title = [status.game, status.title].filter(Boolean).join("\n");
    } else if (status) {
      row.detailsInfo.textContent = "Offline";
      row.detailsInfo.title = "";
    }

    // Speed dial: its slot number, or a button to add it to the first free slot.
    row.detailsDial.innerHTML = "";
    const slot = speedDial.findIndex((entry) => entry && entry.url === tile.url);
    if (slot !== -1) {
      const num = document.createElement("span");
      num.className = "profile-num";
      num.textContent = String(slot + 1);
      const label = document.createElement("span");
      label.textContent = "Speed dial";
      row.detailsDial.append(num, label);
      row.detailsDial.title = `${modText("C")}, then ${slot + 1}, then a panel number`;
    } else {
      const btn = document.createElement("button");
      btn.className = "tiny-btn";
      btn.textContent = "+ Speed dial";
      btn.disabled = !hasFreeSlot;
      btn.title = hasFreeSlot ? "Add to the first free speed-dial slot" : "All 9 speed-dial slots are in use";
      btn.addEventListener("click", async () => {
        const result = await window.controlsAPI.addToSpeedDial(tile.raw);
        if (!result.ok) alert(result.message);
      });
      row.detailsDial.appendChild(btn);
      row.detailsDial.title = "";
    }
  });
}

setInterval(updateTileDetails, 30000);

function updateLiveIcons() {
  updateTileDetails();
  if (currentState) {
    currentState.tiles.forEach((tile, i) => {
      const row = rows[i];
      if (row && row.liveIcon) applyLiveIcon(row.liveIcon, tile.url);
    });
  }
  recentLiveRows.forEach(({ url, liveIcon }) => applyLiveIcon(liveIcon, url));
  pinnedLiveRows.forEach(({ url, liveIcon }) => applyLiveIcon(liveIcon, url));
  speedDialLiveRows.forEach(({ url, liveIcon }) => applyLiveIcon(liveIcon, url));
}

// Renders the layout's actual panel shapes (a big panel draws as a big rounded rect, not
// just another 1x1 square) with the panel at `index` filled, so each tile row has an
// at-a-glance indicator of which pane - and how much space it takes up - it maps to.
function positionIconSVG(cells, index) {
  const unit = 90;
  const gap = 30;
  const stroke = 10;
  const gridCols = Math.max(...cells.map((c) => c.col + c.colSpan));
  const gridRows = Math.max(...cells.map((c) => c.row + c.rowSpan));
  const width = gridCols * unit + (gridCols - 1) * gap + stroke;
  const height = gridRows * unit + (gridRows - 1) * gap + stroke;

  let rects = "";
  cells.forEach((cellShape, i) => {
    const x = cellShape.col * (unit + gap) + stroke / 2;
    const y = cellShape.row * (unit + gap) + stroke / 2;
    const w = cellShape.colSpan * unit + (cellShape.colSpan - 1) * gap;
    const h = cellShape.rowSpan * unit + (cellShape.rowSpan - 1) * gap;
    const filled = i === index;
    rects += `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="10" ry="10" fill="${filled ? "currentColor" : "none"}" stroke="currentColor" stroke-width="${stroke}" />`;
  });

  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet">${rects}</svg>`;
}

function ensureTileRows(state) {
  const count = state.tiles.length;
  if (rows.length === count && currentLayoutKey === state.layoutKey) return;
  currentLayoutKey = state.layoutKey;

  const collapsed = collapseLayout(state);

  tilesEl.innerHTML = "";
  rows = [];
  for (let i = 0; i < count; i++) {
    const row = document.createElement("div");
    row.className = "tile-row";

    const posIcon = document.createElement("div");
    posIcon.className = "position-icon";
    posIcon.innerHTML = positionIconSVG(collapsed.cells, i);

    // The icon is the drag handle: dragging it onto another row swaps which
    // channel is loaded there, while each icon keeps representing its own
    // (static) grid position.
    posIcon.draggable = true;
    posIcon.addEventListener("dragstart", (e) => {
      e.dataTransfer.effectAllowed = "move";
      e.dataTransfer.setData("text/plain", String(i));
    });

    row.addEventListener("dragover", (e) => {
      e.preventDefault();
      e.dataTransfer.dropEffect = "move";
      row.classList.add("drag-over");
    });
    row.addEventListener("dragleave", () => row.classList.remove("drag-over"));
    row.addEventListener("drop", (e) => {
      e.preventDefault();
      row.classList.remove("drag-over");
      const fromIndex = Number(e.dataTransfer.getData("text/plain"));
      if (!Number.isNaN(fromIndex) && fromIndex !== i) {
        window.controlsAPI.swapTiles(activeGridId, fromIndex, i);
      }
    });

    const liveIcon = document.createElement("div");
    liveIcon.className = "live-icon hidden";

    const input = document.createElement("input");
    input.placeholder = "Twitch channel name or URL";

    const load = async () => {
      const ok = await window.controlsAPI.loadTile(activeGridId, i, input.value);
      input.classList.toggle("invalid", !ok && input.value.trim() !== "");
      input.title = ok ? "" : "Not a recognized Twitch channel or link";
    };
    input.addEventListener("input", () => input.classList.remove("invalid"));
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") load();
    });

    const loadBtn = document.createElement("button");
    loadBtn.textContent = "Load";
    loadBtn.addEventListener("click", load);

    const muteBtn = document.createElement("button");
    muteBtn.className = "mute-btn icon-btn";
    muteBtn.addEventListener("click", () => {
      const muted = muteBtn.dataset.muted !== "true";
      window.controlsAPI.muteTile(activeGridId, i, muted);
    });

    const volumeSlider = document.createElement("input");
    volumeSlider.type = "range";
    volumeSlider.className = "volume-slider";
    volumeSlider.min = "0";
    volumeSlider.max = "100";
    volumeSlider.title = "Volume";
    let volumeDebounce = null;
    volumeSlider.addEventListener("input", () => {
      clearTimeout(volumeDebounce);
      const value = Number(volumeSlider.value);
      volumeDebounce = setTimeout(() => window.controlsAPI.setTileVolume(activeGridId, i, value), 60);
    });

    const reloadBtn = document.createElement("button");
    reloadBtn.className = "icon-btn";
    reloadBtn.innerHTML = ICONS.reload;
    reloadBtn.title = "Reload";
    reloadBtn.addEventListener("click", () => window.controlsAPI.reloadTile(activeGridId, i));

    const pinBtn = document.createElement("button");
    pinBtn.className = "pin-btn icon-btn";
    pinBtn.title = "Pin";
    pinBtn.addEventListener("click", () => {
      const raw = currentState && currentState.tiles[i] ? currentState.tiles[i].raw : "";
      if (raw) window.controlsAPI.togglePin(raw);
    });

    // Chat actions for this panel's stream, in a strip that opens under the row.
    const chatBtn = document.createElement("button");
    chatBtn.className = "icon-btn";
    chatBtn.innerHTML = ICONS.chat;
    chatBtn.title = "Chat";
    let chatStrip = null;
    chatBtn.addEventListener("click", () => {
      if (chatStrip) {
        chatStrip.remove();
        chatStrip = null;
        return;
      }
      chatStrip = buildChatStrip(i);
      row.appendChild(chatStrip);
    });

    const unloadBtn = document.createElement("button");
    unloadBtn.className = "unload-btn icon-btn";
    unloadBtn.innerHTML = ICONS.close;
    unloadBtn.title = "Unload";
    unloadBtn.addEventListener("click", () => window.controlsAPI.unloadTile(activeGridId, i));

    // Shows/hides this row's details line (see isDetailsExpanded).
    const expandBtn = document.createElement("button");
    expandBtn.className = "expand-btn";
    expandBtn.textContent = "▸";
    expandBtn.addEventListener("click", () => {
      detailsOverrides.set(i, !isDetailsExpanded(i));
      updateTileDetails();
    });

    // Second line: live details (uptime, viewers, game) and speed-dial status. Filled in by
    // updateTileDetails; hidden for empty panels and collapsed rows.
    const details = document.createElement("div");
    details.className = "tile-details";
    const detailsInfo = document.createElement("span");
    detailsInfo.className = "tile-details-info";
    const detailsDial = document.createElement("span");
    detailsDial.className = "tile-details-dial";
    details.append(detailsInfo, detailsDial);

    row.append(expandBtn, posIcon, liveIcon, input, loadBtn, muteBtn, volumeSlider, pinBtn, chatBtn, reloadBtn, unloadBtn, details);
    tilesEl.appendChild(row);
    rows.push({ input, muteBtn, volumeSlider, pinBtn, liveIcon, chatBtn, details, detailsInfo, detailsDial, expandBtn });
  }
}

// The chat actions for tile `i`. Reads the tile's chat URL at click time, so the strip keeps
// working if a different stream is loaded into the panel while it's open.
function buildChatStrip(i) {
  const strip = document.createElement("div");
  strip.className = "chat-strip";
  const chatUrl = () => (currentState && currentState.tiles[i] ? currentState.tiles[i].chatUrl : null);

  const action = (label, title, onClick) => {
    const btn = document.createElement("button");
    btn.textContent = label;
    btn.title = title;
    btn.addEventListener("click", onClick);
    strip.appendChild(btn);
    return btn;
  };

  action("Show/hide in panel", "Expand or collapse chat inside this panel", () =>
    window.controlsAPI.toggleChat(activeGridId, i)
  );
  let picker = null;
  action("Open in panel…", "Load this stream's chat into another panel", () => {
    if (picker) {
      picker.remove();
      picker = null;
      return;
    }
    const url = chatUrl();
    if (!url || !currentState) return;
    picker = buildPositionPicker(url);
    picker.classList.add("chat-strip-picker");
    strip.appendChild(picker);
  });
  action("Window", "Open chat in its own window", () => {
    const url = chatUrl();
    if (url) window.controlsAPI.openChatWindow(url);
  });
  action("Browser", "Open chat in your default browser", () => {
    const url = chatUrl();
    if (url) window.controlsAPI.openChatInBrowser(url);
  });
  return strip;
}

// Wipes the tile list back to empty, for the (edge-case) moment every grid window has been
// closed and there's nothing left for this control surface to point at.
function clearTiles() {
  tilesEl.innerHTML = "";
  rows = [];
  currentLayoutKey = null;
  currentState = null;
  layoutButtons.forEach((btn) => btn.classList.remove("active"));
  layoutToggleLabel.textContent = "Layout";
  layoutToggleIcon.innerHTML = "";
}

function render(state) {
  currentState = state;
  ensureTileRows(state);

  state.tiles.forEach((tile, i) => {
    const { input, muteBtn, volumeSlider } = rows[i];
    if (document.activeElement !== input) {
      input.value = tile.raw;
    }
    muteBtn.dataset.muted = String(tile.muted);
    muteBtn.innerHTML = tile.muted ? ICONS.soundOff : ICONS.soundOn;
    if (document.activeElement !== volumeSlider) {
      volumeSlider.value = String(tile.volume ?? 100);
    }
    rows[i].chatBtn.disabled = !tile.chatUrl;
  });

  const key = layoutKeyFor(state);
  layoutButtons.forEach((btn) => {
    btn.classList.toggle("active", btn.dataset.layout === key);
  });
  layoutToggleLabel.textContent = `Layout: ${LAYOUT_NAMES[key] || key}`;
  layoutToggleIcon.innerHTML = layoutIconSVG(collapseLayout(state).cells);

  updatePinButtons();
  updateLiveIcons();
}

// Which open grid window this control surface is currently editing. Passing null clears the
// tile list (every grid window closed); otherwise fetches that grid's state and renders it.
function setActiveGrid(gridId) {
  activeGridId = gridId;
  // Keyboard shortcuts pressed in this window act on the selected grid.
  window.controlsAPI.setActiveGrid(gridId);
  gridSelect.value = gridId || "";
  if (!gridId) {
    clearTiles();
    return;
  }
  window.controlsAPI.getState(gridId).then((state) => {
    if (state) render(state);
  });
}

function gridLabel(g, index) {
  return `Window ${index + 1}${g.isPrimary ? " (Primary)" : ""}`;
}

// Repopulates the grid dropdown from the authoritative list main.js just sent. If the grid
// we were editing is gone (closed elsewhere), falls back to the primary grid, else whatever's
// first, else null (nothing open).
function renderGridSelect(list) {
  grids = list;
  gridSelect.innerHTML = "";
  grids.forEach((g, i) => {
    const opt = document.createElement("option");
    opt.value = g.id;
    opt.textContent = gridLabel(g, i);
    gridSelect.appendChild(opt);
  });
  closeWindowBtn.disabled = grids.length <= 1;

  if (grids.some((g) => g.id === activeGridId)) {
    gridSelect.value = activeGridId;
  } else {
    const fallback = grids.find((g) => g.isPrimary) || grids[0] || null;
    setActiveGrid(fallback ? fallback.id : null);
  }
}

gridSelect.addEventListener("change", () => setActiveGrid(gridSelect.value));

newWindowBtn.addEventListener("click", () => {
  window.controlsAPI.createGrid("2x2").then((gridId) => {
    if (gridId) setActiveGrid(gridId);
  });
});

closeWindowBtn.addEventListener("click", () => {
  if (activeGridId) window.controlsAPI.closeGrid(activeGridId);
});

window.controlsAPI.onGridsChanged(renderGridSelect);
window.controlsAPI.listGrids().then(renderGridSelect);

// Layout picker icon: same square-cell geometry as the channel-list panel icons, but with a
// fixed on-screen line width, so a 1-cell layout and a 6-row layout look equally crisp.
function layoutIconSVG(cells) {
  const unit = 90;
  const gap = 24;
  const pad = 4;
  const cols = Math.max(...cells.map((c) => c.col + c.colSpan));
  const rows = Math.max(...cells.map((c) => c.row + c.rowSpan));
  const width = cols * unit + (cols - 1) * gap + pad * 2;
  const height = rows * unit + (rows - 1) * gap + pad * 2;
  const rects = cells
    .map((c) => {
      const x = pad + c.col * (unit + gap);
      const y = pad + c.row * (unit + gap);
      const w = c.colSpan * unit + (c.colSpan - 1) * gap;
      const h = c.rowSpan * unit + (c.rowSpan - 1) * gap;
      return `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="12" fill="none" stroke="currentColor" stroke-width="2" vector-effect="non-scaling-stroke" />`;
    })
    .join("");
  return `<svg viewBox="0 0 ${width} ${height}" preserveAspectRatio="xMidYMid meet">${rects}</svg>`;
}

// Friendly names for the layout picker's tooltips and the toggle's label.
const LAYOUT_NAMES = {
  "1x1": "Single",
  "1x2": "Side by side",
  "2x1": "Stacked",
  "3x1": "Three stacked",
  "3x1-top-2x2": "Four small on top, two below",
  "3x1-bottom-2x2": "Two on top, four small below",
  "3x1-top-2x1": "Two small on top, two below",
  "3x1-bottom-2x1": "Two on top, two small below",
  "2x2": "2×2",
  "2x3": "2×3",
  "3x3": "3×3",
  "3x3-big-tl": "Big top-left + five",
  "3x3-big-tr": "Big top-right + five",
};

// The layout picker: a dropdown floating over the window, with one thumbnail per layout drawn
// the same way as the panel icons in the channel list. Closes on pick, outside click or Esc.
function setLayoutPickerOpen(open) {
  layoutRow.classList.toggle("hidden", !open);
  layoutToggle.setAttribute("aria-expanded", String(open));
  layoutToggle.classList.toggle("open", open);
}

layoutToggle.addEventListener("click", () => setLayoutPickerOpen(layoutRow.classList.contains("hidden")));
document.addEventListener("mousedown", (e) => {
  if (!layoutRow.classList.contains("hidden") && !layoutRow.contains(e.target) && !layoutToggle.contains(e.target)) {
    setLayoutPickerOpen(false);
  }
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") setLayoutPickerOpen(false);
});

window.controlsAPI.listLayouts().then((layouts) => {
  layoutRow.innerHTML = "";
  layoutButtons = layouts.map((layout) => {
    const btn = document.createElement("button");
    btn.className = "layout-thumb-btn";
    btn.dataset.layout = layout.key;
    btn.title = LAYOUT_NAMES[layout.key] || layout.key;
    const name = LAYOUT_NAMES[layout.key] || layout.key;
    btn.innerHTML = `<span class="layout-thumb">${layoutIconSVG(collapseLayout(layout).cells)}</span><span class="layout-thumb-name"></span>`;
    btn.querySelector(".layout-thumb-name").textContent = name;
    btn.addEventListener("click", () => {
      if (activeGridId) window.controlsAPI.setLayout(activeGridId, layout.key);
      setLayoutPickerOpen(false);
    });
    layoutRow.appendChild(btn);
    return btn;
  });
  if (currentState) render(currentState);
});

document.getElementById("mute-all").addEventListener("click", () => {
  if (activeGridId) window.controlsAPI.muteAll(activeGridId, true);
});
document.getElementById("unmute-all").addEventListener("click", () => {
  if (activeGridId) window.controlsAPI.muteAll(activeGridId, false);
});
document.getElementById("fullscreen").addEventListener("click", () => {
  if (activeGridId) window.controlsAPI.toggleFullscreen(activeGridId);
});

window.controlsAPI.getLiveStatus().then((status) => {
  currentLiveStatus = status;
  updateLiveIcons();
});
window.controlsAPI.onLiveChanged((status) => {
  currentLiveStatus = status;
  updateLiveIcons();
});

window.controlsAPI.onStateChanged(({ gridId, state }) => {
  if (gridId === activeGridId) render(state);
});

const profilesListEl = document.getElementById("profiles-list");
const pinnedListEl = document.getElementById("pinned-list");
const recentListEl = document.getElementById("recent-list");
const schedulesListEl = document.getElementById("schedules-list");

const speedDialListEl = document.getElementById("speeddial-list");

wireTabs(document.querySelectorAll("#lists-panel .tab-btn"), {
  pinned: pinnedListEl,
  recent: recentListEl,
  speeddial: speedDialListEl,
}, "tab");
const saveProfileBtn = document.getElementById("save-profile-btn");
const saveProfileRow = document.getElementById("save-profile-row");
const saveProfileNameInput = document.getElementById("save-profile-name");
const saveProfileConfirm = document.getElementById("save-profile-confirm");
const saveProfileCancel = document.getElementById("save-profile-cancel");

let currentLibrary = { profiles: [], recent: [], pinned: [] };

// Keeps each tile row's star icon in sync with whether that tile's loaded channel
// is currently in the pinned list.
function updatePinButtons() {
  if (!currentState) return;
  // Matched by channel page, so "Alveus" and "alveus" count as the same pin.
  const pinned_ = currentLibrary.pinned || [];
  currentState.tiles.forEach((tile, i) => {
    const row = rows[i];
    if (!row || !row.pinBtn) return;
    const pinned =
      Boolean(tile.raw) && pinned_.some((entry) => (tile.url && entry.url ? entry.url === tile.url : entry.raw === tile.raw));
    row.pinBtn.innerHTML = pinned ? ICONS.starFilled : ICONS.starOutline;
    row.pinBtn.classList.toggle("pinned", pinned);
    row.pinBtn.disabled = !tile.raw;
  });
}

// A small grid of numbered buttons, shaped like the current layout, so a recent
// channel can be dropped into whichever pane the user picks.
function buildPositionPicker(raw) {
  const picker = document.createElement("div");
  picker.className = "position-picker";
  const collapsed = collapseLayout(currentState);
  picker.style.gridTemplateColumns = `repeat(${collapsed.cols}, 1fr)`;
  picker.style.gridTemplateRows = `repeat(${collapsed.rows}, 1fr)`;

  collapsed.cells.forEach((cell, i) => {
    const btn = document.createElement("button");
    btn.textContent = String(i + 1);
    btn.title = `Load into position ${i + 1}`;
    btn.style.gridColumn = `${cell.col + 1} / span ${cell.colSpan}`;
    btn.style.gridRow = `${cell.row + 1} / span ${cell.rowSpan}`;
    btn.addEventListener("click", () => window.controlsAPI.loadTile(activeGridId, i, raw));
    picker.appendChild(btn);
  });

  return picker;
}

function renderProfiles(profiles, startupProfileId) {
  profilesListEl.innerHTML = "";
  profiles.forEach((profile, index) => {
    const row = document.createElement("div");
    row.className = "profile-row";

    const main = document.createElement("div");
    main.className = "row-main";

    // The first nine get a number badge: the profile shortcut, then that number, loads them.
    const num = document.createElement("span");
    num.className = "profile-num";
    num.textContent = index < 9 ? String(index + 1) : "";
    num.title = index < 9 ? `${modText("P")}, then ${index + 1}` : "";

    const label = document.createElement("span");
    label.className = "row-label";
    // Older saved profiles stored rows/cols instead of a layoutKey; fall back to that.
    const layoutName = profile.layoutKey || `${profile.rows}x${profile.cols}`;
    const channels = (profile.tiles || [])
      .map((t) => (typeof t === "string" ? t : t.raw))
      .filter(Boolean)
      .join(", ");
    label.textContent = `${profile.name} (${layoutName})`;
    label.title = `${profile.name}\n${layoutName}: ${channels || "no channels"}`;

    const isStartup = profile.id === startupProfileId;
    const startupBtn = document.createElement("button");
    startupBtn.className = `pin-btn icon-btn${isStartup ? " pinned" : ""}`;
    startupBtn.innerHTML = isStartup ? ICONS.starFilled : ICONS.starOutline;
    startupBtn.title = isStartup ? "Opens at startup (click to clear)" : "Open this profile at startup";
    startupBtn.addEventListener("click", () => window.controlsAPI.toggleStartupProfile(profile.id));

    const loadBtn = document.createElement("button");
    loadBtn.textContent = "Load";
    loadBtn.addEventListener("click", () => {
      if (activeGridId) window.controlsAPI.loadProfile(activeGridId, profile.id);
    });

    const updateBtn = document.createElement("button");
    updateBtn.textContent = "Update";
    updateBtn.title = "Replace this profile with the current layout and channels";
    updateBtn.addEventListener("click", () => {
      if (!activeGridId) return;
      if (confirm(`Replace "${profile.name}" with the current layout and channels?`)) {
        window.controlsAPI.updateProfile(activeGridId, profile.id);
      }
    });

    const deleteBtn = document.createElement("button");
    deleteBtn.className = "delete-btn icon-btn";
    deleteBtn.innerHTML = ICONS.close;
    deleteBtn.title = "Delete profile";
    deleteBtn.addEventListener("click", () => {
      if (confirm(`Delete the profile "${profile.name}"?`)) window.controlsAPI.deleteProfile(profile.id);
    });

    main.append(num, label, startupBtn, loadBtn, updateBtn, deleteBtn);
    row.appendChild(main);
    profilesListEl.appendChild(row);
  });
}

function renderRecent(recent) {
  recentListEl.innerHTML = "";
  recentLiveRows = [];
  recent.forEach((entry) => {
    const row = document.createElement("div");
    row.className = "recent-row";

    const main = document.createElement("div");
    main.className = "row-main";

    const liveIcon = document.createElement("div");
    liveIcon.className = "live-icon hidden";
    recentLiveRows.push({ url: entry.url, liveIcon });

    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = entry.raw;
    label.title = entry.raw;

    let picker = null;
    label.addEventListener("click", () => {
      if (picker) {
        picker.remove();
        picker = null;
        return;
      }
      if (!currentState) return; // no grid window open to load into right now
      picker = buildPositionPicker(entry.raw);
      row.appendChild(picker);
    });

    main.append(liveIcon, label);
    row.appendChild(main);
    recentListEl.appendChild(row);
  });
}

function renderPinned(pinned) {
  pinnedListEl.innerHTML = "";
  pinnedLiveRows = [];
  pinned.forEach((entry) => {
    const row = document.createElement("div");
    row.className = "pinned-row";

    const main = document.createElement("div");
    main.className = "row-main";

    const liveIcon = document.createElement("div");
    liveIcon.className = "live-icon hidden";
    pinnedLiveRows.push({ url: entry.url, liveIcon });

    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = entry.raw;
    label.title = entry.raw;

    let picker = null;
    label.addEventListener("click", () => {
      if (picker) {
        picker.remove();
        picker = null;
        return;
      }
      if (!currentState) return; // no grid window open to load into right now
      picker = buildPositionPicker(entry.raw);
      row.appendChild(picker);
    });

    const notifyBtn = document.createElement("button");
    notifyBtn.className = `notify-btn icon-btn${entry.notify ? " on" : ""}`;
    notifyBtn.innerHTML = entry.notify ? ICONS.bell : ICONS.bellOff;
    notifyBtn.title = entry.notify ? "Notifying when live (click to stop)" : "Notify me when this channel goes live";
    notifyBtn.addEventListener("click", () => window.controlsAPI.togglePinNotify(entry.raw));

    const unpinBtn = document.createElement("button");
    unpinBtn.className = "pin-btn icon-btn pinned";
    unpinBtn.innerHTML = ICONS.starFilled;
    unpinBtn.title = "Unpin";
    unpinBtn.addEventListener("click", () => window.controlsAPI.togglePin(entry.raw));

    main.append(liveIcon, label, notifyBtn, unpinBtn);
    row.appendChild(main);
    pinnedListEl.appendChild(row);
  });
}

// Nine fixed slots; the speed-dial shortcut, then the slot number, then a panel number loads it.

function renderSpeedDial(slots) {
  // Don't rebuild while someone is typing in a slot (library broadcasts arrive often).
  if (speedDialListEl.contains(document.activeElement)) return;
  speedDialListEl.innerHTML = "";
  speedDialLiveRows = [];
  for (let i = 0; i < 9; i++) {
    const entry = slots[i] || null;
    const row = document.createElement("div");
    row.className = "speeddial-row";
    const main = document.createElement("div");
    main.className = "row-main";

    const num = document.createElement("span");
    num.className = "profile-num";
    num.textContent = String(i + 1);
    num.title = `${modText("C")}, then ${i + 1}, then a panel number`;

    const liveIcon = document.createElement("div");
    liveIcon.className = "live-icon hidden";
    if (entry) speedDialLiveRows.push({ url: entry.url, liveIcon });

    const input = document.createElement("input");
    input.placeholder = "Channel name or URL";
    input.value = entry ? entry.raw : "";
    const commit = async () => {
      if (input.value.trim() === (entry ? entry.raw : "")) return;
      const result = await window.controlsAPI.setSpeedDial(i, input.value);
      input.classList.toggle("invalid", !result.ok);
      if (!result.ok) input.title = "Not a recognized channel or URL";
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") input.blur();
      if (e.key === "Escape") {
        input.value = entry ? entry.raw : "";
        input.blur();
      }
    });
    input.addEventListener("blur", commit);

    let picker = null;
    const loadBtn = document.createElement("button");
    loadBtn.textContent = "Load…";
    loadBtn.title = "Load into a panel";
    loadBtn.disabled = !entry;
    loadBtn.addEventListener("click", () => {
      if (picker) {
        picker.remove();
        picker = null;
        return;
      }
      if (!entry || !currentState) return;
      picker = buildPositionPicker(entry.raw);
      row.appendChild(picker);
    });

    main.append(num, liveIcon, input, loadBtn);
    row.appendChild(main);
    speedDialListEl.appendChild(row);
  }
}

const DAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

// Schedules use the computer's time zone; show its short name (e.g. "EST", "CET") so it's
// clear which clock the times refer to.
const LOCAL_TZ_NAME =
  new Intl.DateTimeFormat(undefined, { timeZoneName: "short" })
    .formatToParts(new Date())
    .find((part) => part.type === "timeZoneName")?.value || "local";
document.querySelectorAll(".tz-name").forEach((el) => {
  el.textContent = LOCAL_TZ_NAME;
});

function renderSchedules(schedules) {
  schedulesListEl.innerHTML = "";
  schedules.forEach((schedule) => {
    const row = document.createElement("div");
    row.className = "schedule-row";
    if (!schedule.enabled) row.classList.add("disabled");

    const main = document.createElement("div");
    main.className = "row-main";

    const label = document.createElement("span");
    label.className = "row-label";
    const daysLabel = [...schedule.days].sort((a, b) => a - b).map((d) => DAY_LABELS[d]).join(", ");
    const panelLabel = schedule.preferredPanel ? ` → panel ${schedule.preferredPanel}` : "";
    label.textContent = `${schedule.raw} — ${daysLabel} @ ${schedule.time}${panelLabel}`;
    label.title = label.textContent;

    const toggleBtn = document.createElement("button");
    toggleBtn.textContent = schedule.enabled ? "Pause" : "Resume";
    toggleBtn.addEventListener("click", () => window.controlsAPI.toggleSchedule(schedule.id));

    const deleteBtn = document.createElement("button");
    deleteBtn.className = "delete-btn icon-btn";
    deleteBtn.innerHTML = ICONS.close;
    deleteBtn.title = "Delete schedule";
    deleteBtn.addEventListener("click", () => window.controlsAPI.deleteSchedule(schedule.id));

    main.append(label, toggleBtn, deleteBtn);
    row.appendChild(main);
    schedulesListEl.appendChild(row);
  });
}

function renderLibrary(library) {
  currentLibrary = library;
  renderProfiles(library.profiles, library.startupProfileId);
  renderPinned(library.pinned || []);
  renderRecent(library.recent);
  renderSchedules(library.schedules || []);
  renderSpeedDial(library.speedDial || []);
  updatePinButtons();
  updateLiveIcons();
}

function hideSaveProfileRow() {
  saveProfileRow.classList.add("hidden");
}

saveProfileBtn.addEventListener("click", () => {
  saveProfileRow.classList.remove("hidden");
  saveProfileNameInput.value = "";
  saveProfileNameInput.focus();
});

saveProfileCancel.addEventListener("click", hideSaveProfileRow);

function confirmSaveProfile() {
  const name = saveProfileNameInput.value.trim();
  if (!name || !activeGridId) return;
  window.controlsAPI.saveProfile(activeGridId, name);
  hideSaveProfileRow();
}

saveProfileConfirm.addEventListener("click", confirmSaveProfile);
saveProfileNameInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") confirmSaveProfile();
  if (e.key === "Escape") hideSaveProfileRow();
});

window.controlsAPI.getLibrary().then(renderLibrary);
window.controlsAPI.onLibraryChanged(renderLibrary);

const addScheduleBtn = document.getElementById("add-schedule-btn");
const addScheduleRow = document.getElementById("add-schedule-row");
const scheduleRawInput = document.getElementById("schedule-raw");
const scheduleDaysEl = document.getElementById("schedule-days");
const scheduleTimeInput = document.getElementById("schedule-time");
const schedulePanelInput = document.getElementById("schedule-panel");
const scheduleAddConfirm = document.getElementById("schedule-add-confirm");
const scheduleAddCancel = document.getElementById("schedule-add-cancel");

const selectedScheduleDays = new Set();
scheduleDaysEl.querySelectorAll("button").forEach((btn) => {
  btn.addEventListener("click", () => {
    const day = Number(btn.dataset.day);
    if (selectedScheduleDays.has(day)) {
      selectedScheduleDays.delete(day);
      btn.classList.remove("active");
    } else {
      selectedScheduleDays.add(day);
      btn.classList.add("active");
    }
  });
});

function resetAddScheduleForm() {
  scheduleRawInput.value = "";
  scheduleTimeInput.value = "";
  schedulePanelInput.value = "";
  selectedScheduleDays.clear();
  scheduleDaysEl.querySelectorAll("button").forEach((btn) => btn.classList.remove("active"));
}

function hideAddScheduleRow() {
  addScheduleRow.classList.add("hidden");
}

addScheduleBtn.addEventListener("click", () => {
  addScheduleRow.classList.remove("hidden");
  scheduleRawInput.focus();
});

scheduleAddCancel.addEventListener("click", () => {
  hideAddScheduleRow();
  resetAddScheduleForm();
});

scheduleAddConfirm.addEventListener("click", () => {
  const raw = scheduleRawInput.value.trim();
  const time = scheduleTimeInput.value;
  if (!raw || selectedScheduleDays.size === 0 || !time) return;
  const panelValue = schedulePanelInput.value.trim();
  const preferredPanel = panelValue ? Number(panelValue) : null;
  window.controlsAPI.addSchedule({ raw, days: [...selectedScheduleDays], time, preferredPanel }).then((result) => {
    if (!result || !result.ok) {
      scheduleRawInput.classList.add("invalid");
      scheduleRawInput.title = (result && result.message) || "Couldn't add this schedule.";
      return;
    }
    scheduleRawInput.classList.remove("invalid");
    hideAddScheduleRow();
    resetAddScheduleForm();
  });
});
scheduleRawInput.addEventListener("input", () => scheduleRawInput.classList.remove("invalid"));

// ---- Settings tab ----

const qualitySelect = document.getElementById("setting-quality");
const autoReloadCheckbox = document.getElementById("setting-autoreload");
const autoReloadHoursInput = document.getElementById("setting-autoreload-hours");
const cacheLimitSelect = document.getElementById("setting-cache-limit");
const cacheSizeEl = document.getElementById("cache-size");
const restartBanner = document.getElementById("restart-banner");

const chatOnTopCheckbox = document.getElementById("setting-chat-on-top");
const hotkeysCheckbox = document.getElementById("setting-hotkeys");
const notificationsCheckbox = document.getElementById("setting-notifications");
const panelDetailsCheckbox = document.getElementById("setting-panel-details");
const hotkeyModifierSelect = document.getElementById("setting-hotkey-modifier");

function renderSettings({ settings, restartPending }) {
  qualitySelect.value = settings.videoQuality;
  chatOnTopCheckbox.checked = settings.chatWindowOnTop;
  hotkeysCheckbox.checked = settings.hotkeysEnabled;
  notificationsCheckbox.checked = settings.notificationsEnabled;
  panelDetailsCheckbox.checked = settings.panelDetails;
  hotkeyModifierSelect.value = settings.hotkeyModifier;
  if (hotkeyModifier !== settings.hotkeyModifier) {
    hotkeyModifier = settings.hotkeyModifier;
    renderShortcutLabels();
    if (currentLibrary) renderLibrary(currentLibrary);
  }
  if (detailsDefaultExpanded !== settings.panelDetails) {
    detailsDefaultExpanded = settings.panelDetails;
    detailsOverrides.clear();
    updateTileDetails();
  }
  autoReloadCheckbox.checked = settings.autoReloadEnabled;
  if (document.activeElement !== autoReloadHoursInput) {
    autoReloadHoursInput.value = String(settings.autoReloadHours);
  }
  autoReloadHoursInput.disabled = !settings.autoReloadEnabled;
  cacheLimitSelect.value = String(settings.cacheLimitMB);
  restartBanner.classList.toggle("hidden", !restartPending);
}

function formatBytes(bytes) {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  return `${Math.round(bytes / (1024 * 1024))} MB`;
}

function showCacheSize(bytes) {
  cacheSizeEl.textContent = `Currently using ${formatBytes(bytes)}`;
}

function refreshCacheSize() {
  window.controlsAPI.getCacheSize().then(showCacheSize);
}

qualitySelect.addEventListener("change", () => {
  window.controlsAPI.setSettings({ videoQuality: qualitySelect.value });
});
autoReloadCheckbox.addEventListener("change", () => {
  window.controlsAPI.setSettings({ autoReloadEnabled: autoReloadCheckbox.checked });
});
autoReloadHoursInput.addEventListener("change", () => {
  window.controlsAPI.setSettings({ autoReloadHours: Number(autoReloadHoursInput.value) });
});
cacheLimitSelect.addEventListener("change", () => {
  // Lowering the limit can clear the cache right away, so re-read the size afterwards.
  window.controlsAPI.setSettings({ cacheLimitMB: Number(cacheLimitSelect.value) }).then(refreshCacheSize);
});
document.getElementById("clear-cache-btn").addEventListener("click", () => {
  window.controlsAPI.clearCache().then(showCacheSize);
});
hotkeyModifierSelect.addEventListener("change", () => {
  window.controlsAPI.setSettings({ hotkeyModifier: hotkeyModifierSelect.value });
});
panelDetailsCheckbox.addEventListener("change", () => {
  window.controlsAPI.setSettings({ panelDetails: panelDetailsCheckbox.checked });
});
notificationsCheckbox.addEventListener("change", () => {
  window.controlsAPI.setSettings({ notificationsEnabled: notificationsCheckbox.checked });
});
document.getElementById("test-notification-btn").addEventListener("click", async () => {
  if (!(await window.controlsAPI.testNotification())) alert("Desktop notifications aren't available on this system.");
});
hotkeysCheckbox.addEventListener("change", () => {
  window.controlsAPI.setSettings({ hotkeysEnabled: hotkeysCheckbox.checked });
});
chatOnTopCheckbox.addEventListener("change", () => {
  window.controlsAPI.setSettings({ chatWindowOnTop: chatOnTopCheckbox.checked });
});
document.getElementById("reload-all-btn").addEventListener("click", () => window.controlsAPI.reloadAllTiles());
document.getElementById("restart-btn").addEventListener("click", () => window.controlsAPI.restartApp());

// Refresh the cache size whenever the Settings tab is opened, since it grows while streams run.
document.querySelector('.main-tab-btn[data-main-tab="settings"]').addEventListener("click", refreshCacheSize);

window.controlsAPI.getSettings().then(renderSettings);
window.controlsAPI.onSettingsChanged(renderSettings);

// Hardware decode support per codec, as reported by Chromium itself. powerEfficient is
// Chromium's signal that a codec is decoded on the GPU rather than in software.
const DECODE_CODECS = [
  { name: "H.264", note: "used by Twitch", contentType: 'video/mp4; codecs="avc1.64002A"' },
  { name: "VP9", contentType: 'video/webm; codecs="vp09.00.41.08"' },
  { name: "AV1", contentType: 'video/mp4; codecs="av01.0.09M.08"' },
];

async function renderDecodeStatus() {
  const el = document.getElementById("decode-status");
  const results = await Promise.all(
    DECODE_CODECS.map((codec) =>
      navigator.mediaCapabilities
        .decodingInfo({
          type: "media-source",
          video: { contentType: codec.contentType, width: 1920, height: 1080, bitrate: 6000000, framerate: 60 },
        })
        .catch(() => ({ supported: false, powerEfficient: false }))
    )
  );
  el.innerHTML = "";
  DECODE_CODECS.forEach((codec, i) => {
    const { supported, powerEfficient } = results[i];
    const badge = document.createElement("span");
    const state = !supported ? "unsupported" : powerEfficient ? "hardware" : "software";
    badge.className = `decode-badge ${state}`;
    const label = { hardware: "GPU", software: "CPU (software)", unsupported: "not supported" }[state];
    badge.textContent = `${codec.name}${codec.note ? ` (${codec.note})` : ""}: ${label}`;
    el.appendChild(badge);
  });
}

renderDecodeStatus();

// ---- Extensions (Settings tab) ----

const extensionCatalogEl = document.getElementById("extension-catalog");
const extensionListEl = document.getElementById("extension-list");
const extensionMessageEl = document.getElementById("extension-message");

function showExtensionMessage(text, isError) {
  extensionMessageEl.textContent = text || "";
  extensionMessageEl.classList.toggle("hidden", !text);
  extensionMessageEl.classList.toggle("setting-error", Boolean(isError));
}

// Shows the outcome of an install/add/remove. The list itself re-renders from the
// extensions:changed broadcast main.js sends after every action.
function handleExtensionResult(result, successText) {
  if (result.ok) showExtensionMessage(successText ? `${successText} Reload panels to apply.` : "");
  else showExtensionMessage(result.error, true);
}

let installedExtensionCount = 0;

function renderExtensions({ installed, catalog }) {
  installedExtensionCount = installed.length;
  extensionCatalogEl.innerHTML = "";
  catalog.forEach((item) => {
    const btn = document.createElement("button");
    btn.textContent = item.installed ? `Update ${item.name}` : `Install ${item.name}`;
    btn.title = `Download the current ${item.name} version from the Chrome Web Store`;
    btn.addEventListener("click", async () => {
      btn.disabled = true;
      showExtensionMessage(`Downloading ${item.name}…`);
      const result = await window.controlsAPI.installKnownExtension(item.key);
      btn.disabled = false;
      handleExtensionResult(result, `${item.name} installed.`);
    });
    extensionCatalogEl.appendChild(btn);
  });

  extensionListEl.innerHTML = "";
  if (installed.length === 0) {
    const empty = document.createElement("span");
    empty.className = "setting-status";
    empty.textContent = "No extensions installed.";
    extensionListEl.appendChild(empty);
  }
  installed.forEach((ext) => {
    const row = document.createElement("div");
    row.className = `extension-row${ext.error ? " error" : ""}`;

    const label = document.createElement("span");
    label.className = "row-label";
    label.textContent = ext.error ? `${ext.folder}: failed to load (${ext.error})` : `${ext.name} ${ext.version}`;
    label.title = label.textContent;

    const removeBtn = document.createElement("button");
    removeBtn.textContent = "Remove";
    removeBtn.addEventListener("click", async () => {
      if (!confirm(`Remove ${ext.name || ext.folder}? Its files will be deleted.`)) return;
      handleExtensionResult(await window.controlsAPI.removeExtension(ext.folder), "Removed.");
    });

    row.append(label, removeBtn);
    extensionListEl.appendChild(row);
  });
}

document.getElementById("add-extension-btn").addEventListener("click", async () => {
  const before = installedExtensionCount;
  const result = await window.controlsAPI.addExtensionFolder();
  // A cancelled folder picker also returns ok; only announce when something was added.
  if (!result.ok || result.installed.length !== before) handleExtensionResult(result, "Extension added.");
});
document.getElementById("open-extensions-btn").addEventListener("click", () => window.controlsAPI.openExtensionsFolder());
document.getElementById("reload-all-btn-ext").addEventListener("click", () => window.controlsAPI.reloadAllTiles());

window.controlsAPI.listExtensions().then(renderExtensions);
window.controlsAPI.onExtensionsChanged(renderExtensions);

// ---- API keys (Settings tab) ----
// One section per provider that declares credentials (see `credentials` in src/providers/).

const credentialSectionsEl = document.getElementById("credential-sections");

const CREDENTIAL_SOURCE_TEXT = {
  settings: "API keys saved.",
  env: "Currently using API keys from a .env file. Saving here will take priority over it.",
  none: "",
};

function renderCredentials({ providers, encrypted, notice }) {
  // Keep the "Advanced" area open across re-renders if the user had opened it.
  const openAdvanced = new Set(
    [...credentialSectionsEl.querySelectorAll("details[open]")].map((el) => el.dataset.providerId)
  );
  credentialSectionsEl.innerHTML = "";
  providers.forEach((provider) => {
    const section = buildCredentialSection(provider, encrypted, openAdvanced.has(provider.providerId));
    credentialSectionsEl.appendChild(section);
    if (notice && notice.providerId === provider.providerId) section.showStatus(notice.text, notice.kind);
  });
}

function makeButton(parent, text, onClick) {
  const btn = document.createElement("button");
  btn.textContent = text;
  btn.addEventListener("click", onClick);
  parent.appendChild(btn);
  return btn;
}

// "Connect with <site>": sign in on the site itself instead of handling API keys.
function buildAccountBlock(provider, setStatus) {
  const { account } = provider;
  const block = document.createElement("div");
  block.className = "account-block";
  const line = document.createElement("div");
  line.className = "setting-controls";
  block.appendChild(line);

  if (account.connected) {
    const text = document.createElement("span");
    text.className = "setting-ok";
    text.textContent = `Connected as ${account.name}.`;
    line.appendChild(text);
    makeButton(line, "Disconnect", async () => {
      if (!confirm("Disconnect your Twitch account from Stream Grid?")) return;
      renderCredentials(await window.controlsAPI.disconnectAccount(provider.providerId));
    });
  } else if (account.pending) {
    const text = document.createElement("span");
    text.textContent = "Approve it in the browser window that opened. Code:";
    const code = document.createElement("code");
    code.className = "device-code";
    code.textContent = account.pending.userCode;
    line.append(text, code);
    const controls = document.createElement("div");
    controls.className = "setting-controls";
    makeButton(controls, "Open the page again", () => window.controlsAPI.reopenAccountLogin(provider.providerId));
    makeButton(controls, "Cancel", async () =>
      renderCredentials(await window.controlsAPI.cancelAccountLogin(provider.providerId))
    );
    block.appendChild(controls);
    setStatus("Waiting for you to click Authorize on Twitch…", null);
  } else if (account.available) {
    makeButton(line, account.label, async () => {
      setStatus("Opening Twitch…", null);
      renderCredentials(await window.controlsAPI.connectAccount(provider.providerId));
    }).classList.add("primary-btn");
    const hint = document.createElement("span");
    hint.className = "setting-status";
    hint.textContent = "Opens Twitch in your browser; just click Authorize.";
    line.appendChild(hint);
  } else {
    const text = document.createElement("span");
    text.className = "setting-status";
    text.textContent = "Signing in with Twitch isn't set up in this build of the app; use your own API keys below.";
    line.appendChild(text);
  }
  return block;
}

function buildCredentialSection(provider, encrypted, advancedOpen) {
  const section = document.createElement("section");
  section.className = "panel setting";

  const header = document.createElement("div");
  header.className = "panel-header";
  const title = document.createElement("span");
  title.textContent = provider.label;
  header.appendChild(title);

  const status = document.createElement("p");
  status.className = "setting-help";
  const setStatus = (text, kind) => {
    status.textContent = text || "";
    status.classList.toggle("setting-ok", kind === "ok");
    status.classList.toggle("setting-error", kind === "error");
  };

  // --- API keys (the main option for providers without account sign-in) ---
  const keys = document.createElement("div");
  keys.className = "credential-keys";
  if (provider.helpSteps.length > 0) {
    const steps = document.createElement("ol");
    steps.className = "credential-steps";
    provider.helpSteps.forEach((text) => {
      const li = document.createElement("li");
      li.textContent = text;
      steps.appendChild(li);
    });
    keys.appendChild(steps);
  }
  const grid = document.createElement("div");
  grid.className = "credential-grid";
  const inputs = {};
  provider.fields.forEach((field) => {
    const label = document.createElement("label");
    label.textContent = field.label;
    const input = document.createElement("input");
    input.type = field.secret ? "password" : "text";
    input.autocomplete = "off";
    input.spellcheck = false;
    input.value = field.value;
    // Saved secrets are never sent to this window; a blank box keeps the saved one.
    if (field.secret && field.hasValue) input.placeholder = "Saved (leave blank to keep)";
    label.htmlFor = input.id = `cred-${provider.providerId}-${field.key}`;
    inputs[field.key] = input;
    grid.append(label, input);
  });
  const keyControls = document.createElement("div");
  keyControls.className = "setting-controls";
  const saveBtn = makeButton(keyControls, "Save", async () => {
    saveBtn.disabled = true;
    setStatus("Checking…", null);
    const values = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]));
    const result = await window.controlsAPI.saveCredentials(provider.providerId, values);
    renderCredentials({ ...result, notice: { providerId: provider.providerId, text: result.message, kind: result.ok ? "ok" : "error" } });
  });
  if (provider.source !== "none") {
    makeButton(keyControls, "Test", async () => {
      setStatus("Checking…", null);
      const result = await window.controlsAPI.testCredentials(provider.providerId);
      setStatus(result.message, result.ok ? "ok" : "error");
    });
  }
  if (provider.source === "settings") {
    makeButton(keyControls, "Clear", async () => {
      if (!confirm(`Remove the saved API keys?`)) return;
      renderCredentials(await window.controlsAPI.clearCredentials(provider.providerId));
    });
  }
  if (provider.helpUrl) {
    makeButton(keyControls, "Open developer console", () => window.controlsAPI.openCredentialsHelp(provider.providerId));
  }
  const keySource = document.createElement("p");
  keySource.className = "setting-help";
  keySource.textContent = CREDENTIAL_SOURCE_TEXT[provider.source] || "";
  keys.append(grid, keyControls, keySource);

  section.append(header);
  if (provider.account) {
    section.appendChild(buildAccountBlock(provider, setStatus));
    section.appendChild(status);
    // API keys become an "advanced" alternative when signing in is possible.
    const details = document.createElement("details");
    details.dataset.providerId = provider.providerId;
    details.open = advancedOpen || !provider.account.available;
    const summary = document.createElement("summary");
    summary.textContent = provider.account.connected
      ? "Advanced: your own API keys (not needed while connected)"
      : "Advanced: use your own API keys instead";
    details.append(summary, keys);
    section.appendChild(details);
  } else {
    section.append(keys, status);
  }

  const note = document.createElement("p");
  note.className = "setting-help";
  note.textContent = encrypted
    ? "Stored encrypted with your system keyring. Only used to check which channels are live; the app can't post, follow or change anything on your account."
    : "No system keyring was found, so this is stored unencrypted in the app's data folder (readable only by your user account). Only used to check which channels are live.";
  section.appendChild(note);

  section.dataset.providerId = provider.providerId;
  section.showStatus = setStatus;
  return section;
}

window.controlsAPI.onCredentialsChanged(renderCredentials);
window.controlsAPI.getCredentials().then(renderCredentials);

// ---- "Which panel?" prompt for a clicked go-live notification ----

const pickPanelDialog = document.getElementById("pick-panel-dialog");
const pickPanelTitle = document.getElementById("pick-panel-title");
const pickPanelPicker = document.getElementById("pick-panel-picker");

function closePickPanel() {
  pickPanelDialog.classList.add("hidden");
  pickPanelPicker.innerHTML = "";
}

window.controlsAPI.onPickPanel(({ raw, name }) => {
  if (!currentState) return; // no grid window open
  pickPanelTitle.textContent = `${name} is live. Load it into which panel?`;
  pickPanelPicker.innerHTML = "";
  const picker = buildPositionPicker(raw);
  // Close once a panel is picked (buildPositionPicker's buttons do the loading).
  picker.addEventListener("click", (e) => {
    if (e.target.tagName === "BUTTON") closePickPanel();
  });
  pickPanelPicker.appendChild(picker);
  pickPanelDialog.classList.remove("hidden");
});

document.getElementById("pick-panel-cancel").addEventListener("click", closePickPanel);
pickPanelDialog.addEventListener("click", (e) => {
  if (e.target === pickPanelDialog) closePickPanel();
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape" && !pickPanelDialog.classList.contains("hidden")) closePickPanel();
});

// ---- Keyboard shortcut list (shown in Settings and Help) ----
// Single source for both tables; keep in sync with src/hotkeys.js.
// Letter keys only; the modifier (Ctrl+Shift or Ctrl+Alt) comes from Settings.
const SHORTCUTS = [
  ["M", "then 1–9", "Mute / unmute that panel"],
  ["M", "then A", "Mute all (or unmute all, if everything is muted)"],
  ["F", "", "Toggle fullscreen for the grid"],
  ["S", "then two of 1–9", "Swap those two panels"],
  ["P", "then 1–9", "Load that saved profile"],
  ["C", "then speed-dial number, then panel number", "Load a speed-dial channel into a panel"],
  ["N", "", "Briefly show each panel's number"],
  [null, "", "Cancel a shortcut you've started"],
];

function kbdCombo(keys) {
  const frag = document.createDocumentFragment();
  keys.forEach((key, i) => {
    if (i > 0) frag.append("+");
    const kbd = document.createElement("kbd");
    kbd.textContent = key;
    frag.appendChild(kbd);
  });
  return frag;
}

// Redrawn whenever the modifier setting changes.
function renderShortcutLabels() {
  document.querySelectorAll(".mod-combo").forEach((el) => {
    el.innerHTML = "";
    el.appendChild(kbdCombo([...modKeys(), el.dataset.key]));
  });
  document.querySelectorAll(".shortcut-table").forEach((table) => {
  table.innerHTML = "";
  SHORTCUTS.forEach(([letter, then, description]) => {
    const keys = letter ? [...modKeys(), letter] : ["Esc"];
    const tr = document.createElement("tr");
    const keysCell = document.createElement("td");
    keys.forEach((key, i) => {
      if (i > 0) keysCell.append("+");
      const kbd = document.createElement("kbd");
      kbd.textContent = key;
      keysCell.appendChild(kbd);
    });
    if (then) keysCell.append(`, ${then}`);
    const descCell = document.createElement("td");
    descCell.textContent = description;
    tr.append(keysCell, descCell);
    table.appendChild(tr);
  });
  });
}

renderShortcutLabels();

// ---- Help → About ----
window.controlsAPI.getAppInfo().then((info) => {
  document.getElementById("about-version").textContent = `Stream Grid ${info.version} · Electron ${info.electron}`;
  const repoBtn = document.getElementById("open-repo-btn");
  const issuesBtn = document.getElementById("open-issues-btn");
  repoBtn.disabled = issuesBtn.disabled = !info.homepage;
  repoBtn.addEventListener("click", () => window.controlsAPI.openProjectPage("home"));
  issuesBtn.addEventListener("click", () => window.controlsAPI.openProjectPage("issues"));
  const copyBtn = document.getElementById("copy-sysinfo-btn");
  copyBtn.addEventListener("click", async () => {
    const text = [
      `Stream Grid ${info.version}`,
      `Electron ${info.electron} (Chromium ${info.chrome})`,
      `OS: ${info.platform} ${info.osRelease}`,
    ].join("\n");
    await window.controlsAPI.copyText(text);
    copyBtn.textContent = "Copied!";
    setTimeout(() => (copyBtn.textContent = "Copy system info"), 1500);
  });
});
