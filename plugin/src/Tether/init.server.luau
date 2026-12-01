-- Tether: two-way sync between Studio and a git checkout. Silent in any place no daemon claims; never
-- opens a window by itself (the toolbar button shows the status).

local RunService = game:GetService("RunService")

if not RunService:IsEdit() then
	return -- playtest DataModels never sync
end

local Discovery = require(script.Discovery)
local Session = require(script.Session)
local Tracker = require(script.Tracker)
local Widget = require(script.Widget)

local PORTS = { 34872, 34881 } -- src/config.ts PLUGIN_PORTS
local BACKOFF = { 5, 10, 20, 40, 60 }

local widget = Widget.new(plugin)
local session = nil
local tracker = nil

local function rootsKey(placeId: number): string
	return "TetherRoots_" .. tostring(placeId)
end

local function host(placeId: number)
	return {
		tracker = tracker,
		placeId = placeId,
		notify = function(level: string, text: string)
			if level == "error" or level == "warn" then
				warn("[Tether] " .. text)
			else
				print("[Tether] " .. text)
			end
			widget:notice(level, text)
		end,
		status = function(text: string)
			widget:setStatus(text)
		end,
		warnings = function(list)
			widget:setWarnings(list)
		end,
		rememberRoots = function(roots)
			plugin:SetSetting(rootsKey(placeId), roots)
		end,
	}
end

local function scheduleFlush()
	if session and not session.closed then
		session:scheduleFlush()
	end
end

local function placeChanged(placeId: number): boolean
	return game.PlaceId ~= placeId
end

-- Waits `seconds`, returning early when the place changes.
local function pause(seconds: number, placeId: number)
	local deadline = os.clock() + seconds
	while os.clock() < deadline and not placeChanged(placeId) do
		task.wait(0.25)
	end
end

local function runPlace(placeId: number)
	tracker = Tracker.new(scheduleFlush)

	-- The baseline: Studio's state at load, so edits made before the daemon answers are kept where the
	-- file did not change (DESIGN.md §2 "Connect")
	local remembered = plugin:GetSetting(rootsKey(placeId))
	if type(remembered) == "table" and #remembered > 0 then
		tracker:setRoots(remembered)
		tracker:baseline()
	end

	-- Every probe is a localhost request, and Studio limits a plugin's requests (Rojo and the Studio MCP share
	-- the limit): the last good port goes first, and every failure, a failed connect included, backs off
	local attempt = 0
	while not placeChanged(placeId) do
		local preferred = plugin:GetSetting("TetherPort")
		local hello, problem = Discovery.find(placeId, PORTS[1], PORTS[2], if type(preferred) == "number" then preferred else nil)
		if problem then
			widget:setStatus(problem)
		end
		if hello and hello.busy then
			widget:setStatus(`Another Studio is syncing this place with {hello.checkout}`)
			hello = nil
		end
		local reachedReady = false
		if hello and not placeChanged(placeId) then
			local current = Session.new(host(placeId), hello)
			local closed = Instance.new("BindableEvent")
			current.host.onClosed = function()
				closed:Fire()
			end
			session = current
			if current:start() then
				plugin:SetSetting("TetherPort", hello.port)
				if not current.closed then
					closed.Event:Wait()
				end
				reachedReady = current.everReady == true
			end
			closed:Destroy()
			session = nil
		end
		if reachedReady then
			attempt = 0
			pause(1, placeId)
		else
			attempt = math.min(attempt + 1, #BACKOFF)
			pause(BACKOFF[attempt], placeId)
		end
	end
	tracker:destroy()
	tracker = nil
	widget:setStatus("Not connected")
end

local function run()
	if not game:IsLoaded() then
		game.Loaded:Wait() -- the baseline must see the whole place
	end
	while true do
		while game.PlaceId == 0 do
			game:GetPropertyChangedSignal("PlaceId"):Wait()
		end
		runPlace(game.PlaceId) -- returns when the place changes (a publish, Save As)
	end
end

-- A changed place (a publish to another place, Save As) must never keep syncing to the old place's tree
game:GetPropertyChangedSignal("PlaceId"):Connect(function()
	if session then
		session:stop("the place changed")
	end
end)

plugin.Unloading:Connect(function()
	if session then
		session:stop("plugin unloading")
	end
end)

task.spawn(run)
