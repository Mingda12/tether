// Reads a place's tree into nodes. Only files whose mtime or size moved since the last scan are re-read.
import fs from "node:fs";
import path from "node:path";
import { decodeFileName, detectEol, hashSource, initKind, isScript, nameProblem, normalizeSource, type Kind, type ScriptKind } from "./codec.ts";
import type { PlaceSpec, RootSpec } from "./config.ts";

export interface DNode {
  name: string;
  kind: Kind;
  source?: string;
  hash?: string;
  eol?: "lf" | "crlf";
  /** The file starts with a UTF-8 BOM: kept when Tether rewrites it. */
  bom?: boolean;
  /** Absolute path of a script's file (a leaf file, or the init file of a directory-form script). */
  file?: string;
  /** Absolute directory of a folder or a directory-form script. */
  dir?: string;
  children: DNode[];
  parent: DNode | null;
  /** A directory holding no scripts, only other files (.gitkeep): pairs with a Studio folder, never creates one. */
  optional?: boolean;
  blocked?: string;
  rootKey?: string;
}

/** A root's scan: its node, null when its entry is missing, or the reason it cannot sync. */
export type RootScan = { node: DNode } | { missing: true } | { blocked: string };
export type DiskImage = Map<string, RootScan>;

interface CachedFile {
  mtimeMs: number;
  size: number;
  source: string;
  hash: string;
  eol: "lf" | "crlf";
  bom: boolean;
}

export class Scanner {
  private cache = new Map<string, CachedFile>();

  readScript(file: string): CachedFile {
    const stat = fs.statSync(file);
    const hit = this.cache.get(file);
    if (hit && hit.mtimeMs === stat.mtimeMs && hit.size === stat.size) return hit;
    const raw = fs.readFileSync(file, "utf8");
    const source = normalizeSource(raw);
    const entry = { mtimeMs: stat.mtimeMs, size: stat.size, source, hash: hashSource(source), eol: detectEol(raw), bom: raw.charCodeAt(0) === 0xfeff };
    // A file still being written changes under us: keep the read but do not cache it
    const after = fs.statSync(file);
    if (after.mtimeMs === stat.mtimeMs && after.size === stat.size) this.cache.set(file, entry);
    return entry;
  }

  scanPlace(place: PlaceSpec): DiskImage {
    const image: DiskImage = new Map();
    for (const root of place.roots) image.set(root.key, this.scanRoot(root));
    return image;
  }

  scanRoot(root: RootSpec): RootScan {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      return { missing: true };
    }
    const lower = root.name.toLowerCase();
    const matches = entries.filter((e) => {
      if (e.isDirectory()) return e.name.toLowerCase() === lower;
      if (!e.isFile()) return false;
      const decoded = decodeFileName(e.name);
      return decoded !== null && decoded.name.toLowerCase() === lower;
    });
    if (matches.length === 0) return { missing: true };
    if (matches.length > 1) return { blocked: `${matches.map((m) => m.name).join(" and ")} both claim root ${root.key}` };
    const entry = matches[0];
    const full = path.join(root.dir, entry.name);
    const node = entry.isDirectory() ? this.scanDir(full, entry.name, null) : this.scanFile(full, null);
    if (!node) return { missing: true };
    node.rootKey = root.key;
    node.name = root.name;
    if (node.optional) node.optional = false; // a root directory is the root folder, whatever it holds
    return { node };
  }

  private scanFile(file: string, parent: DNode | null): DNode | null {
    const decoded = decodeFileName(path.basename(file));
    if (!decoded) return null;
    const read = this.readScript(file);
    return { name: decoded.name, kind: decoded.kind, source: read.source, hash: read.hash, eol: read.eol, bom: read.bom, file, children: [], parent };
  }

  private scanDir(dir: string, name: string, parent: DNode | null): DNode {
    const node: DNode = { name, kind: "Folder", dir, children: [], parent };
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return node;
    }
    const inits: { file: string; kind: ScriptKind }[] = [];
    let otherFiles = 0;
    for (const entry of entries) {
      if (entry.name.startsWith(".")) {
        otherFiles++;
        continue;
      }
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        node.children.push(this.scanDir(full, entry.name, node));
      } else if (entry.isFile()) {
        const kind = initKind(entry.name);
        if (kind) inits.push({ file: full, kind });
        else {
          const child = this.scanFile(full, node);
          if (child) node.children.push(child);
          else otherFiles++;
        }
      }
    }
    if (inits.length > 1) {
      node.blocked = `two init files in ${dir}`;
    } else if (inits.length === 1) {
      const read = this.readScript(inits[0].file);
      node.kind = inits[0].kind;
      node.file = inits[0].file;
      node.source = read.source;
      node.hash = read.hash;
      node.eol = read.eol;
      node.bom = read.bom;
    }
    markDuplicates(node.children);
    for (const child of node.children) {
      const problem = nameProblem(child.name, child.kind);
      if (problem && !child.blocked) child.blocked = `"${child.name}": ${problem}`;
    }
    if (node.kind === "Folder" && !node.blocked) {
      const hasContent = node.children.some((c) => !c.optional);
      node.optional = !hasContent && (otherFiles > 0 || node.children.length > 0);
    }
    return node;
  }
}

function markDuplicates(children: DNode[]): void {
  const groups = new Map<string, DNode[]>();
  for (const child of children) {
    const key = child.name.toLowerCase();
    const group = groups.get(key);
    if (group) group.push(child);
    else groups.set(key, [child]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    // A directory that only holds .gitkeep next to a script of that name is not a real clash
    const real = group.filter((c) => !c.optional);
    if (real.length < 2) {
      for (const c of group) if (c.optional) children.splice(children.indexOf(c), 1);
      continue;
    }
    for (const c of group) c.blocked = `${group.map((g) => path.basename(g.dir ?? g.file ?? g.name)).join(" and ")} are one name on disk`;
  }
}

/** Every script under a node, for backups and counts. */
export function* walk(node: DNode): Generator<DNode> {
  yield node;
  for (const child of node.children) yield* walk(child);
}

export function isScriptNode(node: { kind: Kind }): boolean {
  return isScript(node.kind);
}
