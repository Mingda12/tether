-- JSON over Studio's WebSocket client, with the session/seq envelope and fragments (DESIGN.md §6).

local HttpService = game:GetService("HttpService")

local Transport = {}
Transport.__index = Transport

local FRAGMENT_BYTES = 128 * 1024
local PIECE_BYTES = 60 * 1024
local OPEN_TIMEOUT = 5

function Transport.new(url: string, onMessage: (any) -> (), onClose: (string) -> ())
	local self = setmetatable({}, Transport)
	self.url = url
	self.onMessage = onMessage
	self.onClose = onClose
	self.client = nil
	self.open = false
	self.session = nil :: string?
	self.seqOut = 0
	self.seqIn = 0
	self.fid = 0
	self.fragments = {}
	self.connections = {}
	return self
end

function Transport:connect(): boolean
	local ok, client = pcall(function()
		return HttpService:CreateWebStreamClient(Enum.WebStreamClientType.WebSocket, { Url = self.url })
	end)
	if not ok then
		return false
	end
	self.client = client
	local opened: boolean? = nil
	table.insert(
		self.connections,
		client.Opened:Connect(function()
			-- Set here, not after the wait below: the daemon's welcome can arrive before the wait wakes
			opened = true
			self.open = true
		end)
	)
	table.insert(
		self.connections,
		client.Error:Connect(function(_, message)
			if opened == nil then
				opened = false
			else
				self:close("socket error: " .. tostring(message))
			end
		end)
	)
	table.insert(
		self.connections,
		client.Closed:Connect(function()
			if opened == nil then
				opened = false
			end
			self:close("closed by the daemon")
		end)
	)
	table.insert(
		self.connections,
		client.MessageReceived:Connect(function(text)
			self:receive(text)
		end)
	)
	local deadline = os.clock() + OPEN_TIMEOUT
	while opened == nil and os.clock() < deadline do
		task.wait(0.05)
	end
	if not opened then
		self:close("could not open")
		return false
	end
	return not self.closed
end

function Transport:close(reason: string)
	if self.closed then
		return
	end
	self.closed = true
	self.open = false
	for _, connection in self.connections do
		connection:Disconnect()
	end
	if self.client then
		pcall(function()
			self.client:Close()
		end)
	end
	self.onClose(reason)
end

function Transport:receive(text: string)
	local ok, message = pcall(HttpService.JSONDecode, HttpService, text)
	if not ok or type(message) ~= "table" then
		return self:close("malformed frame")
	end
	if message.t == "frag" then
		local parts = self.fragments[message.fid]
		if not parts then
			parts = { n = message.n, count = 0 }
			self.fragments[message.fid] = parts
		end
		if parts[message.i + 1] == nil then
			parts[message.i + 1] = message.d
			parts.count += 1
		end
		if parts.count < parts.n then
			return
		end
		self.fragments[message.fid] = nil
		ok, message = pcall(HttpService.JSONDecode, HttpService, table.concat(parts, "", 1, parts.n))
		if not ok or type(message) ~= "table" then
			return self:close("malformed message")
		end
	end
	if message.t == "welcome" and self.session == nil then
		self.session = message.session
	end
	if message.session ~= self.session or message.seq ~= self.seqIn + 1 then
		return self:close("out of order")
	end
	self.seqIn += 1
	self.onMessage(message)
end

-- Cuts `text` into pieces of at most `size` bytes, never inside a UTF-8 sequence.
local function pieces(text: string, size: number): { string }
	local out = {}
	local start = 1
	while start <= #text do
		local stop = math.min(#text, start + size - 1)
		while stop < #text and stop > start do
			local nextByte = string.byte(text, stop + 1)
			if nextByte < 0x80 or nextByte >= 0xC0 then
				break
			end
			stop -= 1
		end
		table.insert(out, string.sub(text, start, stop))
		start = stop + 1
	end
	return out
end

function Transport:send(message: { [string]: any })
	if not self.open then
		return false
	end
	self.seqOut += 1
	message.session = self.session
	message.seq = self.seqOut
	local text = HttpService:JSONEncode(message)
	local frames = { text }
	if #text > FRAGMENT_BYTES then
		self.fid += 1
		frames = {}
		local parts = pieces(text, PIECE_BYTES)
		for i, piece in parts do
			table.insert(frames, HttpService:JSONEncode({ t = "frag", fid = self.fid, i = i - 1, n = #parts, d = piece }))
		end
	end
	for _, frame in frames do
		local ok = pcall(function()
			self.client:Send(frame)
		end)
		if not ok then
			self:close("send failed")
			return false
		end
	end
	return true
end

return Transport
