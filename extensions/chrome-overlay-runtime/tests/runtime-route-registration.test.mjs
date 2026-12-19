import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

// Regression guard for the 2026-07-03 fresh-tab routing incident.
//
// bridgeRuntimeRoutes maps runtime_id/runtime_key -> tabId; resolveBridgeItemTabId
// uses it to deliver bridge->content messages (heartbeat pings AND primitive
// action_calls). Every path that (re)connects a claimed tab MUST populate this
// map (directly through rememberRuntimeRoute or through the stronger
// rememberRuntimeRegistration wrapper), and every path that closes/removes a tab MUST
// clear it (forgetRuntimeRoutesForTab) — else fresh tabs go deaf to content
// primitives (create/reconnect miss) or /runtimes leaks stale entries (close miss).

const source = await readFile(
  new URL("../src/background.js", import.meta.url),
  "utf8",
);

function bodyOf(fnDecl) {
  const idx = source.indexOf(fnDecl);
  assert.ok(idx >= 0, `expected to find ${fnDecl}`);
  const arrow = source.indexOf("=>", idx);
  assert.ok(arrow >= 0, `expected ${fnDecl} to be an arrow function`);
  const brace = source.indexOf("{", arrow);
  assert.ok(brace >= 0, `expected ${fnDecl} to have a body`);
  let depth = 0;
  let quote = null;
  let escaped = false;
  for (let i = brace; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      i = source.indexOf("\n", i);
      if (i < 0) break;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = source.indexOf("*/", i + 2) + 1;
      continue;
    }
    if (ch === "{") depth += 1;
    if (ch === "}" && --depth === 0) return source.slice(idx, i + 1);
  }
  assert.fail(`could not find the end of ${fnDecl}`);
}

function executableBridgeRouteResolver() {
  const grab = (pattern, label) => {
    const match = source.match(pattern);
    assert.ok(match, `expected to extract ${label}`);
    return match[0];
  };
  const runtimeId = grab(
    /const runtimeIdFromBridgeItem = \(item\) =>[\s\S]*?\n  null;/,
    "runtimeIdFromBridgeItem",
  );
  const runtimeKey = grab(
    /const runtimeKeyFromBridgeItem = \(item\) =>[\s\S]*?\n  null;/,
    "runtimeKeyFromBridgeItem",
  );
  const resolve = grab(
    /const resolveBridgeItemTabId = \(item\) => \{[\s\S]*?\n\};/,
    "resolveBridgeItemTabId",
  );
  const context = { Map, Set, Number, Array };
  context.globalThis = context;
  vm.createContext(context);
  vm.runInContext(`
    const bridgeRuntimeRoutes = new Map();
    let bridgeState = { activeRuntimeTabIds: new Set(), tabId: null };
    ${runtimeId}
    ${runtimeKey}
    ${resolve}
    globalThis.__resolver = resolveBridgeItemTabId;
    globalThis.__routes = bridgeRuntimeRoutes;
    globalThis.__setBridgeState = (value) => { bridgeState = value; };
  `, context);
  return {
    resolve: context.__resolver,
    routes: context.__routes,
    setBridgeState: context.__setBridgeState,
  };
}

test("explicit bridge runtime identity never falls back to an unrelated active tab", () => {
  const { resolve, routes, setBridgeState } = executableBridgeRouteResolver();
  routes.set("runtime_id:known-runtime", 41);
  routes.set("runtime_key:chrome-tab:41", 41);
  setBridgeState({ activeRuntimeTabIds: new Set([99]), tabId: 99 });

  assert.equal(resolve({ runtime_id: "missing-runtime" }), null);
  assert.equal(resolve({ runtime_key: "chrome-tab:99" }), null);
  assert.equal(resolve({ runtime_id: "known-runtime", runtime_key: "chrome-tab:99" }), null);
  assert.equal(resolve({ runtime_id: "known-runtime", runtime_key: "chrome-tab:41" }), 41);
});

test("bridge active-tab fallback is reserved for requests without explicit identity", () => {
  const { resolve, setBridgeState } = executableBridgeRouteResolver();
  setBridgeState({ activeRuntimeTabIds: new Set([73]), tabId: 88 });
  assert.equal(resolve({ type: "action_call" }), 73);

  setBridgeState({ activeRuntimeTabIds: new Set([73, 74]), tabId: 88 });
  assert.equal(resolve({ type: "action_call" }), 88);
});

