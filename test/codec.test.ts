import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { decodeFileName, detectEol, encodeFileName, hashSource, isScript, nameProblem, normalizeSource, toDisk, type Kind } from "../src/codec.ts";

const table = JSON.parse(fs.readFileSync(new URL("./names.json", import.meta.url), "utf8"));

test("names that round-trip through the disk, and those that cannot", () => {
  for (const [name, kind, syncs] of table.names as [string, Kind, boolean][]) {
    assert.equal(nameProblem(name, kind) === null, syncs, `${JSON.stringify(name)} as ${kind}: ${nameProblem(name, kind)}`);
  }
});

test("file names decode to Script Sync's kinds", () => {
  for (const [file, name, kind] of table.files as [string, string | null, Kind | null][]) {
    const decoded = decodeFileName(file);
    assert.deepEqual(decoded && [decoded.name, decoded.kind], name === null ? null : [name, kind], file);
  }
});

test("every syncable name encodes and decodes to itself", () => {
  for (const [name, kind, syncs] of table.names as [string, Kind, boolean][]) {
    if (!syncs || !isScript(kind)) continue;
    assert.deepEqual(decodeFileName(encodeFileName(name, kind)), { name, kind });
  }
});

test("CRLF and a BOM are not changes; files keep their own line endings", () => {
  const lf = "local x = 1\nreturn x\n";
  const crlf = "\ufefflocal x = 1\r\nreturn x\r\n";
  assert.equal(normalizeSource(crlf), lf);
  assert.equal(hashSource(normalizeSource(crlf)), hashSource(lf));
  assert.equal(detectEol(crlf), "crlf");
  assert.equal(toDisk(lf, "crlf"), "local x = 1\r\nreturn x\r\n");
  assert.equal(toDisk(lf, "lf"), lf);
});

test("frames are capped in bytes, so 3-byte characters never make an oversized frame", async () => {
  const { frame, Reassembler, FRAGMENT_BYTES } = await import("../src/protocol.ts");
  const message = { t: "x", s: "漢".repeat(120000) + "\u0001".repeat(5000) };
  const frames = frame(message, undefined, 1);
  assert.ok(frames.length > 1);
  for (const f of frames) assert.ok(Buffer.byteLength(f) <= FRAGMENT_BYTES, `${Buffer.byteLength(f)} bytes`);
  const r = new Reassembler();
  let out: any = null;
  for (const f of frames) out = r.push(f) ?? out;
  assert.deepEqual(out, message);
});
