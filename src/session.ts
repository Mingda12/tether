// One connected Studio for one place: every event goes through one ordered loop (DESIGN.md §7, §9).
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WebSocket } from "ws";
import { hashSource, isKind, nameProblem, normalizeSource } from "./codec.ts";
import type { Config, PlaceSpec } from "./config.ts";
import type { Logger } from "./log.ts";
import { applyRecords, type Conflict } from "./merge.ts";
import {
  applyOpsToImage,
  frame,
  imagePath,
  MAX_OPS_PER_APPLY,
  PROTOCOL,
  Reassembler,
  removeFromImage,
  type Image,
  type Op,
  type OpResult,
  type RecordBase,
  type RecordNow,
  type RecordResult,
  type SNode,
  type StudioRecord,
} from "./protocol.ts";
import { reconcile, type Backup } from "./reconcile.ts";
import type { DiskImage, Scanner } from "./scan.ts";

export interface SessionHost {
  config: Config;
  place: PlaceSpec;
  scanner: Scanner;
  log: Logger;
  dataDir: string;
  onClose(session: Session): void;
}

const PING_MS = 5000;
const DEAD_MS = 15000;

export class Session {
  readonly id = crypto.randomBytes(4).toString("hex");
  private host: SessionHost;
  private ws: WebSocket;
  private queue: Promise<void> = Promise.resolve();
  private reassembler = new Reassembler();
  private seqOut = 0;
  private seqIn = 0;
  private fid = 0;
  private idCounter = 0;
  private image: Image = new Map();
  private disk: DiskImage = new Map();
  private ready = false;
  private diskQueued = false;
  private closed = false;
  private pending = new Map<number, { ops: Op[]; paths: (string[] | null)[] }>();
  private nextOpId = 1;
  private savedConflicts = new Set<string>();
  /** Instances whose blocked name froze them, with the warning to show until they are renamed. */
  private frozen = new Map<string, string>();
  /** Paths whose last write failed (a locked file), reported once until they are written. */
  private waiting = new Set<string>();
  private warnings = "";
  private lastPong = Date.now();
  private pinger: NodeJS.Timeout;
  private resyncTimes: number[] = [];
  private resyncTimer: NodeJS.Timeout | null = null;
  lastActivity = Date.now();

  constructor(host: SessionHost, ws: WebSocket) {
    this.host = host;
    this.ws = ws;
    ws.on("message", (data) => this.receive(data.toString()));
    ws.on("close", () => this.close("socket closed"));
    ws.on("error", (error) => this.close(`socket error: ${error.message}`));
    this.pinger = setInterval(() => {
      if (Date.now() - this.lastPong > DEAD_MS) this.close("no pong for 15 s");
      else this.send({ t: "ping" });
    }, PING_MS);
    const roots = host.place.roots.map((r) => ({ key: r.key, path: r.path, container: r.container }));
    this.send({ t: "welcome", place: host.place.key, protocol: PROTOCOL, roots });
    host.log.info(`[${host.place.key}] session ${this.id} opened`);
  }

