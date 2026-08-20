#Requires -Version 7.0
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Path
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

$fullPath = [IO.Path]::GetFullPath($Path)
New-Item -ItemType Directory -Path $fullPath -Force | Out-Null
$rootItem = Get-Item -LiteralPath $fullPath -Force
if (($rootItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
  throw "Trusted build root must not be a reparse point: $fullPath"
}

$currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
$allowedSids = @(
  $currentSid,
  [Security.Principal.SecurityIdentifier]::new('S-1-5-18'),
  [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
)
$acl = Get-Acl -LiteralPath $fullPath
$acl.SetAccessRuleProtection($true, $false)
foreach ($rule in @($acl.Access)) { $acl.RemoveAccessRuleSpecific($rule) }
$inheritance = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
foreach ($sid in $allowedSids) {
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    $sid,
    [Security.AccessControl.FileSystemRights]::FullControl,
    $inheritance,
    [Security.AccessControl.PropagationFlags]::None,
    [Security.AccessControl.AccessControlType]::Allow
  )) | Out-Null
}
$acl.SetOwner($currentSid)
Set-Acl -LiteralPath $fullPath -AclObject $acl

$reparse = @(Get-ChildItem -LiteralPath $fullPath -Force -Recurse -ErrorAction SilentlyContinue |
  Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 })
if ($reparse.Count -gt 0) {
  throw "Trusted build root contains a reparse point before build: $($reparse[0].FullName)"
}

$grantArgs = @(
  "*$($currentSid.Value):(OI)(CI)F",
  '*S-1-5-18:(OI)(CI)F',
  '*S-1-5-32-544:(OI)(CI)F'
)
& icacls.exe $fullPath /inheritance:r /grant:r @grantArgs /T /C /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Failed to apply protected ACLs below $fullPath (icacls exit $LASTEXITCODE)" }

$allowedValues = @($allowedSids | ForEach-Object { $_.Value })
foreach ($item in @(Get-ChildItem -LiteralPath $fullPath -Force -Recurse) + @($rootItem)) {
  $verified = Get-Acl -LiteralPath $item.FullName
  foreach ($rule in @($verified.Access)) {
    $sid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
    if ($sid -eq 'S-1-1-0' -or $sid -notin $allowedValues -or $rule.AccessControlType -ne 'Allow') {
      throw "Trusted build path has an unexpected ACL entry for ${sid}: $($item.FullName)"
    }
  }
}

Write-Output "Hardened trusted build root: $fullPath"
