-- The status widget: opened only from the toolbar button, never by Tether itself.

local Widget = {}
Widget.__index = Widget

local MAX_NOTICES = 30

function Widget.new(plugin: Plugin)
	local self = setmetatable({}, Widget)
	self.status = "Not connected"
	self.warnings = {}
	self.notices = {}

	local toolbar = plugin:CreateToolbar("Tether")
	self.button = toolbar:CreateButton("Tether", "Tether sync status", "")
	self.button.ClickableWhenViewportHidden = true

	-- InitialEnabled false and overrideEnabledRestore true: it always starts closed
	local info = DockWidgetPluginGuiInfo.new(Enum.InitialDockState.Float, false, true, 360, 260, 260, 160)
	self.gui = plugin:CreateDockWidgetPluginGui("TetherStatus", info)
	self.gui.Title = "Tether"

	local text = Instance.new("TextLabel")
	text.Size = UDim2.fromScale(1, 1)
	text.BackgroundTransparency = 1
	text.TextXAlignment = Enum.TextXAlignment.Left
	text.TextYAlignment = Enum.TextYAlignment.Top
	text.TextWrapped = true
	text.RichText = false
	text.Font = Enum.Font.Code
	text.TextSize = 14
	text.TextColor3 = settings().Studio.Theme:GetColor(Enum.StudioStyleGuideColor.MainText)
	text.Parent = self.gui
	self.text = text

	self.button.Click:Connect(function()
		self.gui.Enabled = not self.gui.Enabled
	end)
	self.gui:GetPropertyChangedSignal("Enabled"):Connect(function()
		self.button:SetActive(self.gui.Enabled)
	end)
	self:render()
	return self
end

function Widget:render()
	local lines = { self.status }
	if #self.warnings > 0 then
		table.insert(lines, "")
		table.insert(lines, "Not synced:")
		for _, warning in self.warnings do
			table.insert(lines, "  " .. warning)
		end
	end
	if #self.notices > 0 then
		table.insert(lines, "")
		for i = #self.notices, 1, -1 do
			table.insert(lines, self.notices[i])
		end
	end
	self.text.Text = table.concat(lines, "\n")
end

function Widget:setStatus(text: string)
	self.status = text
	self:render()
end

function Widget:setWarnings(list: { string })
	self.warnings = list
	self:render()
end

function Widget:notice(level: string, text: string)
	table.insert(self.notices, `{os.date("%H:%M:%S")} {level}: {text}`)
	if #self.notices > MAX_NOTICES then
		table.remove(self.notices, 1)
	end
	self:render()
end

return Widget
