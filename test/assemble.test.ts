// tether assemble: a ref's tree written one way into a never-sync place, through a single-use ticket.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { buildTree, describeAssemble, printSummary, resolveCommit, runAssemble, treeProblems, type AssembleOptions } from "../src/assemble.ts";
import { parseConfig, type Config } from "../src/config.ts";
import { Logger } from "../src/log.ts";
import { Scanner } from "../src/scan.ts";
import { FakeStudio, Inst } from "./fakeStudio.ts";
import { baseTree, diffMaps, MAIN_ID, PLACE_ID, renderDisk, savedPlace, startDaemon, until, writeFiles } from "./helpers.ts";

const TMP_ROOT = process.env.TETHER_TEST_TMP ?? path.join(os.tmpdir(), "tether-tests");
const STAMP = { instance: "ServerScriptService", attribute: "AssembledCommit" };

function git(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

/** A git checkout with two commits of the place's tree (v1, v2) and uncommitted edits on top. */
function repo(): { dir: string; config: Config; tree: string; v1: string; v2: string } {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "asm-"));
  const raw = {
    tether: 1,
    neverSync: [MAIN_ID],
    places: {
      lobby: {
        placeIds: [PLACE_ID],
        assembleInto: [MAIN_ID],
        assembleStamp: STAMP,
        tree: "place-src/lobby",
        roots: {
          "ServerScriptService.Server": "ServerScriptService",
          "ServerScriptService.Modules": "ServerScriptService",
          "ReplicatedStorage.Modules": "ReplicatedStorage",
          "StarterPlayer.StarterPlayerScripts.Client": "StarterPlayerScripts",
        },
      },
    },
  };
  fs.writeFileSync(path.join(dir, "tether.json"), JSON.stringify(raw, null, 2));
  git(dir, "init", "-q");
  git(dir, "config", "core.autocrlf", "false");
  const tree = path.join(dir, "place-src", "lobby");
  baseTree(tree);
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "v1");
  const v1 = git(dir, "rev-parse", "HEAD");
  writeFiles(tree, {
    "ServerScriptService/Modules/Managers/PartyManager.luau": null,
    "ServerScriptService/Modules/Managers/LobbyManager.luau": "return 'party'\n", // a rename
    "ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau": "return { size = 8 }\n",
    "ReplicatedStorage/Modules/Shared/Config/RunConfig.luau": "return { laps = 3 }\n",
  });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "v2");
  const v2 = git(dir, "rev-parse", "HEAD");
  writeFiles(tree, { "ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau": "return { size = 99 } -- uncommitted\n" });
  return { dir, config: parseConfig(raw, dir, { places: { lobby: [PLACE_ID] } }), tree, v1, v2 };
}

/** Main as it was saved: the v1 scripts, plus a script git never had, a folder holding a Part, and a stamp. */
function staleMain(stamp?: string): FakeStudio {
  const studio = new FakeStudio();
  savedPlace(studio);
  studio.add("ServerScriptService.Modules.Managers", "Module", "Orphan", "return 'not in git'\n");
  const units = studio.add("ReplicatedStorage.Modules", "Folder", "Units");
  new Inst("Part", "Wall").setParent(units);
  studio.add("ReplicatedStorage.Modules.Units", "Module", "UnitScript", "return 'unit'\n");
  if (stamp) studio.find("ServerScriptService").attributes.AssembledCommit = stamp;
  studio.placeId = MAIN_ID;
  return studio;
}

function assemble(config: Config, ref: string, studio: FakeStudio | null, extra: Partial<AssembleOptions> = {}) {
  const lines: string[] = [];
  return {
    lines,
    done: runAssemble({
      config,
      placeKey: "lobby",
      ref,
      log: new Logger("warn", false),
      print: (l) => lines.push(l),
      port: 0,
      waitMs: 10000,
      onListening: (port) => {
        if (studio) void studio.discover(port);
      },
      ...extra,
    }),
  };
}

function treeOf(config: Config, ref: string) {
  const commit = resolveCommit(config.checkout, ref);
  const spec = buildTree(config.checkout, commit, config.places[0], fs.mkdtempSync(path.join(TMP_ROOT, "built-")));
  return { spec, disk: new Scanner().scanPlace(spec) };
}

