// Integration: run the CLI against a Streamable HTTP server built with the MCP reference SDK.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";

const BIN = fileURLToPath(new URL("../bin/besonic-mcp.js", import.meta.url));
const LOOPBACK = ["127", "0", "0", "1"].join(".");

async function referenceServer() {
  const mcp = new McpServer({ name: "reference", version: "1.0.0" }, { capabilities: { tools: { listChanged: true } } });
  mcp.registerTool("ping", { description: "Answers pong, then announces a changed tool list" }, async () => {
    setTimeout(() => mcp.sendToolListChanged(), 0);
    return { content: [{ type: "text", text: "pong" }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await mcp.connect(transport);
  let streamOpen;
  const streamOpened = new Promise((ok) => (streamOpen = ok));
  const http = createServer((req, res) => {
    if (req.method === "GET") {
      // The stream is usable once the server has sent its headers.
      const writeHead = res.writeHead;
      res.writeHead = (...args) => {
        setImmediate(streamOpen);
        return writeHead.apply(res, args);
      };
    }
    transport.handleRequest(req, res);
  });
  await new Promise((ok) => http.listen(0, LOOPBACK, ok));
  const close = async () => {
    await mcp.close();
    http.closeAllConnections();
    await new Promise((ok) => http.close(ok));
  };
  return { url: `http://${LOOPBACK}:${http.address().port}/mcp`, streamOpened, close };
}

test("bridge works against the MCP reference server", async () => {
  const srv = await referenceServer();
  const p = spawn(process.execPath, [BIN], { env: { PATH: process.env.PATH, BESONIC_MCP_URL: srv.url } });
  const lines = [];
  let buf = "";
  let err = "";
  let notify = () => {};
  p.stdout.on("data", (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      lines.push(JSON.parse(buf.slice(0, i)));
      buf = buf.slice(i + 1);
    }
    notify();
  });
  p.stderr.on("data", (c) => (err += c));
  const exited = new Promise((ok) => p.on("close", ok));
  const send = (m) => p.stdin.write(JSON.stringify(m) + "\n");
  const waitFor = (pred) =>
    new Promise((ok, fail) => {
      const t = setTimeout(() => fail(new Error(`timed out; stderr: ${err}`)), 5000);
      const check = () => {
        const hit = lines.find(pred);
        if (hit) {
          clearTimeout(t);
          ok(hit);
        }
      };
      notify = check;
      check();
    });

  try {
    send({
      jsonrpc: "2.0", id: 1, method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } },
    });
    const init = await waitFor((m) => m.id === 1);
    assert.equal(init.result.serverInfo.name, "reference");

    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const list = await waitFor((m) => m.id === 2);
    assert.deepEqual(list.result.tools.map((t) => t.name), ["ping"]);

    await srv.streamOpened;
    send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ping", arguments: {} } });
    const call = await waitFor((m) => m.id === 3);
    assert.equal(call.result.content[0].text, "pong");

    // Sent with no related request, so it can only arrive over the GET stream.
    await waitFor((m) => m.method === "notifications/tools/list_changed");
  } finally {
    p.stdin.end();
    await exited;
    await srv.close();
  }
  assert.equal(err, "");
});

test("doctor --json reads the reference server", async () => {
  const srv = await referenceServer();
  const p = spawn(process.execPath, [BIN, "doctor", "--json"], { env: { PATH: process.env.PATH, BESONIC_MCP_URL: srv.url } });
  let out = "";
  let err = "";
  p.stdout.on("data", (c) => (out += c));
  p.stderr.on("data", (c) => (err += c));
  const code = await new Promise((ok) => p.on("close", ok));
  await srv.close();
  assert.equal(code, 0, err);
  const report = JSON.parse(out);
  assert.equal(report.server.name, "reference");
  assert.match(report.protocolVersion, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(report.getStream, "open");
});
