-- One connection to the daemon: every incoming message goes through one ordered worker, and flushes of
-- Studio's changes never run while an op is half-applied (DESIGN.md §7, §8).

local ChangeHistoryService = game:GetService("ChangeHistoryService")

local Applier = require(script.Parent.Applier)
local State = require(script.Parent.State)
local Tracker = require(script.Parent.Tracker)
local Transport = require(script.Parent.Transport)

local Session = {}
Session.__index = Session

local FLUSH_DELAY = 0.3
local RETRY_DELAY = 2
local PROTOCOL = 2 -- src/protocol.ts

-- `host` = { tracker, placeId, notify(level, text), status(text), warnings({string}), rememberRoots(roots) }
function Session.new(host, hello)
	local self = setmetatable({}, Session)
	self.host = host
	self.tracker = host.tracker
	self.hello = hello
	self.queue = {}
	self.working = false
	self.closed = false
	self.ready = false
	self.batch = 0
	self.inflight = nil
	self.flushScheduled = false
	self.snapshot = nil
	-- An assemble (tether assemble, a ticketed one-way write into a place that never syncs) uses a throwaway
	-- tracker: it never adopts this place's baseline, never remembers its roots and never sends a change
	self.assemble = hello.mode == "assemble"
	if self.assemble then
		self.tracker = Tracker.new(function() end)
	end
	local url = `ws://127.0.0.1:{hello.port}/tether/ws?place={hello.place}&placeId={host.placeId}`
	self.transport = Transport.new(url, function(message)
		self:receive(message)
	end, function(reason)
		self:onClosed(reason)
	end)
	return self
end

-- The daemon pings every 5 s; a session that hears nothing for 20 s is dead (a daemon killed hard leaves no close)
local WATCHDOG = 20

function Session:start(): boolean
	self.lastPing = os.clock()
	local ok = self.transport:connect()
	if ok then
		task.spawn(function()
			while not self.closed do
				task.wait(5)
				if not self.closed and os.clock() - self.lastPing > WATCHDOG then
					self:stop("no ping from the daemon for 20 s")
				end
			end
		end)
	end
	return ok
end

function Session:stop(reason: string)
	self.transport:close(reason)
end

function Session:onClosed(reason: string)
	if self.closed then
		return
	end
	self.closed = true
	self.queue = {}
	if self.assemble then
		-- An assemble that did not finish takes back what it applied; mid-op, the worker does it once the op returns
		if not self.working then
			local failed = self:rollback()
			if failed > 0 then
				self.host.notify(
					"warn",
					`Assemble stopped: {failed} restore step(s) failed (see Output): check the place before saving it.`
				)
			end
		end
		self.tracker:destroy()
		self.host.status(if self.finished then "Not connected" else `Assemble stopped: {reason}`)
		if self.host.onClosed then
			self.host.onClosed(self)
		end
		return
	end
	self.host.status(`Disconnected: {reason}`)
	if self.host.onClosed then
		self.host.onClosed(self)
	end
end

-- Cancels the assemble's recording, then replays its journal in reverse: in a Team Create place Cancel leaves a
-- plugin's Source writes in place. Each inverse is idempotent, so a Cancel that did revert costs nothing.
function Session:rollback()
	if self.recording then
		ChangeHistoryService:FinishRecording(self.recording, Enum.FinishRecordingOperation.Cancel)
		self.recording = nil
	end
	local journal = self.journal
	self.journal = nil
	if not journal or #journal == 0 then
		return 0
	end
	local failed = 0
	local restore = ChangeHistoryService:TryBeginRecording("Tether: restore after a failed assemble")
	for i = #journal, 1, -1 do
		local ok, err = pcall(journal[i])
		if not ok then
			failed += 1
			warn("[Tether] restore step failed: " .. tostring(err))
		end
	end
	if restore then
		ChangeHistoryService:FinishRecording(restore, Enum.FinishRecordingOperation.Commit)
	end
	return failed
end

function Session:send(message)
	return self.transport:send(message)
end

function Session:receive(message)
	self.lastPing = os.clock()
	if message.t == "ping" then
		self:send({ t = "pong" })
		return
	end
	table.insert(self.queue, message)
	if not self.working then
		self.working = true
		task.spawn(function()
			while #self.queue > 0 and not self.closed do
				local next = table.remove(self.queue, 1)
				local ok, err = pcall(self.handle, self, next)
				if not ok then
					warn(`[Tether] {next.t}: {err}`)
					self:stop("plugin error")
				end
			end
			self.working = false
			if self.closed and self.assemble then
				local failed = self:rollback()
				if failed > 0 then
					self.host.notify(
						"warn",
						`Assemble stopped: {failed} restore step(s) failed (see Output): check the place before saving it.`
					)
				end
			end
			if self.flushScheduled == "pending" then
				self.flushScheduled = false
				self:scheduleFlush()
			end
		end)
	end
