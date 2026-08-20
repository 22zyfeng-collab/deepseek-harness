/** Portable Web-runtime provenance, verification, and current-version pointers. */

import { createHash, randomUUID } from 'node:crypto'
import { createReadStream } from 'node:fs'
import {
  cp,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Pointer and provenance format version. */
export const PERSONAL_WEB_RUNTIME_SCHEMA_VERSION = 1
/** Runtime-relative entry consumed by Windows launchers. */
export const PERSONAL_WEB_RUNTIME_BIN = 'node_modules/@deepseek-ai/dsh/lib/bin.js'
/** Runtime-relative provenance document. */
export const PERSONAL_WEB_RUNTIME_PROVENANCE = 'provenance.json'
/** Crash-recovery journal for the current/previous pointer pair. */
export const PERSONAL_WEB_RUNTIME_TRANSACTION = 'pointer-transition.json'

/** One immutable runtime file recorded in provenance. */
export interface RuntimeArtifact {
  /** Forward-slash path relative to the release directory. */
  path: string
  /** File size in bytes. */
  size: number
  /** Lowercase SHA-256 digest. */
  sha256: string
}

/** Build identity and complete immutable-file inventory. */
export interface RuntimeProvenance {
  schemaVersion: 1
  personalCommit: string
  upstreamBaseCommit: string
  sourceBranch: string
  sourceState: 'personal-clean' | 'development'
  lockfileSha256: string
  builtAt: string
  packageManager: 'pnpm@11.7.0'
  nodeVersion: string
  binRelativePath: typeof PERSONAL_WEB_RUNTIME_BIN
  artifacts: RuntimeArtifact[]
}

/** Stable relative pointer read by launchers without following filesystem links. */
export interface RuntimePointer {
  schemaVersion: 1
  release: string
  releasePath: string
  binRelativePath: typeof PERSONAL_WEB_RUNTIME_BIN
  provenanceRelativePath: typeof PERSONAL_WEB_RUNTIME_PROVENANCE
  provenanceSha256: string
}

interface PointerTransaction {
  schemaVersion: 1
  current: RuntimePointer
  previous: RuntimePointer | null
}

/** Result of pruning commit-named releases after a pointer transition. */
export interface ReleaseCleanup {
  /** Commit directory names removed because neither pointer references them. */
  removed: string[]
  /** Entries retained because their name or filesystem type is not deletion-safe. */
  warnings: string[]
}

/**
 * Hash one file without loading the artifact into memory.
 * @param path - absolute file path.
 * @returns lowercase SHA-256 digest.
 */
export async function sha256File(path: string): Promise<string> {
  const hash = createHash('sha256')
  await new Promise<void>((resolvePromise, reject) => {
    const stream = createReadStream(path)
    stream.on('data', chunk => hash.update(chunk))
    stream.once('error', reject)
    stream.once('end', resolvePromise)
  })
  return hash.digest('hex')
}

/**
 * Build a complete sorted file inventory and reject symbolic links or junctions.
 * @param releaseRoot - release directory to inventory.
 * @param excluded - release-relative paths omitted from the inventory.
 * @returns sorted artifact records.
 */
export async function collectRuntimeArtifacts(
  releaseRoot: string,
  excluded: ReadonlySet<string> = new Set([PERSONAL_WEB_RUNTIME_PROVENANCE]),
): Promise<RuntimeArtifact[]> {
  await assertOrdinaryDirectory(releaseRoot)
  const files: string[] = []
  await walkRelease(releaseRoot, releaseRoot, files)
  const artifacts: RuntimeArtifact[] = []
  for (const path of files.sort()) {
    const relativePath = toPortablePath(relative(releaseRoot, path))
    if (excluded.has(relativePath)) continue
    const metadata = await stat(path)
    artifacts.push({ path: relativePath, size: metadata.size, sha256: await sha256File(path) })
  }
  return artifacts
}

/**
 * Verify that a release contains exactly the provenance inventory and no links.
 * @param releaseRoot - immutable release directory.
 * @param expected - provenance artifact inventory.
 */
export async function verifyRuntimeArtifacts(
  releaseRoot: string,
  expected: readonly RuntimeArtifact[],
): Promise<void> {
  const actual = await collectRuntimeArtifacts(releaseRoot)
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`personal-web-runtime: artifact inventory mismatch in ${releaseRoot}`)
  }
}

/**
 * Create a launcher pointer after provenance has been written.
 * @param release - full Git commit used as release directory name.
 * @param provenanceSha256 - digest of the release's provenance document.
 * @returns validated relative pointer.
 */
