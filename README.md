# besonic-mcp

Connect MCP-compatible desktop assistants and code editors (Codex, Cursor and others that read an
`mcpServers` config) to Besonic, Bespoke's hosted marketing data service.

This package is a thin client. It holds no tools and no data. It starts as a local stdio MCP server
and forwards every JSON-RPC message to the hosted Besonic endpoint over MCP Streamable HTTP, with your
API key. All logic, access control and data stay on the Besonic side.

## Status

The hosted Besonic MCP endpoint is not live yet. Until it is, the bridge starts normally and answers
every request with a clear "not configured" error. There is no default endpoint in this package:
you set `BESONIC_MCP_URL` to the address Bespoke gives you. See the [roadmap](#roadmap).

## Install

Requires Node.js 20 or later. No dependencies.

```bash
npx -y github:techatbespokesoft/besonic-mcp#v1.4.0 doctor
```

## Configure

| Variable | Required | Meaning |
|---|---|---|
| `BESONIC_MCP_URL` | yes | Your Besonic MCP endpoint. Must be `https`, or `http` on localhost. |
| `BESONIC_API_KEY` | yes for hosted use | Sent as `Authorization: Bearer <key>`. |
| `BESONIC_MCP_TIMEOUT_MS` | no | Per-request timeout in milliseconds, default 60000. Must be a positive whole number. |

Print a ready-made config for your client:

```bash
npx -y github:techatbespokesoft/besonic-mcp#v1.4.0 config json    # generic mcpServers JSON
npx -y github:techatbespokesoft/besonic-mcp#v1.4.0 config cursor  # Cursor: .cursor/mcp.json
npx -y github:techatbespokesoft/besonic-mcp#v1.4.0 config codex   # Codex: ~/.codex/config.toml
```

The same snippets are in [examples/](examples/).

### Desktop assistants and editors that read `mcpServers` JSON

Add [examples/mcp-servers.json](examples/mcp-servers.json) to the client's MCP config file and fill in
the two values.

### Cursor

Save [examples/cursor-mcp.json](examples/cursor-mcp.json) as `.cursor/mcp.json` in your project, or
in your home directory for all projects.

### Codex

Append [examples/codex-config.toml](examples/codex-config.toml) to `~/.codex/config.toml`.

## Check your setup

```bash
BESONIC_MCP_URL=https://<endpoint> BESONIC_API_KEY=<key> npx -y github:techatbespokesoft/besonic-mcp#v1.4.0 doctor
```

`doctor` validates the settings, sends an MCP `initialize` request and prints:

- the server name and version,
- the protocol version the server answered with,
- whether the server offers the GET event stream (`open`, or `not offered (405)`),
- the round-trip time of `initialize` in milliseconds.

Add `--json` for a machine-readable report on stdout, for scripts and CI. The exit code is `0`
when the endpoint answered `initialize` and `1` otherwise.

```bash
npx -y github:techatbespokesoft/besonic-mcp#v1.4.0 doctor --json
```

```json
{
  "ok": true,
  "endpoint": "https://<endpoint>",
  "apiKey": true,
  "initializeMs": 182,
  "server": { "name": "besonic", "version": "1.0.0" },
  "protocolVersion": "2025-06-18",
  "getStream": "open"
}
```

On failure the report has `"ok": false` and an `error` message. The API key itself is never printed.

## How it works

```
client (stdio) -> besonic-mcp -> HTTPS POST (JSON-RPC) -> hosted Besonic MCP endpoint
                              <- JSON or text/event-stream <-
```

- Keeps the `Mcp-Session-Id` returned by the endpoint and sends it on later requests.
- Sends the protocol version the endpoint chose in its `initialize` result as `MCP-Protocol-Version`
  on every later request (POST, the GET stream and the closing `DELETE`). A version the bridge does
  not know is still used, with one warning line on stderr. If the result names no version, the
  bridge sends `2025-06-18`.
- Relays JSON and server-sent event responses message by message.
- After the client sends `notifications/initialized`, opens the optional GET event stream (with the
  `Mcp-Session-Id` header when the endpoint set one) and relays server notifications and requests to
  stdout as JSON-RPC lines. Replies from the client go back as normal POSTs. A `405` means the
  endpoint offers no such stream and is ignored silently. If the stream drops, the bridge reconnects
  with `Last-Event-ID` so the endpoint can replay missed events, waiting 0.5 s and doubling up to 5 s
  (or the endpoint's `retry` value), and gives up after 5 failed attempts in a row.
- Retries `initialize` and `*/list` requests when the endpoint answers `429` or `503`, at most 3
  attempts in total. It waits for the endpoint's `Retry-After` (seconds or an HTTP date) when set,
  otherwise 0.5 s doubling with jitter, and never more than 30 s. Each retry logs one line to stderr.
  Tool calls and other methods that may have side effects are never retried.
- If a request after `initialize` gets `404` while a session is open, the endpoint has dropped the
  session. The bridge forgets the session id, logs one line to stderr and answers the request with
  JSON-RPC error `-32001` asking the client to reconnect. It does not start a new session on its
  own, since the client owns the `initialize` handshake.
- Aborts any request that runs longer than `BESONIC_MCP_TIMEOUT_MS` (default 60 s), including a slow
  event stream response, and answers it with a JSON-RPC error that names the limit.
- Turns HTTP failures into JSON-RPC errors so the client shows a useful message.
- Closes the GET stream and ends the session with `DELETE` when the client closes stdin.
- Writes diagnostics to stderr only, never stdout.

## Development

```bash
npm install
npm run lint
npm test
```

Tests include an end-to-end run of the CLI against a local mock endpoint, and an integration test
that runs it against a Streamable HTTP server built with the MCP reference SDK
(`@modelcontextprotocol/sdk`, a dev dependency only; the published bridge has no dependencies). The
integration test covers `initialize`, `tools/list`, a tool call and a notification delivered over
the GET stream. CI runs all of them with `npm test`.

## Roadmap

1. Publish to npm so `npx besonic-mcp` works without the GitHub path.
2. Document the tools once the hosted endpoint is live.
3. Forward client cancellation (`notifications/cancelled`) to the endpoint when a request times
   out, so the server can stop the work as well.
