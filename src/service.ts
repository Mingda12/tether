// `tether service install|uninstall|status`: a per-user Windows logon task that runs
// `tether serve` hidden for one checkout. Only checkouts registered this way are served.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Config } from "./config.ts";

export interface ServicePlanInput {
  /** Absolute path of the checkout's tether.json. */
  projectFile: string;
  nodePath: string;
  cliPath: string;
  /** %LOCALAPPDATA% */
  localAppData: string;
  /** DOMAIN\user the logon trigger fires for. */
  userId: string;
  /** %SystemRoot% */
  systemRoot: string;
}

export interface ServicePlan {
  id: string;
  taskName: string;
  checkoutDir: string;
  projectFile: string;
  /** %LOCALAPPDATA%\tether: the registry of installed checkouts. */
  dataDir: string;
  /** <checkout>\.tether\service: the launcher, the task XML and the PID file. */
  serviceDir: string;
  logFile: string;
  /** What the daemon's process printed: early failures (a bad config, a crash before the log opened). */
  consoleLog: string;
  pidFile: string;
  launcherPath: string;
  launcher: string;
  taskXmlPath: string;
  taskXml: string;
  /** Commands `service install` runs, in order (the start is skipped with --no-start). */
  install: string[][];
  /** Commands `service uninstall` runs after stopping the daemon by its PID file. */
  uninstall: string[][];
}

export interface ServiceRecord {
  projectFile: string;
  taskName: string;
  logFile: string;
  pidFile: string;
  installedAt: string;
}

export function defaultServiceInput(projectFile: string): ServicePlanInput {
  const localAppData =
    process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const user = process.env.USERNAME ?? os.userInfo().username;
  const domain = process.env.USERDOMAIN;
  return {
    projectFile: path.resolve(projectFile),
    nodePath: process.execPath,
    cliPath: fileURLToPath(new URL("./cli.ts", import.meta.url)),
    localAppData,
    userId: domain ? `${domain}\\${user}` : user,
    systemRoot: process.env.SystemRoot ?? "C:\\Windows",
  };
}

export function serviceDataDir(localAppData: string): string {
  return path.join(localAppData, "tether");
}

