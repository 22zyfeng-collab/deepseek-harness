# 个人 Windows 运行时命令

[English](README.md) | 中文

这些脚本将 Windows `dsh` 命令绑定到一个通过 provenance 校验的个人版本。它们不读取 npm 全局安装，也不会任意选择某个 release 目录。

## 安装

先构建并激活运行时，再在 PowerShell 7 中执行：

```powershell
pwsh -NoProfile -File scripts/windows/personal-runtime/Install-PersonalRuntime.ps1
```

安装器会把命令复制到 `%LOCALAPPDATA%\DeepSeekHarness\bin`，把该目录加入用户 `PATH`，写入 `config.json`，将管理器、运行时和 home 根目录权限收紧到当前用户、SYSTEM 与 Administrators，并注册用户级登录任务 `DeepSeekHarness Personal Web`。默认值为：

- 源码：`D:\projects\deepseek-harness`
- 版本目录：`D:\apps\deepseek-harness`
- Web 工作目录：`D:\projects\vps项目`
- 状态目录：`%USERPROFILE%\.dsh`
- 监听地址：`127.0.0.1:3080`

## 命令

- `dsh ...` 解析 `current.json`，验证规范路径、provenance 哈希、完整产物清单与无链接约束，然后在不改变调用者工作目录的前提下调用该版本的 CLI。
- `Start-DeepSeekHarness` 隐藏启动当前版本，并记录准确的 PID、bin、工作目录与日志。
- `Stop-DeepSeekHarness` 只停止命令行与已记录版本匹配的 PID；它先请求 CLI 执行正常 dispose，30 秒后才使用强制终止兜底；若 3080 端口属于未受管理的进程，它会拒绝操作。
- `Update-DeepSeekHarness` 要求当前检出干净的 `personal` 分支，验证个人 `origin` 与官方 `upstream` URL，刷新 `upstream/master`，再快进到 `origin/personal`；随后在新的受 ACL 保护检出目录和私有 pnpm store 中不激活地构建，隔离验证 Web UI 与 RPC，激活已验收版本；若新服务健康检查失败，则回滚。

更新验收使用一次性 `DSH_HOME` 与随机 loopback 端口。它会拒绝运行目录内的 reparse point，并验证所有生成的 profile fallback 均指向该运行目录。若 `session.list` 报告任何正在执行的 turn，更新与回滚会拒绝切换。`PersonalRuntime.ps1 rollback` 使用同样的停止、指针交换、启动与恢复检查执行显式程序回滚。

管理器只在 `%LOCALAPPDATA%\DeepSeekHarness` 保存进程元数据与日志；Harness 会话和设置仍位于配置的 `DSH_HOME`。所有管理动作使用跨会话互斥锁。安装器会关闭管理器、运行时和全新 `DSH_HOME` 根目录的 ACL 继承，并且只向当前用户、SYSTEM 和 Administrators 授权。它不会修复带旧 junction 的非空 home；按本次迁移计划应先删除旧 home。

Web 服务通过健康检查后，`Install-DeepSeekHarnessPwa.ps1` 使用 Chrome 官方支持的 `WebAppInstallForceList` 策略，无需浏览器自动化即可安装 loopback PWA。脚本会保留列表中其他无关项目，对同名歧义安装 fail closed，并将应用 ID、卸载注册项、应用目录及策略值记录到 `%LOCALAPPDATA%\DeepSeekHarness\pwa.json`。该策略作用于本 Windows 用户下所有适用的 Chrome profile，而不只限于 `-VerificationProfileDirectory`；Chrome 会把它视为受管理策略，只要策略值存在，PWA 就会保持安装且用户不能自行卸载。
