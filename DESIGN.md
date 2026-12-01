# Tether — design

Two-way sync between Roblox Studio and a git checkout, for anyone who keeps a place's scripts in git: one dev
or a team, one place or several.
A daemon per checkout (Node 24, TypeScript run by Node's own type stripping, one dependency: `ws`) and a
plain Studio plugin (Luau). This document is the architecture, the protocol and the rules; the code follows it.

## 1. The model in one paragraph

Both sides hold a tree of **nodes**: scripts and plain folders under a few configured **roots**. Everything
converges through one pure function, `reconcile(disk, image)`, where `image` is the daemon's picture of what
Studio holds. Disk is authoritative in that function: whatever it returns makes Studio equal to disk. Studio's
own changes reach disk *before* reconcile runs, as **records** (the node's state now plus the state it was last
agreed at), applied with compare-and-set against the files. A record whose base no longer matches the file is
a conflict: disk wins, the Studio version is copied to `.tether/conflicts/`. Each side compares its current
state with its last agreed state, so an applied change is never seen again as a change: echoes are empty diffs,
with no flags and no timers. Each side does all of its work in one ordered loop.

## 2. Decisions

| Topic | Decision | Why |
|---|---|---|
| Convergence | One reconcile function for connect, live disk edits, conflicts and recovery | Connect, live edits and recovery are one path, safe because Studio's changes are applied first |
| Studio → disk | State-carrying records `{id, base, now}`, folded per instance, compare-and-set against the file | A change carries its base, so a stale one is a conflict, never a silent overwrite |
| Disk → Studio | `apply{opId, ops}`, results per op in one `applied` reply | One reply per batch carries every op's result with fewer messages |
| Identity | ids per side: plugin mints `s<n>`, daemon mints `d<session>.<n>`; both live in the plugin's instance map | Each side mints its own ids, so a Studio-made instance costs no round trip |
| Hashes | Only the daemon hashes (sha1 of the LF-normalised source). The plugin keeps the agreed *source* string and the hash the daemon told it | No hash code in Luau; a base whose hash is unknown carries its source instead |
| Connect | A three-way merge, not a blind "disk wins": the plugin's baseline is the state it last agreed with a daemon, or the state it observed at place load. Studio's changes since that baseline win where the file still equals the baseline; everywhere else disk wins | Only edits Studio provably made after the place opened beat disk; a stale place (closed without saving, older version restored) has none, so git wins, deletions and renames included |
| Renames from git | A Studio-only node and a disk-only node with the same subtree signature (kind, hash, children; not its own name), unique on both sides, are a move | Folders too, so a renamed folder keeps its instance and any packages inside it |
| Script kinds | Studio Script Sync's naming exactly: `.luau` ModuleScript, `.server`/`.client`/`.legacy`/`.plugin.luau` Script with that RunContext, `.local.luau` LocalScript | `.client.luau` is a Script with RunContext Client, not a LocalScript, so a tree Script Sync wrote reads back the same |
| Echo rule | "drop any event equal to known state", applied as state comparison on both sides | No global flag, time window or per-instance pause |
| Live conflicts | Disk wins, both on connect and live; the Studio loser goes to `.tether/conflicts/` with a notice | Two compare-and-set rejections would deadlock, so one side wins, and disk is the side git can explain |
| Watcher | `fs.watch` (recursive, one handle on the tree root) as a hint; a rescan every 2 s only while fs.watch is not running, else every 30 s as a safety net; either one only marks the place dirty; the scan is the truth | No per-folder handles (they fail with EPERM on rename), no event types to interpret, no inode-0 cases |
| Git in progress | A rescan waits while `.git/index.lock` exists (max 10 s) | A 200-file checkout lands as one batch, never half a checkout |
| Undo | Each applied batch is one ChangeHistory waypoint; undoing a Tether change in Studio is a Studio edit and syncs back to disk | An undo is an ordinary Studio edit |
| Security | Binds 127.0.0.1; refuses any request with an `Origin` header (browsers always send one on WebSockets, Studio does not) or a `Host` other than this machine (DNS rebinding), and logs every refusal with its reason; every name in a record is re-validated before it becomes a path | A local sync daemon is a file-write API |

## 3. Layout and naming (the codec)

A place's tree is `<checkout>/<tree>/`; each root lives in a configured directory of that tree. Inside it:

| Disk | Studio |
|---|---|
| `X.luau` | ModuleScript `X` |
| `X.server.luau` / `X.client.luau` / `X.legacy.luau` / `X.plugin.luau` | Script `X`, RunContext Server / Client / Legacy / Plugin |
| `X.local.luau` | LocalScript `X` |
| `X/` with `init[.suffix].luau` | that script, with `X/`'s other entries as children |
| `X/` without an init file | Folder `X` |
| `.lua` | read as `.luau`; Tether never writes `.lua` |

- **Synced:** Folder, Script, LocalScript, ModuleScript, except an instance with a `PackageLink` child (a package).
  Everything else is **foreign** and never touched; a synced node that holds foreign descendants is never
  destroyed by Tether (it is quarantined instead, §7).
- **Non-script files** (`.gitkeep`, `README.md`, dotfiles) are never read, written or deleted. A directory
  holding only such files is **optional**: it pairs with a Studio Folder of that name if one exists and creates
  none (Script Sync's `.gitkeep` behaviour). A Studio Folder with no synced scripts under it but foreign content
  (a folder of packages git cannot carry) is likewise left alone when disk lacks it.
- **Unsyncable names freeze**, with a warning, until renamed: Windows-invalid characters (DEL included) or
  reserved names, more than 100 bytes, trailing dot or space, a leading `.`, `init`, a ModuleScript whose name
  ends in a kind suffix (`Foo.server` would read back as a Script), the temp prefix `~tether-`, and **duplicate
  siblings** (compared case-insensitively, since NTFS is). The rule is a round trip: a name syncs only if
  encoding and decoding it gives the same name and kind. Freezing means neither side moves: the file stays where
  it was, the daemon's image keeps the instance as last agreed (so nothing is recreated from the old file), the
  plugin keeps its agreed state and does not resend the frozen state, and renaming the instance to a valid,
  unique name resumes from there. On disk, two entries that decode to one name (`Foo.luau` and `Foo/`) are
  left alone the same way.
- **Folders made in Studio** get a `.gitkeep`, so git carries an empty one to other checkouts.
- **Source:** a UTF-8 BOM is dropped, CRLF becomes LF; that text is what Studio holds and what is hashed. A file
  rewritten by Tether keeps its own line endings; a new file gets `eol` from the config (default `lf`). A git
  checkout that flips line endings is therefore not a change.
- **Shape:** a script gets the `X/init.*.luau` form when it gains a synced child and keeps it afterwards
  (no churn back to a leaf file). A root missing on disk is never treated as "delete everything": that root is
  skipped with a warning until it exists.

## 4. Config: `tether.json` at the checkout root

```json
{
  "tether": 1,
  "ports": [34872, 34881],
  "eol": "lf",
  "neverSync": [111111111, 222222222],
  "places": {
    "hub": {
      "placeIds": [1000000001, 1000000002],
      "tree": "src/hub",
      "roots": {
        "ServerScriptService.Server": "ServerScriptService",
        "ReplicatedStorage.Shared": "ReplicatedStorage",
        "StarterPlayer.StarterPlayerScripts.Client": "StarterPlayerScripts"
      }
    }
  }
}
```

- Place keys (`hub` above) and roots are the project's own choice; nothing is built in. `roots` maps a root's
  Studio path to the directory (inside `tree`) that holds it: the directory Script Sync's "Sync with Directory"
  would be given, so a tree Script Sync wrote reads the same.
- `placeIds` (optional) lists the places that may sync to that key, for instance every dev's own copy: it is an
  allow-list, never what a daemon claims. Places that must never sync (a production place) go in `neverSync`;
  a place id in both is a config error, as is one id under two keys, two roots resolving to one entry, or a root
  inside another root.
- **`tether.local.json`** (gitignored, one per checkout) is what a daemon claims: `{ "places": { "hub":
  [1000000001] } }`. Each id must be in that key's `placeIds` when there is a list, and never in `neverSync`. Without the file a checkout claims nothing (the daemon logs it; `check` says so and
  warns when git does not ignore the file). So one dev's daemon never answers for another dev's place, even with
  both places open on one machine.
- `ports` is the range the daemon binds (first free). The plugin always probes 34872–34881, so `ports` must lie
  inside it. One daemon serves every place of its checkout on one port.
- `.tether/` (backups, conflicts, logs, lock) is created with its own `.gitignore` of `*`, so no repo change is
  needed.

## 5. Discovery, guard and sessions

- `GET /tether/hello?placeId=N` answers `{app:"tether", protocol, version, checkout, claims, place, roots, busy}`.
  `claims` is true only when `N` is in `tether.local.json` and not in `neverSync`.
- The plugin runs only in the Edit DataModel (`RunService:IsEdit()`), waits for `game.Loaded` and a non-zero
  `PlaceId`, asks `127.0.0.1` on the last good port alone first, then the other nine at once, and connects only to
  a daemon that claims the place. If two daemons claim it (two checkouts listing one place), it connects to
  neither and says so in its widget. Nothing found, or a connect that fails: it says nothing and tries again with
  backoff (5 s up to 60 s), reset only once a session reached `connected`. Every probe is a localhost request
  under Studio's per-plugin HTTP limit, which Rojo and the Studio MCP share, so a place no daemon claims costs
  about ten requests a minute.
- When `PlaceId` changes (a publish, Save As), the plugin stops the session, drops its tracker and discovers
  again for the new place.
- `ws://127.0.0.1:<port>/tether/ws?place=<key>&placeId=N` — the guard is checked again at upgrade. One live
  session per place: a second connection is refused as busy unless the first has missed its pongs (15 s).
- A **session** is one WebSocket connection. Every message carries `session` and a per-direction `seq`; a gap or a
  stale session closes the socket, and the reconnect recovers everything (§9).

## 6. Protocol

JSON text frames, protocol 2 (each side refuses another version at `welcome`). A message over 128 KB (counted in
bytes) is split into `frag{fid,i,n,d}` pieces and reassembled by the receiver (Studio's WebSocket limits are not
documented; this keeps every frame small). The plugin closes a session that has not pinged for 20 s.

**Daemon → plugin**

| Message | Fields | Meaning |
|---|---|---|
| `welcome` | `session, place, protocol, roots:[{key, path:[...], container:[...]}]`; assemble adds `mode:"assemble", commit, checkout, stamp:{instance:[...], attribute}\|null` | first message; tells the plugin what to track |
| `connected` | `hashes:{id:hash}, results:[RecordResult], warnings, conflicts` | connect done; the plugin's agreed state becomes the snapshot it sent |
| `apply` | `opId, ops:[Op]` | change Studio, in order |
| `changesAck` | `batch, results:[RecordResult]` | outcome of a `changes` batch |
| `resync` | — | send a fresh `snapshot` (after a failed op) |
| `status` | `warnings:[string]` | what is not syncing right now (blocked names, missing roots); sent when the list changes |
| `notice` | `level, text` | a one-off event for the widget and Output (a conflict, a quarantine) |
| `ping` | — | heartbeat every 5 s (assemble too) |
| `report` | — | assemble: send every synced script now, for verification |
| `stamp` | `path:[...], attribute, value` | assemble: set the stamp attribute |
| `done` | `ok, reason, summary` | assemble: finish; commit the undo recording when `ok`, else cancel it |

`Op` is one of: `create{id, parentId|container, name, kind, source?, hash?}`, `move{id, parentId, name}`,
`setSource{id, source, hash, base}`, `setKind{id, kind, source?, hash?}`, `delete{id}`, `quarantine{id}`.

**Plugin → daemon**

| Message | Fields | Meaning |
|---|---|---|
| `connect` / `snapshot` | `nodes:[Node], records:[Record]`; an assemble `connect` adds `mode:"assemble", undo:boolean, stamp:string\|null, stampHolder:boolean` and has no records | the synced roots now, plus Studio's changes since its baseline. The daemon sends an assemble no op unless `mode` and `undo` are both set |
| `changes` | `batch, records:[Record]` | live Studio changes; one batch in flight at a time |
| `applied` | `opId, results:[{ok, err?, lost?, lostBelow?, quarantined?}]` | per-op results; `lost` is a Studio source the op overwrote that the daemon did not know; `lostBelow` is `[{path, source}]` for unsent edits of descendants a delete or quarantine took out of sync |
| `pong` | — | heartbeat reply |
| `report` | `nodes:[Node], hidden:[string]` | assemble: every synced script, and the full names of scripts inside non-synced instances in the roots |
| `stamped` | `ok, err?` | assemble: the stamp was set |
| `committed` / `cancelled` | `cancelled`: `failed?` (restore steps that errored) | assemble: Studio finished its undo recording; the CLI claims success only after `committed`, and "undone" only after `cancelled` |

`Node = {id, parentId|null, root?, name, kind, source?, foreign, blocked?}`.
`Record = {id, base:{path, kind, hash?|source?}|null, now:{path, parentId, name, kind, source?, foreign, blocked?}|null}`
— `base` null is a creation, `now` null a removal. `RecordResult = {id, ok, hash?, conflict?, retry?, frozen?}`.

## 7. Flows

**Connect.** Daemon: `welcome`. Plugin: tracks the roots (its baseline exists already if it remembered this
place's roots from an earlier session; otherwise it is taken now) and sends `connect{nodes, records}`. Daemon,
in its loop: (1) waits out `.git/index.lock`, scans; (2) applies the records to disk with compare-and-set
(§8); (3) sets its image to `nodes`; (4) rescans; (5) `reconcile(disk, image)` → ops, backing up every Studio
source an op will overwrite or remove into `.tether/backup/<stamp>-<place>/`; (6) sends `connected`, then the
ops as `apply` batches of at most 200 ops. The image is updated optimistically as ops are sent.

**Reconcile** (pure, `src/reconcile.ts`). Walk each root top-down pairing children by case-insensitive name;
skip blocked names on both sides. A pair with a different kind → `setKind` (keeps children, attributes, tags);
a script pair with a different hash → `setSource`; a case-only name difference → `move`. Unpaired nodes are
collected (topmost only) across all roots; a unique signature match is a `move`, then paired recursively.
Remaining disk-only → `create` top-down; remaining Studio-only → `delete`, or `quarantine` when its subtree holds
foreign content, or nothing when it is a foreign-only folder. Order: creates and moves by target depth, then
`setKind`, `setSource`, then deletes.

**Live disk → Studio.** A hint (fs.watch, or the poll: every 2 s while fs.watch is not running, every 30 s while it
is) marks the place dirty; 100 ms after the last hint
(at most 1 s) the loop rescans — only files whose mtime or size changed are re-read — and runs reconcile against
the image. A git checkout of 200 files is one scan, one reconcile, one `apply` batch.

**Live Studio → disk.** A tracked instance's `Changed`, each root's own `DescendantAdded`/`DescendantRemoving`, its
container's `ChildAdded`/`ChildRemoved` (a root appearing or leaving) and `TextDocumentDidChange` only schedule a
flush. The flush (debounced: 0.3 s after the last change, never while an op is half-applied)
walks the roots, compares every instance with its agreed state (string compares; cheap for hundreds of scripts,
and no per-instance dirty bookkeeping to get wrong) and sends only real differences as one `changes` batch; the next waits for its `changesAck`. A paste of 300 instances is one batch. The daemon (loop):
rescans first, so disk changes that happened earlier are earlier; applies the records (§8); updates the image
from every record that is not `retry`; acks; then reconciles, which emits whatever restores Studio after a
conflict.

**Applying records to disk** (`src/merge.ts`, planned purely over a disk model, then executed). All bases are
resolved against the disk as scanned before anything moves. Order: moves and creates by new depth (a parent
before its children), then kind and source changes, then removals deepest first. A removal deletes only the
node's own file, and its directory only when nothing else is left in it (`.gitkeep` and other files stay). If a
target name is held by a node that leaves in the same batch (a swap, or delete-and-recreate), that node first
steps aside to a `~tether-<n>` name. A record whose parent did not land is rejected with it.

**Plugin apply worker.** One coroutine takes every incoming message in arrival order (`apply`, `changesAck`,
`connected`, `resync`); handlers never run concurrently. Per op: resolve the id; if the instance's current
state differs from its agreed state and from the op's target, its current source goes back as `lost`; apply;
set agreed to the target; bump the instance's epoch. A `delete` whose instance holds foreign content is
quarantined instead, whatever the daemon thought. Quarantine moves the instance to
`ServerStorage.TetherQuarantine` with a `TetherPath` attribute. Source is set with
`ScriptEditorService:UpdateSourceAsync` when the script is open in an editor, else through `.Source`;
current source is read with `GetEditorSource` when open.

## 8. Echo and conflict rules

- **Agreed state** = the daemon's image of that instance: set by `connected` (the snapshot sent), by an applied
  op (its target), and by a `changesAck` result (the record sent), the last only when the instance's epoch has
  not moved since the record was built (an op applied in between is newer).
- **Echo:** an instance equal to its agreed state sends nothing; a file equal to the daemon's last scan or write
  produces no op. Nothing is suppressed by time.
- **Compare-and-set on disk:** a record's base must match the file found at the base path (kind and hash), and a
  creation's target name must be free. A record whose new state already equals the file is accepted as a no-op,
  not a conflict.
- **Conflict:** disk wins. The record's Studio source goes to `.tether/conflicts/<stamp>-<place>/<path>` (skipped
  when that content was already saved this session), a `notice` names it, and the image takes the record's
  state so reconcile restores Studio to the file. A plugin op that finds a dirty instance applies anyway and
  returns `lost`, which the daemon saves the same way.
- **Retry:** a file system error (a locked file) is not a conflict: the record comes back `retry`, the plugin
  keeps the instance dirty (its agreed state untouched, at connect too) and holds that record back for 2 s,
  doubling to 30 s while it fails, while every other change still goes at once; the image keeps the record at
  its base, so nothing is reverted. Every other record in the batch is written, the connect completes, and the
  path is logged once when it fails and once when it is written.
- **Frozen:** a record whose name is blocked comes back `frozen` (§3); neither side's agreed state moves.
- **Resync window:** between a `resync` and its snapshot the daemon sends no ops (they would land after the
  snapshot and be sent again), and a `changesAck` for a batch the snapshot folded in is ignored.

## 9. Failure handling

| Failure | What happens |
|---|---|
| Disconnect mid-apply | The plugin finishes the op in hand, drops the rest (they belong to a dead session), keeps its agreed state per op. Reconnect = connect: Studio's unsent changes are records, the unapplied ops are recomputed by reconcile |
| An op fails in Studio | `applied` carries `ok:false`; the daemon's image is now wrong, so it sends `resync`; the plugin flushes its records and sends a `snapshot`, handled as a connect. Repeated failures back off and raise a notice |
| Daemon restarts | Nothing is persisted but backups and logs. The plugin reconnects with backoff and connects; its records carry their bases, so Studio edits made while the daemon was down win wherever the file did not change |
| Studio closed without saving / old version restored | The plugin's baseline is the stale place itself, so there are no records: disk wins everywhere, Studio's side backed up first |
| Git checkout of 200 files | `index.lock` deferral, one scan, one reconcile, `apply` batches of ≤ 200 ops in one ChangeHistory waypoint each |
| Large Studio paste | One `changes` batch, fragmented if large; one disk plan |
| A file locked by another program | `retry` (§8) |
| A protocol gap (seq/session mismatch) or a malformed message | Socket closed; reconnect and connect |
| Two Studios on one place, one machine | The second is refused as busy |
| Two checkouts claiming one place | The plugin connects to neither and shows both |

## 10. Running it

- `tether serve [--project <dir>]` — the daemon for one checkout; refuses to start if `.tether/daemon.lock` names
  a live daemon.
- `tether check [--project <dir>]` — validates the config and prints what each root scans to.
- `tether service install|uninstall|status --project <dir> [--dry-run] [--no-start]` — a per-user logon task
  (schtasks, no admin) that runs `serve --quiet` hidden through a `wscript` launcher. The launcher, the task XML,
  the PID file and both logs are in the checkout's `.tether/`, never in %LOCALAPPDATA%: a sandboxed shell can see
  a private copy of AppData that Task Scheduler never sees. The launcher notes its start and the daemon's exit code in `logs/service-console.log` and
  runs the daemon through `cmd /c ... >> service-console.log 2>&1`, so a failure before the daemon's log opens is
  on disk. `install` waits up to 15 s for the daemon to answer and otherwise prints the task's result and the
  console log. A registry of installed checkouts stays in `%LOCALAPPDATA%\tether\services.json` for `status`.
  Uninstall stops the daemon only after checking that the PID's command line names this checkout's pid file.
  Only registered checkouts run at logon.

## 11. Setup and tests

One-time, per dev: `npm install` in this repo; `node plugin/build.mjs` and copy `plugin/build/Tether.rbxmx` into
`%LOCALAPPDATA%\Roblox\Plugins`; add `tether.json` to the checkout and this dev's own `tether.local.json`, listed in
`.gitignore` (§4); `node src/cli.ts check --project <checkout>`;
`node src/cli.ts service install --project <checkout>`; in Studio, stop Script Sync on the roots, then allow the
plugin's HTTP access to localhost and its script-injection permission when Studio first asks.

Tests (`npm test`, Node's own runner): the codec against `test/names.json` (the table the plugin's `Names.luau`
mirrors); table-driven reconcile and record-merge cases on real temp trees; integration tests of the real daemon
against `test/fakeStudio.ts` over a real socket; a seeded random soak of both sides at once. `fakeStudio.ts`
ports the plugin's Tracker, State, Applier and Session logic line for line, with the plugin's timing (its flush
delay and pending flush, close-and-reconnect on a protocol error, the 2 s retry). `test/review.test.ts` holds
regression cases (locked files, resync windows, frozen names, the guard, locks, pruning). `test/luau/run.luau` runs the plugin's pure `Names` and `State` under Lune against the
same tables; `test/luau.test.ts` runs it when `lune` is on the PATH and skips otherwise. The Lune harness is
unverified: StyLua only checks the Luau parses.

## 12. Known limits

- Disk wins every conflict, including a Studio edit typed while a disk change was in flight.
- Moves from git are detected only by a unique content signature: two identical files renamed in one commit
  become a delete and a create (a deleted instance with non-synced content is quarantined, never destroyed).
- A root renamed or deleted in Studio is recreated from disk; a renamed root instance stays behind, unsynced.
- The plugin asks the last good port alone first, so a second checkout claiming the same place is noticed only
  when that port stops answering.
- The compare-and-set on disk reads a file and then writes it; an editor writing in that gap of microseconds
  loses to Tether.
- Every flush walks all roots; fine for hundreds of scripts, untested at tens of thousands.
- The daemon rescans the whole tree on every hint (measured: about 120 ms for 500 files, 480 ms for 2,000); a Studio
  batch reuses the disk image its own writes kept true, so it costs one scan, not two (a failed write rescans).
- An op on an instance the user has just removed fails, and the daemon resyncs 0.3 s later; only a run of 20
  resyncs in a minute backs off (to 10 s). A lower threshold leaves the image wrong long enough to
  duplicate instances.
- `.tether/backup` entries older than 14 days are pruned at start (each logged); `.tether/conflicts` is never
  pruned. The service log rotates past 1 MB, two files at most.
- Only `Name`, `Source` and `RunContext` sync: `Enabled`, attributes and tags never reach disk (a class change in
  Studio keeps them).
- Studio's WebSocket frame limit is undocumented; messages are split at 128 KB.
- Team Create with two machines syncing one place is not handled: keep one syncer per place.
- In a Team Create place, Ctrl+Z does not take back a `Source` that Tether wrote;
  structural changes do undo. Live sync is unaffected (disk stays the truth), but an undo there is partial.

## 13. Out of scope

Properties other than `Name`, `Source` and `RunContext`; attributes and tags (kept across `setKind`, never
synced); scripts outside the roots or under a foreign instance; packages' content; Team Create with two machines
syncing one place (keep one syncer per place); `.meta.json`/`.model.json`; Linux/macOS service
registration (the daemon itself is portable); running alongside Studio's own Script Sync on the same roots
(stop Script Sync on them first); playtest DataModels (the plugin is idle there).

## 14. Assemble: a ref into a place that never syncs

`tether assemble <placeKey> --ref <ref> [--yes] [--wait <s>] [--expect-stamp <commit|none>] [--forward-only]` writes
one commit's tree, one way, into a place that never syncs (a team's live place, built only from reviewed commits).

