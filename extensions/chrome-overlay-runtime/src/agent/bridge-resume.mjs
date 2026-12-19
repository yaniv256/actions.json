// How long connectBackgroundBridge waits behind another connect before starting its
// own. A replay that never settles would otherwise block every later connect.
export const BRIDGE_CONNECT_WAIT_MS = 20_000;

// The resume alarm fires every 30 s while the bridge is down. Log the first failed
// tick, then at most once per interval, so the connection log stays readable.
export const BRIDGE_RESUME_LOG_INTERVAL_MS = 10 * 60_000;

export const shouldLogBridgeResume = (lastLoggedAt, now, intervalMs = BRIDGE_RESUME_LOG_INTERVAL_MS) =>
  !Number.isFinite(lastLoggedAt) || now - lastLoggedAt >= intervalMs;

// Resolves true once the promise settles (either way), false if it is still
// pending after ms.
export const settlesWithin = (promise, ms) => {
  let timer;
  return Promise.race([
    Promise.resolve(promise).then(() => true, () => true),
    new Promise((resolve) => { timer = setTimeout(() => resolve(false), ms); }),
  ]).finally(() => clearTimeout(timer));
};
