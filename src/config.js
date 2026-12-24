// Reads bridge settings from the environment. There is no default endpoint on purpose.

export const NOT_CONFIGURED =
  "Besonic MCP endpoint is not configured. Set BESONIC_MCP_URL to the endpoint your Bespoke " +
  "account manager gave you. See https://github.com/techatbespokesoft/besonic-mcp#roadmap";

export const DEFAULT_TIMEOUT_MS = 60000;

export function readConfig(env = process.env) {
  const raw = (env.BESONIC_MCP_URL || "").trim();
  const token = (env.BESONIC_API_KEY || "").trim() || undefined;
  const rawTimeout = (env.BESONIC_MCP_TIMEOUT_MS || "").trim();
  const timeoutMs = rawTimeout ? Number(rawTimeout) : DEFAULT_TIMEOUT_MS;
  if (!raw) return { ok: false, error: NOT_CONFIGURED, token, timeoutMs };
  if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) {
    return { ok: false, error: `BESONIC_MCP_TIMEOUT_MS must be a positive whole number of milliseconds: ${rawTimeout}`, token, timeoutMs: DEFAULT_TIMEOUT_MS };
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    return { ok: false, error: `BESONIC_MCP_URL is not a valid URL: ${raw}`, token, timeoutMs };
  }
  const local = url.hostname === "localhost" || url.hostname.startsWith("127.") || url.hostname === "[::1]";
  if (url.protocol !== "https:" && !(local && url.protocol === "http:")) {
    return { ok: false, error: "BESONIC_MCP_URL must use https (http is allowed for localhost only)", token, timeoutMs };
  }
  return { ok: true, url: url.toString(), token, timeoutMs };
}
