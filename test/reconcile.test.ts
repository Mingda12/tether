import assert from "node:assert/strict";
import { test } from "node:test";
import { applyOpsToImage, type Image, type Op } from "../src/protocol.ts";
import { reconcile } from "../src/reconcile.ts";
import { Scanner } from "../src/scan.ts";
import { baseTree, diffMaps, image, renderDisk, renderImage, tempCheckout, writeFiles, type Spec } from "./helpers.ts";

const F = (children: Record<string, Spec | Spec[]> = {}, extra: Partial<Spec> = {}): Spec => ({ kind: "Folder", children, ...extra });
const M = (source: string, children?: Record<string, Spec | Spec[]>): Spec => ({ kind: "Module", source, children });

/** The Studio image that matches baseTree(). */
function baseStudio(overrides: (roots: Record<string, Spec>) => void = () => {}): Image {
  const roots: Record<string, Spec> = {
    "ServerScriptService.Server": { kind: "Server", source: "print('server')\n" },
    "ServerScriptService.Modules": F({ Managers: F({ PartyManager: M("return 'party'\n") }) }),
    "ReplicatedStorage.Modules": F({
      Shared: F({
        Config: F({ PartyConfig: M("return { size = 4 }\n") }),
        Packages: F({ Packet: M("return 'packet'\n", { Signal: M("return 'signal'\n") }) }),
      }),
    }),
    "StarterPlayer.StarterPlayerScripts.Client": { kind: "Local", source: "print('client')\n" },
  };
  overrides(roots);
  return image(roots);
}

interface Case {
  name: string;
  disk?: Record<string, string | null>;
  studio?: (roots: Record<string, Spec>) => void;
  expect: (ops: Op[], warnings: string[], backups: number) => void;
  converges?: boolean;
}

const count = (ops: Op[], kind: Op["op"]) => ops.filter((o) => o.op === kind).length;

