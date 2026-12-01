import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { TreeWatcher } from "../src/watch.ts";
import { sleep } from "./helpers.ts";

const TMP_ROOT = process.env.TETHER_TEST_TMP ?? path.join(os.tmpdir(), "tether-tests");

async function countHints(native: boolean, change: boolean): Promise<number> {
  fs.mkdirSync(TMP_ROOT, { recursive: true });
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, "watch-"));
  let hints = 0;
  const watcher = new TreeWatcher(dir, () => hints++, { quietMs: 20, maxWaitMs: 50, pollMs: 100, safetyMs: 60000, native });
  watcher.start();
  await sleep(150);
  hints = 0;
  if (change) fs.writeFileSync(path.join(dir, "a.luau"), "x");
  await sleep(1000);
  watcher.stop();
  return hints;
}

test("watch: with fs.watch running, a quiet tree is not rescanned; a change is", async () => {
  assert.equal(await countHints(true, false), 0);
  assert.ok((await countHints(true, true)) >= 1);
});

test("watch: without fs.watch, the poll rescans every pollMs", async () => {
  assert.ok((await countHints(false, false)) >= 5);
});
