// Randomized interleaving: Studio and disk edited at once, in every way, then both sides must converge
// once things go quiet. Seeds are fixed so a failure reproduces; TETHER_SOAK_SEEDS adds more.
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { isScript } from "../src/codec.ts";
import { FakeStudio, kindOf, type Inst } from "./fakeStudio.ts";
import { baseTree, converge, PLACE_ID, sleep, startDaemon, tempCheckout } from "./helpers.ts";

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

const seeds = [1, 2, 3, ...(process.env.TETHER_SOAK_SEEDS ?? "").split(",").filter(Boolean).map(Number)];
const STEPS = Number(process.env.TETHER_SOAK_STEPS ?? 120);

for (const seed of seeds) {
  test(`soak: seed ${seed}, ${STEPS} interleaved edits on both sides converge`, async () => {
    const random = rng(seed);
    const pick = <T>(list: T[]): T | undefined => (list.length ? list[Math.floor(random() * list.length)] : undefined);
    const co = tempCheckout();
    baseTree(co.tree);
    const daemon = await startDaemon(co.config);
    const memory: string[] = [];
    (daemon as any).log.memory = memory;
    (daemon as any).log.level = "info";
    const studio = new FakeStudio({ ackDelayMs: 30 });
    await studio.connect(daemon.port, "lobby", PLACE_ID);
    await converge(daemon, studio, co.place);

    const roots = ["ServerScriptService.Modules", "ReplicatedStorage.Modules"];
    const studioNodes = () => {
      const out: { inst: Inst; path: string }[] = [];
      const visit = (inst: Inst, p: string) => {
        out.push({ inst, path: p });
        for (const c of inst.children) if (kindOf(c)) visit(c, `${p}.${c.name}`);
      };
      for (const r of roots) {
        const inst = studio.tryFind(r);
        if (inst) visit(inst, r);
      }
      return out;
    };
    const diskEntries = () => {
      const out: { full: string; dir: boolean }[] = [];
      const visit = (dir: string) => {
        let entries: fs.Dirent[] = [];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (e.name.startsWith(".")) continue;
          const full = path.join(dir, e.name);
          out.push({ full, dir: e.isDirectory() });
          if (e.isDirectory()) visit(full);
        }
      };
      for (const r of ["ServerScriptService/Modules", "ReplicatedStorage/Modules"]) visit(path.join(co.tree, r));
      return out;
    };
    const diskDirs = () => [path.join(co.tree, "ServerScriptService/Modules"), ...diskEntries().filter((e) => e.dir).map((e) => e.full)];

    let counter = 0;
    const tally: Record<string, number> = {};
    try {
      for (let step = 0; step < STEPS; step++) {
        const action = Math.floor(random() * 10);
        const name = (side: string) => `${side}${seed}x${++counter}`;
        try {
          if (action < 5) {
            const nodes = studioNodes();
            const scripts = nodes.filter((n) => isScript(kindOf(n.inst)!));
            const folders = nodes.filter((n) => kindOf(n.inst) === "Folder");
            const nonRoot = nodes.filter((n) => !roots.includes(n.path));
            const r = Math.floor(random() * 6);
            if (r === 0 && scripts.length) {
              studio.edit(pick(scripts)!.path, `return '${name("e")}'\n`);
              tally.studioEdit = (tally.studioEdit ?? 0) + 1;
            } else if (r === 1) {
              studio.add(pick(folders)!.path, random() < 0.8 ? "Module" : "Server", name("S"), `return '${counter}'\n`);
              tally.studioCreate = (tally.studioCreate ?? 0) + 1;
            } else if (r === 2) {
              studio.add(pick(folders)!.path, "Folder", name("SF"));
              tally.studioFolder = (tally.studioFolder ?? 0) + 1;
            } else if (r === 3 && nonRoot.length) {
              studio.rename(pick(nonRoot)!.path, name("R"));
              tally.studioRename = (tally.studioRename ?? 0) + 1;
            } else if (r === 4 && nonRoot.length) {
              const node = pick(nonRoot)!;
              const target = pick(folders.filter((f) => f.inst !== node.inst && !f.inst.isDescendantOf(node.inst)));
              if (target) {
                studio.move(node.path, target.path);
                tally.studioMove = (tally.studioMove ?? 0) + 1;
              }
            } else if (r === 5 && nonRoot.length) {
              studio.remove(pick(nonRoot)!.path);
              tally.studioDelete = (tally.studioDelete ?? 0) + 1;
            }
          } else {
            const files = diskEntries().filter((e) => !e.dir && e.full.endsWith(".luau"));
            const r = Math.floor(random() * 5);
            if (r === 0 && files.length) {
              fs.writeFileSync(pick(files)!.full, `return '${name("de")}'\r\n`);
              tally.diskEdit = (tally.diskEdit ?? 0) + 1;
            } else if (r === 1) {
              fs.writeFileSync(path.join(pick(diskDirs())!, `${name("D")}.luau`), `return '${counter}'\n`);
              tally.diskCreate = (tally.diskCreate ?? 0) + 1;
            } else if (r === 2 && files.length) {
              fs.rmSync(pick(files)!.full, { force: true });
              tally.diskDelete = (tally.diskDelete ?? 0) + 1;
            } else if (r === 3 && files.length) {
              const file = pick(files)!;
              fs.renameSync(file.full, path.join(pick(diskDirs())!, `${name("DR")}.luau`));
              tally.diskRename = (tally.diskRename ?? 0) + 1;
            } else if (r === 4) {
              const dir = path.join(pick(diskDirs())!, name("DF"));
              fs.mkdirSync(dir, { recursive: true });
              fs.writeFileSync(path.join(dir, `${name("I")}.luau`), `return '${counter}'\n`);
              tally.diskFolder = (tally.diskFolder ?? 0) + 1;
            }
          }
        } catch (error) {
          // A disk step can race the daemon's own writes (a file moved away underneath); that is the point
          if (!["ENOENT", "EPERM", "EBUSY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        }
        await sleep(random() * 40);
      }
      await converge(daemon, studio, co.place, 30000).catch((error) => {
        const tail = memory.filter((l) => / (WARN|ERROR) /.test(l) || l.includes("closed")).slice(-15);
        throw new Error(`${error.message}\nplugin log: ${studio.log.slice(-8).join(" | ")}\ndaemon log:\n${tail.join("\n")}`);
      });
      assert.ok(daemon.session("lobby")?.alive, "the session survived");
      assert.equal(studio.log.filter((l) => l.includes("share this name")).length, 0);
    } finally {
      studio.disconnect();
      await daemon.stop();
    }
    console.log(`seed ${seed}: ${JSON.stringify(tally)}`);
  });
}
