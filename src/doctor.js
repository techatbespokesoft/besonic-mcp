// Checks a Besonic endpoint: the initialize round trip, the protocol version the server answers
// with and whether it offers the optional GET stream. Returns a plain report; the CLI prints it.
import { Bridge } from "./bridge.js";
import { VERSION } from "./version.js";

const CLIENT_PROTOCOL = "2025-06-18";

/**
 * @param {object} o
 * @param {object} o.config   result of readConfig()
 * @param {typeof fetch} [o.fetch]
 * @param {(line: string) => void} [o.log] diagnostics such as retries, never stdout
 * @param {() => number} [o.clock] monotonic ms, for the round trip
 */
export async function doctor({ config, fetch, log = () => {}, clock = () => performance.now() }) {
  const report = { ok: false, endpoint: config.url ?? null, apiKey: Boolean(config.token) };
  if (!config.ok) return { ...report, error: config.error };
  const replies = [];
  const bridge = new Bridge({ config, send: (m) => replies.push(m), fetch, log });
  const start = clock();
  await bridge.handleLine(JSON.stringify({
    jsonrpc: "2.0", id: 1, method: "initialize",
    params: { protocolVersion: CLIENT_PROTOCOL, capabilities: {}, clientInfo: { name: "besonic-mcp-doctor", version: VERSION } },
  }));
  report.initializeMs = Math.round(clock() - start);
  const r = replies.find((m) => m.id === 1);
  if (!r?.result) {
    report.error = r?.error?.message || "no response";
    await bridge.close();
    return report;
  }
  report.server = { name: r.result.serverInfo?.name ?? null, version: r.result.serverInfo?.version ?? null };
  report.protocolVersion = r.result.protocolVersion ?? null;
  try {
    await bridge.forward({ jsonrpc: "2.0", method: "notifications/initialized" });
    report.getStream = await bridge.probeStream();
  } catch (err) {
    report.getStream = `error: ${err.message}`;
  }
  await bridge.close();
  report.ok = true;
  return report;
}

/** Human-readable lines for a report. */
export function describe(report) {
  const lines = [`endpoint: ${report.endpoint ?? "not set"}`, `api key: ${report.apiKey ? "set" : "not set"}`];
  if (!report.ok) {
    if (report.endpoint) lines.push(`failed: ${report.error}`);
    else lines.push(report.error);
    return lines;
  }
  const { name, version } = report.server;
  lines.push(
    `ok: ${name || "server"} ${version || ""}`.trim(),
    `protocol version: ${report.protocolVersion ?? "not reported"}`,
    `GET stream: ${report.getStream === "not offered" ? "not offered (405)" : report.getStream}`,
    `initialize round trip: ${report.initializeMs} ms`,
  );
  return lines;
}