test("assemble: the tree comes from the ref's objects, not the working tree, and the working tree is untouched", () => {
  const { config, v1 } = repo();
  const statusBefore = git(config.checkout, "status", "--porcelain");
  const { spec, disk } = treeOf(config, v1);
  const files = renderDisk(spec, disk);
  assert.equal(files.get("replicatedstorage/modules/shared/config/partyconfig"), "Module:return { size = 4 }\n");
  assert.equal(files.has("serverscriptservice/modules/managers/partymanager"), true);
  assert.equal(files.has("serverscriptservice/modules/managers/lobbymanager"), false);
  assert.deepEqual(treeProblems(spec, disk), []);
  assert.equal(git(config.checkout, "status", "--porcelain"), statusBefore);
});

test("assemble: a ref that is not a commit is refused", () => {
  const { config } = repo();
  assert.throws(() => resolveCommit(config.checkout, "no-such-branch"), /does not name a commit/);
  assert.throws(() => resolveCommit(config.checkout, git(config.checkout, "rev-parse", "HEAD^{tree}")), /does not name a commit/);
  assert.throws(() => resolveCommit(config.checkout, "--upload-pack=x"), /not a ref/);
});

test("assemble: a tree with a blocked name or a missing root is refused before any ticket opens", async () => {
  const { config, dir, tree } = repo();
  writeFiles(tree, { "ServerScriptService/Modules/Managers/LobbyManager/init.luau": "return 'clash'\n" });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "clash");
  const run = assemble(config, "HEAD", null);
  const result = await run.done;
  assert.equal(result.code, 1);
  assert.ok(run.lines.some((l) => l.includes("LobbyManager")), run.lines.join("\n"));
  assert.ok(!run.lines.some((l) => l.startsWith("Ticket open")));

  writeFiles(tree, { "StarterPlayerScripts": null });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "no root");
  const lines: string[] = [];
  assert.equal(describeAssemble(config, "lobby", "HEAD", (l) => lines.push(l)), 1);
  assert.ok(lines.some((l) => l.includes("StarterPlayer.StarterPlayerScripts.Client: missing in the tree")));
});

test("assemble: without --yes it prints the plan and writes nothing", () => {
  const { config, v2 } = repo();
  const lines: string[] = [];
  assert.equal(describeAssemble(config, "lobby", "HEAD", (l) => lines.push(l)), 0);
  assert.ok(lines[0].includes(v2));
  assert.ok(lines.some((l) => l.includes(`into place ${MAIN_ID}`)));
  assert.ok(lines.some((l) => l.includes("stamps ServerScriptService.AssembledCommit")));
});

test("assemble: config requires assembleInto places to be in neverSync and the stamp outside the roots", () => {
  const base = { tether: 1, neverSync: [MAIN_ID], places: { a: { tree: "t", roots: { "ServerScriptService.Server": "S" } } } } as any;
  assert.throws(() => parseConfig({ ...base, neverSync: [], places: { a: { ...base.places.a, assembleInto: [MAIN_ID] } } }, "C:\\x"), /must also be in neverSync/);
  assert.throws(() => parseConfig({ ...base, places: { a: { ...base.places.a, assembleInto: [MAIN_ID], assembleStamp: { instance: "ServerScriptService.Server.Inner", attribute: "A" } } } }, "C:\\x"), /inside root/);
});

