import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'

import { validateUpstreamSyncWorkflow } from './policy.mjs'

const workflowPath = new URL('../workflows/upstream-sync.yml', import.meta.url)
const validSource = await readFile(workflowPath, 'utf8')

test('accepts the tracked upstream synchronization workflow', () => {
  assert.deepEqual(validateUpstreamSyncWorkflow(validSource), [])
})

test('pins the China 03:37 schedule and manual trigger', () => {
  const wrongSchedule = validSource.replace("cron: '37 19 * * *'", "cron: '0 0 * * *'")
  assert.ok(validateUpstreamSyncWorkflow(wrongSchedule).includes('schedule must contain only cron 37 19 * * *'))

  const missingDispatch = validSource.replace('  workflow_dispatch:\n', '')
  assert.ok(validateUpstreamSyncWorkflow(missingDispatch).includes('workflow_dispatch trigger is required'))

  const extraTrigger = validSource.replace('  workflow_dispatch:\n', '  workflow_dispatch:\n  push:\n')
  assert.ok(
    validateUpstreamSyncWorkflow(extraTrigger).includes('schedule and workflow_dispatch must be the only triggers'),
  )
})

test('rejects broader credentials and missing fork guards', () => {
  const broadPermissions = validSource.replace('permissions: {}', 'permissions:\n  actions: write')
  assert.ok(validateUpstreamSyncWorkflow(broadPermissions).includes('top-level permissions must be empty'))

  const broadJobPermissions = validSource.replace(
    '      pull-requests: write\n',
    '      pull-requests: write\n      actions: write\n',
  )
  assert.ok(
    validateUpstreamSyncWorkflow(broadJobPermissions).includes(
      'sync permissions must be exactly contents: write and pull-requests: write',
    ),
  )

  const wrongRepository = validSource.replace(
    'UPSTREAM_REPOSITORY: deepseek-ai/deepseek-harness',
    'UPSTREAM_REPOSITORY: example/deepseek-harness',
  )
  assert.ok(
    validateUpstreamSyncWorkflow(wrongRepository).includes(
      'workflow repository and branch constants must match the personal fork policy',
    ),
  )

  const missingGuard = validSource.replace("      github.repository == '22zyfeng-collab/deepseek-harness' &&\n", '')
  assert.ok(
    validateUpstreamSyncWorkflow(missingGuard).some(error => error.startsWith('sync job is missing guard:')),
  )

  const extraJob = validSource.replace('jobs:\n', 'jobs:\n  release:\n    runs-on: ubuntu-latest\n    steps: []\n')
  assert.ok(validateUpstreamSyncWorkflow(extraJob).includes('workflow must contain only the sync job'))

  const extraAction = validSource.replace(
    '    steps:\n',
    '    steps:\n      - uses: third-party/merge-action@v1\n',
  )
  assert.ok(validateUpstreamSyncWorkflow(extraAction).includes('actions/checkout@v6 must be the only referenced action'))
})

test('requires a fast-forward proof and exact server-side result', () => {
  const missingAncestry = validSource.replace(
    'git merge-base --is-ancestor "$origin_sha" "$upstream_sha"',
    'git merge-base "$origin_sha" "$upstream_sha"',
  )
  assert.ok(validateUpstreamSyncWorkflow(missingAncestry).includes('fast-forward ancestry check is required'))

  const missingVerification = validSource.replace(
    'git ls-remote --exit-code origin "refs/heads/${UPSTREAM_BRANCH}"',
    'git rev-parse refs/upstream-sync/origin-master',
  )
  assert.ok(validateUpstreamSyncWorkflow(missingVerification).includes('post-push remote read is required'))
})

test('rejects force push and automatic merge commands', () => {
  const forcePush = validSource.replace('git push origin', 'git push --force origin')
  assert.ok(validateUpstreamSyncWorkflow(forcePush).includes('force pushes are forbidden'))

  const forcedRefspec = validSource.replace(
    '"${upstream_sha}:refs/heads/${UPSTREAM_BRANCH}"',
    '"+${upstream_sha}:refs/heads/${UPSTREAM_BRANCH}"',
  )
  assert.ok(validateUpstreamSyncWorkflow(forcedRefspec).includes('forced master refspecs are forbidden'))

  const autoMerge = validSource.replace('gh pr create \\', 'gh pr merge --auto "$pr_number"\n            gh pr create \\')
  assert.ok(validateUpstreamSyncWorkflow(autoMerge).includes('automatic pull request merging is forbidden'))

  const secondPush = validSource.replace(
    '          changed=false\n',
    '          git push origin HEAD:refs/heads/personal\n          changed=false\n',
  )
  assert.ok(validateUpstreamSyncWorkflow(secondPush).includes('workflow must contain exactly one ordinary master push'))
})

test('requires reusable master to personal pull request handling', () => {
  const wrongBase = validSource.replaceAll('--base "$PERSONAL_BRANCH"', '--base "$UPSTREAM_BRANCH"')
  assert.ok(validateUpstreamSyncWorkflow(wrongBase).includes('personal PR base is required'))

  const noUpdate = validSource.replace('gh pr edit', 'gh pr view')
  assert.ok(validateUpstreamSyncWorkflow(noUpdate).includes('existing PR update is required'))
})
