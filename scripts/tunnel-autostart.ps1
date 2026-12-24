#requires -Version 5.1
<#
  Stellar Lite tunnel self-heal helper (hidden, idempotent).
  Called on logon and every 2 minutes by the StellarLite-Tunnel-Guard scheduled task.
  - If data/state/tunnel-keepalive.pid names a live tunnel-keepalive.mjs node process, do nothing.
  - Otherwise start scripts/start-tunnel.vbs via wscript (hidden) and wait for 127.0.0.1:3401.
  - Log only state changes/failures to data/logs/tunnel-autostart.log.
#>
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$logDir = Join-Path $root "data\logs"
$logFile = Join-Path $logDir "tunnel-autostart.log"
$stateDir = Join-Path $root "data\state"
$pidFile = Join-Path $stateDir "tunnel-keepalive.pid"
$guardPort = 3401

function Write-AutoLog([string]$msg) {
  try { Add-Content -LiteralPath $logFile -Value (("[{0}] {1}" -f (Get-Date -Format "yyyy-MM-dd HH:mm:ss"), $msg)) -Encoding UTF8 } catch {}
}

function Test-ConsolePort {
  try {
    $listener = Get-NetTCPConnection -State Listen -LocalPort $guardPort -ErrorAction Stop | Select-Object -First 1
    return [bool]$listener
  } catch { return $false }
}

function Get-KeepalivePid {
  try {
    $text = ([string](Get-Content -LiteralPath $pidFile -Raw -ErrorAction Stop)).Trim()
    if ($text -match "^\d+$") {
      $n = 0
      if ([int]::TryParse($text, [ref]$n) -and $n -gt 0) { return $n }
    }
  } catch {}
  return 0
}

function Test-KeepaliveProcess([int]$pidValue) {
  if ($pidValue -le 0) { return $false }
  try {
    $proc = Get-CimInstance Win32_Process -Filter ("ProcessId = {0}" -f $pidValue) -ErrorAction Stop
    if (-not $proc) { return $false }
    return (([string]$proc.CommandLine) -match "(?i)tunnel-keepalive\.mjs")
  } catch {
    return [bool](Get-Process -Id $pidValue -ErrorAction SilentlyContinue)
  }
}

function Invoke-TunnelAutostart {
  $keepPid = Get-KeepalivePid
  $keepAlive = Test-KeepaliveProcess $keepPid
  $portUp = Test-ConsolePort
  if ($keepAlive -and $portUp) { return 0 }  # steady state: quiet success
  if ($keepAlive) {
    Write-AutoLog ("keepalive pid={0} is alive but port {1} is not listening yet; not starting a duplicate" -f $keepPid, $guardPort)
    return 0
  }
  if ($keepPid -gt 0) {
    Write-AutoLog ("stale keepalive pid file (pid={0}); process is missing or not tunnel-keepalive" -f $keepPid)
  }
  $vbs = Join-Path $PSScriptRoot "start-tunnel.vbs"
  if (-not (Test-Path -LiteralPath $vbs)) {
    Write-AutoLog ("start-tunnel.vbs missing: {0}" -f $vbs)
    return 1
  }
  Write-AutoLog ("tunnel keepalive is not running (pid={0}, port {1}=down); starting hidden via start-tunnel.vbs" -f $keepPid, $guardPort)
  try {
    Start-Process -FilePath (Join-Path $env:SystemRoot "System32\wscript.exe") -ArgumentList ('"' + $vbs + '"') -WorkingDirectory $root -WindowStyle Hidden -ErrorAction Stop | Out-Null
  } catch {
    Write-AutoLog ("failed to start wscript: {0}" -f $_.Exception.Message)
    return 1
  }
  $deadline = (Get-Date).AddSeconds(20)
  while ((Get-Date) -lt $deadline) {
    Start-Sleep -Milliseconds 500
    if (Test-ConsolePort) {
      $newPid = Get-KeepalivePid
      Write-AutoLog ("tunnel keepalive started (pid={0}); console port {1} is listening" -f $newPid, $guardPort)
      return 0
    }
  }
  Write-AutoLog ("launch requested, but console port {0} is not listening after 20s; next guard run will re-check" -f $guardPort)
  return 1
}

# Serialize concurrent logon + periodic triggers so they cannot spawn two keepalives.
$mutex = $null
$held = $false
$exitCode = 0
try {
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
  New-Item -ItemType Directory -Path $stateDir -Force | Out-Null
  $mutex = New-Object System.Threading.Mutex($false, "Local\StellarLite-TunnelAutostart")
  try { $held = $mutex.WaitOne(30000) }
  catch [System.Threading.AbandonedMutexException] { $held = $true }
  if (-not $held) {
    Write-AutoLog "another tunnel-autostart check is still running; skipped this trigger"
    $exitCode = 0
  } else {
    $exitCode = Invoke-TunnelAutostart
    if (Test-Path -LiteralPath (Join-Path $stateDir 'enable-workers') -PathType Leaf) {
      try { & (Join-Path $PSScriptRoot 'worker-guard.ps1') }
      catch { Write-AutoLog ("worker guard failed: {0}" -f $_.Exception.GetType().Name) }
    }
  }
} catch {
  Write-AutoLog ("tunnel-autostart error: {0}" -f $_.Exception.Message)
  $exitCode = 1
} finally {
  if ($mutex) {
    try { if ($held) { $mutex.ReleaseMutex() } } catch {}
    try { $mutex.Dispose() } catch {}
  }
}
exit $exitCode
