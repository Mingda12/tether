-- Applies the daemon's ops to Studio, one at a time, in order (DESIGN.md §7 "Plugin apply worker").
-- Disk wins: an op always applies; a Studio edit the daemon did not know about goes back as `lost`.

local ScriptEditorService = game:GetService("ScriptEditorService")
local CollectionService = game:GetService("CollectionService")

local Names = require(script.Parent.Names)
local State = require(script.Parent.State)
local Tracker = require(script.Parent.Tracker)

local Applier = {}

-- An assemble's journal: each op adds the function that takes it back (Session:rollback replays it).
local function undoWith(journal, restore: () -> ())
	if journal then
		table.insert(journal, restore)
	end
end

local function setSource(instance: Instance, source: string)
	if ScriptEditorService:FindScriptDocument(instance :: any) then
		ScriptEditorService:UpdateSourceAsync(instance :: any, function()
			return source
		end)
	else
		(instance :: any).Source = source
	end
end

local function newInstance(kind: string): Instance
	local className, runContext = Names.classOf(kind)
	local instance = Instance.new(className)
	if runContext then
		(instance :: any).RunContext = runContext
	end
	return instance
end

-- The current source when Studio holds an edit the daemon never saw and the op would replace it.
local function lostEdit(entry, instance: Instance, target: string?): string?
	if not Names.isScriptKind(Names.kindOf(instance) or "Folder") then
		return nil
	end
	local current = Tracker.sourceOf(instance)
	if entry.agreed and current ~= entry.agreed.source and current ~= target then
		return current
	end
	return nil
end

-- Forgets every entry under `instance`, returning the unsent edits of its descendants: they leave Studio's
-- sync with it, so the daemon saves them like any other lost edit.
local function forgetSubtree(tracker, instance: Instance)
	local lost = {}
	for id, entry in tracker.entries do
		if entry.inst:IsDescendantOf(instance) then
			local source = lostEdit(entry, entry.inst, nil)
			local path = State.agreedPath(tracker.entries, tracker.rootPaths, id)
			if source and path then
				table.insert(lost, { path = path, source = source })
			end
		end
	end
	for id, entry in tracker.entries do
		if entry.inst == instance or entry.inst:IsDescendantOf(instance) then
			tracker:forget(id)
		end
	end
	return lost
end

local function quarantine(instance: Instance, path: { string }?, journal)
	local storage = game:GetService("ServerStorage")
	local folder = storage:FindFirstChild("TetherQuarantine")
	if not folder then
		local created = Instance.new("Folder")
		created.Name = "TetherQuarantine"
		created.Parent = storage
		if journal then
			table.insert(journal, 1, function()
				if #created:GetChildren() == 0 then
					created.Parent = nil
				end
			end)
		end
		folder = created
	end
	local before = instance:GetAttribute("TetherPath")
	undoWith(journal, function()
		instance:SetAttribute("TetherPath", before)
	end)
	instance:SetAttribute("TetherPath", if path then table.concat(path, ".") else instance:GetFullName())
	instance.Parent = folder
end

