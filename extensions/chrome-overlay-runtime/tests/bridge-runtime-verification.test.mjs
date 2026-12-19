import assert from "node:assert/strict";
import test from "node:test";

import {
  bridgeHttpOrigin,
  registerRuntimeOrReconnect,
  waitForBridgeRuntime,
} from "../src/agent/bridge-runtime-verification.mjs";

test("bridge HTTP origin removes the websocket path and query", () => {
  assert.equal(
    bridgeHttpOrigin("ws://127.0.0.1:17345/extension?secret=hidden"),
    "http://127.0.0.1:17345",
  );
  assert.equal(
    bridgeHttpOrigin("wss://bridge.example/extension"),
    "https://bridge.example",
  );
});

test("runtime verification waits until the exact runtime is registered", async () => {
  const payloads = [
    { runtimes: [] },
    { runtimes: [{ runtime_id: "runtime-other" }] },
    { runtimes: [{ runtime_id: "runtime-target" }] },
  ];
  let calls = 0;
  const result = await waitForBridgeRuntime({
    bridgeUrl: "ws://127.0.0.1:17345/extension",
    runtimeId: "runtime-target",
    fetchImpl: async () => ({
      ok: true,
      json: async () => payloads[Math.min(calls++, payloads.length - 1)],
    }),
    timeoutMs: 100,
    pollMs: 0,
    sleep: async () => {},
  });

  assert.deepEqual(result, { ok: true, runtimeId: "runtime-target" });
  assert.equal(calls, 3);
});

test("runtime verification fails instead of reporting an optimistic connection", async () => {
  let clock = 0;
  await assert.rejects(
    waitForBridgeRuntime({
      bridgeUrl: "ws://127.0.0.1:17345/extension",
      runtimeId: "runtime-missing",
      fetchImpl: async () => ({ ok: true, json: async () => ({ runtimes: [] }) }),
      timeoutMs: 20,
      pollMs: 10,
      now: () => clock,
      sleep: async (ms) => { clock += ms; },
    }),
    /did not register/,
  );
});

const clockedOptions = (payload) => {
  let clock = 0;
  return {
    bridgeUrl: "ws://127.0.0.1:17345/extension",
    runtimeId: "runtime-target",
    fetchImpl: async () => ({ ok: true, json: async () => payload() }),
    timeoutMs: 20,
    pollMs: 10,
    now: () => clock,
    sleep: async (ms) => { clock += ms; },
  };
};

test("take control rebuilds the connection once when the tab does not register", async () => {
  let reconnects = 0;
  const result = await registerRuntimeOrReconnect({
    ...clockedOptions(() => ({ runtimes: reconnects ? [{ runtime_id: "runtime-target" }] : [] })),
    reconnect: async () => { reconnects += 1; return { ok: true }; },
  });
  assert.deepEqual(result, { ok: true, runtimeId: "runtime-target", reconnected: true });
  assert.equal(reconnects, 1);
});

test("take control does not reconnect a tab that registers", async () => {
  const result = await registerRuntimeOrReconnect({
    ...clockedOptions(() => ({ runtimes: [{ runtime_id: "runtime-target" }] })),
    reconnect: async () => { throw new Error("must not reconnect"); },
  });
  assert.equal(result.reconnected, undefined);
});

test("take control reports the reconnect's own cause, and still fails if the tab stays absent", async () => {
  await assert.rejects(
    registerRuntimeOrReconnect({
      ...clockedOptions(() => ({ runtimes: [] })),
      reconnect: async () => ({ ok: false, error: { code: "handshake_secret_mismatch", message: "wrong secret" } }),
    }),
    (error) => error.code === "handshake_secret_mismatch" && /wrong secret/.test(error.message),
  );
  let reconnects = 0;
  await assert.rejects(
    registerRuntimeOrReconnect({
      ...clockedOptions(() => ({ runtimes: [] })),
      reconnect: async () => { reconnects += 1; return { ok: true }; },
    }),
    /did not register/,
  );
  assert.equal(reconnects, 1);
});

test("take-control badge reports success and failure on the tab", async () => {
  const { takeControlBadge } = await import("../src/agent/bridge-runtime-verification.mjs");
  const ok = takeControlBadge({ ok: true });
  assert.equal(ok.text, "ON");
  const failed = takeControlBadge({ ok: false, error: "runtime_not_registered" });
  assert.equal(failed.text, "!");
  assert.match(failed.title, /runtime_not_registered/);
});

test("Take control in settings and the keyboard command verify registration before reporting success", async () => {
  const { readFileSync } = await import("node:fs");
  const options = readFileSync(new URL("../src/options.js", import.meta.url), "utf8");
  const handler = options.slice(options.indexOf("actions-json:authorize-tab"));
  const verify = handler.indexOf("registerRuntimeOrReconnect(");
  assert.ok(verify > 0 && verify < handler.indexOf("Connected"), "options must verify before saying Connected");
  const background = readFileSync(new URL("../src/background.js", import.meta.url), "utf8");
  const command = background.slice(background.indexOf("take-control-of-tab\") return"));
  const commandBody = command.slice(0, command.indexOf("const isExtensionPageSender"));
  assert.match(commandBody, /waitForBridgeRuntime\(/);
  assert.match(commandBody, /takeControlBadge\(/);
});