export function createRuntimePointer(release: string, provenanceSha256: string): RuntimePointer {
  assertCommit(release, 'release')
  assertSha256(provenanceSha256, 'provenanceSha256')
  return {
    schemaVersion: PERSONAL_WEB_RUNTIME_SCHEMA_VERSION,
    release,
    releasePath: `releases/${release}`,
    binRelativePath: PERSONAL_WEB_RUNTIME_BIN,
    provenanceRelativePath: PERSONAL_WEB_RUNTIME_PROVENANCE,
    provenanceSha256,
  }
}

/**
 * Read and validate a launcher pointer.
 * @param installRoot - directory containing pointer files and releases/.
 * @param name - current.json or previous.json.
 * @returns validated pointer.
 */
export async function readRuntimePointer(
  installRoot: string,
  name: 'current.json' | 'previous.json' = 'current.json',
): Promise<RuntimePointer> {
  await recoverRuntimePointerTransaction(installRoot)
  const value: unknown = JSON.parse(await readFile(join(installRoot, name), 'utf8'))
  return validateRuntimePointer(value, name)
}

/**
 * Resolve a pointer's entry while proving it remains inside the install root.
 * @param installRoot - directory containing releases/.
 * @param pointer - validated runtime pointer.
 * @returns absolute Node entry path.
 */
export function resolveRuntimeBin(installRoot: string, pointer: RuntimePointer): string {
  const releaseRoot = resolveInside(installRoot, pointer.releasePath)
  return resolveInside(releaseRoot, pointer.binRelativePath)
}

/**
 * Verify pointer, provenance digest, identity, entry, and complete artifact inventory.
 * @param installRoot - directory containing releases/.
 * @param pointer - release pointer to verify.
 * @returns parsed provenance.
 */
export async function verifyRuntimeRelease(
  installRoot: string,
  pointer: RuntimePointer,
): Promise<RuntimeProvenance> {
  const releaseRoot = resolveInside(installRoot, pointer.releasePath)
  await assertRuntimePathChain(installRoot, releaseRoot)
  const provenancePath = resolveInside(releaseRoot, pointer.provenanceRelativePath)
  if (await sha256File(provenancePath) !== pointer.provenanceSha256) {
    throw new Error(`personal-web-runtime: provenance digest mismatch for ${pointer.release}`)
  }
  const value: unknown = JSON.parse(await readFile(provenancePath, 'utf8'))
  const provenance = validateRuntimeProvenance(value)
  if (provenance.personalCommit !== pointer.release) {
    throw new Error(
      `personal-web-runtime: pointer release ${pointer.release} does not match provenance ${provenance.personalCommit}`,
    )
  }
  const binMetadata = await lstat(resolveRuntimeBin(installRoot, pointer))
  if (!binMetadata.isFile()) throw new Error(`personal-web-runtime: runtime bin is not a file for ${pointer.release}`)
  await verifyRuntimeArtifacts(releaseRoot, provenance.artifacts)
  return provenance
}

/**
 * Construct and verify a pointer for an installed, not-yet-activated release.
 * @param installRoot - directory containing releases/.
 * @param release - full Git commit naming the release directory.
 * @returns verified pointer suitable for activation.
 */
export async function pointerForInstalledRelease(
  installRoot: string,
  release: string,
): Promise<RuntimePointer> {
  assertCommit(release, 'release')
  const provenancePath = resolveInside(
    resolveInside(installRoot, `releases/${release}`),
    PERSONAL_WEB_RUNTIME_PROVENANCE,
  )
  const pointer = createRuntimePointer(release, await sha256File(provenancePath))
  await verifyRuntimeRelease(installRoot, pointer)
  return pointer
}

/**
 * Publish a validated release as current and retain the old current pointer.
 * @param installRoot - directory containing pointer files.
 * @param next - already verified release pointer.
 * @returns safely removed releases and retained-entry warnings.
 */
export async function publishRuntimePointer(installRoot: string, next: RuntimePointer): Promise<ReleaseCleanup> {
  await mkdir(installRoot, { recursive: true })
  const current = await readOptionalPointer(installRoot, 'current.json')
  if (current?.release !== next.release) {
    await commitPointerTransaction(installRoot, next, current ?? null)
  }
  return await pruneUnreferencedReleases(installRoot)
}

/**
 * Swap current and previous after both releases have passed verification.
 * @param installRoot - directory containing both pointer files.
 * @returns safely removed releases and retained-entry warnings.
 */
