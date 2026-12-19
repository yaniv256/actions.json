import assert from "node:assert/strict";
import test from "node:test";

import {
  BRIDGE_HANDSHAKE_SECRET_KEY,
  BRIDGE_PAIRING_UPDATED_MESSAGE,
  bridgeFailureStatus,
  bridgePairingState,
  reconnectBridgeWithSavedSecret,
  removeBridgePairingSecret,
  saveBridgePairingSecret,
} from "../src/agent/bridge-pairing-settings.mjs";

const harness = ({ reconnect = { ok: true } } = {}) => {
  const values = new Map();
  const messages = [];
  return {
    values,
    messages,
    storageArea: {
      async get(key) {
        return values.has(key) ? { [key]: values.get(key) } : {};
      },
      async set(items) {
        for (const [key, value] of Object.entries(items)) values.set(key, value);
      },
      async remove(key) {
        values.delete(key);
      },
    },
    runtime: {
      async sendMessage(message) {
        messages.push(message);
        return reconnect;
      },
    },
  };
};

test("an absent secret reports unpaired without exposing a value", async () => {
  const h = harness();
  assert.deepEqual(await bridgePairingState(h.storageArea), { paired: false });
});

test("save trims the secret, stores it, and reconnects without returning it", async () => {
  const h = harness();
  const secret = "a".repeat(64);
  const result = await saveBridgePairingSecret({
    storageArea: h.storageArea,
    runtime: h.runtime,
    value: `  ${secret}  `,
    bridgeUrl: " ws://127.0.0.1:17345/extension ",
  });

  assert.deepEqual(result, { ok: true, saved: true, connected: true });
  assert.equal(h.values.get(BRIDGE_HANDSHAKE_SECRET_KEY), secret);
  assert.deepEqual(h.messages, [{
    type: BRIDGE_PAIRING_UPDATED_MESSAGE,
    bridgeUrl: "ws://127.0.0.1:17345/extension",
  }]);
  assert.equal(JSON.stringify(result).includes(secret), false);
  assert.deepEqual(await bridgePairingState(h.storageArea), { paired: true });
});

test("short input fails before storage or reconnect", async () => {
  const h = harness();
  const result = await saveBridgePairingSecret({
    storageArea: h.storageArea,
    runtime: h.runtime,
    value: "7-chars",
  });

  assert.equal(result.ok, false);
  assert.equal(result.code, "secret_too_short");
  assert.equal(h.values.size, 0);
  assert.deepEqual(h.messages, []);
});

test("a typed passphrase shorter than a generated secret is accepted", async () => {
  // The bridge accepts any non-empty secret and is the real check; the extension
  // only guards against an accidental partial entry. An 11-character passphrase
  // (the length of the one that 0.1.271 wrongly rejected) must save and reconnect.
  const h = harness();
  const result = await saveBridgePairingSecret({
    storageArea: h.storageArea,
    runtime: h.runtime,
    value: "  quiet-fox9  ",
  });

  assert.equal(result.ok, true);
  assert.equal(h.values.get(BRIDGE_HANDSHAKE_SECRET_KEY), "quiet-fox9");
  assert.equal(h.messages.length, 1);
});

test("a refused reconnect preserves the saved secret and names the failure", async () => {
  const h = harness({
    reconnect: {
      ok: false,
      error: { code: "bridge_reconnect_failed", message: "Bridge refused the connection." },
    },
  });
  const secret = "b".repeat(64);
  const result = await saveBridgePairingSecret({
    storageArea: h.storageArea,
    runtime: h.runtime,
    value: secret,
    bridgeUrl: "ws://127.0.0.1:17345/extension",
  });

  assert.equal(result.ok, false);
  assert.equal(result.saved, true);
  assert.equal(result.code, "bridge_reconnect_failed");
  assert.equal(result.message, "A bridge secret is saved on this browser. Bridge refused the connection.");
  assert.equal(h.values.get(BRIDGE_HANDSHAKE_SECRET_KEY), secret);
  assert.equal(JSON.stringify(result).includes(secret), false);
});

