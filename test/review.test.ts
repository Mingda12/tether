// Regression cases: locked files, resync windows, frozen names, the guard, locks and pruning.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { spawn, spawnSync } from "node:child_process";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { GITKEEP_TEXT } from "../src/merge.ts";
import { acquireLock, lockHolder } from "../src/service.ts";
import { WebSocket } from "ws";
import { parseConfig } from "../src/config.ts";
import { Daemon } from "../src/daemon.ts";
import { Logger } from "../src/log.ts";
import { FakeStudio } from "./fakeStudio.ts";
import { baseTree, converge, MAIN_ID, OTHER_DEV_ID, PLACE_ID, savedPlace, setup, sleep, startDaemon, tempCheckout, until, writeFiles } from "./helpers.ts";

test("M3: a locked file at connect keeps Studio's edit and retries it, instead of reverting it", async () => {
  const { daemon, studio, tree, place } = await setup({ retryDelayMs: 200 });
  const file = path.join(tree, "ServerScriptService/Modules/Managers/PartyManager.luau");
  try {
    studio.disconnect();
    await until(() => !daemon.session("lobby")?.alive, 5000, "close");
    studio.edit("ServerScriptService.Modules.Managers.PartyManager", "return 'offline edit'\n");
    fs.chmodSync(file, 0o444);
    await studio.connect(daemon.port, "lobby", PLACE_ID);
    await sleep(1200);
    assert.equal(studio.find("ServerScriptService.Modules.Managers.PartyManager").source, "return 'offline edit'\n", "not reverted while locked");
    fs.chmodSync(file, 0o666);
    await converge(daemon, studio, place);
    assert.equal(fs.readFileSync(file, "utf8"), "return 'offline edit'\n");
  } finally {
    try {
      fs.chmodSync(file, 0o666);
    } catch {}
    studio.disconnect();
    await daemon.stop();
  }
});

