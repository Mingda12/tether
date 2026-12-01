// Runs the plugin's pure Luau (Names, State) under Lune when it is installed; skipped otherwise.
// Unverified until run under Lune.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

const repo = fileURLToPath(new URL("..", import.meta.url));
const lune = spawnSync("lune", ["--version"], { encoding: "utf8", shell: process.platform === "win32" });

test("plugin Names.luau and State.luau under Lune", { skip: lune.status !== 0 ? "lune is not installed" : false }, () => {
  const run = spawnSync("lune", ["run", "test/luau/run.luau"], { cwd: repo, encoding: "utf8", shell: process.platform === "win32" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
});