local function apply(tracker, op, journal): { ok: boolean, err: string?, lost: string?, quarantined: boolean? }
	if op.op == "create" then
		local parent: Instance?
		if op.container then
			parent = Tracker.resolve(op.container)
		else
			local parentEntry = tracker.entries[op.parentId]
			parent = parentEntry and parentEntry.inst
		end
		-- An instance the user removed is still in the map until its record is acknowledged: never build under it
		if not parent or not (parent == game or parent:IsDescendantOf(game)) then
			return { ok = false, err = "parent not found" }
		end
		local instance = newInstance(op.kind)
		instance.Name = op.name
		if op.source then
			(instance :: any).Source = op.source
		end
		instance.Parent = parent
		undoWith(journal, function()
			instance.Parent = nil
		end)
		tracker:bind(op.id, instance, {
			parentId = op.parentId,
			root = op.root,
			name = op.name,
			kind = op.kind,
			source = op.source,
			hash = op.hash,
			foreign = false,
		})
		return { ok = true }
	end

	local entry = tracker.entries[op.id]
	local instance = entry and entry.inst
	-- Removed by the user (parented to nil, or inside something removed) but still mapped until acknowledged
	if not instance or not instance:IsDescendantOf(game) then
		return { ok = false, err = "instance not found" }
	end
	entry.epoch += 1
	local agreed = entry.agreed or State.copy({ name = instance.Name, kind = Names.kindOf(instance) or "Folder", foreign = false }, nil)
	entry.agreed = agreed

	if op.op == "move" then
		local parentEntry = tracker.entries[op.parentId]
		if not parentEntry or not parentEntry.inst:IsDescendantOf(game) then
			return { ok = false, err = "new parent not found" }
		end
		local oldParent, oldName = instance.Parent, instance.Name
		undoWith(journal, function()
			instance.Parent = oldParent
			instance.Name = oldName
		end)
		instance.Parent = parentEntry.inst
		instance.Name = op.name
		agreed.parentId = op.parentId
		agreed.name = op.name
		return { ok = true }
	elseif op.op == "setSource" then
		local lost = lostEdit(entry, instance, op.source)
		local old = Tracker.sourceOf(instance)
		undoWith(journal, function()
			setSource(instance, old)
		end)
		setSource(instance, op.source)
		agreed.source = op.source
		agreed.hash = op.hash
		return { ok = true, lost = lost }
	elseif op.op == "setKind" then
		local lost = lostEdit(entry, instance, op.source)
		local fromKind = Names.kindOf(instance)
		if fromKind and Names.isRunContextKind(fromKind) and Names.isRunContextKind(op.kind) then
			local _, runContext = Names.classOf(op.kind)
			local original, oldRunContext = instance, (instance :: any).RunContext
			local oldSource = Tracker.sourceOf(instance)
			undoWith(journal, function()
				(original :: any).RunContext = oldRunContext
				setSource(original, oldSource)
			end);
			(instance :: any).RunContext = runContext
		else
			local replacement = newInstance(op.kind)
			replacement.Name = instance.Name
			local original, oldParent = instance, instance.Parent
			undoWith(journal, function()
				for _, child in replacement:GetChildren() do
					child.Parent = original
				end
				original.Parent = oldParent
				replacement.Parent = nil
			end)
			for name, value in instance:GetAttributes() do
				replacement:SetAttribute(name, value)
			end
			for _, tag in CollectionService:GetTags(instance) do
				CollectionService:AddTag(replacement, tag)
			end
			for _, child in instance:GetChildren() do
				child.Parent = replacement
			end
			if instance:IsA("BaseScript") and replacement:IsA("BaseScript") then
				(replacement :: any).Enabled = (instance :: any).Enabled
			end
			replacement.Parent = instance.Parent
			instance.Parent = nil
			tracker.byInst[instance] = nil
			tracker:bind(op.id, replacement, agreed)
			instance = replacement
		end
		if op.source then
			setSource(instance, op.source)
		end
		agreed.kind = op.kind
		agreed.source = op.source
		agreed.hash = op.hash
		return { ok = true, lost = lost }
	elseif op.op == "delete" or op.op == "quarantine" then
		local lost = lostEdit(entry, instance, nil)
		local path = State.agreedPath(tracker.entries, tracker.rootPaths, op.id)
		local mustKeep = op.op == "quarantine" or Tracker.hasForeign(instance)
		local lostBelow = forgetSubtree(tracker, instance)
		local oldParent = instance.Parent
		undoWith(journal, function()
			instance.Parent = oldParent
		end)
		if mustKeep then
			quarantine(instance, path, journal)
		else
			instance.Parent = nil -- not Destroy: an assemble's rollback and Ctrl+Z re-parent it (and then it syncs back)
		end
		return {
			ok = true,
			lost = lost,
			lostBelow = if #lostBelow > 0 then lostBelow else nil,
			quarantined = if mustKeep then true else nil,
		}
	end
	return { ok = false, err = "unknown op " .. tostring(op.op) }
end

function Applier.apply(tracker, op, journal)
	local ok, result = pcall(apply, tracker, op, journal)
	if not ok then
		return { ok = false, err = tostring(result) }
	end
	return result
end

return Applier