test("M2: ops are never sent between a resync and its snapshot, so nothing is created twice", async () => {
  const { daemon, studio, tree, place } = await setup({ flushDelayMs: 5 });
  try {
    const session: any = daemon.session("lobby");
    writeFiles(tree, { "ServerScriptService/Modules/Managers/Fresh.luau": "return 'fresh'\n" });
    const send = session.send.bind(session);
    let once = true;
    session.send = (m: any) => {
      send(m);
      if (m.t === "changesAck" && once) {
        once = false;
        session.ready = false;
        send({ t: "resync" });
      }
    };
    studio.edit("ServerScriptService.Modules.Managers.PartyManager", "return 'edit'\n");
    studio.flush();
    await converge(daemon, studio, place);
    assert.equal(studio.find("ServerScriptService.Modules.Managers").children.filter((c) => c.name === "Fresh").length, 1);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("M2: a changesAck that arrives after a resync folded its batch is ignored, not a protocol error", async () => {
  const { daemon, studio, place, tree } = await setup({ flushDelayMs: 5 });
  try {
    const session: any = daemon.session("lobby");
    const send = session.send.bind(session);
    let once = true;
    session.send = (m: any) => {
      if (m.t === "changesAck" && once) {
        once = false;
        session.ready = false;
        send({ t: "resync" }); // the plugin snapshots, clearing its batch in flight, before this ack lands
      }
      send(m);
    };
    studio.edit("ServerScriptService.Modules.Managers.PartyManager", "return 'edit'\n");
    await converge(daemon, studio, place);
    assert.ok(!studio.log.some((l) => l.startsWith("closed:")), studio.log.join("\n"));
    assert.equal(fs.readFileSync(path.join(tree, "ServerScriptService/Modules/Managers/PartyManager.luau"), "utf8"), "return 'edit'\n");
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("a protocol error closes the session and the plugin connects again, as Transport and the plugin loop do", async () => {
  const { daemon, studio, place } = await setup({ reconnectMs: 100 });
  try {
    const session: any = daemon.session("lobby");
    session.seqOut += 5; // a gap in the daemon's sequence
    session.send({ t: "status", warnings: [] });
    await until(() => studio.log.some((l) => l === "closed: out of order"), 3000, "the close");
    await until(() => studio.isReady, 5000, "the reconnect");
    studio.edit("ServerScriptService.Modules.Managers.PartyManager", "return 'after reconnect'\n");
    await converge(daemon, studio, place);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("N1: a script created and removed before it was ever agreed, then brought back, syncs", async () => {
  const { daemon, studio, tree, place } = await setup({ flushDelayMs: 300 });
  try {
    const inst = studio.add("ServerScriptService.Modules.Managers", "Module", "Temp", "return 'temp'\n");
    studio.walk(); // a flush's walk mints its id
    studio.remove("ServerScriptService.Modules.Managers.Temp");
    studio.diff(); // the diff that drops the never-agreed entry
    inst.setParent(studio.find("ServerScriptService.Modules.Managers")); // Ctrl+Z
    studio.changed();
    await converge(daemon, studio, place);
    assert.equal(fs.readFileSync(path.join(tree, "ServerScriptService/Modules/Managers/Temp.luau"), "utf8"), "return 'temp'\n");
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("S1: renaming a script onto a sibling's name freezes both; nothing comes back from disk; renaming back resumes", async () => {
  const { daemon, studio, tree, place } = await setup();
  const managers = () => studio.find("ServerScriptService.Modules.Managers").children.map((c) => c.name).sort();
  const disk = () => fs.readdirSync(path.join(tree, "ServerScriptService/Modules/Managers")).sort();
  try {
    studio.add("ServerScriptService.Modules.Managers", "Module", "RunManager", "return 'run'\n");
    await converge(daemon, studio, place);
    studio.rename("ServerScriptService.Modules.Managers.RunManager", "PartyManager");
    await sleep(1500);
    assert.deepEqual(managers(), ["PartyManager", "PartyManager"]);
    assert.deepEqual(disk(), [".gitkeep", "PartyManager.luau", "RunManager.luau"]);
    assert.ok(studio.log.some((l) => l.includes("share this name")));
    const sentBefore = studio.sent.changes ?? 0;
    await sleep(800);
    assert.equal(studio.sent.changes ?? 0, sentBefore, "a frozen state is not resent");
    const copy = studio.find("ServerScriptService.Modules.Managers").children.find((c) => c.source === "return 'run'\n")!;
    copy.name = "RunManager";
    studio.changed();
    await converge(daemon, studio, place);
    assert.deepEqual(managers(), ["PartyManager", "RunManager"]);
    assert.deepEqual(disk(), [".gitkeep", "PartyManager.luau", "RunManager.luau"]);
    await until(() => (studio.log.at(-1) ?? "").startsWith("status: ") && !studio.log.at(-1)!.includes("share this name"), 3000, "the warning to clear");
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("S1: a name the disk cannot hold freezes the script where it was, and a valid name moves it", async () => {
  const { daemon, studio, tree, place } = await setup();
  try {
    studio.rename("ServerScriptService.Modules.Managers.PartyManager", "Party:Manager");
    await sleep(1200);
    assert.equal(fs.readFileSync(path.join(tree, "ServerScriptService/Modules/Managers/PartyManager.luau"), "utf8"), "return 'party'\n");
    assert.equal(studio.find("ServerScriptService.Modules.Managers").children.length, 1, "the old name is not recreated");
    studio.rename("ServerScriptService.Modules.Managers.Party:Manager", "LobbyManager");
    await converge(daemon, studio, place);
    assert.deepEqual(fs.readdirSync(path.join(tree, "ServerScriptService/Modules/Managers")).sort(), [".gitkeep", "LobbyManager.luau"]);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("S2b: a checkout claims only this dev's places from tether.local.json, never the team's whole list", async () => {
  const co = tempCheckout();
  baseTree(co.tree);
  const daemon = await startDaemon(co.config);
  try {
    const hello = async (id: number) => (await getJson(daemon.port, `/tether/hello?placeId=${id}`)).body;
    assert.equal((await hello(PLACE_ID)).claims, true);
    assert.equal((await hello(OTHER_DEV_ID)).claims, false, "another dev's Dev place, listed in the shared tether.json");
  } finally {
    await daemon.stop();
  }
  const raw = JSON.parse(fs.readFileSync(path.join(co.dir, "tether.json"), "utf8"));
  const none = parseConfig(raw, co.dir, null);
  assert.equal(none.hasLocal, false);
  assert.deepEqual(none.places[0].placeIds, [], "no local file claims nothing");
  assert.throws(() => parseConfig(raw, co.dir, { places: { lobby: [MAIN_ID] } }), /neverSync/);
  assert.throws(() => parseConfig(raw, co.dir, { places: { lobby: [999] } }), /not in tether.json/);
  assert.throws(() => parseConfig(raw, co.dir, { places: { run: [PLACE_ID] } }), /does not have/);
});

test("S2a: when the PlaceId changes the plugin stops and discovers again; it never syncs the new place to the old tree", async () => {
  const co = tempCheckout();
  baseTree(co.tree);
  const daemon = await startDaemon(co.config);
  const studio = new FakeStudio();
  savedPlace(studio);
  try {
    studio.placeId = PLACE_ID;
    assert.equal(await studio.discover(daemon.port), true);
    await converge(daemon, studio, co.place);
    assert.equal(await studio.setPlaceId(OTHER_DEV_ID), false, "Save As onto another dev's place: not claimed");
    await until(() => !daemon.session("lobby")?.alive, 5000, "the old session to close");
    studio.edit("ServerScriptService.Modules.Managers.PartyManager", "return 'in the other place'\n");
    await sleep(500);
    assert.equal(fs.readFileSync(path.join(co.tree, "ServerScriptService/Modules/Managers/PartyManager.luau"), "utf8"), "return 'party'\n");
    assert.equal(await studio.setPlaceId(PLACE_ID), true);
    await converge(daemon, studio, co.place);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("S4: requests with a foreign Host or a browser Origin are refused and logged with the reason", async () => {
  const { config } = tempCheckout();
  const daemon = await startDaemon(config);
  const memory: string[] = [];
  (daemon as any).log.memory = memory;
  try {
    assert.equal((await getJson(daemon.port, `/tether/hello?placeId=${PLACE_ID}`, { host: "evil.example:80" })).status, 403);
    assert.equal((await getJson(daemon.port, `/tether/hello?placeId=${PLACE_ID}`, { origin: "https://evil.example" })).status, 403);
    const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/tether/ws?place=lobby&placeId=${PLACE_ID}`, { headers: { host: "rebind.example" } });
    assert.equal(await new Promise((r) => (ws.on("open", () => r("open")), ws.on("error", () => r("refused")))), "refused");
    const ws2 = new WebSocket(`ws://127.0.0.1:${daemon.port}/tether/ws?place=lobby&placeId=${MAIN_ID}`);
    assert.equal(await new Promise((r) => (ws2.on("open", () => r("open")), ws2.on("error", () => r("refused")))), "refused");
    const refused = memory.filter((l) => l.includes("refused"));
    assert.equal(refused.length, 4, memory.join("\n"));
    assert.ok(refused[0].includes("Host is not this machine") && refused[0].includes(`placeId ${PLACE_ID}`));
    assert.ok(refused[1].includes("Origin https://evil.example"));
    assert.ok(refused[3].includes("not claimed") && refused[3].includes(`placeId ${MAIN_ID}`));
  } finally {
    await daemon.stop();
  }
});

function getJson(port: number, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port, path: url, headers }, (res) => {
        let text = "";
        res.on("data", (c) => (text += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body: text ? JSON.parse(text) : null }));
      })
      .on("error", reject);
  });
}

test("S6: an op never builds under an instance the user removed; the failure resyncs and both sides agree", async () => {
  const { daemon, studio, tree, place } = await setup({ flushDelayMs: 2000 });
  try {
    const shared = studio.find("ReplicatedStorage.Modules.Shared.Config");
    studio.remove("ReplicatedStorage.Modules.Shared.Config"); // not flushed yet
    writeFiles(tree, { "ReplicatedStorage/Modules/Shared/Config/NewConfig.luau": "return 'new'\n" });
    await until(() => (studio.received.resync ?? 0) > 0, 5000, "the resync after the failed op");
    assert.equal(shared.children.some((c) => c.name === "NewConfig"), false, "nothing built in the removed folder");
    await converge(daemon, studio, place);
    assert.equal(studio.find("ReplicatedStorage.Modules.Shared.Config.NewConfig").source, "return 'new'\n");
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("S8: a folder made in Studio gets a .gitkeep, so git carries it to other checkouts", async () => {
  const { daemon, studio, tree, place } = await setup();
  try {
    studio.add("ServerScriptService.Modules", "Folder", "Classes");
    await converge(daemon, studio, place);
    assert.equal(fs.readFileSync(path.join(tree, "ServerScriptService/Modules/Classes/.gitkeep"), "utf8"), GITKEEP_TEXT);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("S9: unsent edits under an instance that disk deletes are saved, not only the instance's own", async () => {
  const { daemon, studio, tree, place, dir } = await setup({ flushDelayMs: 3000 });
  try {
    studio.edit("ReplicatedStorage.Modules.Shared.Packages.Packet.Signal", "return 'unsent studio edit'\n");
    writeFiles(tree, { "ReplicatedStorage/Modules/Shared/Packages/Packet": null });
    await until(() => studio.tryFind("ReplicatedStorage.Modules.Shared.Packages.Packet") === undefined, 5000, "the delete");
    await converge(daemon, studio, place);
    const conflicts = path.join(dir, ".tether", "conflicts");
    const saved = fs.readdirSync(conflicts, { recursive: true }).map(String).filter((f) => f.endsWith("Signal.luau"));
    assert.equal(saved.length, 1);
    assert.equal(fs.readFileSync(path.join(conflicts, saved[0]), "utf8"), "return 'unsent studio edit'\n");
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("S7: a stale lock naming a live process that is not a Tether daemon does not block serve; a live daemon does", async () => {
  const co = tempCheckout();
  baseTree(co.tree);
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const lock = path.join(co.dir, ".tether", "daemon.lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  fs.writeFileSync(lock, String(process.ppid)); // a live process: the test runner
  assert.equal(lockHolder(lock, cli), null);
  const daemon = spawn(process.execPath, [cli, "serve", "--project", co.dir], { stdio: "ignore" });
  try {
    await until(() => fs.existsSync(lock) && fs.readFileSync(lock, "utf8") === String(daemon.pid), 10000, "the daemon's lock");
    assert.equal(lockHolder(lock, cli), daemon.pid);
    const second = spawnSync(process.execPath, [cli, "serve", "--project", co.dir], { encoding: "utf8", timeout: 20000 });
    assert.equal(second.status, 1);
    assert.match(second.stderr + second.stdout, /already serves/);
  } finally {
    daemon.kill();
  }
});

test("N3: a CRLF source from Studio is normalized: the file keeps its own endings and nothing echoes", async () => {
  const { daemon, studio, tree, place } = await setup();
  try {
    studio.edit("ServerScriptService.Modules.Managers.PartyManager", "local x = 1\r\nreturn x\r\n");
    const file = path.join(tree, "ServerScriptService/Modules/Managers/PartyManager.luau");
    await until(() => fs.readFileSync(file, "utf8").includes("local x"), 5000, "the edit on disk");
    await until(() => studio.idle, 5000, "Studio idle");
    void place;
    const applyBefore = studio.received.apply ?? 0;
    const changesBefore = studio.sent.changes ?? 0;
    assert.equal(fs.readFileSync(path.join(tree, "ServerScriptService/Modules/Managers/PartyManager.luau"), "utf8"), "local x = 1\nreturn x\n");
    await sleep(800);
    assert.equal((studio.received.apply ?? 0) - applyBefore, 0);
    assert.equal((studio.sent.changes ?? 0) - changesBefore, 0);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("N4: entries an interrupted write left under ~tether- names are moved into .tether/backup at start", async () => {
  const co = tempCheckout();
  baseTree(co.tree);
  writeFiles(co.tree, { "ServerScriptService/Modules/Managers/~tether-123-1.luau": "return 'stepped aside'\n" });
  const daemon = await startDaemon(co.config);
  try {
    assert.equal(fs.existsSync(path.join(co.tree, "ServerScriptService/Modules/Managers/~tether-123-1.luau")), false);
    const recovered = fs.readdirSync(path.join(co.dir, ".tether", "backup"), { recursive: true }).map(String).filter((f) => f.endsWith("~tether-123-1.luau"));
    assert.equal(recovered.length, 1);
  } finally {
    await daemon.stop();
  }
});

test("B1/B2: one locked file at connect: the rest is written, connect completes, the lock is retried on a backoff and logged once", async () => {
  const { daemon, studio, tree, place } = await setup({ retryDelayMs: 300 });
  const memory: string[] = [];
  (daemon as any).log.memory = memory;
  (daemon as any).log.level = "info";
  const locked = path.join(tree, "ServerScriptService/Modules/Managers/PartyManager.luau");
  try {
    studio.disconnect();
    await until(() => !daemon.session("lobby")?.alive, 5000, "close");
    studio.edit("ServerScriptService.Modules.Managers.PartyManager", "return 'locked edit'\n");
    studio.edit("ReplicatedStorage.Modules.Shared.Config.PartyConfig", "return { size = 9 }\n");
    studio.add("ServerScriptService.Modules.Managers", "Module", "NewManager", "return 'new'\n");
    fs.chmodSync(locked, 0o444);
    const changesBefore = studio.sent.changes ?? 0;
    await studio.connect(daemon.port, "lobby", PLACE_ID);
    await until(() => studio.isReady, 3000, "connected despite the lock");
    await sleep(300);
    assert.equal(fs.readFileSync(path.join(tree, "ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau"), "utf8"), "return { size = 9 }\n");
    assert.equal(fs.readFileSync(path.join(tree, "ServerScriptService/Modules/Managers/NewManager.luau"), "utf8"), "return 'new'\n");
    assert.equal(fs.readFileSync(locked, "utf8"), "return 'party'\n");
    assert.ok(memory.some((l) => /connected: \d+ instances; Studio changes: 2 written, 1 waiting on a locked file/.test(l)), memory.join("\n"));

    await sleep(4000);
    assert.equal(studio.find("ServerScriptService.Modules.Managers.PartyManager").source, "return 'locked edit'\n", "Studio keeps the edit");
    const resent = (studio.sent.changes ?? 0) - changesBefore;
    assert.ok(resent >= 2 && resent <= 6, `retried on a backoff, not in a loop (${resent} batches in 4 s)`);
    assert.equal(memory.filter((l) => l.includes("could not be written")).length, 1, "the lock is logged once");
    assert.equal(memory.filter((l) => l.includes("Studio batch")).length, 0, "no line per retried batch");
    assert.equal((studio.received.resync ?? 0), 0, "a locked file is not a resync");

    fs.chmodSync(locked, 0o666);
    await converge(daemon, studio, place, 40000);
    assert.equal(fs.readFileSync(locked, "utf8"), "return 'locked edit'\n");
    assert.equal(memory.filter((l) => l.includes("is written now")).length, 1);
  } finally {
    try {
      fs.chmodSync(locked, 0o666);
    } catch {}
    studio.disconnect();
    await daemon.stop();
  }
});

test("B3: a folder made in Studio with a script in it gets no .gitkeep; Tether's goes when the folder fills", async () => {
  const { daemon, studio, tree, place } = await setup();
  try {
    studio.add("ServerScriptService.Modules", "Folder", "Classes");
    studio.add("ServerScriptService.Modules.Classes", "Module", "Party", "return 1\n");
    await converge(daemon, studio, place);
    assert.deepEqual(fs.readdirSync(path.join(tree, "ServerScriptService/Modules/Classes")), ["Party.luau"]);
    studio.add("ServerScriptService.Modules", "Folder", "Data");
    await converge(daemon, studio, place);
    assert.equal(fs.readFileSync(path.join(tree, "ServerScriptService/Modules/Data/.gitkeep"), "utf8"), GITKEEP_TEXT);
    studio.add("ServerScriptService.Modules.Data", "Module", "Store", "return 2\n");
    await converge(daemon, studio, place);
    assert.deepEqual(fs.readdirSync(path.join(tree, "ServerScriptService/Modules/Data")), ["Store.luau"]);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("S6: a move never lands inside an instance the user removed; it fails and resyncs", async () => {
  const { daemon, studio, tree, place } = await setup({ flushDelayMs: 2000 });
  try {
    const config = studio.find("ReplicatedStorage.Modules.Shared.Config");
    studio.remove("ReplicatedStorage.Modules.Shared.Config"); // not flushed yet
    writeFiles(tree, {
      "ReplicatedStorage/Modules/Shared/Packages/Packet/Signal.luau": null,
      "ReplicatedStorage/Modules/Shared/Config/Signal.luau": "return 'signal'\n", // git mv into the removed folder
    });
    await until(() => (studio.received.resync ?? 0) > 0, 5000, "the resync after the failed move");
    assert.equal(config.children.some((c) => c.name === "Signal"), false, "nothing moved into the removed folder");
    await converge(daemon, studio, place);
    assert.equal(studio.find("ReplicatedStorage.Modules.Shared.Config.Signal").source, "return 'signal'\n");
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("setKind across classes keeps Enabled and forgets the replaced instance", async () => {
  const { daemon, studio, tree, place } = await setup();
  try {
    const old = studio.find("StarterPlayer.StarterPlayerScripts.Client");
    old.enabled = false;
    writeFiles(tree, { "StarterPlayerScripts/Client.local.luau": null, "StarterPlayerScripts/Client.client.luau": "print('client')\n" });
    await until(() => studio.find("StarterPlayer.StarterPlayerScripts.Client").className === "Script", 5000, "the class change");
    await converge(daemon, studio, place);
    const now = studio.find("StarterPlayer.StarterPlayerScripts.Client");
    assert.equal(now.enabled, false);
    assert.equal(studio.byInst.has(old), false);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("S8: old backups are pruned and logged; conflicts are kept however old", async () => {
  const co = tempCheckout();
  baseTree(co.tree);
  const old = new Date(Date.now() - 40 * 86400000);
  for (const kind of ["backup", "conflicts"]) {
    const dir = path.join(co.dir, ".tether", kind, "2026-01-01-old");
    writeFiles(dir, { "x.luau": "x" });
    fs.utimesSync(dir, old, old);
  }
  const daemon = new Daemon(co.config, new Logger("info", false), { port: 0 });
  const memory: string[] = [];
  (daemon as any).log.memory = memory;
  await daemon.start();
  try {
    assert.equal(fs.existsSync(path.join(co.dir, ".tether", "backup", "2026-01-01-old")), false);
    assert.equal(fs.existsSync(path.join(co.dir, ".tether", "conflicts", "2026-01-01-old")), true);
    assert.ok(memory.some((l) => l.includes("pruned backup 2026-01-01-old")));
  } finally {
    await daemon.stop();
  }
});

test("the log rotates past its size and keeps two files", () => {
  const co = tempCheckout();
  const file = path.join(co.dir, "rot.log");
  const log = new Logger("info", false);
  log.maxBytes = 2000;
  log.toFile(file);
  for (let i = 0; i < 100; i++) log.info(`line ${i} ${"x".repeat(50)}`);
  assert.ok(fs.statSync(file).size <= 2100);
  assert.ok(fs.existsSync(file + ".1"));
  assert.equal(fs.existsSync(file + ".2"), false);
  assert.match(fs.readFileSync(file, "utf8"), /line 99/);
});

test("S9: the lock is taken atomically; a dead holder's lock is replaced", () => {
  const co = tempCheckout();
  const cli = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
  const lock = path.join(co.dir, ".tether", "daemon.lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  assert.equal(acquireLock(lock, cli), null);
  assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
  fs.writeFileSync(lock, "999999"); // a PID no process has
  assert.equal(acquireLock(lock, cli), null);
  assert.equal(fs.readFileSync(lock, "utf8"), String(process.pid));
});
