# Changelog

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), versions follow semantic
versioning.

## Unreleased

## [0.1.0] - 2026-12-18

### Added

- stdio to Streamable HTTP MCP bridge with session handling, SSE relay, timeouts and error mapping.
- `doctor` and `config` commands.
- Example configs for generic `mcpServers` JSON, Cursor and Codex.
- No default endpoint: the bridge reports "not configured" until `BESONIC_MCP_URL` is set.