export async function rollbackRuntimePointer(installRoot: string): Promise<ReleaseCleanup> {
  const current = await readRuntimePointer(installRoot, 'current.json')
  const previous = await readRuntimePointer(installRoot, 'previous.json')
  await verifyRuntimeRelease(installRoot, current)
  await verifyRuntimeRelease(installRoot, previous)
  await commitPointerTransaction(installRoot, previous, current)
  return await pruneUnreferencedReleases(installRoot)
}

/**
 * Remove only unreferenced, commit-named real directories below releases/.
 * Unknown names and non-directory filesystem entries are retained with warnings.
 * @param installRoot - directory containing pointer files and releases/.
 * @returns removed commit names and retained-entry warnings.
 */
export async function pruneUnreferencedReleases(installRoot: string): Promise<ReleaseCleanup> {
  const current = await readRuntimePointer(installRoot, 'current.json')
  const previous = await readOptionalPointer(installRoot, 'previous.json')
  const keep = new Set([current.release, ...(previous === undefined ? [] : [previous.release])])
  const releasesRoot = resolveInside(installRoot, 'releases')
  const removed: string[] = []
  const warnings: string[] = []
  for (const entry of await readdir(releasesRoot, { withFileTypes: true })) {
    if (keep.has(entry.name)) continue
    const path = resolveInside(releasesRoot, entry.name)
    const metadata = await lstat(path)
    if (!/^[0-9a-f]{40}$/u.test(entry.name)) {
      warnings.push(`retained unknown release entry ${entry.name}`)
      continue
    }
    if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
      warnings.push(`retained non-directory release entry ${entry.name}`)
      continue
    }
    await rm(path, { recursive: true })
    removed.push(entry.name)
  }
  return { removed: removed.sort(), warnings: warnings.sort() }
}

/**
 * Restore direct dependencies that legacy deploy hoisted beside its source root.
 * @param staging - deploy target.
 * @param sourceNodeModules - deploy-root node_modules directory.
 * @returns package names copied into the target.
 */
export async function restoreLegacyDeployHoists(
  staging: string,
  sourceNodeModules: string,
): Promise<string[]> {
  const manifest = JSON.parse(await readFile(join(staging, 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>
  }
  const restored: string[] = []
  for (const dependency of Object.keys(manifest.dependencies ?? {}).sort()) {
    const destination = join(staging, 'node_modules', dependency)
    if (await pathExists(destination)) continue
    const source = join(sourceNodeModules, dependency)
    if (!await pathExists(source)) {
      throw new Error(
        `personal-web-runtime: deployed dependency ${dependency} is absent from ${destination} and ${source}`,
      )
    }
    await mkdir(dirname(destination), { recursive: true })
    await copyPackageWithoutNestedModules(source, destination)
    restored.push(dependency)
  }
  return restored
}

/**
 * Replace every deploy-time package link with bytes and remove .bin link farms.
 * @param staging - deploy target whose node_modules will be materialized.
 */
export async function materializeRuntimeLinks(staging: string): Promise<void> {
  const nodeModules = join(staging, 'node_modules')
  let remaining = await findFirstLink(nodeModules)
  while (remaining !== undefined) {
    const segments = remaining.slice(nodeModules.length + 1).split(sep)
    const binIndex = segments.lastIndexOf('.bin')
    if (binIndex >= 0) {
      await rm(join(nodeModules, ...segments.slice(0, binIndex + 1)), { recursive: true, force: true })
    } else {
      const source = await realpath(remaining)
      await rm(remaining, { recursive: true, force: true })
      await copyPackageWithoutNestedModules(source, remaining)
    }
    remaining = await findFirstLink(nodeModules)
  }
}

async function walkRelease(root: string, directory: string, files: string[]): Promise<void> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const metadata = await lstat(path)
    if (metadata.isSymbolicLink()) {
      throw new Error(`personal-web-runtime: symbolic link or junction is forbidden: ${path}`)
    }
    if (metadata.isDirectory()) {
      await walkRelease(root, path, files)
      continue
    }
    if (!metadata.isFile()) throw new Error(`personal-web-runtime: unsupported artifact type: ${path}`)
    files.push(path)
  }
  if (relative(root, directory).startsWith(`..${sep}`)) {
    throw new Error(`personal-web-runtime: artifact walk escaped release root: ${directory}`)
  }
}

