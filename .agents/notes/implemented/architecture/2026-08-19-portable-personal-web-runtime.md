# Agent Note: Portable personal Web runtime

Status: implemented

English | [中文](2026-08-19-portable-personal-web-runtime.zh.md)

## Problem

A personal Harness fork needs to run `dsh web` from reviewed source without resolving same-version official npm packages, mutating a live installation during a build, or making a launcher follow repository and pnpm links. A source checkout alone does not provide an immutable installation identity, and an HTTP 200 from an old global CLI does not establish which commit, lockfile, package graph, or frontend is running.

## Decision

### One closed Web deploy root

[`apps/web-runtime/package.json`](../../../../apps/web-runtime/package.json) is a private, dependency-only deploy root containing `@deepseek-ai/dsh` and every required workspace peer reachable from the Web composition. [`verify-runtime-closure`](../../../../scripts/verify-runtime-closure.ts) checks both this root and the Python SDK root by default. It traverses dependencies and optional dependencies, requires every non-optional workspace peer at the deploy root, and rejects every reachable local package whose dependency spec is not `workspace:`. The last rule prevents a matching published version from satisfying a personal build.

The builder invokes only `corepack pnpm@11.7.0`, installs from the frozen lockfile, runs the ordinary repository build, and uses pnpm's legacy deploy with the hoisted linker, automatic peer installation disabled, local workspace linking enabled, and the copy import method. It restores direct dependencies omitted by the legacy hoister, copies link targets while omitting package-local `node_modules`, removes `.bin` link farms, and rejects every remaining symbolic link or junction.

### Commit-addressed releases and provenance

[`build-personal-web-runtime.ts`](../../../../scripts/build-personal-web-runtime.ts) stages on the installation volume and renames a completed tree to `releases/<personal-commit>`. It never overwrites that directory. `provenance.json` records the personal commit, `HEAD`/`upstream/master` merge base, source branch/state, lockfile SHA-256, UTC build time, pinned pnpm version, Node version, bin path, and a sorted path/size/SHA-256 inventory of every other file. The pointer pins the provenance file's own SHA-256, avoiding a recursive self-hash while covering both the inventory and build identity.

Production builds require a clean `personal` branch with `HEAD == origin/personal`. On Windows the production builder first creates an ACL-protected fresh checkout and private pnpm store, then runs the install, closure gate, build, and deploy there; this keeps ignored `node_modules` and the source tree outside the production trust boundary. The child revalidates the fork and official remote URLs and refreshes both refs before writing provenance. `--development` is an explicit temporary-root escape hatch recorded in provenance; activating such a release requires the flag again, and skipping the repository build is available only in that mode.

### Verification before activation

Before publishing a pointer, the builder verifies the complete file inventory and stable entry `node_modules/@deepseek-ai/dsh/lib/bin.js`, then starts that plain-Node entry with temporary `DSH_HOME`, `DSH_AGENTS_HOME`, and workspace directories. Acceptance requires the built HTML over loopback HTTP and a successful `session.list` RPC response. The temporary state is removed after the process stops; the user's actual `.dsh` is outside the operation.

`build --no-activate` preserves the verified release without changing launcher state. `activate --release <commit>` repeats provenance, artifact, entry, frontend, and API checks before publication. Pointer transitions use a small journal so a process interruption after either JSON rename is recovered before any reader returns; only then does the replacement publish `current.json`, with the former current value in `previous.json`. `rollback` applies the same verification and smoke to the previous release before swapping the two pointers. After either transition, pruning removes only unreferenced real directories whose names are full lowercase commits; unknown names and non-directory entries remain with warnings. Launchers resolve the pointer's canonical relative release and bin paths beneath the installation root and reject links in the install-root/release ancestor chain; no junction or symlink named `current` exists.

## Verification

Unit coverage mutates direct and transitive workspace specs, peers, artifact bytes, provenance, pointer paths, package junctions, and legacy-hoist layouts. It also publishes two synthetic releases and rolls them back. The built-runtime acceptance path exercises the real deploy result through plain Node, the frontend HTTP response, and the Web API before any current-pointer write.

## Alternatives considered

**Install the published `@deepseek-ai/dsh` package.** A matching version number does not prove that personal source or its lockfile supplied the bytes. Workspace-only dependency specs and deploy-time closure verification keep the source explicit.

**Run directly from the checkout.** pnpm links, dirty build outputs, and mutable branch state prevent a launcher from attributing a process to one reviewed artifact set. Commit-addressed copies and provenance make that attribution checkable.

**Use a `current` junction.** A junction is convenient for command shims but violates the link-free artifact requirement and makes traversal and replacement behavior another Windows-specific trust dependency. Small validated JSON pointers keep launch resolution explicit and portable.

**Activate immediately after copying files.** File presence alone misses unresolved runtime imports, absent frontend assets, and profile/API failures. The staged release remains inactive until full hashing and the isolated Web smoke pass; `--no-activate` also permits installation-layer acceptance before a separate activation.

## Consequences

**Bought:** a personal build is attributable to source, upstream base, lockfile, toolchain, and complete bytes; activation and rollback share one fail-closed verification path; launchers need only Node plus a stable pointer reader; build health checks cannot consume or rewrite the user's existing state.

**Paid:** the flat deploy root lists many direct peers and the complete file hash pass adds build time; current and previous duplicate package bytes; a system Node remains required; the installation layer must fetch source updates and manage Windows commands and login tasks.
