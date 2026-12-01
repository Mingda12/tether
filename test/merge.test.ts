import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { hashSource, type Kind } from "../src/codec.ts";
import { applyRecords, GITKEEP_TEXT } from "../src/merge.ts";
import type { StudioRecord } from "../src/protocol.ts";
import { Scanner } from "../src/scan.ts";
import { baseTree, tempCheckout, writeFiles } from "./helpers.ts";

const MOD = ["ServerScriptService", "Modules"];
const MGR = [...MOD, "Managers"];
const SHARED = ["ReplicatedStorage", "Modules", "Shared"];

function rec(id: string, base: [string[], Kind, string?] | null, now: [string[], Kind, string?] | null, opts: { baseBySource?: boolean; blocked?: "name" | "duplicate" } = {}): StudioRecord {
  return {
    id,
    base: base ? { path: base[0], kind: base[1], ...(opts.baseBySource ? { source: base[2] } : { hash: base[2] !== undefined ? hashSource(base[2]) : undefined }) } : null,
    now: now ? { path: now[0], parentId: "p", name: now[0][now[0].length - 1], kind: now[1], source: now[2], foreign: false, blocked: opts.blocked } : null,
  };
}

function run(records: StudioRecord[], setup?: Record<string, string | null>) {
  const { place, tree } = tempCheckout();
  baseTree(tree);
  if (setup) writeFiles(tree, setup);
  const disk = new Scanner().scanPlace(place);
  const outcome = applyRecords(place.roots, disk, records, "lf");
  const read = (rel: string) => (fs.existsSync(path.join(tree, rel)) ? fs.readFileSync(path.join(tree, rel), "utf8") : null);
  return { ...outcome, read, tree, place };
}

test("merge: a source edit is written, keeping the file's CRLF", () => {
  const r = run([rec("a", [[...MGR, "PartyManager"], "Module", "return 'party'\n"], [[...MGR, "PartyManager"], "Module", "return 'v2'\n"])], {
    "ServerScriptService/Modules/Managers/PartyManager.luau": "return 'party'\r\n",
  });
  assert.deepEqual(r.results.map((x) => x.ok), [true]);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager.luau"), "return 'v2'\r\n");
});

test("merge: a rename renames the file", () => {
  const r = run([rec("a", [[...MGR, "PartyManager"], "Module", "return 'party'\n"], [[...MGR, "LobbyManager"], "Module", "return 'party'\n"])]);
  assert.equal(r.results[0].ok, true);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager.luau"), null);
  assert.equal(r.read("ServerScriptService/Modules/Managers/LobbyManager.luau"), "return 'party'\n");
});

test("merge: a folder moves with its children, and an edit inside it lands at the new place", () => {
  const r = run([
    rec("f", [[...SHARED, "Config"], "Folder"], [[...MGR, "Config"], "Folder"]),
    rec("c", [[...SHARED, "Config", "PartyConfig"], "Module", "return { size = 4 }\n"], [[...MGR, "Config", "PartyConfig"], "Module", "return { size = 8 }\n"]),
  ]);
  assert.deepEqual(r.results.map((x) => x.ok), [true, true]);
  assert.equal(r.read("ServerScriptService/Modules/Managers/Config/PartyConfig.luau"), "return { size = 8 }\n");
  assert.equal(r.read("ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau"), null);
});

test("merge: a child created under a leaf script turns it into an init folder", () => {
  const r = run([rec("n", null, [[...MGR, "PartyManager", "Helpers"], "Module", "return 1\n"])]);
  assert.equal(r.results[0].ok, true);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager/init.luau"), "return 'party'\n");
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager/Helpers.luau"), "return 1\n");
});

test("merge: deleting a folder removes its scripts and keeps .gitkeep", () => {
  const r = run([
    rec("f", [MGR, "Folder"], null),
    rec("s", [[...MGR, "PartyManager"], "Module", "return 'party'\n"], null),
  ]);
  assert.deepEqual(r.results.map((x) => x.ok), [true, true]);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager.luau"), null);
  assert.equal(r.read("ServerScriptService/Modules/Managers/.gitkeep"), "");
});

test("merge: a file changed on disk is a conflict; disk is untouched and Studio's version is handed back", () => {
  const r = run([rec("a", [[...MGR, "PartyManager"], "Module", "return 'party'\n"], [[...MGR, "PartyManager"], "Module", "return 'studio'\n"])], {
    "ServerScriptService/Modules/Managers/PartyManager.luau": "return 'disk'\n",
  });
  assert.equal(r.results[0].conflict, true);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager.luau"), "return 'disk'\n");
  assert.deepEqual(r.conflicts.map((c) => c.source), ["return 'studio'\n"]);
});

