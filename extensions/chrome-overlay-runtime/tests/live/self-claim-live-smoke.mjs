// Live smoke for the "agent can take control without the popup" change (2026-12-11).
// Loads the unpacked extension into Playwright Chromium, runs a fake bridge that only records WebSocket upgrade
// attempts, and proves, with no popup and no human:
//   1. a PAIRED extension with NO claimed tab dials the bridge on its own (pairing is the consent);
//   2. the options page lists open website tabs, and its "Take control" button starts a claim;
//   3. that claim attempt is written to the connection log (start entry visible on the options page).
// Known-answer: on the previous background.js (no-dial-without-claims) check 1 fails.
// Run: xvfb-run -a node extensions/chrome-overlay-runtime/tests/live/self-claim-live-smoke.mjs
import { chromium } from '@playwright/test';
import http from 'node:http';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(HERE, '../..');
const fail = (msg) => { console.error(`SELF-CLAIM SMOKE FAIL: ${msg}`); process.exitCode = 1; };

const upgrades = [];
// The extension first checks /extension/auth-check over HTTP, then opens the WebSocket. Any request counts as a dial.
const bridge = http.createServer((req, res) => {
  upgrades.push({ url: req.url, origin: req.headers.origin, t: Date.now(), kind: 'http' });
  res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true }));
});
bridge.on('upgrade', (req, socket) => { upgrades.push({ url: req.url, origin: req.headers.origin, t: Date.now(), kind: 'ws' }); socket.destroy(); });
await new Promise((r) => bridge.listen(0, '127.0.0.1', r));
const bridgeUrl = `ws://127.0.0.1:${bridge.address().port}/extension`;

const site = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/html' }); res.end('<title>Smoke site</title><p>hello</p>'); });
await new Promise((r) => site.listen(0, '127.0.0.1', r));
const siteUrl = `http://127.0.0.1:${site.address().port}/`;

const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'aj-selfclaim-'));
const ctx = await chromium.launchPersistentContext(profile, {
  headless: false,
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run'],
});
try {
  let worker = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker', { timeout: 15000 });
  const extId = new URL(worker.url()).host;
  if (process.env.SMOKE_DEBUG) worker.on('console', (m) => console.log('[sw]', m.type(), m.text().slice(0, 200)));
  // Pair: bridge URL + secret in storage, no tab claimed.
  // onInstalled writes the default bridge URL; wait for it, then overwrite and read back (else the write races it
  // and the extension dials the default port, which on a developer machine is a real bridge).
  const setOk = await worker.evaluate(async (u) => {
    for (let i = 0; i < 40 && !(await chrome.storage.local.get('bridgeUrl')).bridgeUrl; i++) await new Promise((r) => setTimeout(r, 100));
    await chrome.storage.local.set({ bridgeUrl: u, bridgeHandshakeSecret: 'smoke-secret-not-real' });
    return (await chrome.storage.local.get('bridgeUrl')).bridgeUrl === u;
  }, bridgeUrl);
  if (!setOk) throw new Error('could not set the smoke bridge URL');
  const page = await ctx.newPage();
  await page.goto(siteUrl);
  // Wake the resume path the way Chrome does after a restart: fire the resume alarm.
  await worker.evaluate(async () => {
    const alarms = await chrome.alarms.getAll();
    const a = alarms.find((x) => /resume/.test(x.name));
    if (a) await chrome.alarms.clear(a.name);
    await chrome.alarms.create(a?.name || 'actions-json-bridge-resume', { when: Date.now() + 100 });
  });
  const deadline = Date.now() + 20000;
  while (!upgrades.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  if (!upgrades.length) {
    const diag = await worker.evaluate(async () => {
      const s = await chrome.storage.local.get(null);
      const ev = (s.agentMemoryEvents || s.actionsJsonAgentMemory || null);
      return { keys: Object.keys(s).slice(0, 40), bridgeUrl: s.bridgeUrl, hasSecret: Boolean(s.bridgeHandshakeSecret), alarms: (await chrome.alarms.getAll()).map((a) => a.name) };
    }).catch((e) => ({ err: e.message }));
    console.log('diag', JSON.stringify(diag));
    fail('paired extension with no claimed tab never dialed the bridge');
  }
  else console.log(`1 ok: unclaimed paired extension dialed: ${upgrades.map((u) => u.kind + ' ' + u.url.replace(/secret=[^&]+/, 'secret=…')).join(', ')}`);

  // Options page: list + claim button + log.
  const opts = await ctx.newPage();
  await opts.goto(`chrome-extension://${extId}/src/options.html`);
  const row = opts.locator('#claimable-tabs li', { hasText: 'Smoke site' });
  await row.waitFor({ timeout: 10000 }).catch(() => {});
  if (!(await row.count())) fail('options page did not list the open website tab');
  else {
    console.log('2 ok: options page lists the website tab');
    await row.locator('button').click();
    const logDeadline = Date.now() + 15000;
    let text = '';
    while (Date.now() < logDeadline) {
      await opts.locator('#refresh-bridge-log').click().catch(() => {});
      text = await opts.locator('#bridge-connection-log').innerText().catch(() => '');
      if (/claim/.test(text)) break;
      await new Promise((r) => setTimeout(r, 500));
    }
    if (!/claim/.test(text)) fail(`claim attempt not in the connection log (log: ${text.slice(0, 200)})`);
    else console.log(`3 ok: claim attempt logged: ${text.split('\n').filter((l) => /claim|Taking control|Took control/.test(l)).slice(0, 3).join(' | ')}`);
  }
} finally {
  await ctx.close().catch(() => {});
  bridge.close(); site.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
if (!process.exitCode) console.log('SELF-CLAIM SMOKE PASS');
