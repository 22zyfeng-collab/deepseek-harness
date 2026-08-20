# Agent Note: Personal fork keyless CI

Status: implemented

English | [中文](2026-08-20-personal-fork-keyless-ci.zh.md)

## Problem

The public personal fork inherits workflow files that assume official-repository infrastructure. Its pull requests would queue indefinitely on organization-only Linux and Windows runner labels, and master pushes would wait for private self-hosted standby pools. Scheduled real-API tests and release workflows would also start in a repository that intentionally carries no provider or registry credentials.

The official repository still needs its larger-runner selection, self-hosted failover drills, real-API schedule, and publication paths. Replacing those definitions globally would make the fork runnable by weakening the upstream operating model.

## Decision

[CI](../../../../.github/workflows/ci.yml) treats `deepseek-ai/deepseek-harness` as the only repository authorized to select organization-only or self-hosted runners. The three primary Linux pull-request jobs and `all checks passed` use `ubuntu-latest` in every other repository; the independent native Windows job uses `windows-2025`. Fork lanes cap gate, coverage, Oxlint, and publint concurrency at two workers and snapshot concurrency at four, matching standard hosted capacity rather than the official 16-core pool. In the official repository, the existing larger-runner defaults, worker counts, and `DSH_CI_FAILOVER_LINUX` or `DSH_CI_FAILOVER_WINDOWS` self-hosted branches remain unchanged. Cache, browser-installation, and worker-count conditions recognize self-hosted mode only under the same official identity, so a fork variable cannot select half of the private-runner setup while the job itself runs on a hosted machine.

The required `all checks passed` job retains the exact blocking dependency list: the three primary Node jobs, Node compatibility, keyless Python SDK, release-shaped Python runtime, and Wine-backed Windows checks. The native Windows job remains an independent report, matching the upstream [dual Windows decision](2026-08-08-native-windows-pull-request-ci.md). Official self-hosted standby jobs and larger-runner benchmarks carry an explicit official-repository condition, so they are skipped rather than queued in a fork; their upstream behavior and the [failover model](2026-07-26-ci-failover-runbook.md) remain intact.

Credential-bearing workflows also require the official repository identity. This applies to the scheduled DeepSeek real-API job and the manual E2B, Azure OpenAI, and Anthropic jobs. The schedule remains in YAML because it is upstream behavior; a fork executes no credential-bearing job, and its repository administrator disables that workflow after `personal` becomes the default branch to suppress empty scheduled runs as well.

The npm dsh, vendor, and Landlock release entry jobs, the Python release entry job, and the GitHub Pages documentation build use the same identity condition, and every publication or deployment job repeats it. Their normal upstream pull-request validation and publication behavior is unchanged. The reusable Python executable builder remains available because fork pull-request CI calls its keyless Linux x64 target; documentation checks remain part of keyless CI without deploying a fork Pages site.

[The workflow policy tests](../../../../scripts/ci-workflow.spec.ts) pin each fork runner fallback, the aggregate dependency list, hosted-versus-self-hosted setup conditions, credential workflow conditions, retained upstream schedule, and release or Pages entry and publication conditions. YAML parsing is part of that focused test, while actionlint remains the GitHub Actions expression validator when available.

## Alternatives considered

**Use standard GitHub-hosted runners in every repository.** This would remove the identity branches, but it would replace the official repository's measured larger-runner capacity and its rehearsed failover path. Repository identity keeps the operational change local to forks.

**Require fork-specific repository variables for runner names.** GitHub expressions cannot provide reliable variable defaults for array-valued self-hosted labels, and an omitted variable would recreate the indefinite queue. A standard hosted fallback needs no fork setup and remains usable after repository recreation.

**Disable sensitive workflows only through repository settings.** This prevents scheduled execution while the setting remains intact, but it offers no defense after a workflow is re-enabled or copied to another fork. Code conditions fail closed; repository-level disabling additionally removes the empty scheduled runs.

## Consequences

Pull requests in `22zyfeng-collab/deepseek-harness` run the complete blocking keyless inventory on standard GitHub-hosted Linux capacity, with the existing independent native Windows inventory on standard GitHub-hosted Windows. They may take longer than the official larger-runner lanes, but they no longer depend on DeepSeek-owned runner configuration.

Forks cannot spend provider credentials or publish official packages through these workflow files. Until the real-API workflow is disabled in the fork settings, GitHub may still record scheduled runs whose only job is skipped. A transfer or rename of the official repository requires updating the identity constant and its policy assertions before official private runners, live tests, or releases can run under the new name.