test("merge: a change that already matches the disk is not a conflict", () => {
  const r = run([rec("a", [[...MGR, "PartyManager"], "Module", "return 'old'\n"], [[...MGR, "PartyManager"], "Module", "return 'party'\n"])]);
  assert.deepEqual([r.results[0].ok, r.conflicts.length], [true, 0]);
});

test("merge: swapping two names steps one aside", () => {
  const r = run(
    [
      rec("a", [[...MGR, "A"], "Module", "return 'a'\n"], [[...MGR, "B"], "Module", "return 'a'\n"]),
      rec("b", [[...MGR, "B"], "Module", "return 'b'\n"], [[...MGR, "A"], "Module", "return 'b'\n"]),
    ],
    { "ServerScriptService/Modules/Managers/A.luau": "return 'a'\n", "ServerScriptService/Modules/Managers/B.luau": "return 'b'\n" },
  );
  assert.deepEqual(r.results.map((x) => x.ok), [true, true]);
  assert.equal(r.read("ServerScriptService/Modules/Managers/A.luau"), "return 'b'\n");
  assert.equal(r.read("ServerScriptService/Modules/Managers/B.luau"), "return 'a'\n");
  assert.deepEqual(fs.readdirSync(path.join(r.tree, "ServerScriptService/Modules/Managers")).filter((n) => n.startsWith("~")), []);
});

test("merge: a folder replaced by a script of the same name", () => {
  const r = run([
    rec("f", [[...SHARED, "Config"], "Folder"], null),
    rec("c", [[...SHARED, "Config", "PartyConfig"], "Module", "return { size = 4 }\n"], [[...SHARED, "Config2", "PartyConfig"], "Module", "return { size = 4 }\n"]),
    rec("n", null, [[...SHARED, "Config"], "Module", "return 'now a module'\n"]),
    rec("n2", null, [[...SHARED, "Config2"], "Folder"]),
  ]);
  assert.deepEqual(r.results.map((x) => x.ok), [true, true, true, true]);
  assert.equal(r.read("ReplicatedStorage/Modules/Shared/Config.luau"), "return 'now a module'\n");
  assert.equal(r.read("ReplicatedStorage/Modules/Shared/Config2/PartyConfig.luau"), "return { size = 4 }\n");
  assert.equal(fs.existsSync(path.join(r.tree, "ReplicatedStorage/Modules/Shared/Config")), false);
});

test("merge: a baseline observed at load carries its source instead of a hash", () => {
  const r = run([rec("a", [[...MGR, "PartyManager"], "Module", "return 'party'\n"], [[...MGR, "PartyManager"], "Module", "return 'mine'\n"], { baseBySource: true })]);
  assert.equal(r.results[0].ok, true);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager.luau"), "return 'mine'\n");
});

test("merge: a kind change renames the suffix", () => {
  const r = run([rec("a", [["ServerScriptService", "Server"], "Server", "print('server')\n"], [["ServerScriptService", "Server"], "Legacy", "print('server')\n"])]);
  assert.equal(r.results[0].ok, true);
  assert.equal(r.read("ServerScriptService/Server.legacy.luau"), "print('server')\n");
  assert.equal(r.read("ServerScriptService/Server.server.luau"), null);
});

test("merge: removing a folder that holds files Studio does not know is a conflict", () => {
  const r = run([rec("f", [MGR, "Folder"], null)]);
  assert.equal(r.results[0].conflict, true);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager.luau"), "return 'party'\n");
});

test("merge: a name that cannot be a file freezes the disk, even when the plugin did not flag it", () => {
  const r = run([rec("a", [[...MGR, "PartyManager"], "Module", "return 'party'\n"], [[...MGR, "Party/Manager"], "Module", "return 'party'\n"])]);
  assert.deepEqual([r.results[0].ok, r.results[0].frozen], [true, true]);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager.luau"), "return 'party'\n");
});

test("merge: a duplicate name freezes the disk", () => {
  const r = run([rec("a", [[...MGR, "PartyManager"], "Module", "return 'party'\n"], [[...MGR, "PartyManager"], "Module", "return 'x'\n"], { blocked: "duplicate" })]);
  assert.deepEqual([r.results[0].ok, r.results[0].frozen], [true, true]);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager.luau"), "return 'party'\n");
});

test("merge: a root is never removed by Studio", () => {
  const r = run([rec("r", [["ServerScriptService", "Server"], "Server", "print('server')\n"], null)]);
  assert.equal(r.results[0].conflict, true);
  assert.equal(r.read("ServerScriptService/Server.server.luau"), "print('server')\n");
});

