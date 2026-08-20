# 个人 Fork 上游同步

[English](README.md) | 中文

本目录负责[上游同步工作流](../workflows/upstream-sync.yml)的静态策略。工作流只从公开 Fork `22zyfeng-collab/deepseek-harness` 的默认分支 `personal` 运行，每天于 UTC 19:37（Asia/Shanghai 03:37）执行，也支持手动触发。

工作流会拉取 `deepseek-ai/deepseek-harness:master`，证明 Fork 的 `master` 是其祖先，然后通过普通快进 push 写入完全相同的官方提交。push 后，它会读取服务端 ref；只有 Fork 的 `master` 等于官方 SHA 才会成功。分支发生分叉、ref 被并发修改或 push 被拒绝时，运行都会停止；工作流绝不 force push。

当 `personal` 尚未包含同步后的提交时，工作流会更新已有的 `master` 到 `personal` 拉取请求，找不到时才创建。它绝不会合并或部署该拉取请求。按照 [GitHub 的 `GITHUB_TOKEN` 行为](https://docs.github.com/en/actions/concepts/security/github_token)，相应的 `pull_request` 工作流运行会进入需要批准的状态；具有写入权限的维护者必须先选择 **Approve workflows to run**，CI 才会开始。检查通过与拉取请求批准是变更进入日常运行分支的两项独立要求。

Fork 必须以 `personal` 为默认分支，向工作流授予仓库读写权限，并允许 GitHub Actions 创建拉取请求。`personal` 的分支规则应要求选定的检查与人工批准。`master` 的规则必须允许该工作流直接执行快进 push；工作流不能也不会绕过分支保护。

使用 `pnpm run test:upstream-sync-policy` 在本机运行仓库策略。该检查会执行聚焦的变异测试，再验证纳入版本控制的 YAML。`actionlint .github/workflows/upstream-sync.yml` 提供互补的 GitHub Actions 语法检查。
