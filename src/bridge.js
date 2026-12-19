// Bridges newline-delimited JSON-RPC on stdio to an MCP Streamable HTTP endpoint.
// The bridge holds no tools of its own: every message is forwarded to the remote endpoint.
import { SSEParser } from "./sse.js";
import { NOT_CONFIGURED } from "./config.js";

const PROTOCOL_VERSION = "2025-06-18";

// Reconnect policy for the optional GET stream: delay doubles from the base up to the cap, and the
// bridge gives up after this many failed attempts in a row. A received event resets the count.
const STREAM_RETRY = { baseMs: 500, maxMs: 5000, attempts: 5 };

const sleep = (ms, signal) =>
  new Promise((ok) => {
    if (signal.aborted) return ok();
    const done = () => {
      clearTimeout(t);
      signal.removeEventListener("abort", done);
      ok();
    };
    const t = setTimeout(done, ms);
    signal.addEventListener("abort", done);
  });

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
   * @param {object} [o.streamRetry] override STREAM_RETRY (tests)
   */
  constructor({ config, send, fetch: f = globalThis.fetch, log = () => {}, streamRetry = {} }) {
    this.config = config;
    this.send = send;
    this.fetch = f;
    this.log = log;
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    this.streamRetry = { ...STREAM_RETRY, ...streamRetry };
    this.stream = undefined; // promise of the running GET stream loop
    this.closing = new AbortController();
  }

  headers(extra = {}) {
    const h = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      ...extra,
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
      if (msg.method === "notifications/initialized") this.openStream();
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

  /**
   * Open the optional GET stream for server-initiated messages, once per bridge. Runs in the
   * background until the server ends it for good, the retries run out, or close() is called.
   */
  openStream() {
    if (this.stream || this.closing.signal.aborted) return;
    this.stream = this.runStream().catch((err) => this.log(`stream stopped: ${err.message}`));
  }

  async runStream() {
    const { baseMs, maxMs, attempts } = this.streamRetry;
    const signal = this.closing.signal;
    let lastEventId;
    let retryMs;
    let failures = 0;
    while (!signal.aborted) {
      const extra = { accept: "text/event-stream" };
      if (lastEventId !== undefined) extra["last-event-id"] = lastEventId;
      const headers = this.headers(extra);
      delete headers["content-type"];
      let res;
      try {
        res = await this.fetch(this.config.url, { method: "GET", headers, signal });
      } catch (err) {
        if (signal.aborted) return;
        this.log(`stream: ${err.message}`);
      }
      if (res) {
        if (res.status === 405) return; // the server does not offer a GET stream
        if (res.status === 404) {
          this.log("stream: session not found, not reconnecting");
          return;
        }
        const type = res.headers.get("content-type") || "";
        if (res.ok && type.includes("text/event-stream")) {
          try {
            await this.relaySSE(res, (ev) => {
              failures = 0;
              if (ev.id !== undefined) lastEventId = ev.id;
              if (ev.retry !== undefined) retryMs = ev.retry;
            });
          } catch (err) {
            if (signal.aborted) return;
            this.log(`stream dropped: ${err.message}`);
          }
        } else {
          this.log(`stream: HTTP ${res.status}`);
          await res.body?.cancel().catch(() => {});
        }
      }
      if (signal.aborted) return;
      if (++failures > attempts) {
        this.log(`stream: giving up after ${attempts} reconnect attempts`);
        return;
      }
      await sleep(Math.min(retryMs ?? baseMs * 2 ** (failures - 1), maxMs), signal);
    }
  }

  relayJSON(text) {
    if (!text.trim()) return;
    const body = JSON.parse(text);
    for (const m of Array.isArray(body) ? body : [body]) this.send(m);
  }

  /** Relay message events from an SSE body. `onEvent` sees every event, including priming events. */
  async relaySSE(res, onEvent = () => {}) {
    const parser = new SSEParser();
    const decoder = new TextDecoder();
    const emit = (events) => {
      for (const ev of events) {
        onEvent(ev);
        if (ev.event === "message" && ev.data.trim()) this.send(JSON.parse(ev.data));
      }
    };
    for await (const chunk of res.body) emit(parser.push(decoder.decode(chunk, { stream: true })));
    emit(parser.end());
  }

  /** Stop the GET stream and ask the endpoint to end the session. Best effort. */
  async close() {
    this.closing.abort();
    await this.stream;
    if (!this.config.ok || !this.sessionId) return;
    try {
      await this.fetch(this.config.url, { method: "DELETE", headers: this.headers() });
    } catch {
      // ignore: the process is exiting
    }
  }
}
