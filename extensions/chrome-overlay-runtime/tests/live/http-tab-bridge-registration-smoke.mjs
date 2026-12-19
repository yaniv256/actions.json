// Live smoke for incident 2026-11-23 ("the extension lost the bridge secret").
//
// The secret was never lost. On an http:// page the content script opened its OWN
// WebSocket to the bridge; the browser stamped it with the PAGE origin, the bridge
// refused it (origin_rejected) before reading any secret, and the script retried
// forever. The tab only registered when something made the BACKGROUND reconnect,
// and the user's only lever for that was re-pasting the unchanged secret.
//
// This smoke loads the unpacked extension into real Chromium against a fake bridge
// that authorizes exactly like ExtensionAuthConfig::authorize (Origin first, then
// ?secret=) and asserts, with no user action at any step:
//   A. paired + no claimed tab  -> the background connects on its own (resume alarm)
//   B. claim an http:// tab      -> it registers
//   C. reload it                 -> the NEW document registers
//   D. navigate it               -> the NEW document registers
//   E. zero origin_rejected refusals, and none arriving in a quiet window
//   F. Settings shows the pairing line, and Reconnect works with the saved secret
//   G. the agent-storage proxy cannot read, overwrite, or remove the secret
// It must FAIL on 0.1.273 main (B never registers; origin_rejected grows).
import { chromium } from "@playwright/test";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer } from "ws";

const HERE = path.dirname(fileURLToPath(import.meta.url));
// SMOKE_EXTENSION_DIR runs the smoke against an unpacked release zip instead of the tree.
const EXTENSION_DIR = process.env.SMOKE_EXTENSION_DIR ? path.resolve(process.env.SMOKE_EXTENSION_DIR) : path.resolve(HERE, "../..");
const TEST_SECRET = "http-tab-smoke-secret";
const REGISTER_TIMEOUT_MS = Number(process.env.SMOKE_REGISTER_TIMEOUT_MS || 10_000);
// BRIDGE_RESUME_ALARM fires every 0.5 min (first fire ~30 s after worker start);
// allow two periods plus slack.
const RESUME_TIMEOUT_MS = Number(process.env.SMOKE_RESUME_TIMEOUT_MS || 75_000);
const step = (label) => console.log(`… ${label}`);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const results = [];
const check = (name, ok, detail = "") => {
  results.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`);
};
const waitFor = async (predicate, timeoutMs, pollMs = 100) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await sleep(pollMs);
  }
  return null;
};

// ---- fake bridge -------------------------------------------------------------
let allowedOrigin = null; // set once the extension id is known
const refusals = { origin_rejected: 0, handshake_secret_missing: 0, handshake_secret_mismatch: 0 };
const registrations = []; // every runtime_ready, in arrival order
const openSockets = new Set();

const authorize = (origin, secret) => {
  if (!allowedOrigin || origin !== allowedOrigin) return "origin_rejected";
  if (!secret) return "handshake_secret_missing";
  if (secret !== TEST_SECRET) return "handshake_secret_mismatch";
  return null;
};

const httpServer = http.createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  if (url.pathname !== "/extension/auth-check") {
    response.writeHead(404).end();
    return;
  }
  const secret = url.searchParams.get("secret");
  const reason = !secret ? "handshake_secret_missing" : secret !== TEST_SECRET ? "handshake_secret_mismatch" : null;
  response.writeHead(reason ? 403 : 200, { "content-type": "application/json" });
  response.end(JSON.stringify(reason
    ? { ok: false, authorized: false, error: { code: reason } }
    : { ok: true, authorized: true }));
});
const wss = new WebSocketServer({
  server: httpServer,
  path: "/extension",
  verifyClient: ({ origin, req }, done) => {
    const secret = new URL(req.url, "http://127.0.0.1").searchParams.get("secret");
    const reason = authorize(origin, secret);
    if (reason) {
      refusals[reason] += 1;
      done(false, 403, reason);
      return;
    }
    done(true);
  },
});
wss.on("connection", (socket) => {
  openSockets.add(socket);
  socket.on("close", () => openSockets.delete(socket));
  socket.on("message", (raw) => {
    let item;
    try { item = JSON.parse(String(raw)); } catch { return; }
    if (item?.type === "runtime_ready") {
      registrations.push({ runtime_id: item.runtime_id, runtime_key: item.runtime_key, url: item.url, at: Date.now() });
    }
  });
});
await new Promise((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
const BRIDGE_URL = `ws://127.0.0.1:${httpServer.address().port}/extension`;

// ---- plain http:// fixture ---------------------------------------------------
const fixture = http.createServer((request, response) => {
  response.setHeader("content-type", "text/html");
  response.end(`<!doctype html><title>fixture ${request.url}</title><main><h1>fixture ${request.url}</h1></main>`);
});
await new Promise((resolve) => fixture.listen(0, "127.0.0.1", resolve));
const FIXTURE_URL = `http://127.0.0.1:${fixture.address().port}/page`;

step("launching Chromium with the unpacked extension");
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "http-tab-bridge-"));
const context = await chromium.launchPersistentContext(profile, {
  headless: true,
  channel: "chromium",
  ignoreDefaultArgs: ["--disable-extensions"],
  args: [`--disable-extensions-except=${EXTENSION_DIR}`, `--load-extension=${EXTENSION_DIR}`, "--no-first-run"],
});