const cases: Case[] = [
  {
    name: "identical sides produce nothing",
    expect: (ops) => assert.equal(ops.length, 0),
  },
  {
    name: "a git rename is a move, not a delete and a create",
    disk: {
      "ServerScriptService/Modules/Managers/PartyManager.luau": null,
      "ServerScriptService/Modules/Managers/LobbyManager.luau": "return 'party'\n",
    },
    expect: (ops) => {
      assert.equal(ops.length, 1);
      assert.deepEqual({ op: ops[0].op, name: (ops[0] as any).name }, { op: "move", name: "LobbyManager" });
    },
  },
  {
    name: "a git move across roots keeps the instance",
    disk: {
      "ServerScriptService/Modules/Managers/PartyManager.luau": null,
      "ReplicatedStorage/Modules/Shared/PartyManager.luau": "return 'party'\n",
    },
    expect: (ops) => assert.deepEqual(ops.map((o) => o.op), ["move"]),
  },
  {
    name: "a git delete removes the script, backed up",
    disk: { "ServerScriptService/Modules/Managers/PartyManager.luau": null },
    expect: (ops, _w, backups) => {
      assert.deepEqual(ops.map((o) => o.op), ["delete"]);
      assert.equal(backups, 1);
    },
  },
  {
    name: "a suffix change is a kind change that keeps the instance",
    disk: {
      "ServerScriptService/Modules/Managers/PartyManager.luau": null,
      "ServerScriptService/Modules/Managers/PartyManager.server.luau": "return 'party'\n",
    },
    expect: (ops) => {
      assert.deepEqual(ops.map((o) => o.op), ["setKind"]);
      assert.equal((ops[0] as any).kind, "Server");
    },
  },
  {
    name: "a .client.luau file is a Script with RunContext Client, not a LocalScript",
    disk: { "StarterPlayerScripts/Client.local.luau": null, "StarterPlayerScripts/Client.client.luau": "print('client')\n" },
    expect: (ops) => assert.deepEqual(ops.map((o) => [o.op, (o as any).kind]), [["setKind", "Client"]]),
  },
  {
    name: "duplicate sibling names in Studio are left alone on both sides, with a warning",
    disk: { "ServerScriptService/Modules/Managers/PartyManager.luau": "return 'changed on disk'\n" },
    studio: (r) => {
      (r["ServerScriptService.Modules"].children!.Managers as Spec).children!.PartyManager = [
        M("return 'party'\n"),
        M("return 'copy'\n"),
      ];
    },
    expect: (ops, warnings) => {
      assert.equal(ops.length, 0);
      assert.ok(warnings.some((w) => w.includes("PartyManager") && w.includes("share this name")));
    },
    converges: false,
  },
  {
    name: "a folder holding non-synced children is quarantined, never destroyed",
    disk: { "ServerScriptService/Modules/Managers": null },
    studio: (r) => {
      (r["ServerScriptService.Modules"].children!.Managers as Spec).foreign = true;
    },
    expect: (ops, _w, backups) => {
      assert.deepEqual(ops.map((o) => o.op), ["quarantine"]);
      assert.equal(backups, 1);
    },
  },
  {
    name: "a folder of packages that git cannot carry is left alone",
    studio: (r) => {
      r["ReplicatedStorage.Modules"].children!.Units = F({}, { foreign: true });
    },
    expect: (ops) => assert.equal(ops.length, 0),
    converges: false,
  },
  {
    name: "CRLF on disk against LF in Studio is no change",
    disk: {
      "ServerScriptService/Server.server.luau": "print('server')\r\n",
      "ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau": "﻿return { size = 4 }\r\n",
    },
    expect: (ops) => assert.equal(ops.length, 0),
  },
  {
    name: "init-folder scripts pair with a script that has children",
    disk: { "ReplicatedStorage/Modules/Shared/Packages/Packet/init.luau": "return 'packet v2'\n" },
    expect: (ops) => {
      assert.deepEqual(ops.map((o) => o.op), ["setSource"]);
      assert.equal((ops[0] as any).source, "return 'packet v2'\n");
    },
  },
  {
    name: "a renamed folder moves as one, keeping its instance",
    disk: {
      "ReplicatedStorage/Modules/Shared/Config": null,
      "ReplicatedStorage/Modules/Shared/Settings/PartyConfig.luau": "return { size = 4 }\n",
    },
    expect: (ops) => assert.deepEqual(ops.map((o) => [o.op, (o as any).name]), [["move", "Settings"]]),
  },
  {
    name: "an empty Studio subfolder does not stop a renamed folder from moving",
    disk: {
      "ReplicatedStorage/Modules/Shared/Config": null,
      "ReplicatedStorage/Modules/Shared/Settings/PartyConfig.luau": "return { size = 4 }\n",
    },
    studio: (r) => {
      const shared = (r["ReplicatedStorage.Modules"].children!.Shared as Spec).children!;
      (shared.Config as Spec).children!.Empty = F();
    },
    expect: (ops) => assert.deepEqual(ops.map((o) => [o.op, (o as any).name ?? ""]), [["move", "Settings"], ["delete", ""]]),
  },
  {
    name: "a root missing on disk is never treated as 'delete everything'",
    disk: { "ReplicatedStorage/Modules": null },
    expect: (ops, warnings) => {
      assert.equal(ops.length, 0);
      assert.ok(warnings.some((w) => w.startsWith("ReplicatedStorage.Modules: missing on disk")));
    },
    converges: false,
  },
  {
    name: "two disk entries for one name are blocked",
    disk: { "ServerScriptService/Modules/Managers/PartyManager/init.luau": "return 'other'\n" },
    expect: (ops, warnings) => {
      assert.equal(ops.length, 0);
      assert.ok(warnings.some((w) => w.includes("PartyManager")));
    },
    converges: false,
  },
  {
    name: "a .gitkeep directory pairs with an empty Studio folder and creates none",
    disk: { "ServerScriptService/Modules/Classes/.gitkeep": "" },
    studio: (r) => {
      r["ServerScriptService.Modules"].children!.Data = F();
    },
    expect: (ops) => assert.deepEqual(ops.map((o) => o.op), ["delete"]), // Data has no directory at all
  },
  {
    name: "a missing Studio root is created under its container",
    studio: (r) => {
      delete r["StarterPlayer.StarterPlayerScripts.Client"];
    },
    expect: (ops) => {
      assert.equal(ops.length, 1);
      assert.deepEqual((ops[0] as any).container, ["StarterPlayer", "StarterPlayerScripts"]);
    },
  },
  {
    name: "a case-only rename on disk renames the instance",
    disk: {
      "ServerScriptService/Modules/Managers/PartyManager.luau": null,
      "ServerScriptService/Modules/Managers/partyManager.luau": "return 'party'\n",
    },
    expect: (ops) => assert.deepEqual(ops.map((o) => [o.op, (o as any).name]), [["move", "partyManager"]]),
  },
  {
    name: "identical scripts are not guessed as moves",
    disk: {
      "ServerScriptService/Modules/Managers/A.luau": "return {}\n",
      "ServerScriptService/Modules/Managers/B.luau": "return {}\n",
    },
    studio: (r) => {
      const managers = r["ServerScriptService.Modules"].children!.Managers as Spec;
      managers.children!.C = M("return {}\n");
      managers.children!.D = M("return {}\n");
    },
    expect: (ops) => {
      assert.equal(count(ops, "move"), 0);
      assert.equal(count(ops, "create"), 2);
      assert.equal(count(ops, "delete"), 2);
    },
  },
  {
    name: "a 200-file checkout is one ordered batch, parents first",
    disk: Object.fromEntries(Array.from({ length: 200 }, (_, i) => [`ReplicatedStorage/Modules/Gen/G${i % 10}/Mod${i}.luau`, `return ${i}\n`])),
    expect: (ops) => {
      assert.equal(count(ops, "create"), 211);
      const created = new Set<string>();
      for (const op of ops) {
        if (op.op !== "create") continue;
        if (op.parentId?.startsWith("d")) assert.ok(created.has(op.parentId), "parent created first");
        created.add(op.id);
      }
    },
  },
];

for (const c of cases) {
  test(`reconcile: ${c.name}`, () => {
    const { place, tree } = tempCheckout();
    baseTree(tree);
    if (c.disk) writeFiles(tree, c.disk);
    const disk = new Scanner().scanPlace(place);
    const img = baseStudio(c.studio);
    let n = 0;
    const result = reconcile(place.roots, disk, img, () => `d${++n}`);
    c.expect(result.ops, result.warnings, result.backups.length);
    applyOpsToImage(img, result.ops);
    const again = reconcile(place.roots, disk, img, () => `d${++n}`);
    assert.equal(again.ops.length, 0, "a second reconcile is empty");
    if (c.converges !== false) assert.deepEqual(diffMaps(renderDisk(place, disk), renderImage(place, img)), []);
  });
}
