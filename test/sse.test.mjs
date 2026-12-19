import { test } from "node:test";
import assert from "node:assert/strict";
import { SSEParser } from "../src/sse.js";

test("parses events split across chunks", () => {
  const p = new SSEParser();
  assert.deepEqual(p.push('event: message\ndata: {"a"'), []);
  assert.deepEqual(p.push(':1}\n\n'), [{ event: "message", data: '{"a":1}' }]);
});

test("joins multi-line data, skips comments, handles CRLF", () => {
  const p = new SSEParser();
  const ev = p.push(": ping\r\ndata: one\r\ndata: two\r\n\r\n");
  assert.deepEqual(ev, [{ event: "message", data: "one\ntwo" }]);
});

test("end() flushes a trailing event", () => {
  const p = new SSEParser();
  p.push("data: last");
  assert.deepEqual(p.end(), [{ event: "message", data: "last" }]);
});

test("keeps id and retry, and returns priming events with empty data", () => {
  const p = new SSEParser();
  assert.deepEqual(p.push("id: 7\nretry: 250\ndata: x\n\nid: 8\n\n"), [
    { event: "message", data: "x", id: "7", retry: 250 },
    { event: "message", data: "", id: "8" },
  ]);
});
