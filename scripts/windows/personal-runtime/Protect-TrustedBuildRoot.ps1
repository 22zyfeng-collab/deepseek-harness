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

# icacls /T does not descend into Windows Hidden directories such as .git.
# Apply the same DACL to those descendants explicitly so the trust root does
# not leave a writable hidden object behind.
$hiddenItems = @(Get-ChildItem -LiteralPath $fullPath -Force -Recurse |
  Where-Object { ($_.Attributes -band [IO.FileAttributes]::Hidden) -ne 0 })
foreach ($hidden in $hiddenItems) {
  foreach ($target in @($hidden) + @(Get-ChildItem -LiteralPath $hidden.FullName -Force -Recurse)) {
    $targetRights = if (($target.Attributes -band [IO.FileAttributes]::Directory) -ne 0) { '(OI)(CI)F' } else { 'F' }
    $systemGrant = "*S-1-5-18:$targetRights"
    $administratorsGrant = "*S-1-5-32-544:$targetRights"
    & icacls.exe $target.FullName /inheritance:r /grant:r "*$($currentSid.Value):$targetRights" /grant $systemGrant /grant $administratorsGrant /C /Q | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "Failed to apply protected ACL to hidden path $($target.FullName) (icacls exit $LASTEXITCODE)" }
  }
}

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
