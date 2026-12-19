import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  AGENT_STORAGE_PROXY_KEYS,
  proxyAgentStorage,
} from "../src/agent/agent-storage-proxy.mjs";

// The background proxies the offscreen hosted agent's storage. It used to
// forward any key, including bridgeHandshakeSecret (incident 2026-11-23).

const fakeArea = (initial = {}) => {
  const data = { ...initial };
  return {
    data,
    async get(key) {
      if (key == null) return { ...data };
      const keys = typeof key === "string" ? [key] : Array.isArray(key) ? key : Object.keys(key);
      return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]]));
    },
    async set(values) { Object.assign(data, values); },
    async remove(key) { for (const k of [].concat(key)) delete data[k]; },
  };
};

const SECRET = { bridgeHandshakeSecret: "s3cret", bridgeUrl: "ws://127.0.0.1:17345/extension" };

test("a write of bridgeHandshakeSecret through the proxy is refused and storage is unchanged", async () => {
  const area = fakeArea(SECRET);
  await assert.rejects(
    proxyAgentStorage({ type: "actions-json:agent-storage-set", values: { bridgeHandshakeSecret: "x" } }, area),
    { code: "agent_storage_key_refused" },
  );
  // A mixed write is refused whole: no partial application.
  await assert.rejects(
    proxyAgentStorage({
      type: "actions-json:agent-storage-set",
      values: { ACTIONS_JSON_REALTIME_VOICE: "alloy", bridgeHandshakeSecret: "x" },
    }, area),
    { code: "agent_storage_key_refused" },
  );
  assert.deepEqual(area.data, SECRET);
});

test("a remove of bridgeHandshakeSecret through the proxy is refused", async () => {
  const area = fakeArea(SECRET);
  for (const key of ["bridgeHandshakeSecret", ["ACTIONS_JSON_AGENT_MEMORY_V1", "bridgeHandshakeSecret"], null]) {
    await assert.rejects(
      proxyAgentStorage({ type: "actions-json:agent-storage-remove", key }, area),
      { code: "agent_storage_key_refused" },
    );
  }
  assert.deepEqual(area.data, SECRET);
});

test("reads of the secret, of all keys, or of non-agent keys are refused", async () => {
  const area = fakeArea(SECRET);
  for (const key of ["bridgeHandshakeSecret", null, undefined, ["bridgeUrl"], { bridgeHandshakeSecret: "" }]) {
    await assert.rejects(
      proxyAgentStorage({ type: "actions-json:agent-storage-get", key }, area),
      (error) => error.code === "agent_storage_key_refused" && !error.message.includes("s3cret"),
    );
  }
});

test("the hosted agent's own keys still round-trip", async () => {
  const area = fakeArea(SECRET);
  for (const key of AGENT_STORAGE_PROXY_KEYS) {
    await proxyAgentStorage({ type: "actions-json:agent-storage-set", values: { [key]: `v-${key}` } }, area);
    const read = await proxyAgentStorage({ type: "actions-json:agent-storage-get", key }, area);
    assert.deepEqual(read, { ok: true, value: { [key]: `v-${key}` } });
    await proxyAgentStorage({ type: "actions-json:agent-storage-remove", key }, area);
  }
  assert.deepEqual(area.data, SECRET);
});

test("the allowlist covers every key the offscreen session manager touches", async () => {
  // HostedRealtimeSessionManager reads storage only through these stores.
  const sources = await Promise.all(
    ["credential-store.mjs", "session-memory-store.mjs", "voice-settings-store.mjs"].map((name) =>
      readFile(new URL(`../src/agent/${name}`, import.meta.url), "utf8")),
  );
  const declared = sources.flatMap((source) =>
    [...source.matchAll(/export const \w+_STORAGE_KEY = "([^"]+)"/g)].map((match) => match[1]));
  assert.deepEqual([...declared].sort(), [...AGENT_STORAGE_PROXY_KEYS].sort());
});

test("background.js routes the proxy messages through the allowlisted proxy", async () => {
  const background = await readFile(new URL("../src/background.js", import.meta.url), "utf8");
  assert.match(background, /from "\.\/agent\/agent-storage-proxy\.mjs"/);
  assert.match(background, /proxyAgentStorage\(message, chrome\.storage\.local\)/);
  assert.doesNotMatch(background, /chrome\.storage\.local\.set\(message\.values/);
});
