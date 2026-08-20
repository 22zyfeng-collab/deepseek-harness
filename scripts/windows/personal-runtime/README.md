# Personal Windows runtime commands

English | [中文](README.zh.md)

These scripts bind the Windows `dsh` command to one provenance-verified personal release. They do not read the global npm installation and never select an arbitrary release directory.

## Install

Build and activate a runtime first, then run from PowerShell 7:

```powershell
pwsh -NoProfile -File scripts/windows/personal-runtime/Install-PersonalRuntime.ps1
```

The installer copies the commands to `%LOCALAPPDATA%\DeepSeekHarness\bin`, adds that directory to the user `PATH`, writes `config.json`, hardens the manager/install/home roots to the current user, SYSTEM, and Administrators, and registers the user-level `DeepSeekHarness Personal Web` logon task. Its defaults are:

- source: `D:\projects\deepseek-harness`
- releases: `D:\apps\deepseek-harness`
- Web workspace: `D:\projects\vps项目`
- state: `%USERPROFILE%\.dsh`
- listener: `127.0.0.1:3080`

## Commands

- `dsh ...` resolves `current.json`, verifies its canonical paths, provenance hash, complete artifact inventory, and absence of links, then invokes that release's CLI without changing the caller's working directory.
- `Start-DeepSeekHarness` starts the current release hidden and records its exact PID, bin, workspace, and logs.
- `Stop-DeepSeekHarness` stops only the PID whose command line matches the recorded release. It requests the CLI's normal dispose path first, uses a forced fallback only after 30 seconds, and refuses an unowned process on port 3080.
- `Update-DeepSeekHarness` requires a clean checked-out `personal` branch, verifies the personal `origin` and official `upstream` URLs, refreshes `upstream/master`, fast-forwards to `origin/personal`, builds without activation in a fresh ACL-protected checkout and private pnpm store, validates the isolated Web UI and RPC, activates the accepted release, and rolls back if the new service does not pass health checks.

The update validation uses a disposable `DSH_HOME` and random loopback port. It rejects reparse points inside the release and verifies that every generated profile fallback points into that release. Update and rollback refuse to switch while `session.list` reports a running turn. `PersonalRuntime.ps1 rollback` performs the same stop, pointer swap, start, and recovery checks for an explicit program rollback.

The manager stores only process metadata and logs under `%LOCALAPPDATA%\DeepSeekHarness`; Harness sessions and settings remain under the configured `DSH_HOME`. All manager actions use a cross-session operation lock. The installer removes ACL inheritance from the manager, install, and fresh `DSH_HOME` roots and grants access only to the current user, SYSTEM, and Administrators. It is intentionally not a repair tool for an existing non-empty home with legacy junctions; delete the old home first when performing the planned migration.

After the Web service is healthy, `Install-DeepSeekHarnessPwa.ps1` uses Chrome's supported `WebAppInstallForceList` policy to install the loopback PWA without browser automation. It preserves unrelated list entries, fails closed on ambiguous same-name installs, and records the resulting app id, uninstall registration, application directory, and policy value in `%LOCALAPPDATA%\DeepSeekHarness\pwa.json`. The policy is scoped to this Windows user and all applicable Chrome profiles, not just `-VerificationProfileDirectory`; Chrome treats it as managed, so the PWA stays installed while the policy value exists.
