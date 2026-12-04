local M = {}

function M.greet(name)
  return "hi " .. name
end

function M.forgotten()
  return 42
end

return M
