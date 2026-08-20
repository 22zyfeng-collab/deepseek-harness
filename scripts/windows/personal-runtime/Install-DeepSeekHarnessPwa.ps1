#Requires -Version 7.0
[CmdletBinding()]
param(
  [string]$Url = 'http://127.0.0.1:3080/',
  [Alias('ProfileDirectory')][string]$VerificationProfileDirectory = 'Default',
  [int]$TimeoutSeconds = 300
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

function Get-DeepSeekHarnessPwaInstallations {
  $result = [Collections.Generic.List[object]]::new()
  foreach ($key in Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall') {
    $entry = Get-ItemProperty -LiteralPath $key.PSPath -ErrorAction SilentlyContinue
    if ([string]$entry.DisplayName -ne 'DeepSeek Harness') { continue }
    $appMatch = [regex]::Match([string]$entry.UninstallString, '--uninstall-app-id=([a-p]{32})')
    $profileMatch = [regex]::Match(
      [string]$entry.UninstallString,
      '(?:--profile-directory=(?:"([^"]+)"|([^\s]+))|"--profile-directory=([^"]+)")'
    )
    if (-not $appMatch.Success -or -not $profileMatch.Success) { continue }
    $profileDirectory = @(
      $profileMatch.Groups[1].Value,
      $profileMatch.Groups[2].Value,
      $profileMatch.Groups[3].Value
    ) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -First 1
    $appId = $appMatch.Groups[1].Value
    $appRoot = Join-Path $env:LOCALAPPDATA "Google/Chrome/User Data/$profileDirectory/Web Applications/_crx_$appId"
    if (-not (Test-Path -LiteralPath $appRoot -PathType Container)) { continue }
    $result.Add([pscustomobject]@{
      profileDirectory = $profileDirectory
      appId = $appId
      appRoot = [IO.Path]::GetFullPath($appRoot)
      uninstallRegistryPath = $key.Name
    })
  }
  return $result
}

$uri = [Uri]$Url
if ($uri.Scheme -ne 'http' -or $uri.Host -ne '127.0.0.1' -or -not $uri.IsLoopback) {
  throw "PWA URL must use the local 127.0.0.1 HTTP origin, got $Url"
}
$page = Invoke-WebRequest -Uri $uri.AbsoluteUri -TimeoutSec 10
if ($page.StatusCode -ne 200 -or [string]$page.Content -notmatch 'manifest\.webmanifest') {
  throw "DeepSeek Harness at $Url does not expose its PWA manifest."
}
$manifest = Invoke-RestMethod -Uri ([Uri]::new($uri, '/manifest.webmanifest')) -TimeoutSec 10
if ([string]$manifest.name -ne 'DeepSeek Harness' -or
    [string]$manifest.id -ne '/' -or
    [string]$manifest.start_url -ne '/') {
  throw "Unexpected PWA manifest name at $Url"
}

$chrome = 'C:\Program Files\Google\Chrome\Application\chrome.exe'
if (-not (Test-Path -LiteralPath $chrome -PathType Leaf)) { throw "Chrome is missing: $chrome" }
$policyPath = 'HKCU:\Software\Policies\Google\Chrome\WebAppInstallForceList'
$beforeInstallations = @(Get-DeepSeekHarnessPwaInstallations)
$beforeAppIds = @($beforeInstallations | ForEach-Object { [string]$_.appId })
New-Item -Path $policyPath -Force | Out-Null
$policyJson = [ordered]@{
  create_desktop_shortcut = $true
  default_launch_container = 'window'
  url = $uri.AbsoluteUri
} | ConvertTo-Json -Compress

$properties = Get-ItemProperty -Path $policyPath
$valueName = $null
foreach ($property in $properties.PSObject.Properties) {
  if ($property.Name -match '^\d+$' -and [string]$property.Value -eq $policyJson) {
    $valueName = $property.Name
    break
  }
}
if ($null -eq $valueName) {
  $used = @($properties.PSObject.Properties.Name | Where-Object { $_ -match '^\d+$' } | ForEach-Object { [int]$_ })
  $candidate = 1
  while ($used -contains $candidate) { $candidate += 1 }
  $valueName = [string]$candidate
  New-ItemProperty -Path $policyPath -Name $valueName -PropertyType String -Value $policyJson -Force | Out-Null
}

$startInfo = [Diagnostics.ProcessStartInfo]::new()
$startInfo.FileName = $chrome
$startInfo.UseShellExecute = $false
$startInfo.ArgumentList.Add("--profile-directory=$VerificationProfileDirectory")
$startInfo.ArgumentList.Add($uri.AbsoluteUri)
[Diagnostics.Process]::Start($startInfo) | Out-Null
$deadline = [DateTimeOffset]::UtcNow.AddSeconds($TimeoutSeconds)
$verifiedInstallation = $null
while ([DateTimeOffset]::UtcNow -lt $deadline) {
  $installations = @(Get-DeepSeekHarnessPwaInstallations)
  $profileInstallations = @($installations | Where-Object {
    [string]$_.profileDirectory -eq $VerificationProfileDirectory
  })
  $newProfileInstallations = @($profileInstallations | Where-Object {
    $beforeAppIds -notcontains [string]$_.appId
  })
  if ($newProfileInstallations.Count -eq 1) {
    $verifiedInstallation = $newProfileInstallations[0]
  } elseif ($newProfileInstallations.Count -eq 0 -and $profileInstallations.Count -eq 1) {
    # Chrome reuses the same app id when this exact policy entry was already
    # installed. A single profile-local candidate is unambiguous; multiple
    # same-name apps fail closed below.
    $verifiedInstallation = $profileInstallations[0]
  } elseif ($newProfileInstallations.Count -gt 1) {
    throw "Chrome registered multiple new DeepSeek Harness PWAs in profile $VerificationProfileDirectory; refusing an ambiguous install."
  }
  if ($null -ne $verifiedInstallation) { break }
  Start-Sleep -Seconds 2
}
if ($null -eq $verifiedInstallation) {
  throw "Chrome did not register the DeepSeek Harness PWA in verification profile $VerificationProfileDirectory within $TimeoutSeconds seconds. The user-wide force-install policy remains at value $valueName for Chrome to retry."
}

$installations = @(Get-DeepSeekHarnessPwaInstallations)
$installed = [ordered]@{
  schemaVersion = 2
  url = $uri.AbsoluteUri
  verificationProfileDirectory = $VerificationProfileDirectory
  installations = $installations
  policyScope = 'current-windows-user-all-applicable-chrome-profiles'
  policyRegistryPath = 'HKCU\Software\Policies\Google\Chrome\WebAppInstallForceList'
  policyValueName = $valueName
  installedAt = [DateTimeOffset]::UtcNow.ToString('o')
}

$managerRoot = Join-Path $env:LOCALAPPDATA 'DeepSeekHarness'
New-Item -ItemType Directory -Path $managerRoot -Force | Out-Null
$record = Join-Path $managerRoot 'pwa.json'
$temporary = Join-Path $managerRoot ('.pwa.' + [Guid]::NewGuid().ToString('N') + '.tmp')
try {
  $installed | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $temporary -Encoding utf8NoBOM
  Move-Item -LiteralPath $temporary -Destination $record -Force
} finally {
  if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
}

Write-Output "Verified DeepSeek Harness PWA $($verifiedInstallation.appId) in Chrome profile $VerificationProfileDirectory. The policy applies to all applicable Chrome profiles for this Windows user; observed installations: $($installations.Count)."
