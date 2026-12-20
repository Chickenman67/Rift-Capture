#requires -Version 5.1
<#
  Rift Capture - desktop app (Windows PowerShell 5.1 + WinForms, zero installs).

  Starts the Node watcher hidden, shows what it is doing by following
  logs\watcher.log, and stops the watcher gracefully (finalizing any active
  OBS recording) when the window is closed or "Stop & Exit" is clicked.
#>

$ErrorActionPreference = 'Stop'

$script:ProjectDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$script:LogsDir = Join-Path $script:ProjectDir 'logs'
$script:OutLog = Join-Path $script:LogsDir 'watcher.log'
$script:ErrLog = Join-Path $script:LogsDir 'watcher.err.log'
$script:PidFile = Join-Path $script:ProjectDir 'watcher.pid'
$script:StopFlag = Join-Path $script:ProjectDir 'watcher.stop'
$script:IconPath = Join-Path $script:ProjectDir 'RiftCapture.ico'
$script:ConfigPath = Join-Path $script:ProjectDir 'config.json'
$script:loadingConfig = $false

# ---------------------------------------------------------------------------
# Single instance: named mutex; a second launch brings the first window forward.
# ---------------------------------------------------------------------------
$script:GuiMutex = [System.Threading.Mutex]::new($false, 'Local\RiftCaptureGuiMutex')
$acquired = $false
try {
  $acquired = $script:GuiMutex.WaitOne(0)
} catch [System.Threading.AbandonedMutexException] {
  $acquired = $true
}
if (-not $acquired) {
  $activated = $false
  try {
    $wsh = New-Object -ComObject WScript.Shell
    for ($i = 0; $i -lt 12 -and -not $activated; $i++) {
      $activated = $wsh.AppActivate('Rift Capture')
      if (-not $activated) { Start-Sleep -Milliseconds 150 }
    }
    if (-not $activated) {
      [void]$wsh.Popup("Rift Capture is already running.`nLook for its window on the taskbar.", 4, 'Rift Capture', 64)
    }
  } catch {
    # Exiting without starting a second watcher is the important part.
  }
  try { $script:GuiMutex.Dispose() } catch {}
  exit 0
}

Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()
[System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)

# AppUserModelID for taskbar pinning grouping
try {
  $null = Add-Type -TypeDefinition @"
  using System;
  using System.Runtime.InteropServices;
  public class AppIdHelper {
    [DllImport("shell32.dll", SetLastError = true)]
    public static extern int SetCurrentProcessExplicitAppUserModelID([MarshalAs(UnmanagedType.LPWStr)] string AppID);
  }
"@ -ErrorAction SilentlyContinue
  [AppIdHelper]::SetCurrentProcessExplicitAppUserModelID('RiftCapture.Desktop')
} catch {}

