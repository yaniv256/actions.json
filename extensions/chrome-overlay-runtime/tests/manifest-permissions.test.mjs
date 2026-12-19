// Every permission-gated chrome.* API the extension calls must be declared in the manifest.
// Optional chaining (chrome.alarms?.create?.(...)) makes an undeclared API silently inert:
// on 2026-11-22 the extension's alarms (expense flush, reconciliation) had never run because
// "alarms" was missing, and a new bridge-resume alarm would have been inert too.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const root = path.resolve(import.meta.dirname, "..");
const manifest = JSON.parse(fs.readFileSync(path.join(root, "manifest.json"), "utf8"));
const declared = new Set([...(manifest.permissions || []), ...(manifest.optional_permissions || [])]);
// chrome.<api> → required permission (APIs needing no permission, like runtime, are omitted).
const GATED = {
  alarms: "alarms", tabs: null, tabGroups: "tabGroups", debugger: "debugger",
  scripting: "scripting", offscreen: "offscreen", storage: "storage",
  contextMenus: "contextMenus", notifications: "notifications", cookies: "cookies",
  downloads: "downloads", history: "history", bookmarks: "bookmarks", idle: "idle",
};

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === "vendor" || entry.name === "generated" ? [] : sourceFiles(full);
    return /\.(m?js)$/.test(entry.name) ? [full] : [];
  });
}

test("every permission-gated chrome API used in src/ is declared in manifest.json", () => {
  const missing = new Map();
  for (const file of sourceFiles(path.join(root, "src"))) {
    const text = fs.readFileSync(file, "utf8");
    for (const match of text.matchAll(/\bchrome\.([a-zA-Z]+)\b/g)) {
      const permission = GATED[match[1]];
      if (permission && !declared.has(permission)) {
        missing.set(permission, path.relative(root, file));
      }
    }
  }
  assert.deepEqual([...missing.keys()], [], `undeclared permissions: ${JSON.stringify(Object.fromEntries(missing))}`);
});
