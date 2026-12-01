-- Pure: Script Sync's kinds and the names that round-trip through the disk. Mirrors src/codec.ts;
-- test/names.json is the shared table both are checked against.

local Names = {}

local SUFFIX = {
	Module = "",
	Server = ".server",
	Client = ".client",
	Legacy = ".legacy",
	Plugin = ".plugin",
	Local = ".local",
}
local BY_SUFFIX = {
	[".server"] = "Server",
	[".client"] = "Client",
	[".legacy"] = "Legacy",
	[".plugin"] = "Plugin",
	[".local"] = "Local",
}
local RUN_CONTEXT_KINDS = { Server = true, Client = true, Legacy = true, Plugin = true }
local RESERVED = { con = true, prn = true, aux = true, nul = true }

Names.TEMP_PREFIX = "~tether-"

function Names.isScriptKind(kind: string): boolean
	return kind ~= "Folder"
end

function Names.isRunContextKind(kind: string): boolean
	return RUN_CONTEXT_KINDS[kind] == true
end

function Names.decodeFileName(fileName: string): (string?, string?)
	local base = string.match(fileName, "^(.*)%.luau$") or string.match(fileName, "^(.*)%.lua$")
	if not base then
		return nil, nil
	end
	local kind = "Module"
	local dot = string.match(base, "^.*()%.")
	if dot and dot > 1 then
		local suffixKind = BY_SUFFIX[string.sub(base, dot)]
		if suffixKind then
			kind = suffixKind
			base = string.sub(base, 1, dot - 1)
		end
	end
	if base == "" then
		return nil, nil
	end
	return base, kind
end

function Names.encodeFileName(name: string, kind: string): string
	return name .. SUFFIX[kind] .. ".luau"
end

local function isReserved(name: string): boolean
	local stem = string.lower(string.match(name, "^([^.]*)") or name)
	if RESERVED[stem] then
		return true
	end
	return string.match(stem, "^com%d$") ~= nil or string.match(stem, "^lpt%d$") ~= nil
end

-- Why `name` cannot sync as `kind`, or nil when it round-trips unchanged.
function Names.problem(name: string, kind: string): string?
	if name == "" then
		return "empty name"
	end
	if #name > 100 then
		return "name longer than 100 characters"
	end
	if string.find(name, '[<>:"/\\|%?%*%c]') then
		return "a character Windows does not allow in file names"
	end
	local last = string.sub(name, -1)
	if last == "." or last == " " then
		return "ends with a dot or a space"
	end
	if string.sub(name, 1, 1) == "." then
		return "starts with a dot"
	end
	if string.sub(name, 1, #Names.TEMP_PREFIX) == Names.TEMP_PREFIX then
		return "starts with " .. Names.TEMP_PREFIX
	end
	if isReserved(name) then
		return "a name Windows reserves"
	end
	if string.lower(name) == "init" then
		return "init is the name of a script's own file"
	end
	if Names.isScriptKind(kind) then
		local backName, backKind = Names.decodeFileName(Names.encodeFileName(name, kind))
		if backName ~= name or backKind ~= kind then
			return "ends with a suffix that would read back as another kind"
		end
	end
	return nil
end

-- The kind of a synced instance, or nil when Tether does not sync it (other classes, packages).
function Names.kindOf(instance: Instance): string?
	local className = instance.ClassName
	if className ~= "Folder" and className ~= "ModuleScript" and className ~= "Script" and className ~= "LocalScript" then
		return nil
	end
	if instance:FindFirstChildOfClass("PackageLink") then
		return nil
	end
	if className == "Folder" then
		return "Folder"
	elseif className == "ModuleScript" then
		return "Module"
	elseif className == "LocalScript" then
		return "Local"
	end
	local runContext = (instance :: Script).RunContext
	if runContext == Enum.RunContext.Server then
		return "Server"
	elseif runContext == Enum.RunContext.Client then
		return "Client"
	elseif runContext == Enum.RunContext.Plugin then
		return "Plugin"
	end
	return "Legacy"
end

function Names.classOf(kind: string): (string, Enum.RunContext?)
	if kind == "Folder" then
		return "Folder", nil
	elseif kind == "Module" then
		return "ModuleScript", nil
	elseif kind == "Local" then
		return "LocalScript", nil
	end
	return "Script", (Enum.RunContext :: any)[kind]
end

return Names