# Ensure shortcut exists with AppUserModelID / proper properties
$script:ShortcutPath = Join-Path $script:ProjectDir 'Rift Capture.lnk'
if (-not (Test-Path -LiteralPath $script:ShortcutPath)) {
  try {
    $wsh = New-Object -ComObject WScript.Shell
    $shortcut = $wsh.CreateShortcut($script:ShortcutPath)
    $shortcut.TargetPath = 'powershell.exe'
    $shortcut.Arguments = "-NoProfile -ExecutionPolicy Bypass -STA -WindowStyle Hidden -File `"$script:ProjectDir\RiftCapture.ps1`""
    $shortcut.WorkingDirectory = $script:ProjectDir
    if (Test-Path -LiteralPath $script:IconPath) {
      $shortcut.IconLocation = $script:IconPath
    }
    $shortcut.Description = "Rift Capture - Automatic Summoner's Rift Recorder"
    $shortcut.Save()
  } catch {}
}

# ---------------------------------------------------------------------------
# Colors / theme
# ---------------------------------------------------------------------------
$script:C_Bg      = [System.Drawing.Color]::FromArgb(10, 20, 40)     # hextech navy
$script:C_Header  = [System.Drawing.Color]::FromArgb(15, 29, 56)
$script:C_Card    = [System.Drawing.Color]::FromArgb(16, 31, 59)
$script:C_CardBrd = [System.Drawing.Color]::FromArgb(42, 65, 107)
$script:C_Text    = [System.Drawing.Color]::FromArgb(240, 230, 210)  # parchment
$script:C_Sub     = [System.Drawing.Color]::FromArgb(147, 164, 195)
$script:C_LogBg   = [System.Drawing.Color]::FromArgb(6, 13, 26)
$script:C_LogText = [System.Drawing.Color]::FromArgb(185, 200, 224)
$script:C_Gold    = [System.Drawing.Color]::FromArgb(200, 170, 110)
$script:C_Teal    = [System.Drawing.Color]::FromArgb(88, 214, 194)
$script:C_Blue    = [System.Drawing.Color]::FromArgb(127, 184, 255)
$script:C_Purple  = [System.Drawing.Color]::FromArgb(167, 139, 250)
$script:C_Amber   = [System.Drawing.Color]::FromArgb(242, 184, 75)
$script:C_Red     = [System.Drawing.Color]::FromArgb(255, 107, 107)
$script:C_RecRed  = [System.Drawing.Color]::FromArgb(255, 90, 110)
$script:C_Muted   = [System.Drawing.Color]::FromArgb(143, 163, 196)

# ---------------------------------------------------------------------------
# State
# ---------------------------------------------------------------------------
$script:closing = $false
$script:allowClose = $false
$script:inTick = $false
$script:stopDialogOpen = $false
$script:stopDeadline = [DateTime]::MaxValue
$script:pendingExitSince = $null
$script:exitHandled = $false
$script:watcherProc = $null
$script:watcherPid = $null
$script:adopted = $false
$script:lastErrorLine = ''
$script:stateTitle = 'STARTING'
$script:stateColor = $script:C_Gold
$script:pulseOn = $false
$script:logOffsets = @{ out = [long]0; err = [long]0 }
$script:pendingText = @{ out = ''; err = '' }
$script:recordingsFolder = $null

$script:nodePath = $null
try {
  $nodeCmd = Get-Command node -ErrorAction Stop
  $script:nodePath = $nodeCmd.Source
} catch {
  $fallbackDir = [Environment]::GetFolderPath('ProgramFiles')
  if ($fallbackDir) {
    $fallback = Join-Path $fallbackDir 'nodejs\node.exe'
    if (Test-Path -LiteralPath $fallback) { $script:nodePath = $fallback }
  }
}

if (-not (Test-Path -LiteralPath $script:LogsDir)) {
  New-Item -ItemType Directory -Force -Path $script:LogsDir | Out-Null
}

# ---------------------------------------------------------------------------
# Log display + state derivation
# ---------------------------------------------------------------------------
$script:uiLogBatch = [System.Text.StringBuilder]::new()
$script:logBatching = $false

function Flush-UiLog {
  if ($script:uiLogBatch.Length -eq 0) { return }
  $chunk = $script:uiLogBatch.ToString()
  [void]$script:uiLogBatch.Clear()
  if (-not $script:logBox) { return }
  try {
    $script:logBox.AppendText($chunk)
    if ($script:logBox.TextLength -gt 150000) {
      $script:logBox.Text = $script:logBox.Text.Substring($script:logBox.TextLength - 100000)
    }
    $script:logBox.SelectionStart = $script:logBox.TextLength
    $script:logBox.ScrollToCaret()
  } catch {
    # never let UI logging break the watcher control
  }
}

function Add-UiLog {
  param([string]$text)
  if (-not $script:logBox) { return }
  [void]$script:uiLogBatch.Append($text).Append("`r`n")
  if (-not $script:logBatching) { Flush-UiLog }
}

function Set-Status {
  param([string]$Title, [System.Drawing.Color]$Color, [string]$Detail)
  $script:stateTitle = $Title
  $script:stateColor = $Color
  if ($script:lblState) {
    $script:lblState.Text = $Title
    $script:lblState.ForeColor = $Color
  }
  if ($script:lblDetail) {
    $script:lblDetail.Text = $Detail
  }
  if ($script:statusCard) {
    try { $script:statusCard.Invalidate() } catch {}
  }
}

function Get-RecordedPathFromMessage {
  param([string]$msg)
  $m = [regex]::Match($msg, 'Recording stopped[^:]*:\s*(.+?)\s*$')
  if ($m.Success) { return $m.Groups[1].Value.Trim() }
  return $null
}

function Update-StateFromMessage {
  param([string]$msg, [string]$stream)

  if ($stream -eq 'err') {
    if ($script:closing) { return }
    $trim = $msg.Trim()
    if ($trim) { Set-Status 'ERROR' $script:C_Red $trim }
    return
  }

  if ($msg -match 'Stop flag detected|Received SIG(INT|TERM|BREAK)') {
    Set-Status 'STOPPING...' $script:C_Amber 'Finalizing any active recording and shutting down...'
    return
  }
  if ($msg -match 'Watcher stopped\.') {
    if (-not $script:closing) {
      Set-Status 'STOPPED' $script:C_Muted 'Watcher stopped.'
    }
    return
  }
  if ($script:closing) {
    if ($msg -match 'Stopping OBS recording') {
      Set-Status 'STOPPING...' $script:C_Amber 'Stopping the OBS recording and saving the file...'
    } elseif ($msg -match 'Recording stopped') {
      $p = Get-RecordedPathFromMessage $msg
      if ($p) {
        Set-Status 'STOPPING...' $script:C_Amber "Recording saved: $p - finishing shutdown..."
      } else {
        Set-Status 'STOPPING...' $script:C_Amber 'Recording stopped - finishing shutdown...'
      }
    }
    return
  }

  if ($msg -match "Watcher armed\. Waiting for a Summoner's") {
    Set-Status 'ARMED' $script:C_Teal 'Waiting for League of Legends to start...'
    return
  }
  if ($msg -match 'League game process detected') {
    Set-Status 'CHECKING GAME' $script:C_Blue "League of Legends is running - checking for Summoner's Rift..."
    return
  }
  if ($msg -match 'Loading screen detected') {
    Set-Status 'LOADING SCREEN' $script:C_Purple 'Waiting for gameplay to begin - not recording yet'
    return
  }
  if ($msg -match "Ignoring .*not Summoner's Rift") {
    Set-Status 'IGNORED' $script:C_Amber "Not Summoner's Rift (CLASSIC) - ignoring this game, waiting for the next one"
    return
  }
  if ($msg -match 'Game is running; waiting for the Live Client API') {
    Set-Status 'CHECKING GAME' $script:C_Blue 'League is running - waiting for the Live Client API...'
    return
  }
  if ($msg -match 'OBS is not running; launching') {
    Set-Status 'STARTING OBS' $script:C_Amber 'Launching OBS Studio...'
    return
  }
  if ($msg -match 'OBS was launched through Windows elevation') {
    Set-Status 'STARTING OBS' $script:C_Amber 'OBS launch requested - approve the UAC prompt if Windows shows one'
    return
  }
  if ($msg -match 'OBS is starting in the background at startup') {
    if ($script:stateTitle -eq 'ARMED' -or $script:stateTitle -eq 'STARTING OBS') {
      Set-Status 'ARMED' $script:C_Teal 'OBS is starting in the background - waiting for League of Legends to start...'
    }
    return
  }
  if ($msg -match 'OBS is running but its WebSocket server is not reachable') {
    Set-Status 'STARTING OBS' $script:C_Amber 'Waiting for OBS WebSocket to respond...'
    return
  }
  if ($msg -match 'Switched OBS scene to') {
    Set-Status 'STARTING RECORDING' $script:C_Amber 'Switched OBS scene - starting recording...'
    return
  }
  if ($msg -match 'OBS was already recording') {
    Set-Status 'STARTING RECORDING' $script:C_Amber 'OBS is already recording - it will be stopped when the game ends'
    return
  }
  if ($msg -match 'Recording started') {
    if ($msg -match 'adopted existing OBS recording') {
      Set-Status 'RECORDING' $script:C_RecRed 'Recording gameplay with OBS (adopted an existing recording)'
    } else {
      Set-Status 'RECORDING' $script:C_RecRed "Capturing Summoner's Rift gameplay with OBS..."
    }
    return
  }
  if ($msg -match 'Game process exited\. Watcher armed again') {
    Set-Status 'ARMED' $script:C_Teal 'Waiting for League of Legends to start...'
    return
  }
  if ($msg -match 'Stopping OBS recording') {
    Set-Status 'FINISHING RECORDING' $script:C_Amber 'Stopping OBS and saving the recording...'
    return
  }
  if ($msg -match 'Recording stopped') {
    $p = Get-RecordedPathFromMessage $msg
    if ($p) {
      Set-Status 'SAVED' $script:C_Teal "Saved to $p"
    } else {
      Set-Status 'SAVED' $script:C_Teal 'Recording finalized.'
    }
    return
  }
  if ($msg -match 'OBS recording was stopped outside the watcher|OBS is no longer recording') {
    Set-Status 'NOT RECORDING' $script:C_Muted 'Recording was stopped in OBS - not restarting for this game'
    return
  }
  if ($msg -match 'Lost connection to OBS while recording|OBS connection lost while recording|OBS WebSocket is not connected') {
    Set-Status 'OBS DISCONNECTED' $script:C_Amber 'Lost connection to OBS - trying to reconnect and resume...'
    return
  }
  if ($msg -match 'Game API stopped listening') {
    Set-Status 'FINISHING RECORDING' $script:C_Amber 'Game client closed - stopping the recording...'
    return
  }
  if ($msg -match 'Game API no longer reports live gameplay') {
    Set-Status 'RECORDING' $script:C_Amber 'Game API stopped reporting gameplay - will stop if it stays unavailable'
    return
  }
  if ($msg -match 'Failed to start recording|Could not connect to OBS|OBS scene ".*" was not found') {
    $script:lastErrorLine = $msg.Trim()
    Set-Status 'OBS ISSUE' $script:C_Red "$msg (retrying automatically)"
    return
  }
  if ($msg -match 'could not be confirmed stopped') {
    Set-Status 'OBS WARNING' $script:C_Red $msg
    return
  }
  if ($msg -match '^Unexpected error|^Fatal:') {
    $script:lastErrorLine = $msg.Trim()
    Set-Status 'ERROR' $script:C_Red $msg
    return
  }
  if ($msg -match 'OBS WebSocket server is disabled') {
    $script:lastErrorLine = $msg.Trim()
    Set-Status 'ERROR' $script:C_Red 'OBS WebSocket is disabled in OBS settings.'
    return
  }
  if ($msg -match 'authentication failed') {
    $script:lastErrorLine = $msg.Trim()
    Set-Status 'ERROR' $script:C_Red "OBS WebSocket authentication failed: $msg"
    return
  }
}

function Handle-LogLine {
  param([string]$line, [string]$stream)
  if ($null -eq $line) { return }
  $trim = $line.TrimEnd()
  if ($trim.Length -eq 0) { return }

  $display = $trim
  $msg = $trim
  if ($trim -match '^(\d{4}-\d{2}-\d{2}T\S+)\s+\[([^\]]+)\]\s*(.*)$') {
    $tsRaw = $matches[1]
    $comp = $matches[2]
    $msg = $matches[3]
    $tsText = ''
    try { $tsText = [DateTimeOffset]::Parse($tsRaw).LocalDateTime.ToString('HH:mm:ss') } catch { $tsText = '' }
    if ($tsText) { $display = "[$tsText] [$comp] $msg" } else { $display = "[$comp] $msg" }
  } elseif ($trim -match '^(\d{4}-\d{2}-\d{2}T\S+)\s+(.*)$') {
    $tsRaw = $matches[1]
    $msg = $matches[2]
    try {
      $display = '[' + [DateTimeOffset]::Parse($tsRaw).LocalDateTime.ToString('HH:mm:ss') + '] ' + $msg
    } catch {
      $display = $trim
    }
  }

  if ($stream -eq 'err') {
    $display = "[err] $msg"
    if ($msg.Trim()) { $script:lastErrorLine = $msg.Trim() }
  }

  Add-UiLog $display
  Update-StateFromMessage $msg $stream
}

function Read-NewLog {
  param([string]$Path, [string]$Key)
  if (-not (Test-Path -LiteralPath $Path)) { return }
  $fs = $null
  try {
    $fs = [System.IO.File]::Open(
      $Path,
      [System.IO.FileMode]::Open,
      [System.IO.FileAccess]::Read,
      ([System.IO.FileShare]::ReadWrite -bor [System.IO.FileShare]::Delete)
    )
    $len = $fs.Length
    $off = [long]$script:logOffsets[$Key]
    if ($len -lt $off) { $off = [long]0 }
    if ($len -eq $off) { return }
    [void]$fs.Seek($off, [System.IO.SeekOrigin]::Begin)
    $remaining = $len - $off
    $toRead = [int][Math]::Min($remaining, [long]262144)
    if ($toRead -le 0) { return }
    $buf = [byte[]]::new($toRead)
    $read = $fs.Read($buf, 0, $toRead)
    $script:logOffsets[$Key] = [long]($off + $read)
    $text = [System.Text.Encoding]::UTF8.GetString($buf, 0, $read)
    $combined = $script:pendingText[$Key] + $text
    $parts = $combined -split "\r?\n"
    $script:pendingText[$Key] = $parts[$parts.Count - 1]
    for ($i = 0; $i -lt $parts.Count - 1; $i++) {
      Handle-LogLine $parts[$i] $Key
    }
  } catch {
    # file may not exist yet or be mid-rotation
  } finally {
    if ($fs) { try { $fs.Dispose() } catch {} }
  }
}

# ---------------------------------------------------------------------------
# Watcher process control
# ---------------------------------------------------------------------------
function Get-ExistingWatcherPid {
  if (-not (Test-Path -LiteralPath $script:PidFile)) { return $null }
  $raw = ''
  try { $raw = (Get-Content -LiteralPath $script:PidFile -Raw -ErrorAction Stop).Trim() } catch { return $null }
  if ($raw -notmatch '^\d+$') {
    Remove-Item -LiteralPath $script:PidFile -Force -ErrorAction SilentlyContinue
    return $null
  }
  $procId = [int]$raw
  $p = Get-Process -Id $procId -ErrorAction SilentlyContinue
  if (-not $p) {
    Remove-Item -LiteralPath $script:PidFile -Force -ErrorAction SilentlyContinue
    return $null
  }
  if ($p.ProcessName -notmatch '^node') {
    Remove-Item -LiteralPath $script:PidFile -Force -ErrorAction SilentlyContinue
    return $null
  }
  # Make sure this is our watcher and not a recycled PID.
  $cmd = $null
  try {
    $cim = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction Stop
    if ($cim) { $cmd = $cim.CommandLine }
  } catch {
    $cmd = $null
  }
  if ($cmd -and ($cmd -notmatch 'RiftCapture\.mjs')) {
    Remove-Item -LiteralPath $script:PidFile -Force -ErrorAction SilentlyContinue
    return $null
  }
  return $procId
}

function Test-WatcherAlive {
  if ($script:watcherProc) {
    try {
      $script:watcherProc.Refresh()
      if (-not $script:watcherProc.HasExited) { return $true }
      return $false
    } catch {
      # fall through to the PID check
    }
  }
  if ($script:watcherPid) {
    try {
      $p = Get-Process -Id $script:watcherPid -ErrorAction Stop
      if ($p.ProcessName -match '^node') {
        $script:watcherProc = $p
        return $true
      }
      $script:watcherProc = $null
    } catch {
      $script:watcherProc = $null
    }
  }
  return $false
}

function Remove-RuntimeFiles {
  Remove-Item -LiteralPath $script:StopFlag -Force -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $script:PidFile -Force -ErrorAction SilentlyContinue
}

function Start-Watcher {
  if ($script:watcherPid -and (Test-WatcherAlive)) { return }
  $script:startAgainBtn.Visible = $false
  $script:stopBtn.Enabled = $true
  $script:pendingExitSince = $null
  $script:exitHandled = $false
  $script:lastErrorLine = ''
  $script:logOffsets.out = [long]0
  $script:logOffsets.err = [long]0
  $script:pendingText.out = ''
  $script:pendingText.err = ''
  try { $script:logBox.Clear() } catch {}

  Remove-Item -LiteralPath $script:StopFlag -Force -ErrorAction SilentlyContinue

  # Rotate previous logs just like start-watcher.ps1 does.
  try {
    if (Test-Path -LiteralPath $script:OutLog) {
      Move-Item -LiteralPath $script:OutLog -Destination (Join-Path $script:LogsDir 'watcher.prev.log') -Force
    }
  } catch {}
  try {
    if (Test-Path -LiteralPath $script:ErrLog) {
      Move-Item -LiteralPath $script:ErrLog -Destination (Join-Path $script:LogsDir 'watcher.err.prev.log') -Force
    }
  } catch {}

  Set-Status 'STARTING' $script:C_Gold 'Starting the watcher...'
  Add-UiLog '[Rift Capture] Starting watcher...'

  if (-not $script:nodePath) {
    $msg = 'Node.js was not found. Install Node.js 22+ or add node.exe to PATH.'
    $script:lastErrorLine = $msg
    Set-Status 'ERROR' $script:C_Red $msg
    Add-UiLog "[Rift Capture] ERROR: $msg"
    $script:startAgainBtn.Visible = $true
    return
  }

  try {
    $proc = Start-Process -FilePath $script:nodePath -ArgumentList @('RiftCapture.mjs') `
      -WorkingDirectory $script:ProjectDir -WindowStyle Hidden `
      -RedirectStandardOutput $script:OutLog -RedirectStandardError $script:ErrLog -PassThru
  } catch {
    $msg = "Could not start Node.js: $($_.Exception.Message)"
    $script:lastErrorLine = $msg
    Set-Status 'ERROR' $script:C_Red $msg
    Add-UiLog "[Rift Capture] ERROR: $msg"
    $script:startAgainBtn.Visible = $true
    return
  }

  $script:watcherProc = $proc
  $script:watcherPid = $proc.Id
  $script:adopted = $false
  $script:exitHandled = $false
  try {
    Set-Content -LiteralPath $script:PidFile -Value $proc.Id -Encoding ascii
  } catch {}
  Add-UiLog "[Rift Capture] Watcher started (PID $($proc.Id))."
}

function Finish-Closing {
  Remove-RuntimeFiles
  $script:closing = $false
  $script:allowClose = $true
  try { $script:tickTimer.Stop() } catch {}
  try { $script:form.Close() } catch {}
}

function Begin-Shutdown {
  if ($script:closing) { return }
  $script:closing = $true
  $script:allowClose = $false
  $script:stopDialogOpen = $false
  $script:startAgainBtn.Enabled = $false
  $script:stopBtn.Enabled = $false
  Set-Status 'STOPPING...' $script:C_Amber 'Finalizing any active recording and stopping the watcher...'
  Add-UiLog '[Rift Capture] Closing requested - asking the watcher to stop gracefully...'
  try {
    [System.IO.File]::WriteAllText($script:StopFlag, '')
  } catch {
    Add-UiLog "[Rift Capture] Could not write stop flag: $($_.Exception.Message)"
  }
  $script:stopDeadline = (Get-Date).AddSeconds(30)
}

function Handle-WatcherExit {
  if ($script:exitHandled) { return }
  $script:exitHandled = $true
  $script:pendingExitSince = $null

  $exitCode = $null
  if ($script:watcherProc) {
    try {
      $script:watcherProc.Refresh()
      if ($script:watcherProc.HasExited) { $exitCode = $script:watcherProc.ExitCode }
    } catch {}
  }

  # Drain anything written just before exit.
  $script:logBatching = $true
  try {
    Read-NewLog -Path $script:OutLog -Key 'out'
    Read-NewLog -Path $script:ErrLog -Key 'err'
  } finally {
    $script:logBatching = $false
    Flush-UiLog
  }

  $wasClosing = $script:closing
  $script:watcherProc = $null
  $script:watcherPid = $null
  $script:adopted = $false
  Remove-Item -LiteralPath $script:PidFile -Force -ErrorAction SilentlyContinue

  if ($wasClosing) {
    Finish-Closing
    return
  }

  $codeText = 'exit code unknown'
  if ($null -ne $exitCode) { $codeText = "exit code $exitCode" }
  $detail = "The background watcher exited unexpectedly ($codeText). Click Start Again to restart."
  if ($script:lastErrorLine) { $detail = "Watcher exited ($codeText): $($script:lastErrorLine) - click Start Again to restart." }
  Set-Status 'WATCHER STOPPED' $script:C_Red $detail
  Add-UiLog "[Rift Capture] Watcher exited unexpectedly ($codeText)."
  $script:startAgainBtn.Enabled = $true
  $script:startAgainBtn.Visible = $true
  $script:stopBtn.Enabled = $true
}

function Show-StopTimeout {
  $pidToStop = $script:watcherPid
  $script:stopDialogOpen = $true
  try {
    $text = "The watcher (PID $pidToStop) has not stopped after 30 seconds.`n`n" +
            "It may be waiting for OBS to finish saving the recording.`n`n" +
            "Yes = force-stop the watcher and exit (only if it is truly stuck).`n" +
            "No  = keep waiting another 30 seconds."
    $result = [System.Windows.Forms.MessageBox]::Show(
      $script:form,
      $text,
      'Rift Capture - Still Stopping',
      [System.Windows.Forms.MessageBoxButtons]::YesNo,
      [System.Windows.Forms.MessageBoxIcon]::Warning,
      [System.Windows.Forms.MessageBoxDefaultButton]::Button2
    )
  } finally {
    $script:stopDialogOpen = $false
  }
  if ($result -eq [System.Windows.Forms.DialogResult]::Yes) {
    Add-UiLog "[Rift Capture] Watcher (PID $pidToStop) still running after 30s - force stopping it now."
    try {
      if ($script:watcherProc -and -not $script:watcherProc.HasExited) {
        $script:watcherProc.Kill()
      } else {
        Stop-Process -Id $pidToStop -Force -ErrorAction SilentlyContinue
      }
    } catch {}
    $script:pendingExitSince = $null
  } else {
    $script:stopDeadline = (Get-Date).AddSeconds(30)
    Set-Status 'STOPPING...' $script:C_Amber 'Still stopping - waiting for OBS to finish saving the recording...'
  }
}

