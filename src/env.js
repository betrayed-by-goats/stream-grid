const fs = require("fs");
const path = require("path");

// Minimal KEY=VALUE .env parser (no dotenv dependency needed for a handful of values).
// Only a fallback for API keys when running from source: providers declare which variables
// they read (`credentials.envFallback`), and anything saved in Settings takes priority.
// Looks for .env in the project folder first, then one level up (where it lived originally),
// so existing setups keep working. Missing file = empty object; providers that need
// credentials just disable the features that depend on them.
function loadEnv() {
  const candidates = [path.join(__dirname, "..", ".env"), path.join(__dirname, "..", "..", ".env")];
  for (const filePath of candidates) {
    let content;
    try {
      content = fs.readFileSync(filePath, "utf-8");
    } catch {
      continue;
    }
    const env = {};
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      env[trimmed.slice(0, eq).trim()] = trimmed.slice(eq + 1).trim();
    }
    return env;
  }
  return {};
}

module.exports = { ENV: loadEnv() };
