local strings = require("luamod.helpers.strings")
local dates = require("luamod.helpers.dates")
local one = require("luamod.clone_one")
local two = require("luamod.clone_two")
local big = require("luamod.big")

local stale = 1

print(strings.greet(dates.fmt(1)), one.alpha({ 1 }), two.beta({ 2 }), big.big(3))
