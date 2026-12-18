// End to end: start the CLI as an MCP client would, against a local mock endpoint.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/besonic-mcp.js", import.meta.url));

function mockEndpoint() {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, headers: req.headers, body });
      if (req.method === "DELETE") return res.writeHead(200).end();
      const msg = JSON.parse(body);
      if (msg.id === undefined) return res.writeHead(202).end();
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "abc" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { serverInfo: { name: "mock", version: "1" } } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } })}\n\n`);
    });
  });
  return new Promise((ok) => server.listen(0, () => ok({ server, seen, url: `http://localhost:${server.address().port}/mcp` })));
}

function run(args, env, input) {
  return new Promise((ok) => {
    const p = spawn(process.execPath, [BIN, ...args], { env: { PATH: process.env.PATH, ...env } });
    let out = "";
    let err = "";
    p.stdout.on("data", (c) => (out += c));
    p.stderr.on("data", (c) => (err += c));
    p.on("close", (code) => ok({ code, out, err }));
    p.stdin.end(input);
  });
}

test("bridge relays a session over stdio", async () => {
  const { server, seen, url } = await mockEndpoint();
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const r = await run([], { BESONIC_MCP_URL: url, BESONIC_API_KEY: "test-key" }, input);
  server.close();
  const lines = r.out.trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.id), [1, 2]);
  assert.equal(seen[2].headers["mcp-session-id"], "abc");
  assert.equal(seen[0].headers.authorization, "Bearer test-key");
  assert.equal(seen.at(-1).method, "DELETE");
});

test("doctor reports success against a reachable endpoint", async () => {
  const { server, url } = await mockEndpoint();
  const r = await run(["doctor"], { BESONIC_MCP_URL: url }, "");
  server.close();
  assert.equal(r.code, 0);
  assert.match(r.err, /ok: mock 1/);
});

test("doctor fails clearly without an endpoint", async () => {
  const r = await run(["doctor"], {}, "");
  assert.equal(r.code, 1);
  assert.match(r.err, /not configured/);
});
