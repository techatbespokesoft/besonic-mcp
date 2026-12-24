# Changelog

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow semantic
versioning.

## Unreleased

## [1.4.0] - 2026-12-24

### Added

- Session recovery: a `404` on a request that carries an `Mcp-Session-Id` drops the session, logs
  one line to stderr and answers with JSON-RPC error `-32001` telling the client to reconnect. The
  bridge does not initialize again on its own.
- Tests for the protocol version header against the mock endpoint and the MCP reference server,
  for expired sessions and for request timeouts.

### Changed

- `MCP-Protocol-Version` on every request after `initialize` (POST, GET stream, `DELETE`) carries
  the version the server answered with, not the version the bridge asked for. An unknown version
  is kept, with one warning line on stderr.
- A request past `BESONIC_MCP_TIMEOUT_MS` (default 60000) is aborted and answered with a JSON-RPC
  error that names the limit. A value that is not a positive whole number is rejected at startup.

## [1.3.0] - 2026-12-19

### Added

- Retry with backoff when the endpoint answers `429` or `503`, for `initialize` and `*/list`
  requests only: at most 3 attempts, `Retry-After` honoured (seconds or HTTP date, capped at 30 s),
  otherwise exponential backoff with jitter. One stderr line per retry. Tool calls are never retried.
- `doctor` reports the protocol version the server answered with, whether it offers the GET event
  stream (`open` or `not offered` on `405`) and the round-trip time of `initialize`.
- `doctor --json` prints the same report as JSON on stdout, exit code `1` on failure.
- Integration test running `doctor --json` against the MCP reference server.

### Changed

- `doctor` lives in `src/doctor.js`, sends `notifications/initialized` before probing the stream,
  and prints the endpoint and API key status on failure too.

## [1.2.0] - 2026-12-19

### Added

- Server-initiated messages: after `notifications/initialized` the bridge opens the optional GET
  event stream and relays server notifications and requests to stdout. A `405` is ignored silently.
  Drops reconnect with `Last-Event-ID` and a bounded backoff (0.5 s doubling to 5 s, 5 attempts).
- Integration test against a Streamable HTTP server built with the MCP reference SDK, run by
  `npm test` in CI. The SDK is a dev dependency only.

### Changed

- The bridge closes the GET stream before ending the session with `DELETE`.
- The SSE parser keeps `id` and `retry` fields and skips events with empty data.
- Config snippets and `doctor` take the version from `src/version.js`.

## [0.1.0] - 2026-12-18

### Added

- stdio to Streamable HTTP MCP bridge with session handling, SSE relay, timeouts and error mapping.
- `doctor` and `config` commands.
- Example configs for generic `mcpServers` JSON, Cursor and Codex.
- No default endpoint: the bridge reports "not configured" until `BESONIC_MCP_URL` is set.
