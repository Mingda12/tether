// A Studio for the tests: an instance tree, plus the plugin's logic ported line for line from
// plugin/src/Tether (Tracker, State, Applier, Session) and spoken over a real WebSocket.
import http from "node:http";
import { WebSocket } from "ws";
import { isScript, nameProblem, type Kind } from "../src/codec.ts";
import { frame, Reassembler, type Op } from "../src/protocol.ts";

type ClassName = "Folder" | "Script" | "LocalScript" | "ModuleScript" | "Part" | "PackageLink" | "Service";

export class Inst {
  className: ClassName;
  name: string;
  source = "";
  runContext: "Legacy" | "Server" | "Client" | "Plugin" = "Legacy";
  parent: Inst | null = null;
  children: Inst[] = [];
  attributes: Record<string, unknown> = {};
  enabled = true;
  constructor(className: ClassName, name: string) {
    this.className = className;
    this.name = name;
  }
  setParent(parent: Inst | null): void {
    if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
    this.parent = parent;
    if (parent) parent.children.push(this);
  }
  child(name: string): Inst | undefined {
    return this.children.find((c) => c.name === name);
  }
  isDescendantOf(other: Inst): boolean {
    for (let p = this.parent; p; p = p.parent) if (p === other) return true;
    return false;
  }
}

export function kindOf(inst: Inst): Kind | null {
  if (inst.children.some((c) => c.className === "PackageLink")) return null;
  switch (inst.className) {
    case "Folder":
      return "Folder";
    case "ModuleScript":
      return "Module";
    case "LocalScript":
      return "Local";
    case "Script":
      return inst.runContext;
    default:
      return null;
  }
}

/** A deep copy of an instance tree (what ChangeHistory can restore). */
export function cloneTree(inst: Inst): Inst {
  const copy = new Inst(inst.className, inst.name);
  copy.source = inst.source;
  copy.runContext = inst.runContext;
  copy.attributes = { ...inst.attributes };
  copy.enabled = inst.enabled;
  for (const child of inst.children) cloneTree(child).setParent(copy);
  return copy;
}

function nodeOf(n: Now) {
  return { id: n.id, parentId: n.parentId, root: n.root, name: n.name, kind: n.kind, source: n.source, foreign: n.foreign, blocked: n.blocked };
}

export function newInst(kind: Kind, name: string, source?: string): Inst {
  const inst =
    kind === "Folder" ? new Inst("Folder", name) : kind === "Module" ? new Inst("ModuleScript", name) : kind === "Local" ? new Inst("LocalScript", name) : new Inst("Script", name);
  if (inst.className === "Script") inst.runContext = kind as Inst["runContext"];
  if (source !== undefined) inst.source = source;
  return inst;
}

interface Now {
  id: string;
  path: string[];
  parentId: string | null;
  root?: string;
  name: string;
  kind: Kind;
  source?: string;
  foreign: boolean;
  blocked?: "duplicate" | "name";
}
type St = Omit<Now, "id" | "path"> & { hash?: string };
interface Entry {
  inst: Inst;
  agreed: St | null;
  epoch: number;
  frozen?: St | null;
  /** State.markRetry: held back until `at` (ms) unless it changes; the delay doubles to 30 s. */
  retry?: { at: number; delay: number; now: Now | null } | null;
}
interface RootSpec {
  key: string;
  path: string[];
  container: string[];
}

const FIELDS = ["parentId", "root", "name", "kind", "source", "foreign", "blocked"] as const;
const same = (a: St | Now | null | undefined, b: St | Now | null | undefined) =>
  !a || !b ? !a === !b : FIELDS.every((f) => ((a as any)[f] ?? null) === ((b as any)[f] ?? null));
const copy = (now: Now | St, hash?: string): St => ({
  parentId: now.parentId ?? null,
  root: now.root,
  name: now.name,
  kind: now.kind,
  source: now.source,
  hash,
  foreign: now.foreign === true,
  blocked: now.blocked,
});

