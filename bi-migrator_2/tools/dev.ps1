<#
.SYNOPSIS
  Start BI Migrator for development, from this project's own folders.

.EXAMPLE
  tools\dev.ps1                  # backend on http://127.0.0.1:8765 (Claude Code if it is on PATH, else a dry run)
  tools\dev.ps1 -Agent claude    # real migrations (a dry run writes nothing and only shows the flow)
  tools\dev.ps1 -Agent dry-run   # try the UI without running any agent
  tools\dev.ps1 -Web             # also start the Angular dev server on http://localhost:4200 (proxies /api to 8765)
#>
param(
  [ValidateSet('auto', 'claude', 'dry-run')][string]$Agent = 'auto',
  [switch]$Web,
  [int]$Port = 8765
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$python = Join-Path $root '.venv\Scripts\python.exe'
if (-not (Test-Path $python)) {
  Write-Error "No .venv in $root yet. Run: python -m venv .venv; .\.venv\Scripts\python.exe -m pip install -e .\server[dev]"
}
if (-not (Test-Path (Join-Path $root 'web\dist\web\browser\index.html'))) {
  Write-Warning "web\dist isn't built yet: run 'npm install' and 'npm run build' in web\ to use http://127.0.0.1:$Port, or start with -Web."
}
if ($Web) {
  Start-Process -FilePath 'npm.cmd' -ArgumentList @('start', '--', '--port', '4200') -WorkingDirectory (Join-Path $root 'web')
}
$env:BIM_AGENT = $Agent
Set-Location (Join-Path $root 'server')
& $python -m bim.main --port $Port
