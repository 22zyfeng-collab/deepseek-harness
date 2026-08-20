#Requires -Version 7.0
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Path,
  [switch]$RootOnly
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

$grantArgs = @(
  "*$($currentSid.Value):(OI)(CI)F",
  '*S-1-5-18:(OI)(CI)F',
  '*S-1-5-32-544:(OI)(CI)F'
)
if ($RootOnly) {
  & icacls.exe $fullPath /inheritance:r /grant:r @grantArgs /C /Q | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Failed to apply protected root ACL: $fullPath (icacls exit $LASTEXITCODE)" }
  $rootAcl = Get-Acl -LiteralPath $fullPath
  foreach ($rule in @($rootAcl.Access)) {
    $sid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
    if ($sid -eq 'S-1-1-0' -or $sid -notin @($allowedSids | ForEach-Object { $_.Value }) -or $rule.AccessControlType -ne 'Allow') {
      throw "Trusted build root has an unexpected ACL entry for ${sid}: $fullPath"
    }
  }
  Write-Output "Hardened trusted build root: $fullPath"
  return
}

$reparse = @(Get-ChildItem -LiteralPath $fullPath -Force -Recurse -ErrorAction SilentlyContinue |
  Where-Object { ($_.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 })
if ($reparse.Count -gt 0) {
  throw "Trusted build root contains a reparse point before build: $($reparse[0].FullName)"
}

& icacls.exe $fullPath /inheritance:r /grant:r @grantArgs /T /C /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Failed to apply protected ACLs below $fullPath (icacls exit $LASTEXITCODE)" }

# With an inheritance-only grant, files that already have a protected empty
# DACL (notably a fresh Git checkout's dotfiles) remain inaccessible. Apply a
# direct FullControl grant to every existing item while the tree is still free
# of package-manager junctions. This also makes later cleanup reliable without
# recursively traversing untrusted reparse points.
$directGrantArgs = @(
  "*$($currentSid.Value):F",
  '*S-1-5-18:F',
  '*S-1-5-32-544:F'
)
& icacls.exe $fullPath /grant:r @directGrantArgs /T /C /Q | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Failed to apply direct protected ACLs below $fullPath (icacls exit $LASTEXITCODE)" }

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
