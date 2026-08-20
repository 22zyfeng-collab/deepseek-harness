/** Pure dependency-graph analysis for deploy-root runtime manifests. */

export interface PackageManifest {
  name?: string
  dependencies?: Record<string, string>
  optionalDependencies?: Record<string, string>
  peerDependencies?: Record<string, string>
  peerDependenciesMeta?: Record<string, { optional?: boolean }>
}

export interface WorkspacePackage {
  path: string
  manifest: PackageManifest
}

export interface RuntimeClosureResult {
  failures: string[]
  packages: string[]
}

/**
 * Analyze a deploy root's reachable workspace packages and required peers.
 * @param runtimeManifest - dependency-only deploy-root package manifest.
 * @param workspace - all named packages in the source workspace.
 * @returns the sorted reachable package names and actionable failures.
 */
export function analyzeRuntimeClosure(
  runtimeManifest: PackageManifest,
  workspace: ReadonlyMap<string, WorkspacePackage>,
): RuntimeClosureResult {
  const runtimeName = runtimeManifest.name ?? 'runtime deploy root'
  const runtimeDependencies = runtimeManifest.dependencies ?? {}
  const parents = new Map<string, string | undefined>()
  const queue: string[] = []
  const failures: string[] = []

  for (const [dependency, spec] of Object.entries(runtimeDependencies).sort(([left], [right]) => left.localeCompare(right))) {
    if (!workspace.has(dependency)) continue
    if (!isWorkspaceSpec(spec)) {
      failures.push(`${runtimeName} -> ${dependency} uses ${JSON.stringify(spec)} instead of a workspace: spec`)
    }
    parents.set(dependency, undefined)
    queue.push(dependency)
  }

  for (let index = 0; index < queue.length; index += 1) {
    const packageName = queue[index]
    if (packageName === undefined) continue
    const current = workspace.get(packageName)
    if (current === undefined) continue
    const peers = current.manifest.peerDependencies ?? {}
    const peerMeta = current.manifest.peerDependenciesMeta ?? {}
    for (const peer of Object.keys(peers).sort()) {
      if (!workspace.has(peer) || peerMeta[peer]?.optional === true) continue
      if (isWorkspaceSpec(runtimeDependencies[peer])) continue
      failures.push(`${formatChain(runtimeName, packageName, parents)} -> ${peer}`)
    }
    const dependencies = {
      ...current.manifest.dependencies,
      ...current.manifest.optionalDependencies,
    }
    for (const [dependency, spec] of Object.entries(dependencies).sort(([left], [right]) => left.localeCompare(right))) {
      if (!workspace.has(dependency)) continue
      if (!isWorkspaceSpec(spec)) {
        failures.push(
          `${formatChain(runtimeName, packageName, parents)} -> ${dependency} uses ${JSON.stringify(spec)} instead of a workspace: spec`,
        )
      }
      if (parents.has(dependency)) continue
      parents.set(dependency, packageName)
      queue.push(dependency)
    }
  }

  return { failures, packages: [...queue].sort() }
}

function isWorkspaceSpec(spec: string | undefined): boolean {
  return spec?.startsWith('workspace:') === true
}

function formatChain(
  runtimeName: string,
  packageName: string,
  parents: ReadonlyMap<string, string | undefined>,
): string {
  const chain = [packageName]
  let parent = parents.get(packageName)
  while (parent !== undefined) {
    chain.unshift(parent)
    parent = parents.get(parent)
  }
  return [runtimeName, ...chain].join(' -> ')
}
