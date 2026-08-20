# 个人 Web 运行时部署根目录

[English](README.md) | 中文

`dsh-personal-web-runtime` 是私有且仅含依赖的 pnpm 部署根目录，用于从当前 checkout 构建可移植的 `dsh web` 安装。它的直接依赖包含 `@deepseek-ai/dsh`，以及可达 Web 依赖图中的所有必需工作区对等依赖。[`verify-runtime-closure`](../../scripts/verify-runtime-closure.ts) 会拒绝缺失的对等依赖，以及任何未使用 `workspace:` spec 的可达工作区依赖，因此部署无法静默替换为注册表中的同版本包。

## 构建与激活

所有包管理器操作都使用 `corepack pnpm@11.7.0`。生产构建只接受干净的 `personal` 分支，并要求其 `HEAD` 等于 `origin/personal`；它会根据冻结的锁文件安装依赖、构建仓库、以 legacy hoisted linker 和 copy import method 部署、实体化链接、写入 provenance、验证每个产物，并使用隔离的临时 `DSH_HOME` 启动部署后的普通 Node 入口。激活前，冒烟测试要求前端、回环 HTTP 响应和成功的 `session.list` Web API 响应均可用。

```powershell
pnpm run runtime:web:build -- --install-root D:\apps\deepseek-harness
pnpm run runtime:web:build -- --install-root D:\apps\deepseek-harness --no-activate
pnpm run runtime:web:verify -- --install-root D:\apps\deepseek-harness --release <commit>
pnpm run runtime:web:activate -- --install-root D:\apps\deepseek-harness --release <commit>
pnpm run runtime:web:rollback -- --install-root D:\apps\deepseek-harness
```

`--no-activate` 会在 `releases/<commit>` 下留下已完整验证的 release，但不改变启动器状态。`activate` 会在轮换指针前再次执行产物验证和隔离 Web 冒烟测试。`rollback` 会先验证并冒烟测试 `previous.json`，再将它与 `current.json` 互换。`--development` 仅在显式指定安装根目录时允许脏工作树或非 `personal` 源；激活这种 release 时必须再次提供该 flag。`--skip-build` 只可在该开发模式下使用。

## 启动器指针

`current.json` 和 `previous.json` 是普通文件，不是文件系统链接。启动器读取 `releasePath` 和 `binRelativePath`，将二者拼接到安装根目录之下，再使用系统 Node 可执行文件调用结果。稳定入口为 `node_modules/@deepseek-ai/dsh/lib/bin.js`。每个指针还通过 SHA-256 固定 `provenance.json`；release 路径必须是规范的 `releases/<40-character-commit>` 值，读取器会拒绝绝对路径、路径穿越、其他分隔符和未知 schema 版本。

## Provenance 与不可变性

每个 release 的 `provenance.json` 记录个人 commit、上游 merge base、源分支与状态、锁文件 SHA-256、UTC 构建时间、精确的 pnpm 和 Node 版本、运行时入口，以及其他每个文件按路径排序的 `{path,size,sha256}` 记录。验证会拒绝缺失、额外、已变更、非普通文件、符号链接和 junction 产物。构建器绝不会覆盖既有 `releases/<commit>` 目录；它会改为重新验证并冒烟测试有效的既有 release。

构建器不会读取、迁移或删除用户真实的 `.dsh`。其健康检查会在临时目录下创建 `DSH_HOME` 和 `DSH_AGENTS_HOME`，并在子进程停止后删除该目录。Windows 命令 shim、登录任务、源码更新和用户状态清理由安装层负责，不属于本部署根目录。

## 已知限制

- release 需要兼容的系统 Node（`^22.19.0 || >=24.0.0`）；不会捆绑 Node 本身。
- 生产源验证使用本地 `origin/personal` 和 `upstream/master` ref；构建器不会 fetch 或修改 Git remote。
- 激活或回滚后，会删除名称为 40 位小写 commit、且未被引用的真实目录。未知名称和非目录条目会保留并发出警告。
