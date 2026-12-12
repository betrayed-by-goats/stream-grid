// Browser extensions for the panels (e.g. 7TV). Every extension lives as an unpacked folder
// in <userData>/extensions/<folder>/ and is loaded into the panels' shared session at
// startup, so it runs on panel pages and in chat windows alike.
//
// Electron supports a subset of Chrome's extension APIs
// (https://www.electronjs.org/docs/latest/api/extensions), so extensions that only inject
// into pages (like 7TV) tend to work, while ones that depend on browser UI (toolbar popups,
// tabs management) may not.
const fs = require("fs");
const path = require("path");
const AdmZip = require("adm-zip");

// One-click installs, downloaded from the Chrome Web Store through Google's public update
// service (the same endpoint Chrome itself uses to install and update extensions).
// 7TV stopped publishing GitHub releases after v3.1.6, and that old package has known
// problems (e.g. the chat input box disappears), so the store is the only current source.
const KNOWN_EXTENSIONS = {
  "7tv": {
    name: "7TV",
    chromeWebStoreId: "ammjkodgmmoknidbanneddgankgfejfh",
    // Sanity check that the downloaded package is what we expect before loading it.
    manifestName: "7TV",
  },
};

function chromeWebStoreUrl(id) {
  const params = new URLSearchParams({
    response: "redirect",
    // The store serves the newest version compatible with this Chromium.
    prodversion: process.versions.chrome,
    acceptformat: "crx2,crx3",
    x: `id=${id}&uc`,
  });
  return `https://clients2.google.com/service/update2/crx?${params}`;
}

// A .crx file is a zip with a small header in front (format version 2 or 3).
// Returns just the zip part.
function zipFromCrx(buffer) {
  if (buffer.length < 16 || buffer.toString("latin1", 0, 4) !== "Cr24") {
    throw new Error("Download isn't a Chrome extension package");
  }
  const version = buffer.readUInt32LE(4);
  let offset;
  if (version === 3) {
    offset = 12 + buffer.readUInt32LE(8);
  } else if (version === 2) {
    offset = 16 + buffer.readUInt32LE(8) + buffer.readUInt32LE(12);
  } else {
    throw new Error(`Unsupported extension package format (v${version})`);
  }
  if (offset >= buffer.length) throw new Error("Extension package is truncated");
  return buffer.subarray(offset);
}

const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 60000;

function readManifest(folder) {
  try {
    return JSON.parse(fs.readFileSync(path.join(folder, "manifest.json"), "utf-8"));
  } catch {
    return null;
  }
}

// Extracts a zip without trusting its paths: entries that would land outside `targetDir`
// (absolute paths or "../" components, a.k.a. "zip slip") abort the whole extraction.
function extractZipSafely(buffer, targetDir) {
  const root = path.resolve(targetDir);
  fs.mkdirSync(root, { recursive: true });
  for (const entry of new AdmZip(buffer).getEntries()) {
    const destination = path.resolve(root, entry.entryName);
    if (destination !== root && !destination.startsWith(root + path.sep)) {
      throw new Error(`Refusing to extract unsafe path: ${entry.entryName}`);
    }
    if (entry.isDirectory) {
      fs.mkdirSync(destination, { recursive: true });
    } else {
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.writeFileSync(destination, entry.getData());
    }
  }
}

// Folder names are derived from user input (a picked folder's name), so keep them to a
// safe, predictable character set.
function safeFolderName(name) {
  return (name || "extension").toLowerCase().replace(/[^a-z0-9._-]+/g, "-").replace(/^[.-]+/, "") || "extension";
}

