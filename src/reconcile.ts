// The one convergence function (DESIGN.md §7): the ops that make Studio equal to disk.
// Pure: reads a disk image and the daemon's image of Studio, returns ops, backups and warnings.
import crypto from "node:crypto";
import { encodeFileName, isScript } from "./codec.ts";
import type { RootSpec } from "./config.ts";
import { childIndex, type Image, type Op, type SNode } from "./protocol.ts";
import type { DiskImage, DNode } from "./scan.ts";

export interface Backup {
  /** Studio path of the script whose source is saved. */
  path: string[];
  file: string;
  source: string;
}

export interface ReconcileResult {
  ops: Op[];
  backups: Backup[];
  warnings: string[];
}

interface Placed {
  op: Op;
  depth: number;
}

export function reconcile(roots: RootSpec[], disk: DiskImage, image: Image, mintId: () => string): ReconcileResult {
  const kids = childIndex(image);
  const placed: Placed[] = [];
  const kindOps: Op[] = [];
  const sourceOps: Op[] = [];
  const removeOps: Op[] = [];
  const backups: Backup[] = [];
  const warnings: string[] = [];
  const studioOnly: { node: SNode; path: string[] }[] = [];
  const diskOnly: { node: DNode; parentId: string | null; root?: RootSpec; path: string[] }[] = [];

  const studioChildren = (id: string) => kids.get(id) ?? [];

  const backup = (node: SNode, path: string[]) => {
    if (isScript(node.kind) && node.source !== undefined) {
      backups.push({ path, file: [...path.slice(0, -1), encodeFileName(node.name, node.kind)].join("/"), source: node.source });
    }
  };
  const backupTree = (node: SNode, path: string[]) => {
    backup(node, path);
    for (const child of studioChildren(node.id)) backupTree(child, [...path, child.name]);
  };

  const pair = (d: DNode, s: SNode, path: string[], skipName = false) => {
    if (!skipName && d.name !== s.name && !s.root) {
      placed.push({ op: { op: "move", id: s.id, parentId: s.parentId as string, name: d.name }, depth: path.length });
    }
    if (d.kind !== s.kind) {
      backup(s, path);
      kindOps.push({ op: "setKind", id: s.id, kind: d.kind, source: d.source, hash: d.hash });
    } else if (isScript(d.kind) && d.hash !== s.hash) {
      backup(s, path);
      sourceOps.push({ op: "setSource", id: s.id, source: d.source ?? "", hash: d.hash ?? "", base: s.hash });
    }
    pairChildren(d.children, studioChildren(s.id), s.id, path);
  };

  const pairChildren = (dc: DNode[], sc: SNode[], parentId: string, path: string[]) => {
    const groups = new Map<string, { d: DNode[]; s: SNode[] }>();
    const group = (name: string) => {
      const key = name.toLowerCase();
      let g = groups.get(key);
      if (!g) groups.set(key, (g = { d: [], s: [] }));
      return g;
    };
    for (const d of dc) group(d.name).d.push(d);
    for (const s of sc) {
      if (s.blocked === "name") continue; // out of sync until renamed; never touched
      group(s.name).s.push(s);
    }
    for (const g of groups.values()) {
      const name = (g.s[0] ?? g.d[0]).name;
      const childPath = [...path, name];
      if (g.s.length > 1 || g.s.some((s) => s.blocked)) {
        warnings.push(`${childPath.join(".")}: two instances share this name in Studio; rename one to sync it`);
        continue;
      }
      if (g.d.length > 1 || g.d.some((d) => d.blocked)) {
        warnings.push(`${childPath.join(".")}: ${g.d.find((d) => d.blocked)?.blocked ?? "two entries on disk share this name"}`);
        continue;
      }
      const d = g.d[0];
      const s = g.s[0];
      if (d && s) {
        if (d.optional && s.kind !== "Folder") studioOnly.push({ node: s, path: childPath });
        else pair(d, s, childPath);
      } else if (d) {
        if (!d.optional) diskOnly.push({ node: d, parentId, path: childPath });
      } else if (s) {
        studioOnly.push({ node: s, path: childPath });
      }
    }
  };

  for (const root of roots) {
    const scan = disk.get(root.key);
    const studioRoots = [...image.values()].filter((n) => n.root === root.key);
    if (!scan || "missing" in scan) {
      warnings.push(`${root.key}: missing on disk, so it is not synced (Studio is left as it is)`);
      continue;
    }
    if ("blocked" in scan) {
      warnings.push(`${root.key}: ${scan.blocked}`);
      continue;
    }
    if (studioRoots.length > 1 || studioRoots.some((s) => s.blocked)) {
      warnings.push(`${root.key}: two instances share this name in Studio; rename one to sync it`);
      continue;
    }
    const s = studioRoots[0];
    if (s) pair(scan.node, s, root.path);
    else diskOnly.push({ node: scan.node, parentId: null, root, path: root.path });
  }

  // Renames and moves made in git: a unique subtree signature on both sides
  const hasScripts = (s: SNode): boolean => isScript(s.kind) || studioChildren(s.id).some(hasScripts);
  const dHasScripts = (d: DNode): boolean => isScript(d.kind) || d.children.some(dHasScripts);
  const dSig = new Map<DNode, string>();
  const sSig = new Map<SNode, string>();
  const sigD = (d: DNode): string => {
    let sig = dSig.get(d);
    if (sig === undefined) {
      // Folders with no script under them are left out on both sides: git never carries an empty folder
      const parts = d.children
        .filter((c) => !c.optional && !c.blocked && dHasScripts(c))
        .map((c) => `${c.name.toLowerCase()}=${sigD(c)}`)
        .sort();
      sig = digest(`${d.kind}|${d.hash ?? ""}|${parts.join(",")}`);
      dSig.set(d, sig);
    }
    return sig;
  };
  const sigS = (s: SNode): string => {
    let sig = sSig.get(s);
    if (sig === undefined) {
      const parts = studioChildren(s.id)
        .filter((c) => !c.blocked && hasScripts(c))
        .map((c) => `${c.name.toLowerCase()}=${sigS(c)}`)
        .sort();
      sig = digest(`${s.kind}|${s.hash ?? ""}|${parts.join(",")}`);
      sSig.set(s, sig);
    }
    return sig;
  };

  const hasForeign = (s: SNode): boolean => s.foreign || !!s.blocked || studioChildren(s.id).some(hasForeign);

  const bySigS = new Map<string, number[]>();
  studioOnly.forEach((entry, i) => {
    const sig = sigS(entry.node);
    bySigS.set(sig, [...(bySigS.get(sig) ?? []), i]);
  });
  const bySigD = new Map<string, number[]>();
  diskOnly.forEach((entry, i) => {
    if (entry.root) return; // a root is created in place, never moved into
    const sig = sigD(entry.node);
    bySigD.set(sig, [...(bySigD.get(sig) ?? []), i]);
  });
  const movedS = new Set<number>();
  const movedD = new Set<number>();
  for (const [sig, ds] of bySigD) {
    const ss = bySigS.get(sig);
    if (ds.length !== 1 || !ss || ss.length !== 1) continue;
    const d = diskOnly[ds[0]];
    const s = studioOnly[ss[0]];
    movedD.add(ds[0]);
    movedS.add(ss[0]);
    // Only a root has no parent, and roots never enter bySigD
    placed.push({ op: { op: "move", id: s.node.id, parentId: d.parentId as string, name: d.node.name }, depth: d.path.length });
    pair(d.node, s.node, d.path, true);
  }

  const create = (d: DNode, parentId: string | null, path: string[], root?: RootSpec) => {
    const id = mintId();
    placed.push({
      op: {
        op: "create",
        id,
        ...(root ? { container: root.container, root: root.key } : { parentId: parentId as string }),
        name: d.name,
        kind: d.kind,
        source: d.source,
        hash: d.hash,
      },
      depth: path.length,
    });
    for (const child of d.children) {
      if (child.optional || child.blocked) continue;
      create(child, id, [...path, child.name]);
    }
  };
  diskOnly.forEach((entry, i) => {
    if (!movedD.has(i)) create(entry.node, entry.parentId, entry.path, entry.root);
  });

  studioOnly.forEach((entry, i) => {
    if (movedS.has(i)) return;
    const s = entry.node;
    if (s.root) return; // never remove a root
    const foreign = hasForeign(s);
    if (!hasScripts(s) && foreign) return; // a folder of packages git cannot carry: left alone
    backupTree(s, entry.path);
    removeOps.push(foreign ? { op: "quarantine", id: s.id } : { op: "delete", id: s.id });
  });

  placed.sort((a, b) => a.depth - b.depth);
  return { ops: [...placed.map((p) => p.op), ...kindOps, ...sourceOps, ...removeOps], backups, warnings };
}

function digest(text: string): string {
  return crypto.createHash("sha1").update(text).digest("hex").slice(0, 16);
}
