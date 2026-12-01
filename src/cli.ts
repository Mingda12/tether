#!/usr/bin/env node
// tether serve | check | service install|uninstall|status
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { describeAssemble, printSummary, runAssemble } from "./assemble.ts";
import { CONFIG_FILE, LOCAL_FILE, loadConfig, type Config } from "./config.ts";
import { Daemon, VERSION } from "./daemon.ts";
import { Logger } from "./log.ts";
import { Scanner, walk } from "./scan.ts";
import { acquireLock, defaultServiceInput, installService, planService, readServiceRecords, serviceDataDir, serviceStatus, taskLastResult, uninstallService, waitForHello } from "./service.ts";

const USAGE = `tether ${VERSION}: two-way sync between Roblox Studio and a git checkout

  tether serve   [--project <dir>] [--log-file <file>] [--pid-file <file>] [--verbose] [--quiet]
  tether check   [--project <dir>]
  tether assemble <placeKey> --ref <git ref> [--project <dir>] [--yes] [--wait <seconds>]
                 [--expect-stamp <commit|none>] [--forward-only] [--allow-hidden]
  tether service install   --project <dir> [--dry-run] [--no-start]
  tether service uninstall --project <dir> [--dry-run]
  tether service status`;

function args(argv: string[]) {
  const flags = new Map<string, string | true>();
  const positional: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const next = argv[i + 1];
      if (["--project", "--log-file", "--pid-file", "--ref", "--wait", "--expect-stamp"].includes(a) && next !== undefined) {
        flags.set(a, next);
        i++;
      } else flags.set(a, true);
    } else positional.push(a);
  }
  return { flags, positional };
}

function checkoutOf(flags: Map<string, string | true>): string {
  const value = flags.get("--project");
  return path.resolve(typeof value === "string" ? value : process.cwd());
}