function Invoke-Poll {
  if ($script:inTick) { return }
  $script:inTick = $true
  try {
    $script:logBatching = $true
    try {
      Read-NewLog -Path $script:OutLog -Key 'out'
      Read-NewLog -Path $script:ErrLog -Key 'err'
    } finally {
      $script:logBatching = $false
      Flush-UiLog
    }

    if ($script:stateTitle -eq 'RECORDING') {
      $script:pulseOn = -not $script:pulseOn
      if ($script:statusCard) { try { $script:statusCard.Invalidate() } catch {} }
    } elseif ($script:pulseOn) {
      $script:pulseOn = $false
      if ($script:statusCard) { try { $script:statusCard.Invalidate() } catch {} }
    }

    if ($script:stopDialogOpen) { return }

    if ($script:watcherPid) {
      if (Test-WatcherAlive) {
        $script:pendingExitSince = $null
        if ($script:closing -and ((Get-Date) -gt $script:stopDeadline)) {
          Show-StopTimeout
        }
      } else {
        if ($null -eq $script:pendingExitSince) {
          $script:pendingExitSince = Get-Date
        } elseif (((Get-Date) - $script:pendingExitSince).TotalMilliseconds -ge 100) {
          Handle-WatcherExit
        }
      }
    }
  } catch {
    Add-UiLog "[Rift Capture] UI error: $($_.Exception.Message)"
  } finally {
    $script:inTick = $false
  }
}

