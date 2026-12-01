// The logon task's launcher, run for real with cscript (Windows only), against a stand-in for the daemon.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { planService } from "../src/service.ts";

const TMP_ROOT = process.env.TETHER_TEST_TMP ?? path.join(os.tmpdir(), "tether-tests");

function plan(checkout: string, cliPath: string) {
  return planService({
    projectFile: path.join(checkout, "tether.json"),
    nodePath: process.execPath,
    cliPath,
    localAppData: path.join(checkout, "appdata"),
    userId: "DOMAIN\\someone",
    systemRoot: process.env.SystemRoot ?? "C:\\Windows",
  });
}

test("service: the task's files live in the checkout, never in %LOCALAPPDATA%", () => {
  const p = plan("C:\\work\\my game", "C:\\tools\\tether\\src\\cli.ts");
  for (const file of [p.launcherPath, p.taskXmlPath, p.pidFile, p.logFile, p.consoleLog]) {
    assert.ok(file.startsWith("C:\\work\\my game\\.tether\\"), file);
  }
  assert.match(p.taskXml, /my game\\\.tether\\service\\launcher\.vbs/);
  assert.match(p.launcher, /cmd \/c/);
  assert.match(p.launcher, /--quiet/);
});

test(
  "service: the launcher logs its start, everything the process prints, and its exit code, from a path with spaces",
  { skip: process.platform !== "win32" ? "the launcher is a Windows script" : false },
  () => {
    fs.mkdirSync(TMP_ROOT, { recursive: true });
    const checkout = fs.mkdtempSync(path.join(TMP_ROOT, "svc with space-"));
    const stand = path.join(checkout, "stand in daemon.js");
    fs.writeFileSync(stand, `console.error("early failure: " + process.argv.slice(2).join(" ")); process.exit(3);\n`);
    const p = plan(checkout, stand);
    fs.mkdirSync(path.dirname(p.launcherPath), { recursive: true });
    // As installService writes it: UTF-16 LE with a BOM
    fs.writeFileSync(p.launcherPath, Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(p.launcher, "utf16le")]));
    const run = spawnSync("cscript.exe", ["//Nologo", p.launcherPath], { encoding: "utf8", timeout: 30000 });
    assert.equal(run.status, 3, run.stdout + run.stderr);
    const log = fs.readFileSync(p.consoleLog, "utf8");
    assert.match(log, /launcher: starting the daemon/);
    assert.match(log, /early failure: serve --quiet --project .*svc with space-/);
    assert.match(log, /launcher: the daemon exited with code 3/);
  },
);
