// `tether assemble`: a one-shot, one-way write of a git ref's tree into a place that never syncs (DESIGN.md §14).
// A single-use ticket lets exactly that place connect once while the command waits; the session applies the
// same reconcile as a stale place (git wins everywhere), verifies every script, stamps the commit and closes.
import { execFileSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer, type WebSocket } from "ws";
import { hashSource, isKind, isScript, normalizeSource } from "./codec.ts";
import type { Config, PlaceSpec, RootSpec } from "./config.ts";
import { requestRefusal, VERSION } from "./daemon.ts";
import type { Logger } from "./log.ts";
import { applyOpsToImage, frame, imagePath, MAX_OPS_PER_APPLY, PROTOCOL, Reassembler, type Image, type Op, type SNode } from "./protocol.ts";
import { reconcile } from "./reconcile.ts";
import { Scanner, walk, type DiskImage } from "./scan.ts";

export interface AssembleSummary {
  commit: string;
  written: number;
  foldersCreated: number;
  moved: number;
  removed: number;
  backedUp: number;
  quarantined: number;
  verified: { ok: number; total: number };
  mismatches: string[];
  warnings: string[];
  stamp: string | null;
  previousStamp: string | null;
  backupDir: string | null;
  /** Studio confirmed it committed the assemble. */
  committed: boolean;
  /** Studio confirmed it took back what it applied. */
  undone: boolean;
  /** No op was sent to Studio: it already matched, or the run stopped first. */
  unchanged: boolean;
}

export interface AssembleOptions {
  config: Config;
  placeKey: string;
  ref: string;
  log: Logger;
  print: (line: string) => void;
  /** How long the ticket waits for Studio (default 10 min). */
  waitMs?: number;
  /** Refuse unless the place's stamp is exactly this ("none": unstamped). */
  expectStamp?: string;
  /** Refuse unless the place's stamp is empty, this commit, or an ancestor of it. */
  forwardOnly?: boolean;
  /** Report scripts under non-synced instances inside the roots as warnings instead of mismatches. */
  allowHidden?: boolean;
  /** How long to wait for Studio to confirm its commit or undo (default 10 s). */
  confirmMs?: number;
  /** Bind exactly this port (tests). */
  port?: number;
  onListening?: (port: number) => void;
}