function Initialize-Watcher {
  $existingPid = Get-ExistingWatcherPid
  if ($existingPid) {
    $script:watcherPid = $existingPid
    try {
      $script:watcherProc = [System.Diagnostics.Process]::GetProcessById($existingPid)
    } catch {
      $script:watcherProc = $null
    }
    $script:adopted = $true
    $script:exitHandled = $false
    $script:pendingExitSince = $null
    $script:logOffsets.out = [long]0
    $script:logOffsets.err = [long]0
    $script:pendingText.out = ''
    $script:pendingText.err = ''
    Set-Status 'ARMED' $script:C_Teal "Existing watcher detected (PID $existingPid) - monitoring it..."
    Add-UiLog "[Rift Capture] Found an existing watcher (PID $existingPid); monitoring it instead of starting another."
    return
  }
  Start-Watcher
}


function Get-RecordingsFolder {
  if ($script:recordingsFolder) { return $script:recordingsFolder }
  $candidates = @()
  $profilesRoot = Join-Path $env:APPDATA 'obs-studio\basic\profiles'
  if (Test-Path -LiteralPath $profilesRoot) {
    $inis = @()
    try {
      $inis = Get-ChildItem -LiteralPath $profilesRoot -Recurse -Filter 'basic.ini' -ErrorAction SilentlyContinue |
        Sort-Object LastWriteTime -Descending
    } catch {}
    foreach ($ini in $inis) {
      try {
        $text = Get-Content -LiteralPath $ini.FullName -Raw -ErrorAction Stop
        $m = [regex]::Match($text, '(?im)^\s*RecFilePath\s*=\s*(.+?)\s*$')
        if ($m.Success) {
          $p = $m.Groups[1].Value.Trim().Trim('"').Trim("'") -replace '/', '\'
          if ($p -and ($candidates -notcontains $p)) { $candidates += $p }
        }
      } catch {}
    }
  }
  foreach ($c in $candidates) {
    if (Test-Path -LiteralPath $c) {
      $script:recordingsFolder = $c
      return $c
    }
  }
  if ($candidates.Count -gt 0) {
    $script:recordingsFolder = $candidates[0]
    return $candidates[0]
  }
  $videos = [Environment]::GetFolderPath('MyVideos')
  if ($videos) { return $videos }
  if ($env:USERPROFILE) { return (Join-Path $env:USERPROFILE 'Videos') }
  return ''
}