test("merge: a folder Studio creates gets a .gitkeep", () => {
  const r = run([rec("f", null, [[...MOD, "Classes"], "Folder"])]);
  assert.equal(r.results[0].ok, true);
  assert.equal(r.read("ServerScriptService/Modules/Classes/.gitkeep"), GITKEEP_TEXT);
});

test("merge: removing an instance whose agreed name was blocked is a plain no-op", () => {
  const record: StudioRecord = { id: "x", base: { path: [...MGR, "Party:Manager"], kind: "Module", hash: "h", blocked: "name" }, now: null };
  const r = run([record]);
  assert.deepEqual([r.results[0].ok, r.results[0].frozen, r.results[0].conflict], [true, undefined, undefined]);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager.luau"), "return 'party'\n");
});

test("merge: B3 a folder created together with a child gets no .gitkeep", () => {
  const r = run([rec("f", null, [[...MOD, "Classes"], "Folder"]), rec("c", null, [[...MOD, "Classes", "Party"], "Module", "return 1\n"])]);
  assert.deepEqual(r.results.map((x) => x.ok), [true, true]);
  assert.deepEqual(fs.readdirSync(path.join(r.tree, "ServerScriptService/Modules/Classes")), ["Party.luau"]);
});

test("merge: B3 Tether's .gitkeep goes when the folder gains a file; a dev's own .gitkeep stays", () => {
  const first = run([rec("f", null, [[...MOD, "Classes"], "Folder"])]);
  assert.equal(first.read("ServerScriptService/Modules/Classes/.gitkeep"), GITKEEP_TEXT);
  const disk = new Scanner().scanPlace(first.place);
  applyRecords(first.place.roots, disk, [rec("c", null, [[...MOD, "Classes", "Party"], "Module", "return 1\n"])], "lf");
  assert.deepEqual(fs.readdirSync(path.join(first.tree, "ServerScriptService/Modules/Classes")), ["Party.luau"]);

  const mine = run([rec("c", null, [[...MGR, "Run"], "Module", "return 2\n"])]); // Managers holds the dev's own empty .gitkeep
  assert.equal(mine.read("ServerScriptService/Modules/Managers/.gitkeep"), "");
});

test("merge: B3 a folder emptied by a Studio removal gets Tether's .gitkeep", () => {
  const r = run([rec("s", [[...SHARED, "Config", "PartyConfig"], "Module", "return { size = 4 }\n"], null)]);
  assert.equal(r.results[0].ok, true);
  assert.equal(r.read("ReplicatedStorage/Modules/Shared/Config/.gitkeep"), GITKEEP_TEXT);
});

test("merge: B1 a locked file waits on its own; every other record is written", () => {
  const { place, tree } = tempCheckout();
  baseTree(tree);
  const locked = path.join(tree, "ServerScriptService/Modules/Managers/PartyManager.luau");
  fs.chmodSync(locked, 0o444);
  try {
    const disk = new Scanner().scanPlace(place);
    const out = applyRecords(place.roots, disk, [
      rec("a", [[...MGR, "PartyManager"], "Module", "return 'party'\n"], [[...MGR, "PartyManager"], "Module", "return 'locked edit'\n"]),
      rec("b", [[...SHARED, "Config", "PartyConfig"], "Module", "return { size = 4 }\n"], [[...SHARED, "Config", "PartyConfig"], "Module", "return { size = 9 }\n"]),
      rec("c", null, [[...MGR, "NewManager"], "Module", "return 'new'\n"]),
    ], "lf");
    assert.deepEqual(out.results.map((x) => [x.ok, !!x.retry, !!x.written]), [[false, true, false], [true, false, true], [true, false, true]]);
    assert.equal(out.retried, 1);
    assert.equal(fs.readFileSync(path.join(tree, "ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau"), "utf8"), "return { size = 9 }\n");
    assert.equal(fs.readFileSync(path.join(tree, "ServerScriptService/Modules/Managers/NewManager.luau"), "utf8"), "return 'new'\n");
  } finally {
    fs.chmodSync(locked, 0o666);
  }
});

test("merge: a file's UTF-8 BOM is kept when Studio's edit is written", () => {
  const r = run([rec("a", [[...MGR, "PartyManager"], "Module", "return 'party'\n"], [[...MGR, "PartyManager"], "Module", "return 'v2'\n"])], {
    "ServerScriptService/Modules/Managers/PartyManager.luau": "\ufeffreturn 'party'\n",
  });
  assert.equal(r.results[0].ok, true);
  assert.equal(r.read("ServerScriptService/Modules/Managers/PartyManager.luau"), "\ufeffreturn 'v2'\n");
});