test("remove clears the secret and notifies the background", async () => {
  const h = harness();
  h.values.set(BRIDGE_HANDSHAKE_SECRET_KEY, "c".repeat(64));

  assert.deepEqual(
    await removeBridgePairingSecret({
      storageArea: h.storageArea,
      runtime: h.runtime,
    }),
    { ok: true, paired: false },
  );
  assert.equal(h.values.has(BRIDGE_HANDSHAKE_SECRET_KEY), false);
  assert.deepEqual(h.messages, [{ type: BRIDGE_PAIRING_UPDATED_MESSAGE }]);
});

test("every failure status says whether a secret is saved and names the cause", () => {
  assert.equal(
    bridgeFailureStatus({ paired: true, code: "handshake_secret_mismatch" }),
    "A bridge secret is saved on this browser. The bridge refused it: it does not match bridge_handshake_secret in the bridge's config.json. Paste the current value.",
  );
  assert.match(bridgeFailureStatus({ paired: true, code: "runtime_not_registered" }), /^A bridge secret is saved.*did not register/);
  assert.match(bridgeFailureStatus({ paired: true, code: "bridge_unreachable" }), /^A bridge secret is saved.*did not answer/);
  // Without a secret, that is the cause, whatever the transport said.
  assert.match(
    bridgeFailureStatus({ paired: false, code: "bridge_unreachable", message: "x" }),
    /^No bridge secret is saved on this browser\. Paste the bridge secret/,
  );
  // An unknown code keeps the specific message instead of a generic one.
  assert.equal(
    bridgeFailureStatus({ paired: true, code: "weird", message: "Specific failure." }),
    "A bridge secret is saved on this browser. Specific failure.",
  );
});

test("reconnect with the saved secret reuses the pairing reconnect without a paste", async () => {
  const h = harness({ reconnect: { ok: true, registered_count: 2 } });
  h.values.set(BRIDGE_HANDSHAKE_SECRET_KEY, "quiet-fox9");
  const result = await reconnectBridgeWithSavedSecret({
    storageArea: h.storageArea,
    runtime: h.runtime,
    bridgeUrl: " ws://127.0.0.1:17345/extension ",
  });
  assert.equal(result.ok, true);
  assert.equal(result.registered, 2);
  assert.match(result.message, /^A bridge secret is saved on this browser\. Connected.*2 claimed tab/);
  assert.deepEqual(h.messages, [
    { type: BRIDGE_PAIRING_UPDATED_MESSAGE, bridgeUrl: "ws://127.0.0.1:17345/extension" },
  ]);
  assert.equal(h.values.get(BRIDGE_HANDSHAKE_SECRET_KEY), "quiet-fox9");
  assert.equal(JSON.stringify(result).includes("quiet-fox9"), false);
});

test("reconnect without a saved secret says so and sends nothing", async () => {
  const h = harness();
  const result = await reconnectBridgeWithSavedSecret({ storageArea: h.storageArea, runtime: h.runtime });
  assert.equal(result.ok, false);
  assert.equal(result.code, "not_paired");
  assert.match(result.message, /^No bridge secret is saved on this browser\./);
  assert.deepEqual(h.messages, []);
});

test("a refused reconnect with the saved secret names the typed cause", async () => {
  const h = harness({ reconnect: { ok: false, error: { code: "handshake_secret_mismatch", message: "m" } } });
  h.values.set(BRIDGE_HANDSHAKE_SECRET_KEY, "quiet-fox9");
  const result = await reconnectBridgeWithSavedSecret({ storageArea: h.storageArea, runtime: h.runtime });
  assert.equal(result.ok, false);
  assert.equal(result.code, "handshake_secret_mismatch");
  assert.match(result.message, /^A bridge secret is saved on this browser\. The bridge refused it/);
});