end

function Session:handle(message)
	local t = message.t
	if t == "welcome" then
		if message.protocol ~= PROTOCOL then
			self.host.notify("error", "This plugin and the daemon speak different protocol versions: update both.")
			return self:stop("protocol mismatch")
		end
		if self.assemble then
			return self:startAssemble(message)
		end
		local tracker = self.tracker
		if not tracker:sameRoots(message.roots) then
			tracker:setRoots(message.roots)
			tracker:baseline()
		end
		self.host.rememberRoots(message.roots)
		self:sendSnapshot("connect")
	elseif t == "connected" then
		self:onConnected(message)
	elseif t == "apply" then
		self:onApply(message)
	elseif t == "changesAck" then
		self:onChangesAck(message)
	elseif t == "resync" then
		self.ready = false
		self:sendSnapshot("snapshot")
	elseif t == "status" then
		self.host.warnings(message.warnings or {})
	elseif t == "notice" then
		self.host.notify(message.level, message.text)
	elseif t == "report" and self.assemble then
		local _, order = self.tracker:walk()
		self:send({ t = "report", nodes = Session.nodesOf(order), hidden = self.tracker:hiddenScripts() })
	elseif t == "stamp" and self.assemble then
		self:onStamp(message)
	elseif t == "done" and self.assemble then
		self:onDone(message)
	end
end

function Session.nodesOf(order)
	local nodes = {}
	for _, now in order do
		table.insert(nodes, {
			id = now.id,
			parentId = now.parentId,
			root = now.root,
			name = now.name,
			kind = now.kind,
			source = now.source,
			foreign = now.foreign,
			blocked = now.blocked,
		})
	end
	return nodes
end

-- The whole assemble is one ChangeHistory waypoint: committed when the daemon says it verified, cancelled and
-- its journal replayed (`rollback`) when it failed or the connection dropped.
function Session:startAssemble(message)
	self.tracker:setRoots(message.roots)
	self.recording = ChangeHistoryService:TryBeginRecording("Tether assemble")
	self.journal = {}
	local text = `Assembling {string.sub(tostring(message.commit), 1, 12)} from {tostring(message.checkout)}…`
	self.host.status(text)
	print("[Tether] " .. text)
	local stamp = nil
	local stampHolder = false
	if type(message.stamp) == "table" then
		local holder = Tracker.resolve(message.stamp.instance)
		stampHolder = holder ~= nil
		local value = if holder then holder:GetAttribute(message.stamp.attribute) else nil
		if type(value) == "string" then
			stamp = value
		end
	end
	local _, order = self.tracker:walk()
	-- mode and undo let the daemon refuse before any op unless this plugin assembles with an undo step open
	self:send({
		t = "connect",
		mode = "assemble",
		undo = self.recording ~= nil,
		nodes = Session.nodesOf(order),
		records = {},
		stamp = stamp,
		stampHolder = stampHolder,
	})
end

function Session:onStamp(message)
	local holder = Tracker.resolve(message.path)
	if not holder then
		return self:send({ t = "stamped", ok = false, err = `{table.concat(message.path, ".")} not found` })
	end
	local before = holder:GetAttribute(message.attribute)
	local ok, err = pcall(function()
		holder:SetAttribute(message.attribute, message.value)
	end)
	if ok and self.journal then
		table.insert(self.journal, function()
			holder:SetAttribute(message.attribute, before)
		end)
	end
	self:send({ t = "stamped", ok = ok, err = if ok then nil else tostring(err) })
end

