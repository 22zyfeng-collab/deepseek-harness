/**
 * Verify that the executable deploy manifest supplies every required workspace
 * peer in its dependency graph. With auto peer installation disabled, a missing
 * root peer can otherwise fail only when Cordis loads the packaged plugin.
 */
import { globSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { analyzeRuntimeClosure, type PackageManifest, type WorkspacePackage } from './runtime-closure.ts'

const root = resolve(import.meta.dirname, '..')
const { values } = parseArgs({
  args: process.argv.slice(2),
  options: { manifest: { type: 'string' } },
})
const workspace = await loadWorkspacePackages()
const runtimeManifestPaths = values.manifest === undefined
  ? ['python/sdk-runtime/package.json', 'apps/web-runtime/package.json']
  : [values.manifest]
let failed = false

for (const path of runtimeManifestPaths) {
  const runtimeManifest = await loadManifest(resolve(root, path))
  const runtimeName = runtimeManifest.name ?? path
  const result = analyzeRuntimeClosure(runtimeManifest, workspace)
  if (result.failures.length > 0) {
    failed = true
    console.error(`verify-runtime-closure: ${runtimeName} is not a closed workspace runtime graph:`)
    for (const failure of result.failures) console.error(`  ${failure}`)
    continue
  }
  console.log(`verify-runtime-closure: ${runtimeName}: ${result.packages.length} workspace packages form a closed runtime dependency graph.`)
}

if (failed) process.exitCode = 1

async function loadWorkspacePackages(): Promise<Map<string, WorkspacePackage>> {
  const paths = globSync([
    'apps/*/package.json',
    'native/landlock-run/package.json',
    'native/landlock-run/packages/*/package.json',
    'packages/*/*/package.json',
    'vendor/*/package.json',
  ], { cwd: root })
    .sort()
    .map(relative => resolve(root, relative))
  const result = new Map<string, WorkspacePackage>()
  for (const path of paths) {
    const manifest = await loadManifest(path)
    if (manifest.name !== undefined) result.set(manifest.name, { path, manifest })
  }
  return result
}

async function loadManifest(path: string): Promise<PackageManifest> {
  return JSON.parse(await readFile(path, 'utf8')) as PackageManifest
}
