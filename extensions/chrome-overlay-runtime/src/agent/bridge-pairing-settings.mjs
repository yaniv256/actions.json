export const BRIDGE_HANDSHAKE_SECRET_KEY = "bridgeHandshakeSecret";
export const BRIDGE_PAIRING_UPDATED_MESSAGE = "actions-json:bridge-pairing-updated";

const normalizedSecret = (value) => String(value ?? "").trim();

// The bridge compares the full value and is the real check. This minimum only
// catches an accidental partial entry, so a typed passphrase is enough.
export const MIN_BRIDGE_SECRET_LENGTH = 8;

export const bridgePairingState = async (storageArea) => {
  const stored = await storageArea.get(BRIDGE_HANDSHAKE_SECRET_KEY);
  return {
    paired: normalizedSecret(stored?.[BRIDGE_HANDSHAKE_SECRET_KEY]).length > 0,
  };
};

export const saveBridgePairingSecret = async ({ storageArea, runtime, value, bridgeUrl = "" }) => {
  const secret = normalizedSecret(value);
  if (secret.length < MIN_BRIDGE_SECRET_LENGTH) {
    return {
      ok: false,
      code: "secret_too_short",
      message: `Enter the bridge passphrase or secret (at least ${MIN_BRIDGE_SECRET_LENGTH} characters).`,
    };
  }

  await storageArea.set({ [BRIDGE_HANDSHAKE_SECRET_KEY]: secret });
  const reconnect = await runtime.sendMessage({
    type: BRIDGE_PAIRING_UPDATED_MESSAGE,
    bridgeUrl: typeof bridgeUrl === "string" ? bridgeUrl.trim() : "",
  });
  if (!reconnect?.ok) {
    return {
      ok: false,
      saved: true,
      code: reconnect?.error?.code || "bridge_reconnect_failed",
      message: bridgeFailureStatus({
        paired: true,
        code: reconnect?.error?.code,
        message: reconnect?.error?.message ||
          "The secret was saved, but the bridge refused the connection. Check that it came from this MCP installation.",
      }),
    };
  }
  return { ok: true, saved: true, connected: true };
};

export const removeBridgePairingSecret = async ({ storageArea, runtime }) => {
  await storageArea.remove(BRIDGE_HANDSHAKE_SECRET_KEY);
  await runtime.sendMessage({ type: BRIDGE_PAIRING_UPDATED_MESSAGE }).catch(() => null);
  return { ok: true, paired: false };
};

// One sentence that says whether a secret is saved, so no failure state hides it
// (2026-11-23: the popup showed only "couldn't connect", and the user re-pasted a
// secret that was never lost).
export const pairingLine = (paired) =>
  paired ? "A bridge secret is saved on this browser." : "No bridge secret is saved on this browser.";

const CAUSES = {
  not_paired: "Paste the bridge secret and press Connect coding agent.",
  handshake_secret_missing: "The bridge received no secret. Paste the bridge secret and press Connect coding agent.",
  handshake_secret_mismatch:
    "The bridge refused it: it does not match bridge_handshake_secret in the bridge's config.json. Paste the current value.",
  origin_rejected: "The bridge refused this extension's ID. Rebuild or reconfigure the bridge for this extension ID.",
  bridge_unreachable: "The bridge did not answer. Check that it is running and that the bridge URL is correct.",
  websocket_failed: "The bridge accepted the secret, but its WebSocket did not open. Check that the bridge is running.",
  runtime_not_registered:
    "The bridge connection opened, but this tab did not register. Press Reconnect; if it keeps failing, open the connection log.",
  bridge_not_configured: "Enter the bridge URL first.",
};

// Maps a failure to "<pairing line> <cause>". The secret value never appears.
export const bridgeFailureStatus = ({ paired, code, message = "" }) => {
  // Without a saved secret nothing else can succeed, so that is the cause to name.
  const cause = !paired && code !== "bridge_not_configured"
    ? CAUSES.not_paired
    : CAUSES[code] || message || "The bridge connection failed. Open the connection log for details.";
  return `${pairingLine(paired)} ${cause}`;
};

// Reconnects with the secret ALREADY saved: the same reconnect a fresh paste
// triggers, without asking the user for a value they still have.
export const reconnectBridgeWithSavedSecret = async ({ storageArea, runtime, bridgeUrl = "" }) => {
  const { paired } = await bridgePairingState(storageArea);
  if (!paired) {
    return { ok: false, paired, code: "not_paired", message: bridgeFailureStatus({ paired, code: "not_paired" }) };
  }
  const reconnect = await runtime.sendMessage({
    type: BRIDGE_PAIRING_UPDATED_MESSAGE,
    bridgeUrl: typeof bridgeUrl === "string" ? bridgeUrl.trim() : "",
  }).catch((error) => ({ ok: false, error: { code: "bridge_reconnect_failed", message: error?.message || String(error) } }));
  if (!reconnect?.ok) {
    const code = reconnect?.error?.code || "bridge_reconnect_failed";
    return { ok: false, paired, code, message: bridgeFailureStatus({ paired, code, message: reconnect?.error?.message }) };
  }
  return {
    ok: true,
    paired,
    connected: true,
    registered: Number(reconnect.registered_count) || 0,
    message: `${pairingLine(paired)} Connected to the bridge${
      reconnect.registered_count ? `; ${reconnect.registered_count} claimed tab(s) re-registered.` : "."
    }`,
  };
};
