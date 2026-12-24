// End to end: start the CLI as an MCP client would, against a local mock endpoint.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const BIN = fileURLToPath(new URL("../bin/besonic-mcp.js", import.meta.url));

// With `stream: true` the mock offers the GET stream: the first GET sends a notification with
// event id 1 and then drops; the reconnect must carry Last-Event-ID 1 and gets a server request.
// Without it, GET answers 405 like a server that has no stream. `protocolVersion` is what the
// initialize result names; with `expire` every POST after initialize answers 404 (session gone).
function mockEndpoint({ stream = false, protocolVersion = "2025-06-18", expire = false } = {}) {
  const seen = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      seen.push({ method: req.method, headers: req.headers, body });
      if (req.method === "DELETE") return res.writeHead(200).end();
      if (req.method === "GET") {
        if (!stream) return res.writeHead(405).end();
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (seen.filter((s) => s.method === "GET").length === 1) {
          const note = { jsonrpc: "2.0", method: "notifications/message", params: { level: "info", data: "hello" } };
          return res.end(`retry: 20\nid: 1\ndata: ${JSON.stringify(note)}\n\n`);
        }
        return res.write(`id: 2\ndata: ${JSON.stringify({ jsonrpc: "2.0", id: "srv-1", method: "ping" })}\n\n`);
      }
      const msg = JSON.parse(body);
      if (expire && msg.method !== "initialize") return res.writeHead(404).end();
      if (msg.id === undefined || msg.method === undefined) return res.writeHead(202).end();
      if (msg.method === "initialize") {
        res.writeHead(200, { "content-type": "application/json", "mcp-session-id": "abc" });
        return res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion, serverInfo: { name: "mock", version: "1" } } }));
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { tools: [] } })}\n\n`);
    });
  });
  return new Promise((ok) => server.listen(0, () => ok({ server, seen, url: `http://localhost:${server.address().port}/mcp` })));
}

// Keeps stdin open so the test can talk to the bridge while the GET stream is running.
function start(env) {
  const p = spawn(process.execPath, [BIN], { env: { PATH: process.env.PATH, ...env } });
  const lines = [];
  let err = "";
  let buf = "";
  const waiters = [];
  p.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
    for (const w of [...waiters]) if (w.pred()) waiters.splice(waiters.indexOf(w), 1) && w.ok();
  });
  p.stderr.on("data", (c) => (err += c));
  const exited = new Promise((ok) => p.on("close", (code) => ok({ code, err })));
  return {
    lines,
    write: (m) => p.stdin.write(JSON.stringify(m) + "\n"),
    end: () => p.stdin.end(),
    exited,
    waitFor: (pred) => new Promise((ok) => (pred() ? ok() : waiters.push({ pred, ok }))),
  };
}

const until = async (pred) => {
  while (!pred()) await new Promise((ok) => setTimeout(ok, 10));
};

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
  const posts = seen.filter((s) => s.method === "POST");
  assert.equal(posts[2].headers["mcp-session-id"], "abc");
  assert.equal(posts[0].headers.authorization, "Bearer test-key");
  assert.equal(seen.at(-1).method, "DELETE");
  assert.doesNotMatch(r.err, /stream/, "a 405 on GET stays silent");
});

test("bridge relays server messages from the GET stream and resumes after a drop", async () => {
  const { server, seen, url } = await mockEndpoint({ stream: true });
  const b = start({ BESONIC_MCP_URL: url, BESONIC_API_KEY: "test-key" });
  b.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} });
  b.write({ jsonrpc: "2.0", method: "notifications/initialized" });
  await b.waitFor(() => b.lines.some((l) => l.method === "ping"));
  b.write({ jsonrpc: "2.0", id: "srv-1", result: {} });
  await until(() => seen.some((s) => s.method === "POST" && s.body.includes('"srv-1"')));
  b.end();
  const r = await b.exited;
  server.closeAllConnections();
  server.close();
  assert.equal(r.code, 0);
  assert.deepEqual(b.lines.map((l) => l.id ?? l.method), [1, "notifications/message", "srv-1"]);
  const gets = seen.filter((s) => s.method === "GET");
  assert.equal(gets.length, 2);
  for (const g of gets) {
    assert.equal(g.headers["mcp-session-id"], "abc");
    assert.equal(g.headers.authorization, "Bearer test-key");
    assert.equal(g.headers.accept, "text/event-stream");
  }
  assert.equal(gets[0].headers["last-event-id"], undefined);
  assert.equal(gets[1].headers["last-event-id"], "1");
  assert.equal(seen.at(-1).method, "DELETE");
});

