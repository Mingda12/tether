-- Pure: agreed state, records and acks (DESIGN.md §8). No Instances here, so it can run under any Luau
-- runtime; test/fakeStudio.ts is the same logic in TypeScript, exercised by the daemon's tests.
--
-- An entry is { agreed: State?, epoch: number }. A State is
-- { parentId: string?, root: string?, name, kind, source: string?, hash: string?, foreign: boolean, blocked: string? }.
-- `agreed` is the daemon's picture of the instance: what the plugin last reported or last applied.

local State = {}

local FIELDS = { "parentId", "root", "name", "kind", "source", "foreign", "blocked" }

function State.same(a, b): boolean
	if a == nil or b == nil then
		return a == b
	end
	for _, field in FIELDS do
		if a[field] ~= b[field] then
			return false
		end
	end
	return true
end

function State.copy(now, hash: string?)
	return {
		parentId = now.parentId,
		root = now.root,
		name = now.name,
		kind = now.kind,
		source = now.source,
		hash = hash,
		foreign = now.foreign == true,
		blocked = now.blocked,
	}
end

-- The Studio path an entry was agreed at, from its root's path; nil when the chain is broken.
function State.agreedPath(entries, rootPaths, id: string): { string }?
	local names = {}
	local entry = entries[id]
	for _ = 1, 1000 do
		if not entry or not entry.agreed then
			return nil
		end
		local agreed = entry.agreed
		if agreed.root then
			local rootPath = rootPaths[agreed.root]
			if not rootPath then
				return nil
			end
			local path = table.clone(rootPath)
			for i = #names, 1, -1 do
				table.insert(path, names[i])
			end
			return path
		end
		table.insert(names, agreed.name)
		entry = agreed.parentId and entries[agreed.parentId] or nil
	end
	return nil
end

function State.baseOf(entries, rootPaths, id: string)
	local entry = entries[id]
	local agreed = entry and entry.agreed
	if not agreed then
		return nil
	end
	local path = State.agreedPath(entries, rootPaths, id)
	if not path then
		return nil
	end
	return {
		path = path,
		kind = agreed.kind,
		hash = agreed.hash,
		-- A baseline observed at load has no hash yet: the daemon hashes the source itself
		source = if agreed.hash == nil then agreed.source else nil,
		blocked = agreed.blocked,
	}
end

-- Records for every entry whose current state differs from its agreed state. `current` maps id → now
-- (with `path`) for every synced instance under the roots. A state the daemon froze (a blocked name) is not
-- sent again until it changes; once it changes, even back to the agreed state, it is sent so the daemon can
-- drop its warning. Returns the ids of entries created and removed before they were ever agreed, to forget.
--
-- With `clock`, a live flush: a record waiting on a locked file is held back until its retry time unless it
-- changed since. A snapshot passes no clock and carries everything.
function State.diff(entries, current, rootPaths, clock: number?)
	local records = {}
	local epochs = {}
	local drop = {}
	for id, entry in entries do
		local now = current[id]
		local changed = not State.same(now, entry.agreed)
		if entry.frozen then
			changed = not State.same(now, entry.frozen)
		end
		local retry = entry.retry
		if changed and clock and retry and clock < retry.at and State.same(now, retry.now) then
			changed = false
		end
		if changed then
			if now == nil and entry.agreed == nil then
				table.insert(drop, id)
			else
				table.insert(records, { id = id, base = State.baseOf(entries, rootPaths, id), now = now })
				epochs[id] = entry.epoch
			end
		end
	end
	return records, epochs, drop
end

-- A `changesAck` (or the record results inside `connected`): the daemon now holds each record's state.
-- An entry an op touched after the record was built keeps the op's state instead. Returns ids to forget.
-- A record the daemon could not write (a locked file): held back RETRY_DELAY, doubling to 30 s while it fails.
function State.markRetry(entry, now, clock: number, firstDelay: number): number
	local delay = if entry.retry then math.min(entry.retry.delay * 2, 30) else firstDelay
	entry.retry = { at = clock + delay, delay = delay, now = now }
	return entry.retry.at
end

-- Returns the ids to forget and, when a record waits on a locked file, the earliest time to flush again.
function State.acknowledge(entries, records, epochs, results, clock: number?, firstDelay: number?)
	local wake: number? = nil
	local byId = {}
	for _, record in records do
		byId[record.id] = record
	end
	local forget = {}
	for _, result in results do
		local record = byId[result.id]
		local entry = entries[result.id]
		if record and entry and result.retry and clock then
			local at = State.markRetry(entry, record.now, clock, firstDelay or 2)
			wake = if wake then math.min(wake, at) else at
		elseif record and entry and not result.retry and entry.epoch == epochs[result.id] then
			entry.retry = nil
			if result.frozen then
				entry.frozen = State.copy(record.now, nil)
			elseif record.now == nil then
				table.insert(forget, result.id)
			else
				entry.frozen = nil
				entry.agreed = State.copy(record.now, result.hash)
			end
		end
	end
	return forget, wake
end

-- After `connected`: agreed becomes what the daemon's image now holds (the snapshot), except a record waiting
-- on a locked file (kept dirty and held back, so it is retried, not reverted) and a frozen one (agreed stays and
-- its state is not resent). Returns the ids to forget and when to flush again.
function State.afterConnect(entries, current, records, results, hashes, clock: number, retryDelay: number)
	local retried = {}
	local frozen = {}
	for _, result in results or {} do
		if result.retry then
			retried[result.id] = true
		elseif result.frozen then
			frozen[result.id] = true
		end
	end
	local wake: number? = nil
	for _, record in records do
		local entry = entries[record.id]
		if entry and frozen[record.id] and record.now then
			entry.frozen = State.copy(record.now, nil)
		elseif entry and retried[record.id] then
			local at = State.markRetry(entry, record.now, clock, retryDelay)
			wake = if wake then math.min(wake, at) else at
		end
	end
	for id, now in current do
		local entry = entries[id]
		if entry and not retried[id] and not frozen[id] then
			entry.agreed = State.copy(now, hashes and hashes[id])
		end
	end
	local forget = {}
	for _, record in records do
		if record.now == nil and not retried[record.id] and not frozen[record.id] then
			table.insert(forget, record.id)
		end
	end
	return forget, wake
end

-- What a state looks like on the wire: nils left out, `path` kept.
function State.wire(now)
	return {
		path = now.path,
		parentId = now.parentId,
		root = now.root,
		name = now.name,
		kind = now.kind,
		source = now.source,
		foreign = now.foreign,
		blocked = now.blocked,
	}
end

return State