export interface FakeOptions {
  /** Delay before each `applied` reply, ms (out-of-order and delayed acks). */
  ackDelayMs?: number;
  /** Close the socket after applying this many ops (disconnect mid-apply). */
  dropAfterOps?: number;
  /** Session.luau's FLUSH_DELAY (0.3 s, debounced); tests shorten it. */
  flushDelayMs?: number;
  /** Session.luau's RETRY_DELAY (2 s) before resending a record the daemon could not write. */
  retryDelayMs?: number;
  /** init.server.luau's loop: reconnect this long after the socket closes (it waits 1 s). Off unless set. */
  reconnectMs?: number;
  /** Assemble tests: called after the last apply, before the report (a Studio edit made meanwhile). */
  assembleTamper?: (studio: FakeStudio) => void;
  /** Assemble tests: a misbehaving plugin that sends a change during an assemble anyway. */
  assembleSendsChanges?: boolean;
  /** Assemble tests: a plugin from before protocol 2 that does not say it is assembling. */
  assembleOldPlugin?: boolean;
  /** Assemble tests: TryBeginRecording returned nil. */
  assembleNoUndo?: boolean;
  /** Assemble tests: the plugin never confirms its commit. */
  assembleSilentDone?: boolean;
  /** Assemble tests: this many restore steps fail during the rollback. */
  assembleRestoreFails?: number;
}

export class FakeStudio {
  game = new Inst("Service", "game");
  entries = new Map<string, Entry>();
  byInst = new Map<Inst, string>();
  roots: RootSpec[] = [];
  rootPaths = new Map<string, string[]>();
  nextId = 0;
  log: string[] = [];
  sent: Record<string, number> = {};
  received: Record<string, number> = {};
  options: FakeOptions;
  quarantine: Inst;

  // connection state
  private ws: WebSocket | null = null;
  private session: string | null = null;
  private seqOut = 0;
  private seqIn = 0;
  private fid = 0;
  private reassembler = new Reassembler();
  private queue: any[] = [];
  private working = false;
  private ready = false;
  private inflight: { batch: number; records: any[]; epochs: Map<string, number> } | null = null;
  private batch = 0;
  private flushScheduled: boolean | "pending" = false;
  private flushTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private reconnecting = false;
  private target: { port: number; place: string; placeId: number } | null = null;
  private snapshot: { current: Map<string, Now>; records: any[] } | null = null;
  private opsApplied = 0;
  closed = true;
  connectedOnce = false;
  /** Session.luau's assemble mode: the live tracker set aside while a throwaway one works. */
  assembling: { saved: { entries: Map<string, Entry>; byInst: Map<Inst, string>; roots: RootSpec[] } } | null = null;
  /** ChangeHistory for the last assemble: "open", then "committed" or "cancelled" (undone). */
  recording: "open" | "committed" | "cancelled" | null = null;
  /** The last assemble's done message. */
  assembleDone: any = null;
  /** The place as it was when the assemble began: what Cancel restores. */
  private assembleSnapshot: Inst | null = null;

  constructor(options: FakeOptions = {}) {
    this.options = options;
    for (const name of ["ServerScriptService", "ReplicatedStorage", "StarterPlayer", "ServerStorage"]) new Inst("Service", name).setParent(this.game);
    new Inst("Service", "StarterPlayerScripts").setParent(this.game.child("StarterPlayer")!);
    this.quarantine = this.game.child("ServerStorage")!;
  }

  // --- the user's side: edits as a dev makes them ---

