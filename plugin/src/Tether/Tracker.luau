-- The plugin's instance map: ids for synced instances, their agreed state, and the walk that reads the
-- roots' current state. Signals only say "look again"; every flush compares the whole state.

local ScriptEditorService = game:GetService("ScriptEditorService")

local Names = require(script.Parent.Names)
local State = require(script.Parent.State)

local Tracker = {}
Tracker.__index = Tracker

export type Root = { key: string, path: { string }, container: { string } }

function Tracker.new(onChange: () -> ())
	local self = setmetatable({}, Tracker)
	self.onChange = onChange
	self.roots = {} :: { Root }
	self.rootPaths = {}
	self.entries = {} -- id → { inst: Instance, agreed: State?, epoch: number }
	self.byInst = {} :: { [Instance]: string }
	self.nextId = 0
	self.connections = {} :: { RBXScriptConnection }
	return self
end

function Tracker:setRoots(roots: { Root })
	self.roots = roots
	self.rootPaths = {}
	for _, root in roots do
		self.rootPaths[root.key] = root.path
	end
	self:listen()
end

function Tracker:sameRoots(roots: { Root }): boolean
	if #roots ~= #self.roots then
		return false
	end
	for i, root in roots do
		local mine = self.roots[i]
		if mine.key ~= root.key or table.concat(mine.path, ".") ~= table.concat(root.path, ".") then
			return false
		end
	end
	return true
end

-- Signals only say "look again". Each root's own descendants, plus its container's children (a root
-- appearing, leaving or renamed); never the whole container, which holds far more than the roots.
function Tracker:listen()
	for _, connection in self.connections do
		connection:Disconnect()
	end
	self.connections = {}
	local function changed()
		self.onChange()
	end
	local seen = {}
	for _, root in self.roots do
		local container = Tracker.resolve(root.container)
		if container and not seen[container] then
			seen[container] = true
			table.insert(
				self.connections,
				container.ChildAdded:Connect(function()
					self:watchRoots()
					changed()
				end)
			)
			table.insert(
				self.connections,
				container.ChildRemoved:Connect(function()
					self:watchRoots()
					changed()
				end)
			)
		end
	end
	self:watchRoots()
	table.insert(
		self.connections,
		ScriptEditorService.TextDocumentDidChange:Connect(function(document)
			if document:IsCommandBar() then
				return -- the command bar has no script; GetScript would not help
			end
			local target = document:GetScript()
			if target and self.byInst[target] then
				self.onChange()
			end
		end)
	)
end

