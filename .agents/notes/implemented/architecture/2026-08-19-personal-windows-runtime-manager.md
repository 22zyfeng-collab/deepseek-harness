# Agent Note: Personal Windows runtime manager

Status: implemented

English | [中文](2026-08-19-personal-windows-runtime-manager.zh.md)

## Problem

Overwriting an npm-installed `@deepseek-ai/dsh` tree made the command appear to run personal code while its package identity, shims, backup copies, profile links, and update source still belonged to the public package. Starting from a source checkout avoided that false identity but made every running profile depend on a mutable repository and its `node_modules`. Neither route gave a stable commit, a closed runtime, or a safe repeatable update and rollback operation.

Windows process control introduced a second ownership problem. Port 3080 can belong to any Node process, and a stale PID can later identify an unrelated process. An update command must not turn a port collision or PID reuse into permission to stop another application.

## Decision

[The portable Web runtime](../../../../scripts/build-personal-web-runtime.ts) produces commit-addressed, symlink-free releases and authenticated relative pointers. [The Windows manager](../../../../scripts/windows/personal-runtime/PersonalRuntime.ps1) consumes only `current.json`; it verifies the pointer shape, provenance digest, release commit, fixed CLI path, complete file inventory, and every artifact hash before invocation. This detects drift before execution; it is not an OS security boundary against the same Windows user modifying both code and verification state.

`dsh` preserves the caller's working directory. The managed Web service has a separately configured workspace, `DSH_HOME`, loopback address, and port. The home has protected ACLs limited to the current user, SYSTEM, and Administrators. Start records the exact release bin and child PID only after the frontend, `host.describe`, and workspace cwd pass. Stop requires that the recorded PID's live command line still contains that exact bin. A small launcher polls a manager-owned marker and emits `SIGTERM` inside the Node process, reaching the CLI's normal asynchronous disposal path; forced termination is a bounded fallback. An occupied port without matching manager state fails closed.

`Update-DeepSeekHarness` accepts only a clean checked-out `personal` branch whose local revision can fast-forward to and then equal `origin/personal`. It verifies the configured fork and official remote URLs, refreshes both `origin/personal` and `upstream/master`, invokes `corepack pnpm@11.7.0`, builds without activation in a fresh ACL-protected checkout with a private pnpm store, and boots the candidate on a random loopback port with a disposable home. Acceptance rejects release reparse points, checks the frontend and RPC, checks the configured workspace, and requires every generated profile fallback to resolve inside the candidate release. Immediately before switching, `session.list` must contain no running agent. Only then does update stop the old managed process, activate the new pointer, and start it on port 3080. A failed activation, pointer publication tail, or health check is detected by rereading `current.json`; recovery restores the original pointer and service. Explicit rollback applies the same quiescence, pointer, start, and recovery checks. Manager operations hold a cross-session file lock in the ACL-protected manager root.

The installer places stable command shims under `%LOCALAPPDATA%\DeepSeekHarness\bin`, adds only that directory to the user `PATH`, and registers one limited, interactive user logon task. The task starts the same verified manager hidden with the configured workspace; it does not embed a release path.

The fresh Chrome app is installed through Chrome's `WebAppInstallForceList` user policy after the loopback service is healthy. The installer preserves unrelated policy list entries, parses quoted profile arguments, fails closed when same-name installations are ambiguous, and verifies both Chrome's uninstall registration and `_crx_<app-id>` application directory. The policy applies to all applicable Chrome profiles for the Windows user, not only the profile used for verification. This is deliberately a browser-managed, non-user-removable PWA while the policy exists, not a shortcut made with `--app` and reported as an installed app.

## Alternatives considered

**Keep copying build output into the global npm package.** Rejected: package metadata and profile fallbacks still name the public installation, every run mutates the only runnable copy, and backup-on-copy accumulates hundreds of megabytes without giving a commit-addressed rollback.

**Run TypeScript directly from the checkout.** Rejected: the launcher needs repository-specific loader and tsconfig state, generated profile fallbacks point into mutable workspace dependencies, and changing or moving the checkout can break a running profile.

**Point `current` at a directory junction.** Rejected: the runtime promise is link-free and provenance-addressed. A small JSON pointer is inspectable, hash-bound, and replaceable without giving directory traversal semantics to every consumer.

**Stop whichever process listens on port 3080.** Rejected: a port is not an ownership token. The manager uses PID, command line, recorded bin, and listener agreement, and otherwise asks the operator to resolve the collision.

**Create a Chrome `--app` shortcut.** Rejected: it opens a site-specific window but does not prove Chrome registered the PWA. The policy route has a supported install contract and auditable OS artifacts.

## Consequences

The source checkout remains necessary for building updates, but not for executing an accepted release. Every program version consumes disk space until an explicit retention operation removes it; the manager retains pointer state for one-step rollback and does not treat deleted user data as a rollback asset.

The updater intentionally refuses local commits, dirty files, divergent history, unexpected remote identities, a running turn, an unmanaged port owner, a malformed pointer, artifact drift, external fallback targets, and a failed Web health check. The quiescence check and shutdown marker are consecutive but not an atomic server-side drain because the public RPC has no stop-accepting primitive. Users must re-enter credentials after a state reset. Chrome displays the PWA as policy-managed and keeps it installed while that policy value remains.
