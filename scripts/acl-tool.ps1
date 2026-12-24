[CmdletBinding()]
param(
  [ValidateSet('Audit','Plan','Apply','Verify','Restore')]
  [string]$Action = 'Audit',
  [string]$ScopePath = '',
  [string]$WorkDir = '',
  [string]$SnapshotDir = '',
  [string]$ReportPath = '',
  [string[]]$ExtraRetainSid = @(),
  [string[]]$TargetId = @(),
  [int]$FaultAfter = -1,
  [switch]$Json,
  [switch]$Help
)

Set-StrictMode -Version 2.0
$ErrorActionPreference = 'Stop'
# Node/pwsh7 callers may pass a module path for another PowerShell version. Load built-ins only from this process's trusted installation.
$script:TrustedModulePath = Join-Path $PSHOME 'Modules'
$env:PSModulePath = $script:TrustedModulePath
Import-Module -Name (Join-Path $script:TrustedModulePath 'Microsoft.PowerShell.Security\Microsoft.PowerShell.Security.psd1') -Force -ErrorAction Stop
Import-Module -Name (Join-Path $script:TrustedModulePath 'Microsoft.PowerShell.Utility\Microsoft.PowerShell.Utility.psd1') -Force -ErrorAction Stop
$script:ToolVersion = '1.0.0'
$script:Utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$script:RepoRoot = [System.IO.Path]::GetFullPath((Split-Path -Parent $PSScriptRoot))

if ($Help) {
  @'
Stellar Lite ACL tool (Windows native DACL only)

  -Action Audit|Plan|Apply|Verify|Restore   default: Audit
  -ScopePath <json>     target scope (default: scripts/acl-scope.json)
  -WorkDir <dir>        Plan output directory / Apply input plan directory
  -SnapshotDir <dir>    Apply: new or empty output directory for original SD snapshot
                        Verify/Restore: snapshot directory produced by Apply
  -ReportPath <file>    optional JSON result/report file
  -ExtraRetainSid <sid> extra SID to retain (S-1-...)
  -TargetId <id>        limit Audit/Plan to a scope target id (repeatable)
  -FaultAfter <n>       TEST ONLY (needs STELLAR_ACL_TEST_HOOKS=1): inject fault after n changes
  -Json                 print JSON result instead of text
  -Help                 show this help

No owner, group, SACL, file content or reparse target is ever changed or read.
Apply is refused for reparse points, unsafe/overlapping scopes, drifted plans or
NULL DACLs. Apply snapshots original DACL SDDL and restores it on any failure.
'@ | Write-Output
  exit 0
}

if ([string]::IsNullOrWhiteSpace($ScopePath)) { $ScopePath = Join-Path $PSScriptRoot 'acl-scope.json' }