function createExtensionManager({ dir, getSession }) {
  // folder name -> { folder, id, name, version } for loaded extensions,
  // or { folder, error } for ones that failed to load.
  const entries = new Map();

  const api = () => getSession().extensions;

  async function loadFolder(folder) {
    const fullPath = path.join(dir, folder);
    try {
      const extension = await api().loadExtension(fullPath);
      entries.set(folder, { folder, id: extension.id, name: extension.name, version: extension.version });
    } catch (error) {
      entries.set(folder, { folder, error: String(error && error.message ? error.message : error) });
    }
  }

  async function unloadFolder(folder) {
    const entry = entries.get(folder);
    if (entry && entry.id) {
      try {
        api().removeExtension(entry.id);
      } catch {
        // already gone
      }
    }
    entries.delete(folder);
  }

  async function loadAll() {
    fs.mkdirSync(dir, { recursive: true });
    const folders = fs
      .readdirSync(dir, { withFileTypes: true })
      // Dot-prefixed folders are in-progress installs (see installKnown).
      .filter((d) => d.isDirectory() && !d.name.startsWith("."))
      .map((d) => d.name);
    for (const folder of folders) await loadFolder(folder);
  }

  function list() {
    return [...entries.values()].map((entry) => {
      const known = Object.entries(KNOWN_EXTENSIONS).find(([key]) => key === entry.folder);
      return { ...entry, knownKey: known ? known[0] : null };
    });
  }

  function knownCatalog() {
    return Object.entries(KNOWN_EXTENSIONS).map(([key, info]) => ({
      key,
      name: info.name,
      installed: entries.has(key),
    }));
  }

  // Downloads the current store version and installs it as <dir>/<key>, replacing any
  // previous version. Works in a temporary folder first so a failed download or a bad
  // package never leaves a half-installed extension behind.
  async function installKnown(key) {
    const info = KNOWN_EXTENSIONS[key];
    if (!info) throw new Error(`Unknown extension: ${key}`);

    const res = await fetch(chromeWebStoreUrl(info.chromeWebStoreId), {
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`Chrome Web Store returned ${res.status}`);
    const declared = Number(res.headers.get("content-length"));
    if (declared > MAX_DOWNLOAD_BYTES) throw new Error("Download is unexpectedly large");
    const crx = Buffer.from(await res.arrayBuffer());
    if (crx.length > MAX_DOWNLOAD_BYTES) throw new Error("Download is unexpectedly large");
    const buffer = zipFromCrx(crx);

    // Windows can keep a just-unloaded extension's files locked for a moment, so retry deletes.
    const rmOptions = { recursive: true, force: true, maxRetries: 5, retryDelay: 200 };
    const tempDir = path.join(dir, `.installing-${key}`);
    const finalDir = path.join(dir, key);
    fs.rmSync(tempDir, rmOptions);
    try {
      extractZipSafely(buffer, tempDir);
      const manifest = readManifest(tempDir);
      if (!manifest || manifest.name !== info.manifestName) {
        throw new Error("Downloaded package doesn't look like the expected extension");
      }
      await unloadFolder(key);
      fs.rmSync(finalDir, rmOptions);
      fs.renameSync(tempDir, finalDir);
    } finally {
      fs.rmSync(tempDir, rmOptions);
    }
    await loadFolder(key);
    return entries.get(key);
  }

  // Copies an unpacked extension folder (one containing manifest.json) into the
  // extensions directory, so it keeps working even if the original is moved or deleted.
  async function addFromFolder(sourceDir) {
    if (!readManifest(sourceDir)) throw new Error("That folder has no manifest.json (pick the unzipped extension folder)");
    const base = safeFolderName(path.basename(sourceDir));
    let folder = base;
    for (let n = 2; fs.existsSync(path.join(dir, folder)); n++) folder = `${base}-${n}`;
    fs.cpSync(sourceDir, path.join(dir, folder), { recursive: true });
    await loadFolder(folder);
    return entries.get(folder);
  }

  async function remove(folder) {
    if (!entries.has(folder)) return;
    await unloadFolder(folder);
    fs.rmSync(path.join(dir, folder), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  return { loadAll, list, knownCatalog, installKnown, addFromFolder, remove, dir };
}

module.exports = { createExtensionManager };
