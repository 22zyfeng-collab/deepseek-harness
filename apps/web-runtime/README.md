# Personal Web runtime deploy root

English | [中文](README.zh.md)

`dsh-personal-web-runtime` is a private, dependency-only pnpm deploy root for a portable `dsh web` installation built from this checkout. Its direct dependencies include `@deepseek-ai/dsh` and every required workspace peer in the reachable Web graph. [`verify-runtime-closure`](../../scripts/verify-runtime-closure.ts) rejects a missing peer and any reachable workspace dependency that does not use a `workspace:` spec, so deployment cannot silently substitute a same-version registry package.

## Build and activation

All package-manager operations use `corepack pnpm@11.7.0`. A production build accepts only a clean `personal` branch whose `HEAD` equals `origin/personal`; it installs from the frozen lockfile, builds the repository, deploys with the legacy hoisted linker and copy import method, materializes links, writes provenance, verifies every artifact, and starts the deployed plain-Node entry with an isolated temporary `DSH_HOME`. The smoke requires the frontend, a loopback HTTP response, and a successful `session.list` Web API response before activation.

```powershell
pnpm run runtime:web:build -- --install-root D:\apps\deepseek-harness
pnpm run runtime:web:build -- --install-root D:\apps\deepseek-harness --no-activate
pnpm run runtime:web:verify -- --install-root D:\apps\deepseek-harness --release <commit>
pnpm run runtime:web:activate -- --install-root D:\apps\deepseek-harness --release <commit>
pnpm run runtime:web:rollback -- --install-root D:\apps\deepseek-harness
```

`--no-activate` leaves a fully verified release under `releases/<commit>` without changing launcher state. `activate` repeats artifact verification and the isolated Web smoke before rotating the pointers. `rollback` verifies and smokes `previous.json` before swapping it with `current.json`. `--development` permits a dirty or non-`personal` source only with an explicit install root; activating such a release requires repeating the flag. `--skip-build` is limited to that development mode.

## Launcher pointers

`current.json` and `previous.json` are ordinary files, not filesystem links. A launcher reads `releasePath` and `binRelativePath`, joins both beneath the installation root, and invokes the result with the system Node executable. The stable entry is `node_modules/@deepseek-ai/dsh/lib/bin.js`. Each pointer also pins `provenance.json` by SHA-256; release paths are canonical `releases/<40-character-commit>` values, and the reader rejects absolute paths, traversal, alternate separators, or unknown schema versions.

## Provenance and immutability

Each release's `provenance.json` records the personal commit, upstream merge base, source branch/state, lockfile SHA-256, UTC build time, exact pnpm and Node versions, runtime entry, and a sorted `{path,size,sha256}` record for every other file. Verification rejects missing, additional, changed, non-regular, symlink, and junction artifacts. The builder never overwrites an existing `releases/<commit>` directory; a valid existing release is reverified and smoked instead.

The builder does not read, migrate, or delete the user's real `.dsh`. Its health check creates both `DSH_HOME` and `DSH_AGENTS_HOME` under a temporary directory and removes that directory after the child process stops. Windows command shims, login tasks, source updates, and user-state cleanup are owned by the installation layer, not this deploy root.

## Known limitations

- A release needs a compatible system Node (`^22.19.0 || >=24.0.0`); Node itself is not bundled.
- Production source validation uses the local `origin/personal` and `upstream/master` refs; the builder does not fetch or modify Git remotes.
- After activation or rollback, unreferenced real directories whose names are 40-character lowercase commits are removed. Unknown names and non-directory entries are retained with a warning.