# ---------------------------------------------------------------------------
# Build the window
# ---------------------------------------------------------------------------
$script:form = [System.Windows.Forms.Form]::new()
$script:form.Text = 'Rift Capture'
$script:form.ClientSize = [System.Drawing.Size]::new(840, 614)
$script:form.StartPosition = [System.Windows.Forms.FormStartPosition]::CenterScreen
$script:form.FormBorderStyle = [System.Windows.Forms.FormBorderStyle]::FixedSingle
$script:form.MaximizeBox = $false
$script:form.MinimizeBox = $true
$script:form.ShowInTaskbar = $true
$script:form.BackColor = $script:C_Bg
$script:form.ForeColor = $script:C_Text
$script:form.Font = [System.Drawing.Font]::new('Segoe UI', [single]9.5)

try {
  if (Test-Path -LiteralPath $script:IconPath) {
    $script:form.Icon = [System.Drawing.Icon]::new($script:IconPath)
  }
} catch {}

# Header
$header = [System.Windows.Forms.Panel]::new()
$header.Location = [System.Drawing.Point]::new(0, 0)
$header.Size = [System.Drawing.Size]::new(840, 96)
$header.BackColor = $script:C_Header
$script:form.Controls.Add($header)

$goldLine = [System.Windows.Forms.Panel]::new()
$goldLine.Location = [System.Drawing.Point]::new(0, 94)
$goldLine.Size = [System.Drawing.Size]::new(840, 2)
$goldLine.BackColor = $script:C_Gold
$header.Controls.Add($goldLine)

