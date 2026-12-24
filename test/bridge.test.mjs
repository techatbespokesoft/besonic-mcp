import { test } from "node:test";
import assert from "node:assert/strict";
import { Bridge, isIdempotent, parseRetryAfter, SESSION_EXPIRED_MESSAGE } from "../src/bridge.js";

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

// Retries on 429 and 503. The timer is replaced so the tests never wait.
function retryBridge(statuses, { headers = {}, now = () => 0, random = () => 0 } = {}) {
  const out = [];
  const logs = [];
  const waits = [];
  const f = fakeFetch((init, n) => {
    const status = statuses[n - 1];
    if (status) return response("busy", { status, type: "text/plain", headers });
    const id = JSON.parse(init.body).id;
    return response(JSON.stringify({ jsonrpc: "2.0", id, result: {} }));
  });
  const b = new Bridge({
    config, send: (m) => out.push(m), fetch: f, log: (l) => logs.push(l),
    sleep: async (ms) => waits.push(ms), now, random,
  });
  return { b, f, out, logs, waits };
}

test("retries tools/list after 429 with exponential backoff and jitter", async () => {
  const { b, f, out, logs, waits } = retryBridge([429, 429], { random: () => 0.5 });
  await b.handleLine('{"jsonrpc":"2.0","id":4,"method":"tools/list"}');
  assert.equal(f.calls.length, 3);
  assert.deepEqual(waits, [375, 750]);
  assert.deepEqual(out.map((m) => m.id), [4]);
  assert.ok(out[0].result);
  assert.equal(logs.length, 2);
  assert.match(logs[0], /HTTP 429 on tools\/list, retry 1\/2 in 0\.4 s/);
  assert.match(logs[1], /retry 2\/2/);
});

test("gives up on initialize after 3 attempts answering 503", async () => {
  const { b, f, out, waits } = retryBridge([503, 503, 503]);
  await b.handleLine('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}');
  assert.equal(f.calls.length, 3);
  assert.deepEqual(waits, [250, 500]);
  assert.match(out[0].error.message, /HTTP 503/);
});

test("honours Retry-After in seconds", async () => {
  const { b, waits } = retryBridge([503], { headers: { "retry-after": "2" } });
  await b.handleLine('{"jsonrpc":"2.0","id":1,"method":"resources/list"}');
  assert.deepEqual(waits, [2000]);
});

test("honours Retry-After as an HTTP date", async () => {
  const now = Date.UTC(2026, 11, 19, 9, 0, 0);
  const at = new Date(now + 5000).toUTCString();
  const { b, waits } = retryBridge([429], { headers: { "retry-after": at }, now: () => now });
  await b.handleLine('{"jsonrpc":"2.0","id":1,"method":"prompts/list"}');
  assert.deepEqual(waits, [5000]);
});

test("caps the Retry-After delay at 30 s", async () => {
  const { b, waits } = retryBridge([429], { headers: { "retry-after": "120" } });
  await b.handleLine('{"jsonrpc":"2.0","id":1,"method":"tools/list"}');
  assert.deepEqual(waits, [30000]);
});

test("never retries tools/call", async () => {
  for (const status of [429, 503]) {
    const { b, f, out, logs, waits } = retryBridge([status]);
    await b.handleLine('{"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"x"}}');
    assert.equal(f.calls.length, 1);
    assert.deepEqual(waits, []);
    assert.deepEqual(logs, [`request failed: HTTP ${status}`]);
    assert.match(out[0].error.message, new RegExp(`HTTP ${status}`));
  }
});

test("only initialize and */list requests count as idempotent", () => {
  assert.equal(isIdempotent({ id: 1, method: "initialize" }), true);
  assert.equal(isIdempotent({ id: 1, method: "resources/templates/list" }), true);
  assert.equal(isIdempotent({ id: 1, method: "tools/call" }), false);
  assert.equal(isIdempotent({ id: 1, method: "resources/read" }), false);
  assert.equal(isIdempotent({ method: "notifications/initialized" }), false);
  assert.equal(isIdempotent({ id: 1, result: {} }), false);
});

test("parseRetryAfter reads seconds and dates and rejects junk", () => {
  const now = Date.UTC(2026, 11, 19, 9, 0, 0);
  assert.equal(parseRetryAfter("0", now), 0);
  assert.equal(parseRetryAfter(" 7 ", now), 7000);
  assert.equal(parseRetryAfter(new Date(now + 3000).toUTCString(), now), 3000);
  assert.equal(parseRetryAfter(new Date(now - 3000).toUTCString(), now), 0);
  assert.equal(parseRetryAfter(null, now), undefined);
  assert.equal(parseRetryAfter("-1", now), undefined);
  assert.equal(parseRetryAfter("soon", now), undefined);
});

// Protocol version: the one the server answers with in the initialize result goes on later requests.
function versionBridge(protocolVersion) {
  const out = [];
  const logs = [];
  const f = fakeFetch((init) => {
    if (init.method === "GET") return new Response(null, { status: 405 });
    if (init.method === "DELETE") return new Response(null, { status: 200 });
    const msg = JSON.parse(init.body);
    if (msg.id === undefined) return new Response(null, { status: 202 });
    const result = msg.method === "initialize" ? { protocolVersion } : {};
    return response(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }), { headers: { "mcp-session-id": "s1" } });
  });
  const b = new Bridge({ config, send: (m) => out.push(m), fetch: f, log: (l) => logs.push(l) });
  return { b, f, out, logs };
}

const init = (version = "2025-06-18") =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: version } });

