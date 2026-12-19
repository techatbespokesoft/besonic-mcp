#!/usr/bin/env node
// besonic-mcp: stdio MCP bridge to the hosted Besonic endpoint.
//   besonic-mcp             run the bridge (MCP clients start it this way)
//   besonic-mcp doctor      check configuration and reach the endpoint
//   besonic-mcp config <c>  print a config snippet for json | cursor | codex
import { createInterface } from "node:readline";
import { readConfig } from "../src/config.js";
import { Bridge } from "../src/bridge.js";
import { snippet } from "../src/snippets.js";
import { VERSION } from "../src/version.js";

const log = (s) => process.stderr.write(`[besonic-mcp] ${s}\n`);
const [cmd, arg] = process.argv.slice(2);

if (cmd === "config") {
  try {
    console.log(snippet(arg || "json", process.env.BESONIC_MCP_URL));
  } catch (e) {
    log(e.message);
    process.exit(2);
  }
} else if (cmd === "doctor") {
  const config = readConfig();
  if (!config.ok) {
    log(config.error);
    process.exit(1);
  }
  log(`endpoint: ${config.url}`);
  log(`api key: ${config.token ? "set" : "not set"}`);
  const replies = [];
  const bridge = new Bridge({ config, send: (m) => replies.push(m), log });
  await bridge.handleLine(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "besonic-mcp-doctor", version: VERSION } },
  }));
  const r = replies.find((m) => m.id === 1);
  if (r && r.result) {
    log(`ok: ${r.result.serverInfo?.name || "server"} ${r.result.serverInfo?.version || ""}`.trim());
    await bridge.close();
  } else {
    log(`failed: ${r?.error?.message || "no response"}`);
    process.exit(1);
  }
} else if (cmd && cmd !== "serve") {
  log(`unknown command: ${cmd}`);
  process.exit(2);
} else {
  const config = readConfig();
  if (!config.ok) log(config.error);
  const bridge = new Bridge({ config, send: (m) => process.stdout.write(JSON.stringify(m) + "\n"), log });
  let queue = Promise.resolve();
  const rl = createInterface({ input: process.stdin });
  rl.on("line", (line) => {
    queue = queue.then(() => bridge.handleLine(line));
  });
  rl.on("close", async () => {
    await queue;
    await bridge.close();
  });
}
