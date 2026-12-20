-- Fills the I8 figures (Sec. "Project management (I8)") from scripts/pm-evidence.sh --markdown, so the PDF
-- counts the revision it is built from and no commit has to refresh them. The divs #pm-share and #pm-members
-- in report/4c-integration.md hold the figures last committed; the build keeps those, with a warning, when
-- the script cannot run (no network, gh not logged in, or a shallow clone).
-- It counts HEAD when HEAD is on origin/main (a build of main or of a delivery tag), and origin/main
-- otherwise, since a branch's own commits are not changes on main yet.
local root = pandoc.path.directory(pandoc.path.directory(PANDOC_SCRIPT_FILE))
local script = pandoc.path.join({root, 'scripts', 'pm-evidence.sh'})

local function run(args)
  return pcall(pandoc.pipe, 'bash', {'-c', 'cd "$1" && shift && "$@"', '_', root, table.unpack(args)}, '')
end

local parts
local function figures()
  if parts == nil then
    local on_main = run({'git', 'merge-base', '--is-ancestor', 'HEAD', 'origin/main'})
    local ok, out = run({'bash', script, '--markdown', on_main and 'HEAD' or 'origin/main'})
    if ok then
      local share, members = out:match('^(.-)\n<!%-%- pm%-members %-%->\n(.*)$')
      parts = share and {['pm-share'] = share, ['pm-members'] = members} or false
    else
      parts = false
    end
    if not parts then
      pandoc.log.warn('pm-evidence.lua: scripts/pm-evidence.sh did not run; the I8 figures are the ones last committed')
    end
  end
  return parts
end

function Div(div)
  if div.identifier ~= 'pm-share' and div.identifier ~= 'pm-members' then return nil end
  local fresh = figures()
  if fresh then return pandoc.read(fresh[div.identifier], 'markdown').blocks end
  return div.content
end