test("assemble: a stale Main becomes the ref's tree: moves kept, extras backed up and removed, foreign content quarantined, verified, stamped", async () => {
  const { config, v1, v2 } = repo();
  const statusBefore = git(config.checkout, "status", "--porcelain");
  const studio = staleMain(v1);
  const party = studio.find("ServerScriptService.Modules.Managers.PartyManager");
  const run = assemble(config, "HEAD", studio, { forwardOnly: true });
  const { code, summary } = await run.done;
  assert.equal(code, 0, run.lines.join("\n") + JSON.stringify(summary));
  await until(() => studio.recording !== "open", 5000, "the plugin to take done");
  const { spec, disk } = treeOf(config, v2);
  studio.setRoots(spec.roots.map((r) => ({ key: r.key, path: r.path, container: r.container }))); // to render
  assert.deepEqual(diffMaps(renderDisk(spec, disk), studio.render()), []);
  assert.equal(studio.find("ServerScriptService.Modules.Managers.LobbyManager"), party, "the git rename kept the instance");
  assert.equal(studio.tryFind("ServerScriptService.Modules.Managers.Orphan"), undefined);
  assert.equal(studio.find("ServerStorage.TetherQuarantine.Units").children.some((c) => c.name === "Wall"), true);
  assert.equal(studio.find("ServerScriptService").attributes.AssembledCommit, v2);
  assert.equal(studio.recording, "committed");
  assert.ok(studio.closed, "the plugin dropped the session");
  assert.equal(summary!.verified.ok, summary!.verified.total);
  assert.equal(summary!.moved, 1);
  assert.equal(summary!.quarantined, 1);
  assert.ok(summary!.removed >= 1 && summary!.backedUp >= 2);
  const saved = fs.readdirSync(summary!.backupDir!, { recursive: true }).map(String);
  assert.ok(saved.some((f) => f.endsWith("Orphan.luau")));
  assert.equal(git(config.checkout, "status", "--porcelain"), statusBefore, "the working tree is untouched");
  assert.ok(studio.log.some((l) => l.includes(`Assembling ${v2.slice(0, 12)}`)));
  // Single use: the ticket is gone with the command
  const again = new FakeStudio();
  again.placeId = MAIN_ID;
  savedPlace(again);
  assert.equal(await again.discover(Number(run.lines.find((l) => l.startsWith("Ticket open"))!.match(/:(\d+):/)![1])), false);
});

test("assemble: the ticket is single use, for the configured place only, and the live daemon never claims that place", async () => {
  const { config } = repo();
  const daemon = await startDaemon(config);
  let port = 0;
  const first = staleMain();
  try {
    assert.equal((await hello(daemon.port, MAIN_ID)).claims, false, "the sync daemon never claims a never-sync place");
    const run = assemble(config, "HEAD", null, { onListening: (p) => (port = p) });
    await until(() => port !== 0, 5000, "the ticket");
    assert.equal((await hello(port, PLACE_ID)).claims, false, "a place outside assembleInto");
    assert.equal(await refused(port, "lobby", PLACE_ID), true);
    const h = await hello(port, MAIN_ID);
    assert.deepEqual([h.claims, h.mode], [true, "assemble"]);
    assert.equal(await first.discover(port), true);
    assert.equal(await refused(port, "lobby", MAIN_ID), true, "a second Studio");
    assert.equal((await run.done).code, 0);
  } finally {
    first.disconnect();
    await daemon.stop();
  }
});

test("assemble: an expired ticket writes nothing and refuses the place", async () => {
  const { config } = repo();
  let port = 0;
  const run = assemble(config, "HEAD", null, { waitMs: 400, onListening: (p) => (port = p) });
  await until(() => port !== 0, 5000, "the ticket");
  const result = await run.done;
  assert.equal(result.code, 1);
  assert.ok(run.lines.some((l) => l.includes("ticket expired")));
  const studio = staleMain();
  assert.equal(await studio.discover(port), false);
});

test("assemble: one way: a Studio change during it never reaches disk, and a mismatch fails, undoes and does not stamp", async () => {
  const { config, tree, v1 } = repo();
  const before = fs.readFileSync(path.join(tree, "ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau"), "utf8");
  const studio = staleMain(v1);
  studio.options.assembleSendsChanges = true;
  studio.options.assembleTamper = (s) => {
    s.find("ReplicatedStorage.Modules.Shared.Config.PartyConfig").source = "return 'edited during the assemble'\n";
  };
  const run = assemble(config, "HEAD", studio);
  const { code, summary } = await run.done;
  assert.equal(code, 1);
  await until(() => studio.recording !== "open", 5000, "the plugin to take done");
  assert.ok(summary!.mismatches.some((m) => m.startsWith("ReplicatedStorage.Modules.Shared.Config.PartyConfig")), summary!.mismatches.join("\n"));
  assert.equal(summary!.verified.ok, summary!.verified.total - 1);
  assert.equal(studio.recording, "cancelled");
  assert.equal(studio.find("ServerScriptService").attributes.AssembledCommit, v1, "no stamp");
  assert.equal(fs.readFileSync(path.join(tree, "ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau"), "utf8"), before);
  assert.equal(fs.existsSync(path.join(tree, "ServerScriptService/Modules/Sneaky.luau")), false);
});