  get alive(): boolean {
    return !this.closed && Date.now() - this.lastPong < DEAD_MS;
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.pinger);
    if (this.resyncTimer) clearTimeout(this.resyncTimer);
    try {
      this.ws.close();
    } catch {}
    this.host.log.info(`[${this.host.place.key}] session ${this.id} closed: ${reason}`);
    this.host.onClose(this);
  }

  /** The watcher saw the tree move. */
  diskChanged(): void {
    if (!this.ready || this.diskQueued) return;
    this.diskQueued = true; // hints arriving while one waits in the queue fold into it
    this.enqueue("disk", () => {
      this.diskQueued = false;
      return this.reconcileAndSend();
    });
  }

  /** Resolves once everything queued so far has run (tests). */
  idle(): Promise<void> {
    return this.queue;
  }

  private enqueue(what: string, task: () => void | Promise<void>): void {
    this.queue = this.queue.then(async () => {
      if (this.closed) return;
      try {
        await task();
      } catch (error) {
        this.host.log.error(`[${this.host.place.key}] ${what}: ${(error as Error).stack ?? error}`);
        this.close(`internal error in ${what}`);
      }
    });
  }

  private send(message: Record<string, unknown>): void {
    if (this.closed) return;
    const full = { ...message, session: this.id, seq: ++this.seqOut };
    for (const text of frame(full, undefined, ++this.fid)) this.ws.send(text);
  }

  private receive(text: string): void {
    this.lastActivity = Date.now();
    let message: any;
    try {
      message = this.reassembler.push(text);
    } catch {
      return this.close("malformed frame");
    }
    if (!message) return;
    if (message.session !== this.id || message.seq !== this.seqIn + 1) {
      return this.close(`out of order (session ${message.session}, seq ${message.seq}, expected ${this.seqIn + 1})`);
    }
    this.seqIn++;
    this.lastPong = Date.now();
    switch (message.t) {
      case "pong":
        return;
      case "connect":
      case "snapshot":
        return this.enqueue(message.t, () => this.onSnapshot(message));
      case "changes":
        return this.enqueue("changes", () => this.onChanges(message));
      case "applied":
        return this.enqueue("applied", () => this.onApplied(message));
      default:
        return this.close(`unknown message ${String(message.t)}`);
    }
  }

  // --- handlers ---

  private async onSnapshot(message: any): Promise<void> {
    const nodes = parseNodes(message.nodes);
    const records = parseRecords(message.records);
    if (!nodes || !records) return this.close("malformed snapshot");
    const { place, config } = this.host;
    await this.rescan();
    const merged = applyRecords(place.roots, this.disk, records, config.eol);
    this.saveConflicts(merged.conflicts, "Studio's change lost to a newer file on disk");
    this.image = new Map(nodes.map((n) => [n.id, n]));
    this.frozen.clear();
    merged.results.forEach((result, i) => {
      const record = records[i];
      if (result.frozen) this.frozen.set(record.id, frozenWarning(record));
      if (!result.frozen && !result.retry) return;
      // A frozen record, or one waiting on a locked file, is not on disk: the image keeps what the daemon last
      // agreed for it, as the plugin does, so reconcile neither reverts Studio nor recreates the old file
      const base = record.base && !record.base.blocked ? this.nodeFromBase(record.id, record.base) : null;
      if (base) this.image.set(record.id, base);
      else this.image.delete(record.id);
    });
    this.reportWaiting(records, merged.results);
    const hashes: Record<string, string> = {};
    for (const node of nodes) if (node.hash) hashes[node.id] = node.hash;
    this.send({ t: "connected", hashes, results: merged.results });
    this.host.log.info(`[${place.key}] connected: ${nodes.length} instances; Studio changes: ${tally(merged.results)}`);
    this.ready = true;
    await this.reconcileAndSend();
  }

  private async onChanges(message: any): Promise<void> {
    const records = parseRecords(message.records);
    if (!records || typeof message.batch !== "number") return this.close("malformed changes");
    const { place, config } = this.host;
    await this.rescan();
    const merged = applyRecords(place.roots, this.disk, records, config.eol);
    this.saveConflicts(merged.conflicts, "Studio's change lost to a newer file on disk");
    merged.results.forEach((result, i) => {
      const record = records[i];
      if (result.frozen) {
        this.frozen.set(record.id, frozenWarning(record));
        return; // the image keeps the instance as last agreed
      }
      this.frozen.delete(record.id);
      if (result.retry) return;
      if (record.now) this.image.set(record.id, fromNow(record.id, record.now));
      else removeFromImage(this.image, record.id);
    });
    this.reportWaiting(records, merged.results);
    this.send({ t: "changesAck", batch: message.batch, results: merged.results });
    // A batch that only retried a locked file says nothing: reportWaiting said it once
    // Every flush is a batch: their lines are for --verbose
    if (merged.results.some((r) => !r.retry)) this.host.log.debug(`[${place.key}] Studio batch ${message.batch}: ${tally(merged.results)}`);
    await this.reconcileAndSend(merged.retried > 0);
  }

  private onApplied(message: any): void {
    const entry = this.pending.get(message.opId);
    if (!entry || !Array.isArray(message.results)) return this.close("applied for an unknown batch");
    this.pending.delete(message.opId);
    let failed = 0;
    const lost: Conflict[] = [];
    entry.ops.forEach((op, i) => {
      const result: OpResult | undefined = message.results[i];
      if (!result || result.ok !== true) failed++;
      if (result && typeof result.lost === "string" && entry.paths[i]) lost.push(conflictAt(entry.paths[i] as string[], result.lost));
      if (result && Array.isArray(result.lostBelow)) {
        for (const below of result.lostBelow) {
          if (Array.isArray(below?.path) && below.path.length > 0 && below.path.every((p: unknown) => typeof p === "string") && typeof below.source === "string") {
            lost.push(conflictAt(below.path, below.source));
          }
        }
      }
      if (result?.quarantined) this.notice("warn", `${(entry.paths[i] ?? []).join(".")} was quarantined in ServerStorage.TetherQuarantine: it holds instances Tether does not sync`);
    });
    this.saveConflicts(lost, "Studio's unsaved edit replaced by the file on disk");
    if (failed > 0) {
      this.host.log.warn(`[${this.host.place.key}] ${failed} op(s) failed in Studio; resyncing`);
      this.scheduleResync(300); // lets Studio's own pending changes (a removal) arrive first
    }
  }

  // --- the convergence step ---

  private async rescan(): Promise<void> {
    await waitForGit(this.host.config.checkout);
    this.disk = this.host.scanner.scanPlace(this.host.place);
  }

  /**
   * `rescan` false: the disk image applyRecords just updated is already true (each file step updates it only once
   * it succeeded), so a Studio batch costs one scan, not two. Any change made meanwhile comes as a watcher hint.
   */
  private async reconcileAndSend(rescan = true): Promise<void> {
    // Between a resync and its snapshot the image is about to be replaced: ops sent now would land after the
    // snapshot and be sent again
    if (this.closed || !this.ready) return;
    if (rescan) await this.rescan();
    const { place } = this.host;
    const result = reconcile(place.roots, this.disk, this.image, () => `d${this.id}.${++this.idCounter}`);
    const all = [...new Set([...result.warnings, ...this.frozen.values()])];
    const warnings = all.join("\n");
    if (warnings !== this.warnings) {
      this.warnings = warnings;
      this.send({ t: "status", warnings: all });
      for (const w of all) this.host.log.warn(`[${place.key}] ${w}`);
    }
    if (result.ops.length === 0) return;
    this.writeBackups(result.backups);
    const rootPaths = new Map(place.roots.map((r) => [r.key, r.path]));
    for (let i = 0; i < result.ops.length; i += MAX_OPS_PER_APPLY) {
      const ops = result.ops.slice(i, i + MAX_OPS_PER_APPLY);
      const paths = ops.map((op) => imagePath(this.image, op.id, rootPaths));
      applyOpsToImage(this.image, ops);
      const opId = this.nextOpId++;
      this.pending.set(opId, { ops, paths });
      this.send({ t: "apply", opId, ops });
    }
    this.host.log.debug(`[${place.key}] sent ${result.ops.length} op(s) to Studio`);
  }

  private scheduleResync(delayMs: number): void {
    if (this.resyncTimer) return;
    const now = Date.now();
    this.resyncTimes = this.resyncTimes.filter((t) => now - t < 60000);
    // An op on an instance the user just removed fails as a matter of course (its removal is on the way), so
    // resyncs are cheap and frequent; only a run of them backs off
    if (this.resyncTimes.length >= 20) {
      delayMs = Math.max(delayMs, 10000);
      this.notice("error", "Studio keeps failing to apply changes; retrying every 10 s. See the daemon log.");
    }
    this.resyncTimes.push(now);
    this.resyncTimer = setTimeout(() => {
      this.resyncTimer = null;
      this.ready = false;
      this.send({ t: "resync" });
    }, delayMs);
  }

  /** Logs a file that cannot be written once, and once more when it is written; never on every retry. */
  private reportWaiting(records: StudioRecord[], results: RecordResult[]): void {
    results.forEach((result, i) => {
      const record = records[i];
      const key = (record.now ?? record.base)?.path.join(".") ?? record.id;
      if (result.retry) {
        if (this.waiting.has(key)) return;
        this.waiting.add(key);
        this.notice("warn", `${key} could not be written (${result.note ?? "file system error"}); Studio keeps its version and Tether retries it with backoff`);
      } else if (this.waiting.delete(key)) {
        this.notice("info", `${key} is written now`);
      }
    });
  }

  /** The image node for a frozen instance at its base: under the image node found at the base's parent path. */
  private nodeFromBase(id: string, base: RecordBase): SNode | null {
    const roots = this.host.place.roots;
    const name = base.path[base.path.length - 1];
    const source = base.source;
    const hash = base.hash ?? (source !== undefined ? hashSource(source) : undefined);
    const root = roots.find((r) => r.path.length === base.path.length && r.path.every((p, i) => p === base.path[i]));
    if (root) return { id, parentId: null, root: root.key, name, kind: base.kind, source, hash, foreign: false };
    const parentRoot = roots.find((r) => r.path.length < base.path.length && r.path.every((p, i) => p === base.path[i]));
    if (!parentRoot) return null;
    let parent = [...this.image.values()].find((n) => n.root === parentRoot.key && !n.blocked);
    for (const part of base.path.slice(parentRoot.path.length, -1)) {
      if (!parent) return null;
      const parentId: string = parent.id;
      parent = [...this.image.values()].find((n) => n.parentId === parentId && !n.blocked && n.name.toLowerCase() === part.toLowerCase());
    }
    if (!parent) return null;
    return { id, parentId: parent.id, name, kind: base.kind, source, hash, foreign: false };
  }

  // --- files under .tether/ ---

  private stamp(): string {
    return `${new Date().toISOString().replace(/[:.]/g, "-")}-${this.host.place.key}`;
  }

  private writeBackups(backups: Backup[]): void {
    if (backups.length === 0) return;
    const dir = path.join(this.host.dataDir, "backup", this.stamp());
    for (const b of backups) writeUnder(dir, b.file, b.source);
    this.host.log.info(`[${this.host.place.key}] backed up ${backups.length} Studio script(s) to ${dir}`);
  }

  private saveConflicts(conflicts: Conflict[], why: string): void {
    const fresh = conflicts.filter((c) => {
      const key = `${c.path.join("/")}:${hashSource(c.source)}`; // one key, whichever way the conflict arose
      if (this.savedConflicts.has(key)) return false;
      this.savedConflicts.add(key);
      return true;
    });
    if (fresh.length === 0) return;
    const dir = path.join(this.host.dataDir, "conflicts", this.stamp());
    for (const c of fresh) writeUnder(dir, c.file, c.source);
    for (const c of fresh) this.notice("warn", `Conflict on ${c.path.join(".")}: ${why}. Studio's version is saved in ${path.join(dir, c.file)}`);
  }

  private notice(level: "info" | "warn" | "error", text: string): void {
    this.host.log.write(level, `[${this.host.place.key}] ${text}`);
    this.send({ t: "notice", level, text });
  }
}

