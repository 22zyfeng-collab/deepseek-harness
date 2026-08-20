# Agent Note: 个人 Fork 上游同步

Status: implemented

[English](2026-08-19-personal-fork-upstream-sync.md) | 中文

## 问题

个人运行分支需要接收官方修复，同时不能让 Fork 的官方代码镜像或实际运行环境含义不清。基于 reset 的镜像可能丢弃 Fork 中的意外提交；将官方更新直接合并进运行分支，则会绕过对官方变更及个人功能兼容性的评审。

## 决策

[上游同步工作流](../../../../.github/workflows/upstream-sync.yml)仅在 `22zyfeng-collab/deepseek-harness` 中运行，而且要求 `personal` 同时是默认分支与当前分支。每日 UTC `37 19 * * *` 定时任务和手动触发均使用仓库 `GITHUB_TOKEN`；作业只获得 `contents: write` 与 `pull-requests: write` 权限。

工作流将官方与 Fork 的 `master` ref 拉取至私有本地 ref，且不会执行其中的代码。它要求 Fork 提交是官方提交的祖先，使用普通 refspec push 官方 SHA，然后要求服务端 Fork ref 与该 SHA 相等。Fork 分叉、非快进竞态、分支规则拒绝或 push 后不一致都会让运行失败，且不会改写历史。

当 `personal` 尚未包含官方提交时，系统只保留一个可复用的 `master` 到 `personal` 拉取请求。工作流会刷新已有请求，找不到时才创建，但绝不会合并或部署。GitHub 会将 `GITHUB_TOKEN` 产生的 `pull_request` 工作流运行置于需要批准的状态，因此维护者需先批准工作流运行；检查通过与拉取请求批准是两项独立的晋升要求。

[静态策略](../../../../.github/upstream-sync/policy.mjs)固定仓库身份、触发器、最小权限、祖先证明、普通 push、远端精确校验、拉取请求方向以及不存在自动合并命令。其变异测试与版本库工作流校验会在仓库静态 CI 中运行；actionlint 另行校验 GitHub Actions 语法。

## 曾考虑的替代方案

**将 Fork 镜像 force reset 到官方 ref。** 这样能在普通分叉后保证相等，但会销毁意外或未授权 Fork 提交的证据。让同步失败可暴露异常历史，并要求显式修复。

**将官方提交合并进 Fork 镜像。** 合并提交可以保留两侧历史，但 `master` 将不再精确标识官方版本。普通快进要求使镜像保持可审计。

**自动将官方更新合并进 `personal`。** 这样能最大限度缩短更新延迟，但会把未经评审的官方变更放入日常运行分支。拉取请求保留兼容性评审、CI 与明确的晋升节点。

**使用个人访问令牌。** PAT 可以免去由 `GITHUB_TOKEN` 创建拉取请求时所需的工作流运行批准，但会增加长期 secret 与更宽的权限。当 Fork 设置允许创建拉取请求，且 `master` 规则允许直接快进 push 时，仓库级工作流令牌已经足够。

## 后果

Fork 必须以 `personal` 为默认分支，允许 Actions 创建拉取请求，并配置 `master` 规则以接受工作流的普通 push。CI 开始前，维护者必须批准生成的工作流运行。GitHub 可能延迟定时任务，官方变更也必须等待检查与评审后才能进入 `personal`。

作为回报，`master` 始终可以逐字节归因于某个官方提交，意外历史会显式失败，而运行分支只通过可审计的拉取请求接收官方变更。静态策略使削弱禁止 force 与禁止自动合并规则的行为必须成为经过评审的代码变更，而非不受注意的 YAML 编辑。
