import { test } from "node:test";
import assert from "node:assert/strict";
import { readConfig, NOT_CONFIGURED } from "../src/config.js";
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
