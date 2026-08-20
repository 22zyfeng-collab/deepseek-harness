#Requires -Version 7.0
Set-StrictMode -Version Latest

class PersonalRuntimeOperationLock : IDisposable {
  [Threading.Mutex]$Mutex
  [IO.FileStream]$File

  [void] ReleaseMutex() {
    if ($null -ne $this.Mutex) {
      try { $this.Mutex.ReleaseMutex() } catch [Threading.SynchronizationLockException] { }
    }
  }

  [void] Dispose() {
    if ($null -ne $this.File) { $this.File.Dispose(); $this.File = $null }
    if ($null -ne $this.Mutex) { $this.Mutex.Dispose(); $this.Mutex = $null }
  }
}

function Merge-PersonalRuntimeUserPath([string]$CurrentPath, [string]$BinRoot) {
  $parts = @($CurrentPath -split ';' | Where-Object { -not [string]::IsNullOrWhiteSpace($_) })
  $canonicalBin = $BinRoot.Trim().Trim('"').TrimEnd('\')
  $filtered = @($parts | Where-Object {
    -not $_.Trim().Trim('"').TrimEnd('\').Equals($canonicalBin, [StringComparison]::OrdinalIgnoreCase)
  })
  return ((@($BinRoot) + $filtered) -join ';')
}

function Enter-PersonalRuntimeMutex([string]$LockRoot = '') {
  $sid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  # The file lock is the cross-session authority. The Global mutex gives a
  # fast fail for same-SID callers before the manager directory is hardened.
  $mutex = [Threading.Mutex]::new($false, "Global\DeepSeekHarness.PersonalRuntime.$sid")
  $operationLock = [PersonalRuntimeOperationLock]::new()
  $operationLock.Mutex = $mutex
  $stream = $null
  try {
    try { $acquired = $mutex.WaitOne(0) } catch [Threading.AbandonedMutexException] { $acquired = $true }
    if (-not $acquired) { throw 'Another DeepSeek Harness runtime operation is already in progress.' }
    if (-not [string]::IsNullOrWhiteSpace($LockRoot)) {
      $root = [IO.Path]::GetFullPath($LockRoot)
      New-Item -ItemType Directory -Path $root -Force | Out-Null
      $stream = [IO.File]::Open(
        (Join-Path $root '.runtime-operation.lock'),
        [IO.FileMode]::OpenOrCreate,
        [IO.FileAccess]::ReadWrite,
        [IO.FileShare]::None
      )
      $operationLock.File = $stream
    }
    return $operationLock
  } catch {
    if ($null -ne $stream) { $stream.Dispose() }
    $operationLock.Dispose()
    throw
  }
}