export function planService(input: ServicePlanInput): ServicePlan {
  // Plain string ops rather than `path`, so the plan reads the same on any OS (it is Windows-only)
  const projectFile = input.projectFile;
  const checkoutDir = projectFile.replace(/[\\/][^\\/]*$/, "");
  const folder = checkoutDir.split(/[\\/]/).pop() || "checkout";
  const slug = folder.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "") || "checkout";
  const hash = crypto
    .createHash("sha1")
    .update(projectFile.toLowerCase())
    .digest("hex")
    .slice(0, 8);
  const id = `${slug}-${hash}`;
  const taskName = `Tether-${id}`;
  const join = (...parts: string[]) => parts.join("\\");
  const dataDir = join(input.localAppData, "tether");
  // The task's files live in the checkout, not in %LOCALAPPDATA%: a sandboxed shell (an AI agent's) can see a
  // private copy of AppData that Task Scheduler, outside the sandbox, never sees. A checkout is real for both.
  const tetherDir = join(checkoutDir, ".tether");
  const serviceDir = join(tetherDir, "service");
  const logDir = join(tetherDir, "logs");
  const logFile = join(logDir, "service.log");
  const consoleLog = join(logDir, "service-console.log");
  const pidFile = join(serviceDir, "daemon.pid");
  const launcherPath = join(serviceDir, "launcher.vbs");
  const taskXmlPath = join(serviceDir, "task.xml");

  const vbs = (text: string) => `"${text.replace(/"/g, '""')}"`;
  const quoted = (text: string) => `"${text}"`;
  const commandLine = [
    quoted(input.nodePath),
    quoted(input.cliPath),
    "serve",
    "--quiet",
    "--project",
    quoted(checkoutDir),
    "--log-file",
    quoted(logFile),
    "--pid-file",
    quoted(pidFile),
  ].join(" ");
  // cmd /c "<command> >> <console log> 2>&1": anything the process prints before the daemon's own log opens
  // (a bad config, a missing module, a crash) lands in a file, with no window. cmd strips the outer quotes.
  const runLine = `cmd /c "${commandLine} >> ${quoted(consoleLog)} 2>&1"`;
  const launcher = [
    `' Tether: serves ${projectFile} hidden. Written by tether service install.`,
    `Set fso = CreateObject("Scripting.FileSystemObject")`,
    `Set shell = CreateObject("WScript.Shell")`,
    `If Not fso.FolderExists(${vbs(tetherDir)}) Then fso.CreateFolder ${vbs(tetherDir)}`,
    `If Not fso.FolderExists(${vbs(logDir)}) Then fso.CreateFolder ${vbs(logDir)}`,
    `Sub Note(text)`,
    `  Set f = fso.OpenTextFile(${vbs(consoleLog)}, 8, True)`,
    `  f.WriteLine Now & " launcher: " & text`,
    `  f.Close`,
    `End Sub`,
    `Note "starting the daemon"`,
    `shell.CurrentDirectory = ${vbs(checkoutDir)}`,
    `code = shell.Run(${vbs(runLine)}, 0, True)`,
    `Note "the daemon exited with code " & code`,
    `WScript.Quit code`,
    "",
  ].join("\r\n");

  const xml = (text: string) =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const wscript = join(input.systemRoot, "System32", "wscript.exe");
  const taskXml = [
    `<?xml version="1.0" encoding="UTF-16"?>`,
    `<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">`,
    `  <RegistrationInfo>`,
    `    <Description>${xml(`Tether: serves the places of ${projectFile}. Remove with tether service uninstall.`)}</Description>`,
    `  </RegistrationInfo>`,
    `  <Triggers>`,
    `    <LogonTrigger>`,
    `      <Enabled>true</Enabled>`,
    `      <UserId>${xml(input.userId)}</UserId>`,
    `    </LogonTrigger>`,
    `  </Triggers>`,
    `  <Principals>`,
    `    <Principal id="Author">`,
    `      <UserId>${xml(input.userId)}</UserId>`,
    `      <LogonType>InteractiveToken</LogonType>`,
    `      <RunLevel>LeastPrivilege</RunLevel>`,
    `    </Principal>`,
    `  </Principals>`,
    `  <Settings>`,
    `    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>`,
    `    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>`,
    `    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>`,
    `    <AllowHardTerminate>true</AllowHardTerminate>`,
    `    <StartWhenAvailable>false</StartWhenAvailable>`,
    `    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>`,
    `    <IdleSettings>`,
    `      <StopOnIdleEnd>false</StopOnIdleEnd>`,
    `      <RestartOnIdle>false</RestartOnIdle>`,
    `    </IdleSettings>`,
    `    <AllowStartOnDemand>true</AllowStartOnDemand>`,
    `    <Enabled>true</Enabled>`,
    `    <Hidden>false</Hidden>`,
    `    <RunOnlyIfIdle>false</RunOnlyIfIdle>`,
    `    <WakeToRun>false</WakeToRun>`,
    `    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>`,
    `    <Priority>7</Priority>`,
    `    <RestartOnFailure>`,
    `      <Interval>PT1M</Interval>`,
    `      <Count>3</Count>`,
    `    </RestartOnFailure>`,
    `  </Settings>`,
    `  <Actions Context="Author">`,
    `    <Exec>`,
    `      <Command>${xml(wscript)}</Command>`,
    `      <Arguments>${xml(`//B //Nologo "${launcherPath}"`)}</Arguments>`,
    `      <WorkingDirectory>${xml(checkoutDir)}</WorkingDirectory>`,
    `    </Exec>`,
    `  </Actions>`,
    `</Task>`,
    "",
  ].join("\r\n");

  return {
    id,
    taskName,
    checkoutDir,
    projectFile,
    dataDir,
    serviceDir,
    logFile,
    consoleLog,
    pidFile,
    launcherPath,
    launcher,
    taskXmlPath,
    taskXml,
    install: [
      ["schtasks", "/Create", "/TN", taskName, "/XML", taskXmlPath, "/F"],
      ["schtasks", "/Run", "/TN", taskName],
    ],
    uninstall: [
      ["schtasks", "/End", "/TN", taskName],
      ["schtasks", "/Delete", "/TN", taskName, "/F"],
    ],
  };
}

/** A command as it would be typed, for dry runs and errors. */
export function formatCommand(argv: string[]): string {
  return argv.map((arg) => (/[\s"]/.test(arg) ? `"${arg}"` : arg)).join(" ");
}

/** A Windows script file: UTF-16 LE with a BOM, so any path survives (WSH and schtasks read it). */
function writeUtf16(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]));
}