async function assertRuntimePathChain(installRoot: string, releaseRoot: string): Promise<void> {
  const absoluteInstallRoot = resolve(installRoot)
  const absoluteReleaseRoot = resolve(releaseRoot)
  const relation = relative(absoluteInstallRoot, absoluteReleaseRoot)
  if (relation === '' || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    throw new Error(`personal-web-runtime: release root escapes install root: ${releaseRoot}`)
  }
  let current = absoluteInstallRoot
  await assertOrdinaryDirectory(current)
  for (const segment of relation.split(sep)) {
    current = join(current, segment)
    await assertOrdinaryDirectory(current)
  }
}

async function assertOrdinaryDirectory(path: string): Promise<void> {
  const metadata = await lstat(path)
  if (metadata.isSymbolicLink()) {
    throw new Error(`personal-web-runtime: symbolic link or junction is forbidden: ${path}`)
  }
  if (!metadata.isDirectory()) throw new Error(`personal-web-runtime: runtime path is not a directory: ${path}`)
}

async function findFirstLink(directory: string): Promise<string | undefined> {
  for (const entry of await readdir(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name)
    const metadata = await lstat(path)
    if (metadata.isSymbolicLink()) return path
    if (metadata.isDirectory()) {
      const nested = await findFirstLink(path)
      if (nested !== undefined) return nested
    }
  }
  return undefined
}

async function copyPackageWithoutNestedModules(source: string, destination: string): Promise<void> {
  const nestedNodeModules = join(source, 'node_modules')
  await cp(source, destination, {
    recursive: true,
    dereference: true,
    filter: path => path !== nestedNodeModules && !path.startsWith(nestedNodeModules + sep),
  })
}

async function readOptionalPointer(
  installRoot: string,
  name: 'current.json' | 'previous.json',
): Promise<RuntimePointer | undefined> {
  try {
    return await readRuntimePointer(installRoot, name)
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return undefined
    throw error
  }
}

/** Recover an interrupted two-pointer transition by rolling its journal forward. */
export async function recoverRuntimePointerTransaction(installRoot: string): Promise<void> {
  const journalPath = join(installRoot, PERSONAL_WEB_RUNTIME_TRANSACTION)
  let value: unknown
  try {
    value = JSON.parse(await readFile(journalPath, 'utf8'))
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return
    throw error
  }
  if (!isRecord(value) || value.schemaVersion !== PERSONAL_WEB_RUNTIME_SCHEMA_VERSION) {
    throw new Error('personal-web-runtime: pointer transition journal is invalid')
  }
  const current = validateRuntimePointer(value.current, 'pointer-transition.json.current')
  const previous = value.previous === null
    ? null
    : validateRuntimePointer(value.previous, 'pointer-transition.json.previous')
  await applyPointerTransaction(installRoot, { schemaVersion: 1, current, previous })
}

async function commitPointerTransaction(
  installRoot: string,
  current: RuntimePointer,
  previous: RuntimePointer | null,
): Promise<void> {
  const transaction: PointerTransaction = { schemaVersion: 1, current, previous }
  await writeJsonAtomically(join(installRoot, PERSONAL_WEB_RUNTIME_TRANSACTION), transaction)
  await applyPointerTransaction(installRoot, transaction)
}

async function applyPointerTransaction(installRoot: string, transaction: PointerTransaction): Promise<void> {
  const previousPath = join(installRoot, 'previous.json')
  if (transaction.previous === null) await rm(previousPath, { force: true })
  else await writeJsonAtomically(previousPath, transaction.previous)
  await writeJsonAtomically(join(installRoot, 'current.json'), transaction.current)
  await rm(join(installRoot, PERSONAL_WEB_RUNTIME_TRANSACTION), { force: true })
}

