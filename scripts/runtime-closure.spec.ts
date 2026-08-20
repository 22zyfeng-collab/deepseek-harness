import { describe, expect, it } from 'vitest'
import { analyzeRuntimeClosure, type PackageManifest, type WorkspacePackage } from './runtime-closure.ts'

describe('analyzeRuntimeClosure', () => {
  it('walks workspace dependencies and accepts root-supplied required peers', () => {
    const result = analyzeRuntimeClosure(
      manifest('runtime', { app: 'workspace:^', peer: 'workspace:^' }),
      workspace({
        app: manifest('app', { plugin: 'workspace:^' }),
        peer: manifest('peer'),
        plugin: { ...manifest('plugin'), peerDependencies: { peer: '^1.0.0' } },
      }),
    )

    expect(result).toEqual({ failures: [], packages: ['app', 'peer', 'plugin'] })
  })

  it('reports the dependency chain for a missing required workspace peer', () => {
    const result = analyzeRuntimeClosure(
      manifest('runtime', { app: 'workspace:^' }),
      workspace({
        app: manifest('app', { plugin: 'workspace:^' }),
        peer: manifest('peer'),
        plugin: { ...manifest('plugin'), peerDependencies: { peer: '^1.0.0' } },
      }),
    )

    expect(result.failures).toEqual(['runtime -> app -> plugin -> peer'])
  })

  it('rejects registry specs for direct workspace packages', () => {
    const result = analyzeRuntimeClosure(
      manifest('runtime', { app: '^1.0.0' }),
      workspace({ app: manifest('app') }),
    )

    expect(result.failures).toEqual(['runtime -> app uses "^1.0.0" instead of a workspace: spec'])
  })

  it('rejects registry fallback for every reachable workspace package', () => {
    const packages = workspace({
      app: manifest('app', { '@scope/plugin': 'workspace:^' }),
      '@scope/plugin': manifest('@scope/plugin'),
    })
    packages.get('app')!.manifest.dependencies!['@scope/plugin'] = '^1.0.0'

    const result = analyzeRuntimeClosure(manifest('runtime', { app: 'workspace:^' }), packages)

    expect(result.failures).toEqual([
      'runtime -> app -> @scope/plugin uses "^1.0.0" instead of a workspace: spec',
    ])
  })

  it('does not require optional workspace peers at the deploy root', () => {
    const result = analyzeRuntimeClosure(
      manifest('runtime', { app: 'workspace:^' }),
      workspace({
        app: {
          ...manifest('app'),
          peerDependencies: { peer: '^1.0.0' },
          peerDependenciesMeta: { peer: { optional: true } },
        },
        peer: manifest('peer'),
      }),
    )

    expect(result.failures).toEqual([])
  })
})

function manifest(name: string, dependencies?: Record<string, string>): PackageManifest {
  return { name, ...(dependencies === undefined ? {} : { dependencies }) }
}

function workspace(manifests: Record<string, PackageManifest>): Map<string, WorkspacePackage> {
  return new Map(Object.entries(manifests).map(([name, packageManifest]) => [
    name,
    { path: `${name}/package.json`, manifest: packageManifest },
  ]))
}
