import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { load } from 'js-yaml'

const WORKFLOW_PATH = '.github/workflows/upstream-sync.yml'
const EXPECTED_JOB_PERMISSIONS = {
  contents: 'write',
  'pull-requests': 'write',
}
const EXPECTED_ENV = {
  FORK_REPOSITORY: '22zyfeng-collab/deepseek-harness',
  PERSONAL_BRANCH: 'personal',
  UPSTREAM_BRANCH: 'master',
  UPSTREAM_REPOSITORY: 'deepseek-ai/deepseek-harness',
}

/**
 * Validate the personal fork's upstream synchronization safety properties.
 * @param {string} source workflow YAML source.
 * @returns {string[]} policy violations.
 */
export function validateUpstreamSyncWorkflow(source) {
  const errors = []
  let workflow
  try {
    workflow = load(source)
  } catch (error) {
    return [`invalid YAML: ${error instanceof Error ? error.message : String(error)}`]
  }

  if (!isRecord(workflow)) return ['workflow must be a YAML mapping']

  const triggers = workflow.on
  if (!isRecord(triggers)) {
    errors.push('on must define schedule and workflow_dispatch')
  } else {
    const triggerNames = Object.keys(triggers).sort()
    if (JSON.stringify(triggerNames) !== JSON.stringify(['schedule', 'workflow_dispatch'])) {
      errors.push('schedule and workflow_dispatch must be the only triggers')
    }
    const schedules = triggers.schedule
    if (
      !Array.isArray(schedules)
      || schedules.length !== 1
      || !isRecord(schedules[0])
      || schedules[0].cron !== '37 19 * * *'
    ) {
      errors.push('schedule must contain only cron 37 19 * * *')
    }
    if (!Object.hasOwn(triggers, 'workflow_dispatch')) {
      errors.push('workflow_dispatch trigger is required')
    }
  }

  if (!isRecord(workflow.permissions) || Object.keys(workflow.permissions).length !== 0) {
    errors.push('top-level permissions must be empty')
  }
  if (!sameRecord(workflow.env, EXPECTED_ENV)) {
    errors.push('workflow repository and branch constants must match the personal fork policy')
  }

  if (!isRecord(workflow.jobs) || Object.keys(workflow.jobs).length !== 1) {
    errors.push('workflow must contain only the sync job')
  }
  const job = isRecord(workflow.jobs) ? workflow.jobs.sync : undefined
  if (!isRecord(job)) {
    errors.push('jobs.sync is required')
    return errors
  }

  if (!sameRecord(job.permissions, EXPECTED_JOB_PERMISSIONS)) {
    errors.push('sync permissions must be exactly contents: write and pull-requests: write')
  }

  const jobCondition = typeof job.if === 'string' ? job.if : ''
  for (const guard of [
    "github.repository == '22zyfeng-collab/deepseek-harness'",
    "github.event.repository.default_branch == 'personal'",
    "github.ref == 'refs/heads/personal'",
  ]) {
    if (!jobCondition.includes(guard)) errors.push(`sync job is missing guard: ${guard}`)
  }

  const steps = Array.isArray(job.steps) ? job.steps.filter(isRecord) : []
  const actionUses = steps.flatMap(step => typeof step.uses === 'string' ? [step.uses] : [])
  if (actionUses.length !== 1 || actionUses[0] !== 'actions/checkout@v6') {
    errors.push('actions/checkout@v6 must be the only referenced action')
  }
  const checkoutStep = steps.find(step => step.uses === 'actions/checkout@v6')
  if (!isRecord(checkoutStep?.with) || checkoutStep.with.ref !== 'personal' || checkoutStep.with['fetch-depth'] !== 0) {
    errors.push('checkout must fetch the full trusted personal branch')
  }

  const scripts = steps
    .map(step => typeof step.run === 'string' ? step.run : '')
    .filter(Boolean)
    .join('\n')

  requireText(errors, scripts, 'git merge-base --is-ancestor "$origin_sha" "$upstream_sha"', 'fast-forward ancestry check')
  requireText(errors, scripts, 'git push origin "${upstream_sha}:refs/heads/${UPSTREAM_BRANCH}"', 'ordinary master push')
  requireText(errors, scripts, 'git ls-remote --exit-code origin "refs/heads/${UPSTREAM_BRANCH}"', 'post-push remote read')
  requireText(errors, scripts, '[[ "$remote_sha" != "$upstream_sha" ]]', 'exact upstream SHA verification')
  requireText(errors, scripts, '--base "$PERSONAL_BRANCH"', 'personal PR base')
  requireText(errors, scripts, '--head "$UPSTREAM_BRANCH"', 'master PR head')
  requireText(errors, scripts, 'gh pr list', 'existing PR lookup')
  requireText(errors, scripts, 'gh pr edit', 'existing PR update')
  requireText(errors, scripts, 'gh pr create', 'missing PR creation')

  const pushCommands = (scripts.match(/^\s*git push\b.*$/gm) ?? []).map(command => command.trim())
  const expectedPush = 'git push origin "${upstream_sha}:refs/heads/${UPSTREAM_BRANCH}"'
  if (pushCommands.length !== 1 || pushCommands[0] !== expectedPush) {
    errors.push('workflow must contain exactly one ordinary master push')
  }
  if (/git\s+push[^\n]*(?:--force(?:-with-lease)?|(?:^|\s)-f(?:\s|$))/m.test(scripts)) {
    errors.push('force pushes are forbidden')
  }
  if (/git\s+push[^\n]*(?:\s|["'])\+[^\s"']+/m.test(scripts)) {
    errors.push('forced master refspecs are forbidden')
  }
  if (/gh\s+pr\s+merge|enablePullRequestAutoMerge|mergePullRequest/i.test(source)) {
    errors.push('automatic pull request merging is forbidden')
  }

  return errors
}

function requireText(errors, source, expected, subject) {
  if (!source.includes(expected)) errors.push(`${subject} is required`)
}

function sameRecord(actual, expected) {
  if (!isRecord(actual)) return false
  const actualEntries = Object.entries(actual).sort(([left], [right]) => left.localeCompare(right))
  const expectedEntries = Object.entries(expected).sort(([left], [right]) => left.localeCompare(right))
  return JSON.stringify(actualEntries) === JSON.stringify(expectedEntries)
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function main() {
  const path = process.argv[2] ?? WORKFLOW_PATH
  const source = await readFile(path, 'utf8')
  const errors = validateUpstreamSyncWorkflow(source)
  if (errors.length === 0) {
    console.log(`upstream-sync-policy: ${path} passed`)
    return
  }
  for (const error of errors) console.error(`upstream-sync-policy: ${error}`)
  process.exitCode = 1
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) await main()