-- (Re)connects each root instance's DescendantAdded and DescendantRemoving.
function Tracker:watchRoots()
	for _, connection in self.rootConnections or {} do
		connection:Disconnect()
	end
	self.rootConnections = {}
	self.watched = {}
	local function changed()
		self.onChange()
	end
	for _, root in self.roots do
		local container = Tracker.resolve(root.container)
		local instance = container and container:FindFirstChild(root.path[#root.path])
		if instance then
			self.watched[root.key] = instance
			table.insert(self.rootConnections, instance.DescendantAdded:Connect(changed))
			table.insert(self.rootConnections, instance.DescendantRemoving:Connect(changed))
		end
	end
end

function Tracker:destroy()
	for _, connection in self.connections do
		connection:Disconnect()
	end
	self.connections = {}
	for _, connection in self.rootConnections or {} do
		connection:Disconnect()
	end
	self.rootConnections = {}
	for id in self.entries do
		self:forget(id)
	end
end

function Tracker.resolve(path: { string }): Instance?
	local ok, service = pcall(function()
		return game:GetService(path[1])
	end)
	local node: Instance? = if ok then service else game:FindFirstChild(path[1])
	for i = 2, #path do
		if not node then
			return nil
		end
		node = node:FindFirstChild(path[i])
	end
	return node
end

function Tracker.sourceOf(instance: Instance): string
	local document = ScriptEditorService:FindScriptDocument(instance :: any)
	if document then
		return ScriptEditorService:GetEditorSource(instance :: any)
	end
	return (instance :: any).Source
end

function Tracker:mint(): string
	self.nextId += 1
	return "s" .. self.nextId
end

function Tracker:bind(id: string, instance: Instance, agreed)
	local old = self.entries[id]
	if old and old.connection then
		old.connection:Disconnect()
	end
	local entry = { inst = instance, agreed = agreed, epoch = if old then old.epoch + 1 else 1 }
	entry.connection = instance.Changed:Connect(function()
		self.onChange()
	end)
	self.entries[id] = entry
	self.byInst[instance] = id
	return entry
end

function Tracker:forget(id: string)
	local entry = self.entries[id]
	if not entry then
		return
	end
	if entry.connection then
		entry.connection:Disconnect()
	end
	if self.byInst[entry.inst] == id then
		self.byInst[entry.inst] = nil
	end
	self.entries[id] = nil
end

-- The current state of everything under the roots: id → now (with `path`), and the nodes in walk order.
function Tracker:walk()
	local current = {}
	local order = {}
	local function visit(instance: Instance, kind: string, parentId: string?, rootKey: string?, path: { string }, blocked: string?)
		local id = self.byInst[instance]
		if not id then
			id = self:mint()
			self:bind(id, instance, nil)
		end
		local now = {
			id = id,
			path = path,
			parentId = parentId,
			root = rootKey,
			name = instance.Name,
			kind = kind,
			source = if Names.isScriptKind(kind) then Tracker.sourceOf(instance) else nil,
			foreign = false,
			blocked = blocked,
		}
		current[id] = now
		table.insert(order, now)

		local synced = {}
		local groups = {}
		for _, child in instance:GetChildren() do
			local childKind = Names.kindOf(child)
			if childKind then
				local key = string.lower(child.Name)
				groups[key] = (groups[key] or 0) + 1
				table.insert(synced, { inst = child, kind = childKind })
			else
				now.foreign = true
			end
		end
		for _, child in synced do
			local childBlocked = blocked
			if not childBlocked then
				if groups[string.lower(child.inst.Name)] > 1 then
					childBlocked = "duplicate"
				elseif Names.problem(child.inst.Name, child.kind) then
					childBlocked = "name"
				end
			end
			if childBlocked then
				now.foreign = true
			end
			local childPath = table.clone(path)
			table.insert(childPath, child.inst.Name)
			visit(child.inst, child.kind, id, nil, childPath, childBlocked)
		end
	end

	for _, root in self.roots do
		local container = Tracker.resolve(root.container)
		if container then
			local name = root.path[#root.path]
			local candidates = {}
			for _, child in container:GetChildren() do
				local kind = Names.kindOf(child)
				if kind and string.lower(child.Name) == string.lower(name) then
					table.insert(candidates, { inst = child, kind = kind })
				end
			end
			if #candidates == 1 and self.watched and self.watched[root.key] ~= candidates[1].inst then
				self:watchRoots()
			end
			for _, candidate in candidates do
				local exact = candidate.inst.Name == name
				local blocked = if #candidates > 1 then "duplicate" elseif not exact then "name" else nil
				local path = table.clone(root.container)
				table.insert(path, candidate.inst.Name)
				visit(candidate.inst, candidate.kind, nil, root.key, path, blocked)
			end
		end
	end
	return current, order
end

-- The baseline: every synced instance's state as it is now, before any daemon has agreed to it.
function Tracker:baseline()
	local current = self:walk()
	for id, now in current do
		self.entries[id].agreed = State.copy(now, nil)
	end
end

-- Records of Studio's changes since agreement, and the epochs they were built at.
function Tracker:diff(clock: number?)
	local current, order = self:walk()
	local records, epochs, drop = State.diff(self.entries, current, self.rootPaths, clock)
	for _, id in drop do
		self:forget(id) -- also unmaps the instance, so Ctrl+Z bringing it back makes a fresh entry
	end
	for _, record in records do
		if record.now then
			record.now = State.wire(record.now)
		end
	end
	return records, epochs, current, order
end

-- Whether destroying `instance` would destroy anything Tether does not sync: other classes, packages,
-- and children whose names keep them out of sync.
-- Scripts inside the roots that never sync because an ancestor (or the script itself) is not synced: a Model,
-- a package, a Part. An assemble reports them, since they would run without being verified.
function Tracker:hiddenScripts(): { string }
	local hidden = {}
	for _, root in self.roots do
		local container = Tracker.resolve(root.container)
		local instance = container and container:FindFirstChild(root.path[#root.path])
		if instance then
			for _, descendant in instance:GetDescendants() do
				if descendant:IsA("LuaSourceContainer") then
					local node = descendant
					while node and node ~= instance do
						if not Names.kindOf(node) then
							table.insert(hidden, descendant:GetFullName())
							break
						end
						node = node.Parent
					end
				end
			end
		end
	end
	return hidden
end

function Tracker.hasForeign(instance: Instance): boolean
	local groups = {}
	local synced = {}
	for _, child in instance:GetChildren() do
		local kind = Names.kindOf(child)
		if not kind or Names.problem(child.Name, kind) then
			return true
		end
		local key = string.lower(child.Name)
		groups[key] = (groups[key] or 0) + 1
		table.insert(synced, child)
	end
	for _, child in synced do
		if groups[string.lower(child.Name)] > 1 or Tracker.hasForeign(child) then
			return true
		end
	end
	return false
end

return Tracker
