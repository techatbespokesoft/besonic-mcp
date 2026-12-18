// Bridges newline-delimited JSON-RPC on stdio to an MCP Streamable HTTP endpoint.
// The bridge holds no tools of its own: every message is forwarded to the remote endpoint.
import { SSEParser } from "./sse.js";
import { NOT_CONFIGURED } from "./config.js";

const PROTOCOL_VERSION = "2025-06-18";

export function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

export class Bridge {
  /**
   * @param {object} o
   * @param {object} o.config   result of readConfig()
   * @param {(msg: object) => void} o.send  writes one JSON-RPC message to the client
   * @param {typeof fetch} [o.fetch]
   * @param {(line: string) => void} [o.log] diagnostics, never stdout
   */
  constructor({ config, send, fetch: f = globalThis.fetch, log = () => {} }) {
    this.config = config;
    this.send = send;
    this.fetch = f;
    this.log = log;
    this.sessionId = undefined;
    this.protocolVersion = undefined;
  }

  headers() {
    const h = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (this.config.token) h.authorization = `Bearer ${this.config.token}`;
    if (this.sessionId) h["mcp-session-id"] = this.sessionId;
    if (this.protocolVersion) h["mcp-protocol-version"] = this.protocolVersion;
    return h;
  }

  /** Handle one line from stdin. Resolves when the response has been written. */
  async handleLine(line) {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      this.send(rpcError(null, -32700, "Parse error"));
      return;
    }
    const isRequest = msg && msg.method !== undefined && msg.id !== undefined;
    if (!this.config.ok) {
      if (isRequest) this.send(rpcError(msg.id, -32002, this.config.error || NOT_CONFIGURED));
      return;
    }
    try {
      await this.forward(msg);
    } catch (err) {
      this.log(`request failed: ${err.message}`);
      if (isRequest) this.send(rpcError(msg.id, -32000, `Besonic endpoint error: ${err.message}`));
    }
  }

  async forward(msg) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new Error("timeout")), this.config.timeoutMs);
    try {
      const res = await this.fetch(this.config.url, {
        method: "POST",
        headers: this.headers(),
        body: JSON.stringify(msg),
        signal: ctrl.signal,
      });
      const sid = res.headers.get("mcp-session-id");
      if (sid) this.sessionId = sid;
      if (res.status === 202 || res.status === 204) return;
      if (res.status === 404 && this.sessionId) this.sessionId = undefined;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const type = res.headers.get("content-type") || "";
      if (type.includes("text/event-stream")) await this.relaySSE(res);
      else this.relayJSON(await res.text());
      if (msg.method === "initialize") this.protocolVersion = PROTOCOL_VERSION;
    } finally {
      clearTimeout(timer);
    }
  }

  relayJSON(text) {
    if (!text.trim()) return;
    const body = JSON.parse(text);
    for (const m of Array.isArray(body) ? body : [body]) this.send(m);
  }

  async relaySSE(res) {
    const parser = new SSEParser();
    const decoder = new TextDecoder();
    const emit = (events) => {
      for (const ev of events) if (ev.event === "message") this.send(JSON.parse(ev.data));
    };
    for await (const chunk of res.body) emit(parser.push(decoder.decode(chunk, { stream: true })));
    emit(parser.end());
  }

  /** Ask the endpoint to end the session. Best effort. */
  async close() {
    if (!this.config.ok || !this.sessionId) return;
    try {
      await this.fetch(this.config.url, { method: "DELETE", headers: this.headers() });
    } catch {
      // ignore: the process is exiting
    }
  }
}
