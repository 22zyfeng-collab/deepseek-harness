# Agent Note: 个人 Fork 的无密钥 CI

Status: implemented

[English](2026-08-20-personal-fork-keyless-ci.md) | 中文

## 问题

公开的个人 Fork 会继承依赖官方仓库基础设施的 workflow 文件。它的拉取请求会在仅限组织使用的 Linux 和 Windows runner 标签上无限排队，master 推送也会等待私有自托管热备池。定时真实 API 测试与发布 workflow 还会在按设计不保存提供方或 registry 凭据的仓库中启动。

官方仓库仍然需要大型 runner 选择、自托管故障切换演练、真实 API 定时任务与发布路径。全局替换这些定义会让 Fork 可运行，却会削弱上游的运行模型。

## 决策

[CI](../../../../.github/workflows/ci.yml) 只允许 `deepseek-ai/deepseek-harness` 选择仅限组织使用或自托管的 runner。其他仓库中的 3 个主要 Linux 拉取请求作业与 `all checks passed` 均使用 `ubuntu-latest`；独立的原生 Windows 作业使用 `windows-2025`。Fork 通道将 gate、coverage、Oxlint 与 publint 并发限制为 2 个工作进程，并将 snapshot 并发限制为 4 个，使其匹配标准托管容量而非官方 16 核池。官方仓库保留既有的大型 runner 默认值、工作进程数量，以及 `DSH_CI_FAILOVER_LINUX` 或 `DSH_CI_FAILOVER_WINDOWS` 自托管分支。缓存、浏览器安装与工作进程数量条件只会在相同的官方身份下识别自托管模式，因此 Fork 中的变量无法让作业在托管机器上运行时只选择私有 runner 设置的一部分。

必需的 `all checks passed` 作业保留精确的阻断依赖列表：3 个主要 Node 作业、Node 兼容性、无密钥 Python SDK、发布形态的 Python 运行时，以及由 Wine 承载的 Windows 检查。原生 Windows 作业依据上游的 [Windows 双路径决策](2026-08-08-native-windows-pull-request-ci.md)继续独立报告。官方自托管热备作业与大型 runner 基准测试带有明确的官方仓库条件，因此会在 Fork 中跳过而不是排队；上游行为与[故障切换模型](2026-07-26-ci-failover-runbook.md)保持不变。

使用凭据的 workflow 同样要求官方仓库身份，包括定时 DeepSeek 真实 API 作业，以及手动 E2B、Azure OpenAI 与 Anthropic 作业。YAML 保留定时配置，因为它属于上游行为；Fork 不会执行任何使用凭据的作业，而仓库管理员会在 `personal` 成为默认分支后禁用该 workflow，从而连空的定时运行也不再产生。

npm dsh、vendor 与 Landlock 发布入口作业、Python 发布入口作业，以及 GitHub Pages 文档构建使用相同的身份条件；每个发布或部署作业会重复该条件。它们在上游拉取请求中的常规验证与发布行为保持不变。可复用的 Python 可执行文件构建器仍然可用，因为 Fork 拉取请求 CI 会调用其无密钥 Linux x64 目标；文档检查继续作为无密钥 CI 的一部分运行，但不会部署 Fork Pages 站点。

[Workflow 策略测试](../../../../scripts/ci-workflow.spec.ts)固定每个 Fork runner 回退、聚合作业依赖列表、托管与自托管设置条件、凭据 workflow 条件、保留的上游定时任务，以及发布或 Pages 入口与发布条件。该聚焦测试会解析 YAML；actionlint 可用时仍负责校验 GitHub Actions 表达式。

## 曾考虑的替代方案

**在每个仓库中都使用标准 GitHub 托管 runner。** 这样可以删除身份分支，但会替换官方仓库经过测量的大型 runner 容量及已演练的故障切换路径。仓库身份条件将运行变更限定在 Fork。

**要求 Fork 配置 runner 名称仓库变量。** GitHub 表达式无法为数组形式的自托管标签提供可靠默认值，缺失变量也会再次造成无限排队。标准托管回退无需配置 Fork，并且在重建仓库后仍然可用。

**只通过仓库设置禁用敏感 workflow。** 只要该设置保持不变，这可以阻止定时执行，但 workflow 重新启用或复制到其他 Fork 后便不再提供防护。代码条件采用 fail-closed；仓库级禁用则进一步消除空的定时运行。

## 后果

`22zyfeng-collab/deepseek-harness` 中的拉取请求会在标准 GitHub 托管 Linux 容量上运行完整的阻断性无密钥检查清单，并在标准 GitHub 托管 Windows 上运行既有的独立原生 Windows 检查清单。它们可能比官方大型 runner 通道耗时更长，但不再依赖 DeepSeek 拥有的 runner 配置。

Fork 无法通过这些 workflow 文件消耗提供方凭据或发布官方软件包。在 Fork 设置中禁用真实 API workflow 之前，GitHub 仍可能记录只有一个已跳过作业的定时运行。如果官方仓库发生转移或更名，必须先更新身份常量及其策略断言，官方私有 runner、实时测试或发布才能在新名称下运行。
