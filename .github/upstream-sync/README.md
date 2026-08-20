# Personal fork upstream synchronization

English | [中文](README.zh.md)

This directory owns the static policy for [the upstream synchronization workflow](../workflows/upstream-sync.yml). The workflow runs from the public `22zyfeng-collab/deepseek-harness` fork's `personal` default branch every day at 19:37 UTC (03:37 Asia/Shanghai) and through manual dispatch.

The workflow fetches `deepseek-ai/deepseek-harness:master`, proves the fork's `master` is an ancestor, and pushes the exact upstream commit with an ordinary fast-forward push. It reads the server-side ref after the push and fails unless the fork's `master` equals the upstream SHA. Divergence, a concurrent ref change, or a rejected push stops the run; the workflow never force-pushes.

When `personal` does not contain the synchronized commit, the workflow updates the existing `master` to `personal` pull request or creates one. It never merges or deploys the pull request. Under [GitHub's `GITHUB_TOKEN` behavior](https://docs.github.com/en/actions/concepts/security/github_token), the resulting `pull_request` workflow runs enter an approval-required state; a maintainer with write access must select **Approve workflows to run** before CI starts. Passing checks and pull request approval remain separate promotion requirements for the daily runtime branch.

The fork must use `personal` as its default branch, grant workflows read/write repository permission, and allow GitHub Actions to create pull requests. Branch rules for `personal` should require the chosen checks and human approval. Rules for `master` must permit this workflow's direct fast-forward push; the workflow cannot and does not bypass branch protection.

Run the repository policy locally with `pnpm run test:upstream-sync-policy`. The check executes focused mutation tests and then validates the tracked YAML. `actionlint .github/workflows/upstream-sync.yml` supplies the complementary GitHub Actions syntax check.
