import { test } from "node:test";
import assert from "node:assert/strict";
import { readConfig, NOT_CONFIGURED, DEFAULT_TIMEOUT_MS } from "../src/config.js";
import { readFileSync } from "node:fs";
import { snippet } from "../src/snippets.js";
import { VERSION } from "../src/version.js";

test("no endpoint means not configured, never a default", () => {
  const c = readConfig({});
  assert.equal(c.ok, false);
  assert.equal(c.error, NOT_CONFIGURED);
});

test("requires https except for localhost", () => {
  assert.equal(readConfig({ BESONIC_MCP_URL: "http://example.com/mcp" }).ok, false);
  assert.equal(readConfig({ BESONIC_MCP_URL: "http://localhost:3000/mcp" }).ok, true);
  assert.equal(readConfig({ BESONIC_MCP_URL: "https://example.com/mcp" }).ok, true);
  assert.equal(readConfig({ BESONIC_MCP_URL: "not a url" }).ok, false);
});

test("reads BESONIC_MCP_TIMEOUT_MS and rejects bad values", () => {
  const url = "https://example.com/mcp";
  assert.equal(readConfig({ BESONIC_MCP_URL: url }).timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(DEFAULT_TIMEOUT_MS, 60000);
  assert.equal(readConfig({ BESONIC_MCP_URL: url, BESONIC_MCP_TIMEOUT_MS: " 1500 " }).timeoutMs, 1500);
  for (const bad of ["0", "-5", "soon", "1.5"]) {
    const c = readConfig({ BESONIC_MCP_URL: url, BESONIC_MCP_TIMEOUT_MS: bad });
    assert.equal(c.ok, false, bad);
    assert.match(c.error, /BESONIC_MCP_TIMEOUT_MS must be a positive whole number/);
  }
});

test("snippets carry the user's URL and parse", () => {
  const j = JSON.parse(snippet("cursor", "https://example.com/mcp"));
  assert.equal(j.mcpServers.besonic.env.BESONIC_MCP_URL, "https://example.com/mcp");
  assert.match(snippet("codex"), /\[mcp_servers\.besonic\]/);
  assert.throws(() => snippet("other"));
});

test("version matches package.json and pins the snippets", () => {
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(VERSION, pkg.version);
  assert.match(snippet("json"), new RegExp(`besonic-mcp#v${VERSION}"`));
});
