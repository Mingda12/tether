// The wire protocol (DESIGN.md §6) and the daemon's image of Studio.
import type { Kind } from "./codec.ts";

export const PROTOCOL = 2; // 2: assemble (mode, undo, hidden, committed)
export const FRAGMENT_BYTES = 128 * 1024;
export const MAX_OPS_PER_APPLY = 200;

/** "duplicate" freezes the name on both sides; "name" takes the node out of sync until it is renamed. */
export type Blocked = "duplicate" | "name";

/** A synced instance as Studio reports it. */
export interface SNode {
  id: string;
  parentId: string | null;
  root?: string;
  name: string;
  kind: Kind;
  source?: string;
  hash?: string;
  /** Holds instances Tether does not sync (parts, packages, blocked children): never destroyed. */
  foreign: boolean;
  blocked?: Blocked;
}

export type Image = Map<string, SNode>;

export interface RecordBase {
  path: string[];
  kind: Kind;
  hash?: string;
  source?: string;
  blocked?: Blocked;
}

export interface RecordNow {
  path: string[];
  parentId: string | null;
  root?: string;
  name: string;
  kind: Kind;
  source?: string;
  foreign: boolean;
  blocked?: Blocked;
}

export interface StudioRecord {
  id: string;
  base: RecordBase | null;
  now: RecordNow | null;
}

export interface RecordResult {
  id: string;
  ok: boolean;
  hash?: string;
  conflict?: boolean;
  retry?: boolean;
  /** Not applied while the name is blocked: neither side's agreed state moves. */
  frozen?: boolean;
  /** The record changed the disk (not already there, not a conflict). */
  written?: boolean;
  note?: string;
}

export type Op =
  | { op: "create"; id: string; parentId?: string; container?: string[]; root?: string; name: string; kind: Kind; source?: string; hash?: string }
  | { op: "move"; id: string; parentId: string; name: string }
  | { op: "setSource"; id: string; source: string; hash: string; base?: string }
  | { op: "setKind"; id: string; kind: Kind; source?: string; hash?: string }
  | { op: "delete"; id: string }
  | { op: "quarantine"; id: string };

export interface OpResult {
  ok: boolean;
  err?: string;
  lost?: string;
  /** Unsent edits of the descendants an op removed from Studio's sync, at their agreed paths. */
  lostBelow?: { path: string[]; source: string }[];
  quarantined?: boolean;
}

export function childIndex(image: Image): Map<string | null, SNode[]> {
  const index = new Map<string | null, SNode[]>();
  for (const node of image.values()) {
    const list = index.get(node.parentId);
    if (list) list.push(node);
    else index.set(node.parentId, [node]);
  }
  return index;
}

export function descendantsOf(image: Image, id: string): SNode[] {
  const index = childIndex(image);
  const out: SNode[] = [];
  const visit = (parentId: string) => {
    for (const child of index.get(parentId) ?? []) {
      out.push(child);
      visit(child.id);
    }
  };
  visit(id);
  return out;
}

/** The Studio path of an image node, from its root's path. */
export function imagePath(image: Image, id: string, rootPaths: Map<string, string[]>): string[] | null {
  const names: string[] = [];
  let node = image.get(id);
  for (let guard = 0; node && guard < 1000; guard++) {
    if (node.root) {
      const rootPath = rootPaths.get(node.root);
      return rootPath ? [...rootPath, ...names] : null;
    }
    names.unshift(node.name);
    node = node.parentId ? image.get(node.parentId) : undefined;
  }
  return null;
}

/** The optimistic image: what Studio holds once these ops have applied. */
export function applyOpsToImage(image: Image, ops: Op[]): void {
  for (const op of ops) {
    switch (op.op) {
      case "create":
        image.set(op.id, {
          id: op.id,
          parentId: op.parentId ?? null,
          root: op.root,
          name: op.name,
          kind: op.kind,
          source: op.source,
          hash: op.hash,
          foreign: false,
        });
        break;
      case "move": {
        const node = image.get(op.id);
        if (node) {
          node.parentId = op.parentId;
          node.name = op.name;
        }
        break;
      }
      case "setSource": {
        const node = image.get(op.id);
        if (node) {
          node.source = op.source;
          node.hash = op.hash;
        }
        break;
      }
      case "setKind": {
        const node = image.get(op.id);
        if (node) {
          node.kind = op.kind;
          node.source = op.source;
          node.hash = op.hash;
        }
        break;
      }
      case "delete":
      case "quarantine":
        removeFromImage(image, op.id);
        break;
    }
  }
}

export function removeFromImage(image: Image, id: string): void {
  for (const node of descendantsOf(image, id)) image.delete(node.id);
  image.delete(id);
}

/** Splits one message into frames no larger than `max` characters (DESIGN.md §6). */
export function frame(message: object, max = FRAGMENT_BYTES, fid = 0): string[] {
  const text = JSON.stringify(message);
  if (Buffer.byteLength(text) <= max) return [text];
  // Re-encoding a JSON slice as a string can at most double it (every character escaped)
  // A frame's limit is in bytes: a piece shrinks until its frame fits (CJK is 3 bytes a character, escapes 6)
  const budget = max - 200;
  const pieces: string[] = [];
  for (let start = 0; start < text.length; ) {
    let size = Math.max(2, Math.floor(budget / 2));
    let end: number;
    for (;;) {
      end = Math.min(text.length, start + size);
      // Never split a surrogate pair: the plugin decodes each piece as UTF-8 on its own
      const last = text.charCodeAt(end - 1);
      if (end < text.length && last >= 0xd800 && last <= 0xdbff) end--;
      if (Buffer.byteLength(JSON.stringify(text.slice(start, end))) <= budget || size <= 2) break;
      size = Math.floor(size * 0.6);
    }
    pieces.push(text.slice(start, end));
    start = end;
  }
  return pieces.map((d, i) => JSON.stringify({ t: "frag", fid, i, n: pieces.length, d }));
}

/** Reassembles `frag` frames; returns a whole message when one completes. */
export class Reassembler {
  private parts = new Map<number, string[]>();

  push(text: string): any | null {
    const message = JSON.parse(text);
    if (message?.t !== "frag") return message;
    const { fid, i, n, d } = message;
    if (!Number.isInteger(fid) || !Number.isInteger(i) || !Number.isInteger(n) || typeof d !== "string" || i < 0 || i >= n || n > 100000) {
      throw new Error("malformed fragment");
    }
    let parts = this.parts.get(fid);
    if (!parts) {
      parts = new Array(n);
      this.parts.set(fid, parts);
    }
    parts[i] = d;
    for (let k = 0; k < n; k++) if (parts[k] === undefined) return null;
    this.parts.delete(fid);
    return JSON.parse(parts.join(""));
  }
}