test("sends the protocol version the server answered with on POST, GET and DELETE", async () => {
  const { b, f, logs } = versionBridge("2025-03-26");
  await b.handleLine(init("2025-06-18"));
  await b.handleLine(initialized);
  await b.stream;
  await b.handleLine('{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
  await b.close();
  assert.deepEqual(f.calls.map((c) => c.init.method), ["POST", "POST", "GET", "POST", "DELETE"]);
  assert.equal(f.calls[0].init.headers["mcp-protocol-version"], undefined);
  for (const c of f.calls.slice(1)) assert.equal(c.init.headers["mcp-protocol-version"], "2025-03-26");
  assert.deepEqual(logs, []);
});

test("keeps an unknown protocol version and warns once", async () => {
  const { b, f, logs } = versionBridge("2099-01-01");
  await b.handleLine(init());
  await b.handleLine('{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
  await b.handleLine('{"jsonrpc":"2.0","id":3,"method":"prompts/list"}');
  assert.equal(f.calls[1].init.headers["mcp-protocol-version"], "2099-01-01");
  assert.equal(f.calls[2].init.headers["mcp-protocol-version"], "2099-01-01");
  assert.equal(logs.length, 1);
  assert.match(logs[0], /^warning: .*2099-01-01/);
});

test("takes the protocol version from an initialize result sent over SSE", async () => {
  const f = fakeFetch((init, n) => {
    if (n > 1) return response(JSON.stringify({ jsonrpc: "2.0", id: 2, result: {} }));
    const note = { jsonrpc: "2.0", method: "notifications/message", params: { protocolVersion: "2024-11-05" } };
    const reply = { jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-11-25" } };
    return response(`data: ${JSON.stringify(note)}\n\ndata: ${JSON.stringify(reply)}\n\n`, { type: "text/event-stream" });
  });
  const b = new Bridge({ config, send: () => {}, fetch: f });
  await b.handleLine(init());
  await b.handleLine('{"jsonrpc":"2.0","id":2,"method":"tools/list"}');
  assert.equal(f.calls[1].init.headers["mcp-protocol-version"], "2025-11-25");
});

// Session recovery: a 404 on a request that carries a session id means the endpoint dropped it.
test("a 404 with a session id drops the session and asks the client to reconnect", async () => {
  const out = [];
  const logs = [];
  const f = fakeFetch((init, n) => {
    if (init.method === "DELETE") return assert.fail("no DELETE for an expired session");
    if (n === 1) return response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { protocolVersion: "2025-06-18" } }), { headers: { "mcp-session-id": "s1" } });
    if (n === 2) return response("gone", { status: 404, type: "text/plain" });
    return response(JSON.stringify({ jsonrpc: "2.0", id: JSON.parse(init.body).id, result: {} }));
  });
  const b = new Bridge({ config, send: (m) => out.push(m), fetch: f, log: (l) => logs.push(l) });
  await b.handleLine(init());
  await b.handleLine('{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"x"}}');
  assert.equal(f.calls.length, 2, "the bridge does not initialize on its own");
  assert.deepEqual(out[1], { jsonrpc: "2.0", id: 2, error: { code: -32001, message: SESSION_EXPIRED_MESSAGE } });
  assert.deepEqual(logs, ["session expired on the endpoint (HTTP 404); the client must reconnect"]);
  await b.handleLine(init());
  assert.equal(f.calls[2].init.headers["mcp-session-id"], undefined);
  assert.equal(f.calls[2].init.headers["mcp-protocol-version"], undefined);
  await b.close();
});

test("a 404 without a session id stays a plain HTTP error", async () => {
  const out = [];
  const b = new Bridge({ config, send: (m) => out.push(m), fetch: fakeFetch(() => response("no", { status: 404 })) });
  await b.handleLine('{"jsonrpc":"2.0","id":7,"method":"tools/list"}');
  assert.equal(out[0].error.code, -32000);
  assert.match(out[0].error.message, /HTTP 404/);
});

// Timeouts: the request is aborted and the client gets a JSON-RPC error.
const hangUntilAborted = (init) =>
  new Promise((_ok, fail) => init.signal.addEventListener("abort", () => fail(init.signal.reason)));

test("a request that takes longer than the timeout becomes a JSON-RPC error", async () => {
  const out = [];
  const logs = [];
  const f = fakeFetch((init) => hangUntilAborted(init));
  const b = new Bridge({ config: { ...config, timeoutMs: 20 }, send: (m) => out.push(m), fetch: f, log: (l) => logs.push(l) });
  await b.handleLine('{"jsonrpc":"2.0","id":8,"method":"tools/call","params":{"name":"slow"}}');
  assert.equal(out[0].id, 8);
  assert.equal(out[0].error.code, -32000);
  assert.match(out[0].error.message, /timed out after 20 ms \(BESONIC_MCP_TIMEOUT_MS\)/);
  assert.match(logs[0], /timed out after 20 ms/);
});

test("the timeout also covers a slow event stream body", async () => {
  const out = [];
  const f = fakeFetch((init) => {
    const body = new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode('data: {"jsonrpc":"2.0","method":"notifications/progress"}\n\n'));
        init.signal.addEventListener("abort", () => c.error(init.signal.reason));
      },
    });
    return response(body, { type: "text/event-stream" });
  });
  const b = new Bridge({ config: { ...config, timeoutMs: 20 }, send: (m) => out.push(m), fetch: f });
  await b.handleLine('{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"slow"}}');
  assert.equal(out[0].method, "notifications/progress");
  assert.equal(out[1].id, 9);
  assert.match(out[1].error.message, /timed out after 20 ms/);
});