async function writeJsonAtomically(path: string, value: unknown): Promise<void> {
  const temporary = join(dirname(path), `.${randomUUID()}.tmp`)
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' })
  try {
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

function validateRuntimePointer(value: unknown, source: string): RuntimePointer {
  if (!isRecord(value)) throw new Error(`personal-web-runtime: ${source} must be a JSON object`)
  if (value.schemaVersion !== PERSONAL_WEB_RUNTIME_SCHEMA_VERSION) {
    throw new Error(`personal-web-runtime: ${source} has unsupported schemaVersion ${String(value.schemaVersion)}`)
  }
  assertCommit(value.release, `${source}.release`)
  const expectedReleasePath = `releases/${value.release}`
  if (value.releasePath !== expectedReleasePath) {
    throw new Error(`personal-web-runtime: ${source}.releasePath must be ${expectedReleasePath}`)
  }
  if (value.binRelativePath !== PERSONAL_WEB_RUNTIME_BIN) {
    throw new Error(`personal-web-runtime: ${source}.binRelativePath must be ${PERSONAL_WEB_RUNTIME_BIN}`)
  }
  if (value.provenanceRelativePath !== PERSONAL_WEB_RUNTIME_PROVENANCE) {
    throw new Error(
      `personal-web-runtime: ${source}.provenanceRelativePath must be ${PERSONAL_WEB_RUNTIME_PROVENANCE}`,
    )
  }
  assertSha256(value.provenanceSha256, `${source}.provenanceSha256`)
  return value as unknown as RuntimePointer
}

function validateRuntimeProvenance(value: unknown): RuntimeProvenance {
  if (!isRecord(value)) throw new Error('personal-web-runtime: provenance must be a JSON object')
  if (value.schemaVersion !== PERSONAL_WEB_RUNTIME_SCHEMA_VERSION) {
    throw new Error(`personal-web-runtime: unsupported provenance schemaVersion ${String(value.schemaVersion)}`)
  }
  assertCommit(value.personalCommit, 'provenance.personalCommit')
  assertCommit(value.upstreamBaseCommit, 'provenance.upstreamBaseCommit')
  assertSha256(value.lockfileSha256, 'provenance.lockfileSha256')
  if (value.sourceState !== 'personal-clean' && value.sourceState !== 'development') {
    throw new Error(`personal-web-runtime: invalid provenance.sourceState ${String(value.sourceState)}`)
  }
  if (typeof value.sourceBranch !== 'string' || value.sourceBranch === '') {
    throw new Error('personal-web-runtime: provenance.sourceBranch must be a non-empty string')
  }
  if (typeof value.builtAt !== 'string' || Number.isNaN(Date.parse(value.builtAt))) {
    throw new Error('personal-web-runtime: provenance.builtAt must be an ISO timestamp')
  }
  if (value.packageManager !== 'pnpm@11.7.0') {
    throw new Error('personal-web-runtime: provenance.packageManager must be pnpm@11.7.0')
  }
  if (typeof value.nodeVersion !== 'string' || value.nodeVersion === '') {
    throw new Error('personal-web-runtime: provenance.nodeVersion must be a non-empty string')
  }
  if (value.binRelativePath !== PERSONAL_WEB_RUNTIME_BIN) {
    throw new Error(`personal-web-runtime: provenance.binRelativePath must be ${PERSONAL_WEB_RUNTIME_BIN}`)
  }
  if (!Array.isArray(value.artifacts) || !value.artifacts.every(isRuntimeArtifact)) {
    throw new Error('personal-web-runtime: provenance.artifacts must be a valid artifact array')
  }
  const paths = value.artifacts.map(artifact => artifact.path)
  if (JSON.stringify(paths) !== JSON.stringify([...paths].sort()) || new Set(paths).size !== paths.length) {
    throw new Error('personal-web-runtime: provenance artifacts must have unique sorted paths')
  }
  return value as unknown as RuntimeProvenance
}

function isRuntimeArtifact(value: unknown): value is RuntimeArtifact {
  if (!isRecord(value)) return false
  if (typeof value.path !== 'string' || !isSafeRelativePath(value.path)) return false
  if (!Number.isSafeInteger(value.size) || (value.size as number) < 0) return false
  return typeof value.sha256 === 'string' && /^[0-9a-f]{64}$/u.test(value.sha256)
}

function resolveInside(root: string, relativePath: string): string {
  if (!isSafeRelativePath(relativePath)) {
    throw new Error(`personal-web-runtime: unsafe relative path ${JSON.stringify(relativePath)}`)
  }
  const absoluteRoot = resolve(root)
  const target = resolve(absoluteRoot, ...relativePath.split('/'))
  if (target !== absoluteRoot && !target.startsWith(absoluteRoot + sep)) {
    throw new Error(`personal-web-runtime: path escapes install root: ${relativePath}`)
  }
  return target
}

function isSafeRelativePath(path: string): boolean {
  if (path === '' || isAbsolute(path) || path.includes('\\')) return false
  const segments = path.split('/')
  return segments.every(segment => segment !== '' && segment !== '.' && segment !== '..')
}

function toPortablePath(path: string): string {
  return path.split(sep).join('/')
}

function assertCommit(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/u.test(value)) {
    throw new Error(`personal-web-runtime: ${name} must be a full lowercase Git commit`)
  }
}

function assertSha256(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new Error(`personal-web-runtime: ${name} must be a lowercase SHA-256 digest`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (error) {
    if (isNodeError(error) && error.code === 'ENOENT') return false
    throw error
  }
}
