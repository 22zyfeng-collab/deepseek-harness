# Agent Note: 可移植的个人 Web 运行时

Status: implemented

[English](2026-08-19-portable-personal-web-runtime.md) | 中文

## 问题

个人 Harness fork 需要从已审查源码运行 `dsh web`，同时不能解析到同版本的官方 npm 包、不能在构建期间修改实时安装，也不能让启动器跟随仓库和 pnpm 链接。单独的源码 checkout 无法提供不可变的安装身份，而旧全局 CLI 返回 HTTP 200 也不能证明正在运行哪个 commit、锁文件、包依赖图或前端。

## 决策

### 一个闭合的 Web 部署根目录

[`apps/web-runtime/package.json`](../../../../apps/web-runtime/package.json) 是私有且仅含依赖的部署根目录，包含 `@deepseek-ai/dsh`，以及 Web 组合中所有可达的必需工作区对等依赖。[`verify-runtime-closure`](../../../../scripts/verify-runtime-closure.ts) 默认同时检查该根目录和 Python SDK 根目录。它遍历 dependencies 和 optional dependencies，要求部署根目录提供每个非可选工作区对等依赖，并拒绝依赖 spec 不是 `workspace:` 的任何可达本地包。最后一条规则会阻止个人构建由匹配的已发布版本满足。

构建器只调用 `corepack pnpm@11.7.0`，根据冻结的锁文件安装依赖，运行仓库普通构建，并使用 pnpm legacy deploy，同时启用 hoisted linker、禁用自动安装对等依赖、启用本地工作区链接及 copy import method。它会恢复 legacy hoister 遗漏的直接依赖，在省略包内 `node_modules` 的同时复制链接目标，移除 `.bin` 链接区，并拒绝所有残留的符号链接或 junction。

### 以 commit 寻址的 release 与 provenance

[`build-personal-web-runtime.ts`](../../../../scripts/build-personal-web-runtime.ts) 在安装卷中暂存，再将完整目录重命名为 `releases/<personal-commit>`。它绝不会覆盖该目录。`provenance.json` 记录个人 commit、`HEAD`/`upstream/master` merge base、源分支与状态、锁文件 SHA-256、UTC 构建时间、固定的 pnpm 版本、Node 版本、bin 路径，以及其他每个文件按路径排序的路径／大小／SHA-256 清单。指针会固定 provenance 文件自身的 SHA-256，从而避免递归自哈希，同时覆盖该清单与构建身份。

生产构建要求干净的 `personal` 分支，并且 `HEAD == origin/personal`。在 Windows 上，生产构建器会先创建受 ACL 保护的全新 checkout 和私有 pnpm store，再在那里执行安装、闭包门禁、构建与部署；这样被忽略的 `node_modules` 和源目录就不属于生产信任边界。子进程会再次核对个人 fork 与官方 remote URL，并刷新两条 ref 后才写入 provenance。`--development` 是显式的临时根目录逃生口，其状态会写入 provenance；激活这种 release 时必须再次提供该 flag，只有该模式才能跳过仓库构建。

### 激活前验证

发布指针前，构建器会验证完整文件清单和稳定入口 `node_modules/@deepseek-ai/dsh/lib/bin.js`，再使用临时 `DSH_HOME`、`DSH_AGENTS_HOME` 和 workspace 目录启动这个普通 Node 入口。验收要求通过回环 HTTP 取得已构建 HTML，并获得成功的 `session.list` RPC 响应。进程停止后会删除临时状态；用户真实的 `.dsh` 不在操作范围内。

`build --no-activate` 会保留已验证 release，但不改变启动器状态。`activate --release <commit>` 会在发布前重复 provenance、产物、入口、前端和 API 检查。指针转换使用小型 journal，因此任一 JSON 重命名后进程中断时，读取器会先恢复转换；只有此时才发布 `current.json`，旧 current 值位于 `previous.json`。`rollback` 会先对 previous release 应用相同验证和冒烟测试，再互换两个指针。任一转换后，清理操作只会删除名称为完整小写 commit 且未被引用的真实目录；未知名称和非目录条目会保留并发出警告。启动器会将指针中规范的相对 release 与 bin 路径解析到安装根目录之下，并拒绝安装根到 release 的祖先链中的链接；不存在名为 `current` 的 junction 或符号链接。

## 验证

单元覆盖会变异直接和传递工作区 spec、对等依赖、产物字节、provenance、指针路径、包 junction 及 legacy-hoist 布局。它还会发布两个合成 release 并执行回滚。已构建运行时验收路径会在写入任何 current 指针前，通过普通 Node、前端 HTTP 响应和 Web API 运行真实部署结果。

## 考虑过的替代方案

**安装已发布的 `@deepseek-ai/dsh` 包。** 匹配的版本号不能证明字节来自个人源码或其锁文件。仅限工作区的依赖 spec 和部署期闭包验证会让源码关系保持显式。

**直接从 checkout 运行。** pnpm 链接、脏构建输出和可变分支状态会阻止启动器把进程归因到一组已审查产物。以 commit 寻址的副本和 provenance 使这种归因可以检查。

**使用 `current` junction。** junction 便于命令 shim 使用，但违反无链接产物要求，还会使遍历与替换行为成为另一个 Windows 专属信任依赖。经过验证的小型 JSON 指针让启动解析保持显式且可移植。

**复制文件后立即激活。** 仅检查文件存在会遗漏无法解析的运行时 import、缺失的前端产物及 profile/API 故障。暂存 release 会保持未激活，直到完整哈希和隔离 Web 冒烟测试通过；`--no-activate` 还允许安装层在单独激活前完成验收。

## 后果

**所得：** 个人构建可以归因到源码、上游 base、锁文件、工具链和完整字节；激活与回滚共用一条快速失败的验证路径；启动器只需要 Node 与稳定指针读取器；构建健康检查无法读取或改写用户既有状态。

**代价：** 平面部署根目录需要列出许多直接对等依赖，完整文件哈希会增加构建时间；current 和 previous 会复制包字节；仍然需要系统 Node；安装层必须 fetch 源码更新并管理 Windows 命令与登录任务。