function Session:onDone(message)
	-- The daemon claims success only after "committed", and "undone" only after "cancelled"
	local confirmation = nil
	local failed = 0
	if self.recording then
		confirmation = if message.ok then "committed" else "cancelled"
		if message.ok then
			ChangeHistoryService:FinishRecording(self.recording, Enum.FinishRecordingOperation.Commit)
			self.recording = nil
			self.journal = nil
		else
			failed = self:rollback()
		end
	end
	self.finished = true
	if confirmation then
		self:send({ t = confirmation, failed = if failed > 0 then failed else nil })
	end
	local summary = message.summary or {}
	local verified = summary.verified or {}
	if message.ok and confirmation then
		self.host.notify(
			"info",
			`Assembled {summary.commit}: {verified.ok}/{verified.total} scripts verified. Save the place to record a version (in Team Create the assembly is already in the place).`
		)
	elseif confirmation == "cancelled" and failed > 0 then
		self.host.notify(
			"warn",
			`Assemble failed: {tostring(message.reason)}. {failed} restore step(s) failed (see Output): check the place before saving it.`
		)
	elseif confirmation == "cancelled" then
		self.host.notify("warn", `Assemble failed: {tostring(message.reason)}. What it applied was taken back.`)
	else
		self.host.notify("warn", `Assemble stopped: {tostring(message.reason)}`)
	end
	self:stop("assemble finished")
end

function Session:sendSnapshot(kind: string)
	local records, epochs, current, order = self.tracker:diff()
	local nodes = Session.nodesOf(order)
	self.snapshot = { nodes = nodes, current = current, records = records, epochs = epochs }
	self.inflight = nil
	self:send({ t = kind, nodes = nodes, records = records })
	self.host.status("Connecting…")
end

function Session:onConnected(message)
	local snapshot = self.snapshot
	self.snapshot = nil
	if not snapshot then
		return
	end
	local forget, wake = State.afterConnect(
		self.tracker.entries,
		snapshot.current,
		snapshot.records,
		message.results,
		message.hashes,
		os.clock(),
		RETRY_DELAY
	)
	for _, id in forget do
		self.tracker:forget(id)
	end
	self:wakeAt(wake)
	for _, result in message.results or {} do
		if result.conflict then
			self.host.notify("warn", `Studio's change to an instance lost to a newer file on disk ({result.note or "conflict"})`)
		end
	end
	self.ready = true
	self.everReady = true
	self.host.status(`Connected to {self.hello.checkout} as {self.hello.place}`)
	self:scheduleFlush()
end

function Session:onApply(message)
	local results = {}
	local recording = if self.assemble then nil else ChangeHistoryService:TryBeginRecording("Tether sync")
	for _, op in message.ops do
		if self.closed then
			break
		end
		table.insert(results, Applier.apply(self.tracker, op, if self.assemble then self.journal else nil))
	end
	if recording then
		ChangeHistoryService:FinishRecording(recording, Enum.FinishRecordingOperation.Commit)
	end
	if not self.closed then
		self:send({ t = "applied", opId = message.opId, results = results })
	end
end

function Session:onChangesAck(message)
	local inflight = self.inflight
	if not inflight then
		return -- the batch was folded into a snapshot after a resync; the snapshot carries its records again
	end
	if inflight.batch ~= message.batch then
		return self:stop("unexpected changesAck")
	end
	self.inflight = nil
	local forget, wake =
		State.acknowledge(self.tracker.entries, inflight.records, inflight.epochs, message.results, os.clock(), RETRY_DELAY)
	for _, id in forget do
		self.tracker:forget(id)
	end
	for _, result in message.results do
		if result.conflict then
			self.host.notify("warn", `A Studio change lost to a newer file on disk ({result.note or "conflict"})`)
		end
	end
	self:wakeAt(wake)
	self:scheduleFlush() -- other changes go now; a record waiting on a locked file is held back by State.diff
end

-- Flushes again when a held-back record's retry time comes.
function Session:wakeAt(at: number?)
	if at then
		task.delay(math.max(0, at - os.clock()), function()
			self:scheduleFlush()
		end)
	end
end

-- Debounced: the flush runs FLUSH_DELAY after the last change, so typing sends one batch when it pauses
function Session:scheduleFlush()
	if self.closed or self.assemble then
		return
	end
	self.flushToken = (self.flushToken or 0) + 1
	local token = self.flushToken
	self.flushScheduled = true
	task.delay(FLUSH_DELAY, function()
		if token ~= self.flushToken then
			return -- a later change restarted the wait
		end
		self.flushScheduled = false
		self:flush()
	end)
end

function Session:flush()
	if self.closed or not self.ready or self.inflight then
		return
	end
	if self.working then
		self.flushScheduled = "pending" -- the worker flushes when it goes idle
		return
	end
	local records, epochs = self.tracker:diff(os.clock())
	if #records == 0 then
		return
	end
	self.batch += 1
	self.inflight = { batch = self.batch, records = records, epochs = epochs }
	self:send({ t = "changes", batch = self.batch, records = records })
end

return Session
