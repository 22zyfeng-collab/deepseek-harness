import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  collectRuntimeArtifacts,
  createRuntimePointer,
  materializeRuntimeLinks,
  PERSONAL_WEB_RUNTIME_BIN,
  PERSONAL_WEB_RUNTIME_TRANSACTION,
  pruneUnreferencedReleases,
  publishRuntimePointer,
  readRuntimePointer,
  recoverRuntimePointerTransaction,
  resolveRuntimeBin,
  restoreLegacyDeployHoists,
  rollbackRuntimePointer,
  sha256File,
  verifyRuntimeArtifacts,
  verifyRuntimeRelease,
  type RuntimePointer,
  type RuntimeProvenance,
} from './personal-web-runtime.ts'

const roots: string[] = []
const COMMIT_A = 'a'.repeat(40)
const COMMIT_B = 'b'.repeat(40)
const HASH = 'c'.repeat(64)

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

describe('personal Web runtime artifacts', () => {
  it('records sorted content hashes and detects later mutation', async () => {
    const root = temporaryRoot()
    write(root, 'z.txt', 'z')
    write(root, 'nested/a.txt', 'a')
    write(root, 'provenance.json', 'excluded')

    const artifacts = await collectRuntimeArtifacts(root)

    expect(artifacts.map(artifact => artifact.path)).toEqual(['nested/a.txt', 'z.txt'])
    expect(artifacts[0]).toMatchObject({ size: 1, sha256: await sha256File(join(root, 'nested/a.txt')) })
    await verifyRuntimeArtifacts(root, artifacts)
    write(root, 'nested/a.txt', 'changed')
    await expect(verifyRuntimeArtifacts(root, artifacts)).rejects.toThrow('artifact inventory mismatch')
  })

  it('rejects a junction in an otherwise ordinary release tree', async () => {
    const root = temporaryRoot()
    const target = join(root, 'target')
    mkdirSync(target)
    writeFileSync(join(target, 'file.txt'), 'value')
    symlinkSync(target, join(root, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')

    await expect(collectRuntimeArtifacts(root)).rejects.toThrow('symbolic link or junction is forbidden')
  })

  it('rejects a release root that is itself a junction', async () => {
    const parent = temporaryRoot()
    const target = join(parent, 'target')
    mkdirSync(target)
    writeFileSync(join(target, 'file.txt'), 'value')
    const releaseRoot = join(parent, 'release-link')
    symlinkSync(target, releaseRoot, process.platform === 'win32' ? 'junction' : 'dir')

    await expect(collectRuntimeArtifacts(releaseRoot)).rejects.toThrow('symbolic link or junction is forbidden')
  })
})

describe('personal Web runtime pointers', () => {
  it('publishes current, retains previous, and rolls back verified releases', async () => {
    const installRoot = temporaryRoot()
    const pointerA = await createRelease(installRoot, COMMIT_A, 'first')

    await publishRuntimePointer(installRoot, pointerA)
    expect((await readRuntimePointer(installRoot)).release).toBe(COMMIT_A)
    expect(existsSync(join(installRoot, 'previous.json'))).toBe(false)

    const pointerB = await createRelease(installRoot, COMMIT_B, 'second')
    await publishRuntimePointer(installRoot, pointerB)
    expect((await readRuntimePointer(installRoot)).release).toBe(COMMIT_B)
    expect((await readRuntimePointer(installRoot, 'previous.json')).release).toBe(COMMIT_A)
    await expect(verifyRuntimeRelease(installRoot, pointerB)).resolves.toMatchObject({ personalCommit: COMMIT_B })

    await rollbackRuntimePointer(installRoot)
    expect((await readRuntimePointer(installRoot)).release).toBe(COMMIT_A)
    expect((await readRuntimePointer(installRoot, 'previous.json')).release).toBe(COMMIT_B)
  })

  it('keeps a same-release publication idempotent', async () => {
    const installRoot = temporaryRoot()
    const pointer = await createRelease(installRoot, COMMIT_A, 'first')

    await publishRuntimePointer(installRoot, pointer)
    await publishRuntimePointer(installRoot, pointer)

    expect((await readRuntimePointer(installRoot)).release).toBe(COMMIT_A)
    expect(existsSync(join(installRoot, 'previous.json'))).toBe(false)
  })

  it('rolls an interrupted pointer-pair publication forward from its journal', async () => {
    const installRoot = temporaryRoot()
    const pointerA = await createRelease(installRoot, COMMIT_A, 'first')
    const pointerB = await createRelease(installRoot, COMMIT_B, 'second')
    await publishRuntimePointer(installRoot, pointerA)
    writeFileSync(join(installRoot, 'previous.json'), `${JSON.stringify(pointerA)}\n`)
    writeFileSync(join(installRoot, PERSONAL_WEB_RUNTIME_TRANSACTION), `${JSON.stringify({
      schemaVersion: 1,
      current: pointerB,
      previous: pointerA,
    })}\n`)

    await recoverRuntimePointerTransaction(installRoot)

    expect((await readRuntimePointer(installRoot)).release).toBe(COMMIT_B)
    expect((await readRuntimePointer(installRoot, 'previous.json')).release).toBe(COMMIT_A)
    expect(existsSync(join(installRoot, PERSONAL_WEB_RUNTIME_TRANSACTION))).toBe(false)
  })

  it('recovers an interrupted rollback after its first pointer write', async () => {
    const installRoot = temporaryRoot()
    const pointerA = await createRelease(installRoot, COMMIT_A, 'first')
    const pointerB = await createRelease(installRoot, COMMIT_B, 'second')
    await publishRuntimePointer(installRoot, pointerA)
    await publishRuntimePointer(installRoot, pointerB)
    writeFileSync(join(installRoot, 'previous.json'), `${JSON.stringify(pointerB)}\n`)
    writeFileSync(join(installRoot, PERSONAL_WEB_RUNTIME_TRANSACTION), `${JSON.stringify({
      schemaVersion: 1,
      current: pointerA,
      previous: pointerB,
    })}\n`)

    expect((await readRuntimePointer(installRoot)).release).toBe(COMMIT_A)
    expect((await readRuntimePointer(installRoot, 'previous.json')).release).toBe(COMMIT_B)
    expect(existsSync(join(installRoot, PERSONAL_WEB_RUNTIME_TRANSACTION))).toBe(false)
  })

  it('rejects pointer traversal even when passed by an untyped launcher', () => {
    const pointer = {
      ...createRuntimePointer(COMMIT_A, HASH),
      releasePath: '../outside',
    } as RuntimePointer

    expect(() => resolveRuntimeBin('install', pointer)).toThrow('unsafe relative path')
  })

  it('detects provenance tampering before trusting its artifact list', async () => {
    const installRoot = temporaryRoot()
    const pointer = await createRelease(installRoot, COMMIT_A, 'first')
    writeFileSync(join(installRoot, pointer.releasePath, 'provenance.json'), '{}')

    await expect(verifyRuntimeRelease(installRoot, pointer)).rejects.toThrow('provenance digest mismatch')
  })

  it('rejects a junction in the install-to-release ancestor chain', async () => {
    const installRoot = temporaryRoot()
    const externalRoot = temporaryRoot()
    const externalReleases = join(externalRoot, 'releases')
    mkdirSync(externalReleases)
    symlinkSync(externalReleases, join(installRoot, 'releases'), process.platform === 'win32' ? 'junction' : 'dir')
    const pointer = await createRelease(installRoot, COMMIT_A, 'external')

    await expect(verifyRuntimeRelease(installRoot, pointer)).rejects.toThrow('symbolic link or junction is forbidden')
  })

  it('prunes only unreferenced commit directories and retains unknown entries', async () => {
    const installRoot = temporaryRoot()
    const pointerA = await createRelease(installRoot, COMMIT_A, 'first')
    await publishRuntimePointer(installRoot, pointerA)
    const pointerB = await createRelease(installRoot, COMMIT_B, 'second')
    await publishRuntimePointer(installRoot, pointerB)
    const stale = 'c'.repeat(40)
    write(join(installRoot, 'releases'), `${stale}/artifact.txt`, 'stale')
    write(join(installRoot, 'releases'), 'manual/artifact.txt', 'keep')
    writeFileSync(join(installRoot, 'releases', 'd'.repeat(40)), 'not a directory')

    const cleanup = await pruneUnreferencedReleases(installRoot)

    expect(cleanup.removed).toEqual([stale])
    expect(cleanup.warnings).toEqual([
      `retained non-directory release entry ${'d'.repeat(40)}`,
      'retained unknown release entry manual',
    ])
    expect(existsSync(join(installRoot, 'releases', COMMIT_A))).toBe(true)
    expect(existsSync(join(installRoot, 'releases', COMMIT_B))).toBe(true)
    expect(existsSync(join(installRoot, 'releases', stale))).toBe(false)
    expect(existsSync(join(installRoot, 'releases', 'manual'))).toBe(true)
  })
})

describe('legacy Web runtime deploy materialization', () => {
  it('restores a missing direct hoist without its package-local node_modules', async () => {
    const root = temporaryRoot()
    const staging = join(root, 'staging')
    const sourceNodeModules = join(root, 'source-node-modules')
    write(staging, 'package.json', JSON.stringify({ dependencies: { '@scope/pkg': '1.0.0' } }))
    write(sourceNodeModules, '@scope/pkg/package.json', JSON.stringify({ name: '@scope/pkg' }))
    write(sourceNodeModules, '@scope/pkg/lib/index.js', 'export {}')
    write(sourceNodeModules, '@scope/pkg/node_modules/ignored/package.json', '{}')

    await expect(restoreLegacyDeployHoists(staging, sourceNodeModules)).resolves.toEqual(['@scope/pkg'])
    expect(readFileSync(join(staging, 'node_modules/@scope/pkg/lib/index.js'), 'utf8')).toBe('export {}')
    expect(existsSync(join(staging, 'node_modules/@scope/pkg/node_modules'))).toBe(false)
  })

  it('materializes package junctions and removes .bin link farms', async () => {
    const root = temporaryRoot()
    const staging = join(root, 'staging')
    const source = join(root, 'source')
    write(source, 'package.json', '{"name":"pkg"}')
    write(source, 'lib/index.js', 'export {}')
    mkdirSync(join(staging, 'node_modules/.bin'), { recursive: true })
    symlinkSync(source, join(staging, 'node_modules/pkg'), process.platform === 'win32' ? 'junction' : 'dir')
    symlinkSync(source, join(staging, 'node_modules/.bin/pkg'), process.platform === 'win32' ? 'junction' : 'dir')

    await materializeRuntimeLinks(staging)

    expect(lstatSync(join(staging, 'node_modules/pkg')).isSymbolicLink()).toBe(false)
    expect(readFileSync(join(staging, 'node_modules/pkg/lib/index.js'), 'utf8')).toBe('export {}')
    expect(existsSync(join(staging, 'node_modules/.bin'))).toBe(false)
  })
})

async function createRelease(installRoot: string, commit: string, marker: string): Promise<RuntimePointer> {
  const releaseRoot = join(installRoot, 'releases', commit)
  write(releaseRoot, PERSONAL_WEB_RUNTIME_BIN, marker)
  write(releaseRoot, 'artifact.txt', marker)
  const provenance: RuntimeProvenance = {
    schemaVersion: 1,
    personalCommit: commit,
    upstreamBaseCommit: 'f'.repeat(40),
    sourceBranch: 'personal',
    sourceState: 'personal-clean',
    lockfileSha256: 'e'.repeat(64),
    builtAt: '2026-08-19T00:00:00.000Z',
    packageManager: 'pnpm@11.7.0',
    nodeVersion: 'v24.0.0',
    binRelativePath: PERSONAL_WEB_RUNTIME_BIN,
    artifacts: await collectRuntimeArtifacts(releaseRoot),
  }
  const provenancePath = join(releaseRoot, 'provenance.json')
  writeFileSync(provenancePath, `${JSON.stringify(provenance, null, 2)}\n`)
  return createRuntimePointer(commit, await sha256File(provenancePath))
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'dsh-personal-web-runtime-'))
  roots.push(root)
  return root
}

function write(root: string, relativePath: string, content: string): void {
  const path = join(root, relativePath)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, content)
}
