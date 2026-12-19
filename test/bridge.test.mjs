import { test } from "node:test";
import assert from "node:assert/strict";
import { Bridge } from "../src/bridge.js";

const config = { ok: true, url: "https://example.com/mcp", token: "k", timeoutMs: 1000 };

function fakeFetch(handler) {
  const calls = [];
  const f = async (url, init) => {
    calls.push({ url, init });
    return handler(init, calls.length);
  };
  f.calls = calls;
  return f;
}

function response(body, { status = 200, type = "application/json", headers = {} } = {}) {
  return new Response(body, { status, headers: { "content-type": type, ...headers } });
}

test("forwards JSON, keeps session id and sends auth", async () => {
  const out = [];
  const f = fakeFetch((init, n) =>
    response(JSON.stringify({ jsonrpc: "2.0", id: n, result: {} }), { headers: n === 1 ? { "mcp-session-id": "s1" } : {} }),
  );
  const b = new Bridge({ config, send: (m) => out.push(m), fetch: f });
  await b.handleLine('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
  await b.handleLine('{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
  assert.equal(out.length, 2);
  assert.equal(f.calls[0].init.headers.authorization, "Bearer k");
  assert.equal(f.calls[0].init.headers["mcp-session-id"], undefined);
  assert.equal(f.calls[1].init.headers["mcp-session-id"], "s1");
  assert.equal(f.calls[1].init.headers["mcp-protocol-version"], "2025-06-18");
});

test("relays every message from an SSE response", async () => {
  const out = [];
  const sse = 'data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\ndata: {"jsonrpc":"2.0","id":3,"result":{"ok":true}}\n\n';
  const b = new Bridge({ config, send: (m) => out.push(m), fetch: fakeFetch(() => response(sse, { type: "text/event-stream" })) });
  await b.handleLine('{"jsonrpc":"2.0","id":3,"method":"tools/call"}');
  assert.equal(out.length, 2);
  assert.deepEqual(out[1].result, { ok: true });
});

test("notifications accepted with 202 produce no output", async () => {
  const out = [];
  const b = new Bridge({ config, send: (m) => out.push(m), fetch: fakeFetch(() => new Response(null, { status: 202 })) });
  await b.handleLine('{"jsonrpc":"2.0","method":"notifications/test"}');
  assert.deepEqual(out, []);
});

const initialized = '{"jsonrpc":"2.0","method":"notifications/initialized"}';

test("GET stream answering 405 is not retried and logs nothing", async () => {
  const logs = [];
  const f = fakeFetch((init) => new Response(null, { status: init.method === "GET" ? 405 : 202 }));
  const b = new Bridge({ config, send: () => {}, fetch: f, log: (l) => logs.push(l) });
  await b.handleLine(initialized);
  await b.stream;
  assert.deepEqual(f.calls.map((c) => c.init.method), ["POST", "GET"]);
  assert.deepEqual(logs, []);
});

test("GET stream reconnects with a bounded backoff, then gives up", async () => {
  const logs = [];
  const f = fakeFetch((init) => new Response(null, { status: init.method === "GET" ? 503 : 202 }));
  const b = new Bridge({ config, send: () => {}, fetch: f, log: (l) => logs.push(l), streamRetry: { baseMs: 1, maxMs: 4, attempts: 3 } });
  await b.handleLine(initialized);
  await b.stream;
  assert.equal(f.calls.filter((c) => c.init.method === "GET").length, 4);
  assert.match(logs.at(-1), /giving up after 3/);
});

test("close() stops an open GET stream", async () => {
  const out = [];
  const f = fakeFetch((init) => {
    if (init.method !== "GET") return new Response(null, { status: 202 });
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","method":"notifications/tools/list_changed"}\n\n'));
        init.signal.addEventListener("abort", () => c.error(init.signal.reason));
      },
    });
    return response(body, { type: "text/event-stream" });
  });
  const b = new Bridge({ config, send: (m) => out.push(m), fetch: f });
  await b.handleLine(initialized);
  while (!out.length) await new Promise((ok) => setTimeout(ok, 5));
  await b.close();
  assert.equal(out[0].method, "notifications/tools/list_changed");
  assert.equal(f.calls.filter((c) => c.init.method === "GET").length, 1);
});

test("HTTP errors become JSON-RPC errors for requests", async () => {
  const out = [];
  const b = new Bridge({ config, send: (m) => out.push(m), fetch: fakeFetch(() => response("no", { status: 401 })) });
  await b.handleLine('{"jsonrpc":"2.0","id":9,"method":"tools/list"}');
  assert.equal(out[0].id, 9);
  assert.match(out[0].error.message, /HTTP 401/);
});

test("unconfigured bridge answers requests with a clear error and sends nothing", async () => {
  const out = [];
  const f = fakeFetch(() => assert.fail("should not fetch"));
  const b = new Bridge({ config: { ok: false, error: "not configured" }, send: (m) => out.push(m), fetch: f });
  await b.handleLine('{"jsonrpc":"2.0","id":1,"method":"initialize"}');
  await b.handleLine('{"jsonrpc":"2.0","method":"notifications/initialized"}');
  assert.equal(out.length, 1);
  assert.equal(out[0].error.message, "not configured");
  assert.equal(f.calls.length, 0);
});

test("invalid JSON yields a parse error", async () => {
  const out = [];
  const b = new Bridge({ config, send: (m) => out.push(m), fetch: fakeFetch(() => assert.fail()) });
  await b.handleLine("{oops");
  assert.equal(out[0].error.code, -32700);
});
