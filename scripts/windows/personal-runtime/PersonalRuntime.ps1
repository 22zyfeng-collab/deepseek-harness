#Requires -Version 7.0
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet('dsh', 'start', 'stop', 'status', 'update', 'rollback', 'register-task', 'secure-paths', 'validate-release')]
  [string]$Action,

  [Parameter(Position = 1, ValueFromRemainingArguments = $true)]
  [string[]]$ForwardArgs
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
. (Join-Path $PSScriptRoot 'PersonalRuntimeHelpers.ps1')

function Get-ManagerRoot {
  if ([string]::IsNullOrWhiteSpace($env:LOCALAPPDATA)) {
    throw 'LOCALAPPDATA is not defined.'
  }
  return [IO.Path]::GetFullPath((Join-Path $env:LOCALAPPDATA 'DeepSeekHarness'))
}

function Read-JsonFile([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "Required file is missing: $Path"
  }
  return Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
}

function Write-JsonAtomic([string]$Path, [object]$Value) {
  $directory = Split-Path -Parent $Path
  New-Item -ItemType Directory -Path $directory -Force | Out-Null
  $temporary = Join-Path $directory ('.' + [IO.Path]::GetFileName($Path) + '.' + [Guid]::NewGuid().ToString('N') + '.tmp')
  try {
    $Value | ConvertTo-Json -Depth 12 | Set-Content -LiteralPath $temporary -Encoding utf8NoBOM
    Move-Item -LiteralPath $temporary -Destination $Path -Force
  } finally {
    if (Test-Path -LiteralPath $temporary) {
      Remove-Item -LiteralPath $temporary -Force
    }
  }
}

function Assert-ChildPath([string]$Parent, [string]$Child, [string]$Label) {
  $parentFull = [IO.Path]::GetFullPath($Parent).TrimEnd([IO.Path]::DirectorySeparatorChar) + [IO.Path]::DirectorySeparatorChar
  $childFull = [IO.Path]::GetFullPath($Child)
  if (-not $childFull.StartsWith($parentFull, [StringComparison]::OrdinalIgnoreCase)) {
    throw "$Label must stay below $parentFull, got $childFull"
  }
  return $childFull
}

function Assert-OrdinaryDirectoryPath([string]$Path, [string]$Label) {
  $item = Get-Item -LiteralPath $Path -Force -ErrorAction Stop
  if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
    throw "$Label must not be a reparse point: $Path"
  }
  if (($item.Attributes -band [IO.FileAttributes]::Directory) -eq 0) {
    throw "$Label is not a directory: $Path"
  }
}

function Get-Config {
  $configPath = Join-Path (Get-ManagerRoot) 'config.json'
  $config = Read-JsonFile $configPath
  if ($config.schemaVersion -ne 1) {
    throw "Unsupported manager config schemaVersion in $configPath"
  }
  foreach ($property in @('repoPath', 'installRoot', 'workspacePath', 'dshHome', 'nodePath', 'pwshPath', 'corepackPath', 'webHost', 'webPort')) {
    if ($null -eq $config.$property -or [string]::IsNullOrWhiteSpace([string]$config.$property)) {
      throw "Manager config property $property is missing in $configPath"
    }
  }
  if ([string]$config.webHost -ne '127.0.0.1') {
    throw "Only the loopback web host 127.0.0.1 is permitted, got $($config.webHost)"
  }
  if ([int]$config.webPort -lt 1 -or [int]$config.webPort -gt 65535) {
    throw "Invalid webPort $($config.webPort)"
  }
  return $config
}

function Test-SafePortablePath([string]$Path) {
  if ([string]::IsNullOrWhiteSpace($Path) -or $Path.Contains('\') -or $Path.StartsWith('/') -or $Path -match '^[A-Za-z]:') {
    return $false
  }
  foreach ($segment in $Path.Split('/')) {
    if ([string]::IsNullOrEmpty($segment) -or $segment -eq '.' -or $segment -eq '..') { return $false }
  }
  return $true
}

function Get-RuntimeFiles([string]$Root) {
  if (-not (Test-Path -LiteralPath $Root -PathType Container)) {
    throw "Runtime release directory is missing: $Root"
  }
  $rootFull = [IO.Path]::GetFullPath($Root)
  $files = [Collections.Generic.List[object]]::new()
  $stack = [Collections.Generic.Stack[string]]::new()
  $stack.Push($rootFull)
  while ($stack.Count -gt 0) {
    $directory = $stack.Pop()
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($directory)) {
      $item = Get-Item -LiteralPath $entry -Force
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        throw "Runtime release contains a reparse point: $($item.FullName)"
      }
      if (($item.Attributes -band [IO.FileAttributes]::Directory) -ne 0) {
        $stack.Push($item.FullName)
      } else {
        $portable = [IO.Path]::GetRelativePath($rootFull, $item.FullName).Replace('\', '/')
        $files.Add([pscustomobject]@{ Path = $portable; Item = $item })
      }
    }
  }
  return @($files)
}

