// Studio's records applied to disk with compare-and-set (DESIGN.md §7 "Applying records to disk", §8).
import fs from "node:fs";
import path from "node:path";
import { encodeFileName, hashSource, initFileName, isScript, nameProblem, TEMP_PREFIX, toDisk, type ScriptKind } from "./codec.ts";
import type { RootSpec } from "./config.ts";
import type { RecordNow, RecordResult, StudioRecord } from "./protocol.ts";
import type { DiskImage, DNode } from "./scan.ts";

/** The text of a .gitkeep Tether writes: how it tells its own from a dev's. */
export const GITKEEP_TEXT = "Tether keeps this empty folder in git. It removes this file when the folder gains an entry.\n";

export interface Conflict {
  path: string[];
  file: string;
  source: string;
}

export interface MergeOutcome {
  results: RecordResult[];
  conflicts: Conflict[];
  /** Records left for later because a file could not be written (a locked file); the rest were applied. */
  retried: number;
}

interface Plan {
  record: StudioRecord;
  now: RecordNow | null;
  base: DNode | null;
  kind: "create" | "update" | "remove" | "freeze" | "noop";
  moves: boolean;
  result?: RecordResult;
  written?: boolean;
}

export function applyRecords(roots: RootSpec[], disk: DiskImage, records: StudioRecord[], eol: "lf" | "crlf"): MergeOutcome {
  const conflicts: Conflict[] = [];
  let tempCounter = 0;

  const rootFor = (names: string[]) => {
    let best: RootSpec | undefined;
    for (const root of roots) {
      if (root.path.length <= names.length && root.path.every((p, i) => p.toLowerCase() === names[i]?.toLowerCase())) {
        if (!best || root.path.length > best.path.length) best = root;
      }
    }
    return best;
  };

  const resolve = (names: string[]): DNode | null => {
    const root = rootFor(names);
    if (!root) return null;
    const scan = disk.get(root.key);
    if (!scan || !("node" in scan)) return null;
    let node: DNode = scan.node;
    for (const name of names.slice(root.path.length)) {
      const lower = name.toLowerCase();
      const matches = node.children.filter((c) => c.name.toLowerCase() === lower && !c.blocked);
      if (matches.length !== 1) return null;
      node = matches[0];
    }
    return node;
  };

  // --- file system steps, each keeping the node tree true to the disk ---
  const entryPath = (node: DNode) => node.dir ?? (node.file as string);

  const rebase = (node: DNode, from: string, to: string) => {
    const swap = (p?: string) => (p && (p === from || p.startsWith(from + path.sep)) ? to + p.slice(from.length) : p);
    node.dir = swap(node.dir);
    node.file = swap(node.file);
    for (const child of node.children) rebase(child, from, to);
  };

  const ensureDirForm = (node: DNode) => {
    if (node.dir) return;
    const file = node.file as string;
    const dir = path.join(path.dirname(file), node.name);
    fs.mkdirSync(dir, { recursive: true });
    const init = path.join(dir, initFileName(node.kind as ScriptKind));
    fs.renameSync(file, init);
    node.dir = dir;
    node.file = init;
  };

  // git drops an empty directory, so a checkout elsewhere would never get the folder: a folder Tether leaves
  // empty gets a .gitkeep carrying GITKEEP_TEXT, and only a .gitkeep with exactly that text is ever removed
  // (when the folder gains an entry). A dev's own .gitkeep is never touched.
  let fsSteps = 0;
  const keepCandidates = new Set<DNode>();
  const keep = (node: DNode) => keepCandidates.add(node);
  const keepIfEmpty = (node: DNode) => {
    if (node.kind !== "Folder" || !node.dir || node.children.some((c) => !c.optional)) return;
    try {
      if (fs.readdirSync(node.dir).length === 0) fs.writeFileSync(path.join(node.dir, ".gitkeep"), GITKEEP_TEXT);
    } catch {}
  };
  const unkeep = (dir: string) => {
    const marker = path.join(dir, ".gitkeep");
    try {
      if (fs.readFileSync(marker, "utf8") === GITKEEP_TEXT) fs.rmSync(marker);
    } catch {}
  };

  const write = (node: DNode, source: string) => {
    const file = node.file as string;
    fs.writeFileSync(file, (node.bom ? "\ufeff" : "") + toDisk(source, node.eol ?? eol));
    fsSteps++;
    node.source = source;
    node.hash = hashSource(source);
  };

  const createUnder = (parent: DNode, now: RecordNow): DNode => {
    if (isScript(parent.kind)) ensureDirForm(parent);
    const base = parent.dir as string;
    const node: DNode = { name: now.name, kind: now.kind, children: [], parent };
    fsSteps++;
    unkeep(base);
    if (now.kind === "Folder") {
      node.dir = path.join(base, now.name);
      fs.mkdirSync(node.dir, { recursive: true });
      keep(node);
    } else {
      node.file = path.join(base, encodeFileName(now.name, now.kind));
      node.eol = eol;
      write(node, now.source ?? "");
    }
    parent.children.push(node);
    return node;
  };

  const createRoot = (root: RootSpec, now: RecordNow): DNode => {
    fs.mkdirSync(root.dir, { recursive: true });
    const node: DNode = { name: root.name, kind: now.kind, children: [], parent: null, rootKey: root.key };
    fsSteps++;
    if (now.kind === "Folder") {
      node.dir = path.join(root.dir, root.name);
      fs.mkdirSync(node.dir, { recursive: true });
      keep(node);
    } else {
      node.file = path.join(root.dir, encodeFileName(root.name, now.kind));
      node.eol = eol;
      write(node, now.source ?? "");
    }
    disk.set(root.key, { node });
    return node;
  };

  const moveTo = (node: DNode, parent: DNode, name: string) => {
    if (isScript(parent.kind)) ensureDirForm(parent);
    const from = entryPath(node);
    const to = node.dir ? path.join(parent.dir as string, name) : path.join(parent.dir as string, encodeFileName(name, node.kind as ScriptKind));
    if (from !== to) {
      fs.renameSync(from, to);
      fsSteps++;
      unkeep(parent.dir as string);
      if (node.parent && node.parent !== parent) keep(node.parent);
    }
    rebase(node, from, to);
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    node.parent = parent;
    parent.children.push(node);
    node.name = name;
  };

  const stepAside = (node: DNode) => {
    const temp = `${TEMP_PREFIX}${process.pid}-${++tempCounter}`;
    const from = entryPath(node);
    const to = path.join(path.dirname(from), node.dir ? temp : `${temp}.luau`);
    fs.renameSync(from, to);
    rebase(node, from, to);
    node.name = temp;
  };

  const setKind = (node: DNode, kind: ScriptKind) => {
    const file = node.file as string;
    const next = node.dir ? path.join(node.dir, initFileName(kind)) : path.join(path.dirname(file), encodeFileName(node.name, kind));
    if (next !== file) {
      fs.renameSync(file, next);
      fsSteps++;
    }
    node.file = next;
    node.kind = kind;
  };

  const remove = (node: DNode) => {
    if (node.file) fs.rmSync(node.file, { force: true });
    fsSteps++;
    if (node.parent) keep(node.parent);
    if (node.dir) {
      try {
        fs.rmdirSync(node.dir); // only when empty: .gitkeep and other files keep it
      } catch {}
    }
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
    else if (node.rootKey) disk.set(node.rootKey, { missing: true });
  };

  // --- planning ---
  const plans: Plan[] = records.map((record) => {
    const now = record.now;
    // A blocked name (a duplicate sibling, or a name the disk cannot hold) freezes the disk until it is renamed;
    // the daemon checks names itself, since the plugin is on the other side of a trust boundary
    if (now && (now.blocked || (!now.root && nameProblem(now.name, now.kind)))) return { record, now, base: null, kind: "freeze", moves: false };
    // A base that was itself blocked never reached the disk: this is a creation
    const hasBase = !!record.base && !record.base.blocked;
    const base = hasBase ? resolve(record.base!.path) : null;
    // Removing something whose agreed state was blocked: it never reached the disk
    if (!hasBase && !now) return { record, now, base: null, kind: "noop", moves: false };
    if (!hasBase) return { record, now, base: null, kind: "create", moves: true };
    if (!now) return { record, now: null, base, kind: "remove", moves: false };
    const moves = record.base!.path.join("/") !== now.path.join("/");
    return { record, now, base, kind: "update", moves };
  });

  const casOk = (p: Plan) => {
    const b = p.record.base!;
    if (!p.base || p.base.kind !== b.kind) return false;
    if (!isScript(b.kind)) return true;
    return p.base.hash === (b.hash ?? hashSource(b.source ?? ""));
  };
  const alreadyThere = (now: RecordNow) => {
    const node = resolve(now.path);
    return !!node && node.kind === now.kind && (!isScript(now.kind) || node.hash === hashSource(now.source ?? ""));
  };
  const conflict = (p: Plan, note: string) => {
    p.result = { id: p.record.id, ok: false, conflict: true, note };
    const now = p.now;
    if (now && isScript(now.kind) && now.source !== undefined) {
      conflicts.push({ path: now.path, file: [...now.path.slice(0, -1), encodeFileName(now.name, now.kind)].join("/"), source: now.source });
    }
  };
  const ok = (p: Plan, note?: string) => {
    p.result = { id: p.record.id, ok: true, ...(p.now && isScript(p.now.kind) ? { hash: hashSource(p.now.source ?? "") } : {}), ...(note ? { note } : {}) };
  };

  for (const p of plans) {
    if (p.kind === "freeze") p.result = { id: p.record.id, ok: true, frozen: true, note: "not synced while its name is blocked" };
    else if (p.kind === "update" && !casOk(p)) {
      if (alreadyThere(p.now!)) ok(p);
      else conflict(p, "the file changed on disk since Studio last agreed with it");
    } else if (p.kind === "remove" && !casOk(p)) {
      if (!p.base) ok(p, "already gone on disk");
      else conflict(p, "the file changed on disk since Studio last agreed with it");
    }
  }
  const leaving = new Set<DNode>();
  for (const p of plans) if (!p.result && p.base && (p.kind === "remove" || p.moves)) leaving.add(p.base);

  // One record that cannot be written (a locked file) waits on its own; every other record still lands. Each
  // file system step updates the node tree only after it succeeds, so the tree stays true after a failure.
  const retriedPaths = new Set<string>();
  const run = (p: Plan, step: () => void) => {
    if (p.result) return;
    const before = fsSteps;
    try {
      step();
      if (!p.result && fsSteps > before) p.written = true;
    } catch (error) {
      p.result = { id: p.record.id, ok: false, retry: true, note: (error as Error).message };
      if (p.now) retriedPaths.add(p.now.path.join("/").toLowerCase());
    }
  };

  // Phase 1: moves and creations, parents before children
  const phase1 = plans.filter((p) => p.kind === "create" || (p.kind === "update" && p.moves));
  phase1.sort((a, b) => a.now!.path.length - b.now!.path.length);
  for (const p of phase1) {
    run(p, () => {
      const now = p.now!;
      if (now.root) {
        const root = roots.find((r) => r.key === now.root);
        const existing = root ? resolve(root.path) : null;
        if (!root || p.kind === "update") return conflict(p, "a root's place is fixed by tether.json");
        if (existing) {
          if (existing.kind === now.kind && (!isScript(now.kind) || existing.hash === hashSource(now.source ?? ""))) return;
          return conflict(p, "the root already exists on disk");
        }
        createRoot(root, now);
        return;
      }
      const parent = resolve(now.path.slice(0, -1));
      if (!parent || parent.blocked) {
        if (retriedPaths.has(now.path.slice(0, -1).join("/").toLowerCase())) {
          p.result = { id: p.record.id, ok: false, retry: true, note: "its parent is waiting on a locked file" };
          retriedPaths.add(now.path.join("/").toLowerCase());
          return;
        }
        return conflict(p, "its parent is not on disk");
      }
      const lower = now.name.toLowerCase();
      const occupant = parent.children.find((c) => c !== p.base && c.name.toLowerCase() === lower);
      if (occupant) {
        if (leaving.has(occupant)) stepAside(occupant);
        else if (p.kind === "create" && !occupant.optional && occupant.kind === now.kind && (!isScript(now.kind) || occupant.hash === hashSource(now.source ?? ""))) {
          return; // already there: a resumed batch
        } else if (occupant.optional && now.kind === "Folder") {
          if (p.kind === "create") {
            occupant.optional = false; // a .gitkeep directory becomes the folder
            return;
          }
          return conflict(p, "a directory of that name is already on disk");
        } else return conflict(p, "another file already holds that name on disk");
      }
      if (p.kind === "create") createUnder(parent, now);
      else moveTo(p.base!, parent, now.name);
    });
  }

  // Phase 2: kind and source
  for (const p of plans) {
    if (p.kind !== "update") continue;
    run(p, () => {
      const node = p.base!;
      const now = p.now!;
      if (node.kind !== now.kind) {
        if (!isScript(node.kind) || !isScript(now.kind)) return conflict(p, "a folder and a script cannot turn into each other");
        setKind(node, now.kind);
      }
      if (isScript(now.kind) && node.hash !== hashSource(now.source ?? "")) write(node, now.source ?? "");
    });
  }

  // Phase 3: removals, deepest first
  const phase3 = plans.filter((p) => p.kind === "remove");
  phase3.sort((a, b) => b.record.base!.path.length - a.record.base!.path.length);
  for (const p of phase3) {
    run(p, () => {
      const node = p.base!;
      if (node.rootKey) return conflict(p, "a root is never removed by a Studio change");
      if (node.children.some((c) => !c.optional)) return conflict(p, "it holds files on disk Studio does not know");
      remove(node);
    });
  }

  for (const folder of keepCandidates) keepIfEmpty(folder);
  for (const p of plans) {
    if (!p.result) ok(p);
    if (p.written && p.result!.ok) p.result!.written = true;
  }
  return { results: plans.map((p) => p.result!), conflicts, retried: plans.filter((p) => p.result!.retry).length };
}
