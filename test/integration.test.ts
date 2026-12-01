import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { test } from "node:test";
import { WebSocket } from "ws";
import { FakeStudio } from "./fakeStudio.ts";
import { baseTree, converge, MAIN_ID, PLACE_ID, renderDisk, savedPlace, setup, sleep, startDaemon, tempCheckout, until, writeFiles } from "./helpers.ts";

function get(port: number, url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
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

test("hello and the guard: listed places are claimed; Main, unknown places and browsers are refused", async () => {
  const { config } = tempCheckout();
  const daemon = await startDaemon(config);
  try {
    const listed = await get(daemon.port, `/tether/hello?placeId=${PLACE_ID}`);
    assert.equal(listed.body.claims, true);
    assert.equal(listed.body.place, "lobby");
    assert.equal((await get(daemon.port, `/tether/hello?placeId=${MAIN_ID}`)).body.claims, false);
    assert.equal((await get(daemon.port, `/tether/hello?placeId=42`)).body.claims, false);
    assert.equal((await get(daemon.port, `/tether/hello?placeId=${PLACE_ID}`, { origin: "https://evil.example" })).status, 403);
    for (const [placeId, origin] of [[MAIN_ID, undefined], [PLACE_ID, "https://evil.example"]] as const) {
      const ws = new WebSocket(`ws://127.0.0.1:${daemon.port}/tether/ws?place=lobby&placeId=${placeId}`, origin ? { origin } : {});
      const outcome = await new Promise((r) => {
        ws.on("open", () => r("open"));
        ws.on("error", () => r("refused"));
      });
      assert.equal(outcome, "refused");
    }
  } finally {
    await daemon.stop();
  }
});

test("connect: disk wins over a stale place, including git deletions and renames, with backups", async () => {
  const co = tempCheckout();
  baseTree(co.tree);
  writeFiles(co.tree, {
    "ServerScriptService/Modules/Managers/PartyManager.luau": null,
    "ServerScriptService/Modules/Managers/LobbyManager.luau": "return 'party'\n", // renamed in git
    "ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau": "return { size = 8 }\n", // edited in git
    "ReplicatedStorage/Modules/Shared/Packages/Packet/Signal.luau": null, // deleted in git
  });
  const daemon = await startDaemon(co.config);
  const studio = new FakeStudio();
  savedPlace(studio);
  studio.add("ServerScriptService.Modules.Managers", "Module", "Orphan", "return 'not in git'\n"); // saved place has a script git never had
  const partyInstance = studio.find("ServerScriptService.Modules.Managers.PartyManager");
  try {
    await studio.connect(daemon.port, "lobby", PLACE_ID);
    await converge(daemon, studio, co.place);
    assert.equal(studio.tryFind("ServerScriptService.Modules.Managers.Orphan"), undefined);
    assert.equal(studio.find("ServerScriptService.Modules.Managers.LobbyManager"), partyInstance, "the rename kept the instance");
    assert.equal(studio.tryFind("ReplicatedStorage.Modules.Shared.Packages.Packet.Signal"), undefined);
    assert.equal(studio.find("ReplicatedStorage.Modules.Shared.Config.PartyConfig").source, "return { size = 8 }\n");
    const backups = fs.readdirSync(path.join(co.dir, ".tether", "backup"));
    assert.equal(backups.length, 1);
    const saved = fs.readdirSync(path.join(co.dir, ".tether", "backup", backups[0]), { recursive: true }).map(String);
    assert.ok(saved.some((f) => f.endsWith("Orphan.luau")));
    assert.equal(fs.readFileSync(path.join(co.dir, ".tether", ".gitignore"), "utf8"), "*\n");
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("live: Studio edits, creations, renames, moves and deletions reach disk with no echo", async () => {
  const { daemon, studio, place, tree } = await setup();
  try {
    const applyBefore = studio.received.apply ?? 0;
    studio.edit("ServerScriptService.Modules.Managers.PartyManager", "return 'edited in studio'\n");
    studio.add("ServerScriptService.Modules.Managers", "Module", "RunManager", "return 'run'\n");
    studio.add("ReplicatedStorage.Modules.Shared", "Folder", "Utils");
    studio.add("ReplicatedStorage.Modules.Shared.Utils", "Module", "Math", "return math\n");
    studio.rename("ReplicatedStorage.Modules.Shared.Config", "Settings");
    studio.move("ReplicatedStorage.Modules.Shared.Packages.Packet.Signal", "ReplicatedStorage.Modules.Shared.Utils");
    studio.remove("StarterPlayer.StarterPlayerScripts.Client");
    await converge(daemon, studio, place);
    const read = (rel: string) => (fs.existsSync(path.join(tree, rel)) ? fs.readFileSync(path.join(tree, rel), "utf8") : null);
    assert.equal(read("ServerScriptService/Modules/Managers/PartyManager.luau"), "return 'edited in studio'\n");
    assert.equal(read("ServerScriptService/Modules/Managers/RunManager.luau"), "return 'run'\n");
    assert.equal(read("ReplicatedStorage/Modules/Shared/Settings/PartyConfig.luau"), "return { size = 4 }\n");
    assert.equal(read("ReplicatedStorage/Modules/Shared/Utils/Signal.luau"), "return 'signal'\n");
    assert.equal(read("ReplicatedStorage/Modules/Shared/Utils/Math.luau"), "return math\n");
    // A root deleted in Studio comes back from disk: roots are fixed by tether.json
    assert.equal(read("StarterPlayerScripts/Client.local.luau"), "print('client')\n");
    const applied = (studio.received.apply ?? 0) - applyBefore;
    assert.ok(applied <= 1, `only the root restore goes back to Studio (${applied} apply batches)`);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("live: disk edits reach Studio with no echo back", async () => {
  const { daemon, studio, place, tree } = await setup();
  try {
    const changesBefore = studio.sent.changes ?? 0;
    writeFiles(tree, {
      "ServerScriptService/Modules/Managers/PartyManager.luau": "return 'edited on disk'\n",
      "ServerScriptService/Modules/Managers/NewManager.luau": "return 'new'\n",
      "ReplicatedStorage/Modules/Shared/Packages/Packet/Signal.luau": null,
    });
    await until(() => studio.tryFind("ServerScriptService.Modules.Managers.NewManager") !== undefined, 5000, "disk change in Studio");
    await converge(daemon, studio, place);
    assert.equal(studio.find("ServerScriptService.Modules.Managers.PartyManager").source, "return 'edited on disk'\n");
    assert.equal(studio.tryFind("ReplicatedStorage.Modules.Shared.Packages.Packet.Signal"), undefined);
    assert.equal((studio.sent.changes ?? 0) - changesBefore, 0, "Studio sent nothing back");
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("conflict on both sides: disk wins and Studio's version is kept in .tether/conflicts", async () => {
  const { daemon, studio, place, tree, dir } = await setup({ flushDelayMs: 150 });
  try {
    studio.edit("ServerScriptService.Modules.Managers.PartyManager", "return 'studio side'\n");
    writeFiles(tree, { "ServerScriptService/Modules/Managers/PartyManager.luau": "return 'disk side'\n" });
    await sleep(300);
    await converge(daemon, studio, place);
    assert.equal(studio.find("ServerScriptService.Modules.Managers.PartyManager").source, "return 'disk side'\n");
    assert.equal(fs.readFileSync(path.join(tree, "ServerScriptService/Modules/Managers/PartyManager.luau"), "utf8"), "return 'disk side'\n");
    const saved = fs.readdirSync(path.join(dir, ".tether", "conflicts"), { recursive: true }).map(String);
    const copies = saved.filter((f) => f.endsWith("PartyManager.luau")).map((f) => fs.readFileSync(path.join(dir, ".tether", "conflicts", f), "utf8"));
    assert.deepEqual(copies, ["return 'studio side'\n"]);
    assert.ok(studio.log.some((l) => l.includes("Conflict on")));
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("delayed and slow acks: disk keeps changing while Studio is slow to answer", async () => {
  const { daemon, studio, place, tree } = await setup({ ackDelayMs: 200 });
  try {
    for (let i = 0; i < 10; i++) {
      writeFiles(tree, { [`ServerScriptService/Modules/Managers/M${i % 3}.luau`]: `return ${i}\n` });
      if (i % 2 === 0) studio.edit("ServerScriptService.Modules.Managers.PartyManager", `return 'studio ${i}'\n`);
      await sleep(60);
    }
    await converge(daemon, studio, place);
    assert.equal(studio.find("ServerScriptService.Modules.Managers.M0").source, "return 9\n");
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("disconnect mid-apply: the rest is recomputed on reconnect and Studio edits made meanwhile survive", async () => {
  const co = tempCheckout();
  baseTree(co.tree);
  const files: Record<string, string> = {};
  for (let i = 0; i < 300; i++) files[`ReplicatedStorage/Modules/Gen/Mod${i}.luau`] = `return ${i}\n`;
  writeFiles(co.tree, files);
  const daemon = await startDaemon(co.config);
  const studio = new FakeStudio({ dropAfterOps: 120 });
  savedPlace(studio);
  try {
    await studio.connect(daemon.port, "lobby", PLACE_ID);
    await until(() => studio.closed, 5000, "the drop");
    assert.ok(studio.tryFind("ReplicatedStorage.Modules.Gen"), "part of the batch landed");
    assert.equal(studio.tryFind("ReplicatedStorage.Modules.Gen.Mod299"), undefined, "the rest did not");
    studio.edit("ServerScriptService.Modules.Managers.PartyManager", "return 'edited while disconnected'\n");
    studio.add("ServerScriptService.Modules.Managers", "Module", "Offline", "return 'made offline'\n");
    await until(() => !daemon.session("lobby")?.alive, 5000, "the daemon to notice");
    await studio.connect(daemon.port, "lobby", PLACE_ID);
    await converge(daemon, studio, co.place);
    assert.equal(studio.find("ReplicatedStorage.Modules.Gen.Mod299").source, "return 299\n");
    const read = (rel: string) => fs.readFileSync(path.join(co.tree, rel), "utf8");
    assert.equal(read("ServerScriptService/Modules/Managers/PartyManager.luau"), "return 'edited while disconnected'\n");
    assert.equal(read("ServerScriptService/Modules/Managers/Offline.luau"), "return 'made offline'\n");
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("daemon restart: Studio's edits from the outage win where the file did not change; disk's win where it did", async () => {
  const { daemon, studio, place, tree, config } = await setup();
  await daemon.stop();
  await until(() => studio.closed, 5000, "the close");
  studio.edit("ServerScriptService.Modules.Managers.PartyManager", "return 'studio during outage'\n");
  studio.edit("ReplicatedStorage.Modules.Shared.Config.PartyConfig", "return 'studio loses'\n");
  studio.remove("ReplicatedStorage.Modules.Shared.Packages.Packet.Signal");
  writeFiles(tree, { "ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau": "return 'disk during outage'\n" });
  const next = await startDaemon(config);
  try {
    await studio.connect(next.port, "lobby", PLACE_ID);
    await converge(next, studio, place);
    const read = (rel: string) => (fs.existsSync(path.join(tree, rel)) ? fs.readFileSync(path.join(tree, rel), "utf8") : null);
    assert.equal(read("ServerScriptService/Modules/Managers/PartyManager.luau"), "return 'studio during outage'\n");
    assert.equal(studio.find("ReplicatedStorage.Modules.Shared.Config.PartyConfig").source, "return 'disk during outage'\n");
    assert.equal(read("ReplicatedStorage/Modules/Shared/Packages/Packet/Signal.luau"), null);
  } finally {
    studio.disconnect();
    await next.stop();
  }
});

test("large batches: a 200-file git checkout and a 300-instance paste", async () => {
  const { daemon, studio, place, tree } = await setup();
  try {
    const applyBefore = studio.received.apply ?? 0;
    const files: Record<string, string> = {};
    for (let i = 0; i < 200; i++) files[`ReplicatedStorage/Modules/Checkout/Area${i % 8}/File${i}.luau`] = `return ${i}\n`;
    writeFiles(tree, files);
    await until(() => studio.tryFind("ReplicatedStorage.Modules.Checkout.Area7.File199") !== undefined, 8000, "the checkout in Studio");
    await converge(daemon, studio, place, 30000);
    assert.ok((studio.received.apply ?? 0) - applyBefore <= 3, `few apply batches (${(studio.received.apply ?? 0) - applyBefore})`);

    const changesBefore = studio.sent.changes ?? 0;
    const pasted = studio.add("ServerScriptService.Modules", "Folder", "Pasted");
    for (let i = 0; i < 300; i++) {
      const inst = studio.add("ServerScriptService.Modules.Pasted", "Module", `P${i}`, `return 'pasted ${i}' -- ${"x".repeat(400)}\n`);
      void inst;
    }
    void pasted;
    await converge(daemon, studio, place, 30000);
    assert.ok((studio.sent.changes ?? 0) - changesBefore <= 2, "one changes batch (fragmented on the wire)");
    assert.equal(fs.readdirSync(path.join(tree, "ServerScriptService/Modules/Pasted")).filter((n) => n.endsWith(".luau")).length, 300);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("a second Studio on the same place is refused while the first is alive", async () => {
  const { daemon, studio } = await setup();
  try {
    const second = new FakeStudio();
    await assert.rejects(second.connect(daemon.port, "lobby", PLACE_ID));
    const hello = await get(daemon.port, `/tether/hello?placeId=${PLACE_ID}`);
    assert.equal(hello.body.busy, true);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});

test("a script with non-synced children deleted in git is quarantined, not destroyed", async () => {
  const { daemon, studio, place, tree } = await setup();
  try {
    const part = studio.find("ServerScriptService.Modules.Managers.PartyManager");
    const { Inst } = await import("./fakeStudio.ts");
    new Inst("Part", "Handle").setParent(part);
    studio.changed();
    await sleep(200);
    writeFiles(tree, { "ServerScriptService/Modules/Managers/PartyManager.luau": null });
    await converge(daemon, studio, place);
    assert.equal(studio.tryFind("ServerScriptService.Modules.Managers.PartyManager"), undefined);
    const kept = studio.find("ServerStorage.TetherQuarantine.PartyManager");
    assert.equal(kept.children[0].name, "Handle");
    assert.equal(kept.attributes.TetherPath, "ServerScriptService.Modules.Managers.PartyManager");
    assert.equal(renderDisk(place).has("serverscriptservice/modules/managers/partymanager"), false);
  } finally {
    studio.disconnect();
    await daemon.stop();
  }
});
