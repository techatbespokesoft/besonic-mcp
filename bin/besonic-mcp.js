#!/usr/bin/env node
// besonic-mcp: stdio MCP bridge to the hosted Besonic endpoint.
//   besonic-mcp             run the bridge (MCP clients start it this way)
//   besonic-mcp doctor      check configuration and reach the endpoint (--json for a report)
//   besonic-mcp config <c>  print a config snippet for json | cursor | codex
import { createInterface } from "node:readline";
import { readConfig } from "../src/config.js";
import { Bridge } from "../src/bridge.js";
import { doctor, describe } from "../src/doctor.js";
import { snippet } from "../src/snippets.js";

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
  const json = arg === "--json";
  if (arg && !json) {
    log(`unknown option: ${arg}`);
    process.exit(2);
  }
  const report = await doctor({ config: readConfig(), log });
  if (json) console.log(JSON.stringify(report, null, 2));
  else for (const line of describe(report)) log(line);
  process.exitCode = report.ok ? 0 : 1;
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
