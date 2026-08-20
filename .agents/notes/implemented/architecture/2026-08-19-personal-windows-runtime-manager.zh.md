# Agent Note: 个人 Windows 运行时管理器

Status: implemented

[English](2026-08-19-personal-windows-runtime-manager.md) | 中文

## 问题

覆盖 npm 安装的 `@deepseek-ai/dsh` 目录，会让命令看似运行个人代码，但它的包身份、shim、备份副本、profile 链接和更新源仍属于公共包。直接从源码检出目录启动虽然避免了这种虚假身份，却让每个运行中的 profile 依赖可变的仓库和 `node_modules`。两种方式都不能提供稳定 commit、闭合运行时，以及安全且可重复的更新与回滚操作。

Windows 进程控制还存在第二个所有权问题。3080 端口可能属于任何 Node 进程，过期 PID 以后也可能标识一个无关进程。更新命令不能把端口冲突或 PID 重用变成停止其他应用的权限。

## 决策

[可移植 Web 运行时](../../../../scripts/build-personal-web-runtime.ts)生成按 commit 寻址、无 symlink 的 release 和经过认证的相对指针。[Windows 管理器](../../../../scripts/windows/personal-runtime/PersonalRuntime.ps1)只读取 `current.json`；每次调用前都会验证指针形状、provenance 摘要、release commit、固定 CLI 路径、完整文件清单与每个产物哈希。它用于在执行前发现漂移，但不是阻止同一 Windows 用户同时修改代码与验证状态的操作系统安全边界。

`dsh` 保留调用者工作目录。受管理 Web 服务单独配置 workspace、`DSH_HOME`、loopback 地址和端口。home 使用受保护 ACL，仅允许当前用户、SYSTEM 和 Administrators 访问。只有前端、`host.describe` 与 workspace cwd 全部通过后，启动操作才记录准确的 release bin 与子进程 PID。停止操作要求已记录 PID 的实时命令行仍包含该准确 bin。一个小型启动器轮询管理器拥有的标记，并在 Node 进程内发出 `SIGTERM`，从而进入 CLI 的正常异步 dispose 路径；强制终止只作为有界兜底。若端口被占用却没有匹配的管理器状态，操作会失败关闭。

`Update-DeepSeekHarness` 只接受当前检出、干净的 `personal` 分支；本地 revision 必须能够快进到 `origin/personal`，随后与其完全相等。它验证个人 Fork 与官方 remote URL，刷新 `origin/personal` 和 `upstream/master`，调用 `corepack pnpm@11.7.0`，在全新受 ACL 保护的 checkout 和私有 pnpm store 中先构建但不激活，再使用一次性 home 与随机 loopback 端口启动候选版本。验收会拒绝 release 中的 reparse point，检查前端与 RPC、检查已配置 workspace，并要求所有生成的 profile fallback 均解析到候选 release 内。切换前一刻，`session.list` 中不得存在 running agent。只有此后，更新才停止旧的受管理进程、激活新指针并在 3080 端口启动。若激活、指针发布尾段或健康检查失败，管理器会重新读取 `current.json`，并恢复原始指针与服务。显式回滚使用相同的静止、指针、启动与恢复检查。管理动作在受 ACL 保护的管理器根目录持有跨会话文件锁。

安装器把稳定命令 shim 放入 `%LOCALAPPDATA%\DeepSeekHarness\bin`，只将此目录加入用户 `PATH`，并注册一个受限、交互式用户登录任务。该任务使用已配置 workspace 隐藏启动同一个验证管理器，不会嵌入某个 release 路径。

loopback 服务健康后，新 Chrome 应用通过 Chrome 的 `WebAppInstallForceList` 用户策略安装。安装器保留策略列表中其他无关项目，解析带引号的 profile 参数，同名安装歧义时 fail closed，并同时验证 Chrome 卸载注册项和 `_crx_<app-id>` 应用目录。该策略作用于此 Windows 用户下所有适用的 Chrome profile，而不只限于验收所用 profile。这明确是在策略存在期间由浏览器管理、用户不能卸载的 PWA，而不是用 `--app` 制作快捷方式后宣称已经安装应用。

## 曾考虑的替代方案

**继续把构建产物复制进 npm 全局包。** 拒绝：包元数据和 profile fallback 仍指向公共安装，每次运行都在改变唯一可运行副本，而且每次复制前备份会累积数百 MB，却不能提供 commit 寻址回滚。

**直接从检出目录运行 TypeScript。** 拒绝：启动器依赖仓库专用 loader 与 tsconfig 状态，生成的 profile fallback 指向可变 workspace 依赖；修改或移动检出目录都可能破坏运行中的 profile。

**让 `current` 指向目录 junction。** 拒绝：运行时承诺无链接且可以通过 provenance 追溯。小型 JSON 指针可检查、受哈希约束且可替换，不会让每个消费者继承目录跳转语义。

**停止任何监听 3080 的进程。** 拒绝：端口不是所有权令牌。管理器会同时核对 PID、命令行、已记录 bin 与 listener；否则要求操作员先解决冲突。

**创建 Chrome `--app` 快捷方式。** 拒绝：它会打开特定站点窗口，但不能证明 Chrome 已注册 PWA。策略路径具有受支持的安装契约和可审计的操作系统产物。

## 后果

源码检出目录仍是构建更新所必需，但已验收 release 的执行不再依赖它。每个程序版本都会占用磁盘，直到显式保留操作删除；管理器保留一步回滚的指针状态，但不会把已删除的用户数据当成回滚资产。

更新器会明确拒绝本地提交、脏文件、分叉历史、异常 remote 身份、正在运行的 turn、未受管理的端口所有者、异常指针、产物漂移、外部 fallback 目标及失败的 Web 健康检查。静止检查与 shutdown 标记会紧接执行，但公开 RPC 没有停止接收新请求的原语，因此两者不是服务端原子 drain。状态清空后，用户必须重新填写凭据。只要策略值仍存在，Chrome 就会把该 PWA 显示为由策略管理并保持安装。
