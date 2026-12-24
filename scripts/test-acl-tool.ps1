[CmdletBinding()]
param()
Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
# Keep this process self-contained when launched from Node with a PS7/stale inherited module path.
$env:PSModulePath = (Join-Path $PSHOME 'Modules')
Import-Module -Name (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -Force -ErrorAction Stop
Import-Module -Name (Join-Path $PSHOME 'Modules\Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1') -Force -ErrorAction Stop
$script:ToolPath = Join-Path $PSScriptRoot 'acl-tool.ps1'
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:Passed = 0
$script:Failed = 0
$script:ReportNo = 0
$script:Base = ''
$script:LockStream = $null
$script:Junction = $null
$script:MeSid = ([System.Security.Principal.WindowsIdentity]::GetCurrent()).User.Value
if (-not (Test-Path -LiteralPath $script:ToolPath)) { throw ('Tool not found: ' + $script:ToolPath) }

function Assert-True {
  param([bool]$Condition, [string]$Name)
  if ($Condition) { $script:Passed++; Write-Host ('PASS ' + $Name) }
  else { $script:Failed++; Write-Host ('FAIL ' + $Name) }
}

function Assert-Equal {
  param($Expected, $Actual, [string]$Name)
  $ok = ($Expected -eq $Actual)
  Assert-True $ok ($Name + ' [expected=' + [string]$Expected + ' actual=' + [string]$Actual + ']')
}

function Write-TextFile {
  param([string]$Path, [string]$Text)
  $parent = Split-Path -Parent $Path
  if (-not [System.IO.Directory]::Exists($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }
  [System.IO.File]::WriteAllText($Path, $Text, $script:Utf8NoBom)
}

function Write-JsonUtf8 {
  param([string]$Path, $Object)
  $json = ConvertTo-Json -InputObject $Object -Depth 12
  Write-TextFile $Path $json
}

function Read-JsonUtf8 {
  param([string]$Path)
  return ([System.IO.File]::ReadAllText($Path, [System.Text.Encoding]::UTF8) | ConvertFrom-Json)
}

function Invoke-Icacls {
  param([string[]]$Arguments)
  $raw = @(& icacls.exe @Arguments 2>&1)
  if ($LASTEXITCODE -ne 0) {
    throw ('icacls setup failed (' + $LASTEXITCODE + '): ' + ([string]::Join(' ', [string[]]$raw)))
  }
}

function Invoke-Tool {
  param([string[]]$ToolArgs)
  $script:ReportNo++
  $report = Join-Path (Join-Path $script:Base 'reports') ('result-{0:D3}.json' -f $script:ReportNo)
  $allArgs = @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File',$script:ToolPath) + $ToolArgs + @('-ReportPath',$report)
  $raw = @(& powershell.exe @allArgs 2>&1)
  $code = $LASTEXITCODE
  $json = $null
  if ([System.IO.File]::Exists($report)) { $json = Read-JsonUtf8 $report }
  return [pscustomobject]@{ Code = [int]$code; Json = $json; Raw = [string]::Join([Environment]::NewLine, [string[]]$raw); Report = $report }
}

function Test-CanWrite {
  param([string]$Path)
  try {
    $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    $fs.Dispose(); return $true
  } catch { return $false }
}

function Test-CanRead {
  param([string]$Path)
  try {
    $fs = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    $fs.Dispose(); return $true
  } catch { return $false }
}

function Test-CanCreateChild {
  param([string]$Dir)
  $probe = Join-Path $Dir ('access-probe-' + [guid]::NewGuid().ToString('N') + '.tmp')
  try {
    [System.IO.File]::WriteAllText($probe, 'probe', $script:Utf8NoBom)
    [System.IO.File]::Delete($probe)
    return $true
  } catch { return $false }
}

function Get-SummaryCounts($s) {
  return [ordered]@{
    totalEntries = $s.totalEntries; directories = $s.directories; files = $s.files;
    protectedDaclEntries = $s.protectedDaclEntries; inheritanceEnabledEntries = $s.inheritanceEnabledEntries;
    explicitAceEntries = $s.explicitAceEntries; denyEntries = $s.denyEntries;
    totalAceCount = $s.totalAceCount; allowAceCount = $s.allowAceCount; denyAceCount = $s.denyAceCount;
    inheritedAceCount = $s.inheritedAceCount; explicitAceCount = $s.explicitAceCount;
    nonRetainedAllowAceCount = $s.nonRetainedAllowAceCount; nonRetainedAllowEntryCount = $s.nonRetainedAllowEntryCount;
    subjectCount = $s.subjectCount; ownerCount = $s.ownerCount
  }
}

function Compare-SummaryCounts {
  param($Expected, $Actual, [string]$Label)
  $e = Get-SummaryCounts $Expected; $a = Get-SummaryCounts $Actual
  foreach ($k in $e.Keys) { Assert-Equal $e[$k] $a[$k] ($Label + '.' + $k) }
}

function Compare-ToOriginalPlan {
  param($OriginalPlan, $OtherPlan, [string]$Label)
  $orig = @{}; foreach ($e in $OriginalPlan.entries) { $orig[([string]$e.path).ToLowerInvariant()] = $e }
  $bad = 0; $badProtected = 0; $badOwner = 0; $missing = 0
  foreach ($e in $OtherPlan.entries) {
    $k = ([string]$e.path).ToLowerInvariant()
    if (-not $orig.ContainsKey($k)) { $missing++; continue }
    $o = $orig[$k]
    if ($o.beforeSddl -cne $e.beforeSddl) { $bad++ }
    if ([bool]$o.protectedBefore -ne [bool]$e.protectedBefore) { $badProtected++ }
    if ($o.ownerSid -ne $e.ownerSid) { $badOwner++ }
  }
  Assert-Equal 0 $bad ($Label + '.daclMismatchCount')
  Assert-Equal 0 $badProtected ($Label + '.inheritanceMismatchCount')
  Assert-Equal 0 $badOwner ($Label + '.ownerMismatchCount')
  Assert-Equal 0 $missing ($Label + '.unexpectedNewPaths')
}

try {
  $script:Base = Join-Path ([System.IO.Path]::GetTempPath()) ('StellarAclToolTest-' + [guid]::NewGuid().ToString('N'))
  [void][System.IO.Directory]::CreateDirectory($script:Base)
  [void][System.IO.Directory]::CreateDirectory((Join-Path $script:Base 'reports'))
  # Isolate the test root: protected DACL, only current account + SYSTEM + Administrators.
  $rootGrant = '*' + $script:MeSid + ':(OI)(CI)F'
  Invoke-Icacls @($script:Base, '/inheritance:r', '/grant:r', $rootGrant, '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F')

  $parent = Join-Path $script:Base 'DataParent 模拟'
  $roleC = Join-Path $parent 'cetus 角色'
  $roleV = Join-Path $parent 'vela 角色'
  [void][System.IO.Directory]::CreateDirectory($roleC)
  [void][System.IO.Directory]::CreateDirectory($roleV)
  # Simulate broad inherited access on the dedicated parent and thus its role children.
  Invoke-Icacls @($parent, '/grant', '*S-1-5-11:(OI)(CI)M', '*S-1-5-32-545:(OI)(CI)RX', '*S-1-1-0:(OI)(CI)R')

  $cnDir = Join-Path $roleC '记忆 档案'
  $cnSub = Join-Path $cnDir '子目录'
  [void][System.IO.Directory]::CreateDirectory($cnSub)
  $normalFile = Join-Path $roleC 'normal.txt'
  $explicitFile = Join-Path $roleC 'explicit-everyone.txt'
  $protectedFile = Join-Path $roleC '继承关闭.txt'
  $denyFile = Join-Path $roleC '拒绝写入.txt'
  $cnFile = Join-Path $cnSub '中文文件 含空格.txt'
  $normalFileV = Join-Path $roleV 'normal-vela.txt'
  $protectedDir = Join-Path $roleV 'protected-dir 受保护'
  $protectedDirChild = Join-Path $protectedDir 'child.txt'
  Write-TextFile $normalFile 'normal baseline'
  Write-TextFile $explicitFile 'explicit broad baseline'
  Write-TextFile $protectedFile 'protected baseline'
  Write-TextFile $denyFile 'deny baseline'
  Write-TextFile $cnFile 'unicode baseline'
  Write-TextFile $normalFileV 'vela baseline'
  Write-TextFile (Join-Path $roleV 'plain.txt') 'vela plain'
  [void][System.IO.Directory]::CreateDirectory($protectedDir)
  Write-TextFile $protectedDirChild 'protected dir child baseline'
  # Explicit broad ACE (Everyone Modify) in addition to inherited broad entries.
  Invoke-Icacls @($explicitFile, '/grant', '*S-1-1-0:(M)')
  # Inheritance-disabled file and directory with explicit current-user-only DACL.
  Invoke-Icacls @($protectedFile, '/inheritance:r', '/grant:r', ('*' + $script:MeSid + ':F'))
  Invoke-Icacls @($protectedDir, '/inheritance:r', '/grant:r', ('*' + $script:MeSid + ':(OI)(CI)F'))
  # Deny ACE on a file; preserved by the tool, never added by it.
  Invoke-Icacls @($denyFile, '/deny', '*S-1-1-0:(W)')

  $registryPath = Join-Path $script:Base 'registry.json'
  Write-JsonUtf8 $registryPath ([ordered]@{ instances = @([ordered]@{ id = 'cetus'; home = $roleC }, [ordered]@{ id = 'vela'; home = $roleV }) })
  $scopeDir = Join-Path $script:Base 'scope'
  [void][System.IO.Directory]::CreateDirectory($scopeDir)
  $scopePath = Join-Path $scopeDir 'scope.json'
  Write-JsonUtf8 $scopePath ([ordered]@{ version = 1; registry = '..\registry.json'; includeRegistryRoles = $true; includeDataParent = $true; targets = @() })
  $work1 = Join-Path $script:Base 'work-plan-1'
  $workFault = Join-Path $script:Base 'work-after-fault'
  $work2 = Join-Path $script:Base 'work-plan-2'
  $workRestored = Join-Path $script:Base 'work-after-restore'
  $snapFault = Join-Path $script:Base 'snapshot-fault'
  $snap1 = Join-Path $script:Base 'snapshot-1'
  $snap2 = Join-Path $script:Base 'snapshot-2'
  $snapDrift = Join-Path $script:Base 'snapshot-drift'

  # 1. Baseline Audit
  $audit0 = Invoke-Tool @('-Action','Audit','-ScopePath',$scopePath)
  Assert-Equal 0 $audit0.Code 'audit.baseline.exit0'
  Assert-True ($null -ne $audit0.Json) 'audit.baseline.hasReport'
  Assert-Equal 'AUDIT_OK' $audit0.Json.result 'audit.baseline.result'
  Assert-Equal 3 @($audit0.Json.targets).Count 'audit.baseline.targetCount'
  Assert-True (@($audit0.Json.targets | Where-Object { $_.id -eq 'data-parent' -and $_.recursive -eq $false }).Count -eq 1) 'audit.baseline.derivedDataParentNonRecursive'
  Assert-True (@($audit0.Json.targets | Where-Object { $_.id -eq 'role-cetus' -or $_.id -eq 'role-vela' }).Count -eq 2) 'audit.baseline.derivedRoleTargets'
  Assert-True ($audit0.Json.summary.protectedDaclEntries -ge 2) 'audit.baseline.detectsProtectedDacls'
  Assert-True ($audit0.Json.summary.explicitAceEntries -ge 3) 'audit.baseline.detectsExplicitAces'
  Assert-True ($audit0.Json.summary.denyAceCount -ge 1) 'audit.baseline.detectsDenyAce'
  Assert-True ($audit0.Json.summary.nonRetainedAllowAceCount -gt 0) 'audit.baseline.detectsBroadAllow'
  Assert-Equal 0 $audit0.Json.summary.blockedTargets 'audit.baseline.notBlocked'
  Assert-True (@($audit0.Json.retain.sids) -contains 'S-1-5-18' -and @($audit0.Json.retain.sids) -contains 'S-1-5-32-544' -and @($audit0.Json.retain.sids) -contains $script:MeSid) 'audit.baseline.retainSIDs'
  $subjects = @($audit0.Json.summary.subjects)
  Assert-True (@($subjects | Where-Object { $_.sid -eq 'S-1-5-11' -and $_.allowAces -gt 0 }).Count -eq 1) 'audit.baseline.subjectAuthenticatedUsers'
  Assert-True (@($subjects | Where-Object { $_.sid -eq 'S-1-5-32-545' -and $_.allowAces -gt 0 }).Count -eq 1) 'audit.baseline.subjectUsers'
  Assert-True (@($subjects | Where-Object { $_.sid -eq 'S-1-1-0' -and $_.allowAces -gt 0 -and $_.denyAces -gt 0 }).Count -eq 1) 'audit.baseline.subjectEveryoneAllowAndDeny'

  # 2. Plan (read-only)
  $plan1 = Invoke-Tool @('-Action','Plan','-ScopePath',$scopePath,'-WorkDir',$work1)
  Assert-Equal 0 $plan1.Code 'plan.initial.exit0'
  Assert-Equal 'PLAN_READY' $plan1.Json.result 'plan.initial.result'
  $planFile1 = Join-Path $work1 'plan.json'
  Assert-True ([System.IO.File]::Exists($planFile1)) 'plan.initial.fileWritten'
  $entries = @($plan1.Json.entries)
  Assert-Equal $audit0.Json.summary.totalEntries $plan1.Json.counts.entries 'plan.initial.allEntries'
  Assert-Equal $plan1.Json.counts.entries $plan1.Json.counts.needsChange 'plan.initial.allNeedChange'
  Assert-Equal 0 $plan1.Json.summaryAfter.nonRetainedAllowAceCount 'plan.predicted.noBroadAllow'
  Assert-Equal $audit0.Json.summary.denyAceCount $plan1.Json.summaryAfter.denyAceCount 'plan.predicted.denyPreserved'
  Assert-Equal $audit0.Json.summary.totalEntries $plan1.Json.summaryAfter.protectedDaclEntries 'plan.predicted.allProtected'
  Assert-Equal ($plan1.Json.counts.entries * @($plan1.Json.policy.retainSids).Count) $plan1.Json.summaryAfter.allowAceCount 'plan.predicted.onlyRetainedAllows'
  $protectedEntry = @($entries | Where-Object { $_.path -like '*继承关闭.txt' })[0]
  Assert-True ($protectedEntry.protectedBefore -eq $true -and $protectedEntry.desiredSddl -match '^D:PAI') 'plan.protectedFile.keptProtectedAndCanonical'
  $denyEntry = @($entries | Where-Object { $_.path -like '*拒绝写入.txt' })[0]
  Assert-True ($denyEntry.denyAcesPreserved -ge 1 -and $denyEntry.desiredSddl -match '\(D;') 'plan.denyFile.preservedDenyACE'
  $explicitEntry = @($entries | Where-Object { $_.path -like '*explicit-everyone.txt' })[0]
  Assert-True ($explicitEntry.beforeSddl -match ';WD\)' -and $explicitEntry.desiredSddl -notmatch ';WD\)') 'plan.explicitBroadFile.removedExplicitEveryoneAllow'
  $origByPath = @{}; foreach ($e in $entries) { $origByPath[([string]$e.path).ToLowerInvariant()] = $e }

  # Access abilities before any changes.
  $beforeReadNormal = Test-CanRead $normalFile
  $beforeWriteNormal = Test-CanWrite $normalFile
  $beforeWriteProtected = Test-CanWrite $protectedFile
  $beforeWriteChinese = Test-CanWrite $cnFile
  $beforeWriteDeny = Test-CanWrite $denyFile
  $beforeCreateRoleC = Test-CanCreateChild $roleC
  Assert-True ($beforeReadNormal -and $beforeWriteNormal -and $beforeWriteProtected -and $beforeWriteChinese -and $beforeCreateRoleC) 'access.before.allowedBaseline'
  Assert-True (-not $beforeWriteDeny) 'access.before.denyWriteEffective'

  # 3. Mid-failure injection and rollback
  $env:STELLAR_ACL_TEST_HOOKS = '1'
  try {
    $fault = Invoke-Tool @('-Action','Apply','-WorkDir',$work1,'-SnapshotDir',$snapFault,'-FaultAfter','2')
  } finally { $env:STELLAR_ACL_TEST_HOOKS = '' }
  Assert-Equal 5 $fault.Code 'fault.exit5'
  Assert-Equal 'ROLLED_BACK' $fault.Json.result 'fault.resultRolledBack'
  Assert-Equal $true $fault.Json.injectedFault 'fault.injectedFlag'
  Assert-Equal 2 $fault.Json.changedBeforeFailure 'fault.twoChangesBeforeFailure'
  Assert-Equal 2 $fault.Json.attemptedChanges 'fault.attemptedTwo'
  Assert-Equal 2 $fault.Json.rolledBack 'fault.rolledBackTwo'
  Assert-Equal 0 @($fault.Json.rollbackFailures).Count 'fault.noRollbackFailures'
  Assert-Equal $true $fault.Json.rollbackVerified 'fault.rollbackVerified'
  $planAfterFault = Invoke-Tool @('-Action','Plan','-ScopePath',$scopePath,'-WorkDir',$workFault)
  Assert-Equal 0 $planAfterFault.Code 'fault.planAfter.exit0'
  Compare-ToOriginalPlan $plan1.Json $planAfterFault.Json 'fault.restored'
  Assert-True ((Test-CanWrite $normalFile) -eq $beforeWriteNormal -and (Test-CanWrite $protectedFile) -eq $beforeWriteProtected -and (Test-CanWrite $cnFile) -eq $beforeWriteChinese -and (Test-CanWrite $denyFile) -eq $beforeWriteDeny -and (Test-CanCreateChild $roleC) -eq $beforeCreateRoleC) 'access.afterFaultRollback.matchesBefore'
  Assert-Equal (Get-Content -LiteralPath $normalFile -Raw -Encoding UTF8) 'normal baseline' 'fault.fileContentsUntouched'

  # 4. Successful Apply + Verify
  $apply1 = Invoke-Tool @('-Action','Apply','-WorkDir',$work1,'-SnapshotDir',$snap1)
  Assert-Equal 0 $apply1.Code 'apply.success.exit0'
  Assert-Equal 'APPLIED' $apply1.Json.result 'apply.success.result'
  Assert-Equal $entries.Count $apply1.Json.changed 'apply.success.changedAll'
  Assert-Equal $true $apply1.Json.verification.ok 'apply.success.verificationOk'
  Assert-Equal 0 $apply1.Json.afterSummary.nonRetainedAllowAceCount 'apply.success.noBroadAllow'
  Assert-Equal 0 (@($apply1.Json.afterSummary.subjects | Where-Object { $_.allowAces -gt 0 -and -not $_.retained }).Count) 'apply.success.noNonRetainedAllowSubject'
  Assert-Equal $audit0.Json.summary.denyAceCount $apply1.Json.afterSummary.denyAceCount 'apply.success.denyCountPreserved'
  Assert-Equal $audit0.Json.summary.totalEntries $apply1.Json.afterSummary.protectedDaclEntries 'apply.success.allProtected'
  Assert-Equal ($entries.Count * @($plan1.Json.policy.retainSids).Count) $apply1.Json.afterSummary.allowAceCount 'apply.success.onlyRetainedAllows'
  Assert-Equal ((@($audit0.Json.summary.owners | ForEach-Object { $_.sid + ':' + $_.count }) -join '|')) ((@($apply1.Json.afterSummary.owners | ForEach-Object { $_.sid + ':' + $_.count }) -join '|')) 'apply.success.ownersUnchanged'
  $manifestPath = Join-Path $snap1 'manifest.json'
  $snapshotPath = Join-Path $snap1 'snapshot.json'
  $applyResultPath = Join-Path $snap1 'apply-result.json'
  Assert-True ([System.IO.File]::Exists($manifestPath) -and [System.IO.File]::Exists($snapshotPath) -and [System.IO.File]::Exists($applyResultPath)) 'apply.success.snapshotFilesExist'
  $manifest1 = Read-JsonUtf8 $manifestPath
  $shaActual = (Get-FileHash -LiteralPath $snapshotPath -Algorithm SHA256).Hash.ToLowerInvariant()
  Assert-Equal $manifest1.snapshotSha256 $shaActual 'apply.success.snapshotShaMatchesManifest'
  Assert-Equal $entries.Count $manifest1.entryCount 'apply.success.snapshotEntryCount'
  $verify1 = Invoke-Tool @('-Action','Verify','-SnapshotDir',$snap1)
  Assert-Equal 0 $verify1.Code 'verify.afterApply.exit0'
  Assert-Equal 'VERIFY_OK' $verify1.Json.result 'verify.afterApply.result'
  Assert-Equal 0 @($verify1.Json.failures).Count 'verify.afterApply.noFailures'
  $afterWriteNormal = Test-CanWrite $normalFile
  $afterWriteProtected = Test-CanWrite $protectedFile
  $afterWriteChinese = Test-CanWrite $cnFile
  $afterWriteDeny = Test-CanWrite $denyFile
  $afterCreateRoleC = Test-CanCreateChild $roleC
  Assert-True ($afterWriteNormal -and $afterWriteProtected -and $afterWriteChinese -and $afterCreateRoleC) 'access.afterApply.allowedStillWork'
  Assert-True (-not $afterWriteDeny) 'access.afterApply.denyStillEffective'
  Assert-Equal (Get-Content -LiteralPath $cnFile -Raw -Encoding UTF8) 'unicode baseline' 'access.afterApply.unicodeFileReadableUnchanged'

  # New file created after Apply must inherit only retained principals and be accepted by Verify.
  $newProbe = Join-Path $roleC '新继承 探测.tmp'
  Write-TextFile $newProbe 'new after apply'
  $verifyNew = Invoke-Tool @('-Action','Verify','-SnapshotDir',$snap1)
  Assert-Equal 0 $verifyNew.Code 'verify.newFile.exit0'
  Assert-True ($verifyNew.Json.newEntriesChecked -ge 1 -and $verifyNew.Json.result -eq 'VERIFY_OK') 'verify.newFile.acceptsInheritedCompliantEntry'
  [System.IO.File]::Delete($newProbe)

  # 5. Idempotent re-Plan/Apply and drifted-plan refusal
  $plan2 = Invoke-Tool @('-Action','Plan','-ScopePath',$scopePath,'-WorkDir',$work2)
  Assert-Equal 0 $plan2.Code 'plan.idempotent.exit0'
  Assert-Equal 0 $plan2.Json.counts.needsChange 'plan.idempotent.zeroChanges'
  Assert-Equal $plan2.Json.counts.entries $plan2.Json.counts.alreadyCompliant 'plan.idempotent.allCompliant'
  $drift = Invoke-Tool @('-Action','Apply','-WorkDir',$work1,'-SnapshotDir',$snapDrift)
  Assert-Equal 2 $drift.Code 'apply.stalePlan.exit2'
  Assert-Equal 'APPLY_DRIFT' $drift.Json.result 'apply.stalePlan.resultDrift'
  Assert-True (-not [System.IO.Directory]::Exists($snapDrift)) 'apply.stalePlan.noSnapshotDirCreated'
  $apply2 = Invoke-Tool @('-Action','Apply','-WorkDir',$work2,'-SnapshotDir',$snap2)
  Assert-Equal 0 $apply2.Code 'apply.repeat.exit0'
  Assert-Equal 'APPLIED' $apply2.Json.result 'apply.repeat.result'
  Assert-Equal 0 $apply2.Json.changed 'apply.repeat.zeroChanges'
  Assert-Equal $plan2.Json.counts.entries $apply2.Json.alreadyCompliant 'apply.repeat.allAlreadyCompliant'
  Assert-Equal $true $apply2.Json.verification.ok 'apply.repeat.verificationOk'

  # 6. Restore original SDDLs and verify exact DACL/inheritance/owner/access equality
  $restore1 = Invoke-Tool @('-Action','Restore','-SnapshotDir',$snap1)
  if (@($restore1.Json.failures).Count -gt 0) { foreach ($ff in @($restore1.Json.failures | Select-Object -First 4)) { Write-Host ('INFO restoreFailure ' + ($ff | ConvertTo-Json -Depth 4 -Compress)) } }
  Assert-Equal 0 $restore1.Code 'restore.exit0'
  Assert-Equal 'RESTORED' $restore1.Json.result 'restore.result'
  Assert-Equal 0 @($restore1.Json.failures).Count 'restore.noFailures'
  Assert-Equal $entries.Count $restore1.Json.restored 'restore.allEntriesRestored'
  Compare-SummaryCounts $audit0.Json.summary $restore1.Json.afterSummary 'restore.summary'
  $planRestored = Invoke-Tool @('-Action','Plan','-ScopePath',$scopePath,'-WorkDir',$workRestored)
  Assert-Equal 0 $planRestored.Code 'restore.plan.exit0'
  Compare-ToOriginalPlan $plan1.Json $planRestored.Json 'restore.originalEquality'
  Assert-True ((Test-CanRead $normalFile) -eq $beforeReadNormal -and (Test-CanWrite $normalFile) -eq $beforeWriteNormal -and (Test-CanWrite $protectedFile) -eq $beforeWriteProtected -and (Test-CanWrite $cnFile) -eq $beforeWriteChinese -and (Test-CanWrite $denyFile) -eq $beforeWriteDeny -and (Test-CanCreateChild $roleC) -eq $beforeCreateRoleC) 'access.afterRestore.matchesBefore'
  $restore2 = Invoke-Tool @('-Action','Restore','-SnapshotDir',$snap1)
  Assert-Equal 0 $restore2.Code 'restore.repeat.exit0'
  Assert-Equal 0 $restore2.Json.restored 'restore.repeat.zeroChanged'
  Assert-Equal $entries.Count $restore2.Json.alreadyOriginal 'restore.repeat.allAlreadyOriginal'

  # 7. Reparse point: refuse scope, never follow, never read linked content names
  $outside = Join-Path $script:Base 'outside-link-target'
  [void][System.IO.Directory]::CreateDirectory($outside)
  $outsideFile = Join-Path $outside 'outside-secret-name.txt'
  Write-TextFile $outsideFile 'outside target content untouched'
  $outsideSddlBefore = (Get-Acl -LiteralPath $outsideFile).Sddl
  $script:Junction = Join-Path $roleC 'reparse-junction'
  [void](New-Item -ItemType Junction -Path $script:Junction -Target $outside)
  $auditReparse = Invoke-Tool @('-Action','Audit','-ScopePath',$scopePath)
  Assert-Equal 2 $auditReparse.Code 'reparse.audit.exit2'
  Assert-Equal 'AUDIT_BLOCKED' $auditReparse.Json.result 'reparse.audit.blocked'
  $blockedTarget = @($auditReparse.Json.targets | Where-Object { $_.id -eq 'role-cetus' })[0]
  Assert-Equal 'blocked' $blockedTarget.status 'reparse.audit.targetStatusBlocked'
  Assert-True (@($blockedTarget.reparsePoints).Count -ge 1 -and (@($blockedTarget.reparsePoints) -match 'reparse-junction').Count -ge 1) 'reparse.audit.listsJunction'
  Assert-True ($auditReparse.Raw -notmatch 'outside-secret-name') 'reparse.audit.didNotEnumerateLinkTarget'
  Assert-Equal $outsideSddlBefore (Get-Acl -LiteralPath $outsideFile).Sddl 'reparse.audit.outsideAclUntouched'
  $workBlocked = Join-Path $script:Base 'work-reparse-blocked'
  $planReparse = Invoke-Tool @('-Action','Plan','-ScopePath',$scopePath,'-WorkDir',$workBlocked)
  if ($planReparse.Code -ne 2) { Write-Host ('INFO reparsePlanUnexpected ' + $planReparse.Raw) }
  Assert-Equal 2 $planReparse.Code 'reparse.plan.exit2'
  Assert-Equal 'PLAN_BLOCKED' $planReparse.Json.result 'reparse.plan.blocked'
  Assert-True (-not [System.IO.File]::Exists((Join-Path $workBlocked 'plan.json'))) 'reparse.plan.noPlanWritten'
  $snapBlocked = Join-Path $script:Base 'snapshot-reparse-blocked'
  $applyReparse = Invoke-Tool @('-Action','Apply','-WorkDir',$work1,'-SnapshotDir',$snapBlocked)
  Assert-Equal 2 $applyReparse.Code 'reparse.apply.exit2'
  Assert-Equal 'APPLY_BLOCKED' $applyReparse.Json.result 'reparse.apply.blocked'
  Assert-True (-not [System.IO.Directory]::Exists($snapBlocked)) 'reparse.apply.noSnapshotDir'
  Assert-Equal $outsideSddlBefore (Get-Acl -LiteralPath $outsideFile).Sddl 'reparse.afterRefusals.outsideAclUntouched'
  Assert-Equal 'outside target content untouched' (Get-Content -LiteralPath $outsideFile -Raw -Encoding UTF8) 'reparse.afterRefusals.outsideContentUntouched'
  [System.IO.Directory]::Delete($script:Junction)
  $script:Junction = $null
  Assert-True ([System.IO.File]::Exists($outsideFile)) 'reparse.cleanup.onlyLinkRemoved'

  # 8. Locked file behavior: must be reported/refused, never half-changed
  $lockedPath = Join-Path $roleV 'locked-file.dat'
  Write-TextFile $lockedPath 'locked baseline'
  $script:LockStream = New-Object System.IO.FileStream($lockedPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
  $auditLocked = Invoke-Tool @('-Action','Audit','-ScopePath',$scopePath)
  Write-Host ('INFO locked audit exit=' + $auditLocked.Code + ' result=' + [string]$auditLocked.Json.result)
  $lockedBlocked = ($auditLocked.Code -ne 0 -or $auditLocked.Json.summary.blockedTargets -gt 0)
  if ($lockedBlocked) {
    Assert-Equal 2 $auditLocked.Code 'locked.audit.exit2'
    Assert-Equal 'AUDIT_BLOCKED' $auditLocked.Json.result 'locked.audit.blocked'
    $lockedTarget = @($auditLocked.Json.targets | Where-Object { $_.id -eq 'role-vela' })[0]
    Assert-Equal 'blocked' $lockedTarget.status 'locked.audit.targetRoleVelaBlocked'
    $workLocked = Join-Path $script:Base 'work-locked-blocked'
    $planLocked = Invoke-Tool @('-Action','Plan','-ScopePath',$scopePath,'-WorkDir',$workLocked)
    Assert-Equal 2 $planLocked.Code 'locked.plan.exit2'
    Assert-Equal 'PLAN_BLOCKED' $planLocked.Json.result 'locked.plan.blocked'
    $snapLocked = Join-Path $script:Base 'snapshot-locked-blocked'
    $applyLocked = Invoke-Tool @('-Action','Apply','-WorkDir',$work1,'-SnapshotDir',$snapLocked)
    Assert-Equal 2 $applyLocked.Code 'locked.apply.exit2'
    Assert-Equal 'APPLY_BLOCKED' $applyLocked.Json.result 'locked.apply.blocked'
    Assert-True (-not [System.IO.Directory]::Exists($snapLocked)) 'locked.apply.noSnapshotDirCreated'
  } else {
    # If Windows allows reading DACL under an exclusive data handle, at least prove read-only Audit handled it cleanly.
    Assert-Equal 0 $auditLocked.Code 'locked.audit.completedReadOnly'
    Assert-Equal 'AUDIT_OK' $auditLocked.Json.result 'locked.audit.readOnlyOk'
  }
  $script:LockStream.Dispose(); $script:LockStream = $null
  [System.IO.File]::Delete($lockedPath)

  # 9. Guard refusals: drive root, repo root, shared repo data root
  foreach ($badCase in @('drive-root','repo-root','repo-data')) {
    $badScope = Join-Path $scopeDir ($badCase + '.json')
    if ($badCase -eq 'drive-root') { $badPath = 'D:\' }
    elseif ($badCase -eq 'repo-root') { $badPath = (Split-Path -Parent $PSScriptRoot) }
    else { $badPath = (Join-Path (Split-Path -Parent $PSScriptRoot) 'data') }
    Write-JsonUtf8 $badScope ([ordered]@{ version = 1; includeRegistryRoles = $false; includeDataParent = $false; targets = @([ordered]@{ id = 'forbidden'; category = 'guard-test'; path = $badPath; recursive = $true }) })
    $g = Invoke-Tool @('-Action','Audit','-ScopePath',$badScope)
    Assert-Equal 1 $g.Code ('guard.' + $badCase + '.refused')
    Assert-True ($null -ne $g.Json -and $g.Json.result -eq 'ERROR' -and $g.Json.error -match 'Unsafe') ('guard.' + $badCase + '.reasonUnsafe')
  }
} catch {
  $script:Failed++
  Write-Host ('FAIL unhandled-exception ' + $_.Exception.Message)
  Write-Host $_.ScriptStackTrace
} finally {
  if ($null -ne $script:LockStream) { try { $script:LockStream.Dispose() } catch { } }
  try {
    if ($null -ne $script:Junction -and [System.IO.Directory]::Exists($script:Junction)) { [System.IO.Directory]::Delete($script:Junction) }
  } catch { }
  if (-not [string]::IsNullOrEmpty($script:Base) -and [System.IO.Directory]::Exists($script:Base)) {
    try {
      & icacls.exe $script:Base /grant ('*' + $script:MeSid + ':(OI)(CI)F') /T /C /Q | Out-Null
      & icacls.exe $script:Base /reset /T /C /Q | Out-Null
      Remove-Item -LiteralPath $script:Base -Recurse -Force -ErrorAction Stop
    } catch { Write-Host ('WARN cleanup: ' + $_.Exception.Message) }
  }
}
Write-Host ('ACL_TESTS_PASSED=' + $script:Passed + ' FAILED=' + $script:Failed)
if ($script:Failed -gt 0) { exit 1 } else { exit 0 }
