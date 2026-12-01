# Tether

Two-way sync between Roblox Studio and a git checkout. Scripts and plain folders under the roots you choose
live as files on disk, in Studio Script Sync's naming. Edits on either side reach the other within a second.
A pull, merge or branch switch made while Studio is closed wins when Studio reconnects, deletions and renames
included. Tether backs up anything of Studio's before it overwrites or removes it.

It has two parts:

- **The daemon.** A small Node program, one per checkout, serving every place that checkout holds.
- **The plugin.** A Studio plugin that finds the daemon for the open place and connects without a click. It
  stays silent in every other place.

How it works, and why: [DESIGN.md](DESIGN.md).

## Requirements

- Node.js 24 or later. The daemon is TypeScript run by Node's own type stripping, so there is no build step.
- Roblox Studio.
- Windows for the logon service. The daemon itself runs anywhere Node does.

## Install

```sh
git clone <this repo> tether
cd tether
npm install
node plugin/build.mjs      # writes plugin/build/Tether.rbxmx
```

Copy `plugin/build/Tether.rbxmx` into Studio's plugins folder (`%LOCALAPPDATA%\Roblox\Plugins` on Windows) and
restart Studio. The first time it connects, Studio asks to let the plugin reach `127.0.0.1` and to modify
scripts. Allow both.

If you used Studio's own Script Sync on these roots, choose Stop Sync on each of them first. Two tools
syncing one root will fight.

## Configure a checkout

**`tether.json`** at the checkout root is shared with everyone who works on the project:

```json
{
  "tether": 1,
  "neverSync": [1000000009],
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

- **`places`**: one entry per place, keyed by any name you like.
- **`tree`**: where that place's files live in the checkout.
- **`roots`**: maps each synced Studio instance to the directory (inside `tree`) that holds it. With the config
  above, `ReplicatedStorage.Shared` lives at `src/hub/ReplicatedStorage/Shared/`.
- **`placeIds`** (optional): the places allowed to sync to that key, for example every dev's own copy.
- **`neverSync`**: places that must never sync, such as a production place.
- **`ports`** (optional, default `[34872, 34881]`) and **`eol`** (`"lf"` or `"crlf"`, default `"lf"`) are the
  other settings.

**`tether.local.json`** sits next to it and belongs to one checkout. Never commit it: add it to `.gitignore`.

```json
{ "places": { "hub": [1000000001] } }
```

A daemon claims only the places listed here. Without this file a checkout claims nothing, so one dev's
daemon never answers for another dev's place.

Check the setup:

```sh
node src/cli.ts check --project <checkout>
```

It validates both files, warns if git does not ignore `tether.local.json`, and lists what each root holds on
disk.

## Run it

```sh
node src/cli.ts serve --project <checkout>        # in a terminal, for a try-out
node src/cli.ts service install --project <checkout> --dry-run
node src/cli.ts service install --project <checkout>
node src/cli.ts service status
node src/cli.ts service uninstall --project <checkout>
```

`service install` registers a per-user Windows logon task (`schtasks`, no admin rights). The task starts the
daemon hidden at logon, and only checkouts registered this way ever run. Install then waits until the daemon
answers, and if it doesn't, prints why. The task's files stay in the checkout's `.tether/`:
`service/launcher.vbs` and `service/task.xml`, the daemon's log `logs/service.log`, and `logs/service-console.log`
for anything printed before that log opens.

Run `service install` from a normal terminal. A sandboxed shell, such as an AI agent's, may keep files where Task
Scheduler cannot see them.

When you then open a listed place in Studio, the plugin connects by itself. Its toolbar button shows the status
window, which never opens on its own.

## Assemble into a place that never syncs

A place that must only ever hold reviewed code (a team's live place) is listed in `neverSync` and never syncs.
`tether assemble` writes one commit into it, one way:

```json
"hub": {
  "assembleInto": [1000000009],
  "assembleStamp": { "instance": "ServerScriptService", "attribute": "AssembledCommit" },
  ...
}
```

```sh
node src/cli.ts assemble hub --ref origin/main                 # prints the plan
node src/cli.ts assemble hub --ref origin/main --yes --forward-only
```

With `--yes` it holds a single-use ticket for up to ten minutes. Open the place in Studio and the plugin connects
for that one assemble. The place then holds exactly the commit's tree:

- Studio-only scripts are backed up and removed, and non-synced content is quarantined.
- Every script is verified against the commit, and the commit id is stamped on the configured attribute.
- If anything fails (a mismatch, a failed op, a dropped connection), the plugin takes back what it applied; a restore step that fails is counted and reported.
- Ctrl+Z is not the way back from a finished assemble: in a Team Create place it leaves the script sources as assembled. To go back, assemble the earlier commit without `--forward-only`; what the assemble removed stays in the backup folder and `ServerStorage.TetherQuarantine`.
- `--forward-only` refuses to move the place backwards or sideways from the commit it was stamped with.
- `--expect-stamp <commit>` refuses unless the place holds that commit.

The working tree is never touched, and nothing is written to disk but backups.

An assemble edits the open place only: save or publish it afterwards to keep it. Assembling needs the current
plugin build, so after updating Tether, rebuild `plugin/build/Tether.rbxmx` and reinstall it. An older plugin is
refused before anything is applied. Details: DESIGN.md § 14.

## On disk

| File | Studio |
|---|---|
| `X.luau` | ModuleScript |
| `X.server.luau` / `X.client.luau` / `X.legacy.luau` / `X.plugin.luau` | Script with that RunContext |
| `X.local.luau` | LocalScript |
| `X/init[.suffix].luau` | that script, with `X/`'s other entries as its children |
| `X/` | Folder |

- Only Scripts, LocalScripts, ModuleScripts and plain Folders sync. Everything else in Studio is left alone,
  including parts, values, UI and packages, even inside a synced folder.
- Non-script files on disk (`README.md`, `.gitkeep`) are never touched.
- A folder Tether leaves empty gets a `.gitkeep` with Tether's own text. Tether removes that file once the folder
  holds something. A `.gitkeep` you wrote yourself is never touched.

## Safety

- **Backups.** Before Tether overwrites or removes a script in Studio, Studio's version goes to
  `.tether/backup/`. When both sides changed the same script, the file on disk wins and Studio's version goes to
  `.tether/conflicts/`, with a notice in Studio's Output and in the status window. `.tether/` ignores itself in
  git.
- **Studio edits made while the daemon was down** are kept wherever the file did not change meanwhile.
- **Instances with non-synced content.** An instance holding things Tether does not sync is never destroyed.
  When git deletes it, it moves to `ServerStorage.TetherQuarantine`.
- **Names that cannot be files** (duplicate sibling names, characters Windows forbids) freeze until renamed.
  Neither side changes, and a warning says why.
- **Locked files.** A file another program holds locked waits on its own: everything else syncs, Studio keeps
  its version, and Tether retries on a backoff.
- **Where the daemon listens.** It binds `127.0.0.1` only, refuses browser requests and foreign `Host` headers,
  and logs every refusal.

## Limits

- Disk wins every conflict.
- A git rename is recognised only when the renamed file's content is unique.
- Properties other than `Name`, `Source` and `RunContext` do not sync. That includes `Enabled`, attributes and tags.
- `.tether/backup` keeps 14 days of backups. `.tether/conflicts` is never pruned: delete what you no longer need.
- Two machines syncing one place over Team Create is not supported: keep one syncer per place.
- The rest is listed in DESIGN.md § Known limits.

## Development

```sh
npm test             # codec, reconcile and merge cases, integration against a simulated Studio, a random soak
npm run typecheck
npm run lint:plugin  # StyLua parse and format check of the Luau
```

The plugin's logic is mirrored in `test/fakeStudio.ts`, which the integration tests drive over a real socket.
`test/luau/run.luau` runs the plugin's pure modules under [Lune](https://github.com/lune-org/lune) when it is
installed.

## Licence

[MIT](LICENSE).