test("assemble: --expect-stamp and --forward-only refuse before any op", async () => {
  const { config, v1, v2 } = repo();
  const wrong = staleMain(v1);
  const r1 = assemble(config, "HEAD", wrong, { expectStamp: v2.slice(0, 10) });
  assert.equal((await r1.done).code, 1);
  assert.ok(r1.lines.some((l) => l.includes("nothing was written")));
  assert.ok(wrong.tryFind("ServerScriptService.Modules.Managers.Orphan"), "Studio untouched");

  const ahead = staleMain(v2);
  const r2 = assemble(config, v1, ahead, { forwardOnly: true });
  assert.equal((await r2.done).code, 1);
  assert.ok(r2.lines.some((l) => l.includes("backwards or sideways")));
  assert.equal(ahead.find("ServerScriptService").attributes.AssembledCommit, v2);

  const fresh = staleMain();
  const r3 = assemble(config, "HEAD", fresh, { expectStamp: "none", forwardOnly: true });
  assert.equal((await r3.done).code, 0, r3.lines.join("\n"));
  await until(() => fresh.recording !== "open", 5000, "the plugin to take done");

  // A repeat at the same commit changes nothing, and says so rather than "did not confirm"
  const r4 = assemble(config, "HEAD", fresh, { forwardOnly: true });
  const four = await r4.done;
  assert.equal(four.code, 0, r4.lines.join("\n"));
  assert.equal(four.summary!.written + four.summary!.removed + four.summary!.moved, 0);
  assert.equal(four.summary!.unchanged, true);
  const printed: string[] = [];
  printSummary(four.summary!, (l) => printed.push(l));
  assert.ok(printed.some((l) => l.includes("Studio:      nothing applied")), printed.join("\n"));
  await until(() => fresh.recording !== "open", 5000, "the plugin to take done");

  // Scripts already matching but an older stamp: only the stamp moves, and Studio must confirm keeping it
  fresh.find("ServerScriptService").attributes.AssembledCommit = v1;
  const r5 = assemble(config, "HEAD", fresh, { forwardOnly: true });
  const five = await r5.done;
  assert.equal(five.code, 0, r5.lines.join("\n"));
  assert.equal(five.summary!.written, 0);
  assert.equal(five.summary!.committed, true);
  assert.equal(fresh.find("ServerScriptService").attributes.AssembledCommit, v2);
});

function hello(port: number, placeId: number): Promise<any> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: `/tether/hello?placeId=${placeId}` }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve(JSON.parse(text)));
      })
      .on("error", reject);
  });
}

