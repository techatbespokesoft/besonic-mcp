// Config snippets for MCP clients. The endpoint URL is always supplied by the user.
import { VERSION } from "./version.js";

const CMD = "npx";
const ARGS = ["-y", `github:techatbespokesoft/besonic-mcp#v${VERSION}`];

function env(url) {
  return { BESONIC_MCP_URL: url || "<your Besonic MCP endpoint>", BESONIC_API_KEY: "<your key>" };
}

export function snippet(client, url) {
  switch (client) {
    case "cursor":
    case "json":
      return JSON.stringify({ mcpServers: { besonic: { command: CMD, args: ARGS, env: env(url) } } }, null, 2);
    case "codex": {
      const e = env(url);
      return [
        "[mcp_servers.besonic]",
        `command = "${CMD}"`,
        `args = [${ARGS.map((a) => `"${a}"`).join(", ")}]`,
        "",
        "[mcp_servers.besonic.env]",
        ...Object.entries(e).map(([k, v]) => `${k} = "${v}"`),
      ].join("\n");
    }
    default:
      throw new Error(`Unknown client "${client}". Use one of: json, cursor, codex`);
  }
}
