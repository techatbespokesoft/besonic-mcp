// Bridges newline-delimited JSON-RPC on stdio to an MCP Streamable HTTP endpoint.
// The bridge holds no tools of its own: every message is forwarded to the remote endpoint.
import { SSEParser } from "./sse.js";
import { NOT_CONFIGURED } from "./config.js";

// Sent in MCP-Protocol-Version when the initialize result names no version.
const PROTOCOL_VERSION = "2025-06-18";
// Versions the bridge knows. The server's choice is used either way; an unknown one logs a warning.
export const KNOWN_PROTOCOL_VERSIONS = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

// JSON-RPC error codes the bridge answers with itself.
const ENDPOINT_ERROR = -32000;
const SESSION_EXPIRED = -32001;
export const SESSION_EXPIRED_MESSAGE =
  "Besonic session expired on the endpoint. Reconnect: restart the MCP server or send initialize again.";

// Reconnect policy for the optional GET stream: delay doubles from the base up to the cap, and the
// bridge gives up after this many failed attempts in a row. A received event resets the count.
const STREAM_RETRY = { baseMs: 500, maxMs: 5000, attempts: 5 };

// Retry policy for idempotent requests answered with 429 or 503: at most `attempts` tries in total.
// A Retry-After header is honoured; otherwise the delay doubles from `baseMs` with jitter. Every
// delay is capped at `maxMs`.
const RETRY = { attempts: 3, baseMs: 500, maxMs: 30000 };
const RETRY_STATUS = new Set([429, 503]);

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

/**
 * True for requests that are safe to send again: initialize and every method ending in "/list".
 * Tool calls and every other method may have side effects and are never retried.
 */
export function isIdempotent(msg) {
  if (!msg || msg.id === undefined || typeof msg.method !== "string") return false;
  return msg.method === "initialize" || msg.method.endsWith("/list");
}

/** Retry-After as milliseconds: delay-seconds or an HTTP date. Undefined when absent or invalid. */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === null || value === undefined) return undefined;
  const v = String(value).trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = /[a-z]/i.test(v) ? Date.parse(v) : NaN; // dates carry a weekday or month name
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - now);
}

export function rpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

/** A failure with its own JSON-RPC code and message, passed to the client as is. */
class RpcFailure extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

