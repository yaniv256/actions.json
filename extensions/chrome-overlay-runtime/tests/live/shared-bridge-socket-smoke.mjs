// Live smoke for incident 2026-11-24 ("every tab dropped; Take control did not recover, Connect did").
//
// One WebSocket carries every claimed tab. This smoke runs the REAL bridge binary and the
// unpacked extension in real Chromium, with a TCP proxy between them that can FREEZE the
// connections it already has (bytes stop, nothing closes) while still accepting new ones.
// That is what the WSL localhost relay did on 2026-11-24 for two hours.
//   A. a claimed tab that loads a new document keeps the other tab's connection (no socket drop)
//   B. frozen socket, then "Take control" (authorize + wait for registration): registers
//   C. frozen socket, no user action: every tab is back within RECOVER_MS
//   D. after the drop the bridge lists no dead tab in explicit_target_required
//   E. concurrent connects leave exactly one open socket
// SMOKE_BRIDGE_BIN (required), SMOKE_BRIDGE_ACTIONS, SMOKE_EXTENSION_DIR.
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = process.env.SMOKE_EXTENSION_DIR ? path.resolve(process.env.SMOKE_EXTENSION_DIR) : path.resolve(HERE, "../..");
const BIN = process.env.SMOKE_BRIDGE_BIN;
if (!BIN) throw new Error("SMOKE_BRIDGE_BIN is required");
const ACTIONS = process.env.SMOKE_BRIDGE_ACTIONS || path.join(EXT, "actions/overlay.actions.json");
const RECOVER_MS = Number(process.env.SMOKE_RECOVER_MS || 90_000);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const results = [];
const check = (name, ok, detail = "") => { results.push(ok); console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail ? ` — ${detail}` : ""}`); };
const waitFor = async (fn, ms, poll = 250) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = await fn().catch(() => null); if (value) return value; await sleep(poll); }
  return null;
};
const freePort = () => new Promise((resolve) => { const s = net.createServer().listen(0, "127.0.0.1", () => { const { port } = s.address(); s.close(() => resolve(port)); }); });

const SP = fs.mkdtempSync(path.join(os.tmpdir(), "shared-socket-smoke-"));
for (const d of ["home", "state", "storage/logs", "profile"]) fs.mkdirSync(path.join(SP, d), { recursive: true });
const BPORT = await freePort();
if (BPORT === 17345) throw new Error("refusing to use the live bridge port");
const log = fs.openSync(path.join(SP, "bridge.log"), "w");
const bridge = spawn(BIN, ["resident", "--bind", `127.0.0.1:${BPORT}`, "--state-dir", path.join(SP, "state"), "--executable-version", "0.0.0-smoke",
  "--configuration-id", "sha256:test", "--actions", ACTIONS, "--storage-root", path.join(SP, "storage")],
{ cwd: path.join(SP, "home"), env: { ...process.env, HOME: path.join(SP, "home") }, stdio: ["ignore", log, log] });
const B = `http://127.0.0.1:${BPORT}`;
if (!await waitFor(async () => (await fetch(`${B}/runtimes`)).ok, 15_000)) throw new Error("bridge did not start");
const SECRET = JSON.parse(fs.readFileSync(path.join(SP, "home/.actions-json/config.json"), "utf8")).bridge_handshake_secret;
const runtimes = async () => (await (await fetch(`${B}/runtimes`)).json()).runtimes || [];
const lifecycle = () => { try { return fs.readFileSync(path.join(SP, "storage/logs/bridge-lifecycle.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l)); } catch { return []; } };

// freezing proxy: freeze() stalls current connections only
const pairs = new Set();
const proxy = net.createServer((client) => {
  const up = net.connect(BPORT, "127.0.0.1");
  const pair = { client, up, frozen: false, ws: false };
  pairs.add(pair);
  client.once("data", (d) => { pair.ws = /upgrade: websocket/i.test(String(d)); });
  client.on("data", (d) => { if (!pair.frozen) up.write(d); });
  up.on("data", (d) => { if (!pair.frozen) client.write(d); });
  const end = () => { if (pair.frozen) return; pairs.delete(pair); client.destroy(); up.destroy(); };
  for (const s of [client, up]) { s.on("close", end); s.on("error", () => {}); }
}).listen(0, "127.0.0.1");
await sleep(100);
const WS = `ws://127.0.0.1:${proxy.address().port}/extension`;
const freeze = () => { for (const p of pairs) if (p.ws) p.frozen = true; };
const openWs = () => [...pairs].filter((p) => p.ws && !p.frozen).length;

const fixture = http.createServer((q, r) => { r.setHeader("content-type", "text/html"); r.end(`<!doctype html><title>${q.url}</title><h1>${q.url}</h1>`); }).listen(0, "127.0.0.1");
await sleep(50);
const url = (p) => `http://127.0.0.1:${fixture.address().port}/${p}`;

let context;
try {
  context = await chromium.launchPersistentContext(path.join(SP, "profile"), { headless: true, channel: "chromium",
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, "--no-first-run"] });
  const sw = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker", { timeout: 15_000 });
  const extId = new URL(sw.url()).host;
  if (process.env.SMOKE_DEBUG) sw.on?.("console", (m) => console.log("sw:", m.text().slice(0, 300)));
  // An unpacked tree without its generated bundles registers a worker that runs nothing.
  const alive = await Promise.race([sw.evaluate(() => typeof self.__claimTest).catch(() => null), sleep(10_000)]);
  if (alive !== "object") throw new Error(`harness: the service worker is inert (${alive}); build the extension first`);
  const stored = (key) => sw.evaluate(async (k) => (await chrome.storage.local.get(k))[k], key);
  if (!await waitFor(() => stored("bridgeUrl"), 15_000, 100)) throw new Error("harness: onInstalled never seeded bridgeUrl"); // onInstalled seeds the default URL; pair only after it
  await sleep(2000); // onInstalled also opens the Settings page; let that navigation finish
  const options = await context.newPage();
  await options.goto(`chrome-extension://${extId}/src/options.html`);
  await options.evaluate(([u, s]) => chrome.storage.local.set({ bridgeUrl: u, bridgeHandshakeSecret: s }), [WS, SECRET]);
  await sleep(500);
  if (await stored("bridgeUrl") !== WS) throw new Error("bridgeUrl is not the test bridge; aborting");
  const connect = async () => {
    const result = await options.evaluate((u) => Promise.race([
      chrome.runtime.sendMessage({ type: "actions-json:bridge-pairing-updated", bridgeUrl: u }),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: { message: "no answer in 20 s" } }), 20_000)),
    ]), WS);
    if (!result?.ok) {
      console.log(`note: connect: ${result?.error?.message}; proxy ws=${openWs()} conns=${pairs.size}`);
      if (process.env.SMOKE_DEBUG) {
        console.log(JSON.stringify(await options.evaluate(async () => (await chrome.tabs.query({})).map((t) => [t.id, t.url, t.status, t.active, t.discarded]))));
        console.log(lifecycle().map((e) => `${e.event} ${e.reason || ""} ${e.tab_url || ""}`).join("\n"));
        console.log(fs.readFileSync(path.join(SP, "bridge.log"), "utf8").replace(/secret=[^ &"]*/g, "secret=<r>").slice(-1500));
        console.log("sw eval", JSON.stringify(await Promise.race([sw.evaluate(async () => ({ auth: typeof self.__claimTest, sock: typeof bridgeSocket })).catch((e) => String(e).slice(0, 300)), sleep(5000).then(() => "sw.evaluate hung")])));
        const diag = await options.evaluate(async () => Object.keys(await chrome.storage.local.get(null)));
        console.log("storage keys", diag.join(" "));
      }
    }
    return result;
  };

  const pages = {};
  for (const name of ["one", "two"]) { pages[name] = await context.newPage(); await pages[name].goto(url(name)); }
  const tabId = (u) => options.evaluate(async (x) => (await chrome.tabs.query({})).find((t) => t.url === x)?.id, u);
  const authorize = async (u) => {
    const result = await options.evaluate(([id, bridgeUrl]) => Promise.race([
      chrome.runtime.sendMessage({ type: "actions-json:authorize-tab", tabId: id, bridgeUrl }),
      new Promise((resolve) => setTimeout(() => resolve({ ok: false, error: "authorize-tab did not answer in 15 s" }), 15_000)),
    ]), [await tabId(u), WS]);
    if (!result?.ok) console.log(`note: authorize ${new URL(u).pathname}: ${result?.error}`);
  };
  await authorize(url("one")); await authorize(url("two"));
  await connect(); // what Settings > Connect does; 0.1.273 http tabs need it
  const both = () => waitFor(async () => { const l = await runtimes(); return l.some((r) => r.url?.includes("/one")) && l.some((r) => r.url?.includes("/two")) ? l : null; }, 15_000);
  check("setup: both tabs registered", Boolean(await both()));

  // A ------------------------------------------------------------------------
  const drops = () => lifecycle().filter((e) => e.reason === "receive_loop_ended").length;
  const before = drops();
  for (let i = 1; i <= 3; i++) { await pages.one.goto(url(`one?doc=${i}`)); await sleep(2500); }
  check("A: 3 new documents in one tab cause 0 shared-socket drops", drops() - before === 0, `drops=${drops() - before}`);
  if (!await both()) { await connect(); await both(); }

  // E ------------------------------------------------------------------------
  await options.evaluate(([u, id]) => Promise.all([0, 1, 2].map(() => chrome.runtime.sendMessage({ type: "actions-json:bridge-pairing-updated", bridgeUrl: u }))), [WS]);
  await sleep(7000);
  check("E: three concurrent connects leave one open socket", openWs() === 1, `open=${openWs()}`);
  await connect(); await both();

  // B ------------------------------------------------------------------------
  freeze();
  const gone = await waitFor(async () => (await runtimes()).length === 0, 60_000);
  check("freeze precondition: bridge lists 0 runtimes", Boolean(gone));
  const tabIds = { two: await tabId(url("two")) };
  const takeControl = () => options.evaluate(async ([id, bridgeUrl]) => {
    const mod = await import(chrome.runtime.getURL("src/agent/bridge-runtime-verification.mjs"));
    const response = await chrome.runtime.sendMessage({ type: "actions-json:authorize-tab", tabId: id, bridgeUrl });
    if (!response?.ok) return { ok: false, message: response?.error };
    const reconnect = () => chrome.runtime.sendMessage({ type: "actions-json:bridge-pairing-updated", bridgeUrl });
    try { // popup.js: waitForBridgeRuntime (shipped), registerRuntimeOrReconnect (fixed)
      await (mod.registerRuntimeOrReconnect || mod.waitForBridgeRuntime)({ bridgeUrl, runtimeId: response.runtimeId, reconnect });
      return { ok: true };
    } catch (error) { return { ok: false, message: error.message }; }
  }, [tabIds.two, WS]);
  const tc = await takeControl();
  check("B: Take control registers the tab over a frozen socket", tc.ok, String(tc.message || "").replace(/runtime-\w+/, "runtime-X"));
  // control: Connect always recovered, with the same saved secret
  await connect();
  check("control: Connect recovers with the saved secret", Boolean(await both()));

  // C ------------------------------------------------------------------------
  freeze();
  const t0 = Date.now();
  await waitFor(async () => (await runtimes()).length === 0, 60_000);
  const swept = Date.now() - t0;
  const back = await waitFor(async () => { const l = await runtimes(); return l.length >= 2 ? l : null; }, RECOVER_MS);
  check("C: frozen socket heals with no user action", Boolean(back), back ? `${Math.round((Date.now() - t0) / 1000)}s after freeze (bridge dropped tabs at ${Math.round(swept / 1000)}s)` : `not within ${RECOVER_MS / 1000}s`);

  // D ------------------------------------------------------------------------
  const { DatabaseSync } = await import("node:sqlite").catch(() => ({}));
  const deadLive = DatabaseSync ? (() => {
    const db = new DatabaseSync(path.join(SP, "state/state.sqlite3"), { readOnly: true });
    return db.prepare("SELECT runtime_id FROM resident_targets WHERE live=1").all().map((r) => r.runtime_id);
  })() : null;
  const liveIds = new Set((await runtimes()).map((r) => r.runtime_id));
  const ghosts = deadLive?.filter((id) => !liveIds.has(id));
  check("D: the resident records no dead tab as live", ghosts && ghosts.length === 0, ghosts ? `ghosts=${ghosts.length}` : "node:sqlite unavailable");
} finally {
  await context?.close().catch(() => {});
  bridge.kill("SIGKILL");
  proxy.close(); fixture.close();
  if (process.env.SMOKE_KEEP) console.log(SP); else fs.rmSync(SP, { recursive: true, force: true });
}
console.log(`${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