test("connectClaimedTab records the local route (covers claim/navigate/activate/reconnect)", () => {
  const body = bodyOf("const connectClaimedTab = async (tabId, claim) =>");
  assert.ok(
    /rememberRuntimeRoute\(/.test(body),
    "connectClaimedTab must call rememberRuntimeRoute so every connect path populates bridgeRuntimeRoutes",
  );
});

test("openClaimedTab records the local route (does not funnel through connectClaimedTab)", () => {
  const body = bodyOf("const openClaimedTab = async (message = {}) =>", 6500);
  assert.ok(
    /rememberRuntimeRegistration\(/.test(body),
    "openClaimedTab must remember the complete runtime registration after sending it to the bridge",
  );
});

test("closeClaimedTab clears the local routes for the closed tab", () => {
  const body = bodyOf("const closeClaimedTab = async (message = {}) =>", 3400);
  assert.ok(
    /forgetRuntimeRoutesForTab\(/.test(body),
    "closeClaimedTab must call forgetRuntimeRoutesForTab so closed tabs don't leak stale routes",
  );
});

test("onRemoved handler clears the local routes for the removed tab", () => {
  const idx = source.indexOf("if (chrome.tabs?.onRemoved?.addListener)");
  assert.ok(idx >= 0, "onRemoved listener must exist");
  // Window widened for the U2 runtime_removed emit that now precedes the
  // forget call inside the handler; the assertion (onRemoved forgets the
  // routes) is unchanged.
  const body = source.slice(idx, idx + 3200);
  assert.ok(
    /forgetRuntimeRoutesForTab\(/.test(body),
    "onRemoved must call forgetRuntimeRoutesForTab for externally-closed tabs",
  );
});

// LIVE-CAUGHT REGRESSION (2026-07-09, ext 0.1.187 on the product owner browser):
// browser.close_tab did NOT reap the runtime instantly — the bridge only aged it
// out via the 30s TTL sweep. Root cause: closeClaimedTab called
// forgetRuntimeRoutesForTab(tabId) and THEN chrome.tabs.remove(tabId), so by the
// time chrome fires onRemoved, runtimeIdsForTab(tabId) resolves to [] and the
// `runtime_removed` emit loop never runs. The routes are the ONLY map from tabId
// -> runtime_id, so wiping them before the close destroys the reap's input.
// Neither the unit test (called remove_single_runtime directly) nor the live
// harness (Playwright page.close tore down the whole WS => connection-teardown
// reap) exercised this ordering. Guard it here.
test("closeClaimedTab emits runtime_removed BEFORE forgetting the routes", () => {
  const body = bodyOf("const closeClaimedTab = async (message = {}) =>", 3400);
  const emitIdx = body.indexOf("runtime_removed");
  const forgetIdx = body.indexOf("forgetRuntimeRoutesForTab(");
  assert.ok(
    emitIdx >= 0,
    "closeClaimedTab must emit runtime_removed so the bridge reaps the runtime instantly (not after the TTL sweep)",
  );
  assert.ok(forgetIdx >= 0, "closeClaimedTab must still forget the routes");
  assert.ok(
    emitIdx < forgetIdx,
    "runtime_removed must be emitted BEFORE forgetRuntimeRoutesForTab — the route map is the only tabId->runtime_id lookup, so wiping it first makes the reap a no-op",
  );
});

// LIVE-CAUGHT REGRESSION (2026-07-13, ext 0.1.206): browser.navigate
// reconnected three tabs but returned each tab's pre-navigation runtime_id.
// The very next bridge inventory had already removed those ids and registered
// replacements. A successful navigate must retire the invalid document runtime
// and attest the replacement identity before serializing its result.
test("navigateClaimedTab retires the old runtime and attests its replacement before success", () => {
  const body = bodyOf("const navigateClaimedTab = async (message = {}) =>", 4200);
  const snapshotIdx = body.indexOf("previousRuntimeIds");
  const removedIdx = body.indexOf("runtime_removed");
  const forgetIdx = body.indexOf("forgetRuntimeRoutesForTab(");
  const connectIdx = body.indexOf("await connectClaimedTab(");
  const replacementIdx = body.indexOf("replacementRuntimeIds");
  const serializeIdx = body.lastIndexOf("serializeClaimedTab(");

  assert.ok(snapshotIdx >= 0, "navigate must snapshot the pre-navigation runtime ids");
  assert.ok(removedIdx >= 0, "navigate must reap the invalidated document runtime on the bridge");
  assert.ok(forgetIdx >= 0, "navigate must remove stale local runtime routes");
  assert.ok(connectIdx >= 0, "navigate must reconnect the new document runtime");
  assert.ok(replacementIdx >= 0, "navigate must identify the replacement runtime id");
  assert.ok(
    removedIdx < forgetIdx && forgetIdx < connectIdx && connectIdx < replacementIdx,
    "old runtime retirement must precede reconnect, and replacement attestation must follow reconnect",
  );
  assert.ok(
    body.includes("runtime_identity_unattested"),
    "navigate must fail explicitly instead of returning success with an old or missing runtime id",
  );
  assert.ok(
    replacementIdx < serializeIdx,
    "replacement identity must be attested before the success payload is serialized",
  );
  assert.ok(
    body.includes("const sameDocument") && body.includes("withoutHash("),
    "navigate must distinguish hash-only same-document navigation from a replaced document",
  );
  assert.ok(
    /if \(!sameDocument\)[\s\S]*runtime_removed/.test(body),
    "only a replaced document should reap its prior runtime identity",
  );
});

// U8 (R6-for-real): the bridge's `host` is the SITE host, so two browsers on the
// same page are indistinguishable. The extension must report a machine/browser
// label on runtime_ready. Live-caught 2026-07-09 (ext on Windows AND Mac).
test("runtime_ready carries a device label (machine/browser, not the site host)", () => {
  const body = bodyOf("const decorateReadyItemForReplay = async (", 900);
  assert.ok(
    /device:\s*readyItem\.device \|\| \(await getDeviceLabel\(\)\)/.test(body),
    "decorateReadyItemForReplay must include a `device` label so the agent can tell two browsers apart",
  );
});

test("initial bridge registration decorates runtime_ready with complete tab identity", () => {
  const body = bodyOf("const openBackgroundBridge = async (state, options = {}) =>", 7000);
  const fallback = body.slice(body.indexOf("registered_count === 0"));
  assert.ok(
    fallback.includes("decorateReadyItemForReplay("),
    "the zero-replay fallback must decorate initial runtime_ready instead of sending an ownerless row",
  );
  assert.ok(
    fallback.includes("sendBridgeItem(decorated)"),
    "the bridge must receive the decorated runtime_ready item",
  );
});

test("getDeviceLabel combines platform OS with a stable per-install id", () => {
  const body = bodyOf("const getDeviceLabel = () =>", 1200);
  assert.ok(
    /getPlatformInfo\(\)/.test(body),
    "device label must include the platform OS (mac/win/linux)",
  );
  assert.ok(
    /DEVICE_ID_STORAGE_KEY/.test(body) && /chrome\.storage\.local\.set/.test(body),
    "device label must persist a stable per-install id so two Chromes on the SAME OS still differ",
  );
});

test("forgetRuntimeRoutesForTab exists and deletes by mapped tabId", () => {
  const body = bodyOf("const forgetRuntimeRoutesForTab = (tabId) =>", 400);
  assert.ok(
    /bridgeRuntimeRoutes\.delete\(/.test(body),
    "forgetRuntimeRoutesForTab must delete matching bridgeRuntimeRoutes entries",
  );
});

test("the relayed-ready loop also records routes (not just bridge registration)", () => {
  const idx = source.indexOf("for (const item of bridgeState.relayedReadyItems");
  assert.ok(idx >= 0, "relayed-ready loop must exist");
  const body = source.slice(idx, source.indexOf("const pendingOutputFlush", idx));
  assert.ok(
    /rememberRuntimeRegistration\(/.test(body),
    "relayed runtimes must remember the complete registration, matching the single-readyItem path",
  );
});

// A relayed ready item comes from page code running in one tab. It must never register a route for another tab:
// a page could otherwise relay runtime_key "chrome-tab:<other id>" and receive bridge traffic meant for that tab.
test("relayed ready items cannot claim another tab's route", () => {
  const start = source.indexOf("const tabIdFromRuntimeKey = ");
  const end = source.indexOf("const rememberRuntimeRoute = ");
  assert.ok(start >= 0 && end > start, "expected tabIdFromRuntimeKey and relayedItemBelongsToTab before rememberRuntimeRoute");
  const context = {};
  vm.runInNewContext(`${source.slice(start, end)}; this.belongs = relayedItemBelongsToTab;`, context);
  assert.equal(context.belongs({ runtime_key: "chrome-tab:7" }, 7), true);
  assert.equal(context.belongs({ runtime_key: "relayed-frame-1" }, 7), true);
  assert.equal(context.belongs({ runtime_key: "chrome-tab:8" }, 7), false);
  assert.equal(context.belongs({ runtime_key: "chrome-tab:7" }, null), false);
  assert.doesNotMatch(source, /rememberRuntimeRegistration\(\s*(?:relayed|item),\s*tabIdFromRuntimeKey\(/,
    "a relayed item's route must use the relaying tab's id, not the id named in its own runtime_key");
});