function refused(port: number, place: string, placeId: number): Promise<boolean> {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/tether/ws?place=${place}&placeId=${placeId}`);
    ws.on("open", () => {
      ws.close();
      resolve(false);
    });
    ws.on("error", () => resolve(true));
  });
}


test("assemble M1/M2: an old plugin, or one without an undo recording, gets no op", async () => {
  const { config, v1 } = repo();
  for (const option of ["assembleOldPlugin", "assembleNoUndo"] as const) {
    const studio = staleMain(v1);
    studio.options[option] = true;
    const run = assemble(config, "HEAD", studio);
    const { code, summary } = await run.done;
    assert.equal(code, 1, option);
    assert.ok(studio.tryFind("ServerScriptService.Modules.Managers.Orphan"), `${option}: nothing applied`);
    assert.equal(summary!.undone, false, `${option}: never claims an undo that did not happen`);
    assert.ok(run.lines.some((l) => l.includes(option === "assembleOldPlugin" ? "does not know assemble" : "undo recording")), run.lines.join("\n"));
  }
});

test("assemble S1: success is claimed only once Studio confirms it kept the assemble", async () => {
  const { config, v1 } = repo();
  const studio = staleMain(v1);
  studio.options.assembleSilentDone = true;
  const run = assemble(config, "HEAD", studio, { confirmMs: 500 });
  const { code, summary } = await run.done;
  assert.equal(code, 1);
  assert.equal(summary!.committed, false);
  assert.ok(run.lines.some((l) => l.includes("did not confirm") || l.includes("without confirming")), run.lines.join("\n"));
});

test("assemble: a restore step that failed is not reported as taken back", async () => {
  const { config, v1 } = repo();
  const studio = staleMain(v1);
  studio.options.assembleRestoreFails = 2;
  studio.options.assembleTamper = (s) => {
    s.find("ReplicatedStorage.Modules.Shared.Config.PartyConfig").source = "return 'tampered'\n";
  };
  const run = assemble(config, "HEAD", studio);
  const { code, summary } = await run.done;
  assert.equal(code, 1);
  assert.equal(summary!.undone, false);
  assert.ok(run.lines.some((l) => l.includes("2 restore step(s) failed")), run.lines.join("\n"));
});

test("assemble: a failed verification is undone in Studio, and the summary says so only because Studio confirmed it", async () => {
  const { config, v1 } = repo();
  const studio = staleMain(v1);
  const before = studio.render();
  studio.options.assembleTamper = (s) => {
    s.find("ReplicatedStorage.Modules.Shared.Config.PartyConfig").source = "return 'tampered'\n";
  };
  const run = assemble(config, "HEAD", studio);
  const { code, summary } = await run.done;
  assert.equal(code, 1);
  assert.equal(summary!.undone, true);
  await until(() => studio.recording === "cancelled", 5000, "the cancel");
  assert.deepEqual(diffMaps(before, studio.render()), [], "the place is as it was");
  assert.ok(studio.tryFind("ServerScriptService.Modules.Managers.Orphan"));
});

test("assemble S2: a script inside a non-synced instance in a root is a mismatch, or a warning with allowHidden", async () => {
  const { config, v1 } = repo();
  for (const allowHidden of [false, true]) {
    const studio = staleMain(v1);
    const model = new Inst("Part", "Rig");
    model.setParent(studio.find("ServerScriptService.Modules.Managers"));
    const hidden = new Inst("ModuleScript", "Hidden");
    hidden.setParent(model);
    const run = assemble(config, "HEAD", studio, { allowHidden });
    const { code, summary } = await run.done;
    const flagged = [...summary!.mismatches, ...summary!.warnings].some((m) => m.startsWith("ServerScriptService.Modules.Managers.Rig.Hidden"));
    assert.ok(flagged, JSON.stringify(summary));
    assert.equal(code, allowHidden ? 0 : 1);
  }
});

test("assemble: blocked names in Studio's roots, a missing stamp holder, or a stamp that is not a commit id refuse before any op", async () => {
  const { config, v1 } = repo();
  const dup = staleMain(v1);
  dup.add("ServerScriptService.Modules.Managers", "Module", "PartyManager", "return 'copy'\n");
  const r1 = assemble(config, "HEAD", dup);
  assert.equal((await r1.done).code, 1);
  assert.ok(r1.lines.some((l) => l.includes("cannot sync")), r1.lines.join("\n"));
  assert.ok(dup.tryFind("ServerScriptService.Modules.Managers.Orphan"));

  const noHolder = staleMain(v1);
  const holder = noHolder.find("ServerScriptService");
  holder.name = "Elsewhere"; // the stamp's instance cannot be found
  const r2 = assemble(config, "HEAD", noHolder);
  assert.equal((await r2.done).code, 1);
  assert.ok(r2.lines.some((l) => l.includes("is missing in Studio")), r2.lines.join("\n"));

  const odd = staleMain("not-a-commit; rm -rf /");
  const r3 = assemble(config, "HEAD", odd, { forwardOnly: true });
  assert.equal((await r3.done).code, 1);
  assert.ok(r3.lines.some((l) => l.includes("not a full commit id")));
});

test("assemble S4: a place whose tree is the checkout root builds", () => {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "asm-root-"));
  git(dir, "init", "-q");
  writeFiles(dir, { "ServerScriptService/Server.server.luau": "print(1)\n", "README.md": "x\n" });
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "root tree");
  const config = parseConfig({ tether: 1, neverSync: [MAIN_ID], places: { p: { tree: ".", assembleInto: [MAIN_ID], roots: { "ServerScriptService.Server": "ServerScriptService" } } } }, dir, null);
  const spec = buildTree(dir, resolveCommit(dir, "HEAD"), config.places[0], fs.mkdtempSync(path.join(TMP_ROOT, "built-")));
  assert.deepEqual([...renderDisk(spec).entries()], [["serverscriptservice/server", "Server:print(1)\n"]]);
});
