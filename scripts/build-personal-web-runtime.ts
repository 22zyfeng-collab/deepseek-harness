/** Build, verify, activate, or roll back the portable personal Web runtime. */

import type { ChildProcessByStdio } from 'node:child_process'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Readable } from 'node:stream'
import { parseArgs } from 'node:util'
import {
  collectRuntimeArtifacts,
  createRuntimePointer,
  materializeRuntimeLinks,
  PERSONAL_WEB_RUNTIME_BIN,
  pointerForInstalledRelease,
  publishRuntimePointer,
  readRuntimePointer,
  resolveRuntimeBin,
  restoreLegacyDeployHoists,
  rollbackRuntimePointer,
  sha256File,
  verifyRuntimeArtifacts,
  verifyRuntimeRelease,
  type RuntimePointer,
  type RuntimeProvenance,
} from './personal-web-runtime.ts'

const sourceRepoRoot = resolve(import.meta.dirname, '..')
const repoRoot = resolve(process.env.DSH_TRUSTED_BUILD_ROOT ?? sourceRepoRoot)
const DEPLOY_ROOT_NAME = 'dsh-personal-web-runtime'
const DEPLOY_MANIFEST = 'apps/web-runtime/package.json'
const DEPLOY_SOURCE_NODE_MODULES = 'apps/web-runtime/node_modules'
const FRONTEND_INDEX = 'node_modules/@deepseek-ai/dsh-web-frontend/dist/index.html'
const PNPM_VERSION = '11.7.0'
const PNPM_SPEC = `pnpm@${PNPM_VERSION}` as const
const COREPACK_COMMAND = process.platform === 'win32'
  ? [process.execPath, resolve(dirname(process.execPath), 'node_modules/corepack/dist/corepack.js')]
  : ['corepack']
const DEFAULT_WINDOWS_INSTALL_ROOT = 'D:\\apps\\deepseek-harness'
const SMOKE_TIMEOUT_MS = 90_000

type RuntimeSmokeProcess = ChildProcessByStdio<null, Readable, Readable>

type Command = 'build' | 'verify' | 'activate' | 'rollback'

interface CliOptions {
  command: Command
  installRoot: string
  release?: string
  development: boolean
  skipBuild: boolean
  noActivate: boolean
}

interface SourceIdentity {
  personalCommit: string
  upstreamBaseCommit: string
  sourceBranch: string
  sourceState: RuntimeProvenance['sourceState']
}

async function main(): Promise<void> {
  const options = parseCli(process.argv.slice(2))
  switch (options.command) {
    case 'build':
      await buildRuntime(options)
      return
    case 'verify':
      await verifyCommand(options)
      return
    case 'activate':
      await activateCommand(options)
      return
    case 'rollback':
      await rollbackCommand(options)
      return
    default:
      options.command satisfies never
  }
}

function parseCli(argv: string[]): CliOptions {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      'install-root': { type: 'string' },
      'release': { type: 'string' },
      'development': { type: 'boolean', default: false },
      'skip-build': { type: 'boolean', default: false },
      'no-activate': { type: 'boolean', default: false },
      'help': { type: 'boolean', default: false },
    },
  })
  if (parsed.values.help) {
    console.log(usage())
    process.exit(0)
  }
  const [commandValue, ...extra] = parsed.positionals
  if (extra.length > 0 || !isCommand(commandValue)) {
    throw new Error(`personal-web-runtime: expected one command (build, verify, activate, rollback)\n\n${usage()}`)
  }
  const explicitInstallRoot = parsed.values['install-root']
  if (explicitInstallRoot === undefined && process.platform !== 'win32') {
    throw new Error('personal-web-runtime: --install-root is required outside Windows')
  }
  if (parsed.values.development && explicitInstallRoot === undefined) {
    throw new Error('personal-web-runtime: --development requires an explicit --install-root')
  }
  const installRoot = resolve(explicitInstallRoot ?? DEFAULT_WINDOWS_INSTALL_ROOT)
  assertInstallRoot(installRoot)
  if (commandValue === 'activate' && parsed.values.release === undefined) {
    throw new Error('personal-web-runtime: activate requires --release <full-commit>')
  }
  if (commandValue === 'rollback' && parsed.values.release !== undefined) {
    throw new Error('personal-web-runtime: rollback does not accept --release')
  }
  if (commandValue !== 'build' && (parsed.values['skip-build'] || parsed.values['no-activate'])) {
    throw new Error('personal-web-runtime: --skip-build and --no-activate are build-only options')
  }
  if (parsed.values['skip-build'] && !parsed.values.development) {
    throw new Error('personal-web-runtime: --skip-build is allowed only with --development')
  }
  return {
    command: commandValue,
    installRoot,
    ...(parsed.values.release === undefined ? {} : { release: parsed.values.release }),
    development: parsed.values.development,
    skipBuild: parsed.values['skip-build'],
    noActivate: parsed.values['no-activate'],
  }
}