function writeUnder(dir: string, relative: string, content: string): void {
  const target = path.join(dir, ...relative.split("/").map((p) => p.replace(/[<>:"\\|?*\u0000-\u001f]/g, "_")));
  if (!target.startsWith(dir + path.sep)) return;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, content);
}

/** Waits out a git operation in progress (at most 10 s), so a checkout lands as one batch. */
export async function waitForGit(checkout: string): Promise<void> {
  let gitDir = path.join(checkout, ".git");
  try {
    if (fs.statSync(gitDir).isFile()) {
      const pointer = /gitdir:\s*(.+)/.exec(fs.readFileSync(gitDir, "utf8"));
      if (pointer) gitDir = path.resolve(checkout, pointer[1].trim());
    }
  } catch {
    return;
  }
  const lock = path.join(gitDir, "index.lock");
  const deadline = Date.now() + 10000;
  while (fs.existsSync(lock) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
}

/** "3 written, 1 already on disk, 1 conflict, 1 waiting on a locked file" */
function tally(results: RecordResult[]): string {
  const parts: [number, string][] = [
    [results.filter((r) => r.written).length, "written"],
    [results.filter((r) => r.ok && !r.written && !r.frozen).length, "already on disk"],
    [results.filter((r) => r.frozen).length, "frozen by a blocked name"],
    [results.filter((r) => r.conflict).length, "lost to disk (conflict)"],
    [results.filter((r) => r.retry).length, "waiting on a locked file"],
  ];
  const said = parts.filter(([n]) => n > 0).map(([n, what]) => `${n} ${what}`);
  return said.length ? said.join(", ") : "none";
}

function conflictAt(p: string[], source: string): Conflict {
  return { path: p, file: `${p.join("/")}.luau`, source };
}

function frozenWarning(record: StudioRecord): string {
  const now = record.now;
  if (!now) return `${record.id}: not synced while its name is blocked`;
  return now.blocked === "duplicate"
    ? `${now.path.join(".")}: two instances share this name in Studio; rename one to sync it`
    : `${now.path.join(".")}: this name cannot be a file (${nameProblem(now.name, now.kind) ?? "blocked"}); rename it to sync it`;
}

function fromNow(id: string, now: RecordNow): SNode {
  return {
    id,
    parentId: now.parentId,
    root: now.root,
    name: now.name,
    kind: now.kind,
    source: now.source,
    hash: now.source !== undefined ? hashSource(now.source) : undefined,
    foreign: now.foreign,
    blocked: now.blocked,
  };
}

const str = (v: unknown): v is string => typeof v === "string";
const names = (v: unknown): v is string[] => Array.isArray(v) && v.every(str) && v.length > 0;
const blockedOk = (v: unknown) => v === undefined || v === null || v === "duplicate" || v === "name";

function parseNodes(value: unknown): SNode[] | null {
  if (!Array.isArray(value)) return null;
  const out: SNode[] = [];
  for (const n of value) {
    if (!n || !str(n.id) || !(n.parentId === null || n.parentId === undefined || str(n.parentId)) || !str(n.name) || !isKind(n.kind)) return null;
    if (n.source !== undefined && n.source !== null && !str(n.source)) return null;
    if (!blockedOk(n.blocked) || (n.root !== undefined && n.root !== null && !str(n.root))) return null;
    const source = str(n.source) ? normalizeSource(n.source) : undefined; // Studio can hold CRLF too
    out.push({
      id: n.id,
      parentId: n.parentId ?? null,
      root: n.root ?? undefined,
      name: n.name,
      kind: n.kind,
      source,
      hash: source !== undefined ? hashSource(source) : undefined,
      foreign: n.foreign === true,
      blocked: n.blocked ?? undefined,
    });
  }
  return out;
}

function parseRecords(value: unknown): StudioRecord[] | null {
  if (!Array.isArray(value)) return null;
  const out: StudioRecord[] = [];
  for (const r of value) {
    if (!r || !str(r.id)) return null;
    const base = r.base ?? null;
    const now = r.now ?? null;
    if (base && (!names(base.path) || !isKind(base.kind) || (base.hash != null && !str(base.hash)) || (base.source != null && !str(base.source)))) return null;
    if (now) {
      if (!names(now.path) || !str(now.name) || !isKind(now.kind) || !blockedOk(now.blocked)) return null;
      if (!(now.parentId === null || now.parentId === undefined || str(now.parentId))) return null;
      if (now.source != null && !str(now.source)) return null;
      if (now.path[now.path.length - 1] !== now.name) return null;
    }
    out.push({
      id: r.id,
      base: base ? { path: base.path, kind: base.kind, hash: base.hash ?? undefined, source: base.source != null ? normalizeSource(base.source) : undefined, ...(base.blocked ? { blocked: base.blocked } : {}) } : null,
      now: now
        ? {
            path: now.path,
            parentId: now.parentId ?? null,
            root: now.root ?? undefined,
            name: now.name,
            kind: now.kind,
            source: now.source != null ? normalizeSource(now.source) : undefined,
            foreign: now.foreign === true,
            blocked: now.blocked ?? undefined,
          }
        : null,
    });
  }
  return out;
}
