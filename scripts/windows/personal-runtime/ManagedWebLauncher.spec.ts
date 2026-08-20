import { execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { afterEach, describe, expect, it } from 'vitest'

const roots: string[] = []
const execFileAsync = promisify(execFile)

afterEach(async () => {
  await Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true })))
})

describe.runIf(process.platform === 'win32')('ManagedWebLauncher', () => {
  it('requires PowerShell 7 before any executable script can mutate state', async () => {
    for (const name of [
      'Install-PersonalRuntime.ps1',
      'Install-DeepSeekHarnessPwa.ps1',
      'ManagedWebHost.ps1',
      'PersonalRuntime.ps1',
      'PersonalRuntimeHelpers.ps1',
    ]) {
      const source = await readFile(resolve('scripts/windows/personal-runtime', name), 'utf8')
      expect(source).toMatch(/^#Requires -Version 7\.0\r?\n/u)
    }
  })

  it('turns the manager marker into the CLI SIGTERM disposal event', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-managed-launcher-'))
    roots.push(root)
    const fixture = join(root, 'runtime.mjs')
    const ready = join(root, 'ready.json')
    const disposed = join(root, 'disposed.txt')
    const shutdown = join(root, 'shutdown.marker')
    await writeFile(fixture, [
      'import { writeFileSync } from \'node:fs\'',
      'writeFileSync(process.env.TEST_READY, JSON.stringify(process.argv.slice(1)))',
      'process.on(\'SIGTERM\', () => { writeFileSync(process.env.TEST_DISPOSED, \'disposed\'); process.exit(0) })',
      'setInterval(() => {}, 1000)',
    ].join('\n'))

    const launcher = resolve('scripts/windows/personal-runtime/ManagedWebLauncher.mjs')
    const child = spawn(process.execPath, [launcher, fixture, 'alpha'], {
      env: {
        ...process.env,
        DSH_MANAGED_SHUTDOWN_FILE: shutdown,
        TEST_READY: ready,
        TEST_DISPOSED: disposed,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    try {
      const exited = waitForExit(child)
      await waitForFile(ready)
      expect(JSON.parse(await readFile(ready, 'utf8'))).toEqual([fixture, 'alpha'])
      await writeFile(shutdown, 'stop')
      await expect(exited).resolves.toEqual({ code: 0, signal: null })
      expect(await readFile(disposed, 'utf8')).toBe('disposed')
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
  })

  it('prepends the command directory without corrupting or duplicating user PATH entries', async () => {
    const helpers = resolve('scripts/windows/personal-runtime/PersonalRuntimeHelpers.ps1')
    const command = [
      '. $env:TEST_HELPERS',
      '$values = @((Merge-PersonalRuntimeUserPath \'A;B\' \'X\'), (Merge-PersonalRuntimeUserPath \'\' \'X\'), (Merge-PersonalRuntimeUserPath \'"X\\";A;B;X\' \'X\'), (Merge-PersonalRuntimeUserPath \'X;A\' \'X\'))',
      '$values | ConvertTo-Json -Compress',
    ].join('; ')
    const { stdout } = await execFileAsync('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], {
      env: { ...process.env, TEST_HELPERS: helpers },
    })
    expect(JSON.parse(stdout.trim())).toEqual(['X;A;B', 'X', 'X;A;B', 'X;A'])
  })

  it('rejects a concurrent manager operation through the named mutex', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-manager-lock-'))
    roots.push(root)
    const ready = join(root, 'ready')
    const release = join(root, 'release')
    const lockRoot = join(root, 'manager')
    await mkdir(lockRoot)
    const helpers = resolve('scripts/windows/personal-runtime/PersonalRuntimeHelpers.ps1')
    const holderCommand = [
      '. $env:TEST_HELPERS',
      '$mutex = Enter-PersonalRuntimeMutex $env:TEST_LOCK_ROOT',
      'try { Set-Content -LiteralPath $env:TEST_READY -Value ready; while (-not (Test-Path -LiteralPath $env:TEST_RELEASE)) { Start-Sleep -Milliseconds 25 } } finally { $mutex.ReleaseMutex(); $mutex.Dispose() }',
    ].join('; ')
    const holder = spawn('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', holderCommand], {
      env: { ...process.env, TEST_HELPERS: helpers, TEST_READY: ready, TEST_RELEASE: release, TEST_LOCK_ROOT: lockRoot },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const holderExited = waitForExit(holder)
    try {
      await waitForFile(ready)
      const contender = execFileAsync('pwsh.exe', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command',
        '. $env:TEST_HELPERS; $mutex = Enter-PersonalRuntimeMutex $env:TEST_LOCK_ROOT; $mutex.ReleaseMutex(); $mutex.Dispose()',
      ], { env: { ...process.env, TEST_HELPERS: helpers, TEST_LOCK_ROOT: lockRoot } })
      await expect(contender).rejects.toThrow('already in progress')
    } finally {
      await writeFile(release, 'release')
      await holderExited
    }
  })

  it('preserves paths with spaces through the hidden PowerShell host', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh managed host '))
    roots.push(root)
    const fixture = join(root, 'runtime with spaces.mjs')
    const ready = join(root, 'ready')
    const disposed = join(root, 'disposed')
    const shutdown = join(root, 'shutdown marker')
    const stdout = join(root, 'stdout log.txt')
    const stderr = join(root, 'stderr log.txt')
    await writeFile(fixture, [
      'import { writeFileSync } from \'node:fs\'',
      'writeFileSync(process.env.TEST_READY, JSON.stringify(process.argv.slice(1)))',
      'console.log(\'host-ready\')',
      'process.on(\'SIGTERM\', () => { writeFileSync(process.env.TEST_DISPOSED, \'disposed\'); process.exit(0) })',
      'setInterval(() => {}, 1000)',
    ].join('\n'))
    const host = resolve('scripts/windows/personal-runtime/ManagedWebHost.ps1')
    const launcher = resolve('scripts/windows/personal-runtime/ManagedWebLauncher.mjs')
    const child = spawn('pwsh.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-File', host,
      '-NodePath', process.execPath,
      '-LauncherPath', launcher,
      '-RuntimeBin', fixture,
      '-WebHost', '127.0.0.1',
      '-WebPort', '30123',
      '-StdoutPath', stdout,
      '-StderrPath', stderr,
    ], {
      cwd: root,
      env: {
        ...process.env,
        DSH_MANAGED_SHUTDOWN_FILE: shutdown,
        TEST_READY: ready,
        TEST_DISPOSED: disposed,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const exited = waitForExit(child)
    try {
      await waitForFile(ready)
      expect(JSON.parse(await readFile(ready, 'utf8'))).toEqual([
        fixture, 'web', '--host', '127.0.0.1', '--port', '30123',
      ])
      await writeFile(shutdown, 'stop')
      await expect(exited).resolves.toEqual({ code: 0, signal: null })
      expect(await readFile(disposed, 'utf8')).toBe('disposed')
      expect(await readFile(stdout, 'utf8')).toContain('host-ready')
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill()
    }
  })

  it('hardens manager, install, and custom home trees before registration', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-runtime-acl-'))
    roots.push(root)
    const managerRoot = join(root, 'DeepSeekHarness')
    const installRoot = join(root, 'install')
    const workspacePath = join(root, 'workspace')
    const dshHome = join(root, 'custom home')
    await Promise.all([mkdir(managerRoot), mkdir(installRoot), mkdir(workspacePath)])
    await writeFile(join(installRoot, 'existing artifact.txt'), 'artifact')
    await writeFile(join(managerRoot, 'config.json'), JSON.stringify({
      schemaVersion: 1,
      repoPath: resolve('.'),
      installRoot,
      workspacePath,
      dshHome,
      nodePath: process.execPath,
      pwshPath: 'pwsh.exe',
      corepackPath: process.execPath,
      webHost: '127.0.0.1',
      webPort: 3080,
    }))
    const manager = resolve('scripts/windows/personal-runtime/PersonalRuntime.ps1')

    const { stdout } = await execFileAsync('pwsh.exe', [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-File', manager, 'secure-paths',
    ], { env: { ...process.env, LOCALAPPDATA: root } })

    expect(stdout).toContain('Hardened manager, install, and DSH_HOME ACLs.')
  })

  it('uses the configured custom home for direct dsh invocations', async () => {
    const root = await mkdtemp(join(tmpdir(), 'dsh-custom-home-'))
    roots.push(root)
    const managerRoot = join(root, 'DeepSeekHarness')
    const installRoot = join(root, 'install')
    const workspacePath = join(root, 'workspace')
    const dshHome = join(root, 'configured home')
    const output = join(root, 'observed home.txt')
    const commit = 'a'.repeat(40)
    const releaseRoot = join(installRoot, 'releases', commit)
    const binRelativePath = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
    const packageRelativePath = 'node_modules/@deepseek-ai/dsh/package.json'
    const binSource = "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.TEST_OUTPUT, process.env.DSH_HOME)\n"
    const packageSource = '{"type":"module"}\n'
    await Promise.all([
      mkdir(managerRoot, { recursive: true }),
      mkdir(workspacePath, { recursive: true }),
      mkdir(join(releaseRoot, 'node_modules/@deepseek-ai/dsh/lib'), { recursive: true }),
    ])
    await writeFile(join(releaseRoot, binRelativePath), binSource)
    await writeFile(join(releaseRoot, packageRelativePath), packageSource)
    const hash = (value: string): string => createHash('sha256').update(value).digest('hex')
    const provenance = {
      schemaVersion: 1,
      personalCommit: commit,
      upstreamBaseCommit: 'b'.repeat(40),
      sourceBranch: 'personal',
      sourceState: 'personal-clean',
      lockfileSha256: 'c'.repeat(64),
      builtAt: '2026-08-20T00:00:00.000Z',
      packageManager: 'pnpm@11.7.0',
      nodeVersion: process.version,
      binRelativePath,
      artifacts: [
        { path: binRelativePath, size: Buffer.byteLength(binSource), sha256: hash(binSource) },
        { path: packageRelativePath, size: Buffer.byteLength(packageSource), sha256: hash(packageSource) },
      ],
    }
    const provenanceSource = `${JSON.stringify(provenance, null, 2)}\n`
    await writeFile(join(releaseRoot, 'provenance.json'), provenanceSource)
    await writeFile(join(installRoot, 'current.json'), JSON.stringify({
      schemaVersion: 1,
      release: commit,
      releasePath: `releases/${commit}`,
      binRelativePath,
      provenanceRelativePath: 'provenance.json',
      provenanceSha256: hash(provenanceSource),
    }))
    await writeFile(join(managerRoot, 'config.json'), JSON.stringify({
      schemaVersion: 1,
      repoPath: resolve('.'),
      installRoot,
      workspacePath,
      dshHome,
      nodePath: process.execPath,
      pwshPath: 'pwsh.exe',
      corepackPath: process.execPath,
      webHost: '127.0.0.1',
      webPort: 3080,
    }))
    const manager = resolve('scripts/windows/personal-runtime/PersonalRuntime.ps1')

    await execFileAsync('pwsh.exe', ['-NoLogo', '-NoProfile', '-NonInteractive', '-File', manager, 'dsh'], {
      env: { ...process.env, LOCALAPPDATA: root, DSH_HOME: join(root, 'wrong home'), TEST_OUTPUT: output },
    })

    expect(await readFile(output, 'utf8')).toBe(dshHome)
  })
})

async function waitForFile(path: string): Promise<void> {
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    try {
      await readFile(path)
      return
    } catch {}
    await new Promise(resolvePromise => setTimeout(resolvePromise, 25))
  }
  throw new Error(`timed out waiting for ${path}`)
}

async function waitForExit(child: ReturnType<typeof spawn>): Promise<{ code: number | null; signal: NodeJS.Signals | null }> {
  return await new Promise((resolvePromise, reject) => {
    const timeout = setTimeout(() => { reject(new Error('managed launcher did not exit')) }, 5000)
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      clearTimeout(timeout)
      resolvePromise({ code, signal })
    })
  })
}
