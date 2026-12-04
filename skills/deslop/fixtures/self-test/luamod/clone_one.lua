local M = {}

function M.alpha(values)
  local total = 0
  for _, value in ipairs(values) do
    if value > 10 then
      total = total + value * 2
    elseif value < 0 then
      total = total - math.abs(value)
    else
      total = total + value
    end
  end
  return total
end

return M
