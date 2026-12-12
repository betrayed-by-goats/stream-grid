const { contextBridge, ipcRenderer } = require("electron");

// main.js hands each grid window its own id via a ?gridId= query param (see
// createGridWindow); every IPC call below is scoped to that one grid, so renderer.js itself
// never needs to know it's one of possibly several open grid windows.
const gridId = new URL(location.href).searchParams.get("gridId");

contextBridge.exposeInMainWorld("gridAPI", {
  getState: () => ipcRenderer.invoke("state:get", gridId),
  onStateChanged: (callback) => ipcRenderer.on("state:changed", (_event, state) => callback(state)),
  onTileReload: (callback) => ipcRenderer.on("tile:reload", (_event, index) => callback(index)),
  onHotkeyState: (callback) => ipcRenderer.on("hotkeys:state", (_event, state) => callback(state)),
  onHotkeyFeedback: (callback) => ipcRenderer.on("hotkeys:feedback", (_event, feedback) => callback(feedback)),
  onToggleChat: (callback) => ipcRenderer.on("tile:toggle-chat", (_event, index) => callback(index)),
  getProviderHints: () => ipcRenderer.invoke("providers:webview-hints"),
  getSettings: () => ipcRenderer.invoke("settings:get"),
  onSettingsChanged: (callback) => ipcRenderer.on("settings:changed", (_event, payload) => callback(payload)),
});