function registryPath(dataDir: string): string {
  return path.join(dataDir, "services.json");
}

export function readServiceRecords(dataDir: string): ServiceRecord[] {
  try {
    const parsed = JSON.parse(fs.readFileSync(registryPath(dataDir), "utf8"));
    return Array.isArray(parsed?.services) ? parsed.services : [];
  } catch {
    return [];
  }
}

function writeServiceRecords(dataDir: string, records: ServiceRecord[]): void {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(registryPath(dataDir), `${JSON.stringify({ services: records }, null, 2)}\n`);
}

const sameFile = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

function run(argv: string[], allowFailure = false): string {
  try {
    return execFileSync(argv[0], argv.slice(1), { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    if (allowFailure) return "";
    const stderr = (error as { stderr?: string }).stderr?.trim();
    throw new Error(`${formatCommand(argv)} failed${stderr ? `: ${stderr}` : ""}`);
  }
}

function readPid(pidFile: string): number | null {
  try {
    const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

/**
 * Whether `pid` is still the daemon that wrote `pidFile`: a stale file may name a PID Windows has
 * since given to another process, so its command line must carry this pid file.
 */
export function isOurDaemon(pid: number, markers: string | string[]): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  const commandLine = (
    process.platform === "win32"
      ? run(["powershell", "-NoProfile", "-NonInteractive", "-Command", `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`], true)
      : run(["ps", "-o", "command=", "-p", String(pid)], true)
  ).toLowerCase();
  return (Array.isArray(markers) ? markers : [markers]).every((m) => commandLine.includes(m.toLowerCase()));
}

/**
 * Takes a checkout's lock atomically (created exclusively, so two daemons starting at once cannot both win).
 * Returns null when this process holds it, or the PID of the live daemon that does. A lock left by a dead
 * process, or one whose PID now belongs to something else, is removed and taken, once.
 */
export function acquireLock(lockFile: string, cliPath: string): number | null {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return null;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const holder = lockHolder(lockFile, cliPath);
    if (holder !== null) return holder;
    try {
      if (Number(fs.readFileSync(lockFile, "utf8").trim()) === process.pid) return null;
    } catch {}
    fs.rmSync(lockFile, { force: true });
  }
  return lockHolder(lockFile, cliPath) ?? -1;
}

/**
 * The PID of a live daemon holding a checkout's lock, or null. A stale lock may name a PID Windows has since
 * given to another process, so the process must be this CLI's `serve`.
 */
export function lockHolder(lockFile: string, cliPath: string): number | null {
  let pid: number;
  try {
    pid = Number(fs.readFileSync(lockFile, "utf8").trim());
  } catch {
    return null;
  }
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
  return isOurDaemon(pid, [path.basename(cliPath), "serve"]) ? pid : null;
}

/** Prints what install does; writes and runs it unless `dryRun`. */
export function installService(
  plan: ServicePlan,
  options: { dryRun: boolean; start: boolean; print: (line: string) => void },
): void {
  const { print } = options;
  const commands = options.start ? plan.install : plan.install.slice(0, 1);
  print(`Task:     ${plan.taskName} (at logon of this user, hidden)`);
  print(`Serves:   ${plan.projectFile}`);
  print(`Log:      ${plan.logFile}`);
  print(`Console:  ${plan.consoleLog}`);
  print(`Launcher: ${plan.launcherPath}`);
  print(`Task XML: ${plan.taskXmlPath}`);

  if (options.dryRun) {
    print("");
    print(`--- ${plan.launcherPath}`);
    print(plan.launcher.trimEnd());
    print(`--- ${plan.taskXmlPath}`);
    print(plan.taskXml.trimEnd());
    print("---");
    for (const argv of commands) print(`would run: ${formatCommand(argv)}`);
    print("Dry run: nothing was written or registered.");
    return;
  }

  fs.mkdirSync(plan.serviceDir, { recursive: true });
  const ignore = path.join(path.dirname(plan.serviceDir), ".gitignore");
  if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, "*\n");
  writeUtf16(plan.launcherPath, plan.launcher);
  writeUtf16(plan.taskXmlPath, plan.taskXml);
  fs.mkdirSync(path.dirname(plan.logFile), { recursive: true });
  for (const argv of commands) run(argv);

  const records = readServiceRecords(plan.dataDir).filter((r) => !sameFile(r.projectFile, plan.projectFile));
  records.push({
    projectFile: plan.projectFile,
    taskName: plan.taskName,
    logFile: plan.logFile,
    pidFile: plan.pidFile,
    installedAt: new Date().toISOString(),
  });
  writeServiceRecords(plan.dataDir, records);
  print(options.start ? "Registered and started." : "Registered; it starts at your next logon.");
}

/** Stops the daemon by its own PID file, then removes the task and its files. */
export function uninstallService(
  plan: ServicePlan,
  options: { dryRun: boolean; print: (line: string) => void },
): void {
  const { print } = options;
  const pid = readPid(plan.pidFile);
  const stop = pid !== null && isOurDaemon(pid, plan.pidFile) ? ["taskkill", "/PID", String(pid), "/T", "/F"] : null;

  if (options.dryRun) {
    if (stop) print(`would run: ${formatCommand(stop)}`);
    for (const argv of plan.uninstall) print(`would run: ${formatCommand(argv)}`);
    print(`would remove: ${plan.launcherPath}, ${plan.taskXmlPath}, ${plan.pidFile}`);
    print("Dry run: nothing was changed.");
    return;
  }

  if (stop) run(stop, true);
  run(plan.uninstall[0], true); // not running is fine
  run(plan.uninstall[1]);
  for (const file of [plan.launcherPath, plan.taskXmlPath, plan.pidFile]) fs.rmSync(file, { force: true });
  writeServiceRecords(
    plan.dataDir,
    readServiceRecords(plan.dataDir).filter((r) => !sameFile(r.projectFile, plan.projectFile)),
  );
  print(`Removed ${plan.taskName}. The logs stay at ${plan.logFile} and ${plan.consoleLog}.`);
}

/** The Last Result schtasks reports for a task, or null. */
export function taskLastResult(taskName: string): string | null {
  const query = run(["schtasks", "/Query", "/TN", taskName, "/V", "/FO", "LIST"], true);
  return query.match(/^Last Result:\s*(.+)$/m)?.[1]?.trim() ?? null;
}

/** Polls the port range until a daemon claims `placeId`; its port, or null after `timeoutMs`. */
export async function waitForHello(ports: [number, number], placeId: number, timeoutMs: number): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    for (let port = ports[0]; port <= ports[1]; port++) {
      const hello = await probeHello(port, placeId, 300);
      if (hello?.claims) return port;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

/** Asks a port which place it serves, as the plugin does. */
export function probeHello(port: number, placeId: number, timeoutMs = 1500): Promise<any | null> {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port, path: `/tether/hello?placeId=${placeId}`, timeout: timeoutMs },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (chunk) => (body += chunk));
        res.on("end", () => {
          try {
            resolve(res.statusCode === 200 ? JSON.parse(body) : null);
          } catch {
            resolve(null);
          }
        });
      },
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

