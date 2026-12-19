// Incremental parser for text/event-stream. Feed chunks, get complete events back.
export class SSEParser {
  constructor() {
    this.buffer = "";
  }

  /**
   * Returns an array of { event, data } for every event completed by this chunk. An event also
   * carries `id` and `retry` when the server set them. A block with only an id or retry field
   * (a priming event) comes back with empty data.
   */
  push(chunk) {
    this.buffer += chunk.replace(/\r\n?/g, "\n");
    const events = [];
    let idx;
    while ((idx = this.buffer.indexOf("\n\n")) >= 0) {
      const block = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      const ev = parseBlock(block);
      if (ev) events.push(ev);
    }
    return events;
  }

  /** Flush a trailing event that was not followed by a blank line. */
  end() {
    const ev = parseBlock(this.buffer);
    this.buffer = "";
    return ev ? [ev] : [];
  }
}

function parseBlock(block) {
  let event = "message";
  let id;
  let retry;
  const data = [];
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const i = line.indexOf(":");
    const field = i < 0 ? line : line.slice(0, i);
    const value = i < 0 ? "" : line.slice(i + 1).replace(/^ /, "");
    if (field === "event") event = value;
    else if (field === "data") data.push(value);
    else if (field === "id" && !value.includes("\0")) id = value;
    else if (field === "retry" && /^\d+$/.test(value)) retry = Number(value);
  }
  if (!data.length && id === undefined && retry === undefined) return null;
  const ev = { event, data: data.join("\n") };
  if (id !== undefined) ev.id = id;
  if (retry !== undefined) ev.retry = retry;
  return ev;
}