function Assert-RuntimeArtifacts([string]$ReleaseRoot, [object]$Provenance) {
  if ($Provenance.schemaVersion -ne 1) { throw 'Runtime provenance has an unsupported schemaVersion.' }
  if ([string]$Provenance.personalCommit -notmatch '^[0-9a-f]{40}$') { throw 'Runtime provenance has an invalid personalCommit.' }
  if ([string]$Provenance.upstreamBaseCommit -notmatch '^[0-9a-f]{40}$') { throw 'Runtime provenance has an invalid upstreamBaseCommit.' }
  if ([string]$Provenance.lockfileSha256 -notmatch '^[0-9a-f]{64}$') { throw 'Runtime provenance has an invalid lockfileSha256.' }
  if ([string]$Provenance.sourceState -cne 'personal-clean' -or [string]$Provenance.sourceBranch -cne 'personal') {
    throw 'Runtime provenance is not a clean personal branch build.'
  }
  try { [DateTimeOffset]::Parse([string]$Provenance.builtAt) | Out-Null } catch { throw 'Runtime provenance has an invalid builtAt timestamp.' }
  if ([string]$Provenance.nodeVersion -notmatch '^v\d+\.\d+\.\d+') { throw 'Runtime provenance has an invalid nodeVersion.' }
  if ([string]$Provenance.packageManager -ne 'pnpm@11.7.0') { throw 'Runtime provenance was not built with pnpm@11.7.0.' }
  if ([string]$Provenance.binRelativePath -ne 'node_modules/@deepseek-ai/dsh/lib/bin.js') {
    throw 'Runtime provenance has an unexpected binRelativePath.'
  }
  $expected = @($Provenance.artifacts)
  if ($expected.Count -eq 0) { throw 'Runtime provenance contains no artifacts.' }
  $previousPath = $null
  foreach ($artifact in $expected) {
    $artifactPath = [string]$artifact.path
    if (-not (Test-SafePortablePath $artifactPath) -or $artifactPath -eq 'provenance.json') {
      throw "Runtime provenance contains an invalid artifact path: $artifactPath"
    }
    if ($null -ne $previousPath -and [StringComparer]::Ordinal.Compare([string]$previousPath, $artifactPath) -ge 0) {
      throw 'Runtime provenance artifact paths must be unique and ordinally sorted.'
    }
    if ($null -eq $artifact.size -or [long]$artifact.size -lt 0 -or [string]$artifact.sha256 -notmatch '^[0-9a-f]{64}$') {
      throw "Runtime provenance contains invalid metadata for $artifactPath"
    }
    $previousPath = $artifactPath
  }

  $actual = @(Get-RuntimeFiles $ReleaseRoot | Where-Object { $_.Path -ne 'provenance.json' })
  if ($actual.Count -ne $expected.Count) {
    throw "Runtime artifact count mismatch: found $($actual.Count), expected $($expected.Count)."
  }
  $actualByPath = [Collections.Generic.Dictionary[string, object]]::new([StringComparer]::Ordinal)
  foreach ($file in $actual) {
    if (-not $actualByPath.TryAdd([string]$file.Path, $file.Item)) {
      throw "Runtime contains a duplicate artifact path: $($file.Path)"
    }
  }
  for ($index = 0; $index -lt $expected.Count; $index++) {
    $expectedPath = [string]$expected[$index].path
    $metadata = $null
    if (-not $actualByPath.TryGetValue($expectedPath, [ref]$metadata)) {
      throw "Runtime artifact is missing: $expectedPath"
    }
    if ([long]$metadata.Length -ne [long]$expected[$index].size) {
      throw "Runtime artifact size mismatch: $expectedPath"
    }
    $actualHash = (Get-FileHash -LiteralPath $metadata.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
    if ($actualHash -ne [string]$expected[$index].sha256) {
      throw "Runtime artifact hash mismatch: $expectedPath"
    }
  }
}

function Protect-PrivateDirectory([string]$Path, [switch]$Recursive) {
  $fullPath = [IO.Path]::GetFullPath($Path)
  New-Item -ItemType Directory -Path $fullPath -Force | Out-Null
  Assert-OrdinaryDirectoryPath $fullPath 'private directory'
  $currentSid = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $allowedSids = @(
    $currentSid,
    [Security.Principal.SecurityIdentifier]::new('S-1-5-18'),
    [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
  )
  if ($Recursive) {
    $links = @(Get-ReparsePoints $fullPath)
    if ($links.Count -gt 0) { throw "Private directory tree contains a reparse point: $($links[0].FullName)" }
  }

  $grantArgs = @(
    "*$($currentSid.Value):(OI)(CI)F",
    '*S-1-5-18:(OI)(CI)F',
    '*S-1-5-32-544:(OI)(CI)F'
  )
  $icaclsArgs = @($fullPath, '/inheritance:r', '/grant:r') + $grantArgs
  if ($Recursive) { $icaclsArgs += @('/T') }
  $icaclsArgs += @('/C', '/Q')
  & icacls.exe @icaclsArgs | Out-Null
  if ($LASTEXITCODE -ne 0) { throw "Failed to apply private ACLs below $fullPath: icacls exit $LASTEXITCODE" }
  $hiddenItems = @(Get-ChildItem -LiteralPath $fullPath -Force -Recurse |
    Where-Object { ($_.Attributes -band [IO.FileAttributes]::Hidden) -ne 0 })
  foreach ($hidden in $hiddenItems) {
    foreach ($target in @($hidden) + @(Get-ChildItem -LiteralPath $hidden.FullName -Force -Recurse)) {
      $targetRights = if (($target.Attributes -band [IO.FileAttributes]::Directory) -ne 0) { '(OI)(CI)F' } else { 'F' }
      $hiddenArgs = @(
        $target.FullName,
        '/inheritance:r',
        '/grant:r', "*$($currentSid.Value):$targetRights",
        '/grant', "*S-1-5-18:$targetRights",
        '/grant', "*S-1-5-32-544:$targetRights",
        '/C', '/Q'
      )
      & icacls.exe @hiddenArgs | Out-Null
      if ($LASTEXITCODE -ne 0) { throw "Failed to apply private ACL to hidden path $($target.FullName): icacls exit $LASTEXITCODE" }
    }
  }

  $allowedValues = @($allowedSids | ForEach-Object { $_.Value })
  $verifyPaths = @($fullPath)
  if ($Recursive) { $verifyPaths += @(Get-ChildItem -LiteralPath $fullPath -Recurse -Force | ForEach-Object { $_.FullName }) }
  foreach ($verifyPath in $verifyPaths) {
    $verified = Get-Acl -LiteralPath $verifyPath
    if ($verifyPath -eq $fullPath -and -not $verified.AreAccessRulesProtected) {
      throw "Private directory still inherits ACLs: $fullPath"
    }
    $ownerSid = $verified.Owner
    try { $ownerSid = ([Security.Principal.NTAccount]$verified.Owner).Translate([Security.Principal.SecurityIdentifier]).Value } catch {}
    if ([string]$ownerSid -notin $allowedValues) { throw "Private path has an unexpected owner $ownerSid`: $verifyPath" }
    foreach ($rule in @($verified.Access)) {
      $sid = $rule.IdentityReference.Translate([Security.Principal.SecurityIdentifier]).Value
      if ($sid -eq 'S-1-1-0' -or $sid -notin $allowedValues -or $rule.AccessControlType -ne 'Allow') {
        throw "Private path has an unexpected ACL entry for $sid`: $verifyPath"
      }
    }
  }
  return $fullPath
}

function Assert-RuntimePointerShape([object]$Pointer, [string]$Source) {
  foreach ($property in @('schemaVersion', 'release', 'releasePath', 'binRelativePath', 'provenanceRelativePath', 'provenanceSha256')) {
    if ($null -eq $Pointer.PSObject.Properties[$property]) { throw "Runtime pointer is missing $property in $Source" }
  }
  if ($Pointer.schemaVersion -ne 1 -or [string]$Pointer.release -notmatch '^[0-9a-f]{40}$') {
    throw "Invalid runtime pointer in $Source"
  }
  $expectedRelativeRelease = "releases/$($Pointer.release)"
  if ([string]$Pointer.releasePath -cne $expectedRelativeRelease -or
      [string]$Pointer.binRelativePath -cne 'node_modules/@deepseek-ai/dsh/lib/bin.js' -or
      [string]$Pointer.provenanceRelativePath -cne 'provenance.json' -or
      [string]$Pointer.provenanceSha256 -notmatch '^[0-9a-f]{64}$') {
    throw "Runtime pointer contains a non-canonical path or digest in $Source"
  }
}

function Recover-PointerTransaction([string]$InstallRoot) {
  $journalPath = Join-Path $InstallRoot 'pointer-transition.json'
  if (-not (Test-Path -LiteralPath $journalPath -PathType Leaf)) { return }
  $journal = Read-JsonFile $journalPath
  if ($journal.schemaVersion -ne 1 -or $null -eq $journal.PSObject.Properties['current'] -or $null -eq $journal.PSObject.Properties['previous']) {
    throw "Invalid runtime pointer transition journal: $journalPath"
  }
  Assert-RuntimePointerShape $journal.current "$journalPath.current"
  $previousPath = Join-Path $InstallRoot 'previous.json'
  if ($null -eq $journal.previous) {
    if (Test-Path -LiteralPath $previousPath) { Remove-Item -LiteralPath $previousPath -Force }
  } else {
    Assert-RuntimePointerShape $journal.previous "$journalPath.previous"
    Write-JsonAtomic $previousPath $journal.previous
  }
  Write-JsonAtomic (Join-Path $InstallRoot 'current.json') $journal.current
  Remove-Item -LiteralPath $journalPath -Force
}

function Get-Release([object]$Config, [string]$Release = '') {
  $installRoot = [IO.Path]::GetFullPath([string]$Config.installRoot)
  Assert-OrdinaryDirectoryPath $installRoot 'installRoot'
  Recover-PointerTransaction $installRoot
  $pointerPath = Join-Path ([string]$Config.installRoot) 'current.json'
  if ([string]::IsNullOrWhiteSpace($Release)) {
    $pointer = Read-JsonFile $pointerPath
  } else {
    if ($Release -notmatch '^[0-9a-f]{40}$') {
      throw "Release must be a full lowercase Git SHA, got $Release"
    }
    $candidateRoot = Join-Path ([string]$Config.installRoot) "releases/$Release"
    $candidateProvenance = Join-Path $candidateRoot 'provenance.json'
    if (-not (Test-Path -LiteralPath $candidateProvenance -PathType Leaf)) {
      throw "Candidate provenance is missing: $candidateProvenance"
    }
    $pointer = [pscustomobject]@{
      schemaVersion = 1
      release = $Release
      releasePath = "releases/$Release"
      binRelativePath = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
      provenanceRelativePath = 'provenance.json'
      provenanceSha256 = (Get-FileHash -LiteralPath $candidateProvenance -Algorithm SHA256).Hash.ToLowerInvariant()
    }
  }
  Assert-RuntimePointerShape $pointer $pointerPath
  $releasePath = Assert-ChildPath $installRoot (Join-Path $installRoot ([string]$pointer.releasePath)) 'releasePath'
  Assert-OrdinaryDirectoryPath $installRoot 'installRoot'
  Assert-OrdinaryDirectoryPath (Join-Path $installRoot 'releases') 'releases root'
  Assert-OrdinaryDirectoryPath $releasePath 'release root'
  $expectedReleasePath = [IO.Path]::GetFullPath((Join-Path $installRoot ("releases/" + [string]$pointer.release)))
  if (-not $releasePath.Equals($expectedReleasePath, [StringComparison]::OrdinalIgnoreCase)) {
    throw "Runtime pointer releasePath does not match release $($pointer.release)"
  }
  $binPath = Assert-ChildPath $releasePath (Join-Path $releasePath ([string]$pointer.binRelativePath)) 'binRelativePath'
  $provenancePath = Assert-ChildPath $releasePath (Join-Path $releasePath ([string]$pointer.provenanceRelativePath)) 'provenanceRelativePath'
  if (-not (Test-Path -LiteralPath $binPath -PathType Leaf)) {
    throw "Runtime bin is missing: $binPath"
  }
  $provenance = Read-JsonFile $provenancePath
  if ([string]$provenance.personalCommit -ne [string]$pointer.release) {
    throw "Runtime provenance commit does not match pointer release $($pointer.release)"
  }
  $actualHash = (Get-FileHash -LiteralPath $provenancePath -Algorithm SHA256).Hash.ToLowerInvariant()
  if ($actualHash -ne [string]$pointer.provenanceSha256) {
    throw "Runtime provenance hash mismatch for $provenancePath"
  }
  Assert-RuntimeArtifacts $releasePath $provenance
  return [pscustomobject]@{
    Release = [string]$pointer.release
    Root = $releasePath
    Bin = $binPath
    Provenance = $provenancePath
  }
}

function Get-StatePath { return Join-Path (Get-ManagerRoot) 'run/web.json' }

function Get-ManagedLauncherPath {
  $launcher = Join-Path $PSScriptRoot 'ManagedWebLauncher.mjs'
  if (-not (Test-Path -LiteralPath $launcher -PathType Leaf)) { throw "Managed Web launcher is missing: $launcher" }
  return $launcher
}

function Get-ManagedHostPath {
  $hostScript = Join-Path $PSScriptRoot 'ManagedWebHost.ps1'
  if (-not (Test-Path -LiteralPath $hostScript -PathType Leaf)) { throw "Managed Web host is missing: $hostScript" }
  return $hostScript
}

function Start-ManagedWebSupervisor(
  [object]$Config,
  [string]$RuntimeBin,
  [string]$HostAddress,
  [int]$Port,
  [string]$WorkingDirectory,
  [string]$DshHome,
  [string]$ShutdownPath,
  [string]$StdoutPath,
  [string]$StderrPath
) {
  $startInfo = [Diagnostics.ProcessStartInfo]::new()
  $startInfo.FileName = [string]$Config.pwshPath
  $startInfo.WorkingDirectory = $WorkingDirectory
  $startInfo.UseShellExecute = $false
  $startInfo.CreateNoWindow = $true
  foreach ($argument in @(
    '-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', (Get-ManagedHostPath),
    '-NodePath', [string]$Config.nodePath,
    '-LauncherPath', (Get-ManagedLauncherPath),
    '-RuntimeBin', $RuntimeBin,
    '-WebHost', $HostAddress,
    '-WebPort', [string]$Port,
    '-StdoutPath', $StdoutPath,
    '-StderrPath', $StderrPath
  )) { $startInfo.ArgumentList.Add($argument) }
  $startInfo.Environment['DSH_HOME'] = $DshHome
  $startInfo.Environment['DSH_TELEMETRY_DISABLED'] = '1'
  $startInfo.Environment['DSH_MANAGED_SHUTDOWN_FILE'] = $ShutdownPath
  $process = [Diagnostics.Process]::new()
  $process.StartInfo = $startInfo
  if (-not $process.Start()) { throw 'Managed Web supervisor did not start.' }
  return $process
}

function Get-Listener([int]$Port) {
  return @(Get-NetTCPConnection -State Listen -LocalPort $Port -ErrorAction SilentlyContinue)
}

function Stop-DiagnosticsProcessTree([Diagnostics.Process]$Process) {
  $Process.Refresh()
  if ($Process.HasExited) { return }
  $Process.Kill($true)
  if (-not $Process.WaitForExit(10000)) { throw "Process tree rooted at PID $($Process.Id) did not terminate." }
}

function Get-OwnedProcess([object]$State) {
  if ($null -eq $State) { return $null }
  foreach ($property in @('pid', 'binPath', 'processCreationDate', 'executablePath')) {
    if ($null -eq $State.PSObject.Properties[$property]) { return $null }
  }
  $process = Get-CimInstance Win32_Process -Filter "ProcessId = $([int]$State.pid)" -ErrorAction SilentlyContinue
  if ($null -eq $process -or [string]::IsNullOrWhiteSpace([string]$process.CommandLine) -or [string]::IsNullOrWhiteSpace([string]$process.ExecutablePath)) { return $null }
  if (-not ([string]$process.CommandLine).Contains([string]$State.binPath, [StringComparison]::OrdinalIgnoreCase)) {
    return $null
  }
  if (-not ([IO.Path]::GetFullPath([string]$process.ExecutablePath)).Equals([IO.Path]::GetFullPath([string]$State.executablePath), [StringComparison]::OrdinalIgnoreCase)) {
    return $null
  }
  $expectedCreation = [DateTimeOffset]::Parse([string]$State.processCreationDate).ToUniversalTime()
  $actualCreation = ([DateTimeOffset]$process.CreationDate).ToUniversalTime()
  if ($expectedCreation -ne $actualCreation) { return $null }
  return $process
}

function Stop-OwnedProcessTree([object]$State) {
  $owned = Get-OwnedProcess $State
  if ($null -eq $owned) { throw "Managed PID $($State.pid) changed identity before forced termination; refusing to kill it." }
  $process = Get-Process -Id ([int]$State.pid) -ErrorAction Stop
  $expectedCreation = [DateTimeOffset]::Parse([string]$State.processCreationDate).ToUniversalTime()
  $handleCreation = ([DateTimeOffset]$process.StartTime).ToUniversalTime()
  if ($expectedCreation -ne $handleCreation) { throw "Managed PID $($State.pid) was reused before forced termination; refusing to kill it." }
  Stop-DiagnosticsProcessTree $process
}

function Assert-StateMatchesRuntime([object]$State, [object]$Runtime, [object]$Config) {
  foreach ($property in @('schemaVersion', 'release', 'binPath', 'workspacePath', 'dshHome')) {
    if ($null -eq $State.PSObject.Properties[$property]) { throw "Managed process state is missing $property." }
  }
  $stateBin = [IO.Path]::GetFullPath([string]$State.binPath)
  if ($State.schemaVersion -ne 1 -or
      [string]$State.release -cne [string]$Runtime.Release -or
      -not $stateBin.Equals([IO.Path]::GetFullPath([string]$Runtime.Bin), [StringComparison]::OrdinalIgnoreCase) -or
      -not ([IO.Path]::GetFullPath([string]$State.workspacePath)).Equals([IO.Path]::GetFullPath([string]$Config.workspacePath), [StringComparison]::OrdinalIgnoreCase) -or
      -not ([IO.Path]::GetFullPath([string]$State.dshHome)).Equals([IO.Path]::GetFullPath([string]$Config.dshHome), [StringComparison]::OrdinalIgnoreCase)) {
    throw 'Managed process state does not match the verified current runtime and configuration.'
  }
}

function Read-State {
  $path = Get-StatePath
  if (-not (Test-Path -LiteralPath $path -PathType Leaf)) { return $null }
  return Read-JsonFile $path
}

function Remove-StaleState {
  $statePath = Get-StatePath
  if (Test-Path -LiteralPath $statePath) { Remove-Item -LiteralPath $statePath -Force }
}

function Wait-WebReady([string]$Url, [Diagnostics.Process]$Process, [int]$Seconds = 90) {
  $deadline = [DateTimeOffset]::UtcNow.AddSeconds($Seconds)
  $lastError = 'not attempted'
  while ([DateTimeOffset]::UtcNow -lt $deadline) {
    if ($Process.HasExited) {
      throw "Web process exited before readiness with code $($Process.ExitCode)"
    }
    try {
      $page = Invoke-WebRequest -Uri $Url -TimeoutSec 3
      if ($page.StatusCode -eq 200 -and [string]$page.Content -match '<!doctype html|<div[^>]+id=["'']root["'']') {
        $body = @{
          type = 'client-request'
          rpcId = 'personal-runtime-health'
          method = 'host.describe'
          payload = @{}
        } | ConvertTo-Json -Compress
        $rpc = Invoke-RestMethod -Uri "$Url/api/host.describe" -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 5
        if ($rpc.result.ok -eq $true) { return $rpc.result.value }
        $lastError = 'host.describe returned a failed result'
      }
    } catch {
      $lastError = $_.Exception.Message
    }
    Start-Sleep -Milliseconds 500
    $Process.Refresh()
  }
  throw "Web service was not ready at $Url within $Seconds seconds: $lastError"
}

function Assert-WebQuiescent([object]$Config) {
  $state = Read-State
  if ($null -eq (Get-OwnedProcess $state)) { return }
  $body = @{
    type = 'client-request'
    rpcId = 'personal-runtime-quiescence'
    method = 'session.list'
    payload = @{}
  } | ConvertTo-Json -Compress
  $url = "http://$($Config.webHost):$($Config.webPort)/api/session.list"
  $rpc = Invoke-RestMethod -Uri $url -Method Post -ContentType 'application/json' -Body $body -TimeoutSec 10
  if ($rpc.result.ok -ne $true) { throw "Cannot prove Web service quiescence through $url" }
  if ($null -eq $rpc.result.value -or $null -eq $rpc.result.value.PSObject.Properties['items']) {
    throw "session.list returned an unexpected response shape through $url"
  }
  $running = @($rpc.result.value.items | Where-Object { $_.running -eq $true })
  if ($running.Count -gt 0) {
    $ids = ($running | ForEach-Object { [string]$_.sessionId }) -join ', '
    throw "Refusing program switch while Harness turns are running: $ids"
  }
}

function Start-Web([object]$Config) {
  $runtime = Get-Release $Config
  $state = Read-State
  $owned = Get-OwnedProcess $state
  $listeners = Get-Listener ([int]$Config.webPort)
  if ($null -ne $owned) {
    if ($listeners.Count -eq 1 -and [int]$listeners[0].OwningProcess -eq [int]$state.pid) {
      Assert-StateMatchesRuntime $state $runtime $Config
      Write-Output "DeepSeek Harness is already running (PID $($state.pid), release $($state.release))."
      return
    }
    throw "Managed process PID $($state.pid) exists but does not own port $($Config.webPort)."
  }
  if ($null -ne $state) { Remove-StaleState }
  if ($listeners.Count -gt 0) {
    $owners = ($listeners | ForEach-Object { [string]$_.OwningProcess }) -join ', '
    throw "Port $($Config.webPort) is already owned by an unmanaged process: $owners"
  }

  Protect-PrivateDirectory ([string]$Config.dshHome) | Out-Null
  $logRoot = Join-Path (Get-ManagerRoot) 'logs'
  New-Item -ItemType Directory -Path $logRoot -Force | Out-Null
  $shutdownPath = Join-Path (Get-ManagerRoot) 'run/web.shutdown'
  New-Item -ItemType Directory -Path (Split-Path -Parent $shutdownPath) -Force | Out-Null
  if (Test-Path -LiteralPath $shutdownPath) { Remove-Item -LiteralPath $shutdownPath -Force }
  $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
  $stdout = Join-Path $logRoot "web-$stamp.out.log"
  $stderr = Join-Path $logRoot "web-$stamp.err.log"
  $supervisorParameters = @{
    Config = $Config
    RuntimeBin = $runtime.Bin
    HostAddress = [string]$Config.webHost
    Port = [int]$Config.webPort
    WorkingDirectory = [string]$Config.workspacePath
    DshHome = [string]$Config.dshHome
    ShutdownPath = $shutdownPath
    StdoutPath = $stdout
    StderrPath = $stderr
  }
  $process = Start-ManagedWebSupervisor @supervisorParameters
  try {
    $description = Wait-WebReady "http://$($Config.webHost):$($Config.webPort)" $process
    if ([string]$description.cwd -ne [string]$Config.workspacePath) {
      throw "host.describe cwd is $($description.cwd), expected $($Config.workspacePath)"
    }
    $readyListeners = Get-Listener ([int]$Config.webPort)
    if ($readyListeners.Count -ne 1) { throw "Expected one listener after readiness, found $($readyListeners.Count)." }
    $webPid = [int]$readyListeners[0].OwningProcess
    $webProcess = Get-CimInstance Win32_Process -Filter "ProcessId = $webPid" -ErrorAction Stop
    if (-not ([string]$webProcess.CommandLine).Contains($runtime.Bin, [StringComparison]::OrdinalIgnoreCase)) {
      throw "Ready port owner $webPid does not run the verified runtime bin."
    }
    Write-JsonAtomic (Get-StatePath) ([ordered]@{
      schemaVersion = 1
      pid = $webPid
      supervisorPid = $process.Id
      processCreationDate = ([DateTimeOffset]$webProcess.CreationDate).ToUniversalTime().ToString('o')
      executablePath = [IO.Path]::GetFullPath([string]$webProcess.ExecutablePath)
      release = $runtime.Release
      binPath = $runtime.Bin
      shutdownPath = $shutdownPath
      workspacePath = [string]$Config.workspacePath
      dshHome = [string]$Config.dshHome
      startedAt = [DateTimeOffset]::UtcNow.ToString('o')
      stdout = $stdout
      stderr = $stderr
    })
    Write-Output "DeepSeek Harness started at http://$($Config.webHost):$($Config.webPort) (PID $webPid, release $($runtime.Release))."
  } catch {
    if (-not $process.HasExited) {
      'stop' | Set-Content -LiteralPath $shutdownPath -Encoding ascii -NoNewline
      if (-not $process.WaitForExit(30000)) {
        Stop-DiagnosticsProcessTree $process
      }
    }
    throw
  }
}

function Stop-Web([object]$Config) {
  $state = Read-State
  if ($null -eq $state) {
    $listeners = Get-Listener ([int]$Config.webPort)
    if ($listeners.Count -gt 0) {
      throw "Port $($Config.webPort) is occupied but no managed PID state exists; refusing to stop it."
    }
    Write-Output 'DeepSeek Harness is not running.'
    return
  }
  $owned = Get-OwnedProcess $state
  if ($null -eq $owned) {
    Remove-StaleState
    $listeners = Get-Listener ([int]$Config.webPort)
    if ($listeners.Count -gt 0) {
      throw "Managed PID state is stale and port $($Config.webPort) belongs to another process; nothing was stopped."
    }
    Write-Output 'Removed stale DeepSeek Harness PID state.'
    return
  }
  $graceful = $false
  if ($null -ne $state.PSObject.Properties['shutdownPath'] -and -not [string]::IsNullOrWhiteSpace([string]$state.shutdownPath)) {
    $shutdownPath = Assert-ChildPath (Get-ManagerRoot) ([string]$state.shutdownPath) 'shutdownPath'
    'stop' | Set-Content -LiteralPath $shutdownPath -Encoding ascii -NoNewline
  }
  $deadline = [DateTimeOffset]::UtcNow.AddSeconds(30)
  while ([DateTimeOffset]::UtcNow -lt $deadline -and $null -ne (Get-Process -Id ([int]$state.pid) -ErrorAction SilentlyContinue)) {
    Start-Sleep -Milliseconds 250
  }
  if ($null -eq (Get-Process -Id ([int]$state.pid) -ErrorAction SilentlyContinue)) {
    $graceful = $true
  } else {
    Stop-OwnedProcessTree $state
  }
  if ($null -ne $state.PSObject.Properties['shutdownPath'] -and (Test-Path -LiteralPath ([string]$state.shutdownPath))) {
    Remove-Item -LiteralPath ([string]$state.shutdownPath) -Force
  }
  Remove-StaleState
  $mode = if ($graceful) { 'gracefully' } else { 'with forced fallback' }
  Write-Output "DeepSeek Harness stopped $mode (PID $($state.pid))."
}

function Show-Status([object]$Config) {
  $runtime = Get-Release $Config
  $state = Read-State
  $owned = Get-OwnedProcess $state
  $listeners = Get-Listener ([int]$Config.webPort)
  if ($null -ne $owned) { Assert-StateMatchesRuntime $state $runtime $Config }
  [pscustomobject]@{
    Release = $runtime.Release
    RuntimeRoot = $runtime.Root
    Running = $null -ne $owned
    Pid = if ($null -ne $owned) { [int]$owned.ProcessId } else { $null }
    PortOwner = if ($listeners.Count -eq 1) { [int]$listeners[0].OwningProcess } else { $null }
    Url = "http://$($Config.webHost):$($Config.webPort)"
    Workspace = [string]$Config.workspacePath
    DshHome = [string]$Config.dshHome
  } | Format-List
}

function Get-ReparsePoints([string]$Root) {
  $results = [Collections.Generic.List[object]]::new()
  $stack = [Collections.Generic.Stack[string]]::new()
  $stack.Push([IO.Path]::GetFullPath($Root))
  while ($stack.Count -gt 0) {
    $directory = $stack.Pop()
    foreach ($entry in [IO.Directory]::EnumerateFileSystemEntries($directory)) {
      $item = Get-Item -LiteralPath $entry -Force
      if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0) {
        $results.Add($item)
      } elseif (($item.Attributes -band [IO.FileAttributes]::Directory) -ne 0) {
        $stack.Push($item.FullName)
      }
    }
  }
  return $results
}

function Get-FreePort {
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  try {
    $listener.Start()
    return ([Net.IPEndPoint]$listener.LocalEndpoint).Port
  } finally {
    $listener.Stop()
  }
}

function Test-IsolatedRelease([object]$Config, [string]$Release) {
  $runtime = Get-Release $Config $Release
  $links = @(Get-ReparsePoints $runtime.Root)
  if ($links.Count -ne 0) {
    throw "Release contains a reparse point: $($links[0].FullName)"
  }
  $validationBase = Join-Path (Get-ManagerRoot) 'validation'
  $validationRoot = Assert-ChildPath $validationBase (Join-Path $validationBase ([Guid]::NewGuid().ToString('N'))) 'validation root'
  $home = Join-Path $validationRoot 'home'
  New-Item -ItemType Directory -Path $home -Force | Out-Null
  $port = Get-FreePort
  $stdout = Join-Path $validationRoot 'web.out.log'
  $stderr = Join-Path $validationRoot 'web.err.log'
  $shutdownPath = Join-Path $validationRoot 'web.shutdown'
  $process = $null
  try {
    $supervisorParameters = @{
      Config = $Config
      RuntimeBin = $runtime.Bin
      HostAddress = '127.0.0.1'
      Port = $port
      WorkingDirectory = [string]$Config.workspacePath
      DshHome = $home
      ShutdownPath = $shutdownPath
      StdoutPath = $stdout
      StderrPath = $stderr
    }
    $process = Start-ManagedWebSupervisor @supervisorParameters
    $description = Wait-WebReady "http://127.0.0.1:$port" $process
    if ([string]$description.cwd -ne [string]$Config.workspacePath) {
      throw "Isolated host.describe cwd is $($description.cwd), expected $($Config.workspacePath)"
    }
    $fallbackRoot = Join-Path $home 'profiles/node_modules'
    if (-not (Test-Path -LiteralPath $fallbackRoot -PathType Container)) {
      throw "Isolated profile fallback was not created at $fallbackRoot"
    }
    $fallbackLinks = @(Get-ReparsePoints $fallbackRoot)
    if ($fallbackLinks.Count -eq 0) {
      throw "Isolated profile fallback contains no managed links at $fallbackRoot"
    }
    foreach ($link in $fallbackLinks) {
      $targetValue = @($link.Target)[0]
      if ([string]::IsNullOrWhiteSpace([string]$targetValue)) {
        throw "Cannot resolve fallback target for $($link.FullName)"
      }
      $target = if ([IO.Path]::IsPathRooted([string]$targetValue)) {
        [IO.Path]::GetFullPath([string]$targetValue)
      } else {
        [IO.Path]::GetFullPath((Join-Path $link.DirectoryName ([string]$targetValue)))
      }
      Assert-ChildPath $runtime.Root $target 'profile fallback target' | Out-Null
    }
    Write-Output "Validated release $Release with Web UI, host.describe, workspace cwd, and $($fallbackLinks.Count) deploy-local profile fallbacks."
  } finally {
    if ($null -ne $process -and -not $process.HasExited) {
      'stop' | Set-Content -LiteralPath $shutdownPath -Encoding ascii -NoNewline
      if (-not $process.WaitForExit(30000)) {
        Stop-DiagnosticsProcessTree $process
      }
    }
    if (Test-Path -LiteralPath $validationRoot) {
      Remove-Item -LiteralPath $validationRoot -Recurse -Force
    }
  }
}

function Invoke-Checked([string]$FilePath, [string[]]$Arguments, [string]$WorkingDirectory) {
  Push-Location -LiteralPath $WorkingDirectory
  try {
    & $FilePath @Arguments
    if ($LASTEXITCODE -ne 0) {
      throw "$FilePath $($Arguments -join ' ') failed with exit code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
}

function Invoke-RuntimeScript([object]$Config, [string]$ScriptName, [string[]]$Arguments) {
  $commandArguments = @(
    'pnpm@11.7.0', 'run', $ScriptName, '--', '--install-root', [string]$Config.installRoot
  ) + $Arguments
  Invoke-Checked ([string]$Config.corepackPath) $commandArguments ([string]$Config.repoPath)
}

function Assert-PersonalFastForward([object]$Config) {
  $repo = [string]$Config.repoPath
  $branch = (& git.exe -C $repo branch --show-current).Trim()
  if ($LASTEXITCODE -ne 0 -or $branch -ne 'personal') {
    throw "Updater requires the checked-out personal branch in $repo; current branch is $branch"
  }
  $dirty = & git.exe -C $repo status --porcelain=v1
  if ($LASTEXITCODE -ne 0 -or @($dirty).Count -ne 0) {
    throw 'Updater requires a clean personal worktree.'
  }
  $originUrl = (& git.exe -C $repo remote get-url origin).Trim().TrimEnd('/')
  if ($LASTEXITCODE -ne 0 -or $originUrl -notmatch '^https://github\.com/22zyfeng-collab/deepseek-harness(?:\.git)?$') {
    throw "Updater requires origin to be the personal fork, got $originUrl"
  }
  $upstreamUrl = (& git.exe -C $repo remote get-url upstream).Trim().TrimEnd('/')
  if ($LASTEXITCODE -ne 0 -or $upstreamUrl -notmatch '^https://github\.com/deepseek-ai/deepseek-harness(?:\.git)?$') {
    throw "Updater requires upstream to be the official repository, got $upstreamUrl"
  }
  Invoke-Checked 'git.exe' @('-C', $repo, 'fetch', '--prune', 'origin', 'personal') $repo
  Invoke-Checked 'git.exe' @('-C', $repo, 'fetch', '--prune', 'upstream', 'refs/heads/master:refs/remotes/upstream/master') $repo
  & git.exe -C $repo merge-base --is-ancestor HEAD origin/personal
  if ($LASTEXITCODE -ne 0) {
    throw 'Local personal is ahead of or diverged from origin/personal; refusing to rewrite it.'
  }
  Invoke-Checked 'git.exe' @('-C', $repo, 'merge', '--ff-only', 'origin/personal') $repo
  $head = (& git.exe -C $repo rev-parse HEAD).Trim()
  $remote = (& git.exe -C $repo rev-parse origin/personal).Trim()
  if ($head -ne $remote) { throw "Fast-forward postcondition failed: HEAD $head != origin/personal $remote" }
  return $head
}

function Update-Runtime([object]$Config) {
  $originalRelease = (Get-Release $Config).Release
  $release = Assert-PersonalFastForward $Config
  Invoke-Checked ([string]$Config.corepackPath) @('pnpm@11.7.0', 'install', '--frozen-lockfile') ([string]$Config.repoPath)
  Invoke-RuntimeScript $Config 'runtime:web:build' @('--no-activate')
  Test-IsolatedRelease $Config $release
  Assert-WebQuiescent $Config
  Stop-Web $Config
  try {
    Invoke-RuntimeScript $Config 'runtime:web:activate' @('--release', $release)
    Start-Web $Config
  } catch {
    $activationError = $_
    try {
      $currentRelease = (Get-Release $Config).Release
      if ($currentRelease -ne $originalRelease) {
        Invoke-RuntimeScript $Config 'runtime:web:rollback' @()
        $restoredRelease = (Get-Release $Config).Release
        if ($restoredRelease -ne $originalRelease) {
          throw "Rollback selected $restoredRelease instead of original release $originalRelease"
        }
      }
      Start-Web $Config
    } catch {
      throw [System.AggregateException]::new('Runtime update failed and rollback could not restore service.', @($activationError.Exception, $_.Exception))
    }
    throw "Runtime update failed; previous release was restored: $($activationError.Exception.Message)"
  }
}

function Rollback-Runtime([object]$Config) {
  $originalRelease = (Get-Release $Config).Release
  Assert-WebQuiescent $Config
  Stop-Web $Config
  try {
    Invoke-RuntimeScript $Config 'runtime:web:rollback' @()
    Start-Web $Config
  } catch {
    $rollbackError = $_
    try {
      $currentRelease = (Get-Release $Config).Release
      if ($currentRelease -ne $originalRelease) {
        Invoke-RuntimeScript $Config 'runtime:web:rollback' @()
        $restoredRelease = (Get-Release $Config).Release
        if ($restoredRelease -ne $originalRelease) {
          throw "Recovery selected $restoredRelease instead of original release $originalRelease"
        }
      }
      Start-Web $Config
    } catch {
      throw [System.AggregateException]::new('Requested rollback failed and the original service could not be restored.', @($rollbackError.Exception, $_.Exception))
    }
    throw "Requested rollback failed acceptance; original release was restored: $($rollbackError.Exception.Message)"
  }
}

function Register-LoginTask([object]$Config) {
  $manager = Join-Path (Get-ManagerRoot) 'bin/PersonalRuntime.ps1'
  $pwsh = (Get-Command pwsh.exe -ErrorAction Stop).Source
  $taskName = 'DeepSeekHarness Personal Web'
  $taskAction = New-ScheduledTaskAction -Execute $pwsh -Argument (
    '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File "' + $manager + '" start'
  ) -WorkingDirectory ([string]$Config.workspacePath)
  $trigger = New-ScheduledTaskTrigger -AtLogOn -User ([Security.Principal.WindowsIdentity]::GetCurrent().Name)
  $principal = New-ScheduledTaskPrincipal -UserId ([Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
  $settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero)
  Register-ScheduledTask -TaskName $taskName -Action $taskAction -Trigger $trigger -Principal $principal -Settings $settings -Description 'Start the provenance-verified personal DeepSeek Harness Web runtime at user logon.' -Force | Out-Null
  Write-Output "Registered user logon task: $taskName"
}

$managerLock = Enter-PersonalRuntimeMutex (Get-ManagerRoot)
try {
  $config = Get-Config
  switch ($Action) {
    'dsh' {
      $runtime = Get-Release $config
      Protect-PrivateDirectory ([string]$config.dshHome) | Out-Null
      $previousHome = $env:DSH_HOME
      $previousTelemetry = $env:DSH_TELEMETRY_DISABLED
      try {
        $env:DSH_HOME = [string]$config.dshHome
        $env:DSH_TELEMETRY_DISABLED = '1'
        & ([string]$config.nodePath) $runtime.Bin @ForwardArgs
        $scriptExitCode = $LASTEXITCODE
      } finally {
        $env:DSH_HOME = $previousHome
        $env:DSH_TELEMETRY_DISABLED = $previousTelemetry
      }
    }
    'start' { Start-Web $config }
    'stop' { Stop-Web $config }
    'status' { Show-Status $config }
    'update' { Update-Runtime $config }
    'rollback' { Rollback-Runtime $config }
    'register-task' { Register-LoginTask $config }
    'secure-paths' {
      Protect-PrivateDirectory (Get-ManagerRoot) -Recursive | Out-Null
      Protect-PrivateDirectory ([string]$config.installRoot) -Recursive | Out-Null
      Protect-PrivateDirectory ([string]$config.dshHome) | Out-Null
      Write-Output 'Hardened manager, install, and DSH_HOME ACLs.'
    }
    'validate-release' {
      if ($ForwardArgs.Count -ne 1) { throw 'validate-release requires one full Git SHA.' }
      Test-IsolatedRelease $config $ForwardArgs[0]
    }
  }
} finally {
  $managerLock.ReleaseMutex()
  $managerLock.Dispose()
}
if ($Action -eq 'dsh') { exit $scriptExitCode }