export class Bridge {
  /**
   * @param {object} o
   * @param {object} o.config   result of readConfig()
   * @param {(msg: object) => void} o.send  writes one JSON-RPC message to the client
   * @param {typeof fetch} [o.fetch]
   * @param {(line: string) => void} [o.log] diagnostics, never stdout
   * @param {object} [o.streamRetry] override STREAM_RETRY (tests)
   * @param {object} [o.retry] override RETRY (tests)
   * @param {(ms: number, signal: AbortSignal) => Promise<void>} [o.sleep] timer used between retries
   * @param {() => number} [o.random] jitter source in [0, 1)
   * @param {() => number} [o.now] wall clock in ms, for Retry-After dates
   */
  constructor({
    config, send, fetch: f = globalThis.fetch, log = () => {}, streamRetry = {}, retry = {},
    sleep: wait = sleep, random = Math.random, now = Date.now,
  }) {
    this.config = config;
    this.send = send;
    this.fetch = f;
    this.log = log;
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    this.initId = undefined; // id of the initialize request whose result sets protocolVersion
    this.streamRetry = { ...STREAM_RETRY, ...streamRetry };
    this.retry = { ...RETRY, ...retry };
    this.wait = wait;
    this.random = random;
    this.now = now;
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
      if (err instanceof RpcFailure) {
        if (isRequest) this.send(rpcError(msg.id, err.code, err.message));
        return;
      }
      this.log(`request failed: ${err.message}`);
      if (isRequest) this.send(rpcError(msg.id, ENDPOINT_ERROR, `Besonic endpoint error: ${err.message}`));
    }
  }

  /** Write one message to the client, taking the protocol version from the initialize result. */
  deliver(m) {
    if (this.initId !== undefined && m && m.id === this.initId && (m.result || m.error)) {
      this.initId = undefined;
      if (m.result) this.useProtocolVersion(m.result.protocolVersion);
    }
    this.send(m);
  }

  useProtocolVersion(version) {
    if (typeof version !== "string" || !version) {
      this.protocolVersion = PROTOCOL_VERSION;
      return;
    }
    if (!KNOWN_PROTOCOL_VERSIONS.includes(version)) {
      this.log(`warning: endpoint answered with protocol version ${version}, which this bridge does not know; using it anyway`);
    }
    this.protocolVersion = version;
  }

  /** The endpoint no longer knows the session: forget it so the client can start a new one. */
  dropSession() {
    this.sessionId = undefined;
    this.protocolVersion = undefined;
    this.log("session expired on the endpoint (HTTP 404); the client must reconnect");
  }

  async forward(msg) {
    const tries = isIdempotent(msg) ? this.retry.attempts : 1;
    const initialize = msg.method === "initialize";
    if (initialize) this.initId = msg.id;
    let delay = 0;
    for (let attempt = 1; ; attempt++) {
      if (delay) await this.wait(delay, this.closing.signal);
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(this.timeoutError()), this.config.timeoutMs);
      try {
        const res = await this.fetch(this.config.url, {
          method: "POST",
          headers: this.headers(),
          body: JSON.stringify(msg),
          signal: ctrl.signal,
        });
        const sid = res.headers.get("mcp-session-id");
        if (sid) this.sessionId = sid;
        if (RETRY_STATUS.has(res.status) && attempt < tries) {
          delay = this.retryDelay(res, attempt);
          await res.body?.cancel().catch(() => {});
          this.log(`HTTP ${res.status} on ${msg.method}, retry ${attempt}/${tries - 1} in ${(delay / 1000).toFixed(1)} s`);
          continue;
        }
        if (res.status === 202 || res.status === 204) return;
        if (res.status === 404 && this.sessionId && !initialize) {
          await res.body?.cancel().catch(() => {});
          this.dropSession();
          throw new RpcFailure(SESSION_EXPIRED, SESSION_EXPIRED_MESSAGE);
        }
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const type = res.headers.get("content-type") || "";
        if (type.includes("text/event-stream")) await this.relaySSE(res);
        else this.relayJSON(await res.text());
        if (initialize && this.initId !== undefined) this.useProtocolVersion(undefined);
        return;
      } catch (err) {
        if (initialize) this.initId = undefined;
        throw ctrl.signal.aborted ? ctrl.signal.reason : err;
      } finally {
        clearTimeout(timer);
      }
    }
  }

  timeoutError() {
    return new Error(`timed out after ${this.config.timeoutMs} ms (BESONIC_MCP_TIMEOUT_MS)`);
  }

  /** Delay before the next try: Retry-After when the server sent it, else backoff with jitter. */
  retryDelay(res, attempt) {
    const { baseMs, maxMs } = this.retry;
    const after = parseRetryAfter(res.headers.get("retry-after"), this.now());
    const ms = after ?? baseMs * 2 ** (attempt - 1) * (0.5 + this.random() / 2);
    return Math.min(Math.round(ms), maxMs);
  }

  streamHeaders(lastEventId) {
    const extra = { accept: "text/event-stream" };
    if (lastEventId !== undefined) extra["last-event-id"] = lastEventId;
    const headers = this.headers(extra);
    delete headers["content-type"];
    return headers;
  }

  /**
   * One GET to learn whether the endpoint offers the stream, closed right away. Resolves to
   * "open", "not offered" (405), "HTTP <status>" or "error: <message>".
   */
  async probeStream() {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(this.timeoutError()), this.config.timeoutMs);
    try {
      const res = await this.fetch(this.config.url, { method: "GET", headers: this.streamHeaders(), signal: ctrl.signal });
      const type = res.headers.get("content-type") || "";
      await res.body?.cancel().catch(() => {});
      if (res.status === 405) return "not offered";
      return res.ok && type.includes("text/event-stream") ? "open" : `HTTP ${res.status}`;
    } catch (err) {
      return `error: ${err.message}`;
    } finally {
      clearTimeout(timer);
      ctrl.abort();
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
      let res;
      try {
        res = await this.fetch(this.config.url, { method: "GET", headers: this.streamHeaders(lastEventId), signal });
      } catch (err) {
        if (signal.aborted) return;
        this.log(`stream: ${err.message}`);
      }
      if (res) {
        if (res.status === 405) return; // the server does not offer a GET stream
        if (res.status === 404) {
          this.log("stream: session not found, not reconnecting");
          this.stream = undefined; // a new session may open the stream again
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
    for (const m of Array.isArray(body) ? body : [body]) this.deliver(m);
  }

  /** Relay message events from an SSE body. `onEvent` sees every event, including priming events. */
  async relaySSE(res, onEvent = () => {}) {
    const parser = new SSEParser();
    const decoder = new TextDecoder();
    const emit = (events) => {
      for (const ev of events) {
        onEvent(ev);
        if (ev.event === "message" && ev.data.trim()) this.deliver(JSON.parse(ev.data));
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