test("bridge sends the server's protocol version on every later request", async () => {
  const { server, seen, url } = await mockEndpoint({ stream: true, protocolVersion: "2025-03-26" });
  const b = start({ BESONIC_MCP_URL: url });
  b.write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  b.write({ jsonrpc: "2.0", method: "notifications/initialized" });
  await b.waitFor(() => b.lines.some((l) => l.method === "ping"));
  b.write({ jsonrpc: "2.0", id: 2, method: "tools/list" });
  await b.waitFor(() => b.lines.some((l) => l.id === 2));
  b.end();
  const r = await b.exited;
  server.closeAllConnections();
  server.close();
  assert.equal(r.err, "");
  assert.equal(seen[0].headers["mcp-protocol-version"], undefined);
  const later = seen.slice(1);
  assert.deepEqual([...new Set(later.map((s) => s.method))].sort(), ["DELETE", "GET", "POST"]);
  for (const s of later) assert.equal(s.headers["mcp-protocol-version"], "2025-03-26", s.method);
});

test("bridge warns once about an unknown protocol version and keeps it", async () => {
  const { server, seen, url } = await mockEndpoint({ protocolVersion: "2099-01-01" });
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", method: "notifications/initialized" },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const r = await run([], { BESONIC_MCP_URL: url }, input);
  server.close();
  assert.equal(r.err.trim().split("\n").length, 1);
  assert.match(r.err, /warning: .*2099-01-01/);
  assert.equal(seen.at(-1).headers["mcp-protocol-version"], "2099-01-01");
});

test("bridge reports an expired session and does not initialize again on its own", async () => {
  const { server, seen, url } = await mockEndpoint({ expire: true });
  const input = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
    { jsonrpc: "2.0", id: 2, method: "tools/list" },
  ].map((m) => JSON.stringify(m)).join("\n") + "\n";
  const r = await run([], { BESONIC_MCP_URL: url }, input);
  server.close();
  const lines = r.out.trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(lines[1].id, 2);
  assert.equal(lines[1].error.code, -32001);
  assert.match(lines[1].error.message, /session expired.*Reconnect/i);
  assert.match(r.err, /session expired on the endpoint \(HTTP 404\)/);
  assert.deepEqual(seen.map((s) => s.method), ["POST", "POST"], "no re-initialize and no DELETE");
});

test("doctor reports success against a reachable endpoint", async () => {
  const { server, seen, url } = await mockEndpoint();
  const r = await run(["doctor"], { BESONIC_MCP_URL: url }, "");
  server.close();
  assert.equal(r.code, 0);
  assert.equal(r.out, "");
  assert.match(r.err, /ok: mock 1/);
  assert.match(r.err, /protocol version: 2025-06-18/);
  assert.match(r.err, /GET stream: not offered \(405\)/);
  assert.match(r.err, /initialize round trip: \d+ ms/);
  assert.deepEqual(seen.map((s) => s.method), ["POST", "POST", "GET", "DELETE"]);
});

test("doctor --json prints a machine-readable report and sees an open GET stream", async () => {
  const { server, seen, url } = await mockEndpoint({ stream: true });
  const r = await run(["doctor", "--json"], { BESONIC_MCP_URL: url, BESONIC_API_KEY: "test-key" }, "");
  server.closeAllConnections();
  server.close();
  assert.equal(r.code, 0);
  const report = JSON.parse(r.out);
  assert.equal(report.ok, true);
  assert.equal(report.endpoint, url);
  assert.equal(report.apiKey, true);
  assert.deepEqual(report.server, { name: "mock", version: "1" });
  assert.equal(report.protocolVersion, "2025-06-18");
  assert.equal(report.getStream, "open");
  assert.ok(Number.isInteger(report.initializeMs) && report.initializeMs >= 0);
  const get = seen.find((s) => s.method === "GET");
  assert.equal(get.headers["mcp-session-id"], "abc");
  assert.equal(get.headers.accept, "text/event-stream");
  assert.doesNotMatch(r.out, /test-key/);
});

test("doctor --json reports a failure with exit code 1", async () => {
  const r = await run(["doctor", "--json"], {}, "");
  assert.equal(r.code, 1);
  const report = JSON.parse(r.out);
  assert.equal(report.ok, false);
  assert.equal(report.endpoint, null);
  assert.match(report.error, /not configured/);
});

test("doctor rejects unknown options", async () => {
  const r = await run(["doctor", "--yaml"], {}, "");
  assert.equal(r.code, 2);
  assert.match(r.err, /unknown option: --yaml/);
});

test("doctor fails clearly without an endpoint", async () => {
  const r = await run(["doctor"], {}, "");
  assert.equal(r.code, 1);
  assert.match(r.err, /not configured/);
});