- **Config.** `places.<key>.assembleInto: [ids]` names the places that key's tree may be written into; each must be
  in `neverSync` and not in `placeIds`. `places.<key>.assembleStamp: { "instance": "ServerScriptService",
  "attribute": "AssembledCommit" }` (optional, outside every root) is where the full commit id is stamped.
- **The tree.** The ref must name a commit. Its `tree` comes straight from git's objects (`ls-tree` + `cat-file
  --batch`) into `.tether/assemble/<commit>/`, removed afterwards; the working tree and the index are never read or
  touched. A missing root or any blocked name (duplicates, names a file cannot hold, two init files) refuses.
- **Without `--yes`** it prints the plan (commit, target places, script count, stamp) and exits.
- **The ticket.** With `--yes` the command opens its own server on a free port of the range and holds a ticket:
  only an `assembleInto` place, only one connection, only until it expires (10 min, `--wait`). Its hello claims
  that place with `mode: "assemble"`; every other place, a second Studio, an expired or used ticket is refused
  and logged. The sync daemon never claims a never-sync place, so this is the only way such a place connects.
  It says "open place <id> in Studio"; a place already open finds it on its next probe (up to a minute).
- **The session is one way.** The plugin uses a throwaway tracker: no baseline, no remembered roots, no records,
  no changes; anything Studio sends besides the expected replies is ignored. The daemon runs the stale-place
  reconcile against the tree: git wins everywhere, renames stay moves, Studio-only scripts inside the roots are
  backed up to `.tether/backup/<stamp>-assemble-<key>/` and removed, instances holding non-synced content are
  quarantined. Nothing outside the roots is touched but the stamp; nothing on disk is written but the backup.
- **Verify, stamp, close.** After the ops, the plugin reports every synced script it holds; each must match the
  tree's kind and source hash, with nothing extra (a blocked name left in Studio counts as a mismatch). Then the
  stamp is set, and `done` closes the session. The plugin records the whole assemble as one ChangeHistory
  waypoint and journals each change's inverse: committed on success; on a mismatch, a failed op or a dropped
  connection it cancels the recording and replays the journal in reverse. Cancel alone is not enough: in a
  Team Create place neither Cancel nor Ctrl+Z takes back the plugin's `Source` writes, so Ctrl+Z
  after a finished assemble half-undoes it; the way back is assembling the earlier commit without `--forward-only` (scripts only; removed and quarantined content stays in the backup and `TetherQuarantine`). A restore step that fails is counted: Studio answers `cancelled` with `failed`, and the CLI then says to check the place instead of "took back". The
  daemon gives no op to a plugin that has not opened that recording (or does not say it is assembling: protocol
  2), says "undone" only when Studio answers `cancelled`, and reports success only when it answers `committed`
  (else exit 1 after 10 s). Scripts inside non-synced instances in the roots are mismatches (`--allow-hidden`:
  warnings); names that cannot sync inside Studio's roots, or a missing stamp holder, refuse before any op.
- **It edits only the open place.** Save or publish the place afterwards to keep the result; the plugin must be
  the current build (rebuild `plugin/build/Tether.rbxmx` and reinstall it after updating Tether).
- **Never backwards.** `--expect-stamp <commit>` refuses unless the place's current stamp starts with it
  (`none`: unstamped); `--forward-only` refuses unless the stamp is empty, the commit itself or its ancestor.
  Both refuse before any op, from the stamp the plugin reads at connect.
- **Output.** Written, moved, removed (backed up), quarantined, verified N/N, the stamp and the backup path; exit 0
  only when everything verified (and the stamp was set when one is configured).