export async function serviceStatus(
  records: ServiceRecord[],
  loadConfig: (file: string) => Config | null,
  print: (line: string) => void,
): Promise<void> {
  if (records.length === 0) {
    print("No checkout is registered. Register one with: tether service install --project <checkout>");
    return;
  }
  for (const record of records) {
    const query = run(["schtasks", "/Query", "/TN", record.taskName, "/FO", "LIST"], true);
    const state = query.match(/^Status:\s*(.+)$/m)?.[1]?.trim() ?? "not registered";
    const pid = readPid(record.pidFile);
    print(`${record.taskName}: task ${state}; daemon ${pid !== null && isOurDaemon(pid, record.pidFile) ? `running (PID ${pid})` : "not running"}`);
    print(`  serves ${record.projectFile}`);
    print(`  log    ${record.logFile}`);
    const config = loadConfig(record.projectFile);
    for (const place of config?.places ?? []) {
      const key = place.key;
      let hello: any = null;
      let port = 0;
      for (port = config!.ports[0]; port <= config!.ports[1] && !hello?.claims; port++) hello = await probeHello(port, place.placeIds[0], 400);
      port--;
      const answer = !hello
        ? "not answering"
        : hello.claims
          ? hello.busy
            ? "serving, Studio connected"
            : "serving, waiting for Studio"
          : `answering for another place (${hello.place || "unguarded"})`;
      print(`  ${key}${hello ? ` port ${port}` : ""}: ${answer}`);
    }
  }
}