function usage(): string {
  return [
    'Usage: pnpm exec tsx scripts/build-personal-web-runtime.ts <command> [options]',
    '',
    'Commands:',
    '  build       build, deploy, verify, smoke, and activate a release',
    '  verify      verify current, or --release <sha>, and print its stable bin path',
    '  activate    verify and smoke --release <sha>, then rotate current/previous',
    '  rollback    verify and smoke previous, then swap current/previous',
    '',
    'Options:',
    `  --install-root <path>  default on Windows: ${DEFAULT_WINDOWS_INSTALL_ROOT}`,
    '  --release <sha>        full commit for verify or activate',
    '  --no-activate          build the verified release without changing current.json',
    '  --development          allow a dirty/non-personal source; requires explicit install root',
    '  --skip-build           reuse existing lib/dist artifacts; development only',
  ].join('\n')
}

async function buildRuntime(options: CliOptions): Promise<void> {
  const source = await readSourceIdentity(options.development)
  if (!options.development && process.platform === 'win32' && process.env.DSH_TRUSTED_BUILD_ROOT === undefined) {
    await delegateProductionBuild(options, source.personalCommit)
    return
  }
  await assertPinnedPnpm()
  const storeDir = process.env.DSH_TRUSTED_BUILD_ROOT === undefined
    ? undefined
    : join(repoRoot, '.pnpm-store')
  const installArgs = ['install', '--frozen-lockfile', ...(storeDir === undefined ? [] : ['--store-dir', storeDir])]
  await runInherited('install', pnpmCommand(installArgs))
  await runInherited('runtime closure', pnpmCommand([
    'exec',
    'tsx',
    'scripts/verify-runtime-closure.ts',
    '--manifest',
    DEPLOY_MANIFEST,
  ]))
  if (options.skipBuild) {
    console.log('personal-web-runtime: reusing existing build artifacts (--skip-build --development)')
  } else {
    await runInherited('build', pnpmCommand(['run', 'build']))
  }
  const existing = await installedPointerIfPresent(options.installRoot, source.personalCommit)
  if (existing !== undefined) {
    await verifyAndSmoke(options.installRoot, existing)
    if (!options.noActivate) await activateVerified(options, existing)
    printRelease(options.installRoot, existing, options.noActivate)
    return
  }

  const staging = join(options.installRoot, '.staging', `${source.personalCommit}-${process.pid}-${randomUUID()}`)
  const releaseRoot = join(options.installRoot, 'releases', source.personalCommit)
  await mkdir(join(options.installRoot, '.staging'), { recursive: true })
  await mkdir(join(options.installRoot, 'releases'), { recursive: true })
  try {
    await runInherited('deploy', pnpmCommand([
      '--filter',
      DEPLOY_ROOT_NAME,
      'deploy',
      '--legacy',
      '--prod',
      '--config.node-linker=hoisted',
      '--config.package-import-method=copy',
      '--config.auto-install-peers=false',
      '--config.link-workspace-packages=true',
      ...(storeDir === undefined ? [] : ['--store-dir', storeDir]),
      staging,
    ]))
    const restored = await restoreLegacyDeployHoists(staging, resolve(repoRoot, DEPLOY_SOURCE_NODE_MODULES))
    if (restored.length > 0) console.log(`personal-web-runtime: restored legacy deploy hoists: ${restored.join(', ')}`)
    await materializeRuntimeLinks(staging)
    assertRuntimeEntrypoints(staging)
    const artifacts = await collectRuntimeArtifacts(staging)
    const provenance: RuntimeProvenance = {
      schemaVersion: 1,
      ...source,
      lockfileSha256: await sha256File(join(repoRoot, 'pnpm-lock.yaml')),
      builtAt: new Date().toISOString(),
      packageManager: PNPM_SPEC,
      nodeVersion: process.version,
      binRelativePath: PERSONAL_WEB_RUNTIME_BIN,
      artifacts,
    }
    const provenancePath = join(staging, 'provenance.json')
    await writeFile(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`)
    await verifyRuntimeArtifacts(staging, provenance.artifacts)
    const pointer = createRuntimePointer(source.personalCommit, await sha256File(provenancePath))
    if (existsSync(releaseRoot)) {
      throw new Error(`personal-web-runtime: immutable release already exists: ${releaseRoot}`)
    }
    await rename(staging, releaseRoot)
    await verifyAndSmoke(options.installRoot, pointer)
    if (!options.noActivate) await activateVerified(options, pointer)
    printRelease(options.installRoot, pointer, options.noActivate)
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function delegateProductionBuild(options: CliOptions, expectedCommit: string): Promise<void> {
  const trustedRoot = join(options.installRoot, '.trusted-build', `${process.pid}-${randomUUID()}`)
  const protectScript = resolve(sourceRepoRoot, 'scripts/windows/personal-runtime/Protect-TrustedBuildRoot.ps1')
  const pwsh = process.env.ComSpec === undefined ? 'pwsh' : 'pwsh.exe'
  await runCommandWithCwd('prepare protected install root', [
    pwsh,
    '-NoLogo',
    '-NoProfile',
    '-NonInteractive',
    '-ExecutionPolicy',
    'Bypass',
    '-File',
    protectScript,
    '-Path',
    options.installRoot,
    '-RootOnly',
  ], sourceRepoRoot)
  await mkdir(trustedRoot, { recursive: true })
  try {
    await runCommandWithCwd('clone trusted source', [
      'git',
      'clone',
      '--no-hardlinks',
      '--branch',
      'personal',
      'https://github.com/22zyfeng-collab/deepseek-harness.git',
      trustedRoot,
    ], sourceRepoRoot)
    await runCommandWithCwd('protect trusted source', [
      pwsh,
      '-NoLogo',
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      protectScript,
      '-Path',
      trustedRoot,
    ], sourceRepoRoot)
    await runCommandWithCwd('set trusted origin', [
      'git', '-C', trustedRoot, 'remote', 'set-url', 'origin', 'https://github.com/22zyfeng-collab/deepseek-harness.git',
    ], sourceRepoRoot)
    await runCommandWithCwd('add trusted upstream', [
      'git', '-C', trustedRoot, 'remote', 'add', 'upstream', 'https://github.com/deepseek-ai/deepseek-harness.git',
    ], sourceRepoRoot)
    await runCommandWithCwd('checkout trusted personal branch', [
      'git', '-C', trustedRoot, 'checkout', '-B', 'personal', 'HEAD',
    ], sourceRepoRoot)
    const tsxModule = resolve(sourceRepoRoot, 'node_modules/tsx/dist/cli.mjs')
    const scriptPath = resolve(sourceRepoRoot, 'scripts/build-personal-web-runtime.ts')
    const childArgs = [
      tsxModule,
      scriptPath,
      'build',
      '--install-root',
      options.installRoot,
      ...(options.noActivate ? ['--no-activate'] : []),
    ]
    await runCommandWithCwd('build in protected checkout', [process.execPath, ...childArgs], trustedRoot, {
      DSH_TRUSTED_BUILD_ROOT: trustedRoot,
      DSH_EXPECTED_PERSONAL_COMMIT: expectedCommit,
    })
  } finally {
    await rm(trustedRoot, { recursive: true, force: true })
  }
}

async function verifyCommand(options: CliOptions): Promise<void> {
  const pointer = options.release === undefined
    ? await readRuntimePointer(options.installRoot)
    : await pointerForInstalledRelease(options.installRoot, options.release)
  const provenance = await verifyRuntimeRelease(options.installRoot, pointer)
  console.log(`personal-web-runtime: verified ${pointer.release} (${provenance.artifacts.length} artifacts)`)
  console.log(`personal-web-runtime: bin: ${resolveRuntimeBin(options.installRoot, pointer)}`)
}

async function activateCommand(options: CliOptions): Promise<void> {
  const release = requiredRelease(options)
  const pointer = await pointerForInstalledRelease(options.installRoot, release)
  await verifyAndSmoke(options.installRoot, pointer)
  await activateVerified(options, pointer)
  printRelease(options.installRoot, pointer, false)
}

async function rollbackCommand(options: CliOptions): Promise<void> {
  const previous = await readRuntimePointer(options.installRoot, 'previous.json')
  const provenance = await verifyRuntimeRelease(options.installRoot, previous)
  assertActivatable(provenance, options.development)
  await smokeRuntime(resolveRuntimeBin(options.installRoot, previous))
  reportCleanup(await rollbackRuntimePointer(options.installRoot))
  const current = await readRuntimePointer(options.installRoot)
  console.log(`personal-web-runtime: rolled back current to ${current.release}`)
  console.log(`personal-web-runtime: bin: ${resolveRuntimeBin(options.installRoot, current)}`)
}

async function activateVerified(options: CliOptions, pointer: RuntimePointer): Promise<void> {
  const provenance = await verifyRuntimeRelease(options.installRoot, pointer)
  assertActivatable(provenance, options.development)
  reportCleanup(await publishRuntimePointer(options.installRoot, pointer))
}

async function verifyAndSmoke(installRoot: string, pointer: RuntimePointer): Promise<void> {
  await verifyRuntimeRelease(installRoot, pointer)
  await smokeRuntime(resolveRuntimeBin(installRoot, pointer))
}

async function smokeRuntime(bin: string): Promise<void> {
  const smokeRoot = join(tmpdir(), `dsh-personal-web-smoke-${process.pid}-${randomUUID()}`)
  await mkdir(smokeRoot, { recursive: true })
  const child = spawn(process.execPath, [bin, 'web', '--host', '127.0.0.1', '--port', '0'], {
    cwd: smokeRoot,
    env: {
      ...process.env,
      DEEPSEEK_API_KEY: 'keyless-runtime-smoke-no-call',
      DSH_HOME: join(smokeRoot, '.dsh'),
      DSH_AGENTS_HOME: join(smokeRoot, '.agents'),
      DSH_CWD: smokeRoot,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  try {
    const url = await waitForReadyUrl(child)
    const page = await fetch(url)
    const html = await page.text()
    if (!page.ok || !html.includes('<title>DeepSeek Harness</title>')) {
      throw new Error(`personal-web-runtime: frontend smoke failed at ${url}: HTTP ${page.status}`)
    }
    const api = await fetch(`${url}/api/session.list`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        type: 'client-request',
        rpcId: 'personal-runtime-smoke',
        method: 'session.list',
        payload: {},
      }),
    })
    const apiBody: unknown = await api.json()
    if (!api.ok || !isSuccessfulRpc(apiBody)) {
      throw new Error(`personal-web-runtime: Web API smoke failed at ${url}/api/session.list: HTTP ${api.status}`)
    }
    console.log(`personal-web-runtime: smoke passed: ${url} and session.list`)
  } finally {
    await stopChild(child)
    await rm(smokeRoot, { recursive: true, force: true })
  }
}

async function waitForReadyUrl(child: RuntimeSmokeProcess): Promise<string> {
  return await new Promise((resolveReady, reject) => {
    let output = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`personal-web-runtime: Web smoke timed out; output:\n${output}`))
    }, SMOKE_TIMEOUT_MS)
    const consume = (chunk: Buffer): void => {
      output = `${output}${chunk.toString()}`.slice(-200_000)
      const match = /dsh web: (http:\/\/127\.0\.0\.1:\d+)/u.exec(output)
      if (settled || match?.[1] === undefined) return
      settled = true
      clearTimeout(timer)
      resolveReady(match[1])
    }
    child.stdout.on('data', consume)
    child.stderr.on('data', consume)
    child.once('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(`personal-web-runtime: Web smoke failed to spawn: ${error.message}`))
    })
    child.once('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(new Error(
        `personal-web-runtime: Web smoke exited before readiness (${code === null ? `signal ${String(signal)}` : `code ${String(code)}`}):\n${output}`,
      ))
    })
  })
}

async function stopChild(child: RuntimeSmokeProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return
  const closed = new Promise<void>((resolveClosed) => {
    child.once('close', () => { resolveClosed() })
  })
  child.kill('SIGTERM')
  const graceful = await Promise.race([
    closed.then(() => true),
    new Promise<false>((resolveTimeout) => {
      setTimeout(() => { resolveTimeout(false) }, 10_000)
    }),
  ])
  if (!graceful) {
    child.kill('SIGKILL')
    await closed
  }
}

async function readSourceIdentity(development: boolean): Promise<SourceIdentity> {
  const personalCommit = await capture('git', ['rev-parse', 'HEAD'])
  const sourceBranch = await capture('git', ['branch', '--show-current'])
  const status = await capture('git', ['status', '--porcelain=v1', '--untracked-files=all'], true)
  if (!development) {
    if (sourceBranch !== 'personal') {
      throw new Error(`personal-web-runtime: production build requires branch personal, got ${JSON.stringify(sourceBranch)}`)
    }
    if (status !== '') throw new Error('personal-web-runtime: production build requires a clean worktree')
    await assertRemoteUrl('origin', 'https://github.com/22zyfeng-collab/deepseek-harness')
    await assertRemoteUrl('upstream', 'https://github.com/deepseek-ai/deepseek-harness')
    await capture('git', ['fetch', '--prune', 'origin', 'refs/heads/personal:refs/remotes/origin/personal'], true)
    await capture('git', ['fetch', '--prune', 'upstream', 'refs/heads/master:refs/remotes/upstream/master'], true)
    const remoteCommit = await capture('git', ['rev-parse', 'origin/personal'])
    if (remoteCommit !== personalCommit) {
      throw new Error('personal-web-runtime: production build requires HEAD to equal origin/personal')
    }
    const expectedCommit = process.env.DSH_EXPECTED_PERSONAL_COMMIT
    if (expectedCommit !== undefined && expectedCommit !== personalCommit) {
      throw new Error(`personal-web-runtime: trusted checkout changed from expected ${expectedCommit} to ${personalCommit}`)
    }
  }
  const upstreamBaseCommit = await capture('git', ['merge-base', 'HEAD', 'upstream/master'])
  return {
    personalCommit,
    upstreamBaseCommit,
    sourceBranch,
    sourceState: development ? 'development' : 'personal-clean',
  }
}

async function assertRemoteUrl(remote: 'origin' | 'upstream', expected: string): Promise<void> {
  const actual = (await capture('git', ['remote', 'get-url', remote])).replace(/\.git\/?$/u, '').replace(/\/$/u, '')
  if (actual !== expected) {
    throw new Error(`personal-web-runtime: ${remote} must be ${expected}, got ${actual}`)
  }
}

async function assertPinnedPnpm(): Promise<void> {
  const [executable, ...args] = pnpmCommand(['--version'])
  if (executable === undefined) throw new Error('personal-web-runtime: Corepack command is empty')
  const version = await capture(executable, args)
  if (version !== PNPM_VERSION) {
    throw new Error(`personal-web-runtime: expected ${PNPM_SPEC}, got pnpm ${version}`)
  }
}

function pnpmCommand(args: string[]): string[] {
  return [...COREPACK_COMMAND, PNPM_SPEC, ...args]
}

function assertRuntimeEntrypoints(staging: string): void {
  for (const path of [PERSONAL_WEB_RUNTIME_BIN, FRONTEND_INDEX]) {
    if (!existsSync(join(staging, ...path.split('/')))) {
      throw new Error(`personal-web-runtime: deployed runtime is missing ${path}`)
    }
  }
}

async function installedPointerIfPresent(
  installRoot: string,
  release: string,
): Promise<RuntimePointer | undefined> {
  const path = join(installRoot, 'releases', release, 'provenance.json')
  if (!existsSync(path)) return undefined
  return await pointerForInstalledRelease(installRoot, release)
}

function assertActivatable(provenance: RuntimeProvenance, development: boolean): void {
  if (provenance.sourceState === 'development' && !development) {
    throw new Error('personal-web-runtime: activating a development release requires --development')
  }
}

function printRelease(installRoot: string, pointer: RuntimePointer, noActivate: boolean): void {
  console.log(`personal-web-runtime: release: ${pointer.release}`)
  console.log(`personal-web-runtime: bin: ${resolveRuntimeBin(installRoot, pointer)}`)
  console.log(`personal-web-runtime: ${noActivate ? 'not activated (--no-activate)' : 'current pointer activated'}`)
}

function reportCleanup(cleanup: { removed: string[]; warnings: string[] }): void {
  if (cleanup.removed.length > 0) {
    console.log(`personal-web-runtime: pruned releases: ${cleanup.removed.join(', ')}`)
  }
  for (const warning of cleanup.warnings) console.warn(`personal-web-runtime: ${warning}`)
}

function requiredRelease(options: CliOptions): string {
  if (options.release === undefined) throw new Error('personal-web-runtime: missing required release')
  return options.release
}

function assertInstallRoot(installRoot: string): void {
  if (!isAbsolute(installRoot)) throw new Error('personal-web-runtime: install root must be absolute')
  const repoRelation = relative(repoRoot, installRoot)
  const installRelation = relative(installRoot, repoRoot)
  const trustedBuildRoot = process.env.DSH_TRUSTED_BUILD_ROOT
  const isTrustedCheckout = trustedBuildRoot !== undefined && resolve(trustedBuildRoot) === repoRoot
  const isTrustedCheckoutUnderInstallRoot = isTrustedCheckout &&
    installRelation.startsWith(`.trusted-build${sep}`) &&
    repoRelation.startsWith(`..${sep}`)
  const isOrdinaryExternalInstallRoot = repoRelation !== '' &&
    repoRelation.startsWith(`..${sep}`) &&
    installRelation.startsWith(`..${sep}`)
  if (!isTrustedCheckoutUnderInstallRoot && !isOrdinaryExternalInstallRoot) {
    throw new Error(`personal-web-runtime: install root must be outside the repository: ${installRoot}`)
  }
}

function isCommand(value: string | undefined): value is Command {
  return value === 'build' || value === 'verify' || value === 'activate' || value === 'rollback'
}

function isSuccessfulRpc(value: unknown): boolean {
  if (!isRecord(value) || !isRecord(value.result)) return false
  return value.result.ok === true
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

async function capture(command: string, args: string[], allowEmpty = false): Promise<string> {
  return await new Promise((resolveOutput, reject) => {
    const child = spawn(command, args, { cwd: repoRoot, env: process.env, stdio: ['ignore', 'pipe', 'pipe'] })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString() })
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString() })
    child.once('error', (error) => {
      reject(new Error(`personal-web-runtime: failed to spawn ${command}: ${error.message}`))
    })
    child.once('exit', (code, signal) => {
      if (code !== 0) {
        reject(new Error(
          `personal-web-runtime: ${formatCommand(command, args)} failed (${code === null ? `signal ${String(signal)}` : `code ${String(code)}`}): ${stderr.trim()}`,
        ))
        return
      }
      const value = stdout.trim()
      if (!allowEmpty && value === '') {
        reject(new Error(`personal-web-runtime: ${formatCommand(command, args)} returned empty output`))
        return
      }
      resolveOutput(value)
    })
  })
}

async function runInherited(label: string, command: string[]): Promise<void> {
  const [executable, ...args] = command
  if (executable === undefined) throw new Error(`personal-web-runtime: ${label} has no executable`)
  console.log(`personal-web-runtime: ${label}: ${formatCommand(executable, args)}`)
  await new Promise<void>((resolveDone, reject) => {
    const child = spawn(executable, args, {
      cwd: repoRoot,
      env: { ...process.env, CI: 'true' },
      stdio: 'inherit',
    })
    child.once('error', (error) => {
      reject(new Error(`personal-web-runtime: ${label} failed to spawn: ${error.message}`))
    })
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolveDone()
        return
      }
      reject(new Error(
        `personal-web-runtime: ${label} failed (${code === null ? `signal ${String(signal)}` : `code ${String(code)}`})`,
      ))
    })
  })
}

async function runCommandWithCwd(
  label: string,
  command: string[],
  cwd: string,
  extraEnv: Record<string, string> = {},
): Promise<void> {
  const [executable, ...args] = command
  if (executable === undefined) throw new Error(`personal-web-runtime: ${label} has no executable`)
  console.log(`personal-web-runtime: ${label}: ${formatCommand(executable, args)}`)
  await new Promise<void>((resolveDone, reject) => {
    const child = spawn(executable, args, {
      cwd,
      env: { ...process.env, ...extraEnv },
      stdio: 'inherit',
    })
    child.once('error', (error) => {
      reject(new Error(`personal-web-runtime: ${label} failed to spawn: ${error.message}`))
    })
    child.once('exit', (code, signal) => {
      if (code === 0) {
        resolveDone()
        return
      }
      reject(new Error(
        `personal-web-runtime: ${label} failed (${code === null ? `signal ${String(signal)}` : `code ${String(code)}`})`,
      ))
    })
  })
}

function formatCommand(command: string, args: string[]): string {
  return [command, ...args].map(part => (/\s/u.test(part) ? JSON.stringify(part) : part)).join(' ')
}

await main()