  find(path: string): Inst {
    let node: Inst | undefined = this.game;
    for (const part of path.split(".")) node = node?.child(part);
    if (!node) throw new Error(`no instance ${path}`);
    return node;
  }
  tryFind(path: string): Inst | undefined {
    try {
      return this.find(path);
    } catch {
      return undefined;
    }
  }
  add(parentPath: string, kind: Kind, name: string, source?: string): Inst {
    const inst = newInst(kind, name, source ?? (isScript(kind) ? `-- ${name}\n` : undefined));
    inst.setParent(this.find(parentPath));
    this.changed();
    return inst;
  }
  edit(path: string, source: string): void {
    this.find(path).source = source;
    this.changed();
  }
  rename(path: string, name: string): void {
    this.find(path).name = name;
    this.changed();
  }
  move(path: string, newParent: string): void {
    this.find(path).setParent(this.find(newParent));
    this.changed();
  }
  remove(path: string): void {
    this.find(path).setParent(null);
    this.changed();
  }
  /** Any instance change: what the plugin's signals do. */
  changed(): void {
    this.scheduleFlush();
  }

  // --- Tracker ---

  setRoots(roots: RootSpec[]): void {
    this.roots = roots;
    this.rootPaths = new Map(roots.map((r) => [r.key, r.path]));
  }
  resolve(path: string[]): Inst | undefined {
    let node: Inst | undefined = this.game;
    for (const part of path) node = node?.child(part);
    return node;
  }
  private bind(id: string, inst: Inst, agreed: St | null): void {
    const old = this.entries.get(id);
    this.entries.set(id, { inst, agreed, epoch: old ? old.epoch + 1 : 1 });
    this.byInst.set(inst, id);
  }
  forget(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    if (this.byInst.get(entry.inst) === id) this.byInst.delete(entry.inst);
    this.entries.delete(id);
  }

  walk(): { current: Map<string, Now>; order: Now[] } {
    const current = new Map<string, Now>();
    const order: Now[] = [];
    const visit = (inst: Inst, kind: Kind, parentId: string | null, root: string | undefined, path: string[], blocked?: Now["blocked"]) => {
      let id = this.byInst.get(inst);
      if (!id) {
        id = `s${++this.nextId}`;
        this.bind(id, inst, null);
      }
      const now: Now = { id, path, parentId, root, name: inst.name, kind, source: isScript(kind) ? inst.source : undefined, foreign: false, blocked };
      current.set(id, now);
      order.push(now);
      const synced: { inst: Inst; kind: Kind }[] = [];
      const groups = new Map<string, number>();
      for (const child of inst.children) {
        const k = kindOf(child);
        if (k) {
          const key = child.name.toLowerCase();
          groups.set(key, (groups.get(key) ?? 0) + 1);
          synced.push({ inst: child, kind: k });
        } else now.foreign = true;
      }
      for (const child of synced) {
        let childBlocked = blocked;
        if (!childBlocked) {
          if ((groups.get(child.inst.name.toLowerCase()) ?? 0) > 1) childBlocked = "duplicate";
          else if (nameProblem(child.inst.name, child.kind)) childBlocked = "name";
        }
        if (childBlocked) now.foreign = true;
        visit(child.inst, child.kind, id, undefined, [...path, child.inst.name], childBlocked);
      }
    };
    for (const root of this.roots) {
      const container = this.resolve(root.container);
      if (!container) continue;
      const name = root.path[root.path.length - 1];
      const candidates = container.children.filter((c) => kindOf(c) && c.name.toLowerCase() === name.toLowerCase());
      for (const c of candidates) {
        const blocked = candidates.length > 1 ? "duplicate" : c.name !== name ? "name" : undefined;
        visit(c, kindOf(c)!, null, root.key, [...root.container, c.name], blocked);
      }
    }
    return { current, order };
  }

  baseline(): void {
    const { current } = this.walk();
    for (const [id, now] of current) this.entries.get(id)!.agreed = copy(now);
  }

  agreedPath(id: string): string[] | null {
    const names: string[] = [];
    let entry = this.entries.get(id);
    for (let i = 0; i < 1000; i++) {
      if (!entry?.agreed) return null;
      const a = entry.agreed;
      if (a.root) {
        const rootPath = this.rootPaths.get(a.root);
        return rootPath ? [...rootPath, ...names.reverse()] : null;
      }
      names.push(a.name);
      entry = a.parentId ? this.entries.get(a.parentId) : undefined;
    }
    return null;
  }