try {
  const worker = context.serviceWorkers()[0] || (await context.waitForEvent("serviceworker", { timeout: 15_000 }));
  const extensionId = new URL(worker.url()).host;
  step(`extension ${extensionId} loaded`);
  allowedOrigin = `chrome-extension://${extensionId}`;

  // onInstalled seeds bridgeUrl with the DEFAULT (ws://127.0.0.1:17345, the
  // operator's real bridge) after an async read. Pairing before that seed lands
  // gets the URL clobbered, and the resume then dials 17345 with the test secret.
  // Wait for the seed, then pair, then prove the URL stuck.
  const seeded = await waitFor(() => worker.evaluate(async () =>
    Boolean((await chrome.storage.local.get("bridgeUrl")).bridgeUrl)), 15_000, 100);
  if (!seeded) throw new Error("harness: onInstalled never seeded bridgeUrl; refusing to pair into a race");
  await sleep(500);

  // A. Pair by writing storage only (no pairing-updated message, no claim): the
  // background must connect by itself.
  await worker.evaluate(async ([bridgeUrl, secret]) => {
    await chrome.storage.local.set({ bridgeUrl, bridgeHandshakeSecret: secret });
  }, [BRIDGE_URL, TEST_SECRET]);
  await sleep(1_000);
  const storedUrl = await worker.evaluate(async () => (await chrome.storage.local.get("bridgeUrl")).bridgeUrl);
  if (storedUrl !== BRIDGE_URL) {
    throw new Error(`harness: stored bridgeUrl is ${storedUrl}, not the fake bridge; aborting before any resume can dial it`);
  }
  const pairedAt = Date.now();
  const resumed = await waitFor(() => openSockets.size > 0, RESUME_TIMEOUT_MS, 250);
  check("A paired browser with no claimed tab connects without a re-paste", Boolean(resumed),
    resumed ? `connected ${Math.round((Date.now() - pairedAt) / 1000)} s after pairing` : `no extension socket within ${RESUME_TIMEOUT_MS} ms`);
  if (!resumed) {
    const diag = await worker.evaluate(async () => {
      const response = await new Promise((resolve) => {
        // Same diagnostic log the Settings connection log reads.
        self.__claimTest?.state?.().then(resolve, (error) => resolve({ error: String(error) }));
        setTimeout(() => resolve(null), 2000);
      });
      return { alarms: await chrome.alarms.getAll(), state: response };
    }).catch((error) => ({ error: String(error) }));
    console.log("diagnostics:", JSON.stringify(diag).slice(0, 1500));
  }

  const page = await context.newPage();
  await page.goto(FIXTURE_URL, { waitUntil: "domcontentloaded" });
  const tabId = await worker.evaluate(
    async (url) => (await chrome.tabs.query({})).find((tab) => tab.url === url)?.id,
    FIXTURE_URL,
  );
  const runtimeKey = `chrome-tab:${tabId}`;
  const registeredAfter = (sinceIndex, urlIncludes) => waitFor(() => registrations
    .slice(sinceIndex)
    .find((entry) => entry.runtime_key === runtimeKey && entry.url?.includes(urlIncludes)), REGISTER_TIMEOUT_MS);

  // B. Claim.
  let mark = registrations.length;
  const claim = await worker.evaluate(async ([id, bridgeUrl]) => self.__claimTest.claim(id, bridgeUrl), [tabId, BRIDGE_URL]);
  if (!claim?.ok) console.log("claim result:", JSON.stringify(claim).slice(0, 400));
  const claimed = await registeredAfter(mark, "/page");
  check("B claiming an http:// tab registers it", Boolean(claimed), claimed ? "" : "no runtime_ready for the tab");

  // C. Reload.
  mark = registrations.length;
  await page.reload({ waitUntil: "domcontentloaded" });
  const reloaded = await registeredAfter(mark, "/page");
  check("C a reloaded http:// tab re-registers with no user action", Boolean(reloaded),
    reloaded ? (reloaded.runtime_id === claimed?.runtime_id ? "same runtime id" : "new document runtime") : "no runtime_ready after reload");

  // D. Navigate.
  mark = registrations.length;
  await page.goto(`${FIXTURE_URL}?nav=1`, { waitUntil: "domcontentloaded" });
  const navigated = await registeredAfter(mark, "nav=1");
  check("D a navigated http:// tab re-registers with no user action", Boolean(navigated),
    navigated ? "" : "no runtime_ready for the navigated document");

  // E. No page-origin dial-ins at all, and none arriving later.
  const before = refusals.origin_rejected;
  await sleep(6_000);
  check("E no origin_rejected refusals (the page-origin retry loop is gone)",
    refusals.origin_rejected === 0, `origin_rejected=${refusals.origin_rejected} (+${refusals.origin_rejected - before} in a 6 s quiet window)`);

  // F. Settings: the pairing line is always present, and Reconnect needs no paste.
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extensionId}/src/options.html`);
  await options.waitForFunction(() => document.querySelector("#bridge-pairing-status")?.textContent?.length > 0);
  const statusText = await options.locator("#bridge-pairing-status").textContent();
  check("F1 Settings states that a secret is saved", statusText.includes("A bridge secret is saved on this browser."), statusText);
  const hasReconnect = (await options.locator("#reconnect-bridge").count()) === 1;
  check("F2 Settings offers Reconnect with the saved secret", hasReconnect);
  if (hasReconnect) {
    mark = registrations.length;
    await options.locator("#reconnect-bridge").click();
    await options.waitForFunction(
      () => /Connected|refused|did not|No bridge/.test(document.querySelector("#bridge-pairing-status")?.textContent || ""),
      null,
      { timeout: REGISTER_TIMEOUT_MS },
    ).catch(() => {});
    const afterReconnect = await options.locator("#bridge-pairing-status").textContent();
    const reRegistered = await registeredAfter(mark, "nav=1");
    check("F3 Reconnect succeeds and re-registers the claimed tab", /Connected/.test(afterReconnect) && Boolean(reRegistered), afterReconnect);
    const value = await options.locator("#bridgeHandshakeSecret").inputValue();
    check("F4 the secret is never shown", !afterReconnect.includes(TEST_SECRET) && value === "");
  }

  // G. The agent-storage proxy must not reach the bridge secret. Any extension
  // context can send these messages; before the allowlist they read, replaced,
  // or deleted any chrome.storage.local key.
  const proxy = (message) => options.evaluate(
    (item) => chrome.runtime.sendMessage({ target: "background", ...item }).catch((error) => ({ ok: false, error: String(error) })),
    message,
  );
  const storedSecret = () => worker.evaluate(async () => (await chrome.storage.local.get("bridgeHandshakeSecret")).bridgeHandshakeSecret);
  const readThrough = await proxy({ type: "actions-json:agent-storage-get", key: "bridgeHandshakeSecret" });
  check("G1 the proxy refuses to read the bridge secret",
    readThrough?.ok === false && !JSON.stringify(readThrough).includes(TEST_SECRET),
    readThrough?.ok === false ? readThrough.error : "secret returned through the proxy");
  const readAll = await proxy({ type: "actions-json:agent-storage-get", key: null });
  check("G2 the proxy refuses an all-keys read", readAll?.ok === false && !JSON.stringify(readAll).includes(TEST_SECRET),
    readAll?.ok === false ? readAll.error : "all of storage returned through the proxy");
  const writeThrough = await proxy({ type: "actions-json:agent-storage-set", values: { bridgeHandshakeSecret: "overwritten-by-proxy" } });
  check("G3 the proxy refuses to overwrite the bridge secret",
    writeThrough?.ok === false && (await storedSecret()) === TEST_SECRET, writeThrough?.error || "write accepted");
  const removeThrough = await proxy({ type: "actions-json:agent-storage-remove", key: "bridgeHandshakeSecret" });
  check("G4 the proxy refuses to remove the bridge secret",
    removeThrough?.ok === false && (await storedSecret()) === TEST_SECRET, removeThrough?.error || "remove accepted");
  const agentKey = await proxy({ type: "actions-json:agent-storage-get", key: "ACTIONS_JSON_REALTIME_VOICE" });
  check("G5 the proxy still serves the hosted agent's own keys", agentKey?.ok === true, JSON.stringify(agentKey).slice(0, 200));
  console.log(JSON.stringify({ refusals, registrations: registrations.length }));
} finally {
  await context.close();
  for (const socket of openSockets) socket.terminate();
  await new Promise((resolve) => wss.close(resolve));
  await new Promise((resolve) => httpServer.close(resolve));
  await new Promise((resolve) => fixture.close(resolve));
  fs.rmSync(profile, { recursive: true, force: true });
}

const failed = results.filter((result) => !result.ok);
console.log(failed.length ? `http-tab-bridge-registration smoke: ${failed.length} FAILED` : "http-tab-bridge-registration smoke: all passed");
process.exit(failed.length ? 1 : 0);
