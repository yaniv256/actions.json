import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";

// Pairing, tab authorization and the agent's key storage must answer only the extension's own pages. A content script
// runs beside page code (its sender.url is the page), so a page that reaches it must not be able to repoint the bridge
// with the saved secret, claim tabs, or read the API key.
const source = await readFile(new URL("../src/background.js", import.meta.url), "utf8");

test("only extension pages may send privileged messages", () => {
  const start = source.indexOf("const isExtensionPageSender = ");
  assert.ok(start >= 0, "isExtensionPageSender exists");
  const end = source.indexOf(";\n", start) + 1;
  const chrome = { runtime: { id: "ext123", getURL: (p) => `chrome-extension://ext123/${p}` } };
  const ctx = { chrome };
  vm.runInNewContext(`${source.slice(start, end)} this.ok = isExtensionPageSender;`, ctx);
  assert.equal(ctx.ok({ id: "ext123", url: "chrome-extension://ext123/options.html" }), true, "options page");
  assert.equal(ctx.ok({ id: "ext123", url: "chrome-extension://ext123/agent-surface.html", tab: { id: 4 } }), true, "agent surface in a tab");
  assert.equal(ctx.ok({ id: "ext123", url: "https://evil.example/page", tab: { id: 4 } }), false, "content script on a page");
  assert.equal(ctx.ok({ id: "other", url: "chrome-extension://other/x.html" }), false, "another extension");
  assert.equal(ctx.ok(undefined), false);
});

test("the guard runs before every privileged handler", () => {
  const guard = source.indexOf("privileged.includes(message?.type) && !isExtensionPageSender(sender)");
  assert.ok(guard >= 0, "guard present");
  for (const type of ["bridge-pairing-updated", "authorize-tab", "agent-storage-get"]) {
    const handler = source.indexOf(`message?.type === "actions-json:${type}"`);
    assert.ok(handler > guard, `${type} handled after the guard`);
  }
});
