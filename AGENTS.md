# Hagiscript - Agent Configuration

## Root Configuration

Inherits all behavior from `/AGENTS.md` at the monorepo root. Local rules extend or override the root file for this repository.

## Project Context

`@hagicode/hagiscript` is the CLI used to install and operate a managed HagiCode runtime. It manages the runtime layout, bundled services, managed npm tools, and the released backend server from a manifest-driven workflow. Published on npm.

## Working Directory

Run commands from `repos/hagiscript/`.

## Key Commands

```bash
pnpm install
pnpm run build
pnpm test
pnpm run lint
pnpm run format:check
pnpm run check:registry
pnpm run pack:check
pnpm run integration:installed-runtime
pnpm run build:sdk
pnpm run pack:check:sdk
pnpm run dev <command>
pnpm run playground:runtime:install   # also playground:runtime:{state,update,remove}, playground:server:{install,start,status,stop,env}, playground:outputs:collect; playground2:* uses a second instance and ports
```

## Key Paths

- `src/`: core hagiscript source (`cli.ts`, `commands/`, `runtime/`)
- `src/__tests__/`: vitest unit tests (only this directory is collected)
- `tests/runtime/fixtures/`: fixtures (runtime manifests, component scripts, templates) read by the vitest suites. `fixtures/` (top level: npm-sync JSON inputs, a code-server config template) is not read by any test or script today; there are no test files outside `src/__tests__/`
- `runtime/`: packaged runtime manifest, install/verify/remove scripts, and config templates
- `sdk/`: `@hagicode/hagiscript-sdk` package (versioned in step with the CLI via `pnpm run sync-sdk-version`)
- `bin/runtime`: `hagicode-runtime` bin entry (see `bin` in `package.json`)
- `playground/`: output location for generated playground manifests and runtime roots (`pnpm run playground:*`)
- `scripts/`: packaging, release-version, publish-prereq, playground and installed-runtime integration scripts
- `.github/workflows/`: `ci.yml`, `npm-publish.yml`, `release-draft-action.yml` (drafts a release via `hagi-release-drafter`, never publishes), `release-publish-scheduled.yml` (daily at 00:00 America/Los_Angeles publishes the newest draft release and dispatches `npm-publish.yml` for its tag)
- `docs/`: CI runtime validation and Desktop-to-Hagiscript environment contract
- `dist/`: published build output
- `reproduce.ts`: standalone root-level reproduction script for the code-server installer; it is not in `package.json` scripts, CI, the `tsconfig.json` include, or the vitest include, so `pnpm test` does not run it

## Agent Guidelines

- Runtime: Node.js 24+ (`engines`, CI uses Node 24). CI (`.github/workflows/ci.yml`) runs `pnpm run check:registry`, `pnpm test`, build, `pack:check`, and `integration:installed-runtime` on Linux and Windows (the macOS matrix entry is commented out in `ci.yml` for now); keep changes cross-platform (use `.cmd` shims and argument arrays, not shell parsing).
- `npm-publish.yml` publishes dev-tagged CLI and SDK builds from pushes to `main` and `latest` builds when a non-prerelease GitHub release is published (the tag must match the package version, `pnpm run publish:verify-release`); verify package contents with `pnpm run pack:check` / `pack:check:sdk` when changing `files`, `bin`, or `runtime/`.
- Treat this as a published npm package; avoid breaking changes without version bumps.
- The manifest-driven workflow is the core contract; preserve backward compatibility.
- Keep the runtime layout and toolchain management consistent with the container bootstrap flow.
- If changing the manifest format or sync logic, ensure compatibility with `hagicode-local-deployment`.
- Generic manifests may omit `paths.nodeRuntime` under their existing policy. Desktop PM2 manifests on Windows, Linux, and macOS require the packaged PM2-only Node runtime, while released-service server processes continue to use managed .NET.
- Git: workflow form `local-hub-source` (see `hagi:repo-workflow`). Commit on `main` and `git push origin main` to the NAS hub. `.gitea/workflows/sync-main.yml` relays `main` to GitHub (fast-forward only, on push and every 30 minutes). Never push to the GitHub remote directly, and never force-push.

## References

- `README.md` (content rules: `.hagicode/hagitask/readme-updator/index.md`; repository maintenance details stay out of the README)
- `docs/ci-runtime-validation.md`
- `docs/desktop-hagiscript-env-contract.md`

## Package management

- The repository uses pnpm, pinned in `package.json` `packageManager`. Run `corepack enable` once, then `pnpm install`. `pnpm-lock.yaml` is the only lockfile; do not commit `package-lock.json`.
- Settings live in `pnpm-workspace.yaml`. `allowBuilds` lists the dependencies whose install scripts may run (reviewed individually, `false` means reviewed and denied); review any new dependency that has an install script and add it there.
- `overrides` in `pnpm-workspace.yaml` pin patched transitive versions (currently `cross-spawn` and `vite`, for security advisories); keep them when upgrading dependencies.
- A local registry mirror belongs in `~/.npmrc` only. Never commit a `registry=` line or a mirror URL; `pnpm run check:registry` (also run in CI) fails on any non-`registry.npmjs.org` `tarball` in the lockfile and on mirror hosts in tracked files.
- Undeclared imports fail under pnpm's strict layout: declare the package instead of hoisting it.
