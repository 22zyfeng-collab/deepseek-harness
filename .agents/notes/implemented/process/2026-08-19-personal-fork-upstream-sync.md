# Agent Note: Personal fork upstream synchronization

Status: implemented

English | [中文](2026-08-19-personal-fork-upstream-sync.zh.md)

## Problem

A personal runtime branch needs upstream fixes without making the fork's official-code mirror or the running environment ambiguous. A reset-based mirror could discard unexpected fork commits, while merging upstream directly into the runtime branch would bypass review of upstream changes and personal compatibility.

## Decision

[The upstream synchronization workflow](../../../../.github/workflows/upstream-sync.yml) runs only in `22zyfeng-collab/deepseek-harness` when `personal` is the default and current branch. Its daily `37 19 * * *` UTC schedule and manual dispatch use the repository `GITHUB_TOKEN`; the job receives only `contents: write` and `pull-requests: write`.

The workflow fetches the official and fork `master` refs into private local refs without executing their code. It requires the fork commit to be an ancestor of the official commit, pushes the official SHA with an ordinary refspec, and then requires the server-side fork ref to equal that SHA. A divergent fork, non-fast-forward race, branch-rule rejection, or post-push mismatch fails without rewriting history.

An official commit absent from `personal` produces one reusable `master` to `personal` pull request. The workflow refreshes an open request or creates it, but never merges or deploys it. GitHub places `pull_request` workflow runs caused by `GITHUB_TOKEN` in an approval-required state, so a maintainer first approves the workflow run; passing checks and pull request approval remain separate promotion requirements.

[The static policy](../../../../.github/upstream-sync/policy.mjs) fixes the repository identity, triggers, minimal permissions, ancestry proof, ordinary push, exact remote verification, pull request direction, and absence of automatic merge commands. Its mutation tests and tracked-workflow validation run in the repository's static CI; actionlint separately validates GitHub Actions syntax.

## Alternatives considered

**Force-reset the fork mirror to the official ref.** This would guarantee equality after ordinary divergence, but it would destroy evidence of an accidental or unauthorized fork commit. Failing makes the unexpected history visible and requires an explicit repair.

**Merge official commits into the fork mirror.** A merge commit would preserve both histories, but `master` would cease to identify the exact official revision. The ordinary fast-forward requirement keeps the mirror auditable.

**Merge upstream automatically into `personal`.** This would minimize update delay, but it would place unreviewed official changes into the daily runtime line. A pull request preserves compatibility review, CI, and a deliberate promotion point.

**Use a personal access token.** A PAT could avoid the workflow-run approval required for a pull request created by `GITHUB_TOKEN`, but it adds a long-lived secret and wider authority. The repository-scoped workflow token is sufficient when the fork settings permit pull request creation and the `master` rules permit direct fast-forward pushes.

## Consequences

The fork must keep `personal` as its default branch, allow Actions to create pull requests, and configure `master` rules to accept the workflow's ordinary push. A maintainer must approve the generated workflow runs before CI starts. GitHub may delay scheduled work, and upstream changes wait for checks and review before reaching `personal`.

In return, `master` remains byte-for-byte attributable to an official commit, unexpected history fails visibly, and the runtime branch receives upstream changes only through an auditable pull request. The static policy makes weakening the no-force and no-auto-merge rules a reviewed code change rather than an unnoticed YAML edit.
