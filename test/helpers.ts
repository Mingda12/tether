import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isScript, type Kind } from "../src/codec.ts";
import { parseConfig, type Config, type PlaceSpec } from "../src/config.ts";
import { Daemon, type DaemonOptions } from "../src/daemon.ts";
import { Logger } from "../src/log.ts";
import type { Image, SNode } from "../src/protocol.ts";
import { Scanner, walk, type DiskImage } from "../src/scan.ts";
import { FakeStudio } from "./fakeStudio.ts";

export const PLACE_ID = 1000000001;
export const MAIN_ID = 555;
/** Another dev's Dev place: in the team's tether.json, not in this dev's tether.local.json. */
export const OTHER_DEV_ID = 777;

const TMP_ROOT = process.env.TETHER_TEST_TMP ?? path.join(os.tmpdir(), "tether-tests");

export function tempCheckout(): { dir: string; config: Config; place: PlaceSpec; tree: string } {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "co-"));
  const raw = {
    tether: 1,
    neverSync: [MAIN_ID],
    places: {
      lobby: {
        placeIds: [PLACE_ID, OTHER_DEV_ID],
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
  const local = { places: { lobby: [PLACE_ID] } };
  fs.writeFileSync(path.join(dir, "tether.json"), JSON.stringify(raw, null, 2));
  fs.writeFileSync(path.join(dir, "tether.local.json"), JSON.stringify(local, null, 2));
  const config = parseConfig(raw, dir, local);
  return { dir, config, place: config.places[0], tree: config.places[0].tree };
}

/** Writes files given relative to the place's tree; null deletes. */
export function writeFiles(tree: string, files: Record<string, string | null>): void {
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(tree, rel);
    if (content === null) fs.rmSync(full, { recursive: true, force: true });
    else {
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
  }
}

export function baseTree(tree: string): void {
  writeFiles(tree, {
    "ServerScriptService/Server.server.luau": "print('server')\n",
    "ServerScriptService/Modules/.gitkeep": "",
    "ServerScriptService/Modules/Managers/.gitkeep": "",
    "ServerScriptService/Modules/Managers/PartyManager.luau": "return 'party'\n",
    "ReplicatedStorage/Modules/.gitkeep": "",
    "ReplicatedStorage/Modules/Shared/Config/PartyConfig.luau": "return { size = 4 }\n",
    "ReplicatedStorage/Modules/Shared/Packages/Packet/init.luau": "return 'packet'\n",
    "ReplicatedStorage/Modules/Shared/Packages/Packet/Signal.luau": "return 'signal'\n",
    "StarterPlayerScripts/Client.local.luau": "print('client')\n",
  });
}

const testScanner = new Scanner();

/** Disk as path → "Kind:source" (the same shape as FakeStudio.render). */
export function renderDisk(place: PlaceSpec, disk?: DiskImage): Map<string, string> {
  const image = disk ?? testScanner.scanPlace(place);
  const out = new Map<string, string>();
  for (const root of place.roots) {
    const scan = image.get(root.key);
    if (!scan || !("node" in scan)) continue;
    const visit = (node: (typeof scan)["node"], p: string[]) => {
      if (node.blocked || node.optional) return;
      out.set(p.join("/").toLowerCase(), `${node.kind}:${node.source ?? ""}`);
      for (const child of node.children) visit(child, [...p, child.name]);
    };
    visit(scan.node, root.path);
  }
  return out;
}

/** Folders with no script under them are left out: a .gitkeep directory and an empty Studio folder are equal. */
function scriptsOnly(m: Map<string, string>): Map<string, string> {
  const holders = new Set<string>();
  for (const [k, v] of m) {
    if (v.startsWith("Folder:")) continue;
    const parts = k.split("/");
    for (let i = 1; i < parts.length; i++) holders.add(parts.slice(0, i).join("/"));
  }
  const keep = new Map<string, string>();
  for (const [k, v] of m) if (!v.startsWith("Folder:") || holders.has(k)) keep.set(k, v);
  return keep;
}

export function diffMaps(da: Map<string, string>, db: Map<string, string>): string[] {
  const a = scriptsOnly(da);
  const b = scriptsOnly(db);
  const out: string[] = [];
  for (const [k, v] of a) if (b.get(k) !== v) out.push(`${k}: disk=${JSON.stringify(v)} studio=${JSON.stringify(b.get(k))}`);
  for (const [k, v] of b) if (!a.has(k)) out.push(`${k}: disk=undefined studio=${JSON.stringify(v)}`);
  return out;
}

/** A compact Studio image: { "ServerScriptService.Modules": tree } where tree = { kind, source?, children? }. */
export interface Spec {
  kind: Kind;
  source?: string;
  foreign?: boolean;
  blocked?: "duplicate" | "name";
  children?: Record<string, Spec | Spec[]>;
}
export function image(roots: Record<string, Spec>): Image {
  const out: Image = new Map();
  let n = 0;
  const add = (spec: Spec, name: string, parentId: string | null, root?: string) => {
    const id = `s${++n}`;
    const node: SNode = { id, parentId, root, name, kind: spec.kind, foreign: !!spec.foreign, blocked: spec.blocked };
    if (isScript(spec.kind)) {
      node.source = spec.source ?? "";
      node.hash = hashOf(node.source);
    }
    out.set(id, node);
    for (const [childName, child] of Object.entries(spec.children ?? {})) {
      for (const c of Array.isArray(child) ? child : [child]) add(c, childName, id);
    }
  };
  for (const [key, spec] of Object.entries(roots)) add(spec, key.split(".").pop()!, null, key);
  return out;
}
import { hashSource as hashOf } from "../src/codec.ts";

/** Studio image rendered like the disk. */
export function renderImage(place: PlaceSpec, img: Image): Map<string, string> {
  const out = new Map<string, string>();
  const rootPaths = new Map(place.roots.map((r) => [r.key, r.path]));
  const kids = new Map<string | null, SNode[]>();
  for (const n of img.values()) kids.set(n.parentId, [...(kids.get(n.parentId) ?? []), n]);
  const visit = (n: SNode, p: string[]) => {
    if (n.blocked) return;
    out.set(p.join("/").toLowerCase(), `${n.kind}:${n.source ?? ""}`);
    for (const c of kids.get(n.id) ?? []) visit(c, [...p, c.name]);
  };
  for (const n of img.values()) if (n.root) visit(n, rootPaths.get(n.root)!);
  return out;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function until(check: () => boolean, timeoutMs = 10000, what = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${what}`);
}

export async function startDaemon(config: Config, options: DaemonOptions = {}): Promise<Daemon> {
  const daemon = new Daemon(config, new Logger("warn", false), { port: 0, watch: { quietMs: 30, maxWaitMs: 200, pollMs: 300, safetyMs: 1000 }, ...options });
  await daemon.start();
  return daemon;
}

/** Waits until both sides are quiet and equal. */
export async function converge(daemon: Daemon, studio: FakeStudio, place: PlaceSpec, timeoutMs = 15000): Promise<void> {
  let last: string[] = [];
  let stableSince = 0;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(40);
    const session = daemon.session(place.key);
    if (session) await session.idle();
    last = diffMaps(renderDisk(place), studio.render());
    if (last.length === 0 && studio.idle && studio.isReady) {
      if (!stableSince) stableSince = Date.now();
      if (Date.now() - stableSince > 400) return;
    } else stableSince = 0;
  }
  throw new Error(`did not converge:\n  ${last.slice(0, 20).join("\n  ")}\nstudio idle=${studio.idle} ready=${studio.isReady}`);
}

export function scripts(place: PlaceSpec): number {
  let n = 0;
  for (const scan of new Scanner().scanPlace(place).values()) if ("node" in scan) for (const node of walk(scan.node)) if (isScript(node.kind)) n++;
  return n;
}

/** A Studio holding the place as saved: the same scripts as baseTree, with some staleness applied by `stale`. */
export function savedPlace(studio: FakeStudio, stale?: (s: FakeStudio) => void): void {
  studio.add("ServerScriptService", "Server", "Server", "print('server')\n");
  studio.add("ServerScriptService", "Folder", "Modules");
  studio.add("ServerScriptService.Modules", "Folder", "Managers");
  studio.add("ServerScriptService.Modules.Managers", "Module", "PartyManager", "return 'party'\n");
  studio.add("ReplicatedStorage", "Folder", "Modules");
  studio.add("ReplicatedStorage.Modules", "Folder", "Shared");
  studio.add("ReplicatedStorage.Modules.Shared", "Folder", "Config");
  studio.add("ReplicatedStorage.Modules.Shared.Config", "Module", "PartyConfig", "return { size = 4 }\n");
  studio.add("ReplicatedStorage.Modules.Shared", "Folder", "Packages");
  studio.add("ReplicatedStorage.Modules.Shared.Packages", "Module", "Packet", "return 'packet'\n");
  studio.add("ReplicatedStorage.Modules.Shared.Packages.Packet", "Module", "Signal", "return 'signal'\n");
  studio.add("StarterPlayer.StarterPlayerScripts", "Local", "Client", "print('client')\n");
  stale?.(studio);
}

export async function setup(options: ConstructorParameters<typeof FakeStudio>[0] = {}, stale?: (s: FakeStudio) => void, daemonOptions: DaemonOptions = {}) {
  const co = tempCheckout();
  baseTree(co.tree);
  const daemon = await startDaemon(co.config, daemonOptions);
  const studio = new FakeStudio(options);
  savedPlace(studio, stale);
  await studio.connect(daemon.port, "lobby", PLACE_ID);
  await converge(daemon, studio, co.place);
  return { ...co, daemon, studio };
}

