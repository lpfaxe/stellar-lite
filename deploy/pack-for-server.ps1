# 在 Windows 上打包：排除 node_modules / 日志 / 备份 / 停止标记
$ErrorActionPreference = 'Stop'
$root = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path
$stamp = Get-Date -Format 'yyyyMMdd-HHmm'
$stage = Join-Path $env:TEMP ("stellar-lite-pack-" + $stamp)
$outDir = Join-Path $root 'dist'
New-Item -ItemType Directory -Force -Path $outDir | Out-Null
$zip = Join-Path $outDir ("stellar-lite-" + $stamp + ".zip")

if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
robocopy $root $stage /E /NFL /NDL /NJH /NJS /XD node_modules .git dist "data\logs" "data\backups" "data\media" /XF stop-service.flag | Out-Null
if ($LASTEXITCODE -ge 8) { throw ("robocopy failed: " + $LASTEXITCODE) }

Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip -CompressionLevel Optimal
Remove-Item -Recurse -Force $stage
$mb = [math]::Round((Get-Item $zip).Length / 1MB, 1)
Write-Host ("已生成：" + $zip + " (" + $mb + " MB)")
Write-Host ("上传：scp -P 22 " + $zip + " root@<YOUR_SERVER_IP>:/root/")
