const BRIDGE_EVENT_PREFIX = "background.bridge.";

const safeText = (value) => typeof value === "string" ? value : "";

export const bridgeConnectionEntries = (
  events,
  { extensionId = "", extensionVersion = "", limit = 8 } = {},
) => {
  const boundedLimit = Math.max(1, Math.min(Number(limit) || 8, 20));
  return (Array.isArray(events) ? events : [])
    .filter((event) => safeText(event?.name).startsWith(BRIDGE_EVENT_PREFIX))
    .slice(-boundedLimit)
    .reverse()
    .map((event) => {
      const name = safeText(event?.name);
      const error = safeText(event?.output?.error_message);
      const attempt = name === "background.bridge.pairing" || name.endsWith(".start");
      return {
        timestamp: safeText(event.timestamp),
        status: attempt ? "attempt" : event.ok === true ? "connected" : "failed",
        stage: name.slice(BRIDGE_EVENT_PREFIX.length).replaceAll(".", " · "),
        summary: safeText(event.summary) || (error ? "Connection failed." : "Connection event."),
        detail: error,
        bridgeUrl: safeText(event?.input?.bridge_url),
        extensionId: safeText(extensionId),
        extensionVersion: safeText(extensionVersion),
      };
    });
};
