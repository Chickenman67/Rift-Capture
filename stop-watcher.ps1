param(
  [int]$TimeoutSeconds = 30
)

$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $MyInvocation.MyCommand.Path
$pidFile = Join-Path $project 'watcher.pid'
$stopFlag = Join-Path $project 'watcher.stop'

if (-not (Test-Path -LiteralPath $pidFile)) {
  Write-Host 'No watcher.pid found; the watcher does not appear to be running.'
  exit 0
}

$watcherPid = (Get-Content -LiteralPath $pidFile -Raw).Trim()
if ($watcherPid -notmatch '^\d+$') {
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  Write-Host 'Invalid watcher.pid; removed.'
  exit 0
}

$process = Get-Process -Id ([int]$watcherPid) -ErrorAction SilentlyContinue
if (-not $process) {
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  Write-Host 'Watcher process is not running; removed stale watcher.pid.'
  exit 0
}

New-Item -ItemType File -Force -Path $stopFlag | Out-Null
Write-Host "Asked watcher (PID $watcherPid) to stop gracefully... waiting up to $TimeoutSeconds s."
$waitMs = [Math]::Max(0, $TimeoutSeconds * 1000)
if ($process.WaitForExit($waitMs)) {
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $stopFlag -Force -ErrorAction SilentlyContinue
  Write-Host 'Watcher stopped.'
  exit 0
}
Write-Host "Watcher is still running (PID $watcherPid). It may be waiting for OBS to finish stopping the recording; check logs\watcher.log."
exit 1
