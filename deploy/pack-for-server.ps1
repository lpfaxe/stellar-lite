# Package only a reviewed committed source tree; never copy local runtime data.
param([string]$Ref = 'HEAD')
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$outDir = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$zip = Join-Path $outDir ("stellar-lite-" + $stamp + ".zip")
if (Test-Path -LiteralPath $zip) { throw 'Output already exists; retry later.' }
$commit = (& git -C $root rev-parse --verify --end-of-options "$Ref^{commit}")
if ($LASTEXITCODE -ne 0 -or !$commit) { throw 'Expected a reviewed local Git commit.' }
$paths = @(& git -C $root ls-tree -r --name-only $commit)
if ($LASTEXITCODE -ne 0) { throw 'Cannot enumerate committed files.' }
foreach ($p in $paths) {
  if ($p -match '(?i)(^|/)(?:node_modules|data(?:-[^/]+)?|logs?|backups?|dist|cache|\.git)(?:/|$)|(^|/)(?:local-instances\.json|config\.json|\.env(?:\..+)?|[^/]*\.(?:db|sqlite(?:3)?|pem|key|pfx))$') {
    throw 'Commit contains a runtime or credential-sensitive path. Review the source tree before packaging.'
  }
}
& git -C $root archive --format=zip --output=$zip $commit
if ($LASTEXITCODE -ne 0) { throw 'git archive failed.' }
$mb = [math]::Round((Get-Item -LiteralPath $zip).Length / 1MB, 1)
Write-Host ("Source archive: " + $zip + " (" + $mb + " MB)")
Write-Host 'Transfer the reviewed archive to a server you control. Runtime data and credentials are not included.'