  diff(clock?: number): { records: any[]; epochs: Map<string, number>; current: Map<string, Now>; order: Now[] } {
    const { current, order } = this.walk();
    const records: any[] = [];
    const epochs = new Map<string, number>();
    for (const [id, entry] of [...this.entries]) {
      const now = current.get(id);
      if (entry.frozen ? same(now, entry.frozen) : same(now, entry.agreed)) continue;
      if (clock !== undefined && entry.retry && clock < entry.retry.at && same(now, entry.retry.now)) continue;
      if (!now && !entry.agreed) {
        this.forget(id);
        continue;
      }
      const a = entry.agreed;
      const path = a ? this.agreedPath(id) : null;
      const base = a && path ? { path, kind: a.kind, hash: a.hash, source: a.hash === undefined ? a.source : undefined, blocked: a.blocked } : null;
      records.push({ id, base, now: now ? { ...now, id: undefined } : null });
      epochs.set(id, entry.epoch);
    }
    return { records, epochs, current, order };
  }

  // --- connection ---

  /** game.PlaceId, for discovery. */
  placeId = 0;
  private discoverPort: number | null = null;

  /** Discovery.find on one port: connect only when the daemon claims this place and is not busy. */
  async discover(port: number): Promise<boolean> {
    this.discoverPort = port;
    const hello: any = await new Promise((resolve) => {
      http
        .get({ host: "127.0.0.1", port, path: `/tether/hello?placeId=${this.placeId}` }, (res) => {
          let text = "";
          res.on("data", (c) => (text += c));
          res.on("end", () => resolve(res.statusCode === 200 ? JSON.parse(text) : null));
        })
        .on("error", () => resolve(null));
    });
    if (!hello || hello.app !== "tether" || hello.claims !== true || hello.busy) return false;
    await this.connect(port, hello.place, this.placeId);
    return true;
  }

  /** init.server.luau: a changed PlaceId stops the session, drops the tracker and discovers again. */
  async setPlaceId(placeId: number): Promise<boolean> {
    this.placeId = placeId;
    if (!this.closed) {
      this.stopped = true;
      this.drop();
    }
    this.entries.clear();
    this.byInst.clear();
    this.setRoots([]);
    return this.discoverPort === null ? false : this.discover(this.discoverPort);
  }