$iconBox = [System.Windows.Forms.PictureBox]::new()
$iconBox.Location = [System.Drawing.Point]::new(24, 17)
$iconBox.Size = [System.Drawing.Size]::new(62, 62)
$iconBox.SizeMode = [System.Windows.Forms.PictureBoxSizeMode]::Zoom
$iconBox.BackColor = $script:C_Header
$iconBox.TabStop = $false
try {
  if (Test-Path -LiteralPath $script:IconPath) {
    $icon64 = [System.Drawing.Icon]::new($script:IconPath, 64, 64)
    $iconBox.Image = $icon64.ToBitmap()
  }
} catch {}
$header.Controls.Add($iconBox)

$titleLbl = [System.Windows.Forms.Label]::new()
$titleLbl.Text = 'Rift Capture'
$titleLbl.Font = [System.Drawing.Font]::new('Georgia', [single]25, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Point)
$titleLbl.ForeColor = $script:C_Text
$titleLbl.BackColor = $script:C_Header
$titleLbl.AutoSize = $true
$titleLbl.Location = [System.Drawing.Point]::new(102, 13)
$titleLbl.UseMnemonic = $false
$header.Controls.Add($titleLbl)

$subLbl = [System.Windows.Forms.Label]::new()
$subLbl.Text = "Summoner's Rift Auto Recorder  |  OBS Studio"
$subLbl.Font = [System.Drawing.Font]::new('Segoe UI', [single]9.5)
$subLbl.ForeColor = $script:C_Gold
$subLbl.BackColor = $script:C_Header
$subLbl.AutoSize = $true
$subLbl.Location = [System.Drawing.Point]::new(105, 61)
$subLbl.UseMnemonic = $false
$header.Controls.Add($subLbl)

# Status card (custom painted)
$script:statusCard = [System.Windows.Forms.Panel]::new()
$script:statusCard.Location = [System.Drawing.Point]::new(24, 112)
$script:statusCard.Size = [System.Drawing.Size]::new(792, 112)
$script:statusCard.BackColor = $script:C_Bg
$script:form.Controls.Add($script:statusCard)

$script:statusCard.Add_Paint({
  param($sender, $e)
  $g = $e.Graphics
  $g.SmoothingMode = [System.Drawing.Drawing2D.SmoothingMode]::AntiAlias
  $w = $sender.Width
  $h = $sender.Height
  $path = [System.Drawing.Drawing2D.GraphicsPath]::new()
  $d = 22
  $path.AddArc(0, 0, $d, $d, 180, 90)
  $path.AddArc($w - $d - 1, 0, $d, $d, 270, 90)
  $path.AddArc($w - $d - 1, $h - $d - 1, $d, $d, 0, 90)
  $path.AddArc(0, $h - $d - 1, $d, $d, 90, 90)
  $path.CloseFigure()
  $bg = [System.Drawing.SolidBrush]::new($script:C_Card)
  $g.FillPath($bg, $path)
  $bg.Dispose()
  $pen = [System.Drawing.Pen]::new($script:C_CardBrd, [single]1)
  $g.DrawPath($pen, $path)
  $pen.Dispose()
  $col = $script:stateColor
  if ($script:pulseOn -and $script:stateTitle -eq 'RECORDING') {
    $col = [System.Drawing.Color]::FromArgb(255, [Math]::Min(255, [int]$col.R + 30), [Math]::Min(255, [int]$col.G + 25), [Math]::Min(255, [int]$col.B + 25))
  }
  $halo = [System.Drawing.Pen]::new([System.Drawing.Color]::FromArgb(75, $col.R, $col.G, $col.B), [single]2)
  $g.DrawEllipse($halo, 20, 23, 26, 26)
  $halo.Dispose()
  $dot = [System.Drawing.SolidBrush]::new($col)
  $g.FillEllipse($dot, 27, 30, 12, 12)
  $dot.Dispose()
  $path.Dispose()
})

$script:lblState = [System.Windows.Forms.Label]::new()
$script:lblState.AutoSize = $false
$script:lblState.Location = [System.Drawing.Point]::new(58, 15)
$script:lblState.Size = [System.Drawing.Size]::new(712, 38)
$script:lblState.Font = [System.Drawing.Font]::new('Segoe UI', [single]19.5, [System.Drawing.FontStyle]::Bold, [System.Drawing.GraphicsUnit]::Point)
$script:lblState.ForeColor = $script:C_Gold
$script:lblState.BackColor = $script:C_Card
$script:lblState.Text = 'STARTING'
$script:lblState.UseMnemonic = $false
$script:lblState.AutoEllipsis = $true
$script:statusCard.Controls.Add($script:lblState)

