#requires -Version 5.1
# Local-only worker guard. Never starts, stops, or tunnels any network service.
# Opt-in is preserved: without data/state/enable-workers, an ordinary run is a no-op.
[CmdletBinding()]
param([switch]$InspectOnly)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$state = Join-Path $root 'data\state'
if (-not $InspectOnly -and -not (Test-Path -LiteralPath (Join-Path $state 'enable-workers') -PathType Leaf)) { return }

function Write-WorkerEvent([string]$message) {
  if ($InspectOnly) { Write-Output $message; return }
  $logDir = Join-Path $root 'data\logs'
  New-Item -ItemType Directory -Path $logDir -Force | Out-Null
  Add-Content -LiteralPath (Join-Path $logDir 'worker-guard.log') -Value ('[{0}] {1}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $message) -Encoding utf8
}
function Test-WorkerEndpoint([int]$port,[string]$name) {
  try {
    $res = Invoke-RestMethod -Uri "http://127.0.0.1:$port/health" -Method Get -MaximumRedirection 0 -TimeoutSec 2 -ErrorAction Stop
    return ($res.ok -eq $true -and $res.service -eq $name)
  } catch { return $false }
}

$nodeExe = Join-Path $env:ProgramFiles 'nodejs\node.exe'
if (-not (Test-Path -LiteralPath $nodeExe -PathType Leaf)) { $nodeExe = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source }

function Confirm-LocalWorker([string]$name, [int]$port) {
  $config = Join-Path $state "$name\config.json"
  $script = Join-Path $PSScriptRoot "$name\server.mjs"
  if (-not ((Test-Path -LiteralPath $config -PathType Leaf) -and (Test-Path -LiteralPath $script -PathType Leaf))) {
    Write-WorkerEvent "$name missing config or script; skipped"
    return
  }
  $nodes = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction Stop)
  $scriptPattern = [regex]::Escape($script)
  $matchesWorker = "(?i)(?:^|[\s\x22])$scriptPattern(?:\x22|\s|$)"
  $workers = @($nodes | Where-Object { $_.CommandLine -match $matchesWorker -and $_.CommandLine -match "--port\s+$port(?:\s|$)" })
  $listeners = @([System.Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners() | Where-Object { $_.Port -eq $port })
  if ($listeners.Count -eq 0 -and $workers.Count -eq 0) {
    Write-WorkerEvent "$name local port $port missing; starting worker (no tunnel)"
    if ($InspectOnly) { return }
    $workerArgs = '"{0}" --config "{1}" --port {2} --host 127.0.0.1' -f $script,$config,$port
    $worker = Start-Process -FilePath $nodeExe -ArgumentList $workerArgs -WorkingDirectory $root -WindowStyle Hidden -PassThru
    $workers = @([pscustomobject]@{ProcessId=$worker.Id})
    for ($i=0; $i -lt 12; $i++) {
      Start-Sleep -Milliseconds 500
      if ($worker.HasExited -or (Test-WorkerEndpoint $port $name)) { break }
    }
  }
  $ok = (Test-WorkerEndpoint $port $name)
  $ownerPid = $null
  try { $binding = @(Get-NetTCPConnection -State Listen -LocalPort $port -ErrorAction Stop | Where-Object { $_.LocalAddress -eq '127.0.0.1' }); if ($binding.Count -eq 1) { $ownerPid = $binding[0].OwningProcess } } catch {}
  if ($workers.Count -eq 0 -or $workers.Count -gt 1 -or $null -eq $ownerPid -or ($workers.ProcessId -notcontains $ownerPid) -or -not $ok) {
    Write-WorkerEvent "$name local port $port unavailable, duplicate, or owner mismatch; no restart, no tunnel, no kill"
    return
  }
  if ($InspectOnly) { Write-WorkerEvent "$name local port $port healthy; pid=$ownerPid" }
}

foreach ($entry in @(@{name='voice-worker';port=8791},@{name='audio-worker';port=8792})) {
  try { Confirm-LocalWorker $entry.name $entry.port }
  catch { Write-WorkerEvent ('{0} guard error: {1}' -f $entry.name,$_.Exception.Message) }
}