function git(cwd: string, args: string[], input?: Buffer): Buffer {
  return execFileSync("git", ["-C", cwd, ...args], { input, maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"] });
}

/** The full id of the commit `ref` names; throws when it names no commit. */
export function resolveCommit(checkout: string, ref: string): string {
  if (ref.startsWith("-")) throw new Error(`"${ref}" is not a ref`);
  try {
    return git(checkout, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`]).toString().trim();
  } catch {
    throw new Error(`"${ref}" does not name a commit in ${checkout}`);
  }
}

export function isAncestor(checkout: string, ancestor: string, commit: string): boolean {
  try {
    git(checkout, ["merge-base", "--is-ancestor", ancestor, commit]);
    return true;
  } catch {
    return false;
  }
}

/**
 * Writes the place's tree as it is in `commit` into `dest`, without touching the working tree or the index, and
 * returns the place spec rebased onto it. Blobs come straight from the object store (no checkout filters).
 */
export function buildTree(checkout: string, commit: string, place: PlaceSpec, dest: string): PlaceSpec {
  // Relative paths from the checkout, never two absolute spellings compared (a Windows short path vs its long form)
  const top = git(checkout, ["rev-parse", "--show-toplevel"]).toString().trim();
  const prefix = git(checkout, ["rev-parse", "--show-prefix"]).toString().trim();
  const inCheckout = path.relative(checkout, place.tree).split(path.sep).join("/");
  if (inCheckout.startsWith("..")) throw new Error(`the tree ${place.tree} is outside the checkout`);
  const treeRel = (prefix + inCheckout).replace(/\/$/, "");
  const listing = git(top, ["ls-tree", "-r", "-z", "--full-tree", commit, "--", treeRel === "" ? "." : treeRel]).toString("utf8");
  const entries = listing
    .split("\0")
    .filter(Boolean)
    .map((line) => {
      const tab = line.indexOf("\t");
      const [mode, type, sha] = line.slice(0, tab).split(" ");
      return { mode, type, sha, file: line.slice(tab + 1) };
    })
    .filter((e) => e.type === "blob" && e.mode !== "120000"); // no symlinks, no submodules
  const blobs = readBlobs(top, entries.map((e) => e.sha));
  const treeDest = path.join(dest, ...treeRel.split("/"));
  fs.mkdirSync(treeDest, { recursive: true });
  for (const entry of entries) {
    const rel = treeRel === "" ? entry.file : entry.file.slice(treeRel.length).replace(/^\//, "");
    const target = path.join(treeDest, ...rel.split("/"));
    if (!target.startsWith(treeDest + path.sep)) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, blobs.get(entry.sha)!);
  }
  const roots: RootSpec[] = place.roots.map((r) => ({ ...r, dir: path.join(treeDest, path.relative(place.tree, r.dir)) }));
  return { ...place, tree: treeDest, roots };
}

function readBlobs(top: string, shas: string[]): Map<string, Buffer> {
  const unique = [...new Set(shas)];
  const out = new Map<string, Buffer>();
  if (unique.length === 0) return out;
  const raw = git(top, ["cat-file", "--batch"], Buffer.from(unique.join("\n") + "\n"));
  let at = 0;
  for (const sha of unique) {
    const eol = raw.indexOf(0x0a, at);
    const header = raw.subarray(at, eol).toString();
    const [got, type, size] = header.split(" ");
    if (got !== sha || type !== "blob") throw new Error(`git cat-file: unexpected "${header}"`);
    const start = eol + 1;
    out.set(sha, raw.subarray(start, start + Number(size)));
    at = start + Number(size) + 1;
  }
  return out;
}

/** What makes a tree unfit to assemble: a missing root, or any name the place could not hold. */
export function treeProblems(place: PlaceSpec, disk: DiskImage): string[] {
  const problems: string[] = [];
  for (const root of place.roots) {
    const scan = disk.get(root.key);
    if (!scan || "missing" in scan) problems.push(`${root.key}: missing in the tree`);
    else if ("blocked" in scan) problems.push(`${root.key}: ${scan.blocked}`);
    else for (const node of walk(scan.node)) if (node.blocked) problems.push(node.blocked);
  }
  return problems;
}

function countScripts(disk: DiskImage): number {
  let n = 0;
  for (const scan of disk.values()) if ("node" in scan) for (const node of walk(scan.node)) if (isScript(node.kind)) n++;
  return n;
}

/** Path → "Kind:hash" for every script under the roots (exact names), from the tree. */
function treeScripts(place: PlaceSpec, disk: DiskImage): Map<string, string> {
  const out = new Map<string, string>();
  for (const root of place.roots) {
    const scan = disk.get(root.key);
    if (!scan || !("node" in scan)) continue;
    const visit = (node: (typeof scan)["node"], p: string[]) => {
      if (node.optional) return;
      if (isScript(node.kind)) out.set(p.join("."), `${node.kind}:${node.hash}`);
      for (const child of node.children) visit(child, [...p, child.name]);
    };
    visit(scan.node, root.path);
  }
  return out;
}

export async function runAssemble(options: AssembleOptions): Promise<{ code: number; summary: AssembleSummary | null }> {
  const { config, placeKey, log, print } = options;
  const place = config.places.find((p) => p.key === placeKey);
  if (!place) throw new Error(`tether.json has no place "${placeKey}"`);
  if (place.assembleInto.length === 0) throw new Error(`places.${placeKey}.assembleInto is empty: no place to assemble into`);
  const commit = resolveCommit(config.checkout, options.ref);

  // A previous run that was killed leaves its tree behind
  fs.rmSync(path.join(config.checkout, ".tether", "assemble"), { recursive: true, force: true });
  const workDir = path.join(config.checkout, ".tether", "assemble", `${commit.slice(0, 12)}-${crypto.randomBytes(3).toString("hex")}`);
  fs.mkdirSync(path.join(config.checkout, ".tether"), { recursive: true });
  const ignore = path.join(config.checkout, ".tether", ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
  try {
    const spec = buildTree(config.checkout, commit, place, workDir);
    const disk = new Scanner().scanPlace(spec);
    const problems = treeProblems(spec, disk);
    if (problems.length) {
      print(`Refused: ${commit} cannot be assembled into ${placeKey}:`);
      for (const p of problems) print(`  ${p}`);
      return { code: 1, summary: null };
    }
    const server = new AssembleServer(config, spec, commit, disk, options);
    return await server.run();
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/** The plan `tether assemble` prints without --yes. */
export function describeAssemble(config: Config, placeKey: string, ref: string, print: (line: string) => void): number {
  const place = config.places.find((p) => p.key === placeKey);
  if (!place) throw new Error(`tether.json has no place "${placeKey}"`);
  if (place.assembleInto.length === 0) throw new Error(`places.${placeKey}.assembleInto is empty: no place to assemble into`);
  const commit = resolveCommit(config.checkout, ref);
  const workDir = path.join(config.checkout, ".tether", "assemble", `plan-${crypto.randomBytes(3).toString("hex")}`);
  try {
    const spec = buildTree(config.checkout, commit, place, workDir);
    const disk = new Scanner().scanPlace(spec);
    const problems = treeProblems(spec, disk);
    print(`Assemble ${placeKey} from ${ref} (${commit})`);
    print(`  into place ${place.assembleInto.join(" or ")} (never synced otherwise)`);
    print(`  tree ${path.relative(config.checkout, place.tree) || "."}: ${countScripts(disk)} script(s) under ${place.roots.map((r) => r.key).join(", ")}`);
    print(`  Studio-only scripts inside the roots are backed up to .tether/backup/ and removed; instances holding non-synced content are quarantined`);
    print(place.assembleStamp ? `  stamps ${place.assembleStamp.instance.join(".")}.${place.assembleStamp.attribute} = ${commit}` : "  no stamp (assembleStamp is not set)");
    if (problems.length) {
      print("Refused, the tree cannot be assembled:");
      for (const p of problems) print(`  ${p}`);
      return 1;
    }
    print("Run again with --yes, then open the place in Studio.");
    return 0;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

class AssembleServer {
  private config: Config;
  private spec: PlaceSpec;
  private commit: string;
  private disk: DiskImage;
  private options: AssembleOptions;
  private server = http.createServer((req, res) => this.http(req, res));
  private wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private ticket: { expires: number; used: boolean };
  private finish!: (result: { code: number; summary: AssembleSummary | null }) => void;
  private sessionId = crypto.randomBytes(4).toString("hex");

  constructor(config: Config, spec: PlaceSpec, commit: string, disk: DiskImage, options: AssembleOptions) {
    this.config = config;
    this.spec = spec;
    this.commit = commit;
    this.disk = disk;
    this.options = options;
    this.ticket = { expires: Date.now() + (options.waitMs ?? 600000), used: false };
    this.server.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head));
  }

  private get ticketValid(): boolean {
    return !this.ticket.used && Date.now() < this.ticket.expires;
  }

  async run(): Promise<{ code: number; summary: AssembleSummary | null }> {
    const { print, log } = this.options;
    const port = await this.listen();
    this.options.onListening?.(port);
    const minutes = Math.round(((this.options.waitMs ?? 600000) / 60000) * 10) / 10;
    print(`Ticket open for ${minutes} min on 127.0.0.1:${port}: open place ${this.spec.assembleInto.join(" or ")} in Studio (key ${this.spec.key}).`);
    log.info(`assemble ${this.spec.key} ${this.commit}: ticket open on port ${port} for place ${this.spec.assembleInto.join(", ")}`);
    const result = await new Promise<{ code: number; summary: AssembleSummary | null }>((resolve) => {
      this.finish = resolve;
      const timer = setInterval(() => {
        if (!this.ticket.used && Date.now() >= this.ticket.expires) {
          clearInterval(timer);
          print("Refused: the ticket expired before the place connected. Nothing was written.");
          resolve({ code: 1, summary: null });
        }
      }, 200);
      const original = this.finish;
      this.finish = (r) => {
        clearInterval(timer);
        original(r);
      };
    });
    this.ticket.used = true; // closed: whatever happened, it never opens again
    await new Promise<void>((resolve) => {
      for (const client of this.wss.clients) client.terminate();
      this.server.close(() => resolve());
    });
    return result;
  }

  private listen(): Promise<number> {
    const ports = this.options.port !== undefined ? [this.options.port] : Array.from({ length: this.config.ports[1] - this.config.ports[0] + 1 }, (_, i) => this.config.ports[0] + i);
    return new Promise((resolve, reject) => {
      const attempt = (i: number) => {
        if (i >= ports.length) return reject(new Error(`No free port in ${this.config.ports.join("-")}`));
        this.server.once("error", () => attempt(i + 1));
        this.server.listen(ports[i], "127.0.0.1", () => {
          this.server.removeAllListeners("error");
          resolve((this.server.address() as { port: number }).port);
        });
      };
      attempt(0);
    });
  }

  private refused(what: string, reason: string, req: http.IncomingMessage, url: URL): void {
    this.options.log.warn(`assemble: refused ${what}: ${reason} (Origin ${req.headers.origin ?? "none"}, Host ${req.headers.host ?? "none"}, placeId ${url.searchParams.get("placeId") ?? "none"})`);
  }

  private http(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    const reply = (status: number, body: object) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    const refusal = requestRefusal(req);
    if (refusal) {
      this.refused("hello", refusal, req, url);
      return reply(403, { error: "forbidden" });
    }
    if (req.method !== "GET" || url.pathname !== "/tether/hello") return reply(404, { error: "not found" });
    const placeId = Number(url.searchParams.get("placeId"));
    const claims = this.ticketValid && this.spec.assembleInto.includes(placeId);
    reply(200, {
      app: "tether",
      protocol: PROTOCOL,
      version: VERSION,
      checkout: path.basename(this.config.checkout),
      claims,
      mode: claims ? "assemble" : undefined,
      commit: claims ? this.commit : undefined,
      place: claims ? this.spec.key : null,
      roots: [],
      busy: false,
    });
  }

  private upgrade(req: http.IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    const refuse = (code: number, text: string, reason: string) => {
      this.refused("connection", reason, req, url);
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    const refusal = requestRefusal(req);
    if (refusal) return refuse(403, "Forbidden", refusal);
    if (url.pathname !== "/tether/ws") return refuse(404, "Not Found", "unknown path");
    const placeId = Number(url.searchParams.get("placeId"));
    if (!this.spec.assembleInto.includes(placeId) || url.searchParams.get("place") !== this.spec.key) return refuse(403, "Forbidden", "not the ticketed place");
    if (this.ticket.used) return refuse(409, "Conflict", "the ticket was already used");
    if (Date.now() >= this.ticket.expires) return refuse(403, "Forbidden", "the ticket expired");
    this.ticket.used = true;
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      this.options.print(`Studio connected (place ${placeId}): assembling…`);
      new AssembleSession(this, ws, this.sessionId).start();
    });
  }

  // --- what the session needs ---
  get place(): PlaceSpec {
    return this.spec;
  }
  get commitId(): string {
    return this.commit;
  }
  get tree(): DiskImage {
    return this.disk;
  }
  get opts(): AssembleOptions {
    return this.options;
  }
  get checkout(): string {
    return this.config.checkout;
  }
  done(code: number, summary: AssembleSummary | null): void {
    this.finish({ code, summary });
  }
}

class AssembleSession {
  private host: AssembleServer;
  private ws: WebSocket;
  private id: string;
  private seqOut = 0;
  private seqIn = 0;
  private fid = 0;
  private reassembler = new Reassembler();
  private stage: "connect" | "apply" | "report" | "stamp" | "done" = "connect";
  private image: Image = new Map();
  private pending = new Set<number>();
  private failedOps: string[] = [];
  private summary: AssembleSummary;
  private ended = false;
  private closed = false;
  private opsSent = false;
  private endCode = 1;
  private confirmTimer: NodeJS.Timeout | null = null;
  private pinger: NodeJS.Timeout | null = null;
  private deadline: NodeJS.Timeout;

  constructor(host: AssembleServer, ws: WebSocket, id: string) {
    this.host = host;
    this.ws = ws;
    this.id = id;
    this.summary = {
      commit: host.commitId,
      written: 0,
      foldersCreated: 0,
      moved: 0,
      removed: 0,
      backedUp: 0,
      quarantined: 0,
      verified: { ok: 0, total: 0 },
      mismatches: [],
      warnings: [],
      stamp: null,
      previousStamp: null,
      backupDir: null,
      committed: false,
      undone: false,
      unchanged: false,
    };
    this.deadline = setTimeout(() => this.end(1, "Studio took longer than 10 minutes"), 600000);
  }

  start(): void {
    this.pinger = setInterval(() => this.send({ t: "ping" }), 5000); // the plugin closes a silent session after 20 s
    this.ws.on("message", (data) => this.receive(data.toString()));
    this.ws.on("close", () => {
      if (this.ended) {
        if (!this.closed && this.opsSent && !this.summary.committed && !this.summary.undone) {
          this.host.opts.print(this.endCode === 0 ? "Failed: Studio closed without confirming it kept the assemble" : "Studio closed without confirming it undid the assemble: check the place before saving it");
        }
        return this.close(this.endCode === 0 && !this.summary.committed ? 1 : this.endCode);
      }
      this.end(1, "Studio disconnected before the assemble finished: the plugin takes back what it applied, unconfirmed; check Studio's Output for a failed restore step before saving");
      this.close(1);
    });
    this.ws.on("error", () => this.end(1, "socket error"));
    const { place } = this.host;
    this.send({
      t: "welcome",
      place: place.key,
      protocol: PROTOCOL,
      mode: "assemble",
      commit: this.host.commitId,
      checkout: path.basename(this.host.checkout),
      roots: place.roots.map((r) => ({ key: r.key, path: r.path, container: r.container })),
      stamp: place.assembleStamp,
    });
  }

  private send(message: Record<string, unknown>): void {
    if (this.ended && message.t !== "done" && message.t !== "ping") return;
    if (this.closed) return;
    for (const text of frame({ ...message, session: this.id, seq: ++this.seqOut }, undefined, ++this.fid)) this.ws.send(text);
  }

  /**
   * Sends done. Once ops were sent, waits for Studio to confirm: "committed" (kept) or
   * "cancelled" (what it applied was undone). Success is claimed only after "committed".
   */
  private end(code: number, reason: string | null): void {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.deadline);
    const { print } = this.host.opts;
    if (reason) print(`Failed: ${reason}`);
    try {
      this.send({ t: "done", ok: code === 0, reason, summary: this.summary });
    } catch {}
    if (!this.opsSent) {
      this.summary.unchanged = true;
      return this.close(code);
    }
    this.endCode = code;
    this.confirmTimer = setTimeout(() => {
      if (code === 0) print("Failed: Studio did not confirm that it kept the assemble");
      else print("Studio did not confirm that it undid the assemble: check the place before saving it");
      this.close(1);
    }, this.host.opts.confirmMs ?? 10000);
  }

  private close(code: number): void {
    if (this.closed) return;
    this.closed = true;
    if (this.confirmTimer) clearTimeout(this.confirmTimer);
    if (this.pinger) clearInterval(this.pinger);
    try {
      this.ws.close();
    } catch {}
    this.host.done(code, this.summary);
  }

  private confirmed(kind: "committed" | "cancelled", failed = 0): void {
    if (!this.ended || this.closed) return;
    if (kind === "committed") {
      this.summary.committed = true;
      this.close(this.endCode);
    } else if (failed > 0) {
      this.host.opts.print(`Studio took back what it could; ${failed} restore step(s) failed (Studio's Output names them): check the place before saving it.`);
      this.close(this.endCode === 0 ? 1 : this.endCode);
    } else {
      this.summary.undone = true;
      this.host.opts.print("Studio took back what the assemble applied.");
      this.close(this.endCode === 0 ? 1 : this.endCode);
    }
  }

  private receive(text: string): void {
    let message: any;
    try {
      message = this.reassembler.push(text);
    } catch {
      return this.end(1, "malformed frame from Studio");
    }
    if (!message) return;
    if (message.session !== this.id || message.seq !== this.seqIn + 1) return this.end(1, "out-of-order message from Studio");
    this.seqIn++;
    try {
      this.handle(message);
    } catch (error) {
      this.host.opts.log.error(`assemble: ${(error as Error).stack ?? error}`);
      this.end(1, `internal error: ${(error as Error).message}`);
    }
  }

  private handle(message: any): void {
    if (message.t === "committed" || message.t === "cancelled") return this.confirmed(message.t, typeof message.failed === "number" ? message.failed : 0);
    if (this.ended) return;
    switch (message.t) {
      case "pong":
        return;
      case "connect":
        if (this.stage !== "connect") return this.end(1, "unexpected connect");
        return this.onConnect(message);
      case "applied":
        return this.onApplied(message);
      case "report":
        if (this.stage !== "report") return this.end(1, "unexpected report");
        return this.onReport(message);
      case "stamped":
        if (this.stage !== "stamp") return this.end(1, "unexpected stamped");
        if (message.ok !== true) return this.end(1, `the stamp could not be set: ${message.err ?? "unknown"}`);
        this.summary.stamp = this.host.commitId;
        return this.end(0, null);
      default:
        // One way: a Studio change is never written to disk, whatever the plugin sends
        this.host.opts.log.warn(`assemble: ignored "${String(message.t)}" from Studio`);
        return;
    }
  }

  private onConnect(message: any): void {
    const { opts, place, commitId, checkout } = this.host;
    const nodes = parseNodes(message.nodes);
    if (!nodes) return this.end(1, "malformed snapshot from Studio");
    // Protocol 2: only a plugin that knows it is assembling, with an undo recording open, may receive ops
    if (message.mode !== "assemble" || message.undo !== true) {
      return this.end(1, message.mode !== "assemble" ? "this plugin does not know assemble: rebuild and reinstall it" : "Studio could not open an undo recording, so a failure could not be undone: nothing was written");
    }
    if (place.assembleStamp && message.stampHolder !== true) {
      return this.end(1, `${place.assembleStamp.instance.join(".")} is missing in Studio, so the stamp could not be set: nothing was written`);
    }
    const blocked = nodes.filter((n) => n.blocked);
    if (blocked.length) {
      return this.end(1, `Studio holds names inside the roots that cannot sync (${blocked.map((n) => n.name).join(", ")}): rename them, then assemble. Nothing was written`);
    }
    const current = typeof message.stamp === "string" && message.stamp !== "" ? message.stamp : null;
    this.summary.previousStamp = current;
    if (opts.forwardOnly && current !== null && !/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(current)) {
      return this.end(1, `the place's stamp "${current}" is not a full commit id, so --forward-only cannot check it: nothing was written`);
    }
    if (opts.expectStamp !== undefined) {
      const expected = opts.expectStamp === "none" ? null : opts.expectStamp;
      const matches = expected === null ? current === null : current !== null && current.startsWith(expected) && expected.length >= 7;
      if (!matches) return this.end(1, `the place's stamp is ${current ?? "empty"}, not ${opts.expectStamp}: nothing was written`);
    }
    if (opts.forwardOnly && current !== null && current !== commitId && !isAncestor(checkout, current, commitId)) {
      return this.end(1, `the place holds ${current}, which is not an ancestor of ${commitId}: assembling would move it backwards or sideways. Nothing was written`);
    }
    this.image = new Map(nodes.map((n) => [n.id, n]));
    let counter = 0;
    const result = reconcile(place.roots, this.host.tree, this.image, () => `a${this.id}.${++counter}`);
    this.summary.warnings = result.warnings;
    if (result.backups.length) {
      const dir = path.join(checkout, ".tether", "backup", `${new Date().toISOString().replace(/[:.]/g, "-")}-assemble-${place.key}`);
      for (const b of result.backups) {
        const target = path.join(dir, ...b.file.split("/").map((p) => p.replace(/[<>:"\\|?*\u0000-\u001f]/g, "_")));
        fs.mkdirSync(path.dirname(target), { recursive: true });
        fs.writeFileSync(target, b.source);
      }
      this.summary.backupDir = dir;
      this.summary.backedUp = result.backups.length;
    }
    for (const op of result.ops) {
      if (op.op === "create") isScript(op.kind) ? this.summary.written++ : this.summary.foldersCreated++;
      else if (op.op === "setSource" || op.op === "setKind") this.summary.written++;
      else if (op.op === "move") this.summary.moved++;
      else if (op.op === "delete") this.summary.removed++;
      else if (op.op === "quarantine") this.summary.quarantined++;
    }
    this.stage = "apply";
    for (let i = 0; i < result.ops.length; i += MAX_OPS_PER_APPLY) {
      const ops: Op[] = result.ops.slice(i, i + MAX_OPS_PER_APPLY);
      applyOpsToImage(this.image, ops);
      this.opsSent = true;
      const opId = i / MAX_OPS_PER_APPLY + 1;
      this.pending.add(opId);
      this.send({ t: "apply", opId, ops });
    }
    if (this.pending.size === 0) this.askReport();
  }

  private onApplied(message: any): void {
    if (!this.pending.delete(message.opId) || !Array.isArray(message.results)) return this.end(1, "applied for an unknown batch");
    for (const result of message.results) if (!result || result.ok !== true) this.failedOps.push(String(result?.err ?? "failed"));
    if (this.pending.size === 0) this.askReport();
  }

  private askReport(): void {
    this.stage = "report";
    this.send({ t: "report" });
  }

  private onReport(message: any): void {
    const { place, tree, commitId } = this.host;
    const nodes = parseNodes(message.nodes);
    if (!nodes) return this.end(1, "malformed report from Studio");
    const image: Image = new Map(nodes.map((n) => [n.id, n]));
    const rootPaths = new Map(place.roots.map((r) => [r.key, r.path]));
    const studio = new Map<string, string>();
    for (const node of image.values()) {
      const p = imagePath(image, node.id, rootPaths);
      if (!p) continue;
      if (node.blocked) this.summary.mismatches.push(`${p.join(".")}: left in Studio, its name cannot sync (${node.blocked})`);
      else if (isScript(node.kind)) studio.set(p.join("."), `${node.kind}:${node.hash}`);
    }
    const expected = treeScripts(place, tree);
    this.summary.verified.total = expected.size;
    for (const [p, want] of expected) {
      const got = studio.get(p);
      if (got === want) this.summary.verified.ok++;
      else if (got === undefined) this.summary.mismatches.push(`${p}: missing in Studio`);
      else this.summary.mismatches.push(`${p}: Studio has ${got.split(":")[0]} with other source; the tree has ${want.split(":")[0]}`);
    }
    for (const p of studio.keys()) if (!expected.has(p)) this.summary.mismatches.push(`${p}: in Studio, not in the tree`);
    for (const err of this.failedOps) this.summary.mismatches.push(`an op failed in Studio: ${err}`);
    // Scripts inside non-synced instances (a Model, a package) never sync and are never verified
    for (const p of Array.isArray(message.hidden) ? message.hidden.filter((h: unknown) => typeof h === "string") : []) {
      const line = `${p}: a script inside an instance Tether does not sync`;
      if (this.host.opts.allowHidden) this.summary.warnings.push(line);
      else this.summary.mismatches.push(line);
    }
    if (this.summary.mismatches.length) return this.end(1, `verification failed: ${this.summary.mismatches.length} mismatch(es) (listed below); ${this.summary.verified.ok}/${this.summary.verified.total} tree scripts match`);
    if (!place.assembleStamp) return this.end(0, null);
    this.stage = "stamp";
    if (this.summary.previousStamp !== commitId) this.opsSent = true; // a new stamp is a change: wait for Studio to keep it
    this.send({ t: "stamp", path: place.assembleStamp.instance, attribute: place.assembleStamp.attribute, value: commitId });
  }
}

function parseNodes(value: unknown): SNode[] | null {
  if (!Array.isArray(value)) return null;
  const out: SNode[] = [];
  for (const n of value) {
    if (!n || typeof n.id !== "string" || typeof n.name !== "string" || !isKind(n.kind)) return null;
    const source = typeof n.source === "string" ? normalizeSource(n.source) : undefined;
    out.push({
      id: n.id,
      parentId: typeof n.parentId === "string" ? n.parentId : null,
      root: typeof n.root === "string" ? n.root : undefined,
      name: n.name,
      kind: n.kind,
      source,
      hash: source !== undefined ? hashSource(source) : undefined,
      foreign: n.foreign === true,
      blocked: n.blocked === "duplicate" || n.blocked === "name" ? n.blocked : undefined,
    });
  }
  return out;
}

export function printSummary(summary: AssembleSummary, print: (line: string) => void): void {
  print(`Commit:      ${summary.commit}${summary.previousStamp ? ` (the place held ${summary.previousStamp})` : ""}`);
  print(`Written:     ${summary.written} script(s), ${summary.foldersCreated} folder(s) created`);
  print(`Moved:       ${summary.moved}`);
  print(`Removed:     ${summary.removed} instance(s) not in the tree (${summary.backedUp} script source(s) backed up first)`);
  print(`Quarantined: ${summary.quarantined} (ServerStorage.TetherQuarantine)`);
  print(`Verified:    ${summary.verified.ok}/${summary.verified.total}`);
  print(`Stamp:       ${summary.stamp ?? "not set"}`);
  print(`Studio:      ${summary.committed ? "kept it" : summary.undone ? "took it back" : summary.unchanged ? "nothing applied" : "did not confirm"}`);
  if (summary.backupDir) print(`Backup:      ${summary.backupDir}`);
  if (summary.committed && summary.previousStamp && summary.previousStamp !== summary.commit) print(`Way back:    assemble ${summary.previousStamp} without --forward-only (scripts only; Ctrl+Z may leave them as assembled)`);
  for (const w of summary.warnings) print(`Warning:     ${w}`);
  for (const m of summary.mismatches) print(`Mismatch:    ${m}`);
}

