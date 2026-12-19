// The offscreen hosted-agent document has no chrome.storage of its own, so the
// background proxies its storage calls. The proxy used to forward ANY key,
// which meant any extension context that could send a runtime message could
// read, overwrite, or delete the bridge handshake secret. It now forwards only
// the keys the hosted agent actually owns.
import { AGENT_KEY_STORAGE_KEY } from "./credential-store.mjs";
import { AGENT_MEMORY_STORAGE_KEY } from "./session-memory-store.mjs";
import {
  REALTIME_TURN_DETECTION_STORAGE_KEY,
  REALTIME_VOICE_STORAGE_KEY,
} from "./voice-settings-store.mjs";

export const AGENT_STORAGE_PROXY_KEYS = Object.freeze([
  AGENT_KEY_STORAGE_KEY,
  AGENT_MEMORY_STORAGE_KEY,
  REALTIME_VOICE_STORAGE_KEY,
  REALTIME_TURN_DETECTION_STORAGE_KEY,
]);

const ALLOWED = new Set(AGENT_STORAGE_PROXY_KEYS);

export const AGENT_STORAGE_GET = "actions-json:agent-storage-get";
export const AGENT_STORAGE_SET = "actions-json:agent-storage-set";
export const AGENT_STORAGE_REMOVE = "actions-json:agent-storage-remove";

const refuse = (keys) => {
  const error = new Error(
    `agent storage proxy refused key(s) outside the hosted-agent allowlist: ${keys.join(", ")}`,
  );
  error.code = "agent_storage_key_refused";
  return error;
};

// chrome.storage key arguments: a string, an array of strings, or (for get) an
// object of defaults. null/undefined means EVERY key, so it is refused.
const requestedKeys = (key) => {
  if (typeof key === "string") return [key];
  if (Array.isArray(key)) return key.map(String);
  if (key && typeof key === "object") return Object.keys(key);
  return null;
};

const assertAllowed = (keys) => {
  if (!keys || keys.length === 0) throw refuse(["<all keys>"]);
  const refused = keys.filter((key) => !ALLOWED.has(key));
  if (refused.length) throw refuse(refused);
};

export const proxyAgentStorage = async (message, storageArea) => {
  if (message?.type === AGENT_STORAGE_GET) {
    assertAllowed(requestedKeys(message.key));
    return { ok: true, value: await storageArea.get(message.key) };
  }
  if (message?.type === AGENT_STORAGE_SET) {
    const values = message.values && typeof message.values === "object" ? message.values : {};
    assertAllowed(Object.keys(values));
    await storageArea.set(values);
    return { ok: true };
  }
  if (message?.type === AGENT_STORAGE_REMOVE) {
    assertAllowed(requestedKeys(message.key));
    await storageArea.remove(message.key);
    return { ok: true };
  }
  throw new Error(`Unsupported agent storage message: ${message?.type}`);
};