$script:lblDetail = [System.Windows.Forms.Label]::new()
$script:lblDetail.AutoSize = $false
$script:lblDetail.Location = [System.Drawing.Point]::new(60, 57)
$script:lblDetail.Size = [System.Drawing.Size]::new(712, 42)
$script:lblDetail.Font = [System.Drawing.Font]::new('Segoe UI', [single]10)
$script:lblDetail.ForeColor = [System.Drawing.Color]::FromArgb(199, 211, 232)
$script:lblDetail.BackColor = $script:C_Card
$script:lblDetail.Text = 'Starting the watcher...'
$script:lblDetail.AutoEllipsis = $true
$script:lblDetail.UseMnemonic = $false
$script:statusCard.Controls.Add($script:lblDetail)

function Set-ButtonStyle {
  param($Button, [System.Drawing.Color]$Back, [System.Drawing.Color]$Border, [System.Drawing.Color]$Fore, [System.Drawing.Color]$Hover, [System.Drawing.Color]$Down)
  $Button.FlatStyle = [System.Windows.Forms.FlatStyle]::Flat
  $Button.FlatAppearance.BorderSize = 1
  $Button.FlatAppearance.BorderColor = $Border
  $Button.FlatAppearance.MouseOverBackColor = $Hover
  $Button.FlatAppearance.MouseDownBackColor = $Down
  $Button.BackColor = $Back
  $Button.ForeColor = $Fore
  $Button.Font = [System.Drawing.Font]::new('Segoe UI', [single]9.5, [System.Drawing.FontStyle]::Bold)
  $Button.Cursor = [System.Windows.Forms.Cursors]::Hand
  $Button.UseVisualStyleBackColor = $false
  $Button.TabStop = $false
}

$script:startAgainBtn = [System.Windows.Forms.Button]::new()
$script:startAgainBtn.Text = 'Start Again'
$script:startAgainBtn.Location = [System.Drawing.Point]::new(24, 240)
$script:startAgainBtn.Size = [System.Drawing.Size]::new(136, 38)
Set-ButtonStyle -Button $script:startAgainBtn `
  -Back ([System.Drawing.Color]::FromArgb(20, 69, 59)) `
  -Border ([System.Drawing.Color]::FromArgb(46, 139, 116)) `
  -Fore ([System.Drawing.Color]::FromArgb(230, 255, 248)) `
  -Hover ([System.Drawing.Color]::FromArgb(27, 91, 78)) `
  -Down ([System.Drawing.Color]::FromArgb(15, 51, 44))
$script:startAgainBtn.Visible = $false
$script:form.Controls.Add($script:startAgainBtn)

$openBtn = [System.Windows.Forms.Button]::new()
$openBtn.Text = 'Open Recordings'
$openBtn.Location = [System.Drawing.Point]::new(516, 240)
$openBtn.Size = [System.Drawing.Size]::new(144, 38)
Set-ButtonStyle -Button $openBtn `
  -Back ([System.Drawing.Color]::FromArgb(20, 40, 75)) `
  -Border ([System.Drawing.Color]::FromArgb(51, 85, 140)) `
  -Fore ([System.Drawing.Color]::FromArgb(232, 238, 249)) `
  -Hover ([System.Drawing.Color]::FromArgb(27, 53, 97)) `
  -Down ([System.Drawing.Color]::FromArgb(15, 30, 56))
$script:form.Controls.Add($openBtn)

