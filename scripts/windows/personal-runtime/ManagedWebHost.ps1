#Requires -Version 7.0
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)][string]$NodePath,
  [Parameter(Mandatory = $true)][string]$LauncherPath,
  [Parameter(Mandatory = $true)][string]$RuntimeBin,
  [Parameter(Mandatory = $true)][string]$WebHost,
  [Parameter(Mandatory = $true)][int]$WebPort,
  [Parameter(Mandatory = $true)][string]$StdoutPath,
  [Parameter(Mandatory = $true)][string]$StderrPath
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

& $NodePath $LauncherPath $RuntimeBin web --host $WebHost --port ([string]$WebPort) 1>> $StdoutPath 2>> $StderrPath
exit $LASTEXITCODE
