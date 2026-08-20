#Requires -Version 7.0
[CmdletBinding()]
param(
  [string]$RepoPath = 'D:\projects\deepseek-harness',
  [string]$InstallRoot = 'D:\apps\deepseek-harness',
  [string]$WorkspacePath = 'D:\projects\vps项目',
  [string]$DshHome = (Join-Path ([Environment]::GetFolderPath('UserProfile')) '.dsh'),
  [int]$WebPort = 3080,
  [switch]$SkipScheduledTask
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'PersonalRuntimeHelpers.ps1')

foreach ($path in @($RepoPath, $InstallRoot, $WorkspacePath, $DshHome)) {
  if (-not [IO.Path]::IsPathRooted($path)) { throw "All configured paths must be absolute: $path" }
}
if (-not (Test-Path -LiteralPath $RepoPath -PathType Container)) { throw "Repo path is missing: $RepoPath" }
if (-not (Test-Path -LiteralPath $WorkspacePath -PathType Container)) { throw "Workspace path is missing: $WorkspacePath" }
if ($WebPort -lt 1 -or $WebPort -gt 65535) { throw "Invalid Web port: $WebPort" }
foreach ($path in @($InstallRoot, $DshHome)) {
  if (Test-Path -LiteralPath $path) {
    $item = Get-Item -LiteralPath $path -Force
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
      throw "Configured path must not be a reparse point: $path"
    }
  }
}
if (Test-Path -LiteralPath $DshHome -PathType Container) {
  $existingHomeEntries = @(Get-ChildItem -LiteralPath $DshHome -Force)
  if ($existingHomeEntries.Count -gt 0) {
    throw "DshHome must be a new empty directory for a personal runtime install: $DshHome"
  }
}

$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$pwshPath = (Get-Command pwsh.exe -ErrorAction Stop).Source
$corepackPath = (Get-Command corepack.cmd -ErrorAction Stop).Source
$managerRoot = [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'DeepSeekHarness'))
if (Test-Path -LiteralPath $managerRoot) {
  $managerItem = Get-Item -LiteralPath $managerRoot -Force
  if (($managerItem.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "Manager root must not be a reparse point: $managerRoot"
  }
}
$binRoot = Join-Path $managerRoot 'bin'
New-Item -ItemType Directory -Path $binRoot -Force | Out-Null
New-Item -ItemType Directory -Path ([IO.Path]::GetFullPath($InstallRoot)) -Force | Out-Null

$sourceRoot = $PSScriptRoot
foreach ($file in @(
  'PersonalRuntime.ps1',
  'PersonalRuntimeHelpers.ps1',
  'ManagedWebHost.ps1',
  'ManagedWebLauncher.mjs',
  'Install-DeepSeekHarnessPwa.ps1',
  'dsh.cmd',
  'Start-DeepSeekHarness.cmd',
  'Stop-DeepSeekHarness.cmd',
  'Update-DeepSeekHarness.cmd'
)) {
  Copy-Item -LiteralPath (Join-Path $sourceRoot $file) -Destination (Join-Path $binRoot $file) -Force
}

$config = [ordered]@{
  schemaVersion = 1
  repoPath = [IO.Path]::GetFullPath($RepoPath)
  installRoot = [IO.Path]::GetFullPath($InstallRoot)
  workspacePath = [IO.Path]::GetFullPath($WorkspacePath)
  dshHome = [IO.Path]::GetFullPath($DshHome)
  nodePath = [IO.Path]::GetFullPath($nodePath)
  pwshPath = [IO.Path]::GetFullPath($pwshPath)
  corepackPath = [IO.Path]::GetFullPath($corepackPath)
  webHost = '127.0.0.1'
  webPort = $WebPort
}
$configPath = Join-Path $managerRoot 'config.json'
$temporary = Join-Path $managerRoot ('.config.' + [Guid]::NewGuid().ToString('N') + '.tmp')
try {
  $config | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $temporary -Encoding utf8NoBOM
  Move-Item -LiteralPath $temporary -Destination $configPath -Force
} finally {
  if (Test-Path -LiteralPath $temporary) { Remove-Item -LiteralPath $temporary -Force }
}

$userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
[Environment]::SetEnvironmentVariable('Path', (Merge-PersonalRuntimeUserPath $userPath $binRoot), 'User')
if (-not (($env:Path -split ';') -contains $binRoot)) { $env:Path = "$binRoot;$env:Path" }

& $pwshPath -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $binRoot 'PersonalRuntime.ps1') secure-paths
if ($LASTEXITCODE -ne 0) { throw "Runtime path permission hardening failed with exit code $LASTEXITCODE" }

if (-not $SkipScheduledTask) {
  & $pwshPath -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $binRoot 'PersonalRuntime.ps1') register-task
  if ($LASTEXITCODE -ne 0) { throw "Scheduled task registration failed with exit code $LASTEXITCODE" }
}

Write-Output "Installed DeepSeek Harness personal runtime commands in $binRoot"
Write-Output 'Open a new terminal to inherit the updated user PATH.'