async function serve(flags: Map<string, string | true>): Promise<void> {
  const checkout = checkoutOf(flags);
  const config = loadConfig(checkout);
  // --quiet: the service writes the log file only; its console output is kept for failures before the log opens
  const log = new Logger(flags.has("--verbose") ? "debug" : "info", !flags.has("--quiet"));
  const logFile = flags.get("--log-file");
  log.toFile(typeof logFile === "string" ? logFile : path.join(checkout, ".tether", "logs", "daemon.log"));

  const lock = path.join(checkout, ".tether", "daemon.lock");
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  const holder = acquireLock(lock, fileURLToPath(import.meta.url));
  if (holder !== null) {
    log.error(`A daemon (PID ${holder}) already serves ${checkout}`);
    process.exit(1);
  }
  const pidFile = flags.get("--pid-file");
  if (typeof pidFile === "string") {
    fs.mkdirSync(path.dirname(pidFile), { recursive: true });
    fs.writeFileSync(pidFile, String(process.pid));
  }

  const daemon = new Daemon(config, log);
  await daemon.start();
  const shutdown = async () => {
    await daemon.stop();
    try {
      if (fs.readFileSync(lock, "utf8") === String(process.pid)) fs.rmSync(lock);
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

function check(flags: Map<string, string | true>): void {
  const config = loadConfig(checkoutOf(flags));
  console.log(`${CONFIG_FILE} is valid: ports ${config.ports.join("-")}, never syncs ${config.neverSync.length} place(s)`);
  if (!config.hasLocal) console.log(`NO ${LOCAL_FILE}: this checkout claims no place. Create it with this dev's own place ids: { "places": { "<key>": [placeId] } }`);
  else {
    try {
      execFileSync("git", ["-C", config.checkout, "check-ignore", "-q", LOCAL_FILE], { stdio: "ignore" });
    } catch {
      console.log(`WARNING: ${LOCAL_FILE} is not ignored by git; add it to .gitignore so it is never shared`);
    }
  }
  const scanner = new Scanner();
  for (const place of config.places) {
    console.log(`\n${place.key}: claims ${place.placeIds.join(", ") || "nothing"}; tree ${path.relative(config.checkout, place.tree) || "."}`);
    for (const root of place.roots) {
      const scan = scanner.scanRoot(root);
      if ("missing" in scan) console.log(`  ${root.key}: MISSING on disk (${path.relative(config.checkout, root.dir)})`);
      else if ("blocked" in scan) console.log(`  ${root.key}: BLOCKED: ${scan.blocked}`);
      else {
        let scripts = 0;
        let folders = 0;
        const blocked: string[] = [];
        for (const n of walk(scan.node)) {
          if (n.blocked) blocked.push(n.blocked);
          else if (n.kind === "Folder") folders++;
          else scripts++;
        }
        console.log(`  ${root.key}: ${scripts} script(s), ${folders} folder(s)${blocked.length ? `; blocked: ${blocked.join("; ")}` : ""}`);
      }
    }
  }
}

function loadConfigQuiet(file: string): Config | null {
  try {
    return loadConfig(path.dirname(file));
  } catch {
    return null;
  }
}

async function service(sub: string | undefined, flags: Map<string, string | true>): Promise<void> {
  const print = (line: string) => console.log(line);
  if (sub === "status") {
    const input = defaultServiceInput(path.join(process.cwd(), CONFIG_FILE));
    return serviceStatus(readServiceRecords(serviceDataDir(input.localAppData)), loadConfigQuiet, print);
  }
  if (sub !== "install" && sub !== "uninstall") throw new Error(USAGE);
  if (process.platform !== "win32" && !flags.has("--dry-run")) throw new Error("tether service registers a Windows logon task; on this OS run `tether serve` yourself");
  const checkout = checkoutOf(flags);
  if (sub === "install") loadConfig(checkout); // refuse to register a checkout whose config does not load
  const plan = planService(defaultServiceInput(path.join(checkout, CONFIG_FILE)));
  if (sub === "uninstall") return uninstallService(plan, { dryRun: flags.has("--dry-run"), print });
  const start = !flags.has("--no-start");
  installService(plan, { dryRun: flags.has("--dry-run"), start, print });
  if (flags.has("--dry-run") || !start) return;
  // "Registered and started" only says schtasks accepted it: wait for the daemon itself to answer
  const config = loadConfig(checkout);
  const placeId = config.places.flatMap((p) => p.placeIds)[0];
  if (placeId === undefined) {
    print("This checkout claims no place yet (no tether.local.json), so there is nothing to check the daemon with.");
    return;
  }
  const port = await waitForHello(config.ports, placeId, 15000);
  if (port !== null) {
    print(`The daemon is answering on port ${port}.`);
    return;
  }
  print(`The daemon is not answering after 15 s (task result: ${taskLastResult(plan.taskName) ?? "unknown"}).`);
  print(`  daemon log:  ${plan.logFile}`);
  print(`  console log: ${plan.consoleLog}`);
  try {
    const tail = fs.readFileSync(plan.consoleLog, "utf8").trim().split(/\r?\n/).slice(-8);
    for (const line of tail) print(`    ${line}`);
  } catch {
    print("    (no console log: the launcher never ran. If this shell is sandboxed, as an AI agent's can be, run this");
    print("    command from a normal terminal: Task Scheduler runs outside the sandbox and cannot see its files.)");
  }
  process.exitCode = 1;
}

async function assemble(placeKey: string | undefined, flags: Map<string, string | true>): Promise<void> {
  const ref = flags.get("--ref");
  if (!placeKey || typeof ref !== "string") throw new Error(USAGE);
  const config = loadConfig(checkoutOf(flags));
  const print = (line: string) => console.log(line);
  if (!flags.has("--yes")) {
    process.exitCode = describeAssemble(config, placeKey, ref, print);
    return;
  }
  const wait = flags.get("--wait");
  const waitSeconds = typeof wait === "string" ? Number(wait) : undefined;
  if (waitSeconds !== undefined && !(waitSeconds > 0 && waitSeconds <= 3600)) throw new Error("--wait takes seconds, more than 0 and at most 3600");
  const expect = flags.get("--expect-stamp");
  const log = new Logger("info", false);
  log.toFile(path.join(config.checkout, ".tether", "logs", "assemble.log"));
  const { code, summary } = await runAssemble({
    config,
    placeKey,
    ref,
    log,
    print,
    waitMs: waitSeconds !== undefined ? waitSeconds * 1000 : undefined,
    allowHidden: flags.has("--allow-hidden"),
    expectStamp: typeof expect === "string" ? expect : undefined,
    forwardOnly: flags.has("--forward-only"),
  });
  if (summary) printSummary(summary, print);
  print(code === 0 ? "Assembled." : "Not assembled.");
  process.exitCode = code;
}

async function main(): Promise<void> {
  const { flags, positional } = args(process.argv.slice(2));
  const [command, sub] = positional;
  if (command === "serve") return serve(flags);
  if (command === "check") return check(flags);
  if (command === "assemble") return assemble(sub, flags);
  if (command === "service") return service(sub, flags);
  console.log(USAGE);
  if (command && command !== "help") process.exitCode = 1;
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
