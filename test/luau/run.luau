-- Runs the plugin's pure modules (Names, State) under Lune, against the table the daemon's codec tests use.
-- `lune run test/luau/run.luau` from the repo root; test/luau.test.ts runs it when Lune is installed.

local fs = require("@lune/fs")
local process = require("@lune/process")
local serde = require("@lune/serde")

local Names = require("../../plugin/src/Tether/Names")
local State = require("../../plugin/src/Tether/State")

local failures = 0
local function check(ok: boolean, message: string)
	if not ok then
		failures += 1
		print("FAIL " .. message)
	end
end

local tableFile = serde.decode("json", fs.readFile("test/names.json"))

for _, row in tableFile.names do
	local name, kind, syncs = row[1], row[2], row[3]
	local problem = Names.problem(name, kind)
	check((problem == nil) == syncs, `{name} as {kind}: {problem}`)
end

for _, row in tableFile.files do
	local file, name, kind = row[1], row[2], row[3]
	local gotName, gotKind = Names.decodeFileName(file)
	if name == nil then
		check(gotName == nil, `{file} should not decode`)
	else
		check(gotName == name and gotKind == kind, `{file} → {gotName} {gotKind}`)
	end
end

-- State: the agreed-state rules the daemon's integration tests exercise through test/fakeStudio.ts
local rootPaths = { ["ServerScriptService.Modules"] = { "ServerScriptService", "Modules" } }
local function now(name, source, blocked)
	return {
		path = { "ServerScriptService", "Modules", name },
		parentId = "r",
		name = name,
		kind = "Module",
		source = source,
		foreign = false,
		blocked = blocked,
	}
end
local root = { parentId = nil, root = "ServerScriptService.Modules", name = "Modules", kind = "Folder", foreign = false }

do -- an edited script is one record whose base carries the agreed hash and path
	local entries = {
		r = { agreed = State.copy(root, nil), epoch = 1 },
		a = { agreed = State.copy(now("A", "old"), "h1"), epoch = 1 },
	}
	local current = {
		r = { path = { "ServerScriptService", "Modules" }, name = "Modules", kind = "Folder", root = root.root, foreign = false },
		a = now("A", "new"),
	}
	local records, epochs, drop = State.diff(entries, current, rootPaths)
	check(#records == 1 and records[1].id == "a", "one record for the edit")
	check(records[1].base.hash == "h1" and records[1].base.source == nil, "base by hash")
	check(table.concat(records[1].base.path, ".") == "ServerScriptService.Modules.A", "base path")
	check(epochs.a == 1 and #drop == 0, "epochs and nothing dropped")

	local forget = State.acknowledge(entries, records, epochs, { { id = "a", ok = true, hash = "h2" } })
	check(#forget == 0 and entries.a.agreed.source == "new" and entries.a.agreed.hash == "h2", "ack moves agreed")
end

do -- a retried record keeps agreed; an op applied after the record was built wins over the ack
	local entries = { r = { agreed = State.copy(root, nil), epoch = 1 }, a = { agreed = State.copy(now("A", "old"), "h1"), epoch = 1 } }
	local records = { { id = "a", now = now("A", "new") } }
	State.acknowledge(entries, records, { a = 1 }, { { id = "a", ok = false, retry = true } })
	check(entries.a.agreed.source == "old", "retry keeps agreed")
	entries.a.epoch = 2
	State.acknowledge(entries, records, { a = 1 }, { { id = "a", ok = true, hash = "h2" } })
	check(entries.a.agreed.source == "old", "a newer op wins over the ack")
end

do -- a frozen state is not resent until it changes; never-agreed removals are dropped
	local entries = {
		r = { agreed = State.copy(root, nil), epoch = 1 },
		a = { agreed = State.copy(now("A", "x"), "h1"), epoch = 1 },
		gone = { agreed = nil, epoch = 1 },
	}
	local current = {
		r = { path = { "ServerScriptService", "Modules" }, name = "Modules", kind = "Folder", root = root.root, foreign = false },
		a = now("B", "x", "duplicate"),
	}
	local records, epochs, drop = State.diff(entries, current, rootPaths)
	check(#records == 1 and #drop == 1 and drop[1] == "gone", "the never-agreed removal is dropped")
	State.acknowledge(entries, records, epochs, { { id = "a", ok = true, frozen = true } })
	check(entries.a.frozen ~= nil and entries.a.agreed.name == "A", "frozen keeps agreed")
	local again = State.diff(entries, current, rootPaths)
	check(#again == 0, "a frozen state is not resent")
	current.a = now("A", "x")
	local back = State.diff(entries, current, rootPaths)
	check(#back == 1, "leaving the frozen state is sent, even back to agreed")
end

do -- a record waiting on a locked file is held back on a doubling delay, and sent again once it changes
	local entries = { r = { agreed = State.copy(root, nil), epoch = 1 }, a = { agreed = State.copy(now("A", "old"), "h1"), epoch = 1 } }
	local current = {
		r = { path = { "ServerScriptService", "Modules" }, name = "Modules", kind = "Folder", root = root.root, foreign = false },
		a = now("A", "new"),
	}
	local records, epochs = State.diff(entries, current, rootPaths, 0)
	local _, wake = State.acknowledge(entries, records, epochs, { { id = "a", ok = false, retry = true } }, 0, 2)
	check(wake == 2 and entries.a.agreed.source == "old", "retry keeps agreed and wakes after 2 s")
	check(#State.diff(entries, current, rootPaths, 1) == 0, "held back before its time")
	check(#State.diff(entries, current, rootPaths) == 1, "a snapshot (no clock) still carries it")
	check(#State.diff(entries, current, rootPaths, 2) == 1, "sent again at its time")
	local _, wake2 = State.acknowledge(entries, records, epochs, { { id = "a", ok = false, retry = true } }, 2, 2)
	check(wake2 == 6, "the delay doubles")
	current.a = now("A", "newer")
	check(#State.diff(entries, current, rootPaths, 3) == 1, "a new edit is sent at once")
end

do -- State.afterConnect: agreed takes the snapshot, except a retried record (held back) and a frozen one
	local entries = {
		a = { agreed = State.copy(now("A", "old"), "h1"), epoch = 1 },
		b = { agreed = State.copy(now("B", "old"), "h2"), epoch = 1 },
		c = { agreed = State.copy(now("C", "x"), "h3"), epoch = 1 },
		gone = { agreed = State.copy(now("G", "g"), "h4"), epoch = 1 },
	}
	local current = { a = now("A", "new"), b = now("B", "new"), c = now("D", "x", "duplicate") }
	local records = {
		{ id = "a", now = current.a },
		{ id = "b", now = current.b },
		{ id = "c", now = current.c },
		{ id = "gone", now = nil },
	}
	local results = {
		{ id = "a", ok = true },
		{ id = "b", ok = false, retry = true },
		{ id = "c", ok = true, frozen = true },
		{ id = "gone", ok = true },
	}
	local forget, wake = State.afterConnect(entries, current, records, results, { a = "ha" }, 10, 2)
	check(entries.a.agreed.source == "new" and entries.a.agreed.hash == "ha", "agreed takes the snapshot")
	check(entries.b.agreed.source == "old" and wake == 12, "a retried record keeps agreed and wakes after the delay")
	check(entries.c.agreed.name == "C" and entries.c.frozen ~= nil, "a frozen record keeps agreed")
	check(#forget == 1 and forget[1] == "gone", "a removal is forgotten")
end

if failures > 0 then
	print(`{failures} failure(s)`)
	process.exit(1)
end
print("Luau: Names and State pass")
