-- Finds the daemon that claims this place: `GET /tether/hello?placeId=` on every port of the range at
-- once. In a place no daemon claims, nothing is found and nothing is said.

local HttpService = game:GetService("HttpService")

local Discovery = {}

local TIMEOUT = 3

function Discovery.probe(port: number, placeId: number)
	local ok, response = pcall(function()
		return HttpService:RequestAsync({
			Url = `http://127.0.0.1:{port}/tether/hello?placeId={placeId}`,
			Method = "GET",
		})
	end)
	if not ok or type(response) ~= "table" or not response.Success then
		return nil
	end
	local decoded, body = pcall(HttpService.JSONDecode, HttpService, response.Body)
	if not decoded or type(body) ~= "table" or body.app ~= "tether" or body.claims ~= true then
		return nil
	end
	body.port = port
	return body
end

-- Returns the one daemon claiming `placeId`, or nil plus a reason when two checkouts claim it. The last good
-- port is asked alone first: one request when nothing moved.
function Discovery.find(placeId: number, first: number, last: number, preferred: number?)
	if placeId == 0 then
		return nil, nil
	end
	if preferred and preferred >= first and preferred <= last then
		local hit = Discovery.probe(preferred, placeId)
		if hit then
			return hit, nil
		end
	end
	local claims = {}
	local pending = 0
	for port = first, last do
		if port == preferred then
			continue
		end
		pending += 1
		task.spawn(function()
			local hit = Discovery.probe(port, placeId)
			if hit then
				table.insert(claims, hit)
			end
			pending -= 1
		end)
	end
	local deadline = os.clock() + TIMEOUT
	while pending > 0 and os.clock() < deadline do
		task.wait(0.05)
	end
	if #claims > 1 then
		local names = {}
		for _, claim in claims do
			table.insert(names, `{claim.checkout} (port {claim.port})`)
		end
		return nil, "Two checkouts claim this place: " .. table.concat(names, ", ") .. ". Remove it from one tether.json."
	end
	return claims[1], nil
end

return Discovery
