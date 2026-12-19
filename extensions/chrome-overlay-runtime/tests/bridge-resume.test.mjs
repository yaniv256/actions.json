import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  BRIDGE_CONNECT_WAIT_MS,
  BRIDGE_RESUME_LOG_INTERVAL_MS,
  settlesWithin,
  shouldLogBridgeResume,
} from "../src/agent/bridge-resume.mjs";

const background = readFileSync(new URL("../src/background.js", import.meta.url), "utf8");

test("resume logging: first failed tick logs, later ticks stay quiet until the interval passes", () => {
  const start = 1_000_000;
  assert.equal(shouldLogBridgeResume(null, start), true);
  assert.equal(shouldLogBridgeResume(start, start + 30_000), false);
  assert.equal(shouldLogBridgeResume(start, start + BRIDGE_RESUME_LOG_INTERVAL_MS - 1), false);
  assert.equal(shouldLogBridgeResume(start, start + BRIDGE_RESUME_LOG_INTERVAL_MS), true);
  assert.ok(BRIDGE_RESUME_LOG_INTERVAL_MS >= 5 * 60_000);
});

test("the resume alarm gates its diagnostic event on shouldLogBridgeResume", () => {
  const body = background.slice(background.indexOf("const resumeBridgeIfIdle"));
  const gate = body.indexOf("shouldLogBridgeResume(");
  const log = body.indexOf("background.bridge.resume");
  assert.ok(gate > 0 && gate < log, "background.bridge.resume must be logged only behind the rate limit");
});

test("settlesWithin reports settled promises, rejected ones included", async () => {
  assert.equal(await settlesWithin(Promise.resolve(1), 50), true);
  assert.equal(await settlesWithin(Promise.reject(new Error("x")), 50), true);
});

test("settlesWithin stops waiting on a promise that never settles", async () => {
  const started = Date.now();
  assert.equal(await settlesWithin(new Promise(() => {}), 30), false);
  assert.ok(Date.now() - started < 1_000);
});

test("connectBackgroundBridge bounds its wait on an in-flight connect", () => {
  const body = background.slice(
    background.indexOf("const connectBackgroundBridge"),
    background.indexOf("const openBackgroundBridge"),
  );
  assert.match(body, /settlesWithin\(\s*\w+,\s*BRIDGE_CONNECT_WAIT_MS\s*\)/);
  assert.doesNotMatch(body, /await bridgeConnectInFlight\.catch/);
  assert.ok(BRIDGE_CONNECT_WAIT_MS > 0 && BRIDGE_CONNECT_WAIT_MS <= 30_000);
});