try { $null = [AclNative] } catch {
  $aclNativeSource = @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Security.Principal;

public sealed class AclNativeInfo {
  public string OwnerSid;
  public string GroupSid;
  public string DaclSddl;
  public bool DaclPresent;
  public bool Protected;
  public string FullSddl;
}

public static class AclNative {
  const int SE_FILE_OBJECT = 1;
  const uint OWNER_SECURITY_INFORMATION = 0x1;
  const uint GROUP_SECURITY_INFORMATION = 0x2;
  const uint DACL_SECURITY_INFORMATION = 0x4;
  const uint PROTECTED_DACL_SECURITY_INFORMATION = 0x80000000;
  const uint UNPROTECTED_DACL_SECURITY_INFORMATION = 0x20000000;
  const ushort SE_DACL_PROTECTED = 0x1000;

  [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
  static extern uint GetNamedSecurityInfoW(string pObjectName, int ObjectType, uint SecurityInfo, out IntPtr ppsidOwner, out IntPtr ppsidGroup, out IntPtr ppDacl, out IntPtr ppSacl, out IntPtr ppSecurityDescriptor);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode)]
  static extern uint SetNamedSecurityInfoW(string pObjectName, int ObjectType, uint SecurityInfo, IntPtr psidOwner, IntPtr psidGroup, IntPtr pDacl, IntPtr pSacl);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool GetSecurityDescriptorDacl(IntPtr pSecurityDescriptor, [MarshalAs(UnmanagedType.Bool)] out bool bDaclPresent, out IntPtr pDacl, [MarshalAs(UnmanagedType.Bool)] out bool bDaclDefaulted);
  [DllImport("advapi32.dll", SetLastError=true)]
  static extern bool GetSecurityDescriptorControl(IntPtr pSecurityDescriptor, out ushort pControlBits, out uint lpdwRevision);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool ConvertSecurityDescriptorToStringSecurityDescriptorW(IntPtr SecurityDescriptor, uint RequestedStringSDRevision, uint SecurityInformation, out IntPtr StringSecurityDescriptor, out uint StringSecurityDescriptorLen);
  [DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool ConvertStringSecurityDescriptorToSecurityDescriptorW(string StringSecurityDescriptor, uint StringSDRevision, out IntPtr SecurityDescriptor, out uint SecurityDescriptorSize);
  [DllImport("kernel32.dll")]
  static extern IntPtr LocalFree(IntPtr hMem);

  static string ToSddl(IntPtr sd, uint info) {
    IntPtr p; uint len;
    if (!ConvertSecurityDescriptorToStringSecurityDescriptorW(sd, 1, info, out p, out len)) throw new Win32Exception(Marshal.GetLastWin32Error());
    try { return Marshal.PtrToStringUni(p); } finally { LocalFree(p); }
  }

  public static AclNativeInfo Get(string path) {
    IntPtr owner, group, dacl, sacl, sd;
    uint err = GetNamedSecurityInfoW(path, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION, out owner, out group, out dacl, out sacl, out sd);
    if (err != 0) throw new Win32Exception((int)err, "GetNamedSecurityInfoW(" + path + ") failed: " + err);
    try {
      AclNativeInfo info = new AclNativeInfo();
      info.OwnerSid = owner == IntPtr.Zero ? null : new SecurityIdentifier(owner).Value;
      info.GroupSid = group == IntPtr.Zero ? null : new SecurityIdentifier(group).Value;
      bool present, defaulted; IntPtr pDacl;
      if (!GetSecurityDescriptorDacl(sd, out present, out pDacl, out defaulted)) throw new Win32Exception(Marshal.GetLastWin32Error());
      info.DaclPresent = present;
      ushort control; uint rev;
      if (!GetSecurityDescriptorControl(sd, out control, out rev)) throw new Win32Exception(Marshal.GetLastWin32Error());
      info.Protected = (control & SE_DACL_PROTECTED) != 0;
      info.FullSddl = ToSddl(sd, OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION);
      if (present) info.DaclSddl = ToSddl(sd, DACL_SECURITY_INFORMATION);
      return info;
    } finally { LocalFree(sd); }
  }

  public static void SetDacl(string path, string daclSddl) {
    if (String.IsNullOrEmpty(daclSddl)) throw new InvalidOperationException("Refusing to apply an empty DACL SDDL to " + path);
    IntPtr sd; uint size;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(daclSddl, 1, out sd, out size)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Invalid DACL SDDL for " + path);
    try {
      bool present, defaulted; IntPtr dacl;
      if (!GetSecurityDescriptorDacl(sd, out present, out dacl, out defaulted)) throw new Win32Exception(Marshal.GetLastWin32Error());
      if (!present) throw new InvalidOperationException("Refusing to apply a NULL DACL to " + path);
      ushort control; uint rev;
      if (!GetSecurityDescriptorControl(sd, out control, out rev)) throw new Win32Exception(Marshal.GetLastWin32Error());
      bool prot = (control & SE_DACL_PROTECTED) != 0;
      uint info = DACL_SECURITY_INFORMATION | (prot ? PROTECTED_DACL_SECURITY_INFORMATION : UNPROTECTED_DACL_SECURITY_INFORMATION);
      uint err = SetNamedSecurityInfoW(path, SE_FILE_OBJECT, info, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
      if (err != 0) throw new Win32Exception((int)err, "SetNamedSecurityInfoW(" + path + ") failed: " + err);
    } finally { LocalFree(sd); }
  }
}
'@
  Add-Type -TypeDefinition $aclNativeSource -Language CSharp
}

# ---------------- generic helpers ----------------

function Get-OptionalProp {
  param($Object, [string]$Name, $Default = $null)
  if ($null -eq $Object) { return $Default }
  $prop = $Object.PSObject.Properties[$Name]
  if ($null -eq $prop) { return $Default }
  return $prop.Value
}

function Get-NormalizedPath {
  param([string]$Path)
  if ([string]::IsNullOrWhiteSpace($Path)) { throw 'Empty path is not allowed' }
  $full = [System.IO.Path]::GetFullPath($Path)
  if ($full -match '^[A-Za-z]:\\$') { return $full }
  return $full.TrimEnd('\')
}

function Test-IsDriveRoot {
  param([string]$Path)
  return ($Path -match '^[A-Za-z]:\\$')
}

function Test-PathEqOrUnder {
  param([string]$Path, [string]$Root)
  $p = $Path.TrimEnd('\')
  $r = $Root.TrimEnd('\')
  if ([string]::Equals($p, $r, [StringComparison]::OrdinalIgnoreCase)) { return $true }
  return $p.StartsWith($r + '\', [StringComparison]::OrdinalIgnoreCase)
}

function Get-ParentPath {
  param([string]$Path)
  $t = $Path.TrimEnd('\')
  if ($t -match '^[A-Za-z]:$') { return $null }
  $par = [System.IO.Path]::GetDirectoryName($t)
  if ([string]::IsNullOrEmpty($par)) { return $null }
  $par = [System.IO.Path]::GetFullPath($par)
  if ($par -match '^[A-Za-z]:\\$') { return $par }
  return $par.TrimEnd('\')
}

function Get-Sha256Hex {
  param([byte[]]$Bytes)
  $sha = [System.Security.Cryptography.SHA256]::Create()
  try {
    $hash = $sha.ComputeHash($Bytes)
    return ([BitConverter]::ToString($hash)).Replace('-', '').ToLowerInvariant()
  } finally { $sha.Dispose() }
}

function Write-JsonFile {
  param([string]$Path, $Object, [int]$Depth = 14)
  $parent = Split-Path -Parent $Path
  if ($parent -and -not [System.IO.Directory]::Exists($parent)) { [void][System.IO.Directory]::CreateDirectory($parent) }
  $json = ConvertTo-Json -InputObject $Object -Depth $Depth
  [System.IO.File]::WriteAllBytes($Path, $script:Utf8NoBom.GetBytes($json))
  return $json
}

function Read-JsonFile {
  param([string]$Path)
  $text = [System.IO.File]::ReadAllText($Path, $script:Utf8NoBom)
  return ($text | ConvertFrom-Json)
}

function Get-WellKnownLabel {
  param([string]$Sid)
  switch ($Sid) {
    'S-1-5-18' { return 'NT AUTHORITY\SYSTEM' }
    'S-1-5-32-544' { return 'BUILTIN\Administrators' }
    'S-1-5-32-545' { return 'BUILTIN\Users' }
    'S-1-5-11' { return 'NT AUTHORITY\Authenticated Users' }
    'S-1-1-0' { return 'Everyone' }
    'S-1-5-4' { return 'NT AUTHORITY\INTERACTIVE' }
    'S-1-5-19' { return 'NT AUTHORITY\LOCAL SERVICE' }
    'S-1-5-20' { return 'NT AUTHORITY\NETWORK SERVICE' }
    'S-1-3-0' { return 'CREATOR OWNER' }
    'S-1-3-1' { return 'CREATOR GROUP' }
    'S-1-15-2-1' { return 'APPLICATION PACKAGE AUTHORITY\ALL APPLICATION PACKAGES' }
    'S-1-15-2-2' { return 'APPLICATION PACKAGE AUTHORITY\ALL RESTRICTED APPLICATION PACKAGES' }
    'S-1-5-32-546' { return 'BUILTIN\Guests' }
    'S-1-5-32-551' { return 'BUILTIN\Backup Operators' }
    'S-1-5-32-554' { return 'BUILTIN\Pre-Windows 2000 Compatible Access' }
    default { return $Sid }
  }
}

function Add-RetainSid {
  param($List, [string]$Sid, [string]$Source)
  $sidObj = $null
  try { $sidObj = New-Object System.Security.Principal.SecurityIdentifier($Sid) } catch { throw ('Invalid retain SID: ' + $Sid) }
  $value = $sidObj.Value
  foreach ($e in $List) {
    if ($e.sid -eq $value) {
      if ($e.sources -notcontains $Source) { $e.sources = @($e.sources) + $Source }
      return
    }
  }
  $List.Add([pscustomobject]@{ sid = $value; label = (Get-WellKnownLabel $value); sources = @($Source) })
}

function Get-RetainContext {
  param([string[]]$ExtraRetainSid = @())
  $list = New-Object System.Collections.Generic.List[object]
  Add-RetainSid $list 'S-1-5-18' 'builtin:SYSTEM'
  Add-RetainSid $list 'S-1-5-32-544' 'builtin:Administrators'
  $me = [System.Security.Principal.WindowsIdentity]::GetCurrent()
  Add-RetainSid $list $me.User.Value 'currentProcess'
  $tasks = New-Object System.Collections.Generic.List[object]
  $taskErrors = New-Object System.Collections.Generic.List[string]
  $getTask = Get-Command -Name Get-ScheduledTask -ErrorAction SilentlyContinue
  if ($null -ne $getTask) {
    $found = @()
    try { $found = @(Get-ScheduledTask -TaskName 'StellarLite*' -ErrorAction Stop) } catch { $taskErrors.Add('Get-ScheduledTask failed: ' + $_.Exception.Message) }
    foreach ($task in $found) {
      $uid = [string]$task.Principal.UserId
      try {
        if ($uid -match '^S-1-[0-9-]+$') {
          $sid = (New-Object System.Security.Principal.SecurityIdentifier($uid)).Value
        } else {
          $sid = (New-Object System.Security.Principal.NTAccount($uid)).Translate([System.Security.Principal.SecurityIdentifier]).Value
        }
        Add-RetainSid $list $sid ('scheduledTask:' + $task.TaskName)
        $tasks.Add([pscustomobject]@{ task = [string]$task.TaskName; state = [string]$task.State; sid = $sid; user = $uid; source = ('scheduledTask:' + $task.TaskName) })
      } catch { $taskErrors.Add(('task {0}: {1}' -f $task.TaskName, $_.Exception.Message)) }
    }
  }
  foreach ($x in @($ExtraRetainSid)) {
    if ($null -ne $x -and ([string]$x).Trim().Length -gt 0) { Add-RetainSid $list ([string]$x).Trim() 'cli:extraRetainSid' }
  }
  $sids = @($list | ForEach-Object { $_.sid })
  return [pscustomobject]@{ List = $list; Sids = $sids; Tasks = $tasks; TaskErrors = $taskErrors }
}

function Expand-ScopePath {
  param([string]$Raw, [string]$ScopeDir, [string]$DataParent)
  $v = $Raw.Replace('{{REPO}}', $script:RepoRoot).Replace('{{SCOPE_DIR}}', $ScopeDir)
  if ($v.Contains('{{DATA_PARENT}}')) {
    if (-not $DataParent) { throw ('Scope uses {{DATA_PARENT}} but no single common parent could be derived: ' + $Raw) }
    $v = $v.Replace('{{DATA_PARENT}}', $DataParent)
  }
  if ($v.Contains('{{')) { throw ('Unresolved token in scope path: ' + $Raw) }
  if (-not [System.IO.Path]::IsPathRooted($v)) { $v = Join-Path $ScopeDir $v }
  return (Get-NormalizedPath $v)
}

function Load-Scope {
  param([string]$ScopePath, [string[]]$TargetIdFilter = @())
  $resolvedScope = [System.IO.Path]::GetFullPath($ScopePath)
  if (-not [System.IO.File]::Exists($resolvedScope)) { throw ('Scope file not found: ' + $resolvedScope) }
  $scopeBytes = [System.IO.File]::ReadAllBytes($resolvedScope)
  $scopeHash = Get-Sha256Hex $scopeBytes
  $scope = Read-JsonFile $resolvedScope
  $ver = [int](Get-OptionalProp $scope 'version' 0)
  if ($ver -ne 1) { throw ('Unsupported scope version: ' + $ver) }
  $scopeDir = Split-Path -Parent $resolvedScope
  $targets = New-Object System.Collections.Generic.List[object]
  $instances = @()
  $registryFull = ''
  if ((Get-OptionalProp $scope 'includeRegistryRoles' $true) -ne $false) {
    $regRaw = [string](Get-OptionalProp $scope 'registry' '..\local-instances.json')
    if ([System.IO.Path]::IsPathRooted($regRaw)) { $registryFull = [System.IO.Path]::GetFullPath($regRaw) }
    else { $registryFull = [System.IO.Path]::GetFullPath((Join-Path $scopeDir $regRaw)) }
    if (-not [System.IO.File]::Exists($registryFull)) { throw ('Instance registry not found: ' + $registryFull) }
    $reg = Read-JsonFile $registryFull
    $instances = @(Get-OptionalProp $reg 'instances' @())
    foreach ($inst in $instances) {
      $iid = [string]$inst.id
      if ($iid -notmatch '^[A-Za-z0-9_-]+$') { throw ('Invalid instance id in registry: ' + $iid) }
      $homeRaw = [string](Get-OptionalProp $inst 'home' '')
      if ([string]::IsNullOrWhiteSpace($homeRaw)) { throw ('Instance has no home: ' + $iid) }
      $homePath = Get-NormalizedPath $homeRaw
      $targets.Add([pscustomobject]@{
        id = ('role-' + $iid.ToLowerInvariant()); category = 'role-home'; path = $homePath; recursive = $true;
        source = ('registry:instances[' + $iid + '].home'); reason = 'role data home from local-instances.json'; credentialEvidence = @()
      })
    }
  }
  $dataParent = ''
  if ((Get-OptionalProp $scope 'includeDataParent' $true) -ne $false -and $instances.Count -gt 0) {
    $parents = New-Object System.Collections.Generic.List[string]
    foreach ($inst in $instances) {
      $homePath = Get-NormalizedPath ([string]$inst.home)
      $par = Get-ParentPath $homePath
      if ($par -and -not $parents.Contains($par)) { $parents.Add($par) }
    }
    if ($parents.Count -eq 1) {
      $dataParent = $parents[0]
      $targets.Add([pscustomobject]@{
        id = 'data-parent'; category = 'data-parent'; path = $dataParent; recursive = $false;
        source = 'derived:common parent of registry role homes'; reason = 'dedicated data parent (self only; role homes are separate targets)'; credentialEvidence = @()
      })
    } elseif ($parents.Count -gt 1) {
      throw 'Role homes do not share one parent; set includeDataParent false or list the parent explicitly'
    }
  }
  $explicit = @(Get-OptionalProp $scope 'targets' @())
  foreach ($t in $explicit) {
    $tid = [string]$t.id
    if ($tid -notmatch '^[A-Za-z0-9_.-]+$') { throw ('Invalid target id: ' + $tid) }
    $raw = [string](Get-OptionalProp $t 'path' '')
    if (-not $raw) { throw ('Target has no path: ' + $tid) }
    $resolved = Expand-ScopePath $raw $scopeDir $dataParent
    $rec = $true
    $recProp = $t.PSObject.Properties['recursive']
    if ($null -ne $recProp) { $rec = [bool]$recProp.Value }
    $targets.Add([pscustomobject]@{
      id = $tid; category = [string](Get-OptionalProp $t 'category' 'other'); path = $resolved; recursive = $rec;
      source = ('scope:targets[id=' + $tid + ']'); reason = [string](Get-OptionalProp $t 'reason' ''); credentialEvidence = @(Get-OptionalProp $t 'credentialEvidence' @())
    })
  }
  $ids = @{}
  foreach ($t in $targets) {
    if ($ids.ContainsKey($t.id)) { throw ('Duplicate target id: ' + $t.id) }
    $ids[$t.id] = $true
  }
  if ($TargetIdFilter.Count -gt 0) {
    $wanted = @{}
    foreach ($id in $TargetIdFilter) {
      $wanted[$id] = $true
      if (-not $ids.ContainsKey($id)) { throw ('Unknown target id: ' + $id) }
    }
    $filtered = New-Object System.Collections.Generic.List[object]
    foreach ($t in $targets) { if ($wanted.ContainsKey($t.id)) { $filtered.Add($t) } }
    $targets = $filtered
  }
  return [pscustomobject]@{ ScopePath = $resolvedScope; ScopeSha256 = $scopeHash; RegistryPath = $registryFull; Targets = $targets; Raw = $scope }
}

function Assert-TargetSafety {
  param($Target)
  $p = [string]$Target.path
  if ($p -notmatch '^[A-Za-z]:\\') { throw ('Unsafe target (not an absolute drive path): ' + $p) }
  if (Test-IsDriveRoot $p) { throw ('Unsafe target (drive root refused): ' + $p) }
  $repo = $script:RepoRoot
  $exact = New-Object System.Collections.Generic.List[string]
  $pfx86 = [Environment]::GetEnvironmentVariable('ProgramFiles(x86)')
  foreach ($x in @($repo, (Join-Path $repo 'data'), (Join-Path $repo 'data\backups'), (Join-Path $repo 'scripts'), (Join-Path $repo 'core'), (Join-Path $repo 'console'), (Join-Path $repo 'tools'), (Join-Path $repo 'triggers'), (Join-Path $repo 'docs'), (Join-Path $repo 'vendor'), (Join-Path $repo 'node_modules'), $env:WINDIR, $env:ProgramFiles, $pfx86, $env:ProgramData, [Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('UserProfile'))) {
    if (-not [string]::IsNullOrWhiteSpace($x)) { $exact.Add((Get-NormalizedPath $x)) }
  }
  foreach ($x in $exact) {
    if ([string]::Equals($p, $x, [StringComparison]::OrdinalIgnoreCase)) { throw ('Unsafe target (shared/forbidden root refused): ' + $p) }
  }
  if ([bool]$Target.recursive) {
    $critical = New-Object System.Collections.Generic.List[string]
    foreach ($x in $exact) { $critical.Add($x) }
    $critical.Add((Get-NormalizedPath (Join-Path $repo '.git')))
    $critical.Add((Get-NormalizedPath (Join-Path $repo 'data\state')))
    foreach ($x in $critical) {
      if (Test-PathEqOrUnder $x $p) { throw ('Unsafe recursive target would include forbidden/shared path ' + $x + ' : ' + $p) }
    }
  }
  if ((Test-PathEqOrUnder $p (Get-NormalizedPath $env:WINDIR)) -or (Test-PathEqOrUnder $p (Get-NormalizedPath $env:ProgramFiles))) { throw ('Unsafe target inside Windows/Program Files: ' + $p) }
}

function Assert-TargetsSafe {
  param($Targets)
  foreach ($t in $Targets) { Assert-TargetSafety $t }
}

function Assert-NoOverlap {
  param($Targets)
  $arr = $Targets
  if ($null -eq $arr) { return }
  for ($i = 0; $i -lt $arr.Count; $i++) {
    for ($j = $i + 1; $j -lt $arr.Count; $j++) {
      $a = $arr[$i]; $b = $arr[$j]
      if ([string]::Equals($a.path, $b.path, [StringComparison]::OrdinalIgnoreCase)) { throw ('Duplicate target path: ' + $a.path) }
      if ([bool]$a.recursive -and (Test-PathEqOrUnder $b.path $a.path)) { throw ('Overlapping recursive target: ' + $a.path + ' contains ' + $b.path) }
      if ([bool]$b.recursive -and (Test-PathEqOrUnder $a.path $b.path)) { throw ('Overlapping recursive target: ' + $b.path + ' contains ' + $a.path) }
    }
  }
}

function Assert-OutsideTargetTree {
  param([string]$Purpose, [string]$Path, $Targets)
  if ([string]::IsNullOrWhiteSpace($Path)) { throw ($Purpose + ' is required') }
  $p = Get-NormalizedPath $Path
  foreach ($t in $Targets) {
    if ((Test-PathEqOrUnder $p $t.path) -or (Test-PathEqOrUnder $t.path $p)) {
      throw (($Purpose + ' must not be inside, equal to, or an ancestor of a target path: ') + $p)
    }
  }
  return $p
}

# ---------------- scan / summary ----------------

function Build-AclSummary {
  param($Records, [string[]]$RetainSids, $ScanMeta = $null)
  $retainSet = @{}
  foreach ($s in $RetainSids) { $retainSet[$s] = $true }
  $subjectDict = @{}
  $ownerDict = @{}
  $stats = [ordered]@{
    totalEntries = 0; directories = 0; files = 0;
    protectedDaclEntries = 0; inheritanceEnabledEntries = 0;
    explicitAceEntries = 0; denyEntries = 0;
    totalAceCount = 0; allowAceCount = 0; denyAceCount = 0;
    inheritedAceCount = 0; explicitAceCount = 0;
    nonRetainedAllowAceCount = 0; nonRetainedAllowEntryCount = 0;
    subjectCount = 0; ownerCount = 0
  }
  foreach ($r in $Records) {
    $stats.totalEntries++
    if ($r.itemType -eq 'Directory') { $stats.directories++ } else { $stats.files++ }
    if ([bool]$r.protected) { $stats.protectedDaclEntries++ } else { $stats.inheritanceEnabledEntries++ }
    if ($null -ne $r.ownerSid -and ([string]$r.ownerSid).Length -gt 0) {
      $osid = [string]$r.ownerSid
      if (-not $ownerDict.ContainsKey($osid)) { $ownerDict[$osid] = 0 }
      $ownerDict[$osid] = [int]$ownerDict[$osid] + 1
    }
    $dacl = [string](Get-OptionalProp $r 'daclSddl' '')
    if ([string]::IsNullOrEmpty($dacl)) { continue }
    $sd = $null
    try { $sd = New-Object System.Security.AccessControl.RawSecurityDescriptor($dacl) } catch { continue }
    if ($null -eq $sd.DiscretionaryAcl) { continue }
    $hasExplicit = $false; $hasDeny = $false; $hasNr = $false
    foreach ($ace in $sd.DiscretionaryAcl) {
      $atype = [string]$ace.AceType
      $isAllow = ($atype -match 'Allowed')
      $isDeny = ($atype -match 'Denied')
      $flags = [int]$ace.AceFlags
      $inherited = (($flags -band 0x10) -ne 0)
      $sid = [string]$ace.SecurityIdentifier.Value
      $stats.totalAceCount++
      if ($isAllow) { $stats.allowAceCount++ }
      if ($isDeny) { $stats.denyAceCount++ }
      if ($inherited) { $stats.inheritedAceCount++ } else { $stats.explicitAceCount++; $hasExplicit = $true }
      if (-not $subjectDict.ContainsKey($sid)) {
        $subjectDict[$sid] = [pscustomobject]@{ sid = $sid; label = (Get-WellKnownLabel $sid); retained = $retainSet.ContainsKey($sid); allowAces = 0; denyAces = 0 }
      }
      $sub = $subjectDict[$sid]
      if ($isAllow) {
        $sub.allowAces = [int]$sub.allowAces + 1
        if (-not $retainSet.ContainsKey($sid)) { $stats.nonRetainedAllowAceCount++; $hasNr = $true }
      }
      if ($isDeny) {
        $sub.denyAces = [int]$sub.denyAces + 1
        $hasDeny = $true
      }
    }
    if ($hasExplicit) { $stats.explicitAceEntries++ }
    if ($hasDeny) { $stats.denyEntries++ }
    if ($hasNr) { $stats.nonRetainedAllowEntryCount++ }
  }
  $stats.subjectCount = $subjectDict.Count
  $stats.ownerCount = $ownerDict.Count
  $subjects = @($subjectDict.Values | Sort-Object -Property @{Expression = { $_.retained }; Descending = $true}, @{Expression = { $_.allowAces }; Descending = $true}, @{Expression = { $_.sid }; Descending = $false})
  $owners = @($ownerDict.GetEnumerator() | ForEach-Object { [pscustomobject]@{ sid = $_.Key; label = (Get-WellKnownLabel $_.Key); count = $_.Value; retained = $retainSet.ContainsKey($_.Key) } } | Sort-Object -Property count -Descending)
  $obj = [pscustomobject]$stats
  $obj | Add-Member -NotePropertyName subjects -NotePropertyValue $subjects -Force
  $obj | Add-Member -NotePropertyName owners -NotePropertyValue $owners -Force
  $obj | Add-Member -NotePropertyName retainedSids -NotePropertyValue @($RetainSids) -Force
  if ($null -ne $ScanMeta) {
    $obj | Add-Member -NotePropertyName blockedTargets -NotePropertyValue ([int]$ScanMeta.blockedTargets) -Force
    $obj | Add-Member -NotePropertyName reparsePointCount -NotePropertyValue ([int]$ScanMeta.reparsePointCount) -Force
    $obj | Add-Member -NotePropertyName aclErrorCount -NotePropertyValue ([int]$ScanMeta.aclErrorCount) -Force
  } else {
    $obj | Add-Member -NotePropertyName blockedTargets -NotePropertyValue 0 -Force
    $obj | Add-Member -NotePropertyName reparsePointCount -NotePropertyValue 0 -Force
    $obj | Add-Member -NotePropertyName aclErrorCount -NotePropertyValue 0 -Force
  }
  return $obj
}

function Invoke-Scan {
  param($Targets, [string[]]$RetainSids)
  $retainSet = @{}
  foreach ($s in $RetainSids) { $retainSet[$s] = $true }
  $records = New-Object System.Collections.Generic.List[object]
  $targetStates = New-Object System.Collections.Generic.List[object]
  $seenPaths = @{}
  $allReparse = New-Object System.Collections.Generic.List[string]
  $allErrors = New-Object System.Collections.Generic.List[string]
  $reparseFlag = [System.IO.FileAttributes]::ReparsePoint
  $dirFlag = [System.IO.FileAttributes]::Directory
  foreach ($t in $Targets) {
    $st = [pscustomobject]@{
      id = [string]$t.id; category = [string](Get-OptionalProp $t 'category' 'role'); path = [string]$t.path;
      recursive = [bool]$t.recursive; source = [string](Get-OptionalProp $t 'source' '');
      reason = [string](Get-OptionalProp $t 'reason' ''); credentialEvidence = @(Get-OptionalProp $t 'credentialEvidence' @());
      status = 'ok'; entries = 0; directories = 0; files = 0;
      protectedEntries = 0; inheritanceEnabledEntries = 0;
      explicitAceCount = 0; denyAceCount = 0; nonRetainedAllowAceCount = 0;
      reparsePoints = @(); errors = @()
    }
    $rp = New-Object System.Collections.Generic.List[string]
    $errs = New-Object System.Collections.Generic.List[string]
    $root = [string]$t.path
    if (-not [System.IO.Directory]::Exists($root)) {
      $st.status = 'blocked'
      $errs.Add('target root missing or not a directory')
      $st.reparsePoints = $rp.ToArray(); $st.errors = $errs.ToArray()
      $targetStates.Add($st)
      continue
    }
    $rootAttr = $null
    try { $rootAttr = [System.IO.File]::GetAttributes($root) } catch { $errs.Add('attribute read failed: ' + $_.Exception.Message) }
    if ($null -eq $rootAttr) {
      $st.status = 'blocked'; $st.reparsePoints = $rp.ToArray(); $st.errors = $errs.ToArray(); $targetStates.Add($st); continue
    }
    if (($rootAttr -band $reparseFlag) -ne 0) {
      $st.status = 'blocked'; $rp.Add($root); $allReparse.Add($root)
      $st.reparsePoints = $rp.ToArray(); $st.errors = $errs.ToArray(); $targetStates.Add($st); continue
    }
    if (($rootAttr -band $dirFlag) -eq 0) {
      $st.status = 'blocked'; $errs.Add('target root is not a directory')
      $st.reparsePoints = $rp.ToArray(); $st.errors = $errs.ToArray(); $targetStates.Add($st); continue
    }
    $stack = New-Object System.Collections.Stack
    $stack.Push(@($root, ''))
    while ($stack.Count -gt 0) {
      $item = $stack.Pop()
      $p = [string]$item[0]
      $rel = [string]$item[1]
      $attr = $null
      try { $attr = [System.IO.File]::GetAttributes($p) } catch {
        $errs.Add('attribute read failed for ' + $p + ': ' + $_.Exception.Message); $st.status = 'blocked'; continue
      }
      if (($attr -band $reparseFlag) -ne 0) {
        $st.status = 'blocked'; $rp.Add($p); $allReparse.Add($p); continue
      }
      $isDir = (($attr -band $dirFlag) -ne 0)
      $acl = $null
      try { $acl = [AclNative]::Get($p) } catch {
        $errs.Add('ACL read failed for ' + $p + ': ' + $_.Exception.Message); $st.status = 'blocked'; continue
      }
      $key = $p.ToLowerInvariant()
      if ($seenPaths.ContainsKey($key)) {
        $errs.Add('duplicate path reached through overlapping targets: ' + $p); $st.status = 'blocked'; continue
      }
      $seenPaths[$key] = $true
      $relDisp = $rel
      if ([string]::IsNullOrEmpty($relDisp)) { $relDisp = '.' }
      $rec = [pscustomobject]@{
        targetId = [string]$t.id; path = $p; relativePath = $relDisp;
        itemType = $(if ($isDir) { 'Directory' } else { 'File' }); isDirectory = $isDir;
        ownerSid = $acl.OwnerSid; groupSid = $acl.GroupSid;
        daclPresent = [bool]$acl.DaclPresent; protected = [bool]$acl.Protected;
        daclSddl = $acl.DaclSddl; fullSddl = $acl.FullSddl
      }
      $records.Add($rec)
      $st.entries++; if ($isDir) { $st.directories++ } else { $st.files++ }
      if ($acl.Protected) { $st.protectedEntries++ } else { $st.inheritanceEnabledEntries++ }
      if (-not $acl.DaclPresent -or [string]::IsNullOrEmpty([string]$acl.DaclSddl)) {
        $errs.Add('NULL or absent DACL (unsupported; blocked): ' + $p); $st.status = 'blocked'
      } else {
        try {
          $rawSd = New-Object System.Security.AccessControl.RawSecurityDescriptor($acl.DaclSddl)
          if ($null -ne $rawSd.DiscretionaryAcl) {
            foreach ($ace in $rawSd.DiscretionaryAcl) {
              $atype = [string]$ace.AceType
              $flags = [int]$ace.AceFlags
              $inherited = (($flags -band 0x10) -ne 0)
              $sid = [string]$ace.SecurityIdentifier.Value
              if ($atype -match 'Denied') { $st.denyAceCount++ }
              if (-not $inherited) { $st.explicitAceCount++ }
              if ($atype -match 'Allowed' -and -not $retainSet.ContainsKey($sid)) { $st.nonRetainedAllowAceCount++ }
            }
          }
        } catch {
          $errs.Add('DACL parse failed for ' + $p + ': ' + $_.Exception.Message); $st.status = 'blocked'
        }
      }
      if ($isDir -and [bool]$t.recursive) {
        try {
          $kids = @([System.IO.Directory]::EnumerateFileSystemEntries($p))
          [Array]::Sort($kids, [System.StringComparer]::OrdinalIgnoreCase)
          for ($i = $kids.Count - 1; $i -ge 0; $i--) {
            $child = [string]$kids[$i]
            $name = [System.IO.Path]::GetFileName($child)
            if ([string]::IsNullOrEmpty($rel)) { $childRel = $name } else { $childRel = $rel + '\' + $name }
            $stack.Push(@($child, $childRel))
          }
        } catch {
          $errs.Add('directory enumeration failed for ' + $p + ': ' + $_.Exception.Message); $st.status = 'blocked'
        }
      }
    }
    $st.reparsePoints = $rp.ToArray(); $st.errors = $errs.ToArray()
    if ($st.status -ne 'ok' -or $errs.Count -gt 0 -or $rp.Count -gt 0) { $st.status = 'blocked' }
    foreach ($e in $errs) { $allErrors.Add($e) }
    $targetStates.Add($st)
  }
  $blockedTargets = 0
  $blockers = New-Object System.Collections.Generic.List[string]
  foreach ($s in $targetStates) {
    if ($s.status -ne 'ok') {
      $blockedTargets++
      $why = @()
      if ($s.reparsePoints.Count -gt 0) { $why += ('reparsePoint=' + (($s.reparsePoints | Select-Object -First 3) -join ',')) }
      if ($s.errors.Count -gt 0) { $why += (($s.errors | Select-Object -First 3) -join '; ') }
      $blockers.Add(('target ' + $s.id + ': ' + ($why -join ' | ')))
    }
  }
  $meta = [pscustomobject]@{ blockedTargets = $blockedTargets; reparsePointCount = $allReparse.Count; aclErrorCount = $allErrors.Count }
  $summary = Build-AclSummary $records $RetainSids $meta
  return [pscustomobject]@{ Records = $records; Targets = $targetStates; Blockers = $blockers.ToArray(); BlockedTargets = $blockedTargets; ReparsePoints = $allReparse.ToArray(); Errors = $allErrors.ToArray(); Summary = $summary }
}

# ---------------- desired DACL / ancestor risk / output helpers ----------------

function Get-DesiredDaclChange {
  param($Record, [string[]]$RetainSids)
  $retainSet = @{}
  foreach ($s in $RetainSids) { $retainSet[$s] = $true }
  $src = [string]$Record.daclSddl
  if ([string]::IsNullOrEmpty($src)) { throw ('Refusing to transform an absent DACL for ' + $Record.path) }
  $sd = New-Object System.Security.AccessControl.RawSecurityDescriptor($src)
  $newDacl = New-Object System.Security.AccessControl.RawAcl([byte]2, 0)
  $denyCount = 0
  $removed = New-Object System.Collections.Generic.List[string]
  $removedSeen = @{}
  if ($null -ne $sd.DiscretionaryAcl) {
    foreach ($ace in $sd.DiscretionaryAcl) {
      $atype = [string]$ace.AceType
      if ($atype -notmatch 'Denied') {
        if ($atype -match 'Allowed') {
          $sid = [string]$ace.SecurityIdentifier.Value
          if (-not $retainSet.ContainsKey($sid) -and -not $removedSeen.ContainsKey($sid)) {
            $removedSeen[$sid] = $true; $removed.Add($sid)
          }
        }
        continue
      }
      $ace.AceFlags = [System.Security.AccessControl.AceFlags](([int]$ace.AceFlags) -band (-bnot [int][System.Security.AccessControl.AceFlags]::Inherited))
      $newDacl.InsertAce($newDacl.Count, $ace)
      $denyCount++
    }
  }
  if ([bool]$Record.isDirectory) {
    $flags = [System.Security.AccessControl.AceFlags]([int][System.Security.AccessControl.AceFlags]::ContainerInherit -bor [int][System.Security.AccessControl.AceFlags]::ObjectInherit)
  } else {
    $flags = [System.Security.AccessControl.AceFlags]::None
  }
  foreach ($sidStr in $RetainSids) {
    $sidObj = New-Object System.Security.Principal.SecurityIdentifier($sidStr)
    $allowAce = New-Object System.Security.AccessControl.CommonAce($flags, [System.Security.AccessControl.AceQualifier]::AccessAllowed, [int]0x1F01FF, $sidObj, $false, $null)
    $newDacl.InsertAce($newDacl.Count, $allowAce)
  }
  $out = New-Object System.Security.AccessControl.RawSecurityDescriptor('D:PAI')
  $out.DiscretionaryAcl = $newDacl
  $desired = $out.GetSddlForm([System.Security.AccessControl.AccessControlSections]::Access)
  return [pscustomobject]@{ desiredSddl = $desired; removedAllowSids = $removed.ToArray(); denyCount = $denyCount; allowCount = $RetainSids.Count }
}

function Get-AncestorRiskReport {
  param($Targets, [string[]]$RetainSids)
  $retainSet = @{}
  foreach ($s in $RetainSids) { $retainSet[$s] = $true }
  $targetSet = @{}
  foreach ($t in $Targets) { $targetSet[([string]$t.path).ToLowerInvariant()] = $true }
  $groups = @{}
  $errors = New-Object System.Collections.Generic.List[string]
  foreach ($t in $Targets) {
    $par = Get-ParentPath ([string]$t.path)
    while ($par) {
      $key = $par.ToLowerInvariant()
      if (-not $groups.ContainsKey($key)) {
        $grp = [pscustomobject]@{ path = $par; targeted = $targetSet.ContainsKey($key); forTargets = @(); evalError = $null; risks = @() }
        try {
          $acl = [AclNative]::Get($par)
          $riskList = New-Object System.Collections.Generic.List[object]
          $seenRisk = @{}
          if ($acl.DaclPresent -and -not [string]::IsNullOrEmpty([string]$acl.DaclSddl)) {
            $sd = New-Object System.Security.AccessControl.RawSecurityDescriptor($acl.DaclSddl)
            if ($null -ne $sd.DiscretionaryAcl) {
              foreach ($ace in $sd.DiscretionaryAcl) {
                if ([string]$ace.AceType -notmatch 'Allowed') { continue }
                $sid = [string]$ace.SecurityIdentifier.Value
                if ($retainSet.ContainsKey($sid)) { continue }
                $mask = [int]$ace.AccessMask
                $rights = @()
                if (($mask -band 0x00010000) -ne 0) { $rights += 'DELETE' }
                if (($mask -band 0x00000040) -ne 0) { $rights += 'FILE_DELETE_CHILD' }
                if (($mask -band 0x00040000) -ne 0) { $rights += 'WRITE_DAC' }
                if (($mask -band 0x00080000) -ne 0) { $rights += 'WRITE_OWNER' }
                if (($mask -band 0x10000000) -ne 0) { $rights += 'GENERIC_ALL' }
                if ($rights.Count -eq 0) { continue }
                $rk = $sid + '|' + ($rights -join ',') + '|' + [string]$ace.AceFlags
                if ($seenRisk.ContainsKey($rk)) { continue }
                $seenRisk[$rk] = $true
                $riskList.Add([pscustomobject]@{
                  sid = $sid; label = (Get-WellKnownLabel $sid); rights = @($rights);
                  accessMaskHex = ('0x{0:X8}' -f $mask); aceFlags = [string]$ace.AceFlags;
                  inherited = ((([int]$ace.AceFlags) -band 0x10) -ne 0)
                })
              }
            }
          }
          $grp.risks = $riskList.ToArray()
        } catch { $grp.evalError = $_.Exception.Message; $errors.Add($par + ': ' + $_.Exception.Message) }
        $groups[$key] = $grp
      } else { $grp = $groups[$key] }
      if (-not ($grp.forTargets -contains [string]$t.id)) { $grp.forTargets = @($grp.forTargets) + [string]$t.id }
      $par = Get-ParentPath $par
    }
  }
  $withRisk = @($groups.Values | Where-Object { $_.risks.Count -gt 0 -or $null -ne $_.evalError } | Sort-Object -Property path)
  $residual = @($withRisk | Where-Object { -not $_.targeted } | ForEach-Object { $_.path })
  return [pscustomobject]@{ Groups = $withRisk; ResidualPaths = $residual; Errors = $errors.ToArray() }
}

function Format-BriefSummary {
  param($s)
  return ('entries={0} dirs={1} files={2} protectedDacl={3} inheritanceEnabled={4} explicitAces={5} inheritedAces={6} denyAces={7} nonRetainedAllowAces={8} nonRetainedAllowEntries={9} subjects={10} owners={11}' -f $s.totalEntries, $s.directories, $s.files, $s.protectedDaclEntries, $s.inheritanceEnabledEntries, $s.explicitAceCount, $s.inheritedAceCount, $s.denyAceCount, $s.nonRetainedAllowAceCount, $s.nonRetainedAllowEntryCount, $s.subjectCount, $s.ownerCount)
}

function Format-BriefLines {
  param($s)
  $out = New-Object System.Collections.Generic.List[string]
  $out.Add('entries=' + $s.totalEntries + ' directories=' + $s.directories + ' files=' + $s.files)
  $out.Add('protectedDaclEntries=' + $s.protectedDaclEntries + ' inheritanceEnabledEntries=' + $s.inheritanceEnabledEntries)
  $out.Add('aceTotal=' + $s.totalAceCount + ' allow=' + $s.allowAceCount + ' deny=' + $s.denyAceCount + ' inherited=' + $s.inheritedAceCount + ' explicit=' + $s.explicitAceCount)
  $out.Add('denyEntries=' + $s.denyEntries + ' explicitAceEntries=' + $s.explicitAceEntries)
  $out.Add('nonRetainedAllowAces=' + $s.nonRetainedAllowAceCount + ' nonRetainedAllowEntries=' + $s.nonRetainedAllowEntryCount + ' subjects=' + $s.subjectCount + ' owners=' + $s.ownerCount)
  $out.Add('blockedTargets=' + $s.blockedTargets + ' reparsePointCount=' + $s.reparsePointCount + ' aclErrorCount=' + $s.aclErrorCount)
  return $out.ToArray()
}

function Format-SubjectLines {
  param($s)
  $out = New-Object System.Collections.Generic.List[string]
  foreach ($sub in $s.subjects) {
    $out.Add(('subject sid={0} label={1} retained={2} allowAces={3} denyAces={4}' -f $sub.sid, $sub.label, $sub.retained, $sub.allowAces, $sub.denyAces))
  }
  return $out.ToArray()
}

function New-Outcome {
  param([int]$ExitCode, $Report, $Lines)
  return [pscustomobject]@{ ExitCode = $ExitCode; Report = $Report; Lines = @($Lines) }
}

# ---------------- Audit ----------------

function Invoke-AuditAction {
  param($Scope, $RetainCtx)
  $targets = $Scope.Targets
  Assert-TargetsSafe $targets
  Assert-NoOverlap $targets
  $scan = Invoke-Scan $targets $RetainCtx.Sids
  $anc = Get-AncestorRiskReport $targets $RetainCtx.Sids
  $targetResults = @()
  foreach ($s in $scan.Targets) {
    $targetResults += [pscustomobject]@{
      id = $s.id; category = $s.category; path = $s.path; recursive = $s.recursive; source = $s.source;
      reason = $s.reason; credentialEvidence = @($s.credentialEvidence); status = $s.status;
      entries = $s.entries; directories = $s.directories; files = $s.files;
      protectedEntries = $s.protectedEntries; inheritanceEnabledEntries = $s.inheritanceEnabledEntries;
      explicitAceCount = $s.explicitAceCount; denyAceCount = $s.denyAceCount; nonRetainedAllowAceCount = $s.nonRetainedAllowAceCount;
      reparsePoints = @($s.reparsePoints); errors = @($s.errors)
    }
  }
  $ok = ($scan.BlockedTargets -eq 0)
  $report = [ordered]@{
    format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'audit'; action = 'Audit';
    generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); ok = $ok;
    result = $(if ($ok) { 'AUDIT_OK' } else { 'AUDIT_BLOCKED' });
    scopePath = $Scope.ScopePath; scopeSha256 = $Scope.ScopeSha256; registryPath = $Scope.RegistryPath;
    retain = [ordered]@{ sids = @($RetainCtx.Sids); details = $RetainCtx.List.ToArray(); tasks = $RetainCtx.Tasks.ToArray(); taskErrors = $RetainCtx.TaskErrors.ToArray() };
    targets = $targetResults; summary = $scan.Summary; blockers = @($scan.Blockers);
    reparsePoints = @($scan.ReparsePoints); errors = @($scan.Errors);
    ancestorRisks = $anc.Groups; residualAncestorRiskPaths = @($anc.ResidualPaths); ancestorRiskErrors = @($anc.Errors)
  }
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add('ACL AUDIT (read-only; no file contents read or copied)')
  $lines.Add('scope=' + $Scope.ScopePath)
  $lines.Add('retainSids=' + ($RetainCtx.Sids -join ','))
  $lines.Add('--- BEFORE / CURRENT SUMMARY ---')
  foreach ($l in (Format-BriefLines $scan.Summary)) { $lines.Add($l) }
  foreach ($l in (Format-SubjectLines $scan.Summary)) { $lines.Add($l) }
  $lines.Add('--- TARGETS ---')
  foreach ($t in $targetResults) {
    $lines.Add(('target id={0} category={1} path={2} recursive={3} status={4} entries={5} dirs={6} files={7} protected={8} explicitAces={9} denyAces={10} nonRetainedAllowAces={11}' -f $t.id, $t.category, $t.path, $t.recursive, $t.status, $t.entries, $t.directories, $t.files, $t.protectedEntries, $t.explicitAceCount, $t.denyAceCount, $t.nonRetainedAllowAceCount))
    foreach ($r in $t.reparsePoints) { $lines.Add('  REFUSE reparse point: ' + $r) }
    foreach ($e in $t.errors) { $lines.Add('  ERROR/BLOCK: ' + $e) }
  }
  $lines.Add('--- ANCESTOR RISK (report only; never targeted by this scope) ---')
  $lines.Add('ancestorRiskGroups=' + @($anc.Groups).Count + ' residualNonTargetedAncestors=' + @($anc.ResidualPaths).Count)
  foreach ($g in $anc.Groups) {
    $rs = @($g.risks | ForEach-Object { $_.label + ':' + ($_.rights -join '/') }) -join '; '
    $lines.Add(('ancestor path={0} targeted={1} risks={2}' -f $g.path, $g.targeted, $rs))
  }
  foreach ($b in $scan.Blockers) { $lines.Add('BLOCKER: ' + $b) }
  $lines.Add('RESULT: ' + $report.result)
  return (New-Outcome -ExitCode $(if ($ok) { 0 } else { 2 }) -Report $report -Lines $lines.ToArray())
}

# ---------------- Plan ----------------

function Invoke-PlanAction {
  param($Scope, $RetainCtx, [string]$WorkDir)
  if ([string]::IsNullOrWhiteSpace($WorkDir)) { throw '-WorkDir is required for Plan' }
  $targets = $Scope.Targets
  Assert-TargetsSafe $targets
  Assert-NoOverlap $targets
  $work = Assert-OutsideTargetTree 'WorkDir' $WorkDir $targets
  $scan = Invoke-Scan $targets $RetainCtx.Sids
  $ok = ($scan.BlockedTargets -eq 0)
  if (-not $ok) {
    $report = [ordered]@{
      format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'plan'; action = 'Plan';
      generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); ok = $false; result = 'PLAN_BLOCKED';
      scopePath = $Scope.ScopePath; scopeSha256 = $Scope.ScopeSha256; blockers = @($scan.Blockers); summaryBefore = $scan.Summary
    }
    $ln = @('PLAN BLOCKED - no plan.json written', 'summary: ' + (Format-BriefSummary $scan.Summary))
    foreach ($b in $scan.Blockers) { $ln += ('BLOCKER: ' + $b) }
    $ln += 'RESULT: PLAN_BLOCKED'
    return (New-Outcome -ExitCode 2 -Report $report -Lines $ln)
  }
  if (-not [System.IO.Directory]::Exists($work)) { [void][System.IO.Directory]::CreateDirectory($work) }
  $entries = New-Object System.Collections.Generic.List[object]
  $predRecords = New-Object System.Collections.Generic.List[object]
  $needs = 0; $compliant = 0; $predictedRemovedAces = 0; $predictedRemovedEntries = 0
  foreach ($r in $scan.Records) {
    $chg = Get-DesiredDaclChange $r $RetainCtx.Sids
    $changed = ($r.daclSddl -cne $chg.desiredSddl)
    if ($changed) { $needs++ } else { $compliant++ }
    $removedSids = @($chg.removedAllowSids)
    $entries.Add([pscustomobject]@{
      targetId = $r.targetId; path = $r.path; relativePath = $r.relativePath; itemType = $r.itemType; isDirectory = [bool]$r.isDirectory;
      ownerSid = $r.ownerSid; protectedBefore = [bool]$r.protected; daclPresent = [bool]$r.daclPresent;
      beforeSddl = $r.daclSddl; desiredSddl = $chg.desiredSddl; protectedAfter = $true;
      needsChange = $changed; removedAllowSids = $removedSids; denyAcesPreserved = $chg.denyCount
    })
    $predRecords.Add([pscustomobject]@{ itemType = $r.itemType; ownerSid = $r.ownerSid; protected = $true; daclSddl = $chg.desiredSddl })
  }
  $after = Build-AclSummary $predRecords $RetainCtx.Sids
  $anc = Get-AncestorRiskReport $targets $RetainCtx.Sids
  $targetList = @()
  foreach ($t in $targets) {
    $targetList += [pscustomobject]@{
      id = $t.id; category = $t.category; path = $t.path; recursive = [bool]$t.recursive; source = $t.source;
      reason = [string](Get-OptionalProp $t 'reason' ''); credentialEvidence = @(Get-OptionalProp $t 'credentialEvidence' @())
    }
  }
  $plan = [ordered]@{
    format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'plan'; action = 'Plan';
    generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); ok = $true; result = 'PLAN_READY';
    scopePath = $Scope.ScopePath; scopeSha256 = $Scope.ScopeSha256; registryPath = $Scope.RegistryPath;
    policy = [ordered]@{
      name = 'stellar-lite-acl-tighten-v1'; mode = 'replace-DACL-with-protected-retain-allow-and-existing-deny';
      retainSids = @($RetainCtx.Sids); retainDetails = $RetainCtx.List.ToArray(); tasks = $RetainCtx.Tasks.ToArray(); taskErrors = $RetainCtx.TaskErrors.ToArray()
    };
    targets = $targetList;
    counts = [ordered]@{
      entries = $entries.Count; directories = $scan.Summary.directories; files = $scan.Summary.files;
      needsChange = $needs; alreadyCompliant = $compliant;
      removedNonRetainedAllowAces = $scan.Summary.nonRetainedAllowAceCount;
      removedNonRetainedAllowEntries = $scan.Summary.nonRetainedAllowEntryCount;
      denyAcesBefore = $scan.Summary.denyAceCount; denyAcesAfter = $after.denyAceCount;
      allowAcesBefore = $scan.Summary.allowAceCount; allowAcesAfter = $after.allowAceCount;
      allowAcesAfterPerEntry = $RetainCtx.Sids.Count;
      protectedEntriesAfter = $after.protectedDaclEntries
    };
    summaryBefore = $scan.Summary; summaryAfter = $after; entries = $entries.ToArray();
    ancestorRisks = $anc.Groups; residualAncestorRiskPaths = @($anc.ResidualPaths); ancestorRiskErrors = @($anc.Errors)
  }
  $planPath = Join-Path $work 'plan.json'
  [void](Write-JsonFile $planPath $plan)
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add('ACL PLAN (no DACL changed)')
  $lines.Add('planFile=' + $planPath)
  $lines.Add('scope=' + $Scope.ScopePath)
  $lines.Add('retainSids=' + ($RetainCtx.Sids -join ','))
  $lines.Add('--- BEFORE SUMMARY ---')
  foreach ($l in (Format-BriefLines $scan.Summary)) { $lines.Add($l) }
  foreach ($l in (Format-SubjectLines $scan.Summary)) { $lines.Add($l) }
  $lines.Add('--- PREDICTED AFTER SUMMARY (canonical protected DACL; existing deny ACEs preserved) ---')
  foreach ($l in (Format-BriefLines $after)) { $lines.Add($l) }
  $lines.Add('entries=' + $entries.Count + ' needsChange=' + $needs + ' alreadyCompliant=' + $compliant)
  $lines.Add('removedNonRetainedAllowAces=' + $scan.Summary.nonRetainedAllowAceCount + ' removedNonRetainedAllowEntries=' + $scan.Summary.nonRetainedAllowEntryCount + ' denyAcesPreserved=' + $after.denyAceCount)
  $lines.Add('--- TARGETS ---')
  foreach ($t in $scan.Targets) {
    $lines.Add(('target id={0} path={1} recursive={2} entries={3} protected={4} explicitAces={5} denyAces={6} nonRetainedAllowAces={7}' -f $t.id, $t.path, $t.recursive, $t.entries, $t.protectedEntries, $t.explicitAceCount, $t.denyAceCount, $t.nonRetainedAllowAceCount))
  }
  $lines.Add('ancestorRiskGroups=' + @($anc.Groups).Count + ' residualNonTargetedAncestors=' + @($anc.ResidualPaths).Count)
  foreach ($p in $anc.ResidualPaths) { $lines.Add('residualAncestorRiskPath=' + $p + ' (report only; not in scope)') }
  $lines.Add('RESULT: PLAN_READY; Apply requires explicit user confirmation and a new/empty -SnapshotDir')
  return (New-Outcome -ExitCode 0 -Report $plan -Lines $lines.ToArray())
}

# ---------------- snapshot compliance / Verify ----------------

function Read-SnapshotBundle {
  param([string]$SnapshotDir)
  if ([string]::IsNullOrWhiteSpace($SnapshotDir)) { throw '-SnapshotDir is required' }
  $dir = Get-NormalizedPath $SnapshotDir
  $manifestPath = Join-Path $dir 'manifest.json'
  $snapPath = Join-Path $dir 'snapshot.json'
  if (-not [System.IO.File]::Exists($manifestPath)) { throw ('Snapshot manifest not found: ' + $manifestPath) }
  if (-not [System.IO.File]::Exists($snapPath)) { throw ('Snapshot file not found: ' + $snapPath) }
  $manifest = Read-JsonFile $manifestPath
  if ([string](Get-OptionalProp $manifest 'format' '') -ne 'stellar-acl-snapshot-manifest/1') { throw 'Unsupported or missing snapshot manifest format' }
  $bytes = [System.IO.File]::ReadAllBytes($snapPath)
  $sha = Get-Sha256Hex $bytes
  if (-not [string]::Equals($sha, [string]$manifest.snapshotSha256, [StringComparison]::OrdinalIgnoreCase)) { throw 'Snapshot integrity check failed (snapshot.json SHA-256 differs from manifest)' }
  $snap = Read-JsonFile $snapPath
  if ([string](Get-OptionalProp $snap 'format' '') -ne 'stellar-acl-snapshot/1') { throw 'Unsupported or missing snapshot format' }
  if (@($snap.entries).Count -ne [int]$manifest.entryCount) { throw 'Snapshot entry count differs from manifest' }
  return [pscustomobject]@{ Dir = $dir; Manifest = $manifest; ManifestPath = $manifestPath; SnapshotPath = $snapPath; Snapshot = $snap; Sha256 = $sha; Bytes = $bytes.Length }
}

function Test-DaclPolicyCompliance {
  param([string]$DaclSddl, [string[]]$RetainSids)
  $issues = New-Object System.Collections.Generic.List[string]
  if ([string]::IsNullOrEmpty($DaclSddl)) { $issues.Add('nullOrAbsentDacl'); return $issues.ToArray() }
  $retainSet = @{}
  foreach ($s in $RetainSids) { $retainSet[$s] = $true }
  $sd = $null
  try { $sd = New-Object System.Security.AccessControl.RawSecurityDescriptor($DaclSddl) } catch { $issues.Add('daclParseFailed'); return $issues.ToArray() }
  if ($null -eq $sd.DiscretionaryAcl) { $issues.Add('nullDacl'); return $issues.ToArray() }
  $fullSeen = @{}
  foreach ($ace in $sd.DiscretionaryAcl) {
    if ([string]$ace.AceType -notmatch 'Allowed') { continue }
    $sid = [string]$ace.SecurityIdentifier.Value
    if (-not $retainSet.ContainsKey($sid)) {
      $msg = 'nonRetainedAllow:' + $sid
      if (-not $issues.Contains($msg)) { $issues.Add($msg) }
      continue
    }
    $mask = [int]$ace.AccessMask
    if (($mask -band 0x1F01FF) -eq 0x1F01FF) { $fullSeen[$sid] = $true }
  }
  foreach ($s in $RetainSids) {
    if (-not $fullSeen.ContainsKey($s)) { $issues.Add('missingRetainFullControl:' + $s) }
  }
  return $issues.ToArray()
}

function Test-SnapshotCompliance {
  param($SnapshotObj, [string[]]$RetainSids)
  $failures = New-Object System.Collections.Generic.List[object]
  $snapEntries = @($SnapshotObj.entries)
  $snapByKey = @{}
  foreach ($e in $snapEntries) { $snapByKey[([string]$e.path).ToLowerInvariant()] = $e }
  $scan = Invoke-Scan @($SnapshotObj.targets) $RetainSids
  foreach ($b in $scan.Blockers) {
    $failures.Add([pscustomobject]@{ path = '(scan)'; reason = 'scanBlocked'; detail = [string]$b })
  }
  $currentByKey = @{}
  foreach ($r in $scan.Records) { $currentByKey[([string]$r.path).ToLowerInvariant()] = $r }
  $checked = 0; $matched = 0; $missingFiles = 0; $rewrittenInheritedCompliant = 0
  foreach ($se in $snapEntries) {
    $key = ([string]$se.path).ToLowerInvariant()
    if (-not $currentByKey.ContainsKey($key)) {
      if ([bool]$se.isDirectory) {
        $failures.Add([pscustomobject]@{ path = [string]$se.path; reason = 'missingDirectory'; isDirectory = $true })
      } else { $missingFiles++ }
      continue
    }
    $cur = $currentByKey[$key]
    $checked++
    $issues = New-Object System.Collections.Generic.List[string]
    if ($cur.itemType -ne $se.itemType) { $issues.Add('typeChanged') }
    if ($cur.ownerSid -ne $se.ownerSid) { $issues.Add('ownerChanged') }
    if (-not [bool]$cur.daclPresent) { $issues.Add('nullDacl') }
    $policyIssues = @(Test-DaclPolicyCompliance ([string]$cur.daclSddl) $RetainSids)
    $effectiveCompliant = ($policyIssues.Count -eq 0 -and [bool]$cur.ownerSid -and $cur.ownerSid -eq $se.ownerSid)
    $rewritten = ($cur.daclSddl -cne $se.desiredSddl -or -not [bool]$cur.protected)
    if ($rewritten -and -not $effectiveCompliant) {
      if ($cur.daclSddl -cne $se.desiredSddl) { $issues.Add('daclMismatch') }
      if (-not [bool]$cur.protected) { $issues.Add('inheritanceEnabled') }
      foreach ($pi in $policyIssues) { $issues.Add($pi) }
    }
    if ($issues.Count -gt 0) {
      $failures.Add([pscustomobject]@{ path = [string]$se.path; reason = ($issues -join ','); isDirectory = [bool]$se.isDirectory; expectedDaclSddl = [string]$se.desiredSddl; actualDaclSddl = [string]$cur.daclSddl })
    } else { $matched++; if ($rewritten) { $rewrittenInheritedCompliant++ } }
  }
  $newChecked = 0
  foreach ($r in $scan.Records) {
    $key = ([string]$r.path).ToLowerInvariant()
    if ($snapByKey.ContainsKey($key)) { continue }
    $newChecked++
    $issues = @(Test-DaclPolicyCompliance ([string]$r.daclSddl) $RetainSids)
    if ($issues.Count -gt 0) {
      $failures.Add([pscustomobject]@{ path = [string]$r.path; reason = ($issues -join ','); newEntry = $true; actualDaclSddl = [string]$r.daclSddl; desiredDaclSddl = [string]$r.daclSddl })
    }
  }
  return [pscustomobject]@{
    ok = ($failures.Count -eq 0); checked = $checked; matched = $matched; missingBaselineFiles = $missingFiles;
    newEntriesChecked = $newChecked; rewrittenInheritedCompliant = $rewrittenInheritedCompliant; failures = $failures.ToArray(); currentSummary = $scan.Summary; scanBlockers = @($scan.Blockers)
  }
}

function Invoke-VerifyAction {
  param([string]$SnapshotDir)
  $bundle = Read-SnapshotBundle $SnapshotDir
  $snap = $bundle.Snapshot
  $retain = @($snap.policy.retainSids)
  if ($retain.Count -eq 0) { throw 'Snapshot has no retain SIDs' }
  $check = Test-SnapshotCompliance $snap $retain
  $ok = [bool]$check.ok
  $report = [ordered]@{
    format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'verify'; action = 'Verify';
    generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); ok = $ok;
    result = $(if ($ok) { 'VERIFY_OK' } else { 'VERIFY_FAILED' });
    snapshotDir = $bundle.Dir; snapshotSha256 = $bundle.Sha256; snapshotBytes = $bundle.Bytes;
    checkedBaseline = $check.checked; matchedBaseline = $check.matched; missingBaselineFiles = $check.missingBaselineFiles;
    newEntriesChecked = $check.newEntriesChecked; rewrittenInheritedCompliant = $check.rewrittenInheritedCompliant; failures = @($check.failures);
    currentSummary = $check.currentSummary; scanBlockers = @($check.scanBlockers)
  }
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add('ACL VERIFY (read-only)')
  $lines.Add('snapshotDir=' + $bundle.Dir + ' snapshotSha256=' + $bundle.Sha256)
  $lines.Add('checkedBaseline=' + $check.checked + ' matchedBaseline=' + $check.matched + ' missingBaselineFiles=' + $check.missingBaselineFiles + ' newEntriesChecked=' + $check.newEntriesChecked + ' failures=' + @($check.failures).Count)
  $lines.Add('--- CURRENT SUMMARY ---')
  foreach ($l in (Format-BriefLines $check.currentSummary)) { $lines.Add($l) }
  foreach ($l in (Format-SubjectLines $check.currentSummary)) { $lines.Add($l) }
  $shown = 0
  foreach ($f in @($check.failures)) {
    if ($shown -ge 20) { $lines.Add('... more failures in JSON report'); break }
    $lines.Add(('FAIL path={0} reason={1}' -f $f.path, $f.reason)); $shown++
  }
  $lines.Add('RESULT: ' + $report.result)
  return (New-Outcome -ExitCode $(if ($ok) { 0 } else { 2 }) -Report $report -Lines $lines.ToArray())
}

# ---------------- Apply ----------------

function Invoke-ApplyAction {
  param([string]$WorkDir, [string]$SnapshotDir, $RetainCtx, [int]$FaultAfter = -1)
  if ([string]::IsNullOrWhiteSpace($WorkDir)) { throw '-WorkDir is required for Apply (directory containing plan.json)' }
  if ([string]::IsNullOrWhiteSpace($SnapshotDir)) { throw '-SnapshotDir is required for Apply (new or empty output directory)' }
  $work = Get-NormalizedPath $WorkDir
  $planPath = Join-Path $work 'plan.json'
  if (-not [System.IO.File]::Exists($planPath)) { throw ('Plan file not found: ' + $planPath) }
  $plan = Read-JsonFile $planPath
  if ([string](Get-OptionalProp $plan 'format' '') -ne 1 -or [string](Get-OptionalProp $plan 'kind' '') -ne 'plan') { throw 'Invalid plan.json format/kind' }
  $targets = @($plan.targets)
  Assert-TargetsSafe $targets
  Assert-NoOverlap $targets
  $planRetain = @($plan.policy.retainSids)
  $a = @($planRetain | Sort-Object); $b = @($RetainCtx.Sids | Sort-Object)
  if ([string]::Join('|', [string[]]$a) -ne [string]::Join('|', [string[]]$b)) { throw 'Retain SID set changed since Plan (tasks/identity changed). Rerun Plan; Apply aborted before changes.' }
  $snapPath = Assert-OutsideTargetTree 'SnapshotDir' $SnapshotDir $targets
  $fresh = Invoke-Scan $targets $planRetain
  if ($fresh.BlockedTargets -gt 0) {
    $report = [ordered]@{ format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'apply-result'; action = 'Apply'; generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); ok = $false; result = 'APPLY_BLOCKED'; blockers = @($fresh.Blockers); summaryBefore = $fresh.Summary }
    $lines = @('APPLY BLOCKED - no snapshot created, nothing changed')
    foreach ($x in $fresh.Blockers) { $lines += ('BLOCKER: ' + $x) }
    $lines += 'RESULT: APPLY_BLOCKED'
    return (New-Outcome -ExitCode 2 -Report $report -Lines $lines)
  }
  $planMap = @{}; foreach ($e in @($plan.entries)) { $planMap[([string]$e.path).ToLowerInvariant()] = $e }
  $freshMap = @{}
  foreach ($r in $fresh.Records) { $freshMap[([string]$r.path).ToLowerInvariant()] = $r }
  $desiredMap = @{}
  foreach ($r in $fresh.Records) {
    $key = ([string]$r.path).ToLowerInvariant()
    $desiredMap[$key] = (Get-DesiredDaclChange $r $planRetain).desiredSddl
  }
  $drift = New-Object System.Collections.Generic.List[string]
  $vanished = 0; $newEntries = 0
  foreach ($e in @($plan.entries)) {
    $key = ([string]$e.path).ToLowerInvariant()
    if (-not $freshMap.ContainsKey($key)) { $vanished++; continue }
    $f = $freshMap[$key]
    if ($f.ownerSid -ne $e.ownerSid -or $f.itemType -ne $e.itemType -or $f.daclSddl -cne $e.beforeSddl -or $desiredMap[$key] -cne $e.desiredSddl) { $drift.Add([string]$e.path) }
  }
  foreach ($r in $fresh.Records) {
    $key = ([string]$r.path).ToLowerInvariant()
    if (-not $planMap.ContainsKey($key)) { $newEntries++ }
  }
  if ($drift.Count -gt 0) {
    $sample = @($drift | Select-Object -First 20)
    $report = [ordered]@{ format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'apply-result'; action = 'Apply'; generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); ok = $false; result = 'APPLY_DRIFT'; driftCount = $drift.Count; driftSamples = $sample; summaryBefore = $fresh.Summary }
    $lines = @('APPLY DRIFT - plan no longer matches current ACLs; nothing changed; rerun Plan', ('driftCount=' + $drift.Count))
    foreach ($x in $sample) { $lines += ('DRIFT: ' + $x) }
    $lines += 'RESULT: APPLY_DRIFT'
    return (New-Outcome -ExitCode 2 -Report $report -Lines $lines)
  }
  $pending = New-Object System.Collections.Generic.List[object]
  $already = 0
  foreach ($r in $fresh.Records) {
    $key = ([string]$r.path).ToLowerInvariant()
    if ($r.daclSddl -cne $desiredMap[$key]) { $pending.Add($r) } else { $already++ }
  }
  if ([System.IO.Directory]::Exists($snapPath) -or [System.IO.File]::Exists($snapPath)) {
    $attr = [System.IO.File]::GetAttributes($snapPath)
    if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { throw ('SnapshotDir must not be a reparse point: ' + $snapPath) }
    if (($attr -band [System.IO.FileAttributes]::Directory) -eq 0) { throw ('SnapshotDir exists as a non-directory: ' + $snapPath) }
    if (@([System.IO.Directory]::EnumerateFileSystemEntries($snapPath)).Count -gt 0) { throw ('SnapshotDir must be new or empty: ' + $snapPath) }
  } else { [void][System.IO.Directory]::CreateDirectory($snapPath) }
  $fake = [pscustomobject]@{ daclSddl = 'D:PAI'; isDirectory = $true; path = $snapPath }
  $strictDir = (Get-DesiredDaclChange $fake $planRetain).desiredSddl
  [AclNative]::SetDacl($snapPath, $strictDir)
  $snapDirChk = [AclNative]::Get($snapPath)
  if ($snapDirChk.DaclSddl -cne $strictDir -or -not $snapDirChk.Protected) { throw 'Failed to secure SnapshotDir with strict retained-SID DACL' }
  $runId = [DateTime]::UtcNow.ToString('yyyyMMddTHHmmssfffZ') + '-' + ([guid]::NewGuid().ToString('N').Substring(0, 8))
  $snapEntries = New-Object System.Collections.Generic.List[object]
  $snapByKey = @{}
  foreach ($r in $fresh.Records) {
    $key = ([string]$r.path).ToLowerInvariant()
    $desired = $desiredMap[$key]
    $se = [pscustomobject]@{
      targetId = [string]$r.targetId; path = [string]$r.path; relativePath = [string]$r.relativePath;
      itemType = [string]$r.itemType; isDirectory = [bool]$r.isDirectory; ownerSid = $r.ownerSid; groupSid = $r.groupSid;
      protected = [bool]$r.protected; daclPresent = [bool]$r.daclPresent; daclSddl = [string]$r.daclSddl; desiredSddl = [string]$desired;
      needsChange = ($r.daclSddl -cne $desired)
    }
    $snapEntries.Add($se); $snapByKey[$key] = $se
  }
  $createdAt = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ')
  $snapObj = [ordered]@{
    format = 'stellar-acl-snapshot/1'; tool = 'acl-tool'; version = $script:ToolVersion; runId = $runId; createdAtUtc = $createdAt;
    policy = $plan.policy; targets = $targets; entries = $snapEntries.ToArray()
  }
  $snapJson = ConvertTo-Json -InputObject $snapObj -Depth 14
  $snapBytes = $script:Utf8NoBom.GetBytes($snapJson)
  $snapFile = Join-Path $snapPath 'snapshot.json'
  [System.IO.File]::WriteAllBytes($snapFile, $snapBytes)
  $snapSha = Get-Sha256Hex $snapBytes
  $manifest = [ordered]@{
    format = 'stellar-acl-snapshot-manifest/1'; tool = 'acl-tool'; version = $script:ToolVersion; runId = $runId; createdAtUtc = $createdAt;
    snapshotFile = 'snapshot.json'; snapshotSha256 = $snapSha; snapshotBytes = $snapBytes.Length; entryCount = $snapEntries.Count;
    policyName = [string](Get-OptionalProp $plan.policy 'name' ''); targets = @($targets); pendingChangesAtApply = $pending.Count; alreadyCompliantAtApply = $already; newEntriesAtApply = $newEntries
  }
  $manifestPath = Join-Path $snapPath 'manifest.json'
  [void](Write-JsonFile $manifestPath $manifest)
  $journal = New-Object System.Collections.Generic.List[string]
  $journal.Add(('SNAPSHOT_CREATED runId={0} entries={1} pending={2}' -f $runId, $snapEntries.Count, $pending.Count))
  $attempted = New-Object System.Collections.Generic.List[object]
  $changed = New-Object System.Collections.Generic.List[object]
  $errorMessage = $null; $faulted = $false; $verification = $null
  try {
    foreach ($rec in $pending) {
      if ([string]$env:STELLAR_ACL_TEST_HOOKS -eq '1' -and $FaultAfter -ge 0 -and $changed.Count -ge $FaultAfter) {
        $faulted = $true
        throw ('Injected test fault after ' + $changed.Count + ' successful change(s)')
      }
      $key = ([string]$rec.path).ToLowerInvariant()
      $se = $snapByKey[$key]
      $attempted.Add($se)
      try { [AclNative]::SetDacl([string]$rec.path, [string]$se.desiredSddl) } catch { throw ('SetDacl failed for ' + $rec.path + ': ' + $_.Exception.Message) }
      $now = [AclNative]::Get([string]$rec.path)
      if ($now.DaclSddl -cne [string]$se.desiredSddl -or -not $now.DaclPresent -or -not $now.Protected) { throw ('Post-set readback mismatch for ' + $rec.path) }
      if ($now.OwnerSid -ne $se.ownerSid) { throw ('Owner unexpectedly changed after SetDacl for ' + $rec.path) }
      $changed.Add($se)
      $journal.Add('APPLIED ' + [string]$rec.path)
    }
    $verification = Test-SnapshotCompliance $snapObj $planRetain
    if (-not $verification.ok) {
      $journal.Add('VERIFY_FAILED failures=' + @($verification.failures).Count)
      $firstReasons = @($verification.failures | Select-Object -First 5 | ForEach-Object { $_.path + ':' + $_.reason }) -join ' ; '
      throw ('Post-apply verification failed: ' + $firstReasons)
    }
    $journal.Add('VERIFY_OK checked=' + $verification.checked + ' newEntriesChecked=' + $verification.newEntriesChecked)
  } catch { $errorMessage = $_.Exception.Message }
  if ($null -ne $errorMessage) {
    $journal.Add('FAILURE ' + $errorMessage)
    $rolled = 0
    $rollbackFailures = New-Object System.Collections.Generic.List[object]
    $rollbackOrder = @($attempted.ToArray() | Sort-Object -Property @{Expression = { ([string]$_.path).Length }}, @{Expression = { [string]$_.path }})
    for ($i = 0; $i -lt $rollbackOrder.Count; $i++) {
      $se = $rollbackOrder[$i]
      try {
        [AclNative]::SetDacl([string]$se.path, [string]$se.daclSddl)
        $now = [AclNative]::Get([string]$se.path)
        if ($now.DaclSddl -cne [string]$se.daclSddl -or -not $now.DaclPresent -or ([bool]$now.Protected -ne [bool]$se.protected)) { throw 'rollback readback mismatch' }
        $rolled++
        $journal.Add('ROLLED_BACK ' + [string]$se.path)
      } catch {
        $rollbackFailures.Add([pscustomobject]@{ path = [string]$se.path; error = $_.Exception.Message })
        $journal.Add('ROLLBACK_FAILED ' + [string]$se.path + ' ' + $_.Exception.Message)
      }
    }
    $rollbackSummary = $null
    try { $rollbackSummary = (Invoke-Scan $targets $planRetain).Summary } catch { }
    $rollbackOk = ($rollbackFailures.Count -eq 0 -and $rolled -eq $attempted.Count)
    $result = $(if ($rollbackOk) { 'ROLLED_BACK' } else { 'ROLLBACK_FAILED' })
    $exitCode = 4
    if ($rollbackOk) { if ($faulted) { $exitCode = 5 } else { $exitCode = 1 } }
    $journal.Add('RESULT ' + $result)
    $report = [ordered]@{
      format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'apply-result'; action = 'Apply'; generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ');
      ok = $false; result = $result; runId = $runId; error = $errorMessage; injectedFault = $faulted;
      attemptedChanges = $attempted.Count; changedBeforeFailure = $changed.Count; pendingChanges = $pending.Count;
      rolledBack = $rolled; rollbackFailures = $rollbackFailures.ToArray(); rollbackVerified = $rollbackOk;
      beforeSummary = $fresh.Summary; afterSummary = $rollbackSummary;
      snapshotDir = $snapPath; snapshotSha256 = $snapSha; snapshotBytes = $snapBytes.Length; manifestPath = $manifestPath; journal = $journal.ToArray()
    }
    [void](Write-JsonFile (Join-Path $snapPath 'apply-result.json') $report)
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add('ACL APPLY FAILED: ' + $errorMessage)
    $lines.Add('rollback=' + $result + ' attempted=' + $attempted.Count + ' changedBeforeFailure=' + $changed.Count + ' rolledBack=' + $rolled + ' rollbackFailures=' + $rollbackFailures.Count)
    $lines.Add('snapshotDir=' + $snapPath + ' manifest=' + $manifestPath)
    $lines.Add('--- BEFORE SUMMARY ---')
    foreach ($l in (Format-BriefLines $fresh.Summary)) { $lines.Add($l) }
    if ($null -ne $rollbackSummary) {
      $lines.Add('--- AFTER (POST-ROLLBACK) SUMMARY ---')
      foreach ($l in (Format-BriefLines $rollbackSummary)) { $lines.Add($l) }
    }
    foreach ($rf in $rollbackFailures) { $lines.Add('ROLLBACK_FAILED path=' + $rf.path + ' error=' + $rf.error) }
    $lines.Add('RESULT: ' + $result)
    return (New-Outcome -ExitCode $exitCode -Report $report -Lines $lines.ToArray())
  }
  $journal.Add('RESULT APPLIED changed=' + $changed.Count)
  $report = [ordered]@{
    format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'apply-result'; action = 'Apply'; generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ');
    ok = $true; result = 'APPLIED'; runId = $runId; changed = $changed.Count; alreadyCompliant = $already; pendingChangesBefore = $pending.Count; newEntries = $newEntries; vanishedPlanEntriesSkipped = $vanished;
    beforeSummary = $fresh.Summary; afterSummary = $verification.currentSummary;
    verification = [ordered]@{ ok = $verification.ok; checkedBaseline = $verification.checked; matchedBaseline = $verification.matched; missingBaselineFiles = $verification.missingBaselineFiles; newEntriesChecked = $verification.newEntriesChecked; failures = @($verification.failures) };
    snapshotDir = $snapPath; snapshotSha256 = $snapSha; snapshotBytes = $snapBytes.Length; manifestPath = $manifestPath; snapshotPath = $snapFile; journal = $journal.ToArray()
  }
  [void](Write-JsonFile (Join-Path $snapPath 'apply-result.json') $report)
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add('ACL APPLY SUCCEEDED (DACLs only; owners unchanged)')
  $lines.Add('changed=' + $changed.Count + ' alreadyCompliant=' + $already + ' pendingBefore=' + $pending.Count + ' newEntries=' + $newEntries)
  $lines.Add('snapshotDir=' + $snapPath + ' snapshotSha256=' + $snapSha + ' entries=' + $snapEntries.Count)
  $lines.Add('--- BEFORE SUMMARY ---')
  foreach ($l in (Format-BriefLines $fresh.Summary)) { $lines.Add($l) }
  foreach ($l in (Format-SubjectLines $fresh.Summary)) { $lines.Add($l) }
  $lines.Add('--- AFTER SUMMARY ---')
  foreach ($l in (Format-BriefLines $verification.currentSummary)) { $lines.Add($l) }
  foreach ($l in (Format-SubjectLines $verification.currentSummary)) { $lines.Add($l) }
  $lines.Add('RESULT: APPLIED')
  return (New-Outcome -ExitCode 0 -Report $report -Lines $lines.ToArray())
}

# ---------------- Restore ----------------

function Invoke-RestoreAction {
  param([string]$SnapshotDir)
  $bundle = Read-SnapshotBundle $SnapshotDir
  $snap = $bundle.Snapshot
  $targets = @($snap.targets)
  Assert-TargetsSafe $targets
  Assert-NoOverlap $targets
  $retain = @($snap.policy.retainSids)
  $targetById = @{}
  foreach ($t in $targets) { $targetById[[string]$t.id] = $t }
  foreach ($e in @($snap.entries)) {
    if (-not $targetById.ContainsKey([string]$e.targetId)) { throw ('Snapshot entry targetId is not in snapshot targets: ' + $e.targetId) }
    $t = $targetById[[string]$e.targetId]
    if (-not (Test-PathEqOrUnder ([string]$e.path) ([string]$t.path))) { throw ('Snapshot entry path escapes its target: ' + $e.path) }
  }
  $beforeScan = Invoke-Scan $targets $retain
  if ($beforeScan.BlockedTargets -gt 0) {
    $report = [ordered]@{ format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'restore-result'; action = 'Restore'; generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); ok = $false; result = 'RESTORE_BLOCKED'; blockers = @($beforeScan.Blockers); beforeSummary = $beforeScan.Summary }
    $lines = @('RESTORE BLOCKED - nothing changed')
    foreach ($x in $beforeScan.Blockers) { $lines += ('BLOCKER: ' + $x) }
    $lines += 'RESULT: RESTORE_BLOCKED'
    return (New-Outcome -ExitCode 2 -Report $report -Lines $lines)
  }
  $failures = New-Object System.Collections.Generic.List[object]
  $restored = 0; $already = 0; $checked = 0; $missingFiles = 0; $missingDirs = 0; $beforeOwnerMismatch = 0
  $restoreEntries = @($snap.entries | Sort-Object -Property @{Expression = { ([string]$_.path).Length }}, @{Expression = { [string]$_.path }})
  foreach ($e in $restoreEntries) {
    $path = [string]$e.path
    $isDirNow = [System.IO.Directory]::Exists($path)
    $isFileNow = [System.IO.File]::Exists($path)
    if (-not $isDirNow -and -not $isFileNow) {
      if ([bool]$e.isDirectory) { $missingDirs++; $failures.Add([pscustomobject]@{ path = $path; reason = 'missingDirectory' }) } else { $missingFiles++ }
      continue
    }
    try { $attr = [System.IO.File]::GetAttributes($path) } catch { $failures.Add([pscustomobject]@{ path = $path; reason = 'attributeReadFailed'; detail = $_.Exception.Message }); continue }
    if (($attr -band [System.IO.FileAttributes]::ReparsePoint) -ne 0) { $failures.Add([pscustomobject]@{ path = $path; reason = 'reparsePointRefused' }); continue }
    $dirNow = (($attr -band [System.IO.FileAttributes]::Directory) -ne 0)
    if ($dirNow -ne [bool]$e.isDirectory) { $failures.Add([pscustomobject]@{ path = $path; reason = 'typeChanged' }); continue }
    $cur = [AclNative]::Get($path)
    if ($cur.OwnerSid -ne $e.ownerSid) {
      $beforeOwnerMismatch++
      $failures.Add([pscustomobject]@{ path = $path; reason = 'ownerChangedNotRestored'; expectedOwnerSid = [string]$e.ownerSid; actualOwnerSid = [string]$cur.OwnerSid })
    }
    $orig = [string]$e.daclSddl
    if ($cur.DaclSddl -ceq $orig -and [bool]$cur.DaclPresent -and ([bool]$cur.Protected -eq [bool]$e.protected)) { $already++; $checked++; continue }
    $checked++
    try {
      [AclNative]::SetDacl($path, $orig)
      $now = [AclNative]::Get($path)
      if ($now.DaclSddl -cne $orig -or -not [bool]$now.DaclPresent -or ([bool]$now.Protected -ne [bool]$e.protected)) {
        $failures.Add([pscustomobject]@{ path = $path; reason = 'restoreReadbackMismatch'; expectedDaclSddl = $orig; actualDaclSddl = [string]$now.DaclSddl })
      } else { $restored++ }
    } catch { $failures.Add([pscustomobject]@{ path = $path; reason = 'setDaclFailed'; detail = $_.Exception.Message }) }
  }
  $afterScan = Invoke-Scan $targets $retain
  $ok = ($failures.Count -eq 0)
  $report = [ordered]@{
    format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'restore-result'; action = 'Restore'; generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ');
    ok = $ok; result = $(if ($ok) { 'RESTORED' } else { 'RESTORE_FAILED' });
    snapshotDir = $bundle.Dir; snapshotSha256 = $bundle.Sha256; snapshotBytes = $bundle.Bytes; runId = [string](Get-OptionalProp $snap 'runId' '');
    checkedExisting = $checked; restored = $restored; alreadyOriginal = $already; missingFilesSkipped = $missingFiles; missingDirectories = $missingDirs;
    failures = $failures.ToArray(); beforeSummary = $beforeScan.Summary; afterSummary = $afterScan.Summary
  }
  $lines = New-Object System.Collections.Generic.List[string]
  $lines.Add('ACL RESTORE (original DACL SDDL from snapshot)')
  $lines.Add('snapshotDir=' + $bundle.Dir + ' snapshotSha256=' + $bundle.Sha256)
  $lines.Add('checkedExisting=' + $checked + ' restored=' + $restored + ' alreadyOriginal=' + $already + ' missingFilesSkipped=' + $missingFiles + ' missingDirectories=' + $missingDirs + ' failures=' + $failures.ToArray().Count)
  $lines.Add('--- BEFORE (CURRENT) SUMMARY ---')
  foreach ($l in (Format-BriefLines $beforeScan.Summary)) { $lines.Add($l) }
  $lines.Add('--- AFTER (RESTORED) SUMMARY ---')
  foreach ($l in (Format-BriefLines $afterScan.Summary)) { $lines.Add($l) }
  $shown = 0
  foreach ($f in $failures.ToArray()) {
    if ($shown -ge 20) { $lines.Add('... more failures in JSON report'); break }
    $lines.Add(('FAIL path={0} reason={1}' -f $f.path, $f.reason)); $shown++
  }
  $lines.Add('RESULT: ' + $report.result)
  return (New-Outcome -ExitCode $(if ($ok) { 0 } else { 4 }) -Report $report -Lines $lines.ToArray())
}

# ---------------- main ----------------

$outcome = $null
try {
  $retainCtx = Get-RetainContext -ExtraRetainSid $ExtraRetainSid
  switch ($Action) {
    'Audit' { $scope = Load-Scope -ScopePath $ScopePath -TargetIdFilter $TargetId; $outcome = Invoke-AuditAction -Scope $scope -RetainCtx $retainCtx }
    'Plan' { $scope = Load-Scope -ScopePath $ScopePath -TargetIdFilter $TargetId; $outcome = Invoke-PlanAction -Scope $scope -RetainCtx $retainCtx -WorkDir $WorkDir }
    'Apply' { $outcome = Invoke-ApplyAction -WorkDir $WorkDir -SnapshotDir $SnapshotDir -RetainCtx $retainCtx -FaultAfter $FaultAfter }
    'Verify' { $outcome = Invoke-VerifyAction -SnapshotDir $SnapshotDir }
    'Restore' { $outcome = Invoke-RestoreAction -SnapshotDir $SnapshotDir }
  }
} catch {
  $errObj = [ordered]@{
    format = 1; tool = 'acl-tool'; version = $script:ToolVersion; kind = 'error'; action = $Action;
    generatedAtUtc = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ss.fffZ'); ok = $false; result = 'ERROR'; error = $_.Exception.Message
  }
  if (-not [string]::IsNullOrWhiteSpace($ReportPath)) {
    try { [void](Write-JsonFile (Get-NormalizedPath $ReportPath) $errObj) } catch { Write-Output ('failed to write report: ' + $_.Exception.Message) }
  }
  if ([string]$env:STELLAR_ACL_DEBUG -eq '1') { Write-Output ('DEBUG_STACK: ' + $_.ScriptStackTrace) }
  if ($Json) { $errObj | ConvertTo-Json -Depth 8 | Write-Output } else { Write-Output ('ERROR: ' + $errObj.error); Write-Output 'RESULT: ERROR' }
  exit 1
}
if (-not [string]::IsNullOrWhiteSpace($ReportPath)) { [void](Write-JsonFile (Get-NormalizedPath $ReportPath) $outcome.Report) }
if ($Json) { $outcome.Report | ConvertTo-Json -Depth 16 | Write-Output } else { foreach ($l in $outcome.Lines) { Write-Output $l } }
exit $outcome.ExitCode