  connect(port: number, place: string, placeId: number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.target = { port, place, placeId };
      this.stopped = false;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/tether/ws?place=${place}&placeId=${placeId}`);
      this.ws = ws;
      this.session = null;
      this.seqIn = this.seqOut = 0;
      this.reassembler = new Reassembler();
      this.queue = [];
      this.inflight = null;
      this.ready = false;
      this.opsApplied = 0;
      ws.on("open", () => {
        this.closed = false;
        resolve();
      });
      ws.on("error", (e) => reject(e));
      ws.on("message", (data) => {
        if (this.ws === ws) this.receive(data.toString());
      });
      ws.on("close", () => {
        if (this.ws !== ws) return;
        this.endAssemble(false);
        this.closed = true;
        this.ready = false;
        this.queue = [];
        this.reconnectLater();
      });
    });
  }

  /** The test ends the session; no reconnect follows. */
  disconnect(): void {
    this.stopped = true;
    this.drop();
  }

  private drop(): void {
    this.ws?.close();
    this.closed = true;
    this.ready = false;
    this.queue = [];
  }

  /** Transport:close on a protocol error: the session closes, and the plugin's loop connects again. */
  private protocolError(reason: string): void {
    this.log.push(`closed: ${reason}`);
    this.drop();
    this.reconnectLater();
  }

  private reconnectLater(): void {
    if (this.stopped || this.reconnecting || this.options.reconnectMs === undefined || !this.target) return;
    this.reconnecting = true;
    const { port, place, placeId } = this.target;
    setTimeout(() => {
      this.reconnecting = false;
      if (!this.stopped && this.closed) this.connect(port, place, placeId).catch(() => this.reconnectLater());
    }, this.options.reconnectMs);
  }

  get isReady(): boolean {
    return this.ready && !this.closed;
  }
  get idle(): boolean {
    return !this.working && this.queue.length === 0 && !this.inflight && !this.flushScheduled && !this.snapshot;
  }

  private send(message: any): void {
    if (this.closed || !this.ws) return;
    this.sent[message.t] = (this.sent[message.t] ?? 0) + 1;
    const full = { ...message, session: this.session, seq: ++this.seqOut };
    for (const text of frame(full, undefined, ++this.fid)) this.ws.send(text);
  }

  private receive(text: string): void {
    let message: any;
    try {
      message = this.reassembler.push(text);
    } catch {
      return this.protocolError("malformed frame");
    }
    if (!message) return;
    if (message.t === "welcome" && this.session === null) this.session = message.session;
    if (message.session !== this.session || message.seq !== this.seqIn + 1) return this.protocolError("out of order");
    this.seqIn++;
    this.received[message.t] = (this.received[message.t] ?? 0) + 1;
    if (message.t === "ping") return this.send({ t: "pong" });
    this.queue.push(message);
    if (!this.working) void this.work();
  }

  private async work(): Promise<void> {
    this.working = true;
    while (this.queue.length > 0 && !this.closed) {
      const message = this.queue.shift();
      await this.handle(message);
    }
    this.working = false;
    if (this.flushScheduled === "pending") {
      this.flushScheduled = false;
      this.scheduleFlush();
    }
  }

  private async handle(message: any): Promise<void> {
    switch (message.t) {
      case "welcome": {
        if (message.mode === "assemble") return this.startAssemble(message);
        const roots = message.roots as RootSpec[];
        const sameRoots = roots.length === this.roots.length && roots.every((r, i) => r.key === this.roots[i].key);
        if (!sameRoots) {
          this.setRoots(roots);
          this.baseline();
        }
        return this.sendSnapshot("connect");
      }
      case "connected": {
        const snap = this.snapshot;
        this.snapshot = null;
        if (!snap) return;
        const { forget, wake } = this.afterConnect(snap.current, snap.records, message.results ?? [], message.hashes);
        for (const id of forget) this.forget(id);
        this.wakeAt(wake);
        this.ready = true;
        this.connectedOnce = true;
        this.scheduleFlush();
        return;
      }
      case "apply":
        return this.onApply(message);
      case "changesAck":
        return this.onChangesAck(message);
      case "resync":
        this.ready = false;
        return this.sendSnapshot("snapshot");
      case "report":
        if (!this.assembling) return;
        this.options.assembleTamper?.(this);
        return this.send({ t: "report", nodes: this.walk().order.map(nodeOf), hidden: this.hiddenScripts() });
      case "stamp": {
        if (!this.assembling) return;
        const holder = this.resolve(message.path);
        if (!holder) return this.send({ t: "stamped", ok: false, err: "not found" });
        holder.attributes[message.attribute] = message.value;
        return this.send({ t: "stamped", ok: true });
      }
      case "done": {
        if (!this.assembling) return;
        this.assembleDone = message;
        const recorded = this.assembleSnapshot !== null;
        this.endAssemble(message.ok === true);
        if (recorded && !this.options.assembleSilentDone) this.send(message.ok === true ? { t: "committed" } : { t: "cancelled", failed: this.options.assembleRestoreFails });
        this.stopped = true;
        this.drop();
        return;
      }
      case "status":
      case "notice":
        this.log.push(`${message.t}: ${message.text ?? (message.warnings ?? []).join("; ")}`);
        return;
    }
  }

  private sendSnapshot(t: string): void {
    const { records, current, order } = this.diff();
    const nodes = order.map(nodeOf);
    this.snapshot = { current, records };
    this.inflight = null;
    this.send({ t, nodes, records });
  }

  /** Session:startAssemble: a throwaway tracker, no baseline, no records, the stamp read, one recording. */
  private startAssemble(message: any): void {
    this.assembling = { saved: { entries: this.entries, byInst: this.byInst, roots: this.roots } };
    this.entries = new Map();
    this.byInst = new Map();
    this.setRoots(message.roots);
    this.recording = "open";
    this.log.push(`status: Assembling ${String(message.commit).slice(0, 12)} from ${message.checkout}…`);
    let stamp: string | null = null;
    if (message.stamp) {
      const value = this.resolve(message.stamp.instance)?.attributes[message.stamp.attribute];
      if (typeof value === "string") stamp = value;
    }
    const holder = message.stamp ? this.resolve(message.stamp.instance) : undefined;
    const undo = !this.options.assembleNoUndo;
    if (undo) this.assembleSnapshot = cloneTree(this.game);
    this.send({
      t: "connect",
      mode: this.options.assembleOldPlugin ? undefined : "assemble",
      undo: this.options.assembleOldPlugin ? undefined : undo,
      nodes: this.walk().order.map(nodeOf),
      records: [],
      stamp,
      stampHolder: holder !== undefined,
    });
    if (this.options.assembleSendsChanges) this.send({ t: "changes", batch: 1, records: [{ id: "s999", base: null, now: { path: ["ServerScriptService", "Modules", "Sneaky"], parentId: null, name: "Sneaky", kind: "Module", source: "x", foreign: false } }] });
  }

  /** The recording commits on a verified assemble and is cancelled otherwise; the live tracker comes back. */
  private endAssemble(ok: boolean): void {
    if (!this.assembling) return;
    this.recording = this.assembleSnapshot === null ? null : ok ? "committed" : "cancelled";
    if (!ok && this.assembleSnapshot) {
      // FinishRecording(Cancel): the place goes back to how it was when the assemble began
      this.game.children = [];
      for (const child of [...this.assembleSnapshot.children]) child.setParent(this.game);
      this.quarantine = this.game.child("ServerStorage")!;
    }
    this.assembleSnapshot = null;
    this.entries = this.assembling.saved.entries;
    this.byInst = this.assembling.saved.byInst;
    this.setRoots(this.assembling.saved.roots);
    this.assembling = null;
  }

  private async onApply(message: { opId: number; ops: Op[] }): Promise<void> {
    const results: any[] = [];
    for (const op of message.ops) {
      if (this.closed) return;
      if (this.options.dropAfterOps !== undefined && this.opsApplied >= this.options.dropAfterOps) {
        this.options.dropAfterOps = undefined;
        this.drop();
        return;
      }
      results.push(this.apply(op));
      this.opsApplied++;
      if (op.op === "setSource") await new Promise((r) => setImmediate(r)); // UpdateSourceAsync yields
    }
    if (this.options.ackDelayMs) await new Promise((r) => setTimeout(r, Math.random() * this.options.ackDelayMs!));
    this.send({ t: "applied", opId: message.opId, results });
  }

  private lostEdit(entry: Entry, target: string | undefined): string | undefined {
    const kind = kindOf(entry.inst);
    if (!kind || !isScript(kind)) return undefined;
    const current = entry.inst.source;
    if (entry.agreed && current !== entry.agreed.source && current !== target) return current;
    return undefined;
  }

  private hasForeign(inst: Inst): boolean {
    const groups = new Map<string, number>();
    for (const child of inst.children) {
      const k = kindOf(child);
      if (!k || nameProblem(child.name, k)) return true;
      groups.set(child.name.toLowerCase(), (groups.get(child.name.toLowerCase()) ?? 0) + 1);
    }
    return inst.children.some((c) => (groups.get(c.name.toLowerCase()) ?? 0) > 1 || this.hasForeign(c));
  }

  apply(op: Op): { ok: boolean; err?: string; lost?: string; lostBelow?: { path: string[]; source: string }[]; quarantined?: boolean } {
    if (op.op === "create") {
      const parent = op.container ? this.resolve(op.container) : this.entries.get(op.parentId!)?.inst;
      if (!parent || !(parent === this.game || parent.isDescendantOf(this.game))) return { ok: false, err: "parent not found" };
      const inst = newInst(op.kind, op.name, op.source);
      inst.setParent(parent);
      this.bind(op.id, inst, { parentId: op.parentId ?? null, root: op.root, name: op.name, kind: op.kind, source: op.source, hash: op.hash, foreign: false });
      return { ok: true };
    }
    const entry = this.entries.get(op.id);
    const inst = entry?.inst;
    if (!entry || !inst || !inst.isDescendantOf(this.game)) return { ok: false, err: "instance not found" };
    entry.epoch++;
    const agreed = (entry.agreed ??= { parentId: null, name: inst.name, kind: kindOf(inst) ?? "Folder", foreign: false });
    switch (op.op) {
      case "move": {
        const parent = this.entries.get(op.parentId)?.inst;
        if (!parent || !parent.isDescendantOf(this.game)) return { ok: false, err: "new parent not found" };
        inst.setParent(parent);
        inst.name = op.name;
        agreed.parentId = op.parentId;
        agreed.name = op.name;
        return { ok: true };
      }
      case "setSource": {
        const lost = this.lostEdit(entry, op.source);
        inst.source = op.source;
        agreed.source = op.source;
        agreed.hash = op.hash;
        return { ok: true, lost };
      }
      case "setKind": {
        const lost = this.lostEdit(entry, op.source);
        const from = kindOf(inst);
        const rc = (k: Kind | null) => k === "Server" || k === "Client" || k === "Legacy" || k === "Plugin";
        let target = inst;
        if (rc(from) && rc(op.kind)) inst.runContext = op.kind as Inst["runContext"];
        else {
          target = newInst(op.kind, inst.name);
          target.attributes = { ...inst.attributes };
          target.enabled = inst.enabled;
          this.byInst.delete(inst);
          for (const child of [...inst.children]) child.setParent(target);
          target.setParent(inst.parent);
          inst.setParent(null);
          this.bind(op.id, target, agreed);
          this.entries.get(op.id)!.epoch = entry.epoch;
        }
        if (op.source !== undefined) target.source = op.source;
        agreed.kind = op.kind;
        agreed.source = op.source;
        agreed.hash = op.hash;
        return { ok: true, lost };
      }
      case "delete":
      case "quarantine": {
        const lost = this.lostEdit(entry, undefined);
        const before = this.agreedPath(op.id);
        const keep = op.op === "quarantine" || this.hasForeign(inst);
        const lostBelow: { path: string[]; source: string }[] = [];
        for (const [id, e] of this.entries) {
          if (!e.inst.isDescendantOf(inst)) continue;
          const source = this.lostEdit(e, undefined);
          const p = this.agreedPath(id);
          if (source !== undefined && p) lostBelow.push({ path: p, source });
        }
        for (const [id, e] of [...this.entries]) if (e.inst === inst || e.inst.isDescendantOf(inst)) this.forget(id);
        if (keep) {
          let folder = this.quarantine.child("TetherQuarantine");
          if (!folder) {
            folder = new Inst("Folder", "TetherQuarantine");
            folder.setParent(this.quarantine);
          }
          inst.attributes.TetherPath = (before ?? []).join(".");
          inst.setParent(folder);
        } else inst.setParent(null);
        return { ok: true, lost, lostBelow: lostBelow.length ? lostBelow : undefined, quarantined: keep || undefined };
      }
    }
  }

  private onChangesAck(message: any): void {
    const inflight = this.inflight;
    if (!inflight) return; // folded into a snapshot after a resync
    if (inflight.batch !== message.batch) return this.protocolError("unexpected changesAck");
    this.inflight = null;
    const byId = new Map(inflight.records.map((r) => [r.id, r]));
    let wake: number | undefined;
    for (const result of message.results) {
      const record = byId.get(result.id);
      const entry = this.entries.get(result.id);
      if (record && entry && result.retry) {
        const at = this.markRetry(entry, record.now);
        wake = wake === undefined ? at : Math.min(wake, at);
        continue;
      }
      if (!record || !entry || entry.epoch !== inflight.epochs.get(result.id)) continue;
      entry.retry = null;
      if (result.frozen) entry.frozen = copy(record.now);
      else if (!record.now) this.forget(result.id);
      else {
        entry.frozen = null;
        entry.agreed = copy(record.now, result.hash);
      }
    }
    this.wakeAt(wake);
    this.scheduleFlush();
  }

  /** State.afterConnect, line for line. */
  private afterConnect(current: Map<string, Now>, records: any[], results: any[], hashes: Record<string, string> | undefined) {
    const retried = new Set(results.filter((r) => r.retry).map((r) => r.id));
    const frozen = new Set(results.filter((r) => !r.retry && r.frozen).map((r) => r.id));
    let wake: number | undefined;
    for (const record of records) {
      const entry = this.entries.get(record.id);
      if (entry && frozen.has(record.id) && record.now) entry.frozen = copy(record.now);
      else if (entry && retried.has(record.id)) {
        const at = this.markRetry(entry, record.now);
        wake = wake === undefined ? at : Math.min(wake, at);
      }
    }
    for (const [id, now] of current) {
      const entry = this.entries.get(id);
      if (entry && !retried.has(id) && !frozen.has(id)) entry.agreed = copy(now, hashes?.[id]);
    }
    const forget = records.filter((r) => !r.now && !retried.has(r.id) && !frozen.has(r.id)).map((r) => r.id);
    return { forget, wake };
  }

  private markRetry(entry: Entry, now: Now | null): number {
    const delay = entry.retry ? Math.min(entry.retry.delay * 2, 30000) : (this.options.retryDelayMs ?? 2000);
    entry.retry = { at: Date.now() + delay, delay, now };
    return entry.retry.at;
  }

  private wakeAt(at: number | undefined): void {
    if (at !== undefined) setTimeout(() => this.scheduleFlush(), Math.max(0, at - Date.now()));
  }

  /** Session:scheduleFlush: debounced, FLUSH_DELAY (0.3 s) after the last change. */
  scheduleFlush(): void {
    if (this.closed || this.assembling) return;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushScheduled = true;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushScheduled = false;
      this.flush();
    }, this.options.flushDelayMs ?? 300);
  }

  flush(): void {
    if (this.closed || !this.ready || this.inflight) return;
    if (this.working) {
      this.flushScheduled = "pending"; // the worker flushes when it goes idle
      return;
    }
    const { records, epochs } = this.diff(Date.now());
    if (records.length === 0) return;
    this.inflight = { batch: ++this.batch, records, epochs };
    this.send({ t: "changes", batch: this.batch, records });
  }

  /** Tracker:hiddenScripts: scripts inside the roots under an instance that does not sync. */
  hiddenScripts(): string[] {
    const hidden: string[] = [];
    const fullName = (i: Inst) => {
      const names: string[] = [];
      for (let n: Inst | null = i; n && n !== this.game; n = n.parent) names.unshift(n.name);
      return names.join(".");
    };
    for (const root of this.roots) {
      const instance = this.resolve(root.path);
      if (!instance) continue;
      const visit = (node: Inst) => {
        for (const child of node.children) {
          if (["Script", "LocalScript", "ModuleScript"].includes(child.className)) {
            for (let n: Inst | null = child; n && n !== instance; n = n.parent) {
              if (!kindOf(n)) {
                hidden.push(fullName(child));
                break;
              }
            }
          }
          visit(child);
        }
      };
      visit(instance);
    }
    return hidden;
  }

  /** Every synced instance under the roots as path → "Kind:source", for comparing with disk. */
  render(): Map<string, string> {
    const out = new Map<string, string>();
    const { order } = this.walk();
    for (const now of order) {
      if (now.blocked) continue;
      out.set(now.path.join("/").toLowerCase(), `${now.kind}:${now.source ?? ""}`);
    }
    return out;
  }
}
