param(
  [switch]$Elevated
)

$ErrorActionPreference = 'Stop'

if ($Elevated) {
  $self = $MyInvocation.MyCommand.Path
  Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', "`"$self`"")
  exit 0
}

$project = Split-Path -Parent $MyInvocation.MyCommand.Path
$logs = Join-Path $project 'logs'
New-Item -ItemType Directory -Force -Path $logs | Out-Null
$pidFile = Join-Path $project 'watcher.pid'
$stopFlag = Join-Path $project 'watcher.stop'

if (Test-Path -LiteralPath $pidFile) {
  $oldPid = (Get-Content -LiteralPath $pidFile -Raw).Trim()
  if ($oldPid -match '^\d+$' -and (Get-Process -Id ([int]$oldPid) -ErrorAction SilentlyContinue)) {
    Write-Host "Watcher is already running (PID $oldPid). Use stop-watcher.ps1 to stop it."
    exit 0
  }
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
}

if (Test-Path -LiteralPath $stopFlag) {
  Remove-Item -LiteralPath $stopFlag -Force -ErrorAction SilentlyContinue
}

$outLog = Join-Path $logs 'watcher.log'
$errLog = Join-Path $logs 'watcher.err.log'
if (Test-Path -LiteralPath $outLog) {
  Move-Item -LiteralPath $outLog -Destination (Join-Path $logs 'watcher.prev.log') -Force
}
if (Test-Path -LiteralPath $errLog) {
  Move-Item -LiteralPath $errLog -Destination (Join-Path $logs 'watcher.err.prev.log') -Force
}

$node = (Get-Command node -ErrorAction Stop).Source
$process = Start-Process -FilePath $node -ArgumentList @('RiftCapture.mjs') -WorkingDirectory $project -WindowStyle Hidden -RedirectStandardOutput $outLog -RedirectStandardError $errLog -PassThru
Set-Content -LiteralPath $pidFile -Value $process.Id -Encoding ascii
for ($i = 0; $i -lt 8; $i++) {
  if ($process.WaitForExit(50)) { break }
}
if ($process.HasExited) {
  Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
  Write-Host "Watcher exited immediately (exit code $($process.ExitCode)). See logs:"
  if (Test-Path -LiteralPath $errLog) { Get-Content -LiteralPath $errLog | Select-Object -Last 20 | ForEach-Object { Write-Host "  $_" } }
  exit 1
}
Write-Host "Watcher started (PID $($process.Id)), armed and waiting for the next Summoner's Rift game."
Write-Host "Log: $outLog"
Write-Host "Stop with: powershell -ExecutionPolicy Bypass -File `"$project\stop-watcher.ps1`""