$script:stopBtn = [System.Windows.Forms.Button]::new()
$script:stopBtn.Text = 'Stop && Exit'
$script:stopBtn.Location = [System.Drawing.Point]::new(666, 240)
$script:stopBtn.Size = [System.Drawing.Size]::new(150, 38)
Set-ButtonStyle -Button $script:stopBtn `
  -Back ([System.Drawing.Color]::FromArgb(90, 36, 51)) `
  -Border ([System.Drawing.Color]::FromArgb(166, 90, 107)) `
  -Fore ([System.Drawing.Color]::FromArgb(255, 233, 236)) `
  -Hover ([System.Drawing.Color]::FromArgb(116, 48, 68)) `
  -Down ([System.Drawing.Color]::FromArgb(63, 24, 36))
$script:form.Controls.Add($script:stopBtn)

$logHeading = [System.Windows.Forms.Label]::new()
$logHeading.Text = 'ACTIVITY LOG'
$logHeading.Font = [System.Drawing.Font]::new('Segoe UI', [single]8.5, [System.Drawing.FontStyle]::Bold)
$logHeading.ForeColor = [System.Drawing.Color]::FromArgb(127, 147, 181)
$logHeading.BackColor = $script:C_Bg
$logHeading.AutoSize = $true
$logHeading.Location = [System.Drawing.Point]::new(26, 294)
$logHeading.UseMnemonic = $false
$script:form.Controls.Add($logHeading)

$script:logBox = [System.Windows.Forms.TextBox]::new()
$script:logBox.Multiline = $true
$script:logBox.ReadOnly = $true
$script:logBox.ScrollBars = [System.Windows.Forms.ScrollBars]::Vertical
$script:logBox.WordWrap = $true
$script:logBox.Location = [System.Drawing.Point]::new(24, 316)
$script:logBox.Size = [System.Drawing.Size]::new(792, 248)
$script:logBox.BackColor = $script:C_LogBg
$script:logBox.ForeColor = $script:C_LogText
$script:logBox.BorderStyle = [System.Windows.Forms.BorderStyle]::FixedSingle
$script:logBox.Font = [System.Drawing.Font]::new('Consolas', [single]9.5)
$script:logBox.TabStop = $false
$script:form.Controls.Add($script:logBox)

$footerLbl = [System.Windows.Forms.Label]::new()
$footerLbl.Text = 'Closing this window stops Rift Capture and finalizes any active recording.'
$footerLbl.Font = [System.Drawing.Font]::new('Segoe UI', [single]8.5)
$footerLbl.ForeColor = [System.Drawing.Color]::FromArgb(111, 132, 168)
$footerLbl.BackColor = $script:C_Bg
$footerLbl.AutoSize = $true
$footerLbl.Location = [System.Drawing.Point]::new(26, 574)
$footerLbl.UseMnemonic = $false
$script:form.Controls.Add($footerLbl)

# ---------------------------------------------------------------------------
# Events
# ---------------------------------------------------------------------------
# System Tray NotifyIcon & Context Menu
$script:notifyIcon = [System.Windows.Forms.NotifyIcon]::new()
try {
  if (Test-Path -LiteralPath $script:IconPath) {
    $script:notifyIcon.Icon = [System.Drawing.Icon]::new($script:IconPath)
  } else {
    $script:notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
  }
} catch {
  $script:notifyIcon.Icon = [System.Drawing.SystemIcons]::Application
}
$script:notifyIcon.Text = 'Rift Capture'
$script:notifyIcon.Visible = $true

$script:trayMenu = [System.Windows.Forms.ContextMenuStrip]::new()
$script:trayMenu.Items.Add('Open Rift Capture', $null, {
  Show-WindowFromTray
}) | Out-Null
$script:trayMenu.Items.Add('-') | Out-Null
$script:trayMenu.Items.Add('Quit', $null, {
  $script:allowClose = $true
  try {
    if ($script:notifyIcon) {
      $script:notifyIcon.Visible = $false
      $script:notifyIcon.Dispose()
    }
  } catch {}
  Begin-Shutdown-And-Exit
}) | Out-Null

$script:notifyIcon.ContextMenuStrip = $script:trayMenu

$script:notifyIcon.Add_MouseClick({
  if ($_.Button -eq [System.Windows.Forms.MouseButtons]::Left) {
    Show-WindowFromTray
  }
})

$script:notifyIcon.Add_DoubleClick({
  Show-WindowFromTray
})

function Show-WindowFromTray {
  $script:form.ShowInTaskbar = $true
  $script:form.Show()
  $script:form.WindowState = [System.Windows.Forms.FormWindowState]::Normal
  $script:form.Activate()
}

function Hide-WindowToTray {
  $script:form.ShowInTaskbar = $false
  $script:form.Hide()
}

function Begin-Shutdown-And-Exit {
  Begin-Shutdown
  try { $script:form.Close() } catch {}
}

$script:form.Add_Resize({
  if ($script:form.WindowState -eq [System.Windows.Forms.FormWindowState]::Minimized) {
    Hide-WindowToTray
  }
})

$script:tickTimer = [System.Windows.Forms.Timer]::new()
$script:tickTimer.Interval = 250
$script:tickTimer.Add_Tick({ Invoke-Poll })

$script:form.Add_Shown({
  try {
    $script:tickTimer.Start()
    Initialize-Watcher
  } catch {
    Add-UiLog "[Rift Capture] Startup error: $($_.Exception.Message)"
    Set-Status 'ERROR' $script:C_Red $_.Exception.Message
    $script:startAgainBtn.Visible = $true
  }
})

$script:form.Add_FormClosing({
  param($sender, $e)
  try {
    if ($script:allowClose) { return }
    if ($script:closing) { $e.Cancel = $true; return }
    if ($script:watcherPid -and (Test-WatcherAlive)) {
      $e.Cancel = $true
      Begin-Shutdown
      return
    }
    # Nothing is running: clean up and close immediately.
    try { $script:tickTimer.Stop() } catch {}
    Remove-RuntimeFiles
    $script:allowClose = $true
  } catch {
    # Never trap the user in a window that cannot close.
    $script:allowClose = $true
  }
})

$script:startAgainBtn.Add_Click({
  try {
    if ($script:closing) { return }
    if ($script:watcherPid -and (Test-WatcherAlive)) { return }
    $script:watcherProc = $null
    $script:watcherPid = $null
    $script:startAgainBtn.Visible = $false
    $script:startAgainBtn.Enabled = $true
    Start-Watcher
  } catch {
    Add-UiLog "[Rift Capture] Start Again error: $($_.Exception.Message)"
  }
})

$openBtn.Add_Click({
  try {
    $folder = Get-RecordingsFolder
    if (Test-Path -LiteralPath $folder) {
      Start-Process -FilePath 'explorer.exe' -ArgumentList @("`"$folder`"")
    } else {
      [void][System.Windows.Forms.MessageBox]::Show(
        $script:form,
        "Recordings folder not found:`n$folder`n`nIt was read from your OBS profile (RecFilePath).",
        'Rift Capture',
        [System.Windows.Forms.MessageBoxButtons]::OK,
        [System.Windows.Forms.MessageBoxIcon]::Information
      )
    }
  } catch {
    Add-UiLog "[Rift Capture] Could not open recordings folder: $($_.Exception.Message)"
  }
})

$script:stopBtn.Add_Click({
  try {
    if ($script:closing) { return }
    if ($script:watcherPid -and (Test-WatcherAlive)) {
      Begin-Shutdown
    } else {
      try { $script:tickTimer.Stop() } catch {}
      Remove-RuntimeFiles
      $script:allowClose = $true
      $script:form.Close()
    }
  } catch {
    $script:allowClose = $true
    try { $script:form.Close() } catch {}
  }
})

# ---------------------------------------------------------------------------
# Run
# ---------------------------------------------------------------------------
try {
  [System.Windows.Forms.Application]::Run($script:form)
} finally {
  try {
    if ($script:tickTimer) {
      $script:tickTimer.Stop()
      $script:tickTimer.Dispose()
    }
  } catch {}
  try {
    if ($script:notifyIcon) {
      $script:notifyIcon.Visible = $false
      $script:notifyIcon.Dispose()
    }
  } catch {}
  try {
    if ($script:GuiMutex) {
      try { $script:GuiMutex.ReleaseMutex() } catch {}
      $script:GuiMutex.Dispose()
    }
  } catch {}
}
