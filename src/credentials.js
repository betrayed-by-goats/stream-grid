// Stores provider API credentials (e.g. Twitch Client ID/Secret) in <userData>/credentials.json,
// separate from settings.json so secrets never travel with ordinary settings.
//
// Values are encrypted with Electron's safeStorage when the OS provides a secret store
// (Windows DPAPI, macOS Keychain, or a Linux keyring such as GNOME Keyring / KWallet). Without
// one, safeStorage can't protect anything, so values are stored as plain text and the Settings
// tab says so.
const fs = require("fs");
const path = require("path");

function createCredentialStore(userDataDir, safeStorage) {
  const file = path.join(userDataDir, "credentials.json");

  // safeStorage may only be used after the app is ready, so this is checked lazily.
  function canEncrypt() {
    try {
      if (!safeStorage.isEncryptionAvailable()) return false;
      // On Linux, "basic_text" means no keyring was found and encryption is just obfuscation
      // with a hardcoded key; treat that the same as no encryption.
      if (typeof safeStorage.getSelectedStorageBackend === "function") {
        return safeStorage.getSelectedStorageBackend() !== "basic_text";
      }
      return true;
    } catch {
      return false;
    }
  }

  function decode(entry) {
    if (!entry || typeof entry !== "object") return "";
    if (typeof entry.plain === "string") return entry.plain;
    if (typeof entry.encrypted === "string") {
      try {
        return safeStorage.decryptString(Buffer.from(entry.encrypted, "base64"));
      } catch {
        return ""; // e.g. the keyring changed; the user just re-enters the value
      }
    }
    return "";
  }

  function encode(value) {
    if (canEncrypt()) return { encrypted: safeStorage.encryptString(value).toString("base64") };
    return { plain: value };
  }

  // -> { [providerId]: { [field]: value } } with empty fields left out.
  function load() {
    let raw;
    try {
      raw = JSON.parse(fs.readFileSync(file, "utf-8"));
    } catch {
      return {};
    }
    const result = {};
    for (const [providerId, fields] of Object.entries(raw.providers || {})) {
      for (const [key, entry] of Object.entries(fields || {})) {
        const value = decode(entry);
        if (value) (result[providerId] ||= {})[key] = value;
      }
    }
    return result;
  }

  function save(all) {
    const providers = {};
    for (const [providerId, fields] of Object.entries(all)) {
      for (const [key, value] of Object.entries(fields || {})) {
        if (value) (providers[providerId] ||= {})[key] = encode(value);
      }
    }
    fs.mkdirSync(userDataDir, { recursive: true });
    const temp = `${file}.tmp`;
    // Owner-only permissions on systems that support them, since this may hold plain text.
    fs.writeFileSync(temp, JSON.stringify({ version: 1, providers }, null, 2), { mode: 0o600 });
    fs.renameSync(temp, file);
  }

  return { load, save, canEncrypt };
}

module.exports = { createCredentialStore };
