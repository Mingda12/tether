// One daemon per checkout: the hello endpoint, the guard, and a session per connected place.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { WebSocketServer } from "ws";
import { TEMP_PREFIX } from "./codec.ts";
import { placeFor, type Config, type PlaceSpec } from "./config.ts";
import type { Logger } from "./log.ts";
import { PROTOCOL } from "./protocol.ts";
import { Scanner } from "./scan.ts";
import { Session } from "./session.ts";
import { TreeWatcher } from "./watch.ts";

export const VERSION = "0.1.0";

interface PlaceState {
  spec: PlaceSpec;
  scanner: Scanner;
  watcher: TreeWatcher | null;
  session: Session | null;
}

export interface DaemonOptions {
  /** Bind exactly this port instead of the first free one in the config's range (tests). */
  port?: number;
  watch?: { quietMs?: number; maxWaitMs?: number; pollMs?: number; safetyMs?: number; native?: boolean };
}

export class Daemon {
  readonly config: Config;
  readonly dataDir: string;
  port = 0;
  private log: Logger;
  private options: DaemonOptions;
  private server: http.Server;
  private wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 * 1024 });
  private places = new Map<string, PlaceState>();
  private unclaimedSeen = new Set<number>();

  constructor(config: Config, log: Logger, options: DaemonOptions = {}) {
    this.config = config;
    this.log = log;
    this.options = options;
    this.dataDir = path.join(config.checkout, ".tether");
    for (const spec of config.places) this.places.set(spec.key, { spec, scanner: new Scanner(), watcher: null, session: null });
    this.server = http.createServer((req, res) => this.http(req, res));
    this.server.on("upgrade", (req, socket, head) => this.upgrade(req, socket, head));
  }

  async start(): Promise<number> {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const ignore = path.join(this.dataDir, ".gitignore");
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
    // Backups are pruned after 14 days; conflicts are a dev's lost edits and are kept until the dev deletes them
    for (const pruned of pruneOld(path.join(this.dataDir, "backup"), 14)) this.log.info(`pruned backup ${pruned} (older than 14 days)`);
    this.recoverTemps();
    const candidates = this.options.port !== undefined ? [this.options.port] : range(this.config.ports);
    for (const port of candidates) {
      if (await this.listen(port)) {
        this.port = (this.server.address() as { port: number }).port;
        const claims = this.config.places.map((p) => `${p.key} ${p.placeIds.length ? p.placeIds.join(",") : "(none)"}`).join("; ");
        this.log.info(`Tether ${VERSION} serving ${this.config.checkout} on 127.0.0.1:${this.port}: ${claims}`);
        if (!this.config.hasLocal) this.log.error(`No tether.local.json in ${this.config.checkout}: this checkout claims no place until it lists this dev's own place ids`);
        return this.port;
      }
    }
    throw new Error(`No free port in ${this.config.ports.join("-")}`);
  }

  /**
   * A daemon stopped mid-batch can leave an entry stepped aside under a ~tether- name (merge.ts). It is moved
   * into .tether/backup/<stamp>-recovered/ so neither side ever syncs it, and a warning says where.
   */
  private recoverTemps(): void {
    const stamp = `${new Date().toISOString().replace(/[:.]/g, "-")}-recovered`;
    const visit = (dir: string, rel: string) => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.name.startsWith(TEMP_PREFIX)) {
          const target = path.join(this.dataDir, "backup", stamp, rel, entry.name);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.renameSync(full, target);
          this.log.warn(`moved ${full}, left by an interrupted write, to ${target}`);
        } else if (entry.isDirectory() && !entry.name.startsWith(".")) visit(full, path.join(rel, entry.name));
      }
    };
    for (const place of this.config.places) visit(place.tree, place.key);
  }

  async stop(): Promise<void> {
    for (const state of this.places.values()) {
      state.session?.close("daemon stopping");
      state.watcher?.stop();
    }
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  session(placeKey: string): Session | null {
    return this.places.get(placeKey)?.session ?? null;
  }

  private listen(port: number): Promise<boolean> {
    return new Promise((resolve) => {
      const onError = () => {
        this.server.off("listening", onListening);
        resolve(false);
      };
      const onListening = () => {
        this.server.off("error", onError);
        resolve(true);
      };
      this.server.once("error", onError);
      this.server.once("listening", onListening);
      this.server.listen(port, "127.0.0.1");
    });
  }

  private http(req: http.IncomingMessage, res: http.ServerResponse): void {
    const url = new URL(req.url ?? "/", "http://localhost");
    const refusal = this.refusal(req);
    if (refusal) {
      this.refused("hello", refusal, req, url);
      return end(res, 403, { error: "forbidden" });
    }
    if (req.method !== "GET" || url.pathname !== "/tether/hello") {
      this.refused("request", "unknown path", req, url);
      return end(res, 404, { error: "not found" });
    }
    const placeId = Number(url.searchParams.get("placeId"));
    const spec = Number.isSafeInteger(placeId) ? placeFor(this.config, placeId) : null;
    if (!spec && !this.unclaimedSeen.has(placeId)) {
      this.unclaimedSeen.add(placeId); // once per place: every open Studio asks every few seconds
      this.log.info(`hello from place ${url.searchParams.get("placeId")}: not claimed by this checkout`);
    }
    const state = spec ? this.places.get(spec.key) : undefined;
    end(res, 200, {
      app: "tether",
      protocol: PROTOCOL,
      version: VERSION,
      checkout: path.basename(this.config.checkout),
      claims: !!spec,
      place: spec?.key ?? null,
      roots: spec ? spec.roots.map((r) => ({ key: r.key, path: r.path, container: r.container })) : [],
      busy: !!state?.session?.alive,
    });
  }

  /**
   * Why a request may not reach the daemon. Browsers always send Origin and Studio does not; a Host other than
   * this machine is a DNS-rebinding page. A local sync daemon is a file-write API: both are refused.
   */
  private refusal(req: http.IncomingMessage): string | null {
    return requestRefusal(req);
  }

  private refused(what: string, reason: string, req: http.IncomingMessage, url: URL): void {
    this.log.warn(`refused ${what}: ${reason} (Origin ${req.headers.origin ?? "none"}, Host ${req.headers.host ?? "none"}, placeId ${url.searchParams.get("placeId") ?? "none"})`);
  }

  private upgrade(req: http.IncomingMessage, socket: import("node:stream").Duplex, head: Buffer): void {
    const refuse = (code: number, text: string) => {
      socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
    };
    const url = new URL(req.url ?? "/", "http://localhost");
    const refusal = this.refusal(req);
    if (refusal) {
      this.refused("connection", refusal, req, url);
      return refuse(403, "Forbidden");
    }
    if (url.pathname !== "/tether/ws") {
      this.refused("connection", "unknown path", req, url);
      return refuse(404, "Not Found");
    }
    const placeId = Number(url.searchParams.get("placeId"));
    const spec = Number.isSafeInteger(placeId) ? placeFor(this.config, placeId) : null;
    if (!spec || spec.key !== url.searchParams.get("place")) {
      this.refused("connection", spec ? `place key ${url.searchParams.get("place")} is not ${spec.key}` : "place not claimed by this checkout", req, url);
      return refuse(403, "Forbidden");
    }
    const state = this.places.get(spec.key)!;
    if (state.session?.alive) {
      this.refused("connection", "another Studio is already syncing this place", req, url);
      return refuse(409, "Conflict");
    }
    state.session?.close("replaced by a new connection");
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      const session = new Session(
        {
          config: this.config,
          place: spec,
          scanner: state.scanner,
          log: this.log,
          dataDir: this.dataDir,
          onClose: (closed) => {
            if (state.session === closed) {
              state.session = null;
              state.watcher?.stop();
              state.watcher = null;
            }
          },
        },
        ws,
      );
      state.session = session;
      if (!state.watcher) {
        fs.mkdirSync(spec.tree, { recursive: true });
        state.watcher = new TreeWatcher(spec.tree, () => state.session?.diskChanged(), this.options.watch);
        state.watcher.start();
      }
    });
  }
}

const LOCAL_HOST = /^(127\.0\.0\.1|localhost)(:\d+)?$/i;

/** Why a request may not reach a Tether server: a browser (Origin), or a Host other than this machine. */
export function requestRefusal(req: http.IncomingMessage): string | null {
  if (req.headers.origin) return "a browser request (Origin header)";
  if (!LOCAL_HOST.test(req.headers.host ?? "")) return "Host is not this machine";
  return null;
}

function end(res: http.ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function range([first, last]: [number, number]): number[] {
  const out: number[] = [];
  for (let p = first; p <= last; p++) out.push(p);
  return out;
}

/** Removes entries of `dir` older than `days`; returns their names. */
export function pruneOld(dir: string, days: number): string[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const cutoff = Date.now() - days * 86400000;
  const pruned: string[] = [];
  for (const name of entries) {
    const full = path.join(dir, name);
    try {
      if (fs.statSync(full).mtimeMs < cutoff) {
        fs.rmSync(full, { recursive: true, force: true });
        pruned.push(name);
      }
    } catch {}
  }
  return pruned;
}
